import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { lstat, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createRequire } from "node:module";

const hooks = fileURLToPath(new URL("../../desktop/build/installer-recovery.nsh", import.meta.url));
const extraction = fileURLToPath(
  new URL("../../desktop/build/installer-extract.nsh", import.meta.url),
);
const nativeExtraction = Symbol.for("gea-desktop/native-installer-extraction");

export function installNativeInstallerExtraction(desktop, manifest) {
  const require = createRequire(join(desktop, "package.json"));
  require("app-builder-lib");
  const { NsisTarget } = require("app-builder-lib/out/targets/nsis/NsisTarget.js");
  const prototype = NsisTarget.prototype;
  if (prototype[nativeExtraction] === manifest) return;
  if (prototype[nativeExtraction] || typeof prototype.buildAppPackage !== "function")
    throw Error("OFFICIAL_INSTALLER_EXTRACTION_ADAPTER_DRIFT");
  const pack = prototype.buildAppPackage;
  prototype.buildAppPackage = async function (appDirectory, ...args) {
    await writeApplicationManifest(appDirectory, manifest);
    return pack.call(this, appDirectory, ...args);
  };
  prototype[nativeExtraction] = manifest;
}

export async function writeApplicationManifest(appDirectory, destination) {
  const lines = ["GEA_APPLICATION_MANIFEST_V1"];
  async function visit(directory, prefix = "") {
    for (const name of (await readdir(directory)).sort()) {
      const relative = prefix + name;
      if (
        relative.length > 900 ||
        name.includes("\\") ||
        [...name].some((char) => char.charCodeAt(0) < 32)
      )
        throw Error("APPLICATION_MANIFEST_PATH_UNSUPPORTED: " + relative);
      const path = join(directory, name);
      const entry = await lstat(path);
      if (entry.isSymbolicLink() || (!entry.isDirectory() && !entry.isFile()))
        throw Error("APPLICATION_MANIFEST_ENTRY_UNSUPPORTED: " + relative);
      if (entry.isDirectory()) {
        lines.push("D", relative);
        await visit(path, relative + "\\");
      } else {
        const hash = createHash("sha256");
        for await (const chunk of createReadStream(path)) hash.update(chunk);
        lines.push("F" + hash.digest("hex"), relative);
      }
    }
  }
  await visit(appDirectory);
  lines.push("END", "");
  await writeFile(destination, Buffer.from(lines.join("\r\n"), "utf16le"));
}

function replaceOnce(source, anchor, replacement) {
  if (source.split(anchor).length !== 2) throw Error("OFFICIAL_INSTALLER_RECOVERY_ADAPTER_DRIFT");
  return source.replace(anchor, () => replacement);
}

export function recoverableDirectoryInstaller(source) {
  const fallback = [
    '    nsExec::ExecToStack \'"$PLUGINSDIR\\dsh-7za.exe" x -y -bd -bb0 "-o$INSTDIR" "${FILE}"\'',
    "    Pop $R0",
    "    Pop $R1",
  ].join("\n");
  source = replaceOnce(
    source.replaceAll("\r\n", "\n"),
    fallback,
    '    !error "GEA_NATIVE_INSTALLER_EXTRACTION_REQUIRED"',
  );
  source = replaceOnce(
    source,
    '  StrCpy $dshNewDirectory "$INSTDIR.new-$0"',
    [
      "  StrCpy $1 $0 8 1",
      "  StrCpy $2 $0 8 29",
      '  StrCpy $dshNewDirectory "$INSTDIR.new-$1$2"',
    ].join("\n"),
  );
  const extractor = '  File /oname=$PLUGINSDIR\\dsh-7za.exe "${DSH_SEVENZIP_PATH}"';
  let installer = replaceOnce(
    source.replaceAll("\r\n", "\n"),
    "  CreateDirectory $dshNewDirectory",
    "  Call GeaCreateStage",
  );
  installer = replaceOnce(
    installer,
    extractor,
    [
      "  Call GeaStartDirectoryRecovery",
      "  ${If} ${Errors}",
      "    Call dshRollbackDirectories",
      "    Call GeaAbortInstall",
      "  ${EndIf}",
    ].join("\n"),
  );
  installer = replaceOnce(
    installer,
    "Function dshPromoteDirectories",
    "Function GeaPromoteDirectories",
  );
  const operation = installer.includes("!macro dshDirectoryOperation ");
  const backup = operation
    ? '    !insertmacro dshDirectoryOperation "$dshDirectorySource" "$dshDirectoryDestination" $dshDirectoryError "backup"'
    : "    Rename $dshFinalDirectory $dshOldDirectory";
  installer = replaceOnce(
    installer,
    backup,
    [
      "    Call GeaWaitDirectoryRecovery",
      "    ${If} ${Errors}",
      "      Call dshRollbackDirectories",
      "      SetErrors",
      "      Return",
      "    ${EndIf}",
      operation
        ? backup
        : '    !insertmacro GEA_MOVE_DIRECTORY backup "无法备份原安装目录" $dshFinalDirectory $dshOldDirectory',
    ].join("\n"),
  );
  if (!operation) {
    installer = replaceOnce(
      installer,
      "  Rename $dshNewDirectory $dshFinalDirectory",
      '  !insertmacro GEA_MOVE_DIRECTORY activate "无法启用新安装目录" $dshNewDirectory $dshFinalDirectory',
    );
    installer = replaceOnce(
      installer,
      "    Rename $dshOldDirectory $dshFinalDirectory",
      '    !insertmacro GEA_MOVE_DIRECTORY restore "未能恢复原安装目录，请保留备份" $dshOldDirectory $dshFinalDirectory',
    );
  }
  const cleanup = '    RMDir /r "\\\\?\\$dshOldDirectory"';
  return replaceOnce(installer, cleanup, "    Call GeaClearDirectoryRecovery\n" + cleanup);
}

