import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import {
  recoverableDirectoryInstaller,
  recoverableInstaller,
  writeApplicationManifest,
} from "./installer-recovery.mjs";

import {
  configureWindowsProperties,
  installerProperties,
  windowsFileProperties,
  stampWindowsFile,
} from "./file-properties.mjs";
import { createRequire } from "node:module";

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
    "  ${If} ${Silent}",
    "    StrCpy $1 0",
  ].join("\n");
  const installer = recoverableInstaller(source, "directories.nsh");
  assert.match(installer, /!insertmacro GEA_EXTRACT_APPLICATION "\$\{Archive\}"/u);
  assert.doesNotMatch(installer, /old external extraction/u);
  assert.ok(installer.includes('!insertmacro GeaExtractWithRetry "${Archive}"'));
  assert.ok(installer.includes("${OrIf} $geaRetryChoice != 0"));
  assert.ok(installer.includes("!macro GeaExtractOnce Archive"));
  assert.match(installer, /!insertmacro GEA_FAILURE running/u);
  const extraction = await readFile(
    new URL("../../desktop/build/installer-extract.nsh", import.meta.url),
    "utf8",
  );
  assert.equal(extraction.match(/Nsis7z::Extract /gu)?.length, 1);
  assert.doesNotMatch(extraction, /Function \.onInstFailed\b/u);
  assert.match(extraction, /StdUtils.HashFile[\s\S]+SHA2-256/u);
  assert.match(extraction, /FileReadUTF16LE/u);
  assert.doesNotMatch(extraction, /\b(?:Exec|ExecWait|Sleep|CopyFiles)\b|d3dcompiler|7za\.exe/u);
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
  const start = hooks.match(/Function GeaStartDirectoryRecovery\n([\s\S]+?)\nFunctionEnd/u)?.[1];
  const wait = hooks.match(/Function GeaWaitDirectoryRecovery\n([\s\S]+?)\nFunctionEnd/u)?.[1];
  assert.match(start, /\bExec\b/u);
  assert.doesNotMatch(start, /\b(?:Sleep|WriteRegStr)\b/u);
  assert.match(wait, /gea-directory-recovery-ready[\s\S]+WriteRegStr HKCU/u);
});

const desktopVersion = "0.2.0-rc.2.20261220.921";
const installerFile = "Synear-GEA-" + desktopVersion + "-win-x64-signed.exe";

test("the Windows distribution declares its own author without changing updater identity", async () => {
  const signing = { publisherName: "pinned" };
  const metadata = { name: "@deepseek-ai/dsh-desktop", version: desktopVersion };
  const config = {
    win: { signtoolOptions: signing },
    extraMetadata: metadata,
    artifactName: installerFile,
  };
  configureWindowsProperties(config, "unused", desktopVersion);
  assert.deepEqual(config.extraMetadata.author, { name: "思念食品有限公司" });
  assert.equal(config.extraMetadata.name, metadata.name);
  assert.equal(config.win.signtoolOptions, signing);
  assert.equal(config.buildVersion, desktopVersion);
  assert.equal(metadata.author, undefined);
  const keys = installerProperties(desktopVersion, installerFile);
  assert.match(
    keys,
    /!ifdef BUILD_UNINSTALLER[\s\S]*Uninstall GEA Desktop.exe[\s\S]*!else[\s\S]*Synear GEA Setup/u,
  );
  assert.ok(keys.includes(installerFile));
  assert.throws(
    () => installerProperties(desktopVersion, 'bad"file.exe'),
    /INVALID_INSTALLER_FILENAME/,
  );
});

