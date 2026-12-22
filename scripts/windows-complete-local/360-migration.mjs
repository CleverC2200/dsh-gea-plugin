import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { readFile, unlink, writeFile } from "node:fs/promises";
import { join, win32 } from "node:path";

import catalog from "./windows-predecessors.json" with { type: "json" };

const id = "6a6743eb-e8a2-51c1-bd58-37428caebe5c";
const install = "Software\\" + id;
const uninstall = "Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\" + id;
export const legacyInstallerFiles = [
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
      file
        .split("\\")
        .some(
          (part) =>
            !part || /[. ]$/.test(part) || /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i.test(part),
        ) ||
      /[<>&"*?:|$]/.test(file)
    )
      throw Error("INVALID_LEGACY_FILE");
    if (!next.has(file.toLowerCase())) files.push(file);
  }
  return files;
}

async function sha256(path) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest("hex");
}

export async function migrationFiles(sources, scratch, incoming) {
  if (!Array.isArray(sources)) return archiveFiles(sources, scratch, incoming, true);
  if (!sources.length || new Set(sources.map((source) => source.version)).size !== sources.length)
    throw Error("INVALID_LEGACY_SOURCES");
  const next = new Set(incoming.map((name) => name.toLowerCase()));
  const result = [];
  for (const source of sources) {
    installerVersion(source.version);
    const pinned = catalog.find((row) => row.version === source.version);
    if (!pinned || pinned.sha256 !== source.sha256) throw Error("UNEXPECTED_LEGACY_INSTALLER");
    let paths = source.paths;
    if (source.path) {
      if ((await sha256(source.path)) !== pinned.sha256) throw Error("UNEXPECTED_LEGACY_INSTALLER");
      paths = await archiveFiles(source.path, scratch, [], false);
    }
    if (
      !Array.isArray(paths) ||
      paths.some((path) => typeof path !== "string" || /[\r\n]/.test(path)) ||
      createHash("sha256").update(paths.toSorted().join("\n")).digest("hex") !== pinned.layoutHash
    )
      throw Error("UNEXPECTED_LEGACY_LAYOUT");
    const files = paths.filter((path) => !next.has(path.toLowerCase()));
    result.push({ version: source.version, files });
  }
  return result;
}

async function archiveFiles(path, scratch, incoming, experimental) {
  const archive = join(scratch, "app-64.7z");
  const sevenZip = process.platform === "win32" ? "7z.exe" : "7zz";
  execFileSync(sevenZip, ["e", path, "-r", "app-64.7z", "-o" + scratch]);
  if (
    experimental &&
    (await sha256(archive)) !== "ac167a6196ffb21a3c893a9283fb7e1ce0003b7556f0d88d9b1b4be80e69d6dd"
  )
    throw Error("UNEXPECTED_LEGACY_ARCHIVE");
  const listing = execFileSync(sevenZip, ["l", "-slt", "-ba", "-sccUTF-8", archive], {
    encoding: "utf8",
    maxBuffer: 10 * 1024 * 1024,
  });
  await unlink(archive);
  const files = obsoleteFiles(listing, incoming);
  if (
    !/^Path = GEA Desktop\.exe$/m.test(listing) ||
    !/^Path = resources[\\/]app\.asar$/m.test(listing) ||
    (experimental && files.length > 100)
  )
    throw Error("UNEXPECTED_LEGACY_LAYOUT");
  return files;
}

export function installerVersion(version) {
  const match = /^0\.2\.0-rc\.2\.20(\d\d)(\d\d)(\d\d)\.([1-9]\d{0,2})$/.exec(version);
  if (!match) throw Error("INVALID_MSI_VERSION");
  const [, year, month, day, serial] = match.map(Number);
  const date = new Date(Date.UTC(2000 + year, month - 1, day));
  if (date.getUTCMonth() + 1 !== month || date.getUTCDate() !== day)
    throw Error("INVALID_MSI_VERSION");
  return [year, month, day * 1000 + serial].join(".");
}

export function immutableRuntime(entry) {
  return (
    entry === "Fa05f99734f7c4822fefc12b367af21fd0976ed6608752fb1e1e80b6ece7ecbbb d3dcompiler_47.dll"
  );
}