export function recoverableInstaller(source, directories) {
  const include = '!include "${__FILEDIR__}\\installer-directories.nsh"';
  let installer = replaceOnce(
    source.replaceAll("\r\n", "\n"),
    include,
    '!include "' + directories + '"',
  );
  const retry = fileURLToPath(new URL("../../desktop/build/installer-retry.nsh", import.meta.url));
  const report = installer.includes("!macro customInstallerDirectoryFailed")
    ? "\n  ${EndIf}\n  System::Call '$PLUGINSDIR\\window-frame.dll::InstallerReportExtractFailure"
    : "";
  installer = replaceOnce(
    installer,
    "  ${If} ${Silent}\n    StrCpy $1 0" + report,
    "  ${If} ${Silent}\n  ${OrIf} $geaRetryChoice != 0\n    StrCpy $1 0" + report,
  );
  const oldExtraction = installer.match(
    /!macro customInstallerExtract Archive\n[\s\S]*?\n!macroend/gu,
  );
  if (oldExtraction?.length !== 1) throw Error("OFFICIAL_INSTALLER_RECOVERY_ADAPTER_DRIFT");
  installer = replaceOnce(
    installer,
    oldExtraction[0],
    [
      '!include "' + retry + '"',
      "!macro customInstallerExtract Archive",
      '  !insertmacro GeaExtractWithRetry "${Archive}"',
      "!macroend",
      "!macro GeaExtractOnce Archive",
      "  !insertmacro InstallerPublishStage 1",
      '  !insertmacro GEA_EXTRACT_APPLICATION "${Archive}"',
      "!macroend",
    ].join("\n"),
  );
  const checkRunning = "    Function InstallerCheckAppRunning";
  const initialized = replaceOnce(
    installer,
    checkRunning,
    "    !insertmacro GEA_INSTALLER_RECOVERY_FUNCTIONS\n    !insertmacro GEA_INSTALLER_EXTRACTION_FUNCTIONS\n" +
      checkRunning,
  );
  const running = '      MessageBox MB_OK|MB_ICONINFORMATION "$(INSTALLER_RUNNING)" /SD IDOK';
  const checked = replaceOnce(
    initialized,
    running,
    [
      "      !ifndef BUILD_UNINSTALLER",
      '        !insertmacro GEA_FAILURE running "$(INSTALLER_RUNNING)" "-"',
      "      !endif",
      running,
    ].join("\n"),
  );
  const selectedPath = "  StrCpy $InstallerPath $INSTDIR";
  return (
    '!include "' +
    hooks +
    '"\n!include "' +
    extraction +
    '"\n' +
    replaceOnce(
      checked,
      selectedPath,
      selectedPath + "\n  !insertmacro GEA_RESTORE_REGISTERED_DIRECTORY",
    )
  );
}
