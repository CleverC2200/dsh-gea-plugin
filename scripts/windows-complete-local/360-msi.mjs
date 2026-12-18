import { existsSync } from "node:fs";
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { writeApplicationManifest } from "./installer-recovery.mjs";

import { migrationFiles, prepareMigration } from "./360-migration.mjs";

async function inventory(path, expectedDigest) {
  const bytes = await readFile(path);
  if (
    expectedDigest !== undefined &&
    createHash("sha256").update(bytes).digest("hex") !== expectedDigest
  ) {
    throw Error("INVENTORY_DIGEST_MISMATCH");
  }
  return parseInventory(bytes);
}

export function parseInventory(bytes) {
  const lines = bytes.toString("utf16le").split("\r\n");
  if (
    lines[0] !== "GEA_APPLICATION_MANIFEST_V1" ||
    lines.at(-2) !== "END" ||
    lines.length % 2 !== 1
  )
    throw Error("INVALID_PAYLOAD_INVENTORY");
  const entries = [];
  for (let i = 1; i < lines.length - 2; i += 2) {
    if (lines[i] === "D") continue;
    if (!/^F[0-9a-f]{64}$/.test(lines[i]) || !lines[i + 1])
      throw Error("INVALID_PAYLOAD_INVENTORY");
    entries.push(lines[i] + " " + lines[i + 1]);
  }
  if (!entries.length) throw Error("EMPTY_PAYLOAD_INVENTORY");
  return entries;
}

