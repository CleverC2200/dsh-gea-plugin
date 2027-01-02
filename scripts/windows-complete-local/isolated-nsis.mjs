import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { copyFile, mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import YAML from "yaml";
import { certumWindowsCertificate, certumWindowsUpdateUrl } from "./signing.mjs";
import { officialGeaBranding } from "../../desktop/official-branding.mjs";
import {
  configureWindowsProperties,
  installerProperties,
  stampWindowsFile,
  windowsFileProperties,
} from "./file-properties.mjs";
import {
  installNativeInstallerExtraction,
  recoverableDirectoryInstaller,
  recoverableInstaller,
} from "./installer-recovery.mjs";

const load = (desktop, script) => import(pathToFileURL(join(desktop, "scripts", script)).href);

export async function prepareWindowsCandidate({ desktop, version, candidate }) {
  const { resolveWindowsUpdatePublisher } = await load(desktop, "windows-sign.mjs");
  const config = {
    provider: "generic",
    url: certumWindowsUpdateUrl,
    channel: "stable",
    useMultipleRangeRequest: false,
    updaterCacheDirName: "synear-gea-desktop-updater",
    publisherName: [resolveWindowsUpdatePublisher(certumWindowsCertificate)],
  };
  const unpacked = join(candidate, "win-unpacked");
  const { app } = windowsFileProperties(version);
  await stampWindowsFile(desktop, join(unpacked, app.OriginalFilename), app);
  await writeFile(join(unpacked, "resources/app-update.yml"), YAML.stringify(config));
  return config;
}

export async function prepareInstaller(desktop, version, candidate, output) {
  const require = createRequire(join(desktop, "package.json"));
  const { Arch, Platform } = require("electron-builder");
  const { readInstallerLocales } = await load(desktop, "installer-locales.mjs");
  const { appId, productName, win } = officialGeaBranding({
    files: [],
    extraResources: [],
  });
  const sidebar = join(output, "installer-ui", "uninstaller-sidebar.bmp");
  const config = {
    appId,
    productName,
    directories: { output },
    electronVersion: require("electron/package.json").version,
    extraMetadata: { version },
    publish: null,
    artifactName: "Synear-GEA-" + version + "-win-x64-complete-local-unsigned.exe",
    win: {
      ...win,
      icon: fileURLToPath(new URL("../../desktop/build/icon.png", import.meta.url)),
      forceCodeSigning: false,
      signAndEditExecutable: false,
    },
    nsis: {
      uninstallDisplayName: productName,
      installerSidebar: sidebar,
      uninstallerSidebar: sidebar,
      include: join(output, "gea-installer.nsh"),
      oneClick: false,
      perMachine: false,
      allowElevation: false,
      allowToChangeInstallationDirectory: false,
      installerLanguages: readInstallerLocales().map((locale) => locale.id),
      differentialPackage: true,
      deleteAppDataOnUninstall: false,
      packElevateHelper: false,
    },
  };
  configureWindowsProperties(config, desktop, version, output);
  return {
    config,
    projectDir: desktop,
    publish: "never",
    prepackaged: join(candidate, "win-unpacked"),
    targets: Platform.WINDOWS.createTarget("nsis", Arch.x64),
  };
}

async function sha256(file) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest("hex");
}

export async function writeWindowsCandidateFeeds({ installer, version, fromNightly = false }) {
  const blockmap = installer + ".blockmap";
  const digest = createHash("sha512");
  for await (const chunk of createReadStream(installer)) digest.update(chunk);
  const sha512 = digest.digest("base64");
  const size = (await stat(installer)).size;
  const path = basename(installer);
  const content = YAML.stringify({
    version,
    files: [{ url: path, size, sha512 }],
    path,
    sha512,
    releaseDate: new Date().toISOString(),
  });
  const names = fromNightly ? ["stable.yml", "nightly.yml"] : ["stable.yml"];
  const feeds = names.map((name) => join(dirname(installer), name));
  for (const file of feeds) await writeFile(file, content, { flag: "wx" });
  const files = [];
  for (const file of [installer, blockmap, ...feeds]) {
    files.push({
      name: basename(file),
      size: (await stat(file)).size,
      sha256: await sha256(file),
    });
  }
  return { blockmap, feeds, files };
}

