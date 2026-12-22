import assert from "node:assert/strict";
import test from "node:test";
import { createHash, X509Certificate } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { prepareDesktopRelease, publishDesktopRelease } from "../desktop-release.mjs";
import { certumWindowsCertificate, certumWindowsUpdateUrl } from "./signing.mjs";
import catalog from "./windows-predecessors.json" with { type: "json" };
import {
  candidateSequence,
  verifySetupFeed,
  verifyCandidatePair,
  historicalLayouts,
  retainCandidate,
  retainNsisCandidate,
} from "./windows-update.mjs";

const initial = "0.2.0-rc.2.20261215.901";
const next = "0.2.0-rc.2.20261215.902";
test("a production build emits only its requested version, qualification adds one later version", () => {
  assert.deepEqual(candidateSequence(initial), [initial]);
  assert.deepEqual(candidateSequence(initial, next), [initial, next]);
  for (const invalid of [initial, "0.2.0-rc.2.20261214.999", "invalid"])
    assert.throws(() => candidateSequence(initial, invalid));
});

test("the signed feed must identify the one complete installer byte for byte", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "gea-feed-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const name = "setup.exe";
  const artifact = join(dir, name);
  await writeFile(artifact, "test");
  const sha512 = createHash("sha512").update("test").digest("base64");
  const file = { url: name, size: 4, sha512 };
  const feed = { version: initial, path: name, sha512, files: [file] };
  await verifySetupFeed(feed, initial, artifact);
  for (const change of [
    { path: "other.exe" },
    { version: next },
    { sha512: "" },
    { files: [file, file] },
    ...[{ size: 1 }, { url: "other.exe" }, { sha512: "" }].map((delta) => ({
      files: [{ ...file, ...delta }],
    })),
  ])
    await assert.rejects(
      verifySetupFeed({ ...feed, ...change }, initial, artifact),
      /METADATA_MISMATCH/,
    );
  await writeFile(artifact, "edit");
  await assert.rejects(verifySetupFeed(feed, initial, artifact), /METADATA_MISMATCH/);
});

test("require each candidate to have its own verified inputs and first install", () => {
  const build = (version) => ({
    version,
    source: "a".repeat(40),
    run: "71",
    signed: true,
    inventorySha256: version === initial ? "4".repeat(64) : "5".repeat(64),
    inputSha256: version === initial ? "7".repeat(64) : "8".repeat(64),
    phases: ["package-windows", "smoke-windows", "isolated-first-install", "package-msi-update"],
    sha256: version === initial ? "b".repeat(64) : "c".repeat(64),
  });
  const pair = [build(initial), build(next)];
  verifyCandidatePair(pair);
  for (const change of [
    { inputSha256: pair[0].inputSha256 },
    { inventorySha256: pair[0].inventorySha256 },
    { inventorySha256: undefined },
    { phases: ["package-windows"] },
    { source: "d".repeat(40) },
    { signed: false },
    { sha256: pair[0].sha256 },
  ])
    assert.throws(() => verifyCandidatePair([pair[0], { ...pair[1], ...change }]));
});

test("the Windows migration catalog covers the bridge and every published Certum installer", () => {
  assert.deepEqual(
    catalog.map((row) => row.version.slice(-6)),
    [
      "1125.1",
      "1125.2",
      "1125.4",
      "1126.2",
      "1127.1",
      "1130.2",
      "1202.1",
      "1207.2",
      "1207.3",
      "1211.2",
      "1214.1",
    ],
  );
  assert.equal(
    catalog[0].sha256,
    "93b9ef17ed5f393a99d03ce828139160847fd8851964ed51d133e90e9c19a73e",
  );
  assert.equal(catalog[0].signer, "bridge");
  for (const row of catalog.slice(1)) assert.equal(row.signer, "certum");
  for (const row of catalog) {
    assert.equal(
      row.url,
      "https://synear-gea.oss-cn-hangzhou.aliyuncs.com/client-release/raw/" +
        row.source +
        "/desktop/Synear-GEA-" +
        row.version +
        "-win-x64-signed.exe",
    );
    for (const field of ["sha256", "exeHash", "asarHash", "layoutHash"])
      assert.match(row[field], /^[a-f0-9]{64}$/);
  }
});

