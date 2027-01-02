import { prepareWindowsClients, verifyWindowsClients } from "./windows-clients.mjs";
import { windows04, windowsStrings, prepareWindowsPolicy } from "./desktop-core.mjs";
import { execFileSync } from "node:child_process";
import { withWindowsUpdateTrust } from "./update-trust.mjs";
import { withWindowsRestartFeedback } from "../../desktop/windows-restart-feedback.mjs";
import { createHash, X509Certificate } from "node:crypto";
import {
  readDesktopInput,
  bindCandidatePlugin,
  readDesktopPluginSource,
  personalMemoryPackage,
  verifyDesktopPluginArchive,
} from "./input.mjs";
import { inspectPluginArchive } from "../../src/host/plugin-release-source.ts";
import { cp, rename, readFile, writeFile, mkdir, readdir, stat, symlink } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import {
  candidateSequence,
  verifySetupFeed,
  loadPredecessors,
  packageWindowsUpdate,
  retainCandidate,
  retainNsisCandidate,
  verifyCandidatePair,
} from "./windows-update.mjs";
import { prepareDesktopRelease } from "../desktop-release.mjs";

import { installerProperties, verifyWindowsProperties } from "./file-properties.mjs";
import { prepareWindows, stageRunner } from "./prepare.mjs";
import { recoverableDirectoryInstaller, recoverableInstaller } from "./installer-recovery.mjs";
import {
  adaptSignedWindowsFactory,
  companyCertificateInstaller,
  resolveCompanyWindowsSigning,
  resolveCompanyWindowsUpdate,
  resolveWindowsFactoryChannel,
} from "./signing.mjs";

const root = resolve(process.argv[2]);
const gea = resolve(process.argv[3]);
const desktop = join(root, "apps/desktop");
const target = join(desktop, ".desktop-build/targets/win-x64");
const output = join(target, "gea-local");
const signed = process.env.GEA_WINDOWS_SIGNED === "1";
if (process.argv[5] === "--windows-isolated") throw Error("DESKTOP_BUILD_ENV_MISMATCH");
const artifactDirectory = join(target, signed ? "artifacts" : "unsigned-artifacts");
const packagedSupport = join(target, signed ? "gea-signed-runtime" : "runtime");

const geaSha = process.env.GEA_CANDIDATE_SOURCE ?? process.env.GITHUB_SHA;
let input = await readDesktopInput(process.argv[4], geaSha);
const coreSha = input.seed.core.head;
if (
  process.env.DSH_DESKTOP_BUILD_VERSION !== input.desktopVersion ||
  process.env.DSH_DESKTOP_BUILD_COMMIT !== coreSha ||
  process.env.DSH_DESKTOP_UNSIGNED !== "1"
)
  throw Error("DESKTOP_BUILD_ENV_MISMATCH");
process.env.GEA_COMPLETE_SOURCE_SHA = geaSha;
if (process.platform !== "win32" || process.arch !== "x64")
  throw Error("Windows x64 host required");
for (const [cwd, sha] of [
  [root, coreSha],
  [gea, geaSha],
]) {
  if (
    execFileSync("git", ["rev-parse", "HEAD"], {
      cwd,
      encoding: "utf8",
    }).trim() !== sha
  )
    throw Error("SOURCE_COMMIT_MISMATCH");
  if (
    execFileSync("git", ["status", "--porcelain"], {
      cwd,
      encoding: "utf8",
    }).trim()
  )
    throw Error("SOURCE_DIRTY");
}
if (input.frozenRuntime) {
  const { buildFrozenWindows } = await import("./frozen-runtime.mjs");
  await buildFrozenWindows(root, gea, input, process.argv[4]);
  process.exit(0);
}
const signing = signed ? resolveCompanyWindowsSigning() : undefined;
if (signing) process.env.DSH_DESKTOP_WINDOWS_CER_FILE = signing.certificateFile;
const signedUpdate = signed ? resolveCompanyWindowsUpdate(process.env) : undefined;
let candidatePlugin;
const singleNsis =
  process.env.GITHUB_JOB === "windows-candidate" && process.env.GEA_CANDIDATE_FORMAT === "nsis-b";
const unsignedCandidate =
  process.env.GITHUB_JOB === "windows-complete-package" &&
  process.env.GITHUB_REF_NAME === "codex/gea-360-signed-1215" &&
  !signed;