export async function packageWindowsCandidate({
  desktop,
  version,
  candidate,
  ui,
  output,
  fromNightly = false,
  input,
}) {
  process.env.CSC_IDENTITY_AUTO_DISCOVERY = "false";
  const require = createRequire(join(desktop, "package.json"));
  const { build } = require("electron-builder");
  const { WinPackager } = require("app-builder-lib/out/winPackager.js");
  const { readInstallerLocales, renderInstallerStrings } = await load(
    desktop,
    "installer-locales.mjs",
  );
  const { installWindowsDirectoryInstaller } = await load(
    desktop,
    "windows-directory-installer.mjs",
  );
  const plan = await prepareInstaller(desktop, version, candidate, output);
  const installer = join(output, plan.config.artifactName);
  const target = join(output, "installer-ui");
  const scripts = join(desktop, "scripts");
  const directories = join(output, "gea-installer-directories.nsh");
  const strings = join(output, "gea-strings.nsh");
  const manifest = join(output, "gea-application-manifest.txt");
  await mkdir(output);
  await mkdir(target);
  for (const file of [
    "brand.bmp",
    "brand-2x.bmp",
    "brand-dark.bmp",
    "brand-dark-2x.bmp",
    "uninstaller-sidebar.bmp",
    "window-frame.dll",
  ]) {
    await copyFile(join(ui, file), join(target, file));
  }
  await stampWindowsFile(
    desktop,
    join(target, "window-frame.dll"),
    windowsFileProperties(version).helper,
  );
  await writeFile(
    strings,
    renderInstallerStrings(readInstallerLocales()).replaceAll("DeepSeek Harness", "Synear GEA"),
  );
  await writeFile(
    directories,
    recoverableDirectoryInstaller(
      await readFile(join(scripts, "installer-directories.nsh"), "utf8"),
    ),
  );
  const source = recoverableInstaller(
    await readFile(join(scripts, "installer.nsh"), "utf8"),
    directories,
  );
  await writeFile(
    plan.config.nsis.include,
    [
      installerProperties(version, plan.config.artifactName),
      '!define INSTALLER_BUILD_DIR "' + target + '"',
      '!define INSTALLER_STRINGS_FILE "' + strings + '"',
      '!define GEA_APPLICATION_MANIFEST "' + manifest + '"',
      source.replaceAll("${__FILEDIR__}", scripts),
    ].join("\n"),
  );
  installWindowsDirectoryInstaller();
  installNativeInstallerExtraction(desktop, manifest);
  plan.platformPackagerFactory = (info) => {
    const packager = new WinPackager(info);
    Object.defineProperty(packager.appInfo, "updaterCacheDirName", {
      value: "synear-gea-desktop-updater",
    });
    return packager;
  };
  let registration;
  plan.effectiveOptionComputed = ([defines]) => {
    const { APP_ID, APP_GUID, APP_FILENAME, PRODUCT_FILENAME, VERSION, UNINSTALL_APP_KEY } =
      defines;
    registration = {
      APP_ID,
      APP_GUID,
      APP_FILENAME,
      PRODUCT_FILENAME,
      VERSION,
      UNINSTALL_APP_KEY,
    };
    console.log(registration);
    return false;
  };
  await build(plan);
  const update = await writeWindowsCandidateFeeds({
    installer,
    version,
    fromNightly,
  });
  const receipt = {
    ...(input ? { input, inputSha256: await sha256(input) } : {}),
    version,
    registration,
    installer,
    fromNightly,
    size: update.files[0].size,
    sha256: update.files[0].sha256,
    manifestSha256: await sha256(manifest),
    signed: false,
    published: false,
    ...update,
  };
  await writeFile(join(output, "receipt.json"), JSON.stringify(receipt, null, 2) + "\n");
  return receipt;
}

if (import.meta.main) {
  const [candidate, ui, output] = process.argv.slice(2).map((value) => resolve(value));
  const input = join(candidate, "result.json");
  const { coreRoot, desktopVersion: version } = JSON.parse(await readFile(input, "utf8"));
  const desktop = join(coreRoot, "apps", "desktop");
  const receipt = await packageWindowsCandidate({
    desktop,
    version,
    candidate,
    ui,
    output,
    input,
  });
  console.log(receipt);
}
