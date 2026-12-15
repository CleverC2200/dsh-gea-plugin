import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, readFile, stat, writeFile, rename, copyFile, link, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { installerVersion } from "./360-migration.mjs";
import { packageMsi } from "./360-msi.mjs";
import { writeApplicationManifest } from "./installer-recovery.mjs";
import { certumWindowsCertificate, createCompanyWindowsSigner } from "./signing.mjs";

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
  for (const key of ["sha256", "inputSha256"]) {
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
  const rows = JSON.parse(
    await readFile(new URL("./windows-predecessors.json", import.meta.url), "utf8"),
  );
  await mkdir(directory, { recursive: true });
  const installers = [];
  for (const row of rows) {
    const { version, source, sha256 } = row;
    installerVersion(version);
    assert.match(source, /^[a-f0-9]{40}$/);
    const name = "Synear-GEA-" + version + "-win-x64-signed.exe";
    const path = join(directory, name);
    const response = await fetch(
      "https://synear-gea.oss-cn-hangzhou.aliyuncs.com/client-release/raw/" +
        source +
        "/desktop/" +
        name,
      { redirect: "error", signal: AbortSignal.timeout(240000) },
    );
    assert.equal(response.status, 200);
    const bytes = Buffer.from(await response.arrayBuffer());
    assert.equal(createHash("sha256").update(bytes).digest("hex"), sha256);
    await writeFile(path, bytes, { flag: "wx" });
    installers.push({ version, path, sha256 });
  }
  return installers;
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
  const template = await readFile(
    new URL("../../desktop/build/msi-update.nsi", import.meta.url),
    "utf8",
  );
  await mkdir(folder, { recursive: true });
  const { stringify } = await import("yaml");
  const manifest = join(folder, "inventory.txt");
  await writeApplicationManifest(unpacked, manifest);
  const { file, upgradeCode } = await packageMsi({
    desktop,
    folder,
    application: unpacked,
    version,
    manifest,
    legacy,
    update: true,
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
  const nsi = join(folder, "update.nsi");
  const script = template
    .replaceAll("@EXE@", exe)
    .replaceAll("@MSI@", file)
    .replaceAll("@DISPLAY@", version)
    .replaceAll("@VERSION@", installerVersion(version));
  await writeFile(nsi, "\uFEFF" + script, { flag: "wx" });
  execFileSync(makensis.path, ["/WX", "/V2", nsi], {
    env: { ...process.env, ...makensis.env },
    stdio: "inherit",
  });
  if (sign) await sign({ hash: "sha256", path: exe });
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
  const dir = join(destination, version);
  await mkdir(join(dir, "artifacts"), { recursive: true });
  await mkdir(join(dir, "gea-local"));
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
    phases: receipt.stages.filter((stage) => stage.code === 0).map((stage) => stage.name),
    exeHash: receipt.executable.sha256,
    asarHash: receipt.appAsar.sha256,
  };
}