if (
  unsignedCandidate ||
  process.env.GITHUB_JOB === "windows-candidate" ||
  process.env.GEA_CANDIDATE_PLUGIN_SHA256
) {
  if (
    !unsignedCandidate &&
    (process.env.GITHUB_JOB !== "windows-candidate" ||
      !signed ||
      (singleNsis
        ? process.env.GEA_MSI_UPDATE !== "false" ||
          !!process.env.GEA_NEXT_VERSION ||
          input.desktopVersion !== "0.2.0-rc.2.20261218.906" ||
          signing.provider !== "windows-store"
        : process.env.GEA_CANDIDATE_FORMAT !== "msi-pair" ||
          process.env.GEA_MSI_UPDATE !== "true") ||
      !process.env.GEA_VERIFIED_PLUGIN_SHA256 ||
      process.env.GEA_CANDIDATE_PLUGIN_SHA256 !== process.env.GEA_VERIFIED_PLUGIN_SHA256)
  )
    throw Error("CANDIDATE_SCOPE_INVALID");
  candidatePlugin = await bindCandidatePlugin(
    input,
    gea,
    join(process.env.RUNNER_TEMP, "candidate-plugin"),
    process.env.GEA_CANDIDATE_PLUGIN_SHA256,
  );
  input = candidatePlugin.input;
}
const pluginSource = readDesktopPluginSource(input, gea);
let clientBuild;
const windowsScripts = coreSha === windows04.head ? join(output, "windows-scripts") : undefined;
const packagedDsh = join(
  target,
  signed ? "gea-signed-dsh" : windowsScripts ? "gea-client-dsh" : "dsh",
);
const { prepareOfficialGeaMain, companyWindowsExecutableName } = await import(
  pathToFileURL(join(gea, "desktop/official-branding.mjs"))
);
await mkdir(output, { recursive: true });
if (windowsScripts) await prepareWindowsPolicy(windowsScripts);
await writeFile(join(output, "fixed-input.json"), JSON.stringify(input, null, 2));
if (signing)
  await writeFile(
    join(output, "codesign.cer"),
    new X509Certificate(await readFile(signing.certificateFile)).raw,
  );
