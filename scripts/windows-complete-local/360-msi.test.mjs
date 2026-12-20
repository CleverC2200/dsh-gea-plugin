import { test } from "node:test";
import { createHash } from "node:crypto";
import assert from "node:assert/strict";
import { mkdir, readFile, writeFile, mkdtemp, symlink, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { writeApplicationManifest } from "./installer-recovery.mjs";
import {
  obsoleteFiles,
  installerVersion,
  prepareMigration,
  migrationFiles,
} from "./360-migration.mjs";
import { verifyCandidateFiles, verifyInstalledFiles, packageMsi } from "./360-msi.mjs";

test("MSI acceptance checks every staged file, including nested entries, before launching", async (t) => {
  const home = await mkdtemp(join(tmpdir(), "gea-payload-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const root = join(home, "app");
  const manifest = join(home, "manifest.txt");
  await mkdir(join(root, "resources"), { recursive: true });
  const file = join(root, "resources", "应用.asar");
  await writeFile(file, "original");
  await writeFile(join(root, "test.dll"), "library");
  await writeApplicationManifest(root, manifest);
  assert.equal(await verifyInstalledFiles(root, manifest), 2);
  const expected = createHash("sha256")
    .update(await readFile(manifest))
    .digest("hex");
  assert.equal(await verifyInstalledFiles(root, manifest, expected), 2);
  await assert.rejects(
    verifyInstalledFiles(root, manifest, "f".repeat(64)),
    /INVENTORY_DIGEST_MISMATCH/,
  );
  await writeFile(join(root, "extra.txt"), "unmanaged");
  await assert.rejects(
    verifyInstalledFiles(root, manifest),
    /PAYLOAD_MISMATCH expected=2 actual=3 missing=0 changed=0 unexpected=1/,
  );
  await rm(join(root, "extra.txt"));
  await writeFile(file, "modified");
  await assert.rejects(
    verifyInstalledFiles(root, manifest),
    /PAYLOAD_MISMATCH expected=2 actual=2 missing=0 changed=1 unexpected=0/,
  );
  await rm(file);
  await assert.rejects(
    verifyInstalledFiles(root, manifest),
    /PAYLOAD_MISMATCH expected=2 actual=1 missing=1 changed=0 unexpected=0/,
  );
  await rm(join(root, "resources"), { recursive: true });
  await symlink(tmpdir(), join(root, "resources"), "junction");
  await assert.rejects(
    verifyInstalledFiles(root, manifest),
    /APPLICATION_MANIFEST_ENTRY_UNSUPPORTED/,
  );
});

test("isolated candidate verification selects the requested version without a Core checkout", async (t) => {
  const home = await mkdtemp(join(tmpdir(), "gea-no-core-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const app = join(home, "app");
  const first = "0.2.0-rc.2.20261215.929";
  const second = "0.2.0-rc.2.20261215.930";
  await mkdir(app);
  const digests = {};
  for (const version of [first, second]) {
    const dir = join(home, "gea-updates", version);
    await mkdir(dir, { recursive: true });
    await writeFile(join(app, "GEA Desktop.exe"), version);
    const path = join(dir, "inventory.txt");
    await writeApplicationManifest(app, path);
    digests[version] = createHash("sha256")
      .update(await readFile(path))
      .digest("hex");
    assert.equal(await verifyCandidateFiles(app, home, version, digests[version]), 1);
  }
  await assert.rejects(verifyCandidateFiles(app, home, first, digests[first]), /PAYLOAD_MISMATCH/);
  await assert.rejects(
    verifyCandidateFiles(app, home, second, digests[first]),
    /INVENTORY_DIGEST_MISMATCH/,
  );
  await assert.rejects(
    verifyCandidateFiles(app, home, second, undefined),
    /CANDIDATE_INVENTORY_REQUIRED/,
  );
});

test("migration retires only superseded files from the previous package", () => {
  const file = (name) => "Path = " + name + "\r\nAttributes = A";
  const listing = [
    "Path = resources\r\nAttributes = D",
    file("resources\\OLD"),
    file("GEA Desktop.exe"),
  ].join("\r\n\r\n");
  assert.deepEqual(obsoleteFiles(listing, ["gea desktop.EXE", "new.dll"]), ["resources\\OLD"]);
  for (const path of [
    "..\\data",
    "D:\\data",
    "resources\\*",
    "resources\\a?.exe",
    "a:b",
    "folder.\\a",
    "CON.txt",
    "a. ",
    "NUL\\b",
  ])
    assert.throws(() => obsoleteFiles(file(path), []), /INVALID_LEGACY_FILE/);
});

test("MSI compares the release date and serial in its first three fields", () => {
  const build = (suffix) => installerVersion("0.2.0-rc.2." + suffix);
  assert.equal(build("20261214.901"), "26.12.14901");
  assert.equal(build("20261214.902"), "26.12.14902");
  assert.equal(build("20270101.1"), "27.1.1001");
  for (const suffix of ["20260229.1", "20261214.0", "20261214.1000", "20261214.1+test"])
    assert.throws(() => build(suffix), /INVALID_MSI_VERSION/);
});

test("the MSI accepts fresh installs and reports a specific downgrade reason", async (t) => {
  const project = await createProject(t);
  await prepareMigration(project, [], "0.2.0-rc.2.20261215.1");
  const xml = await readFile(project, "utf8");
  assert.match(xml, /DowngradeErrorMessage="GEA_MSI_DOWNGRADE_BLOCKED"/);
  assert.match(
    xml,
    /NOT GEA_OLD_VERSION AND \(WIX_UPGRADE_DETECTED OR WIX_DOWNGRADE_DETECTED OR GEA_FRESH = "1"\)/,
  );
  assert.doesNotMatch(xml, /D:\\GEA/);
});

async function createProject(t) {
  const home = await mkdtemp(join(tmpdir(), "gea-wix-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const project = join(home, "project.wxs");
  await writeFile(
    project,
    `<Product Id="*" Version="0.2.0">
    <Package Compressed="yes" InstallerVersion="500"/>
    <MajorUpgrade AllowSameVersionUpgrades="yes" DowngradeErrorMessage='newer version installed'/>
    <Directory Id="TARGETDIR" Name="SourceDir"></Directory>
    <ComponentGroup Id="ProductComponents" Directory="APPLICATIONFOLDER"></ComponentGroup>
    </Product>`,
  );
  return project;
}

test("each migration can retire only files from its own verified version", async (t) => {
  const project = await createProject(t);
  const input = [
    { version: "0.2.0-rc.2.20261207.3", files: ["resources\\old.dll"] },
    { version: "0.2.0-rc.2.20261214.1", files: ["resources\\last.dll"] },
  ];
  await prepareMigration(project, input, "0.2.0-rc.2.20261215.1");
  const xml = await readFile(project, "utf8");
  const groups = xml.match(/<Component [\s\S]*?<\/Component>/g);
  for (const entry of input) {
    const group = groups.find((item) => item.includes(entry.files[0].split("\\").at(-1)));
    assert.ok(group.includes('GEA_OLD_VERSION = "' + entry.version + '"'));
    assert.match(group, /NOT Installed/);
    assert.match(group, /Uninstall GEA Desktop.exe/);
  }
  assert.equal((xml.match(/Name="APPLICATIONFOLDER:\\resources\\"/g) ?? []).length, 1);
  assert.doesNotMatch(xml, /20261211\.1/);
});

test("a mismatched installer digest or ambiguous version stops migration before extraction", async (t) => {
  const path = await createProject(t);
  const source = {
    version: "0.2.0-rc.2.20261214.1",
    path,
    sha256: "a".repeat(64),
  };
  await assert.rejects(migrationFiles([source], tmpdir(), []), /UNEXPECTED_LEGACY_INSTALLER/);
  await assert.rejects(migrationFiles([source, source], tmpdir(), []), /INVALID_LEGACY_SOURCES/);
  await assert.rejects(migrationFiles([], tmpdir(), []), /INVALID_LEGACY_SOURCES/);
});

test("an update cannot silently fall back to an installer without migration rules", async () => {
  await assert.rejects(packageMsi({ update: true }), /INVALID_LEGACY_SOURCES/);
});

test("a known but newer legacy version cannot be authorized for replacement", async (t) => {
  const project = await createProject(t);
  const input = [{ version: "0.2.0-rc.2.20261214.2", files: [] }];
  await assert.rejects(
    prepareMigration(project, input, "0.2.0-rc.2.20261214.1"),
    /INVALID_LEGACY_VERSION/,
  );
});

test("a private or unpublished installer cannot authorize removal even with its own valid hash", async (t) => {
  const path = await createProject(t);
  const { createHash } = await import("node:crypto");
  const sha256 = createHash("sha256")
    .update(await readFile(path))
    .digest("hex");
  for (const version of ["0.2.0-rc.2.20261125.3", "0.2.0-rc.2.20261125.1"]) {
    await assert.rejects(
      migrationFiles([{ version, path, sha256 }], tmpdir(), []),
      /UNEXPECTED_LEGACY_INSTALLER/,
    );
  }
});

test("MSI must not treat an unknown NSIS registration as a clean or existing MSI installation", async (t) => {
  const project = await createProject(t);
  const published = "0.2.0-rc.2.20261125.1";
  await prepareMigration(project, [{ version: published, files: [] }], "0.2.0-rc.2.20261215.1");
  const xml = await readFile(project, "utf8");
  assert.match(xml, /NOT GEA_OLD_VERSION AND \(WIX_UPGRADE_DETECTED OR WIX_DOWNGRADE_DETECTED/);
  assert.match(
    xml,
    /NOT Installed AND NOT WIX_UPGRADE_DETECTED AND NOT WIX_DOWNGRADE_DETECTED AND GEA_OLD_VERSION = "0.2.0-rc.2.20261125.1"/,
  );
  assert.match(xml, /AllowSameVersionUpgrades="no"/);
  assert.doesNotMatch(xml, /0\.2\.0-rc\.2\.20261125\.3/);
});

test("an edited layout cannot authorize removing an unrelated file under a valid installer identity", async () => {
  const source = {
    version: "0.2.0-rc.2.20261125.1",
    sha256: "93b9ef17ed5f393a99d03ce828139160847fd8851964ed51d133e90e9c19a73e",
    paths: ["GEA Desktop.exe", "resources\\app.asar", "user-draft.txt"],
  };
  await assert.rejects(migrationFiles([source], tmpdir(), []), /UNEXPECTED_LEGACY_LAYOUT/);
});

test("an MSI cannot authorize duplicate, ambiguous or unlisted legacy versions", async (t) => {
  const project = await createProject(t);
  const current = "0.2.0-rc.2.20261215.1";
  const published = { version: "0.2.0-rc.2.20261125.1", files: [] };
  for (const sources of [
    [published, published],
    [{ version: "0.2.0-rc.2.20261125.3", files: [] }],
  ]) {
    await assert.rejects(prepareMigration(project, sources, current), /INVALID_LEGACY_VERSION/);
  }
  assert.throws(() => installerVersion("0.2.0-rc.2.20261125.01"), /INVALID_MSI_VERSION/);
});

test("only the rollback fixture fails after the install script ran", async (t) => {
  const project = await createProject(t);
  const version = "0.2.0-rc.2.20261215.913";
  await prepareMigration(project, [], version, { rollbackFixture: true });
  const fixture = await readFile(project, "utf8");
  assert.match(
    fixture,
    /<Custom Action="GeaRollbackTest" After="InstallExecute">NOT Installed<\/Custom>/,
  );
  assert.match(fixture, /GEA_MIGRATION_TEST_ROLLBACK/);
  const ordinary = await createProject(t);
  await prepareMigration(ordinary, [], version);
  assert.doesNotMatch(
    await readFile(ordinary, "utf8"),
    /GeaRollbackTest|GEA_MIGRATION_TEST_ROLLBACK/,
  );
});

test("MSI and recovery agree on immutable runtime bytes and reject template drift", async (t) => {
  const { rollbackInventory } = await import("./windows-update.mjs");
  const version = "0.2.0-rc.2.20261218.901";
  const hash = "a05f99734f7c4822fefc12b367af21fd0976ed6608752fb1e1e80b6ece7ecbbb";
  const name = "d3dcompiler_47.dll";
  const incoming = ["F" + hash + " " + name, "F" + hash + " resources\\" + name];
  const project = await createProject(t);
  await assert.rejects(prepareMigration(project, [], version, { incoming }), /MSI_TEMPLATE_DRIFT/);
  const template = (await readFile(project, "utf8")).replace(
    "</ComponentGroup>",
    '<Component>\n  <File Name="' +
      name +
      '" Source="$(var.appDir)\\' +
      name +
      '" ReadOnly="yes" KeyPath="yes" Id="compiler"/></Component></ComponentGroup>',
  );
  await writeFile(project, template);
  await prepareMigration(project, [], version, { incoming });
  const layout = await readFile(project, "utf8");
  assert.match(
    layout,
    /<Component NeverOverwrite="yes"><Condition>NOT \(\(GEA_FRESH = "1" AND NOT GEA_RESTORE_LOCAL = "0\.2\.0-rc\.2\.20261218\.901"\) OR GEA_COMPILER_SOURCE = "system"\)<\/Condition>/,
  );
  assert.match(layout, /RegistrySearch Id="FindCompilerSource".*Name="CompilerSource"/);
  assert.match(
    layout,
    /<Condition>\(GEA_FRESH = "1" AND NOT GEA_RESTORE_LOCAL = "0\.2\.0-rc\.2\.20261218\.901"\) OR GEA_COMPILER_SOURCE = "system"<\/Condition>/,
  );
  assert.match(layout, /Name="CompilerSource" Type="string" Value="system"/);
  assert.equal(
    rollbackInventory(incoming, []),
    "I|" + hash + "|" + name + "\nP|" + hash + "|resources\\" + name,
  );
  const newer = ["F" + "a".repeat(64) + " " + name];
  await writeFile(project, template);
  await prepareMigration(project, [], version, { incoming: newer });
  assert.doesNotMatch(await readFile(project, "utf8"), /NeverOverwrite|CompilerSource/);
  assert.match(rollbackInventory(newer, []), /^P\|/);
});

test("only the controlled native reboot fixture schedules a suppressed restart result", async (t) => {
  const project = await createProject(t);
  const version = "0.2.0-rc.2.20261215.921";
  await prepareMigration(project, [], version, { rebootFixture: true });
  assert.match(await readFile(project, "utf8"), /<ScheduleReboot Before="InstallFinalize">/);
  const ordinary = await createProject(t);
  await prepareMigration(ordinary, [], version);
  assert.doesNotMatch(await readFile(ordinary, "utf8"), /ScheduleReboot|ForceReboot/);
});

test("MSI preserves build-time hashes for every managed file under its exact version", async (t) => {
  const project = await createProject(t);
  const version = "0.2.0-rc.2.20261215.1";
  await prepareMigration(project, [], version, {
    incoming: ["F" + "a".repeat(64) + " GEA Desktop.exe", "F" + "b".repeat(64) + " old-only.dll"],
  });
  const xml = await readFile(project, "utf8");
  assert.match(xml, /Binary Id="GeaManagedInventory"/);
  assert.equal(
    await readFile(project + ".managed.txt", "utf8"),
    [version, `${"a".repeat(64)}|GEA Desktop.exe`, `${"b".repeat(64)}|old-only.dll`].join("\n"),
  );
});

test("MSI stores a 15000-file Unicode inventory in one Binary stream", async (t) => {
  const project = await createProject(t);
  const version = "0.2.0-rc.2.20261215.1";
  const incoming = Array.from(
    { length: 15000 },
    (_, i) => `F${"a".repeat(64)} resources\\部门\\file-${i}.dll`,
  );
  await prepareMigration(project, [], version, { incoming });
  const xml = await readFile(project, "utf8");
  assert.equal((xml.match(/Binary Id="GeaManagedInventory"/g) ?? []).length, 1);
  assert.equal(xml.includes("GeaManagedFile"), false);
  const lines = (await readFile(project + ".managed.txt", "utf8")).split("\n");
  assert.equal(lines.length, 15001);
  assert.equal(lines[15000], `${"a".repeat(64)}|resources\\部门\\file-14999.dll`);
});

test("per-user MSI explicitly declares limited installation privileges", async (t) => {
  const project = await createProject(t);
  await prepareMigration(project, [], "0.2.0-rc.2.20261215.913");
  const xml = await readFile(project, "utf8");
  assert.match(
    xml,
    /<Package Compressed="yes" InstallerVersion="500" InstallPrivileges="limited"\/>/,
  );
});

function msiCondition(source, props) {
  const tokens = source.match(/"[^"]*"|~=|=|[()]|[a-zA-Z_][a-zA-Z_0-9]*/g);
  let at = 0;
  const accept = (token) => tokens[at] === token && ++at;
  const value = () => {
    const token = tokens[at++];
    return token.startsWith('"') ? token.slice(1, -1) : (props[token] ?? "");
  };
  function term() {
    if (accept("NOT")) return !term();
    if (accept("(")) {
      const nested = expression();
      assert.ok(accept(")"));
      return nested;
    }
    const left = value();
    if (accept("=")) return left === value();
    if (accept("~=")) return left.toLowerCase() === value().toLowerCase();
    return Boolean(left);
  }
  function conjunction() {
    let result = term();
    while (accept("AND")) result = term() && result;
    return result;
  }
  function expression() {
    let result = conjunction();
    while (accept("OR")) result = conjunction() || result;
    return result;
  }
  const result = expression();
  assert.equal(at, tokens.length);
  return result;
}

function evaluateMigration(xml, registry, command) {
  const props = { ...command };
  const assignments = [
    ...xml.matchAll(
      /<SetProperty Id="(\w+)" Value="([^"]*)" (Before|After)="AppSearch" Sequence="(\w+)"(?: Action="\w+")?>([^<]+)<\/SetProperty>/g,
    ),
  ];
  function apply(when) {
    for (const [, id, formatted, timing, , condition] of assignments) {
      if (timing === when && msiCondition(condition, props))
        props[id] = formatted.replace(/\[(\w+)\]/g, (_, key) => props[key] ?? "");
    }
  }
  apply("Before");
  for (const [, id, search] of xml.matchAll(
    /<Property Id="(\w+)" Secure="yes">\s*<RegistrySearch Id="(\w+)"/g,
  )) {
    if (Object.hasOwn(registry, search)) props[id] = registry[search];
  }
  apply("After");
  const admission = xml.match(
    /<Condition Message="A matching per-user GEA installation is required">([^<]+)<\/Condition>/,
  )[1];
  return msiCondition(admission, props) ? props.APPLICATIONFOLDER || "maintenance" : "blocked";
}

test("AppSearch cannot redirect a validated standard user update to the denied NSIS directory", async (t) => {
  const project = await createProject(t);
  const version = "0.2.0-rc.2.20261215.913";
  const old = "C:\\Users\\fixture\\AppData\\Local\\GEA-T6env\\50447834487\\predecessor";
  const destination = "C:\\Users\\fixture\\AppData\\Local\\GEA-Desktop";
  const nsis = { FindGeaVersion: "0.2.0-rc.2.20261211.2", FindGeaLocation: old };
  const pending = {
    FindGeaMigrationTarget: destination,
    FindGeaMigrationOrigin: old,
    FindGeaMigrationPrepared: "1",
    FindGeaPendingVersion: version,
  };
  const fresh = { APPLICATIONFOLDER: destination, GEA_FRESH: "1" };
  await prepareMigration(project, [{ version: nsis.FindGeaVersion, files: ["old.dll"] }], version);
  const xml = await readFile(project, "utf8");
  assert.equal(evaluateMigration(xml, { ...nsis, ...pending }, fresh), destination);
  assert.equal(evaluateMigration(xml, nsis, {}), old);
  assert.equal(
    evaluateMigration(xml, nsis, { APPLICATIONFOLDER: old.toUpperCase() }),
    old.toUpperCase(),
  );
  assert.equal(evaluateMigration(xml, nsis, { APPLICATIONFOLDER: old + "\\" }), old + "\\");
  assert.equal(
    evaluateMigration(xml, { ...nsis, FindGeaLocation: old + "\\" }, { APPLICATIONFOLDER: old }),
    old,
  );
  assert.equal(evaluateMigration(xml, nsis, fresh), "blocked");
  assert.equal(evaluateMigration(xml, nsis, { APPLICATIONFOLDER: destination }), "blocked");
  assert.equal(evaluateMigration(xml, { ...nsis, ...pending }, { GEA_FRESH: "1" }), "blocked");
  assert.equal(evaluateMigration(xml, { ...nsis, ...pending }, {}), "blocked");
  for (const invalid of [
    { FindGeaMigrationPrepared: "0" },
    { FindGeaPendingVersion: "stale" },
    { FindGeaMigrationOrigin: "C:\\wrong" },
    { FindGeaMigrationTarget: "C:\\wrong" },
    { FindGeaVersion: "unknown" },
  ])
    assert.equal(evaluateMigration(xml, { ...nsis, ...pending, ...invalid }, fresh), "blocked");
  assert.equal(
    evaluateMigration(xml, nsis, {
      ...fresh,
      GEA_MIGRATION_TARGET: destination,
      GEA_MIGRATION_ORIGIN: old,
      GEA_MIGRATION_PREPARED: "1",
      GEA_PENDING_VERSION: version,
    }),
    "blocked",
  );
  assert.equal(evaluateMigration(xml, {}, fresh), destination);
  assert.equal(
    evaluateMigration(
      xml,
      {},
      { Installed: "1", REINSTALL: "ALL", APPLICATIONFOLDER: destination },
    ),
    destination,
  );
  assert.equal(evaluateMigration(xml, {}, { Installed: "1", REMOVE: "ALL" }), "maintenance");
  assert.equal(
    evaluateMigration(xml, {}, { WIX_UPGRADE_DETECTED: "product", APPLICATIONFOLDER: destination }),
    destination,
  );
  assert.equal(
    evaluateMigration(xml, nsis, { WIX_UPGRADE_DETECTED: "product", APPLICATIONFOLDER: old }),
    "blocked",
  );
  assert.equal(
    evaluateMigration(xml, {}, { ...fresh, WIX_UPGRADE_DETECTED: "product" }),
    "blocked",
  );
});

test("fresh install requires no old registration or incomplete migration, and legacy fallback never becomes a deletion path", async (t) => {
  const project = await createProject(t);
  await prepareMigration(project, [], "0.2.0-rc.2.20261215.913");
  const xml = await readFile(project, "utf8");
  const fresh = { GEA_FRESH: "1", APPLICATIONFOLDER: "C:\\GEA" };
  assert.equal(evaluateMigration(xml, { FindGeaMigrationTarget: "C:\\GEA" }, fresh), "blocked");
  assert.equal(evaluateMigration(xml, { FindGeaLocation: "D:\\old" }, fresh), "blocked");
  assert.equal(
    evaluateMigration(xml, { FindGeaVersion: "0.2.0-rc.2.20261207.3" }, fresh),
    "blocked",
  );
  assert.equal(evaluateMigration(xml, {}, { ...fresh, ALLUSERS: "1" }), "blocked");
  assert.equal(
    evaluateMigration(xml, {}, { ...fresh, ALLUSERS: "2", MSIINSTALLPERUSER: "1" }),
    "C:\\GEA",
  );
  assert.match(xml, /<Property Id="APPLICATIONFOLDER" Secure="yes"\/>/);
  assert.match(
    xml,
    /<SetProperty Id="APPLICATIONFOLDER" Value="\[GEA_OLD_LOCATION\]" After="AppSearch" Sequence="both">NOT Installed AND NOT APPLICATIONFOLDER /,
  );
  assert.doesNotMatch(
    xml,
    /<RemoveFile [^>]+Directory="(?:GEA_OLD_LOCATION|GEA_MIGRATION_ORIGIN)"/,
  );
  const bare = await createProject(t);
  await prepareMigration(bare, []);
  const direct = await readFile(bare, "utf8");
  const legacy = { FindGeaVersion: "0.2.0-rc.2.20261207.3", FindGeaLocation: "D:\\old" };
  assert.equal(evaluateMigration(direct, legacy, {}), "D:\\old");
  assert.equal(evaluateMigration(direct, legacy, fresh), "blocked");
});

test("after costing only the signed-off local migration directory may be written", async (t) => {
  const project = await createProject(t);
  await prepareMigration(project, [], "0.2.0-rc.2.20261215.913");
  const xml = await readFile(project, "utf8");
  assert.match(
    xml,
    /<SetProperty Id="GeaLocalDestination" Value="\[LocalAppDataFolder\]GEA-Desktop\\" After="CostFinalize" Sequence="execute">GEA_MIGRATION_TARGET<\/SetProperty>/,
  );
  const validation = xml.match(
    /<Custom Action="GeaRejectMigrationTarget" Before="InstallValidate">([^<]+)<\/Custom>/,
  );
  assert.ok(validation);
  const dest = "C:\\Users\\fixture\\AppData\\Local\\GEA-Desktop\\";
  const props = {
    GEA_MIGRATION_TARGET: dest.slice(0, -1),
    GeaLocalDestination: dest,
    GeaLocalDirectory: dest.slice(0, -1),
    APPLICATIONFOLDER: dest.toUpperCase(),
  };
  assert.equal(msiCondition(validation[1], props), false);
  assert.equal(
    msiCondition(validation[1], { ...props, APPLICATIONFOLDER: dest.slice(0, -1) }),
    false,
  );
  assert.equal(
    msiCondition(validation[1], { ...props, APPLICATIONFOLDER: "D:\\original\\" }),
    true,
  );
  assert.equal(
    msiCondition(validation[1], {
      ...props,
      APPLICATIONFOLDER: "D:\\other\\",
      GEA_MIGRATION_TARGET: "D:\\other",
    }),
    true,
  );
  assert.equal(msiCondition(validation[1], { Installed: "1", REMOVE: "ALL" }), false);
});
