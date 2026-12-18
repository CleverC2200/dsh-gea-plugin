import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import { readFile, mkdir, writeFile } from "node:fs/promises";
import { resolve, join } from "node:path";
import { writeApplicationManifest } from "./installer-recovery.mjs";
import { buildUpdateWrapper, compileRecovery } from "./windows-update.mjs";
import { packageMsi, verifyInstalledFiles } from "./360-msi.mjs";
if (
  process.env.RUNNER_ENVIRONMENT !== "github-hosted" ||
  process.platform !== "win32" ||
  process.env.GITHUB_REF_NAME !== "codex/gea-360-signed-1215" ||
  process.env.GITHUB_REPOSITORY !== "CleverC2200/dsh-gea-plugin" ||
  process.env.GITHUB_EVENT_NAME !== "workflow_dispatch" ||
  process.env.GITHUB_ACTOR !== "CleverC2200" ||
  !["small", "committed", "rollback", "logon"].includes(process.env.CASE)
)
  throw Error("Isolated Windows only");
const faults = {
  "host-next": ["host-failure", "0.2.0-rc.2.20261215.916"],
  "page-next": ["page-failure", "0.2.0-rc.2.20261215.917"],
  "version-next": ["version-failure", "0.2.0-rc.2.20261215.918"],
};
const fault = process.env.CASE === "small" ? faults[process.argv[4]] : undefined;
const next =
  process.env.CASE === "small" && (["next", "rollback-next"].includes(process.argv[4]) || fault);
const rollbackNext = next && process.argv[4] === "rollback-next";
const desktop = resolve("runtime"),
  folder = resolve(
    fault ? fault[0] : rollbackNext ? "successor-rollback" : next ? "successor" : "candidate",
  ),
  application = resolve("payload");
const manifest = join(folder, "manifest.txt");
const snapshot = join(folder, "previous.txt");
if (process.argv[2] === "snapshot") {
  await writeApplicationManifest("D:\\GEA", snapshot);
} else if (process.argv[2] === "previous") {
  console.log("Verified previous files", await verifyInstalledFiles("D:\\GEA", snapshot));
} else if (process.argv[2] === "verify") {
  console.log("Verified files", await verifyInstalledFiles("D:\\GEA", manifest));
} else {
  const version = fault
    ? fault[1]
    : next
      ? rollbackNext
        ? "0.2.0-rc.2.20261215.915"
        : "0.2.0-rc.2.20261215.914"
      : (process.env.DSH_DESKTOP_BUILD_VERSION ??
        JSON.parse(await readFile(join(desktop, "package.json"))).version);
  const fixture = await readFile("fixture.cs", "utf8");
  if (rollbackNext)
    await writeFile(join(application, "GEA Desktop.exe"), "invalid candidate executable");
  else {
    const source = join(folder + "-fixture.cs");
    await writeFile(
      source,
      fixture
        .replaceAll(
          "@DESKTOP_VERSION@",
          fault?.[0] === "version-failure" ? "0.2.0-rc.2.20261215.913" : version,
        )
        .replaceAll("@HOST_ENABLED@", fault?.[0] === "host-failure" ? "false" : "true")
        .replaceAll("@PAGE_ENABLED@", fault?.[0] === "page-failure" ? "false" : "true"),
    );
    execFileSync(
      join(process.env.WINDIR, "Microsoft.NET/Framework64/v4.0.30319/csc.exe"),
      [
        "/nologo",
        "/target:winexe",
        "/r:System.Windows.Forms.dll",
        "/out:" + join(application, "GEA Desktop.exe"),
        source,
      ],
      { stdio: "inherit" },
    );
  }
  const legacy = JSON.parse(await readFile(new URL("./windows-predecessors.json", import.meta.url)))
    .slice(-2)
    .map((row, i) => ({ ...row, path: process.argv[2 + i] }));
  await mkdir(folder);
  await writeApplicationManifest(application, manifest);
  const { file, incoming, obsolete, readyGate } = await packageMsi({
    desktop,
    folder,
    application,
    version,
    manifest,
    legacy,
    update: true,
    rollbackFixture: process.env.CASE === "rollback",
    prepareReadyGate: ({ incoming, obsolete }) =>
      compileRecovery({ folder, unpacked: application, version, incoming, obsolete }),
  });
  const require = createRequire(join(desktop, "package.json"));
  require("app-builder-lib");
  const nsis = await require("app-builder-lib/out/toolsets/windows.js").getMakeNsisPath();
  await buildUpdateWrapper({
    folder,
    unpacked: application,
    version,
    exe: join(folder, "replay.exe"),
    file,
    makensis: nsis,
    incoming,
    obsolete,
    readyGate,
  });
  if (process.env.CASE === "committed") {
    const path = join(folder, "update.nsi");
    const source = await readFile(path, "utf8");
    const point = "  SetErrorLevel 0\nSectionEnd";
    if (source.split(point).length !== 2) throw Error("FIXTURE_COMMIT_HOOK_DRIFT");
    const pause = [
      "  System::Call 'kernel32::GetCurrentProcessId() i.r2'",
      `  FileOpen $0 "$TEMP\\Synear-GEA-${version}-committed.ready" w`,
      '  FileWrite $0 "$2"',
      "  FileClose $0",
      "  Sleep 15000",
      point,
    ].join("\n");
    await writeFile(path, source.replace(point, pause));
    execFileSync(nsis.path, ["/WX", "/V2", path], {
      env: { ...process.env, ...nsis.env },
      stdio: "inherit",
    });
  }
  if (["logon", "committed"].includes(process.env.CASE)) {
    const path = join(folder, "update.nsi");
    const source = await readFile(path, "utf8");
    const point = "  File /oname=Synear-GEA.msi ";
    if (source.split(point).length !== 2) throw Error("FIXTURE_PREENGINE_HOOK_DRIFT");
    const delay = [
      "  System::Call 'kernel32::GetCurrentProcessId() i.r2'",
      "  System::Call 'kernel32::GetTickCount() i.r3'",
      `  FileOpen $0 "$TEMP\\Synear-GEA-${version}-preengine-$2.ready" w`,
      '  FileWrite $0 "$3"',
      "  FileClose $0",
      "  Sleep 15000",
      "",
    ].join("\n");
    await writeFile(path, source.replace(point, delay + point));
    execFileSync(nsis.path, ["/WX", "/V2", path], {
      env: { ...process.env, ...nsis.env },
      stdio: "inherit",
    });
  }
}