const require = createRequire(join(desktop, "package.json"));
const sharp = require("sharp");
const { packIco, TRAY_ICON_SIZES } = await import(
  pathToFileURL(join(desktop, "scripts/render-tray-icon.ts"))
);
const stages = [];
const run = stageRunner(root, output, stages);
function relocate(source, original) {
  return source
    .replace(
      /\b(from\s+|import\s*\()(['"])(\.{1,2}\/[^'"\n]+)\2/g,
      (_, prefix, quote, specifier) =>
        `${prefix}${quote}${pathToFileURL(resolve(dirname(original), specifier)).href}${quote}`,
    )
    .replaceAll("import.meta.dirname", JSON.stringify(dirname(original)))
    .replaceAll("import.meta.url", JSON.stringify(pathToFileURL(original).href));
}
const filePropertiesUrl = new URL("./file-properties.mjs", import.meta.url).href;
const installerNameFor = (version) =>
  `Synear-GEA-${version}-win-x64-${signed ? "signed" : "complete-local-unsigned"}.exe`;
const factoryPath = join(desktop, "scripts/electron-builder-config.mjs");
const nativeSource = join(output, "native");
await mkdir(join(nativeSource, "scripts"), { recursive: true });
await cp(join(desktop, "installer"), join(nativeSource, "installer"), {
  recursive: true,
});
const nativeScript = join(nativeSource, "scripts/prepare-windows-installer.ps1");
await cp(join(desktop, "scripts/prepare-windows-installer.ps1"), nativeScript);
const frameSource = join(nativeSource, "installer/window-frame.cpp");
await writeFile(
  frameSource,
  Buffer.concat([
    Buffer.from([0xef, 0xbb, 0xbf]),
    await readFile(frameSource),
    Buffer.from(`\n#define GEA_SIGNED_BUILD ${signed}\n`),
    await readFile(new URL("./retry-dialog.h", import.meta.url)),
  ]),
);
const prepareAnchor = "fileURLToPath(new URL('./prepare-windows-installer.ps1', import.meta.url))";
const signAnchor =
  "await windowsSigner({ path: join(buildPaths.root, 'installer-ui', 'window-frame.dll')";
const originalFactory = await readFile(factoryPath, "utf8");
if (
  originalFactory.split(prepareAnchor).length !== 2 ||
  originalFactory.split(signAnchor).length !== 2
)
  throw Error("GEA_WINDOWS_PREPARE_DRIFT");
const beforeSign = originalFactory.lastIndexOf(
  "if (windowsSigner !== undefined)",
  originalFactory.indexOf(signAnchor),
);
if (beforeSign < originalFactory.indexOf(prepareAnchor))
  throw Error("GEA_WINDOWS_HELPER_SIGN_ORDER");
const withHelper =
  originalFactory.slice(0, beforeSign) +
  `await stampWindowsFile(${JSON.stringify(desktop)},join(buildPaths.root,'installer-ui','window-frame.dll'),windowsFileProperties(buildVersion).helper);\n      ` +
  originalFactory.slice(beforeSign);
let factory =
  `import {stampWindowsFile,windowsFileProperties} from ${JSON.stringify(filePropertiesUrl)};\n` +
  relocate(withHelper.replace(prepareAnchor, JSON.stringify(nativeScript)), factoryPath);
const policy =
  /const policy = (?:!packagesWindows && unsigned \? undefined : )?resolveDesktopPolicyEnvironment\(env\)/g;
if (factory.match(policy)?.length !== 1) throw Error("LOCAL_CONFIG_ADAPTER_DRIFT");
factory = factory.replace(policy, "const policy = undefined");
if (signed) factory = adaptSignedWindowsFactory(factory, desktop, packagedSupport);
await writeFile(join(output, "builder-factory.mjs"), factory);
const iconPath = join(gea, "desktop/build/icon.png");
const trayIconPath = join(output, "gea-tray.ico");
const trayIcon = packIco(
  await Promise.all(
    [...TRAY_ICON_SIZES, 256].map(async (size) => ({
      size,
      png: await sharp(iconPath).resize(size, size).png().toBuffer(),
    })),
  ),
);
await writeFile(trayIconPath, trayIcon);
const installerUi = join(target, "installer-ui");
await mkdir(installerUi, { recursive: true });
for (const asset of ["brand", "brand-2x", "brand-dark", "brand-dark-2x", "uninstaller-sidebar"]) {
  const original = await sharp(join(desktop, "installer/assets", `${asset}.png`)).metadata();
  const background = asset.includes("dark") ? "#151517" : "#ffffff";
  const foreground = asset.includes("dark") ? "#ffffff" : "#151517";
  const height = Math.floor(Math.min(original.height * 0.42, original.width * 0.2));
  const logo = await sharp(iconPath).resize(height, height).png().toBuffer();
  const svg = `<svg width="${original.width}" height="${original.height}"><rect width="100%" height="100%" fill="${background}"/><text x="50%" y="70%" text-anchor="middle" font-family="Segoe UI,Arial" font-size="${Math.floor(height * 0.3)}" fill="${foreground}">Synear GEA</text></svg>`;
  await sharp(Buffer.from(svg))
    .composite([
      {
        input: logo,
        left: Math.floor((original.width - height) / 2),
        top: Math.floor(original.height * 0.15),
      },
    ])
    .png()
    .toFile(join(output, `${asset}.png`));
}
const strings = await windowsStrings(desktop, coreSha);
await writeFile(join(output, "gea-strings.nsh"), strings);
const installerDirectories = join(output, "gea-installer-directories.nsh");
const installerManifest = join(output, "gea-application-manifest.txt");
await writeFile(
  installerDirectories,
  recoverableDirectoryInstaller(
    await readFile(join(desktop, "scripts/installer-directories.nsh"), "utf8"),
  ),
);
const installerPath = join(output, "gea-core-installer.nsh");
const installer = recoverableInstaller(
  await readFile(join(desktop, "scripts/installer.nsh"), "utf8"),
  installerDirectories,
);
await writeFile(
  installerPath,
  signing?.provider === "company-pfx"
    ? companyCertificateInstaller(installer, desktop)
    : installer.replaceAll("${__FILEDIR__}", join(desktop, "scripts")),
);
async function configureInstaller(version, phaseOutput) {
  const installerName = installerNameFor(version);
  await writeFile(
    join(output, "gea-installer.nsh"),
    installerProperties(version, installerName) +
      `!define INSTALLER_STRINGS_FILE "${join(output, "gea-strings.nsh")}"\n!define GEA_APPLICATION_MANIFEST "${installerManifest}"\n!include "${installerPath}"\n`,
  );
  const config = `import { configureWindowsProperties } from ${JSON.stringify(filePropertiesUrl)};
import { createElectronBuilderConfig } from './builder-factory.mjs';
import { installNativeInstallerExtraction } from ${JSON.stringify(new URL("./installer-recovery.mjs", import.meta.url).href)};
import { officialGeaBranding } from ${JSON.stringify(pathToFileURL(join(gea, "desktop/official-branding.mjs")).href)};
import { execFileSync } from 'node:child_process';
installNativeInstallerExtraction(${JSON.stringify(desktop)}, ${JSON.stringify(installerManifest)});
const config = officialGeaBranding(createElectronBuilderConfig(process.env, undefined, undefined, ${JSON.stringify(packagedDsh)}), { windowsScripts: ${JSON.stringify(windowsScripts)}, companySeed: ${JSON.stringify(join(target, "company-seed"))}, corePredecessors: process.env.GEA_DESKTOP_CORE_PREDECESSORS, brandedMain: ${JSON.stringify(join(output, "company-main/main.js"))} });
if (config.extraMetadata.dshMandatoryUpdatePolicy !== undefined || ${signedUpdate ? "config.publish?.[0]?.url !== " + JSON.stringify(signedUpdate.publicUrl) : "config.publish !== null"}) throw Error('COMPANY_DESKTOP_ADAPTER_DRIFT');
config.files.push({from: ${JSON.stringify(join(gea, "desktop"))},to: ".",filter:["windows-update-trust.mjs"]});
config.artifactName = ${JSON.stringify(installerName)};
configureWindowsProperties(config, ${JSON.stringify(desktop)}, ${JSON.stringify(version)}, ${JSON.stringify(phaseOutput)});
config.extraMetadata = { ...config.extraMetadata, ...${JSON.stringify(clientBuild ? { dshClientBuild: clientBuild } : {})}, dshLocalTestBuild: ${!signed}, geaBrandingCommit: process.env.GEA_COMPLETE_SOURCE_SHA, dshLocalPackaging: '${signed ? "official-layout-gea-windows-signed-no-publish" : "official-layout-gea-windows-unsigned-no-publish"}' };
config.win = { ...config.win, icon: ${JSON.stringify(iconPath)}, target: [{ target: 'nsis', arch: ['x64'] }] };
config.extraResources = config.extraResources.map(item => item.to === 'tray.ico' ? { ...item, from: ${JSON.stringify(trayIconPath)} } : item);
config.nsis = { ...config.nsis, deleteAppDataOnUninstall: false, include: ${JSON.stringify(join(output, "gea-installer.nsh"))} };
const prepare = config.beforeBuild;
config.beforeBuild = async (...args) => {
  const result = await prepare(...args);
  execFileSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', ${JSON.stringify(join(output, "brand-bitmaps.ps1"))}]);
  return result;
};
export default config;
`;
  await writeFile(join(output, "gea-builder.mjs"), config);
}
await writeFile(
  join(output, "brand-bitmaps.ps1"),
  `$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Drawing
foreach ($asset in @('brand', 'brand-2x', 'brand-dark', 'brand-dark-2x', 'uninstaller-sidebar')) {
  $image = [Drawing.Image]::FromFile((Join-Path $PSScriptRoot "$asset.png"))
  try {
    $bitmap = [Drawing.Bitmap]::new($image.Width, $image.Height, [Drawing.Imaging.PixelFormat]::Format24bppRgb)
    try {
      $graphics = [Drawing.Graphics]::FromImage($bitmap)
      try { $graphics.DrawImage($image, 0, 0, $image.Width, $image.Height) } finally { $graphics.Dispose() }
      $bitmap.Save((Join-Path '${installerUi.replaceAll("'", "''")}' "$asset.bmp"), [Drawing.Imaging.ImageFormat]::Bmp)
    } finally { $bitmap.Dispose() }
  } finally { $image.Dispose() }
}
`,
);
const smokePath = join(desktop, "scripts/smoke-packaged-runtime.ts");
const smoke = relocate(
  (await readFile(smokePath, "utf8"))
    .replaceAll("'DeepSeek Harness.exe'", JSON.stringify(companyWindowsExecutableName + ".exe"))
    .replace(
      "const { executable, resources } = unpackedDesktopPaths(artifacts, target)",
      'const { resources } = unpackedDesktopPaths(artifacts, target)\nconst executable = join(dirname(resources), "GEA Desktop.exe")',
    )
    .replaceAll("paths.dsh", JSON.stringify(packagedDsh)),
  smokePath,
);
await writeFile(join(output, "smoke-gea.mts"), smoke);

const seedInput = structuredClone(input.seed);
await mkdir(join(output, "packages"));
async function downloadPackage(row) {
  const response = await fetch(row.url, {
    redirect: "error",
    signal: AbortSignal.timeout(120000),
  });
  if (response.status !== 200) throw Error("PACKAGE_DOWNLOAD_FAILED");
  const reader = response.body?.getReader();
  if (!reader) throw Error("PACKAGE_DOWNLOAD_BODY_MISSING");
  const chunks = [];
  let size = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > 32 * 1024 * 1024) throw Error("PACKAGE_DOWNLOAD_SIZE_LIMIT");
      chunks.push(value);
    }
  } finally {
    await reader.cancel();
    reader.releaseLock();
  }
  return Buffer.concat(chunks);
}
for (const row of seedInput.packages) {
  const local = row.name === candidatePlugin?.name;
  const bytes = local ? candidatePlugin.bytes : await downloadPackage(row);
  if (createHash("sha256").update(bytes).digest("hex") !== row.sha256)
    throw Error("PACKAGE_DOWNLOAD_HASH_MISMATCH");
  row.path = join(
    output,
    "packages",
    local ? candidatePlugin.filename : new URL(row.url).pathname.split("/").at(-1),
  );
  await writeFile(row.path, bytes, { flag: "wx" });
  verifyDesktopPluginArchive(row.path, row, input);
  if (row.name === personalMemoryPackage) continue;
  const manifest = await inspectPluginArchive(row.path);
  if (manifest.name !== row.name || manifest.version !== row.version)
    throw Error("PACKAGE_DOWNLOAD_IDENTITY_MISMATCH");
}
await writeFile(join(output, "input-three.json"), JSON.stringify(seedInput));
const { coreReuse, runtimeReuse, skipped } = await prepareWindows(root, output, run);
if (windowsScripts)
  await run("build-native-desktop", ["run", "build:native", "--arch", "x64"], desktop);
