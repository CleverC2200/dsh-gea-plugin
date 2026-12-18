import { test } from "node:test";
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
import { verifyInstalledFiles, packageMsi } from "./360-msi.mjs";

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
  await writeFile(file, "modified");
  await assert.rejects(verifyInstalledFiles(root, manifest), /PAYLOAD_MISMATCH/);
  await rm(file);
  await assert.rejects(verifyInstalledFiles(root, manifest), /PAYLOAD_MISMATCH/);
  await rm(join(root, "resources"), { recursive: true });
  await symlink(tmpdir(), join(root, "resources"), "junction");
  await assert.rejects(
    verifyInstalledFiles(root, manifest),
    /APPLICATION_MANIFEST_ENTRY_UNSUPPORTED/,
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
  assert.doesNotMatch(xml, /Id="FindGeaLocation"/);
  assert.match(xml, /Id="GeaRepairInstalled" Property="REINSTALL" Value="ALL"/);
  assert.match(xml, /Before="CostInitialize">Installed AND GEA_RECOVER = "1"<\/Custom>/);
  assert.match(xml, /<Property Id="APPLICATIONFOLDER" Secure="yes"\/>/);
  assert.match(xml, /DowngradeErrorMessage="GEA_MSI_DOWNGRADE_BLOCKED"/);
  assert.match(xml, /GEA_FRESH = "1" AND NOT GEA_OLD_VERSION/);
  assert.doesNotMatch(xml, /D:\\GEA/);
});

async function createProject(t) {
  const home = await mkdtemp(join(tmpdir(), "gea-wix-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const project = join(home, "project.wxs");
  await writeFile(
    project,
    `<Product Id="*" Version="0.2.0">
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
    assert.ok(
      group.includes(
        'GEA_RECOVER = "1" AND NOT GEA_OLD_VERSION AND GEA_INTERRUPTED_VERSION = "' +
          entry.version +
          '"',
      ),
    );
    assert.match(group, /NOT Installed/);
    assert.match(group, /Uninstall GEA Desktop.exe/);
  }
  assert.equal((xml.match(/Name="APPLICATIONFOLDER:\\resources\\"/g) ?? []).length, 1);
  assert.doesNotMatch(xml, /20261211\.1/);
});

test("a mismatched installer digest or ambiguous version stops migration before extraction", async (t) => {
  const path = await createProject(t);
  const source = { version: "0.2.0-rc.2.20261214.1", path, sha256: "a".repeat(64) };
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