export async function verifyInstalledFiles(directory, manifest, expectedDigest) {
  const temp = await mkdtemp(join(tmpdir(), "gea-verify-"));
  try {
    const actual = join(temp, "installed.txt");
    await writeApplicationManifest(directory, actual);
    const expected = await inventory(manifest, expectedDigest);
    const installed = await inventory(actual);
    if (expected.length !== installed.length || expected.some((v, i) => v !== installed[i])) {
      const expectedFiles = new Map(expected.map((entry) => [entry.slice(66), entry]));
      const installedFiles = new Map(installed.map((entry) => [entry.slice(66), entry]));
      const missing = expected.filter((entry) => !installedFiles.has(entry.slice(66))).length;
      const changed = expected.filter(
        (entry) =>
          installedFiles.has(entry.slice(66)) && installedFiles.get(entry.slice(66)) !== entry,
      ).length;
      const unexpected = installed.filter((entry) => !expectedFiles.has(entry.slice(66))).length;
      throw Error(
        `PAYLOAD_MISMATCH expected=${expected.length} actual=${installed.length} missing=${missing} changed=${changed} unexpected=${unexpected}`,
      );
    }
    return installed.length;
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
}

export async function verifyCandidateFiles(directory, temp, version, digest) {
  if (!/^0\.2\.0-rc\.2\.2026\d{4}\.\d{1,3}$/.test(version) || !/^[a-f0-9]{64}$/.test(digest)) {
    throw Error("CANDIDATE_INVENTORY_REQUIRED");
  }
  return verifyInstalledFiles(
    directory,
    join(temp, "gea-updates", version, "inventory.txt"),
    digest,
  );
}

async function buildMsi(desktop, target) {
  const receipt = JSON.parse(await readFile(join(target, "gea-local/result.json"), "utf8"));
  if (
    receipt.status !== "packaged-and-runtime-smoke-passed" ||
    !receipt.unsigned ||
    receipt.publish !== false ||
    receipt.geaSha !== process.env.GITHUB_SHA ||
    receipt.runner.runId !== process.env.GITHUB_RUN_ID
  )
    throw Error("CANDIDATE_REQUIRED");
  const { file, upgradeCode, obsolete } = await packageMsi({
    desktop,
    folder: join(target, "msi-candidate"),
    application: join(target, "unsigned-artifacts/win-unpacked"),
    version: receipt.packaged.version,
    manifest: join(target, "gea-local/gea-application-manifest.txt"),
    legacy: process.env.GEA_MSI_MIGRATE === "true" ? process.argv[3] : undefined,
  });
  const sha256 = createHash("sha256")
    .update(await readFile(file))
    .digest("hex");
  await writeFile(
    join(target, "msi-candidate/receipt.json"),
    JSON.stringify({
      sha256,
      migrate: Boolean(obsolete),
      upgradeCode,
      obsoleteFiles: obsolete?.length,
      source: receipt.geaSha,
      run: receipt.runner.runId,
    }),
    { flag: "wx" },
  );
}

export async function packageMsi({
  desktop,
  folder,
  application,
  version,
  manifest,
  legacy,
  update = false,
  rollbackFixture = false,
  rebootFixture = false,
  prepareReadyGate,
}) {
  if (update && !legacy?.length) throw Error("INVALID_LEGACY_SOURCES");
  const require = createRequire(join(desktop, "package.json"));
  const { build, Platform, Arch } = require("electron-builder");
  const name = update ? "Synear-GEA-" + version + ".msi" : "Synear-GEA-unsigned.msi";
  const scratch = await mkdtemp(resolve("gea-msi-"));
  const shortPath = join(scratch, "app");
  let file;
  const upgradeCode = "7E98AC80-167F-59F5-BF5A-36E69C34FFED";
  const migrate = Boolean(legacy);
  let obsolete;
  let incoming;
  let readyGate;
  try {
    if (migrate) {
      incoming = await inventory(manifest);
      obsolete = await migrationFiles(
        legacy,
        scratch,
        incoming.map((line) => line.slice(66)),
      );
    }
    if (prepareReadyGate) readyGate = await prepareReadyGate({ incoming, obsolete });
    await rename(application, shortPath);
    [file] = await build({
      projectDir: desktop,
      prepackaged: shortPath,
      targets: Platform.WINDOWS.createTarget(["msi"], Arch.x64),
      publish: "never",
      config: {
        ...(migrate
          ? {
              msiProjectCreated: (project) =>
                prepareMigration(project, obsolete, update ? version : undefined, {
                  rollbackFixture,
                  rebootFixture,
                  incoming,
                  readyGate,
                }),
            }
          : {}),
        appId: "com.cleverc2200.gea.desktop",
        productName: "Synear GEA",
        executableName: "GEA Desktop",
        extraMetadata: { version, author: "思念食品有限公司" },
        directories: { output: folder },
        win: { icon: resolve("gea/desktop/build/icon.png"), executableName: "GEA Desktop" },
        msi: {
          upgradeCode,
          perMachine: false,
          oneClick: true,
          runAfterFinish: false,
          createDesktopShortcut: !migrate,
          createStartMenuShortcut: !migrate,
          shortcutName: "Synear GEA",
          artifactName: name,
        },
        publish: null,
      },
    });
  } finally {
    if (existsSync(shortPath)) await rename(shortPath, application);
    await rm(scratch, { recursive: true });
  }
  if (file !== join(folder, name)) throw Error("UNEXPECTED_MSI_ARTIFACT");
  return { file, upgradeCode, obsolete, incoming, readyGate };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (
    process.env.RUNNER_ENVIRONMENT !== "github-hosted" ||
    process.platform !== "win32" ||
    (process.env.GEA_WINDOWS_SIGNED !== "0" &&
      !(process.env.GEA_MSI_UPDATE === "true" && process.argv[2] === "verify"))
  )
    throw Error("ISOLATED_WINDOWS_CANDIDATE_REQUIRED");
  const desktop = resolve("core/apps/desktop");
  const target = join(desktop, ".desktop-build/targets/win-x64");
  if (process.argv[2] === "package") await buildMsi(desktop, target);
  else if (process.argv[2] === "snapshot")
    await writeApplicationManifest("D:\\GEA", join(tmpdir(), "gea-old.txt"));
  else if (process.argv[2] === "rollback")
    console.log(await verifyInstalledFiles("D:\\GEA", join(tmpdir(), "gea-old.txt")));
  else if (process.argv[2] === "verify") {
    const [version, digest] = process.argv.slice(3);
    const isolated = process.env.GEA_WINDOWS_SIGNED !== "0" || version !== undefined;
    console.log(
      isolated
        ? await verifyCandidateFiles("D:\\GEA", process.env.RUNNER_TEMP, version, digest)
        : await verifyInstalledFiles(
            "D:\\GEA",
            join(target, "gea-local/gea-application-manifest.txt"),
          ),
    );
  } else throw Error("INVALID_CHECK");
}
