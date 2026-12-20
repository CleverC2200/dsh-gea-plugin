import { readFile, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { basename, join } from "node:path";
import { execFileSync } from "node:child_process";
import { companyWindowsExecutableName } from "../../desktop/official-branding.mjs";

const company = "思念食品有限公司";
const product = "Synear GEA";
const copyright = "Copyright © 思念食品有限公司";
const setupDescription = "Synear GEA 桌面客户端安装与卸载程序";

export function windowsFileProperties(version, installerName) {
  const identity = (internal, filename, description) => ({
    CompanyName: company,
    ProductName: product,
    FileDescription: description,
    InternalName: internal,
    OriginalFilename: filename,
    FileVersion: version,
    ProductVersion: version,
    LegalCopyright: copyright,
  });
  return {
    app: identity(companyWindowsExecutableName, companyWindowsExecutableName + ".exe", product),
    helper: identity("window-frame", "window-frame.dll", "Synear GEA 安装界面与解压组件"),
    setup: identity("Synear GEA Setup", installerName, setupDescription),
    uninstall: identity(
      "Synear GEA Uninstall",
      "Uninstall " + companyWindowsExecutableName + ".exe",
      setupDescription,
    ),
  };
}

export function installerProperties(version, filename) {
  if (!/^[a-zA-Z0-9._-]+\.exe$/.test(filename)) throw Error("GEA_INVALID_INSTALLER_FILENAME");
  const { setup, uninstall } = windowsFileProperties(version, filename);
  const keys = (identity) =>
    ["InternalName", "OriginalFilename"].map(
      (key) => 'VIAddVersionKey /LANG=1033 "' + key + '" "' + identity[key] + '"',
    );
  return [
    "!ifdef BUILD_UNINSTALLER",
    ...keys(uninstall),
    "!else",
    ...keys(setup),
    "!endif",
    "",
  ].join("\n");
}

export async function stampWindowsFile(desktop, path, fields) {
  if (basename(path) !== fields.OriginalFilename) throw Error("GEA_UNEXPECTED_RESOURCE_TARGET");
  const require = createRequire(join(desktop, "package.json"));
  const { NtExecutable, NtExecutableResource, Resource } = createRequire(
    require.resolve("app-builder-lib/package.json"),
  )("resedit");
  const exe = NtExecutable.from(await readFile(path));
  const resources = NtExecutableResource.from(exe);
  const entries = Resource.VersionInfo.fromEntries(resources.entries);
  if (!entries.length) entries.push(Resource.VersionInfo.createEmpty());
  for (const info of entries) {
    const translations = info.getAllLanguagesForStringValues();
    if (!translations.length) info.lang = 1033;
    info.fixedInfo.fileType = path.endsWith(".dll") ? 2 : 1;
    info.fixedInfo.fileOS = 0x40004;
    if (!translations.length || path.endsWith(".dll")) {
      const numeric = fields.FileVersion.split("-")[0] + ".0";
      info.setFileVersion(numeric);
      info.setProductVersion(numeric);
    }
    for (const translation of info.getAllLanguagesForStringValues())
      info.setStringValues(translation, fields);
    info.outputToResourceEntries(resources.entries);
  }
  resources.outputResource(exe);
  await writeFile(path, Buffer.from(exe.generate()));
}

export function configureWindowsProperties(config, desktop, version, output) {
  config.extraMetadata = {
    ...config.extraMetadata,
    author: { name: company },
    description: setupDescription,
  };
  config.copyright = copyright;
  config.buildVersion = version;
  const afterPack = config.afterPack;
  config.afterPack = async (context) => {
    await afterPack?.(context);
    const { app } = windowsFileProperties(version, config.artifactName);
    const main = join(context.appOutDir, app.OriginalFilename);
    const packager = context.packager;
    const sign = packager.signIf.bind(packager);
    packager.signIf = async (file) => {
      if (file === main) await stampWindowsFile(desktop, file, app);
      if (file.endsWith(".__uninstaller.exe")) {
        const { uninstall } = verifyWindowsProperties(
          { uninstall: file },
          version,
          config.artifactName,
        );
        await writeFile(
          join(output, "uninstall-properties.json"),
          JSON.stringify(uninstall, null, 2),
        );
      }
      return sign(file);
    };
  };
}

export function verifyWindowsProperties(files, version, installerName) {
  const expected = windowsFileProperties(version, installerName);
  const command = [
    "$ErrorActionPreference='Stop'",
    "$items=ConvertFrom-Json $env:GEA_FILE_PATHS",
    "$result=@{}",
    "foreach($entry in $items.PSObject.Properties){$result[$entry.Name]=[Diagnostics.FileVersionInfo]::GetVersionInfo($entry.Value) | Select-Object CompanyName,ProductName,FileDescription,InternalName,OriginalFilename,FileVersion,ProductVersion,LegalCopyright}",
    "ConvertTo-Json $result -Compress",
  ].join("\n");
  const actual = JSON.parse(
    execFileSync("pwsh", ["-NoProfile", "-NonInteractive", "-Command", command], {
      encoding: "utf8",
      env: { ...process.env, GEA_FILE_PATHS: JSON.stringify(files) },
    }),
  );
  for (const name of Object.keys(files)) {
    for (const [key, value] of Object.entries(expected[name])) {
      if (actual[name]?.[key] !== value)
        throw Error(
          "GEA_FILE_PROPERTY_MISMATCH " + name + "." + key + " " + JSON.stringify(actual[name]),
        );
    }
  }
  return actual;
}
