import { companyStartupIntegration } from "./company-main-integration.mjs";
import {
  checkDesktopCorePredecessors,
  registerDesktopCoreRefresh,
} from "./prepare-core-refresh.mjs";
import { windows04 } from "../scripts/windows-complete-local/desktop-core.mjs";
import { ciCores } from "../scripts/ci-core-policy.mjs";
import { fileURLToPath } from "node:url";
import { readFile, writeFile, mkdir } from "node:fs/promises";
import { dirname, basename, join } from "node:path";
import { createHash } from "node:crypto";
import { createRequire } from "node:module";

export const companyWindowsExecutableName = "GEA Desktop";

export async function prepareOfficialGeaMain(desktop, output) {
  const source = await readFile(join(desktop, "lib/main.js"), "utf8");
  if (!source.includes("DeepSeek Harness")) throw Error("COMPANY_DESKTOP_BRANDING_DRIFT");
  const directory = join(output, "company-main");
  await mkdir(directory, { recursive: true });
  const main = join(directory, "main.js");
  await writeFile(
    main,
    companyStartupIntegration(source)
      .replaceAll("DeepSeek Harness", "Synear GEA")
      .replaceAll(/(setAsDefaultProtocolClient\(\s*["'])dsh(["']\s*\))/g, "$1synear-gea$2")
      .replaceAll("dsh://open", "synear-gea://open"),
  );
  const preload = await readFile(join(desktop, "lib/preload-app.cjs"), "utf8");
  const open = "open: () => electron.ipcRenderer.invoke(DESKTOP_IPC.updatesOpen),";
  if (
    preload.split("protocolVersion: 1,").length !== 2 ||
    preload.split(open).length !== 2 ||
    preload.includes("restartPlugins:")
  )
    throw Error("GEA_DESKTOP_PRELOAD_CONTRACT_DRIFT");
  await writeFile(
    join(directory, "preload-app.cjs"),
    preload
      .replace("protocolVersion: 1,", "protocolVersion: 1,\n\t\tscopedDrafts: true,")
      .replace(
        open,
        'restartPlugins: id => electron.ipcRenderer.invoke("gea:restart-plugins", id),\n\t\t\t' +
          open,
      ),
  );
  return main;
}

export function officialGeaBranding(
  config,
  { companySeed, brandedMain, corePredecessors, windowsScripts } = {},
) {
  const scripts = windowsScripts ?? fileURLToPath(new URL("../scripts", import.meta.url));
  const scope = windowsScripts ? "windows-candidate" : "desktop";
  const icon = fileURLToPath(new URL("./build/icon.png", import.meta.url));
  const welcome = fileURLToPath(new URL("./official-welcome", import.meta.url));
  return {
    ...config,
    appId: "com.cleverc2200.gea.desktop",
    productName: "Synear GEA",
    artifactName: "Synear-GEA-${version}-mac-${arch}-local.${ext}",
    extraMetadata: {
      ...config.extraMetadata,
      productName: "Synear GEA",
      dshDesktopAppId: "com.cleverc2200.gea.desktop",
      ...(companySeed ? { main: "official-main.cjs" } : {}),
    },
    mac: {
      ...config.mac,
      icon,
      extendInfo: {
        ...config.mac?.extendInfo,
        NSMicrophoneUsageDescription:
          "Synear GEA uses your microphone to transcribe speech into message drafts.",
      },
    },
    win: { ...config.win, executableName: companyWindowsExecutableName },
    protocols: config.protocols?.map((protocol) => ({
      ...protocol,
      name: protocol.name === "DeepSeek Harness" ? "Synear GEA" : protocol.name,
      schemes: protocol.schemes?.map((scheme) => (scheme === "dsh" ? "synear-gea" : scheme)),
    })),
    files: [
      ...config.files.filter(
        (file) => !brandedMain || (file !== "lib/main.js" && file !== "lib/preload-app.cjs"),
      ),
      ...(brandedMain
        ? [
            {
              from: dirname(brandedMain),
              to: "lib",
              filter: [basename(brandedMain), "preload-app.cjs"],
            },
          ]
        : []),
      "!renderer/welcome.html",
      { from: welcome, to: "renderer", filter: ["**/*"] },
      {
        from: fileURLToPath(new URL("./build", import.meta.url)),
        to: "renderer/gea-brand",
        filter: ["icon.png"],
      },
      ...(companySeed
        ? [
            {
              from: fileURLToPath(new URL(".", import.meta.url)),
              to: ".",
              filter: [
                "official-main.cjs",
                "installation-readiness.cjs",
                "company-desktop.mjs",
                "controlled-restart.mjs",
                "company-startup.mjs",
                "company-trial-window.mjs",
                "company-trial-preload.cjs",
                "company-restart.cjs",
                "company-installation.mjs",
                "company-repair.mjs",
                "company-pnpm.mjs",
                "windows-job.mjs",
                "company-bootstrap.mjs",
                "core-refresh-approvals.json",
                "company.config.json",
                "company-home-migration.mjs",
                "company-draft-upgrade.mjs",
                "company-workspace.mjs",
                "company-gea-refresh.mjs",
                "company-update.mjs",
                "company-archives.mjs",
                "legacy-gea-cleanup.mjs",
                "plugin-storage.mjs",
                "plugin-store-lock.mjs",
                "plugin-store.mjs",
                "copy-graph.mjs",
                "core-layer.mjs",
                "core-file-mode.mjs",
                "physical-fs.mjs",
              ],
            },
          ]
        : []),
    ],
    extraResources: [
      ...config.extraResources.map((resource) =>
        resource.to === "icon.png" ? { ...resource, from: icon } : resource,
      ),
      ...(companySeed ? [{ from: companySeed, to: "company-seed", filter: ["**/*"] }] : []),
      ...(companySeed
        ? [
            {
              from: scripts,
              to: "scripts",
              filter: ["ci-core-policy.mjs", "ci-core-policy.json", "supported-cores.json"],
            },
          ]
        : []),
    ],
    ...(companySeed
      ? {
          beforePack: async (context) => {
            const required = windowsScripts ? windows04 : ciCores("required")[0];
            if (
              !required.version.startsWith("0.2.") ||
              (config.extraMetadata?.dshBuildCommit &&
                config.extraMetadata.dshBuildCommit !== required.head)
            ) {
              if (!corePredecessors) throw Error("GEA_CORE_PREDECESSOR_REQUIRED");
              await checkDesktopCorePredecessors({
                seed: companySeed,
                scripts,
                coreRepository: join(context.packager.projectDir, "../.."),
                evidence: corePredecessors,
                scope,
              });
            }
            await config.beforePack?.(context);
            Object.defineProperty(context.packager.appInfo, "updaterCacheDirName", {
              value: "synear-gea-desktop-updater",
            });
          },
          afterPack: async (context) => {
            await config.afterPack?.(context);
            const resources = context.packager.getResourcesDir(context.appOutDir);
            const path = join(resources, "company-seed/manifest.json");
            const manifest = JSON.parse(await readFile(path, "utf8"));
            const root = join(resources, "app.asar");
            const require = createRequire(join(context.packager.projectDir, "package.json"));
            const asar = createRequire(require.resolve("app-builder-lib/package.json"))(
              "@electron/asar",
            );
            const metadata = JSON.parse(asar.extractFile(root, "package.json"));
            if (metadata.name !== "@deepseek-ai/dsh-desktop")
              throw Error("GEA_DESKTOP_UPDATE_PACKAGE_IDENTITY_CHANGED");
            for (const artifact of manifest.core.artifacts)
              artifact.sha256 = createHash("sha256")
                .update(asar.extractFile(root, join(...artifact.path.split("/"))))
                .digest("hex");
            await writeFile(path, JSON.stringify(manifest, null, 2) + "\n");
            const required = windowsScripts ? windows04 : ciCores("required")[0];
            if (
              required.head !== manifest.core.head ||
              required.version !== manifest.core.version ||
              metadata.dshBuildCommit !== required.head
            )
              throw Error("GEA_SEED_CORE_MISMATCH");
            if (!required.version.startsWith("0.2."))
              await registerDesktopCoreRefresh({
                resources,
                coreRepository: join(context.packager.projectDir, "../.."),
                evidence: corePredecessors,
                scope,
                asar,
              });
          },
        }
      : {}),
  };
}
