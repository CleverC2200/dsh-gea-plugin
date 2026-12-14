import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { join, win32 } from "node:path";

const id = "6a6743eb-e8a2-51c1-bd58-37428caebe5c";
const install = "Software\\" + id;
const uninstall = "Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\" + id;
const legacy = [
  "Uninstall GEA Desktop.exe",
  "7zip-installer-LICENSE.txt",
  "7zip-installer-COPYING.txt",
];

export function obsoleteFiles(listing, incoming) {
  const next = new Set(incoming.map((name) => name.toLowerCase()));
  const files = [];
  for (const block of listing.trim().split(/\r?\n\r?\n/)) {
    if (/^Attributes = D/m.test(block)) continue;
    const file = /^Path = (.+)$/m.exec(block)?.[1].replaceAll("/", "\\");
    if (
      !file ||
      win32.isAbsolute(file) ||
      file.split("\\").some((part) => !part || part === ".." || part === ".") ||
      /[<>&"*?:|$]/.test(file)
    )
      throw Error("INVALID_LEGACY_FILE");
    if (!next.has(file.toLowerCase())) files.push(file);
  }
  return files;
}

export async function migrationFiles(path, scratch, incoming) {
  const archive = join(scratch, "app-64.7z");
  execFileSync("7z.exe", ["e", path, "-r", "app-64.7z", "-o" + scratch]);
  if (
    createHash("sha256")
      .update(await readFile(archive))
      .digest("hex") !== "ac167a6196ffb21a3c893a9283fb7e1ce0003b7556f0d88d9b1b4be80e69d6dd"
  )
    throw Error("UNEXPECTED_LEGACY_ARCHIVE");
  const listing = execFileSync("7z.exe", ["l", "-slt", "-ba", "-sccUTF-8", archive], {
    encoding: "utf8",
    maxBuffer: 10 * 1024 * 1024,
  });
  const files = obsoleteFiles(listing, incoming);
  if (files.length > 100) throw Error("UNEXPECTED_LEGACY_LAYOUT");
  return files;
}

export function installerVersion(version) {
  const match = /^0\.2\.0-rc\.2\.20(\d\d)(\d\d)(\d\d)\.(\d{1,3})$/.exec(version);
  if (!match) throw Error("INVALID_MSI_VERSION");
  const [, year, month, day, serial] = match.map(Number);
  const date = new Date(Date.UTC(2000 + year, month - 1, day));
  if (date.getUTCMonth() + 1 !== month || date.getUTCDate() !== day || serial < 1)
    throw Error("INVALID_MSI_VERSION");
  return [year, month, day * 1000 + serial].join(".");
}

export async function prepareMigration(project, obsolete, version) {
  let xml = await readFile(project, "utf8");
  const insert = (anchor, body) => {
    if (xml.split(anchor).length !== 2) throw Error("MSI_TEMPLATE_DRIFT");
    xml = xml.replace(anchor, () => body + "\n" + anchor);
  };
  if (version) {
    const product = /(<Product [^>]* Version=")[^"]+"/;
    const upgrade = '<MajorUpgrade AllowSameVersionUpgrades="yes"';
    if (!product.test(xml) || !xml.includes(upgrade)) throw Error("MSI_TEMPLATE_DRIFT");
    xml = xml
      .replace(product, (_, start) => start + installerVersion(version) + '"')
      .replace(
        upgrade,
        '<MajorUpgrade Schedule="afterInstallExecute" AllowSameVersionUpgrades="no"',
      );
  }
  const rules = [...legacy, ...obsolete].map((file, index) => {
    const dir = win32.dirname(file);
    let folder = "APPLICATIONFOLDER";
    if (dir !== ".") {
      const name = "APPLICATIONFOLDER:\\" + dir + "\\";
      const declaration = xml.split(' Name="' + name + '"')[0];
      folder = /<Directory Id="([^"]+)"$/.exec(declaration)?.[1];
      if (!folder) {
        folder = "LegacyDir" + index;
        insert(
          '<ComponentGroup Id="ProductComponents"',
          '<Directory Id="' + folder + '" Name="' + name + '"/>',
        );
      }
    }
    return (
      '<RemoveFile Id="LegacyFile' +
      index +
      '" Directory="' +
      folder +
      '" Name="' +
      win32.basename(file) +
      '" On="install"/>'
    );
  });
  insert(
    "</Product>",
    `
    <Property Id="APPLICATIONFOLDER" Secure="yes">
      <RegistrySearch Id="FindGeaLocation" Root="HKCU" Key="${install}" Name="InstallLocation" Type="raw" Win64="yes"/>
    </Property>
    <Property Id="GEA_OLD_VERSION" Secure="yes">
      <RegistrySearch Id="FindGeaVersion" Root="HKCU" Key="${uninstall}" Name="DisplayVersion" Type="raw" Win64="yes"/>
    </Property>
    <Condition Message="A matching per-user GEA installation is required">Installed OR ((NOT ALLUSERS OR (ALLUSERS = "2" AND MSIINSTALLPERUSER = "1")) AND (APPLICATIONFOLDER ~= "D:\\GEA" OR APPLICATIONFOLDER ~= "D:\\GEA\\") AND (GEA_OLD_VERSION = "0.2.0-rc.2.20261207.3" OR WIX_UPGRADE_DETECTED))</Condition>
    <Property Id="REINSTALLMODE" Value="amus"/>
    ${
      version
        ? ""
        : `<CustomAction Id="GeaRollbackTest" Error="GEA_MIGRATION_TEST_ROLLBACK"/>
    <InstallExecuteSequence>
      <InstallExecute Sequence="6500">GEA_TEST_ROLLBACK = "1" AND NOT Installed</InstallExecute>
      <Custom Action="GeaRollbackTest" After="InstallExecute">GEA_TEST_ROLLBACK = "1" AND NOT Installed</Custom>
    </InstallExecuteSequence>`
    }`,
  );
  insert(
    "</ComponentGroup>",
    `
    <Component Id="GeaMigration" Guid="85AB5613-1131-4DD4-8EE4-C43BFC4ACA50">
      <RegistryValue Root="HKCU" Key="Software\\Synear GEA\\Installer" Name="InstallLocation" Type="string" Value="[APPLICATIONFOLDER]" KeyPath="yes"/>
      ${version ? `<RegistryValue Root="HKCU" Key="Software\\Synear GEA\\Installer" Name="Version" Type="string" Value="${version}"/>` : ""}
      <RemoveRegistryKey Id="LegacyInstall" Root="HKCU" Key="${install}" Action="removeOnInstall"/>
      <RemoveRegistryKey Id="LegacyUninstall" Root="HKCU" Key="${uninstall}" Action="removeOnInstall"/>
      <RemoveFile Id="LegacyDesktop" Directory="DesktopFolder" Name="Synear GEA.lnk" On="uninstall"/>
      <RemoveFile Id="LegacyMenu" Directory="ProgramMenuFolder" Name="Synear GEA.lnk" On="uninstall"/>
      ${rules.join("\n      ")}
    </Component>`,
  );
  insert(
    '<Directory Id="TARGETDIR" Name="SourceDir">',
    '<DirectoryRef Id="TARGETDIR"><Directory Id="DesktopFolder"/><Directory Id="ProgramMenuFolder"/></DirectoryRef>',
  );
  await writeFile(project, xml);
}