if (signed || windowsScripts) {
  await cp(join(target, "dsh"), packagedDsh, {
    recursive: true,
    force: false,
    errorOnExist: true,
  });
}
if (windowsScripts) {
  clientBuild = await prepareWindowsClients(
    desktop,
    packagedDsh,
    process.env.GEA_DESKTOP_CORE_PREDECESSORS,
  );
}
if (signed) {
  process.env.DSH_DESKTOP_PACKAGING_RUN_DIR = join(output, "windows-signature-audit");
  await mkdir(process.env.DSH_DESKTOP_PACKAGING_RUN_DIR, { recursive: true });
  await cp(join(target, "runtime"), packagedSupport, {
    recursive: true,
    force: false,
    errorOnExist: true,
  });
  const signingScript = join(output, "sign-company-runtime.mts");
  await writeFile(
    signingScript,
    `import {readFile} from 'node:fs/promises';
import {createCompanyWindowsSigner} from ${JSON.stringify(new URL("./signing.mjs", import.meta.url).href)};
import {repairDanglingAuthenticodeDirectory,scrubWindowsSigningEnvironment} from ${JSON.stringify(pathToFileURL(join(desktop, "scripts/windows-sign.mjs")).href)};
import {signWindowsDesktopRuntime,signWindowsPrimaryRuntime} from ${JSON.stringify(pathToFileURL(join(desktop, "scripts/sign-primary-runtime.ts")).href)};
import {smokePrimaryRuntime} from ${JSON.stringify(pathToFileURL(join(desktop, "scripts/prepare-primary-runtime.ts")).href)};
import {smokePreparedRuntime} from ${JSON.stringify(pathToFileURL(join(desktop, "scripts/smoke-prepared-runtime.ts")).href)};
import {recordPackagingEvent} from ${JSON.stringify(pathToFileURL(join(desktop, "scripts/packaging-run.mjs")).href)};
const root=${JSON.stringify(packagedDsh)};
const sign=createCompanyWindowsSigner({certificateFile:process.env.DSH_DESKTOP_WINDOWS_CER_FILE,repairExecutable:repairDanglingAuthenticodeDirectory,signingEnvironment:scrubWindowsSigningEnvironment(process.env)});
const options={sign,thumbprint:${JSON.stringify(signing.thumbprint ?? new X509Certificate(await readFile(signing.certificateFile)).fingerprint.replaceAll(":", ""))},record:event=>recordPackagingEvent(process.env.DSH_DESKTOP_PACKAGING_RUN_DIR,event)};
await signWindowsPrimaryRuntime(${JSON.stringify(join(packagedSupport, "primary-runtime"))},{...options,smoke:smokePrimaryRuntime});
const {version}=JSON.parse(await readFile(${JSON.stringify(join(packagedDsh, "package.json"))},'utf8'));
await signWindowsDesktopRuntime(root,version,{...options,smoke:descriptor=>smokePreparedRuntime(root,${JSON.stringify(join(target, "electron/electron.exe"))},${JSON.stringify(packagedSupport)},descriptor)});
`,
  );
  await run("sign-company-runtime", ["exec", "tsx", signingScript]);
}

