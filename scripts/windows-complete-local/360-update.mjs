import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, X509Certificate } from "node:crypto";
import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { stringify } from "yaml";
import { prepareDesktopRelease } from "../desktop-release.mjs";
import { installerVersion } from "./360-migration.mjs";
import { packageMsi } from "./360-msi.mjs";
import { writeApplicationManifest } from "./installer-recovery.mjs";
import { certumWindowsCertificate, createCompanyWindowsSigner } from "./signing.mjs";

assert.equal(process.env.RUNNER_ENVIRONMENT, "github-hosted");
assert.equal(process.platform, "win32");
assert.equal(process.env.GEA_MSI_UPDATE, "true");
const signed = process.env.GEA_WINDOWS_SIGNED === "1";
const desktop = resolve("core/apps/desktop");
const require = createRequire(join(desktop, "package.json"));
const { getMakeNsisPath } = require("app-builder-lib/out/toolsets/windows.js");
const { buildBlockMap } = require("app-builder-lib/out/targets/blockmap/blockmap.js");
const asar = createRequire(require.resolve("app-builder-lib/package.json"))("@electron/asar");
const target = join(desktop, ".desktop-build/targets/win-x64");
const work = join(target, "gea-local");
const unpacked = join(target, signed ? "artifacts" : "unsigned-artifacts", "win-unpacked");
const receipt = JSON.parse(await readFile(join(work, "result.json"), "utf8"));
const [legacy, destination] = process.argv.slice(2);
const initial = "0.2.0-rc.2.20261214.901";
const next = "0.2.0-rc.2.20261214.902";
assert.equal(receipt.status, "packaged-and-runtime-smoke-passed");
assert.equal(receipt.unsigned, !signed);
assert.equal(receipt.publish, false);
assert.equal(receipt.geaSha, process.env.GITHUB_SHA);
assert.equal(receipt.runner.runId, process.env.GITHUB_RUN_ID);
assert.equal(receipt.packaged.version, initial);
const identity = async (path) => ({
  size: (await stat(path)).size,
  sha256: createHash("sha256")
    .update(await readFile(path))
    .digest("hex"),
});
assert.equal(
  (await identity(legacy)).sha256,
  "a3a341f383184ffd53ba09f3187534ac1f234626f9a4f6ab2d59587e9901876b",
);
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
if (signed) {
  assert.equal(receipt.windowsSigning.provider, "windows-store");
  assert.equal(
    receipt.windowsSigning.fingerprint,
    new X509Certificate(await readFile(certumWindowsCertificate)).fingerprint256,
  );
}
const makensis = await getMakeNsisPath();
assert.equal(makensis.path.toLowerCase().endsWith(".exe"), true);
const template = await readFile(resolve("gea/desktop/build/msi-update.nsi"), "utf8");
const candidates = [];
for (const version of [initial, next]) {
  const folder = join(destination, version);
  const output = join(folder, "artifacts");
  await mkdir(output, { recursive: true });
  await mkdir(join(folder, "gea-local"));
  if (version === next) {
    const env = {
      ...process.env,
      DSH_DESKTOP_BUILD_VERSION: version,
      GEA_COMPLETE_SOURCE_SHA: receipt.geaSha,
    };
    if (signed)
      Object.assign(env, {
        DSH_DESKTOP_UNSIGNED: "0",
        DSH_DESKTOP_WINDOWS_CER_FILE: env.GEA_WINDOWS_STORE_CER_FILE,
        DSH_DESKTOP_PACKAGING_RUN_DIR: join(work, "windows-signature-audit"),
      });
    execFileSync(
      process.execPath,
      [
        require.resolve("electron-builder/cli.js"),
        "--config",
        join(work, "gea-builder.mjs"),
        "--win",
        "--x64",
        "--publish",
        "never",
      ],
      { cwd: desktop, env, stdio: "inherit" },
    );
  }
  const executable = join(unpacked, "GEA Desktop.exe");
  const archive = join(unpacked, "resources/app.asar");
  const packaged = JSON.parse(asar.extractFile(archive, "package.json").toString("utf8"));
  assert.equal(packaged.version, version);
  assert.equal(packaged.geaBrandingCommit, receipt.geaSha);
  assert.equal(packaged.dshLocalTestBuild, !signed);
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
  const build = {
    ...receipt,
    packaged,
    artifact,
    ...bytes,
    executable: await identity(executable),
    appAsar: await identity(archive),
  };
  const path = join(folder, "gea-local/result.json");
  await writeFile(path, JSON.stringify(build));
  if (signed) await prepareDesktopRelease(output, receipt.geaSha, path);
  candidates.push({
    version,
    artifact,
    ...bytes,
    upgradeCode,
    exeHash: build.executable.sha256,
    asarHash: build.appAsar.sha256,
    msi: (await identity(file)).sha256,
    feed: (await identity(feed)).sha256,
    blockmap: (await identity(exe + ".blockmap")).sha256,
  });
  console.log("GEA candidate ready", version, signed);
}
await writeFile(
  join(destination, "packages.json"),
  JSON.stringify({ source: receipt.geaSha, run: receipt.runner.runId, signed, candidates }),
  { flag: "wx" },
);
