import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { recoverableDirectoryInstaller } from "./installer-recovery.mjs";

const source = [
  "  CreateDirectory $dshNewDirectory",
  '  File /oname=$PLUGINSDIR\\dsh-7za.exe "${DSH_SEVENZIP_PATH}"',
  "  !insertmacro installApplicationFiles",
  "    Rename $dshOldDirectory $dshFinalDirectory",
  "Function dshPromoteDirectories",
  "    Rename $dshFinalDirectory $dshOldDirectory",
  "  Rename $dshNewDirectory $dshFinalDirectory",
  '    RMDir /r "\\\\?\\$dshOldDirectory"',
].join("\n");

test("the recovery guard runs before backup and a failed switch exits before the generic close-app dialog", async () => {
  const installer = recoverableDirectoryInstaller(source);
  assert.match(
    installer,
    /Call GeaStartDirectoryRecovery\n  \$\{If\} \$\{Errors\}\n    Call dshRollbackDirectories\n    Call GeaAbortInstall\n  \$\{EndIf\}[\s\S]*!insertmacro installApplicationFiles/u,
  );
  assert.match(
    installer,
    /Call GeaWaitDirectoryRecovery\n    \$\{If\} \$\{Errors\}\n      Call dshRollbackDirectories\n      SetErrors\n      Return\n    \$\{EndIf\}\n    !insertmacro GEA_MOVE_DIRECTORY backup[\s\S]*GEA_MOVE_DIRECTORY activate/u,
  );
  assert.match(installer, /GEA_MOVE_DIRECTORY restore/u);
  const failure = await readFile(
    new URL("../../desktop/build/installer-failure.nsh", import.meta.url),
    "utf8",
  );
  assert.match(installer, /Function GeaPromoteDirectories/u);
  assert.match(failure, /Call GeaPromoteDirectories[\s\S]*Call GeaAbortInstall/u);
  assert.throws(
    () => recoverableDirectoryInstaller(source.replace("Rename", "Copy")),
    /ADAPTER_DRIFT/u,
  );
  const hooks = await readFile(
    new URL("../../desktop/build/installer-recovery.nsh", import.meta.url),
    "utf8",
  );
  const start = hooks.match(/Function GeaStartDirectoryRecovery\n([\s\S]+?)\nFunctionEnd/u)?.[1];
  const wait = hooks.match(/Function GeaWaitDirectoryRecovery\n([\s\S]+?)\nFunctionEnd/u)?.[1];
  assert.match(start, /\bExec\b/u);
  assert.doesNotMatch(start, /\b(?:Sleep|WriteRegStr)\b/u);
  assert.match(wait, /gea-directory-recovery-ready[\s\S]+WriteRegStr HKCU/u);
});
