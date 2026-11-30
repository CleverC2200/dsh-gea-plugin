import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { recoverableDirectoryInstaller } from "./installer-recovery.mjs";

test("starts recovery before extraction and refuses directory changes until recovery is ready", async () => {
  const source = [
    "!macro dshStageApplication",
    '  File /oname=$PLUGINSDIR\\dsh-7za.exe "${DSH_SEVENZIP_PATH}"',
    "  !insertmacro installApplicationFiles",
    "!macroend",
    "Function dshPromoteDirectories",
    "    Rename $dshFinalDirectory $dshOldDirectory",
    "FunctionEnd",
    "!macro dshFinishDirectories",
    '    RMDir /r "\\\\?\\$dshOldDirectory"',
    "!macroend",
  ].join("\n");
  const installer = recoverableDirectoryInstaller(source);
  assert.match(
    installer,
    /Call GeaStartDirectoryRecovery\n  \$\{If\} \$\{Errors\}\n    Call dshRollbackDirectories\n    SetErrorLevel 2\n    Quit\n  \$\{EndIf\}[\s\S]*!insertmacro installApplicationFiles/u,
  );
  assert.match(
    installer,
    /Call GeaWaitDirectoryRecovery\n    \$\{If\} \$\{Errors\}\n      Call dshRollbackDirectories\n      SetErrors\n      Return\n    \$\{EndIf\}\n    Rename \$dshFinalDirectory \$dshOldDirectory/u,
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