const seedStarted = Date.now();
const seedRoot = join(target, "seed-root");
await mkdir(seedRoot, { recursive: true });
await symlink(packagedDsh, join(seedRoot, "dsh"), "junction");
execFileSync(
  process.execPath,
  [
    join(gea, "desktop/prepare-company-seed.mjs"),
    seedRoot,
    packagedSupport,
    join(target, "company-seed"),
    join(target, "seed-home"),
    join(output, "input-three.json"),
  ],
  { env: process.env, stdio: "inherit" },
);
stages.push({ name: "prepare-company-seed", code: 0, seconds: (Date.now() - seedStarted) / 1000 });
if (signed) process.env.DSH_DESKTOP_UNSIGNED = "0";
const restartMain = await prepareOfficialGeaMain(desktop, output);
const trustedMain = withWindowsUpdateTrust(
  withWindowsRestartFeedback(await readFile(restartMain, "utf8")),
  signedUpdate?.publisherCertificate,
);
await writeFile(restartMain, trustedMain);
const qualification = process.env.GEA_MSI_UPDATE === "true";
const legacy = qualification ? await loadPredecessors(join(target, "previous-installers")) : null;
const sharedOutput = output;
const versions = candidateSequence(
  input.desktopVersion,
  qualification ? process.env.GEA_NEXT_VERSION : undefined,
);
const sequence = [];
const destination =
  qualification || singleNsis ? join(process.env.RUNNER_TEMP, "gea-updates") : null;