test("historical layouts keep the common files and add only their own changing paths", async () => {
  const archive = "resources\\company-seed\\archives\\cleverc2200-dsh-agent-workbench-0.1.169.tgz";
  const reference =
    "resources\\company-seed\\archives\\cleverc2200-dsh-agent-workbench-0.1.257.tgz";
  const layouts = await historicalLayouts(["GEA Desktop.exe", reference]);
  assert.ok(layouts.every((row) => row.paths.includes("GEA Desktop.exe")));
  assert.equal(layouts[0].paths.length, 472);
  assert.ok(layouts[0].paths.includes(archive));
  assert.ok(!layouts[0].paths.includes(reference));
  assert.ok(!layouts[2].paths.includes(archive));
  assert.deepEqual(
    layouts.filter((row) => row.paths.includes(reference)).map((row) => row.version),
    ["0.2.0-rc.2.20261214.1"],
  );
});

test("rollback inventory identifies verified predecessors and scopes removals to their versions", async () => {
  const { rollbackInventory } = await import("./windows-update.mjs");
  const previous = catalog.at(-2);
  const incoming = ["F" + "1".repeat(64) + " resources\\app.asar"];
  const obsolete = [{ version: previous.version, files: ["resources\\old.txt"] }];
  const lines = rollbackInventory(incoming, obsolete).split("\n");
  assert.ok(lines.includes("P|" + "1".repeat(64) + "|resources\\app.asar"));
  assert.ok(
    lines.includes("V|" + previous.version + "|" + previous.exeHash + "|" + previous.asarHash),
  );
  assert.ok(lines.includes("F|" + previous.version + "|resources\\old.txt"));
  assert.ok(lines.includes("F|" + previous.version + "|Uninstall GEA Desktop.exe"));
  assert.ok(!lines.some((line) => line.includes(catalog[0].version)));
  assert.throws(() => rollbackInventory(incoming, [{ version: "unknown", files: [] }]));
});