export async function prepareMigration(
  project,
  obsolete,
  version,
  { rollbackFixture = false, rebootFixture = false, incoming = [], readyGate } = {},
) {
  let xml = await readFile(project, "utf8");
  const packageDeclaration = '<Package Compressed="yes" InstallerVersion="500"/>';
  if (xml.split(packageDeclaration).length !== 2) throw Error("MSI_PACKAGE_PRIVILEGES_DRIFT");
  xml = xml.replace(
    packageDeclaration,
    '<Package Compressed="yes" InstallerVersion="500" InstallPrivileges="limited"/>',
  );
  const insert = (anchor, body) => {
    if (xml.split(anchor).length !== 2) throw Error("MSI_TEMPLATE_DRIFT");
    xml = xml.replace(anchor, () => body + "\n" + anchor);
  };
  if (version) {
    const escape = (value) =>
      value.replaceAll("&", "&amp;").replaceAll('"', "&quot;").replaceAll("<", "&lt;");
    const hashes = incoming.filter((entry) => entry.startsWith("F"));
    const names = new Set();
    const manifest = hashes.map((entry) => {
      if (!/^F[a-f0-9]{64} [^|\r\n]+$/.test(entry)) throw Error("INVALID_MANAGED_INVENTORY");
      const name = entry.slice(66);
      if (names.has(name.toLowerCase())) throw Error("INVALID_MANAGED_INVENTORY");
      names.add(name.toLowerCase());
      return entry.slice(1, 65) + "|" + name;
    });
    const manifestPath = project + ".managed.txt";
    await writeFile(manifestPath, [version, ...manifest].join("\n"), "utf8");
    insert("</Product>", `<Binary Id="GeaManagedInventory" SourceFile="${escape(manifestPath)}"/>`);
    for (const entry of incoming.filter(immutableRuntime)) {
      const name = entry.slice(66);
      const system = `(GEA_FRESH = "1" AND NOT GEA_RESTORE_LOCAL = "${version}") OR GEA_COMPILER_SOURCE = "system"`;
      insert(
        "</Product>",
        `<Property Id="GEA_RESTORE_LOCAL" Secure="yes">
      <RegistrySearch Id="GeaRestoreCompilerSource" Root="HKCU" Key="Software\\Synear GEA\\PendingUpdate" Name="RestoreLocalCompiler" Type="raw" Win64="yes"/>
    </Property>
    <SetProperty Id="GEA_RESTORE_LOCAL" Value="[GeaUnset]" Before="AppSearch" Sequence="first">GEA_RESTORE_LOCAL</SetProperty>`,
      );
      const declaration =
        /<Component>(\s*<File Name="([^"]+)" Source="\$\(var\.appDir\)\\([^"\\]+)" ReadOnly="yes" KeyPath="yes"[^>]*\/>\s*<\/Component>)/g;
      let count = 0;
      xml = xml.replace(declaration, (original, body, file, source) => {
        if (file !== name || source !== name) return original;
        count++;
        return `<Component NeverOverwrite="yes"><Condition>NOT (${system})</Condition>${body}`;
      });
      if (count !== 1) throw Error("MSI_TEMPLATE_DRIFT");
      insert(
        "</Product>",
        `<Property Id="GEA_COMPILER_SOURCE" Secure="yes">
      <RegistrySearch Id="FindCompilerSource" Root="HKCU" Key="Software\\Synear GEA\\Installer" Name="CompilerSource" Type="raw" Win64="yes"/>
    </Property>`,
      );
      insert(
        "</ComponentGroup>",
        `<Component Id="GeaSystemCompiler" Guid="A8C2CC31-D2D5-41DF-B89D-7F001E5240E9">
      <Condition>${system}</Condition>
      <RegistryValue Root="HKCU" Key="Software\\Synear GEA\\Installer" Name="CompilerSource" Type="string" Value="system" KeyPath="yes"/>
    </Component>`,
      );
    }
    const product = /(<Product [^>]* Version=")[^"]+"/;
    const upgrade =
      /<MajorUpgrade AllowSameVersionUpgrades="yes" DowngradeErrorMessage=(?:'[^']*'|"[^"]*")/;
    if (!product.test(xml) || !upgrade.test(xml)) throw Error("MSI_TEMPLATE_DRIFT");
    xml = xml
      .replace(product, (_, start) => start + installerVersion(version) + '"')
      .replace(
        upgrade,
        '<MajorUpgrade Schedule="afterInstallExecute" AllowSameVersionUpgrades="no" DowngradeErrorMessage="GEA_MSI_DOWNGRADE_BLOCKED"',
      );
  }
  const sources =
    typeof obsolete[0] === "object"
      ? obsolete
      : [{ version: "0.2.0-rc.2.20261207.3", files: obsolete }];
  let index = 0;
  const removeFile = (file) => {
    index++;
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
  };
  const match = (source) => 'GEA_OLD_VERSION = "' + source.version + '"';
  const nsis = "NOT WIX_UPGRADE_DETECTED AND NOT WIX_DOWNGRADE_DETECTED";
  const msi = version
    ? 'WIX_UPGRADE_DETECTED OR WIX_DOWNGRADE_DETECTED OR GEA_FRESH = "1"'
    : "WIX_UPGRADE_DETECTED";
  const pending = "Software\\Synear GEA\\PendingUpdate";
  const searches = [
    ["GEA_OLD_LOCATION", "FindGeaLocation", install, "InstallLocation"],
    ["GEA_OLD_VERSION", "FindGeaVersion", uninstall, "DisplayVersion"],
    ["GEA_MIGRATION_ORIGIN", "FindGeaMigrationOrigin", pending, "MigrationOrigin"],
    ["GEA_MIGRATION_TARGET", "FindGeaMigrationTarget", pending, "MigrationTarget"],
    ["GEA_MIGRATION_PREPARED", "FindGeaMigrationPrepared", pending, "MigrationPrepared"],
    ["GEA_PENDING_VERSION", "FindGeaPendingVersion", pending, "Version"],
  ];
  const noMigration =
    "NOT GEA_MIGRATION_TARGET AND NOT GEA_MIGRATION_ORIGIN AND NOT GEA_MIGRATION_PREPARED";
  const sameLocation =
    "(APPLICATIONFOLDER ~= GEA_OLD_LOCATION OR APPLICATIONFOLDER ~= GeaOldSlash OR GeaRequestedSlash ~= GEA_OLD_LOCATION)";
  const inPlace = "(NOT GEA_FRESH AND " + noMigration + " AND " + sameLocation + ")";
  const relocate = version
    ? ' OR (GEA_FRESH = "1" AND GEA_MIGRATION_PREPARED = "1" AND GEA_PENDING_VERSION = "' +
      version +
      '" AND GEA_MIGRATION_ORIGIN AND GEA_MIGRATION_TARGET AND (GEA_MIGRATION_ORIGIN ~= GEA_OLD_LOCATION OR GeaOriginSlash ~= GEA_OLD_LOCATION) AND (APPLICATIONFOLDER ~= GEA_MIGRATION_TARGET OR APPLICATIONFOLDER ~= GeaTargetSlash) AND NOT ' +
      sameLocation +
      ")"
    : "";
  const legacyLocation = "GEA_OLD_LOCATION AND (" + inPlace + relocate + ")";
  const fallback =
    "NOT Installed AND NOT APPLICATIONFOLDER AND GEA_OLD_LOCATION AND GEA_OLD_VERSION AND NOT GEA_FRESH AND " +
    noMigration;
  const locations = searches
    .map(
      ([id, search, key, name]) => `<Property Id="${id}" Secure="yes">
      <RegistrySearch Id="${search}" Root="HKCU" Key="${key}" Name="${name}" Type="raw" Win64="yes"/>
    </Property>
    <SetProperty Id="${id}" Value="[GeaUnset]" Before="AppSearch" Sequence="first">${id}</SetProperty>`,
    )
    .join("\n    ");
  const allowed = new Set(catalog.map((row) => row.version));
  const cleanup = sources.map((source, number) => {
    installerVersion(source.version);
    const [, date, serial] = source.version.split(".").slice(-3);
    const guid = "48961468-E51C-405B-AD1D-" + date + serial.padStart(4, "0");
    if (
      !allowed.delete(source.version) ||
      (version && source.version.localeCompare(version, "en", { numeric: true }) >= 0)
    )
      throw Error("INVALID_LEGACY_VERSION");
    return `
    <Component Id="LegacyCleanup${number}" Guid="${guid}" Transitive="yes">
      <Condition>NOT Installed AND ${nsis} AND ${match(source)}</Condition>
      <RegistryValue Root="HKCU" Key="Software\\Synear GEA\\Installer" Name="Migrated-${source.version}" Type="integer" Value="1" KeyPath="yes"/>
      <RemoveRegistryKey Id="LegacyInstall${number}" Root="HKCU" Key="${install}" Action="removeOnInstall"/>
      <RemoveRegistryKey Id="LegacyUninstall${number}" Root="HKCU" Key="${uninstall}" Action="removeOnInstall"/>
      ${[...legacyInstallerFiles, ...source.files].map(removeFile).join("\n      ")}
    </Component>`;
  });
  if (rebootFixture)
    insert(
      "</Product>",
      '<InstallExecuteSequence><ScheduleReboot Before="InstallFinalize">NOT (REMOVE ~= "ALL")</ScheduleReboot></InstallExecuteSequence>',
    );
  if (readyGate) {
    const source = readyGate
      .replaceAll("&", "&amp;")
      .replaceAll('"', "&quot;")
      .replaceAll("<", "&lt;");
    insert(
      "</Product>",
      `
    <Condition Message="GEA requires Windows Installer rollback">NOT RollbackDisabled</Condition>
    <Property Id="GEA_READY_BROKER" Secure="yes"/>
    <Binary Id="GeaReadinessHelper" SourceFile="${source}"/>
    <CustomAction Id="GeaStopCandidate" BinaryKey="GeaReadinessHelper" ExeCommand='"[GEA_READY_BROKER]" "[APPLICATIONFOLDER]." "gate-stop"' Execute="rollback" Impersonate="yes" Return="check"/>
    <CustomAction Id="GeaCheckCandidate" BinaryKey="GeaReadinessHelper" ExeCommand='"[GEA_READY_BROKER]" "[APPLICATIONFOLDER]." "gate" "[ReplacedInUseFiles]"' Execute="deferred" Impersonate="yes" Return="check"/>
    <InstallExecuteSequence>
      <Custom Action="GeaStopCandidate" After="RemoveExistingProducts">NOT (REMOVE ~= "ALL")</Custom>
      <Custom Action="GeaCheckCandidate" After="GeaStopCandidate">NOT (REMOVE ~= "ALL")</Custom>
      <InstallExecuteAgain After="GeaCheckCandidate">NOT (REMOVE ~= "ALL")</InstallExecuteAgain>
    </InstallExecuteSequence>`,
    );
  }
  insert(
    "</Product>",
    `
    ${version ? '<Property Id="GEA_FRESH" Secure="yes"/>' : ""}
    <Property Id="APPLICATIONFOLDER" Secure="yes"/>
    ${locations}
    <SetProperty Id="APPLICATIONFOLDER" Value="[GEA_OLD_LOCATION]" After="AppSearch" Sequence="both">${fallback}</SetProperty>
    <SetProperty Id="GeaOldSlash" Value="[GEA_OLD_LOCATION]\\" After="AppSearch" Sequence="both">GEA_OLD_LOCATION</SetProperty>
    <SetProperty Id="GeaRequestedSlash" Value="[APPLICATIONFOLDER]\\" After="AppSearch" Sequence="both">APPLICATIONFOLDER</SetProperty>
    <SetProperty Id="GeaOriginSlash" Value="[GEA_MIGRATION_ORIGIN]\\" After="AppSearch" Sequence="both">GEA_MIGRATION_ORIGIN</SetProperty>
    <SetProperty Id="GeaTargetSlash" Value="[GEA_MIGRATION_TARGET]\\" After="AppSearch" Sequence="both">GEA_MIGRATION_TARGET</SetProperty>
    <SetProperty Id="GeaLocalDestination" Value="[LocalAppDataFolder]GEA-Desktop\\" After="CostFinalize" Sequence="execute">GEA_MIGRATION_TARGET</SetProperty>
    <SetProperty Id="GeaLocalDirectory" Value="[LocalAppDataFolder]GEA-Desktop" After="CostFinalize" Sequence="execute">GEA_MIGRATION_TARGET</SetProperty>
    <CustomAction Id="GeaRejectMigrationTarget" Error="GEA_MIGRATION_TARGET_MISMATCH"/>
    <InstallExecuteSequence>
      <Custom Action="GeaRejectMigrationTarget" Before="InstallValidate">NOT Installed AND GEA_MIGRATION_TARGET AND NOT (APPLICATIONFOLDER ~= GeaLocalDestination OR APPLICATIONFOLDER ~= GeaLocalDirectory)</Custom>
    </InstallExecuteSequence>
    <Condition Message="A matching per-user GEA installation is required">Installed OR ((NOT ALLUSERS OR (ALLUSERS = "2" AND MSIINSTALLPERUSER = "1")) AND APPLICATIONFOLDER AND ((${nsis} AND (${sources.map(match).join(" OR ")}) AND ${legacyLocation}) OR (NOT GEA_OLD_LOCATION AND ${noMigration} AND NOT GEA_OLD_VERSION AND (${msi}) AND (NOT GEA_FRESH OR (${nsis})))))</Condition>
    <Property Id="REINSTALLMODE" Value="amus"/>
    ${
      rollbackFixture
        ? `<CustomAction Id="GeaRollbackTest" Error="GEA_MIGRATION_TEST_ROLLBACK"/>
    <InstallExecuteSequence>
      <Custom Action="GeaRollbackTest" After="InstallExecute">NOT Installed</Custom>
    </InstallExecuteSequence>`
        : version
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
      <RemoveFile Id="LegacyDesktop" Directory="DesktopFolder" Name="Synear GEA.lnk" On="uninstall"/>
      <RemoveFile Id="LegacyMenu" Directory="ProgramMenuFolder" Name="Synear GEA.lnk" On="uninstall"/>
    </Component>
    ${cleanup.join("\n")}`,
  );
  insert(
    '<Directory Id="TARGETDIR" Name="SourceDir">',
    '<DirectoryRef Id="TARGETDIR"><Directory Id="DesktopFolder"/><Directory Id="ProgramMenuFolder"/></DirectoryRef>',
  );
  await writeFile(project, xml);
}