for (const version of versions) {
  const first = version === input.desktopVersion;
  const phaseOutput = first ? output : join(target, "next-local");
  if (!first) {
    await mkdir(phaseOutput);
    await rename(artifactDirectory, join(target, "first-candidate-artifacts"));
    await writeFile(
      join(phaseOutput, "fixed-input.json"),
      JSON.stringify({ ...input, desktopVersion: version }, null, 2),
    );
  }
  const phaseStages = first ? stages : [];
  process.env.DSH_DESKTOP_BUILD_VERSION = version;
  await configureInstaller(version, phaseOutput);
  await buildVersion(
    { ...input, desktopVersion: version },
    phaseOutput,
    phaseStages,
    first ? run : stageRunner(root, phaseOutput, phaseStages),
  );
}
if (qualification) {
  verifyCandidatePair(sequence);
  await rename(artifactDirectory, join(target, "next-candidate-artifacts"));
  await rename(join(target, "first-candidate-artifacts"), artifactDirectory);
  const original = JSON.parse(await readFile(join(output, "result.json"), "utf8"));
  if (signed) await prepareDesktopRelease(artifactDirectory, geaSha, join(output, "result.json"));
  if (original.sha256 !== sequence[0].sha256) throw Error("DELIVERY_ARTIFACT_MISMATCH");
}
if (destination) {
  if (singleNsis && sequence.length !== 1) throw Error("SINGLE_NSIS_REQUIRED");
  await writeFile(
    join(destination, "packages.json"),
    JSON.stringify({
      source: geaSha,
      run: process.env.GITHUB_RUN_ID,
      signed,
      candidates: sequence,
    }),
    { flag: "wx" },
  );
}