test("the recovery helper is a single .NET Framework compiler target", async (t) => {
  const { mkdtemp, mkdir, writeFile, readFile, rm, chmod } = await import("node:fs/promises");
  const { join, basename, dirname } = await import("node:path");
  const { tmpdir } = await import("node:os");
  const { recoveryCompilation } = await import("./windows-update.mjs");
  const folder = await mkdtemp(join(tmpdir(), "GEA recovery "));
  t.after(() => rm(folder, { recursive: true, force: true }));
  await mkdir(join(folder, "resources"));
  await writeFile(join(folder, "GEA Desktop.exe"), "sample");
  await writeFile(join(folder, "resources/app.asar"), "archive");
  const { args, helper, compiler } = await recoveryCompilation({
    folder,
    unpacked: folder,
    version: initial,
    incoming: ["F" + "1".repeat(64) + " resources\\app.asar"],
    obsolete: [],
  });
  const firstSource = args.findIndex((arg) => arg.endsWith(".cs"));
  assert.ok(firstSource > 0);
  assert.equal(helper, join(folder, "GEA-Recovery.exe"));
  const payload = await readFile(join(folder, "Payload.cs"), "utf8");
  assert.ok(payload.includes('AssemblyCompany("思念食品有限公司")'));
  assert.ok(payload.includes('AssemblyFileVersion("26.12.15901.0")'));
  assert.ok(payload.includes(`AssemblyInformationalVersion("${initial}")`));
  assert.deepEqual(
    args.filter((arg) => arg.startsWith("/out:")),
    ["/out:" + helper],
  );
  assert.ok(
    args.indexOf("/out:" + helper) < firstSource,
    "csc would emit a separate executable for sources before /out",
  );
  assert.deepEqual(
    args
      .slice(firstSource)
      .map((path) => basename(path))
      .sort(),
    [
      "InstallShortcuts.cs",
      "InstallationReadiness.cs",
      "InstalledFiles.cs",
      "InstallerSource.cs",
      "ManagedInstallation.cs",
      "Payload.cs",
      "PostCommitRecovery.cs",
      "ReadinessChannel.cs",
      "RebootContinuation.cs",
      "RollbackFiles.cs",
      "UpdateInstallation.cs",
      "UpdateProgress.cs",
      "UpdateRecovery.cs",
      "UserInstall.cs",
      "WindowsCompiler.cs",
    ],
  );
  assert.ok(args.includes("/resource:" + join(folder, "rollback.txt") + ",Rollback.txt"));
  const runtime = await readFile(helper + ".config", "utf8");
  assert.match(
    runtime,
    /Switch.System.IO.UseLegacyPathHandling=false;Switch.System.IO.BlockLongPaths=false/,
  );
  if (process.platform === "win32") {
    const { execFileSync } = await import("node:child_process");
    execFileSync(compiler, args, { cwd: folder, stdio: "inherit" });
    const image = await readFile(helper);
    assert.equal(image.toString("ascii", 0, 2), "MZ");
    assert.ok(image.includes(await readFile(join(folder, "rollback.txt"))));
    const { fileURLToPath } = await import("node:url");
    const fixture = join(folder, "framework-check.exe");
    const source = fileURLToPath(new URL("./360-rollback-framework.cs", import.meta.url));
    const options = { cwd: folder, stdio: "inherit" };
    execFileSync(
      compiler,
      [
        "/nologo",
        "/platform:x64",
        "/target:exe",
        "/out:" + fixture,
        "/reference:System.IO.Compression.dll",
        "/reference:" + helper,
        source,
      ],
      options,
    );
    await writeFile(fixture + ".config", runtime);
    const nested = join("a".repeat(90), "b".repeat(90), "c".repeat(90), "app.asar");
    const payload = join(folder, "fixture", "resources", nested);
    const missing = join(folder, "fixture", "restore", nested);
    assert.ok(payload.length > 260 && missing.length > 260);
    for (const path of [payload, missing]) await mkdir(dirname(path), { recursive: true });
    await writeFile(payload, "sample");
    await writeFile(missing, "prior");
    await chmod(payload, 0o444);
    execFileSync(fixture, [], options);
    assert.equal(await readFile(payload, "utf8"), "sample");
    assert.equal(await readFile(missing, "utf8"), "prior");
  }
});

test("qualification retains only each candidate's own payload inventory and rejects swapped content", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "gea-inventory-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const output = join(dir, "out");
  await mkdir(output);
  for (const file of ["test.exe", "test.exe.blockmap", "nightly.yml", "result.json"])
    await writeFile(join(output, file), "fixture");
  const inputs = [initial, next].map((version, i) => ({
    packaged: { version },
    windowsInstaller: { version, sha256: "b".repeat(64) },
    sha256: "b".repeat(64),
    runner: { runId: "11" },
    artifact: "test.exe",
    stages: [],
    executable: { sha256: (i ? "c" : "a").repeat(64) },
    appAsar: { sha256: "e".repeat(64) },
  }));
  const retain = (receipt, destination) =>
    retainCandidate(join(dir, destination), receipt, output, join(output, "result.json"), output);
  for (const row of inputs) {
    const version = row.packaged.version;
    const data = Buffer.from(
      [
        "GEA_APPLICATION_MANIFEST_V1",
        "F" + row.executable.sha256,
        "GEA Desktop.exe",
        "F" + row.appAsar.sha256,
        "resources\\app.asar",
        "END",
        "",
      ].join("\r\n"),
      "utf16le",
    );
    await writeFile(join(output, "inventory.txt"), data);
    await writeFile(join(output, "Synear-GEA-" + version + ".msi"), "msi");
    const retained = await retain(row, "cases");
    assert.equal(retained.inventorySha256, createHash("sha256").update(data).digest("hex"));
    assert.deepEqual(await readFile(join(dir, "cases", version, "inventory.txt")), data);
  }
  await assert.rejects(retain(inputs[0], "swapped"), /INVENTORY_IDENTITY/);
});

