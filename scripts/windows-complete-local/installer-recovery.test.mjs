import assert from "node:assert/strict";
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  recoverableDirectoryInstaller,
  recoverableInstaller,
  writeApplicationManifest,
} from "./installer-recovery.mjs";

test("adapts the public extraction hook to one native extraction with complete-file validation", async () => {
  const source = [
    "    Function InstallerCheckAppRunning",
    '      MessageBox MB_OK|MB_ICONINFORMATION "$(INSTALLER_RUNNING)" /SD IDOK',
    "    FunctionEnd",
    "  StrCpy $InstallerPath $INSTDIR",
    '!include "${__FILEDIR__}\\installer-directories.nsh"',
    "!macro customInstallerExtract Archive",
    "  !insertmacro InstallerPublishStage 1",
    "  System::Call 'old external extraction'",
    "!macroend",
  ].join("\n");
  const installer = recoverableInstaller(source, "directories.nsh");
  assert.match(
    installer,
    /!insertmacro GEA_EXTRACT_APPLICATION "\$\{Archive\}"/u,
  );
  assert.doesNotMatch(installer, /old external extraction/u);
  assert.match(installer, /!insertmacro GEA_FAILURE running/u);
  const extraction = await readFile(
    new URL("../../desktop/build/installer-extract.nsh", import.meta.url),
    "utf8",
  );
  assert.equal(extraction.match(/Nsis7z::Extract /gu)?.length, 1);
  assert.doesNotMatch(extraction, /Function \.onInstFailed\b/u);
  assert.match(extraction, /StdUtils.HashFile[\s\S]+SHA2-256/u);
  assert.match(extraction, /FileReadUTF16LE/u);
  assert.doesNotMatch(
    extraction,
    /\b(?:Exec|ExecWait|Sleep|CopyFiles)\b|d3dcompiler|7za\.exe/u,
  );
});

test("records every application file and empty directory with final bytes and Unicode paths", async (t) => {
  const scratch = await mkdtemp(join(tmpdir(), "gea-installer-manifest-"));
  t.after(() => rm(scratch, { recursive: true, force: true }));
  const app = join(scratch, "app");
  await mkdir(join(app, "空目录"), { recursive: true });
  await writeFile(join(app, "只读$文件.dll"), "abc");
  await chmod(join(app, "只读$文件.dll"), 0o444);
  const manifest = join(scratch, "manifest.txt");
  await writeApplicationManifest(app, manifest);
  assert.equal(
    (await readFile(manifest)).toString("utf16le"),
    "GEA_APPLICATION_MANIFEST_V1\r\nFba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad\r\n只读$文件.dll\r\nD\r\n空目录\r\nEND\r\n",
  );
  await chmod(join(app, "只读$文件.dll"), 0o644);
  await writeFile(join(app, "只读$文件.dll"), "");
  await writeApplicationManifest(app, manifest);
  assert.match(
    (await readFile(manifest)).toString("utf16le"),
    /Fe3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855/u,
  );
});

test("refuses payload links rather than following external files into the application manifest", async (t) => {
  const scratch = await mkdtemp(join(tmpdir(), "gea-installer-link-"));
  t.after(() => rm(scratch, { recursive: true, force: true }));
  const app = join(scratch, "app");
  await mkdir(app);
  const outside = join(scratch, "outside");
  await mkdir(outside);
  await writeFile(join(outside, "file.dll"), "outside");
  await symlink(outside, join(app, "link"), "junction");
  await assert.rejects(
    writeApplicationManifest(app, join(scratch, "manifest.txt")),
    /APPLICATION_MANIFEST_ENTRY_UNSUPPORTED/u,
  );
});

test("starts recovery before extraction and refuses directory changes until recovery is ready", async () => {
  const source = [
    "!macro dshExtractPayload FILE",
    "  !ifmacrodef customInstallerExtract",
    '    !insertmacro customInstallerExtract "${FILE}"',
    "  !else",
    '    nsExec::ExecToStack \'"$PLUGINSDIR\\dsh-7za.exe" x -y -bd -bb0 "-o$INSTDIR" "${FILE}"\'',
    "    Pop $R0",
    "    Pop $R1",
    "  !endif",
    "!macroend",
    "!macro dshStageApplication",
    "  CreateDirectory $dshNewDirectory",
    '  File /oname=$PLUGINSDIR\\dsh-7za.exe "${DSH_SEVENZIP_PATH}"',
    "  !insertmacro installApplicationFiles",
    "!macroend",
    "    Rename $dshOldDirectory $dshFinalDirectory",
    "Function dshPromoteDirectories",
    "    Rename $dshFinalDirectory $dshOldDirectory",
    "  Rename $dshNewDirectory $dshFinalDirectory",
    "FunctionEnd",
    "!macro dshFinishDirectories",
    '    RMDir /r "\\\\?\\$dshOldDirectory"',
    "!macroend",
  ].join("\n");
  const installer = recoverableDirectoryInstaller(source);
  assert.doesNotMatch(installer, /dsh-7za\.exe|nsExec::ExecToStack/u);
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
  const start = hooks.match(
    /Function GeaStartDirectoryRecovery\n([\s\S]+?)\nFunctionEnd/u,
  )?.[1];
  const wait = hooks.match(
    /Function GeaWaitDirectoryRecovery\n([\s\S]+?)\nFunctionEnd/u,
  )?.[1];
  assert.match(start, /\bExec\b/u);
  assert.doesNotMatch(start, /\b(?:Sleep|WriteRegStr)\b/u);
  assert.match(wait, /gea-directory-recovery-ready[\s\S]+WriteRegStr HKCU/u);
});
