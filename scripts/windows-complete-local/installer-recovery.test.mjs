import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import test from "node:test";
import { recoverableDirectoryInstaller, recoverableInstaller } from "./installer-recovery.mjs";

import {
  configureWindowsProperties,
  installerProperties,
  windowsFileProperties,
  stampWindowsFile,
} from "./file-properties.mjs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { tmpdir } from "node:os";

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

test("NSIS preserves silent and unrelated failures while reusing the upstream extraction macro", () => {
  const original = [
    '!include "${__FILEDIR__}\\installer-directories.nsh"',
    "    Function InstallerCheckAppRunning",
    '      MessageBox MB_OK|MB_ICONINFORMATION "$(INSTALLER_RUNNING)" /SD IDOK',
    "  StrCpy $InstallerPath $INSTDIR",
    "!macro customInstallerExtract Archive",
    "  OriginalExtraction",
    "!macroend",
    "  ${If} ${Silent}",
    "    StrCpy $1 0",
  ].join("\r\n");
  const generated = recoverableInstaller(original, "test.nsh");
  assert.match(generated, /!macro GeaExtractOnce Archive\n  OriginalExtraction/u);
  assert.ok(generated.includes('!insertmacro GeaExtractWithRetry "${Archive}"'));
  assert.ok(generated.includes("${OrIf} $geaRetryChoice != 0"));
  assert.throws(
    () => recoverableInstaller(original.replace("customInstallerExtract", "changed"), "test.nsh"),
    /ADAPTER_DRIFT/,
  );
});

test(
  "the installed Core resource editor populates the native helper and the desktop before signing",
  { skip: !process.env.GEA_TEST_DESKTOP },
  async () => {
    const desktop = process.env.GEA_TEST_DESKTOP;
    const load = createRequire(join(desktop, "package.json"));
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
  },
);

test("registered recovery and the optional company certificate hook do not pull nsExec into the official layout", async () => {
  const load = async (name) =>
    readFile(new URL("../../desktop/build/" + name, import.meta.url), "utf8");
  const restore = await load("installer-recovery.nsh");
  const cert = await load("installer-certificate.nsh");
  const pending = restore.split("!macro GEA_INSTALLER_RECOVERY_FUNCTIONS")[0];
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
