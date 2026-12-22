import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, X509Certificate } from "node:crypto";
import { mkdir, readFile, stat, writeFile, rename, copyFile, link, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { basename, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import catalog from "./windows-predecessors.json" with { type: "json" };
import {
  immutableRuntime,
  installerVersion,
  legacyInstallerFiles,
  migrationFiles,
} from "./360-migration.mjs";
import { packageMsi, parseInventory } from "./360-msi.mjs";
import { writeApplicationManifest } from "./installer-recovery.mjs";
import { certumWindowsCertificate, createCompanyWindowsSigner } from "./signing.mjs";

export async function verifySetupFeed(metadata, version, artifact) {
  const name = basename(artifact);
  const sha512 = createHash("sha512")
    .update(await readFile(artifact))
    .digest("base64");
  const size = (await stat(artifact)).size;
  const file = metadata.files?.[0];
  if (
    metadata.version !== version ||
    metadata.files?.length !== 1 ||
    file?.url !== name ||
    file.sha512 !== sha512 ||
    file.size !== size ||
    metadata.path !== name ||
    metadata.sha512 !== sha512
  )
    throw Error("DESKTOP_SIGNED_UPDATE_METADATA_MISMATCH");
}

export function candidateSequence(version, next) {
  if (next === undefined) return [version];
  const order = (item) =>
    installerVersion(item)
      .split(".")
      .reduce((total, n) => total * 65536 + Number(n), 0);
  assert.ok(order(next) > order(version), "NEXT_VERSION_REQUIRED");
  return [version, next];
}

export function verifyCandidatePair(pair) {
  assert.equal(pair.length, 2);
  const [first, second] = pair;
  candidateSequence(first.version, second.version);
  for (const key of ["run", "source", "signed"]) assert.equal(first[key], second[key]);
  for (const key of ["sha256", "inputSha256", "inventorySha256"]) {
    for (const candidate of pair) assert.match(candidate[key], /^[a-f0-9]{64}$/);
    assert.notEqual(first[key], second[key]);
  }
  for (const candidate of pair)
    for (const phase of [
      "package-windows",
      "smoke-windows",
      "isolated-first-install",
      "package-msi-update",
    ])
      assert.ok(candidate.phases.includes(phase), "CANDIDATE_STAGE_MISSING");
}

const identity = async (path) => ({
  size: (await stat(path)).size,
  sha256: createHash("sha256")
    .update(await readFile(path))
    .digest("hex"),
});

export async function loadPredecessors(directory) {
  const base = catalog.at(-1);
  const { version, source, url } = base;
  installerVersion(version);
  assert.match(source, /^[a-f0-9]{40}$/);
  const name = "Synear-GEA-" + version + "-win-x64-signed.exe";
  assert.equal(
    url,
    "https://synear-gea.oss-cn-hangzhou.aliyuncs.com/client-release/raw/" +
      source +
      "/desktop/" +
      name,
  );
  await mkdir(directory, { recursive: true });
  const path = join(directory, name);
  const response = await fetch(url, { redirect: "error", signal: AbortSignal.timeout(240000) });
  assert.equal(response.status, 200);
  await writeFile(path, response.body, { flag: "wx" });
  const [layout] = await migrationFiles([{ ...base, path }], directory, []);
  return historicalLayouts(layout.files);
}

export async function historicalLayouts(basePaths) {
  const changes = JSON.parse(
    await readFile(new URL("./360-layout-changes.json", import.meta.url), "utf8"),
  );
  const variable = new Set(changes.flatMap((group) => group.paths));
  const common = basePaths.filter((file) => !variable.has(file));
  return catalog.map((row) => ({
    version: row.version,
    sha256: row.sha256,
    paths: common.concat(
      changes
        .filter((group) => group.versions.includes(row.version))
        .flatMap((group) => group.paths),
    ),
  }));
}

export function rollbackInventory(incoming, obsolete) {
  const lines = incoming.map(
    (line) => (immutableRuntime(line) ? "I|" : "P|") + line.slice(1, 65) + "|" + line.slice(66),
  );
  for (const { version, files } of obsolete) {
    const old = catalog.find((row) => row.version === version);
    assert.ok(old, "UNKNOWN_PREDECESSOR");
    lines.push(["V", version, old.exeHash, old.asarHash].join("|"));
    for (const file of [...legacyInstallerFiles, ...files])
      lines.push(["F", version, file].join("|"));
  }
  return lines.join("\n");
}

export async function recoveryCompilation({ folder, unpacked, version, incoming, obsolete }) {
  const inventory = join(folder, "rollback.txt");
  await writeFile(inventory, rollbackInventory(incoming, obsolete), {
    flag: "wx",
  });
  const helper = join(folder, "GEA-Recovery.exe");
  await writeFile(
    helper + ".config",
    '<configuration><runtime><AppContextSwitchOverrides value="Switch.System.IO.UseLegacyPathHandling=false;Switch.System.IO.BlockLongPaths=false"/></runtime></configuration>',
    { flag: "wx" },
  );
  const config = join(folder, "Payload.cs");
  const executable = await identity(join(unpacked, "GEA Desktop.exe"));
  const archive = await identity(join(unpacked, "resources/app.asar"));
  const msiVersion = installerVersion(version);
  await writeFile(
    config,
    `[assembly: System.Reflection.AssemblyCompany("思念食品有限公司")]
[assembly: System.Reflection.AssemblyCopyright("Copyright © 思念食品有限公司")]
[assembly: System.Reflection.AssemblyFileVersion("${msiVersion}.0")]
[assembly: System.Reflection.AssemblyInformationalVersion("${version}")]
namespace GeaUpdate { static class Payload { public const string Version="${version}", Exe="${executable.sha256}", Archive="${archive.sha256}"; } }`,
  );
  return {
    helper,
    msiVersion,
    compiler:
      process.platform === "win32"
        ? join(process.env.SystemRoot, "Microsoft.NET/Framework64/v4.0.30319/csc.exe")
        : undefined,
    args: [
      "/nologo",
      "/target:winexe",
      "/platform:x64",
      "/optimize+",
      "/reference:System.Management.dll",
      "/reference:System.Windows.Forms.dll",
      "/reference:System.Drawing.dll",
      "/codepage:65001",
      "/reference:System.Runtime.Serialization.dll",
      "/reference:System.IO.Compression.dll",
      "/resource:" + inventory + ",Rollback.txt",
      "/out:" + helper,
      fileURLToPath(new URL("../../desktop/build/PostCommitRecovery.cs", import.meta.url)),
      fileURLToPath(new URL("../../desktop/build/RollbackFiles.cs", import.meta.url)),
      fileURLToPath(new URL("../../desktop/build/ManagedInstallation.cs", import.meta.url)),
      config,
      fileURLToPath(new URL("../../desktop/build/UpdateRecovery.cs", import.meta.url)),
      fileURLToPath(new URL("../../desktop/build/UpdateProgress.cs", import.meta.url)),
      fileURLToPath(new URL("../../desktop/build/InstalledFiles.cs", import.meta.url)),
      fileURLToPath(new URL("../../desktop/build/UserInstall.cs", import.meta.url)),
      fileURLToPath(new URL("../../desktop/build/InstallationReadiness.cs", import.meta.url)),
      fileURLToPath(new URL("../../desktop/build/ReadinessChannel.cs", import.meta.url)),
      fileURLToPath(new URL("../../desktop/build/UpdateInstallation.cs", import.meta.url)),
      fileURLToPath(new URL("../../desktop/build/RebootContinuation.cs", import.meta.url)),
      fileURLToPath(new URL("../../desktop/build/InstallerSource.cs", import.meta.url)),
      fileURLToPath(new URL("../../desktop/build/InstallShortcuts.cs", import.meta.url)),
      fileURLToPath(new URL("../../desktop/build/WindowsCompiler.cs", import.meta.url)),
    ],
  };
}

export async function compileRecovery(options, sign) {
  const { helper, compiler, args } = await recoveryCompilation(options);
  execFileSync(compiler, args, { stdio: "inherit" });
  if (sign) await sign({ hash: "sha256", path: helper });
  return helper;
}

export async function buildUpdateWrapper({
  folder,
  unpacked,
  version,
  exe,
  file,
  makensis,
  sign,
  incoming,
  obsolete,
  readyGate,
}) {
  const msiVersion = installerVersion(version);
  const helper =
    readyGate ??
    (await compileRecovery(
      {
        folder,
        unpacked,
        version,
        incoming,
        obsolete,
      },
      sign,
    ));
  const template = await readFile(
    new URL("../../desktop/build/msi-update.nsi", import.meta.url),
    "utf8",
  );
  const nsi = join(folder, "update.nsi");
  const script = template
    .replaceAll("@EXE@", exe)
    .replaceAll("@FILENAME@", basename(exe))
    .replaceAll("@MSI@", file)
    .replaceAll("@RECOVERY@", helper)
    .replaceAll("@DISPLAY@", version)
    .replaceAll("@VERSION@", msiVersion);
  await writeFile(nsi, "\uFEFF" + script, { flag: "wx" });
  execFileSync(makensis.path, ["/WX", "/V2", nsi], {
    env: { ...process.env, ...makensis.env },
    stdio: "inherit",
  });
  if (sign) await sign({ hash: "sha256", path: exe });
}

export async function packageWindowsUpdate({ desktop, version, output, folder, legacy, signed }) {
  const require = createRequire(join(desktop, "package.json"));
  const { getMakeNsisPath } = require("app-builder-lib/out/toolsets/windows.js");
  const { buildBlockMap } = require("app-builder-lib/out/targets/blockmap/blockmap.js");
  const unpacked = join(output, "win-unpacked");
  const signingTools = signed
    ? await import(pathToFileURL(join(desktop, "scripts/windows-sign.mjs")).href)
    : null;
  const sign = signed
    ? createCompanyWindowsSigner({
        certificateFile: certumWindowsCertificate,
        signingEnvironment: signingTools.scrubWindowsSigningEnvironment(process.env),
        repairExecutable: async (file) => {
          if (file.endsWith(".exe")) await signingTools.repairDanglingAuthenticodeDirectory(file);
        },
      })
    : undefined;

  const makensis = await getMakeNsisPath();
  assert.ok(makensis.path.toLowerCase().endsWith(".exe"));

  await mkdir(folder, { recursive: true });
  const { stringify } = await import("yaml");
  const manifest = join(folder, "inventory.txt");
  await writeApplicationManifest(unpacked, manifest);
  const { file, upgradeCode, incoming, obsolete, readyGate } = await packageMsi({
    desktop,
    folder,
    application: unpacked,
    version,
    manifest,
    legacy,
    update: true,
    prepareReadyGate: ({ incoming, obsolete }) =>
      compileRecovery({ folder, unpacked, version, incoming, obsolete }, sign),
  });
  if (sign) await sign({ hash: "sha256", path: file });
  const artifact =
    "Synear-GEA-" + version + "-win-x64-" + (signed ? "signed" : "unsigned") + ".exe";
  const exe = join(output, artifact);
  const original = signed
    ? artifact
    : artifact.replace("-unsigned.exe", "-complete-local-unsigned.exe");
  for (const filename of [original, original + ".blockmap", "nightly.yml"]) {
    try {
      await rename(join(output, filename), join(folder, "builder-" + filename));
    } catch (error) {
      if (error.code !== "ENOENT" || filename === original) throw error;
    }
  }
  await buildUpdateWrapper({
    folder,
    unpacked,
    version,
    exe,
    file,
    makensis,
    sign,
    readyGate,
    incoming,
    obsolete,
  });
  const { sha512, size } = await buildBlockMap(exe, "gzip", exe + ".blockmap");
  const bytes = await identity(exe);
  assert.equal(size, bytes.size);
  const feed = join(output, "nightly.yml");
  await writeFile(
    feed,
    stringify({
      version,
      files: [{ url: artifact, sha512, size }],
      path: artifact,
      sha512,
      releaseDate: new Date().toISOString(),
    }),
  );

  return {
    artifact,
    ...bytes,
    upgradeCode,
    msi: (await identity(file)).sha256,
    feed: (await identity(feed)).sha256,
    blockmap: (await identity(exe + ".blockmap")).sha256,
  };
}

async function retainFile(source, target) {
  try {
    await link(source, target);
  } catch (error) {
    if (error.code !== "EXDEV") throw error;
    await copyFile(source, target);
  }
}

export async function retainCandidate(destination, receipt, output, receiptPath, folder) {
  const version = receipt.packaged.version;
  assert.equal(receipt.windowsInstaller.version, version);
  assert.equal(receipt.sha256, receipt.windowsInstaller.sha256);
  const inventory = await readFile(join(folder, "inventory.txt"));
  const files = parseInventory(inventory);
  assert.ok(
    files.includes("F" + receipt.executable.sha256 + " GEA Desktop.exe") &&
      files.includes("F" + receipt.appAsar.sha256 + " resources\\app.asar"),
    "INVENTORY_IDENTITY_MISMATCH",
  );
  const dir = join(destination, version);
  await mkdir(join(dir, "artifacts"), { recursive: true });
  await mkdir(join(dir, "gea-local"));
  await writeFile(join(dir, "inventory.txt"), inventory, { flag: "wx" });
  for (const name of [receipt.artifact, receipt.artifact + ".blockmap", "nightly.yml"]) {
    await retainFile(join(output, name), join(dir, "artifacts", name));
  }
  const msi = "Synear-GEA-" + version + ".msi";
  await retainFile(join(folder, msi), join(dir, msi));
  await copyFile(receiptPath, join(dir, "gea-local/result.json"));
  if (process.env.RUNNER_ENVIRONMENT === "github-hosted" && process.env.GEA_MSI_UPDATE === "true") {
    await rm(join(output, "win-unpacked"), { recursive: true, force: true });
    const intermediate = receipt.unsigned
      ? receipt.artifact.replace("-unsigned.exe", "-complete-local-unsigned.exe")
      : receipt.artifact;
    for (const name of [intermediate, intermediate + ".blockmap", "nightly.yml"])
      await rm(join(folder, "builder-" + name), { force: true });
  }
  return {
    ...receipt.windowsInstaller,
    source: receipt.geaSha,
    run: receipt.runner.runId,
    signed: !receipt.unsigned,
    inputSha256: receipt.inputSha256,
    inventorySha256: createHash("sha256").update(inventory).digest("hex"),
    phases: receipt.stages.filter((stage) => stage.code === 0).map((stage) => stage.name),
    exeHash: receipt.executable.sha256,
    asarHash: receipt.appAsar.sha256,
  };
}

export async function retainNsisCandidate(destination, plan, receiptPath, timestampedSigner) {
  const proof = JSON.parse(await readFile(receiptPath, "utf8"));
  assert.ok(
    plan.localCandidate === true && proof.localCandidate === true && proof.publish === false,
    "ISOLATION_REQUIRED",
  );
  assert.ok(
    proof.unsigned === false && proof.windowsSigning?.provider === "windows-store",
    "SIGNED_NSIS_REQUIRED",
  );
  assert.equal(
    timestampedSigner,
    new X509Certificate(await readFile(certumWindowsCertificate)).fingerprint.replaceAll(":", ""),
  );
  assert.equal(proof.windowsInstaller, undefined, "MSI_EXCLUDED");
  assert.equal(proof.runner.runAttempt, "1");
  assert.match(proof.runner.runId, /^[1-9][0-9]*$/);
  assert.equal(plan.sourceSha, proof.geaSha);
  assert.equal(proof.geaPluginSourceSha, proof.geaSha);
  assert.equal(proof.packaged.geaBrandingCommit, proof.geaSha);
  assert.equal(plan.version, proof.packaged.version);
  assert.equal(plan.version, "0.2.0-rc.2.20261218.906");
  const phases = proof.stages.filter((stage) => stage.code === 0).map((stage) => stage.name);
  assert.ok(!proof.stages.some((stage) => stage.name === "package-msi-update"), "MSI_EXCLUDED");
  for (const name of ["package-windows", "smoke-windows", "isolated-first-install"])
    assert.ok(phases.includes(name), "CANDIDATE_STAGE_MISSING");
  const artifact = "Synear-GEA-" + plan.version + "-win-x64-signed.exe";
  assert.equal(proof.artifact, artifact);
  assert.deepEqual(
    plan.files.map((file) => file.name),
    [artifact, artifact + ".blockmap", "nightly.yml"],
  );
  const [setup, blockmap, feed] = plan.files;
  assert.equal(setup.sha256, proof.sha256);
  const dir = join(destination, plan.version);
  await mkdir(destination);
  await mkdir(dir);
  await mkdir(join(dir, "artifacts"));
  await mkdir(join(dir, "gea-local"));
  for (const file of plan.files) {
    const target = join(dir, "artifacts", file.name);
    await retainFile(file.path, target);
    assert.deepEqual(await identity(target), { size: file.size, sha256: file.sha256 });
  }
  await writeFile(join(dir, "gea-local/result.json"), JSON.stringify(proof), { flag: "wx" });
  return {
    source: proof.geaSha,
    run: proof.runner.runId,
    signed: true,
    version: plan.version,
    artifact,
    sha256: setup.sha256,
    blockmap: blockmap.sha256,
    feed: feed.sha256,
    inputSha256: proof.inputSha256,
    exeHash: proof.executable.sha256,
    asarHash: proof.appAsar.sha256,
    timestampedSigner,
    phases,
  };
}