test("an isolated NSIS package retains only the verified feed, blockmap and one installer and cannot publish", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "gea-nsis-contract-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const version = "0.2.0-rc.2.20261218.906";
  const artifact = "Synear-GEA-" + version + "-win-x64-signed.exe";
  const data = Buffer.from("offline metadata test only");
  const sha512 = createHash("sha512").update(data).digest("base64");
  const sha256 = createHash("sha256").update(data).digest("hex");
  const source = "a".repeat(40);
  const cert = new X509Certificate(await readFile(certumWindowsCertificate));
  const signer = cert.fingerprint.replaceAll(":", "");
  const proof = {
    geaSha: source,
    geaPluginSourceSha: source,
    windowsHost: "win32-x64",
    localCandidate: true,
    publish: false,
    packaged: { version, geaBrandingCommit: source },
    status: "packaged-and-runtime-smoke-passed",
    unsigned: false,
    artifact,
    size: data.length,
    sha256,
    windowsSigning: {
      provider: "windows-store",
      publisher: cert.subject,
      fingerprint: cert.fingerprint256,
      updateUrl: certumWindowsUpdateUrl,
    },
    runner: { runId: "123", runAttempt: "1" },
    inputSha256: sha256,
    executable: { sha256 },
    appAsar: { sha256 },
    stages: ["package-windows", "smoke-windows", "isolated-first-install"].map((name) => ({
      name,
      code: 0,
    })),
  };
  const output = join(dir, "out");
  await mkdir(output);
  const receipt = join(dir, "result.json");
  await writeFile(receipt, JSON.stringify(proof));
  await writeFile(join(output, artifact), data);
  await writeFile(join(output, artifact + ".blockmap"), "map");
  await writeFile(
    join(output, "nightly.yml"),
    JSON.stringify({
      version,
      path: artifact,
      sha512,
      files: [{ url: artifact, sha512, size: data.length }],
    }),
  );
  const plan = await prepareDesktopRelease(output, source, receipt);
  await assert.rejects(publishDesktopRelease(plan), /NOT_PUBLISHABLE/);
  const target = join(dir, "transfer");
  const retain = (identity = signer) => retainNsisCandidate(target, plan, receipt, identity);
  await assert.rejects(retain("0".repeat(40)));
  for (const delta of [
    { windowsInstaller: {} },
    { unsigned: true },
    { publish: true },
    { localCandidate: false },
    { stages: [] },
    { geaPluginSourceSha: "b".repeat(40) },
    { runner: { runId: "123", runAttempt: "2" } },
    { stages: [...proof.stages, { name: "package-msi-update", code: 0 }] },
  ]) {
    await writeFile(receipt, JSON.stringify({ ...proof, ...delta }));
    await assert.rejects(retain());
  }
  await writeFile(receipt, JSON.stringify(proof));
  const row = await retain();
  assert.equal(row.timestampedSigner, signer);
  assert.equal(row.sha256, sha256);
  assert.equal(row.blockmap, plan.files[1].sha256);
  assert.equal(row.feed, plan.files[2].sha256);
  assert.deepEqual(await readFile(join(target, version, "artifacts", artifact)), data);
  await assert.rejects(retain(), /EEXIST/);
  await writeFile(join(output, artifact + ".blockmap"), "changed");
  await assert.rejects(retainNsisCandidate(join(dir, "changed"), plan, receipt, signer));
});
