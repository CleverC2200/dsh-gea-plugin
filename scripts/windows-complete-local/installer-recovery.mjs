import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { lstat, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createRequire } from "node:module";

const hooks = fileURLToPath(
  new URL("../../desktop/build/installer-recovery.nsh", import.meta.url),
);
const extraction = fileURLToPath(
  new URL("../../desktop/build/installer-extract.nsh", import.meta.url),
);
const nativeExtraction = Symbol.for("gea-desktop/native-installer-extraction");

export function installNativeInstallerExtraction(desktop, manifest) {
  const require = createRequire(join(desktop, "package.json"));
  require("app-builder-lib");
  const {
    NsisTarget,
  } = require("app-builder-lib/out/targets/nsis/NsisTarget.js");
  const prototype = NsisTarget.prototype;
  if (prototype[nativeExtraction] === manifest) return;
  if (
    prototype[nativeExtraction] ||
    typeof prototype.buildAppPackage !== "function"
  )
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
      if (/[\\\u0000-\u001f]/u.test(name) || relative.length > 900)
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
  if (source.split(anchor).length !== 2)
    throw Error("OFFICIAL_INSTALLER_RECOVERY_ADAPTER_DRIFT");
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
  const extractor =
    '  File /oname=$PLUGINSDIR\\dsh-7za.exe "${DSH_SEVENZIP_PATH}"';
  const staged = replaceOnce(
    source.replaceAll("\r\n", "\n"),
    extractor,
    [
      "  Call GeaStartDirectoryRecovery",
      "  ${If} ${Errors}",
      "    Call dshRollbackDirectories",
      "    SetErrorLevel 2",
      "    Quit",
      "  ${EndIf}",
    ].join("\n"),
  );
  const installer = replaceOnce(
    staged,
    "    Rename $dshFinalDirectory $dshOldDirectory",
    [
      "    Call GeaWaitDirectoryRecovery",
      "    ${If} ${Errors}",
      "      Call dshRollbackDirectories",
      "      SetErrors",
      "      Return",
      "    ${EndIf}",
      "    Rename $dshFinalDirectory $dshOldDirectory",
    ].join("\n"),
  );
  const cleanup = '    RMDir /r "\\\\?\\$dshOldDirectory"';
  return replaceOnce(
    installer,
    cleanup,
    "    Call GeaClearDirectoryRecovery\n" + cleanup,
  );
}

export function recoverableInstaller(source, directories) {
  const include = '!include "${__FILEDIR__}\\installer-directories.nsh"';
  let installer = replaceOnce(
    source.replaceAll("\r\n", "\n"),
    include,
    '!include "' + directories + '"',
  );
  const oldExtraction = installer.match(
    /!macro customInstallerExtract Archive\n[\s\S]*?\n!macroend/gu,
  );
  if (oldExtraction?.length !== 1)
    throw Error("OFFICIAL_INSTALLER_RECOVERY_ADAPTER_DRIFT");
  installer = replaceOnce(
    installer,
    oldExtraction[0],
    [
      "!macro customInstallerExtract Archive",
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
  const selectedPath = "  StrCpy $InstallerPath $INSTDIR";
  return (
    '!include "' +
    hooks +
    '"\n!include "' +
    extraction +
    '"\n' +
    replaceOnce(
      initialized,
      selectedPath,
      selectedPath + "\n  !insertmacro GEA_RESTORE_REGISTERED_DIRECTORY",
    )
  );
}
