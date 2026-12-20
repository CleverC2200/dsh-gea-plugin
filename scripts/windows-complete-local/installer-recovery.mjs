import { fileURLToPath } from "node:url";

const hooks = fileURLToPath(
  new URL("../../desktop/build/installer-recovery.nsh", import.meta.url),
);

function replaceOnce(source, anchor, replacement) {
  if (source.split(anchor).length !== 2)
    throw Error("OFFICIAL_INSTALLER_RECOVERY_ADAPTER_DRIFT");
  return source.replace(anchor, () => replacement);
}

export function recoverableDirectoryInstaller(source) {
  const extractor =
    '  File /oname=$PLUGINSDIR\\dsh-7za.exe "${DSH_SEVENZIP_PATH}"';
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
      extractor,
    ].join("\n"),
  );
  installer = replaceOnce(
    installer,
    "Function dshPromoteDirectories",
    "Function GeaPromoteDirectories",
  );
  installer = replaceOnce(
    installer,
    "    Rename $dshFinalDirectory $dshOldDirectory",
    [
      "    Call GeaWaitDirectoryRecovery",
      "    ${If} ${Errors}",
      "      Call dshRollbackDirectories",
      "      SetErrors",
      "      Return",
      "    ${EndIf}",
      '    !insertmacro GEA_MOVE_DIRECTORY backup "无法备份原安装目录" $dshFinalDirectory $dshOldDirectory',
    ].join("\n"),
  );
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
  const cleanup = '    RMDir /r "\\\\?\\$dshOldDirectory"';
  return replaceOnce(
    installer,
    cleanup,
    "    Call GeaClearDirectoryRecovery\n" + cleanup,
  );
}

export function recoverableInstaller(source, directories) {
  const include = '!include "${__FILEDIR__}\\installer-directories.nsh"';
  const retry = fileURLToPath(
    new URL("../../desktop/build/installer-retry.nsh", import.meta.url),
  );
  const extract = "!macro customInstallerExtract Archive";
  const once = replaceOnce(
    source.replaceAll("\r\n", "\n"),
    extract,
    [
      '!include "' + retry + '"',
      extract,
      '  !insertmacro GeaExtractWithRetry "${Archive}"',
      "!macroend",
      "!macro GeaExtractOnce Archive",
    ].join("\n"),
  );
  const quiet = replaceOnce(
    once,
    "  ${If} ${Silent}\n    StrCpy $1 0",
    "  ${If} ${Silent}\n  ${OrIf} $geaRetryChoice != 0\n    StrCpy $1 0",
  );
  const installer = replaceOnce(
    quiet,
    include,
    '!include "' + directories + '"',
  );
  const checkRunning = "    Function InstallerCheckAppRunning";
  const initialized = replaceOnce(
    installer,
    checkRunning,
    "    !insertmacro GEA_INSTALLER_RECOVERY_FUNCTIONS\n" + checkRunning,
  );
  const running =
    '      MessageBox MB_OK|MB_ICONINFORMATION "$(INSTALLER_RUNNING)" /SD IDOK';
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
    '"\n' +
    replaceOnce(
      checked,
      selectedPath,
      selectedPath + "\n  !insertmacro GEA_RESTORE_REGISTERED_DIRECTORY",
    )
  );
}