test("the installed Core resource editor writes the native helper and desktop file properties before signing", async () => {
  const desktop =
    process.env.GEA_TEST_DESKTOP ??
    resolve(process.env.GEA_PLUGIN_UPDATE_SDK ?? "../../official-latest-standard", "apps/desktop");
  const manifest = JSON.parse(await readFile(join(desktop, "package.json"), "utf8"));
  const load = createRequire(join(desktop, "package.json"));
  const builder = load("app-builder-lib/package.json");
  assert.equal(builder.version, manifest.devDependencies["app-builder-lib"]);
  const pe = createRequire(load.resolve("app-builder-lib/package.json"))("resedit");
  const dir = await mkdtemp(join(tmpdir(), "gea-file-info-"));
  const fields = windowsFileProperties(desktopVersion, installerFile);
  const read = async (file) =>
    pe.Resource.VersionInfo.fromEntries(
      pe.NtExecutableResource.from(pe.NtExecutable.from(await readFile(file))).entries,
    )[0];
  try {
    const packager = {
      signIf: async (file) => {
        if (file.endsWith("7za.exe")) return "unchanged";
        const info = await read(file);
        for (const lang of info.getAllLanguagesForStringValues())
          assert.deepEqual(info.getStringValues(lang), fields.app);
        return "signed";
      },
    };
    const config = { artifactName: installerFile };
    configureWindowsProperties(config, desktop, desktopVersion);
    await config.afterPack({ packager, appOutDir: dir });
    for (const role of ["app", "helper"]) {
      const file = join(dir, fields[role].OriginalFilename);
      const exe = pe.NtExecutable.createEmpty(false, role === "helper");
      if (role === "app") {
        const resources = pe.NtExecutableResource.from(exe);
        const original = pe.Resource.VersionInfo.createEmpty();
        original.lang = 1033;
        original.setFileVersion("0.2.0.2");
        original.setProductVersion("0.2.0.0");
        original.setStringValues({ lang: 2052, codepage: 1200 }, { CompanyName: "old name" });
        original.outputToResourceEntries(resources.entries);
        resources.outputResource(exe);
      }
      await writeFile(file, new Uint8Array(exe.generate()));
      if (role === "app") assert.equal(await packager.signIf(file), "signed");
      else await stampWindowsFile(desktop, file, fields[role]);
      const info = await read(file);
      if (role === "app") assert.equal(info.fixedInfo.fileVersionLS, 2);
      assert.equal(info.fixedInfo.fileType, role === "app" ? 1 : 2);
      assert.ok(info.getAllLanguagesForStringValues().length);
      for (const lang of info.getAllLanguagesForStringValues())
        assert.deepEqual(info.getStringValues(lang), fields[role]);
    }
    assert.equal(await packager.signIf(join(dir, "dsh-7za.exe")), "unchanged");
    await assert.rejects(
      stampWindowsFile(desktop, join(dir, "dsh-7za.exe"), fields.app),
      /UNEXPECTED_RESOURCE_TARGET/,
    );
  } finally {
    await rm(dir, { force: true, recursive: true });
  }
});

test("registered recovery and the optional company certificate hook do not pull nsExec into the official layout", async () => {
  const load = async (name) =>
    readFile(new URL("../../desktop/build/" + name, import.meta.url), "utf8");
  const restore = await load("installer-recovery.nsh");
  const cert = await load("installer-certificate.nsh");
  const pending = restore.split("Function GeaStartDirectoryRecovery")[0];
  assert.doesNotMatch(restore + cert, /nsExec::/iu);
  assert.doesNotMatch(pending, /powershell|ExecWait/iu);
  assert.match(
    pending,
    /Call InstallerValidatePath[\s\S]*IIDFromString[\s\S]*GetFileAttributesW[\s\S]*RemoveDirectoryW[\s\S]*GEA_MOVE_DIRECTORY recover[\s\S]*DeleteRegValue/,
  );
  assert.doesNotMatch(pending, /RMDir\s+\/r/i);
  assert.match(restore, /-Owner \$0 -Ready/);
  assert.match(cert, /ExecWait .* -CheckOnly'[\s\S]*MB_OKCANCEL[\s\S]*ExecWait /);
});