async function buildVersion(input, output, stages, run) {
  await run(
    "package-windows",
    [
      "exec",
      "electron-builder",
      "--config",
      join(sharedOutput, "gea-builder.mjs"),
      "--win",
      "--x64",
      "--publish",
      "never",
    ],
    desktop,
  );
  const resources = join(artifactDirectory, "win-unpacked/resources");
  if (!(await readFile(join(resources, "tray.ico"))).equals(trayIcon))
    throw Error("DESKTOP_PACKAGED_TRAY_ICON_MISMATCH");
  await run(
    "smoke-windows",
    ["exec", "tsx", join(sharedOutput, "smoke-gea.mts"), ...(signed ? [] : ["--unsigned"])],
    desktop,
  );
  const appRoot = join(resources, "app.asar");
  const supportRoot = join(resources, "runtime");
  const seed = join(resources, "company-seed");
  const executable = join(artifactDirectory, "win-unpacked", companyWindowsExecutableName + ".exe");
  const cleanHome = join(target, "offline-new-install-" + input.desktopVersion);
  const firstInstallStarted = Date.now();
  execFileSync(
    executable,
    ["--expose-internals", join(appRoot, "company-bootstrap.mjs"), appRoot, supportRoot, seed],
    {
      env: { ...process.env, ELECTRON_RUN_AS_NODE: "1", DSH_HOME: cleanHome },
      stdio: "inherit",
    },
  );
  const receipt = JSON.parse(
    await readFile(join(cleanHome, "profiles/desktop/gea/bootstrap/receipt.json"), "utf8"),
  );
  if (
    receipt.status !== "installed" ||
    JSON.stringify(receipt.packages) !==
      JSON.stringify(input.seed.packages.map(({ name, version }) => ({ name, version })))
  )
    throw Error("DESKTOP_BUNDLED_NEW_INSTALL_FAILED");
  stages.push({
    name: "isolated-first-install",
    code: 0,
    seconds: (Date.now() - firstInstallStarted) / 1000,
  });
  await writeFile(join(output, "first-install-receipt.json"), JSON.stringify(receipt, null, 2));
  if (windowsScripts) {
    const { desktopRefresh } = JSON.parse(
      await readFile(join(resources, "scripts/ci-core-policy.json")),
    );
    if (
      desktopRefresh?.scope !== "windows-candidate" ||
      desktopRefresh.signedInstallers?.length !== 2
    )
      throw Error("GEA_CORE_PREDECESSOR_REQUIRED");
    await writeFile(
      join(output, "core-predecessors.json"),
      JSON.stringify({ status: "predecessors-verified", desktopRefresh }, null, 2),
    );
  } else
    execFileSync(
      executable,
      [
        "--expose-internals",
        join(gea, "scripts/windows-complete-local/legacy-bootstrap.mjs"),
        appRoot,
        supportRoot,
        seed,
        join(output, "legacy-bootstrap"),
      ],
      {
        env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
        stdio: "inherit",
      },
    );
  const installerName = installerNameFor(input.desktopVersion);
  const windowsProperties = verifyWindowsProperties(
    {
      setup: join(artifactDirectory, installerName),
      app: executable,
      helper: join(installerUi, "window-frame.dll"),
    },
    input.desktopVersion,
    installerName,
  );
  windowsProperties.uninstall = JSON.parse(
    await readFile(join(output, "uninstall-properties.json"), "utf8"),
  );
  let windowsInstaller;
  const folder = join(target, "msi-" + input.desktopVersion);
  if (legacy) {
    const started = Date.now();
    windowsInstaller = {
      version: input.desktopVersion,
      ...(await packageWindowsUpdate({
        desktop,
        version: input.desktopVersion,
        folder,
        output: artifactDirectory,
        legacy,
        signed,
      })),
    };
    stages.push({ name: "package-msi-update", code: 0, seconds: (Date.now() - started) / 1000 });
  }
  const files = (await readdir(artifactDirectory)).filter((name) => name.endsWith(".exe"));
  if (files.length !== 1) throw Error("EXPECTED_ONE_INSTALLER");
  const artifact = join(artifactDirectory, files[0]);
  if (windowsInstaller) {
    windowsProperties.wrapper = verifyWindowsProperties(
      { setup: artifact },
      input.desktopVersion,
      files[0],
    ).setup;
  }
  console.log("Verified Windows file properties", JSON.stringify(windowsProperties));
  if (signed) {
    const { resolveWindowsUpdatePublisher } = await import(
      pathToFileURL(join(desktop, "scripts/windows-sign.mjs")).href
    );
    const yaml = createRequire(require.resolve("electron-updater/package.json"))("js-yaml");
    const update = yaml.load(await readFile(join(resources, "app-update.yml"), "utf8"));
    const channel = resolveWindowsFactoryChannel(originalFactory, require, process.env);
    const publishers = Array.isArray(update.publisherName)
      ? update.publisherName
      : [update.publisherName];
    if (
      update.provider !== "generic" ||
      update.url !== signedUpdate.publicUrl ||
      update.channel !== channel ||
      update.useMultipleRangeRequest !== false ||
      publishers.length !== 1 ||
      publishers[0] !== resolveWindowsUpdatePublisher(signedUpdate.publisherCertificate)
    )
      throw Error("DESKTOP_SIGNED_UPDATE_CONFIG_MISMATCH");
    const metadata = yaml.load(await readFile(join(artifactDirectory, `${channel}.yml`), "utf8"));
    await verifySetupFeed(metadata, input.desktopVersion, artifact);
    if (input.fromNightly && channel === "stable")
      await cp(join(artifactDirectory, "stable.yml"), join(artifactDirectory, "nightly.yml"), {
        force: false,
        errorOnExist: true,
      });
    const { inspectWindowsRuntimeSignature } = await import(
      pathToFileURL(join(desktop, "scripts/windows-runtime-signature.mjs")).href
    );
    const signatures = [artifact, executable];
    if (windowsInstaller)
      signatures.push(
        join(folder, "Synear-GEA-" + input.desktopVersion + ".msi"),
        join(folder, "GEA-Recovery.exe"),
      );
    const expectedThumbprint = new X509Certificate(
      await readFile(signing.certificateFile),
    ).fingerprint.replaceAll(":", "");
    for (const path of signatures) {
      const signature = await inspectWindowsRuntimeSignature(path);
      if (
        signature.status !== "Valid" ||
        !signature.timestamped ||
        signature.thumbprint?.toUpperCase() !== expectedThumbprint
      )
        throw Error("DESKTOP_INSTALLER_SIGNATURE_INVALID");
    }
    if (windowsInstaller) {
      windowsInstaller.timestampedSigner = expectedThumbprint;
      windowsInstaller.recoverySha256 = createHash("sha256")
        .update(await readFile(join(folder, "GEA-Recovery.exe")))
        .digest("hex");
    }
  }
  for (const cwd of [root, gea])
    if (
      execFileSync("git", ["status", "--porcelain"], {
        cwd,
        encoding: "utf8",
      }).trim()
    )
      throw Error("BUILD_SOURCE_CHANGED");
  const asar = createRequire(require.resolve("app-builder-lib/package.json"))("@electron/asar");
  if (
    asar.extractFile(appRoot, "lib/main.js").toString("utf8") !== trustedMain ||
    !asar
      .extractFile(appRoot, "windows-update-trust.mjs")
      .equals(await readFile(join(gea, "desktop/windows-update-trust.mjs")))
  )
    throw Error("WINDOWS_UPDATE_TRUST_MISSING");
  const packaged = JSON.parse(asar.extractFile(appRoot, "package.json").toString("utf8"));
  if (
    packaged.dshBuildCommit !== coreSha ||
    packaged.dshBuildDirty !== false ||
    packaged.geaBrandingCommit !== geaSha ||
    packaged.version !== input.desktopVersion ||
    packaged.main !== "official-main.cjs"
  )
    throw Error("DESKTOP_PACKAGED_SOURCE_MISMATCH");
  if (clientBuild)
    verifyWindowsClients(clientBuild, packaged, (path) =>
      asar.extractFile(appRoot, join(...path.split("/"))),
    );
  const actualSeed = JSON.parse(await readFile(join(seed, "manifest.json"), "utf8"));
  if (
    JSON.stringify(
      actualSeed.packages.map(({ name, version, sha256 }) => ({
        name,
        version,
        sha256,
      })),
    ) !==
    JSON.stringify(
      input.seed.packages.map(({ name, version, sha256 }) => ({
        name,
        version,
        sha256,
      })),
    )
  )
    throw Error("DESKTOP_PACKAGED_SEED_MISMATCH");
  if (candidatePlugin) {
    const plugin = actualSeed.packages.find((row) => row.name === candidatePlugin.name);
    const loaded = receipt.packages.find((row) => row.name === candidatePlugin.name);
    const archive = join(seed, "archives", candidatePlugin.filename);
    if (
      pluginSource.head !== geaSha ||
      plugin.file !== candidatePlugin.filename ||
      !loaded ||
      loaded.version !== plugin.version ||
      !(await readFile(archive)).equals(candidatePlugin.bytes)
    )
      throw Error("CANDIDATE_INSTALLED_PLUGIN_MISMATCH");
    const identity = {
      head: geaSha,
      run: process.env.GITHUB_RUN_ID,
      version: input.desktopVersion,
      plugin,
      loaded,
      unsigned: !signed,
      installer: files[0],
      installerSha256: createHash("sha256")
        .update(await readFile(artifact))
        .digest("hex"),
    };
    await writeFile(join(output, "candidate-source.json"), JSON.stringify(identity), {
      flag: "wx",
    });
    console.log("CANDIDATE_PLUGIN_VERIFIED", JSON.stringify(identity));
  }
  const fileIdentity = async (path) => ({
    path,
    size: (await stat(path)).size,
    sha256: createHash("sha256")
      .update(await readFile(path))
      .digest("hex"),
  });
  await writeFile(
    join(output, "result.json"),
    JSON.stringify(
      {
        status: "packaged-and-runtime-smoke-passed",
        windowsProperties,
        windowsInstaller,
        coreSha,
        coreReuse,
        runtimeReuse,
        cachePreflight: process.env.DSH_DELIVERY_PREFLIGHT
          ? JSON.parse(await readFile(process.env.DSH_DELIVERY_PREFLIGHT, "utf8"))
          : { reason: "unknown" },
        skipped,
        geaSha,
        workflowSha: process.env.GITHUB_SHA,
        geaPluginSourceSha: pluginSource.head,
        coreRoot: root,
        geaRoot: gea,
        artifact: files[0],
        size: (await stat(artifact)).size,
        sha256: createHash("sha256")
          .update(await readFile(artifact))
          .digest("hex"),
        coreSourceUnchanged: true,
        windowsHost: process.platform + "-" + process.arch,
        unsigned: !signed,
        windowsSigning: signing
          ? {
              provider: signing.provider,
              publisher: signing.publisher,
              fingerprint: signing.fingerprint,
              updateUrl: signedUpdate.publicUrl,
            }
          : null,
        publish: false,
        localCandidate: Boolean(candidatePlugin),
        ...(input.fromNightly ? { fromNightly: true } : {}),
        freshCompanyProfileProvisioning: receipt,
        pluginUpdateSubmit: "no real business or user update submitted",
        nativeDeviceAcceptance: "not performed",
        actualNativeUpdateAcceptance: false,
        inputSha256: createHash("sha256").update(JSON.stringify(input)).digest("hex"),
        executable: await fileIdentity(executable),
        appAsar: await fileIdentity(appRoot),
        entry: {
          path: "official-main.cjs",
          sha256: createHash("sha256")
            .update(asar.extractFile(appRoot, "official-main.cjs"))
            .digest("hex"),
        },
        packaged,
        seed: actualSeed,
        runner: {
          name: process.env.RUNNER_NAME,
          os: process.env.RUNNER_OS,
          arch: process.env.RUNNER_ARCH,
          image: process.env.ImageOS,
          imageVersion: process.env.ImageVersion,
          runId: process.env.GITHUB_RUN_ID,
          runAttempt: process.env.GITHUB_RUN_ATTEMPT,
        },
        stages,
      },
      null,
      2,
    ),
  );

  await writeFile(join(output, "stages.json"), JSON.stringify(stages, null, 2));
  if (signed) {
    const receiptPath = join(output, "result.json");
    const plan = await prepareDesktopRelease(artifactDirectory, geaSha, receiptPath);
    await writeFile(join(output, "release-plan.json"), JSON.stringify(plan, null, 2));
    if (singleNsis)
      sequence.push(await retainNsisCandidate(destination, plan, receiptPath, signing.thumbprint));
  }

  if (qualification) {
    const receiptPath = join(output, "result.json");
    const current = JSON.parse(await readFile(receiptPath, "utf8"));
    sequence.push(
      await retainCandidate(destination, current, artifactDirectory, receiptPath, folder),
    );
  }
}
