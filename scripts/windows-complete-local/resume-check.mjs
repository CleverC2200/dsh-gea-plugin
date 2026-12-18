import { createRequire } from "node:module";
import { readFile, mkdir } from "node:fs/promises";
import { resolve, join } from "node:path";
import { writeApplicationManifest } from "./installer-recovery.mjs";
import { buildUpdateWrapper } from "./windows-update.mjs";
import { packageMsi, verifyInstalledFiles } from "./360-msi.mjs";
if (
  process.env.RUNNER_ENVIRONMENT !== "github-hosted" ||
  process.platform !== "win32" ||
  !["codex/gea-msi-resume-1215", "codex/gea-360-accept-1214", "codex/gea-powercut-1215"].includes(
    process.env.GITHUB_REF_NAME,
  )
)
  throw Error("Isolated Windows only");
const desktop = resolve(process.env.CASE === "full" ? "core/apps/desktop" : "runtime"),
  folder = resolve("candidate"),
  application = resolve("payload");
const manifest = join(folder, "manifest.txt");
if (process.argv[2] === "verify") {
  console.log("Verified files", await verifyInstalledFiles("D:\\GEA", manifest));
} else {
  const version =
    process.env.DSH_DESKTOP_BUILD_VERSION ??
    JSON.parse(await readFile(join(desktop, "package.json"))).version;
  const legacy = JSON.parse(await readFile(new URL("./windows-predecessors.json", import.meta.url)))
    .slice(-2)
    .map((row, i) => ({ ...row, path: process.argv[2 + i] }));
  await mkdir(folder);
  await writeApplicationManifest(application, manifest);
  const { file } = await packageMsi({
    desktop,
    folder,
    application,
    version,
    manifest,
    legacy,
    update: true,
  });
  const require = createRequire(join(desktop, "package.json"));
  require("app-builder-lib");
  const nsis = await require("app-builder-lib/out/toolsets/windows.js").getMakeNsisPath();
  await buildUpdateWrapper({
    folder,
    unpacked: application,
    manifest,
    version,
    exe: join(folder, "replay.exe"),
    file,
    makensis: nsis,
  });
}
