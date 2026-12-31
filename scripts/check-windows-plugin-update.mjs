import { createHash } from "node:crypto";
import { readFile, readdir, writeFile, cp, rename } from "node:fs/promises";
import { execFileSync } from "node:child_process";
import { delimiter, join, resolve } from "node:path";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import { build } from "esbuild";
import { extractAll, createPackageWithOptions } from "@electron/asar";
import {
  legacyExecutable,
  installerFile as installer,
  downloadWindowsInstaller,
  verifyWindowsInstaller,
  runWindowsChecks,
  windowsNativeEntrypoints,
  windowsNativeInput,
  windowsCompanyInput,
} from "./ci-windows-update.mjs";
import { companyStartupIntegration as legacyStartup } from "../tests/fixtures/windows-02-startup.mjs";
import { companyStartupIntegration } from "../desktop/company-main-integration.mjs";
import { officialGeaBranding } from "../desktop/official-branding.mjs";
if (process.platform !== "win32") throw Error("WINDOWS_NATIVE_REQUIRED");
const companyDesktop = process.argv.includes("--company-desktop");
const input = companyDesktop ? windowsCompanyInput : windowsNativeInput;
const sourceHead = execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim();
const root = resolve(".runtime/windows-update-native");
const expected = input.installerSha256;
if (!companyDesktop || !process.argv.includes("--prefetched"))
  await downloadWindowsInstaller(input);
await verifyWindowsInstaller(installer, expected);
const seven = "C:/Program Files/7-Zip/7z.exe";
execFileSync(seven, ["x", installer, "-o" + join(root, "outer"), "-y"], { stdio: "ignore" });
async function find(directory, name) {
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const file = join(directory, entry.name);
    if (entry.name === name) return file;
    if (entry.isDirectory()) {
      const result = await find(file, name);
      if (result) return result;
    }
  }
}
const payload = await find(join(root, "outer"), "app-64.7z");
if (!payload) throw Error("WINDOWS_FIXED_RUNTIME_PAYLOAD_MISSING");
const app = join(root, "app");
execFileSync(seven, ["x", payload, "-o" + app, "-y"], { stdio: "ignore" });
const runtime = join(root, "runtime");
extractAll(join(app, "resources/app.asar"), runtime);
const manifest = JSON.parse(await readFile(join(runtime, "package.json"), "utf8"));
if (manifest.dshBuildCommit !== input.coreHead || manifest.dshBuildDirty !== false)
  throw Error("WINDOWS_FIXED_CORE_MISMATCH");
if (companyDesktop && manifest.version !== input.desktopVersion)
  throw Error("WINDOWS_FIXED_DESKTOP_MISMATCH");
const load = createRequire(join(runtime, "dsh/package.json")),
  controller = join(root, "controller.mjs");
const sdk = new Set([
  "@deepseek-ai/dsh-app-boot",
  "@deepseek-ai/dsh-atomic-write",
  "@deepseek-ai/dsh-plugin-manager/operations",
]);
await build({
  stdin: {
    contents: `export * from "./${windowsNativeEntrypoints.controller}"; export { mountDesktopUpdateOperations } from "./src/host/plugin-update-desktop.ts"; export { prepareWindowsFileCommit } from "./src/host/plugin-update-windows.ts";`,
    resolveDir: process.cwd(),
    loader: "ts",
  },
  outfile: controller,
  bundle: true,
  packages: "external",
  format: "esm",
  platform: "node",
  plugins: [
    {
      name: "fixed-windows-sdk",
      setup(b) {
        b.onResolve({ filter: /^@deepseek-ai\// }, (args) =>
          sdk.has(args.path)
            ? { path: pathToFileURL(load.resolve(args.path)).href, external: true }
            : undefined,
        );
      },
    },
  ],
});
const executable = join(app, "GEA Desktop.exe");
const restartUpdate = join(root, "restart-update.mjs");
if (companyDesktop) {
  const coreSource = await fetch(
    `https://raw.githubusercontent.com/CleverC2200/deepseek-harness/${input.coreHead}/apps/desktop/src/restart-update.ts`,
    { redirect: "error" },
  );
  if (!coreSource.ok) throw Error("WINDOWS_CORE_RESTART_UPDATE_UNREADABLE");
  await build({
    stdin: { contents: await coreSource.text(), loader: "ts" },
    outfile: restartUpdate,
    format: "esm",
    platform: "node",
  });
  const config = officialGeaBranding({ files: [], extraResources: [] }, { companySeed: "fixture" });
  const companyFiles = config.files.find((file) => typeof file === "object" && file.to === ".");
  for (const name of companyFiles.filter) {
    await cp(resolve("desktop", name), join(runtime, name));
  }
  const fixedLegacyCore = input.coreHead === "17746ac35c8fa08e2da98f2127b05f421132cb16";
  if (fixedLegacyCore) {
    const bootstrap = join(runtime, "company-bootstrap.mjs");
    const source = await readFile(bootstrap, "utf8");
    const bundles = 'require("@deepseek-ai/dsh-official-bundles").PROFILE_TEMPLATES.web.bundles';
    if (source.split(bundles).length !== 2) throw Error("WINDOWS_FIXTURE_BUNDLES_MISMATCH");
    await writeFile(bootstrap, source.replace(bundles, "boot.PROFILE_TEMPLATES.web.bundles"));
  }
  const seedPath = join(app, "resources/company-seed/manifest.json");
  const seed = JSON.parse(await readFile(seedPath, "utf8"));
  const main = join(runtime, "lib/main.js");
  const original = await readFile(main);
  const artifacts = seed.core.artifacts.filter((row) => row.path === "lib/main.js");
  if (
    seed.core.head !== input.coreHead ||
    artifacts.length !== 1 ||
    artifacts[0].sha256 !== createHash("sha256").update(original).digest("hex")
  )
    throw Error("WINDOWS_FIXED_MAIN_MISMATCH");
  const integrate = fixedLegacyCore ? legacyStartup : companyStartupIntegration;
  const candidate = integrate(original.toString("utf8"));
  const mainBinding = {
    original: artifacts[0].sha256,
    candidate: createHash("sha256").update(candidate).digest("hex"),
  };
  await writeFile(main, candidate);
  artifacts[0].sha256 = mainBinding.candidate;
  await writeFile(seedPath, JSON.stringify(seed, null, 2) + "\n");
  const entry = join(runtime, "official-main.cjs");
  const isolatePaths = `{
    const { app } = require("electron");
    const { isAbsolute } = require("node:path");
    const { GEA_WINDOWS_FIXTURE_APP_DATA, GEA_WINDOWS_FIXTURE_OS_HOME } = process.env;
    if (![GEA_WINDOWS_FIXTURE_APP_DATA, GEA_WINDOWS_FIXTURE_OS_HOME].every((path) => path && isAbsolute(path)))
      throw Error("WINDOWS_COMPANY_FIXTURE_PATH_REQUIRED");
    app.setPath("appData", GEA_WINDOWS_FIXTURE_APP_DATA);
    app.setPath("home", GEA_WINDOWS_FIXTURE_OS_HOME);
  }\n`;
  await writeFile(entry, isolatePaths + (await readFile(entry, "utf8")));
  await rename(join(app, "resources/app.asar"), join(app, "resources/app.original.asar"));
  await createPackageWithOptions(runtime, join(app, "resources/app.asar"), {
    unpack: "**/*.{node,exe,dll}",
  });
  const binding = Object.fromEntries(
    await Promise.all(
      companyFiles.filter.map(async (name) => [
        name,
        createHash("sha256")
          .update(await readFile(join(runtime, name)))
          .digest("hex"),
      ]),
    ),
  );
  await writeFile(
    join(root, "candidate-company-entry.json"),
    JSON.stringify({ sourceHead, input, binding, mainBinding }, null, 2),
  );
}
if (process.argv.includes("--update-policy")) {
  const { runWindowsUpdatePolicy } = await import("./check-windows-update-policy.mjs");
  await runWindowsUpdatePolicy({ app, runtime, root, sourceHead, input, restartUpdate });
  process.exit(0);
}
let exitCode = 0;
try {
  const control = {
    name: "plugin-update-controller",
    executable: companyDesktop ? await legacyExecutable(executable) : executable,
    args: [
      "--expose-internals",
      "--test",
      "--test-concurrency=1",
      windowsNativeEntrypoints.fixture,
    ],
    timeout: 180000,
    env: {
      ...process.env,
      ELECTRON_RUN_AS_NODE: "1",
      GEA_WINDOWS_RUNTIME: runtime,
      GEA_WINDOWS_CONTROLLER: controller,
      GEA_PLUGIN_UPDATE_PNPM: join(app, "resources/runtime/pnpm/bin/pnpm.mjs"),
      ...(companyDesktop ? { GEA_WINDOWS_RESTART_UPDATE: restartUpdate } : {}),
    },
  };
  if (!companyDesktop) {
    execFileSync(control.executable, control.args, {
      stdio: "inherit",
      timeout: control.timeout,
      env: control.env,
    });
  } else {
    const publishedTar = process.env.GEA_WINDOWS_PUBLISHED_TAR_DIR;
    const companyEnvironment = {
      ...process.env,
      ...(publishedTar
        ? {
            PATH: publishedTar + delimiter + process.env.PATH,
            TAR_OPTIONS: "--force-local --quoting-style=literal",
          }
        : {}),
    };
    await runWindowsChecks(
      [
        {
          name: "company-desktop",
          executable: process.execPath,
          args: ["--test", "--test-concurrency=1", "tests/company-update-windows.native.mjs"],
          timeout: 360000,
          env: {
            ...companyEnvironment,
            GEA_WINDOWS_APP: app,
            GEA_WINDOWS_RUNTIME: runtime,
            GEA_WINDOWS_EVIDENCE: root,
            GEA_WINDOWS_SOURCE_HEAD: sourceHead,
          },
        },
        {
          name: "legacy-bootstrap",
          executable: control.executable,
          args: [
            "--expose-internals",
            "scripts/windows-complete-local/legacy-bootstrap.mjs",
            join(app, "resources/app.asar"),
            join(app, "resources/runtime"),
            join(app, "resources/company-seed"),
            join(root, "legacy-bootstrap"),
          ],
          timeout: 180000,
          env: { ...companyEnvironment, ELECTRON_RUN_AS_NODE: "1" },
        },
      ],
      control,
      join(root, "initialization-ready"),
    );
    const receipt = JSON.parse(await readFile(join(root, "company-desktop-result.json"), "utf8"));
    if (
      receipt.sourceHead !== sourceHead ||
      receipt.input?.installerSha256 !== expected ||
      receipt.input?.coreHead !== input.coreHead ||
      receipt.interruptedInitializationRecovered !== true ||
      receipt.historyReadWithBundledCore !== true ||
      receipt.userDataPreserved !== true ||
      receipt.productionDataTouched !== false ||
      receipt.results?.map((row) => row.stage).join(",") !==
        "baseline,killed-preparation,killed-trial,user-rollback"
    )
      throw Error("WINDOWS_COMPANY_RECEIPT_REJECTED");
  }
} catch (error) {
  if (error instanceof AggregateError) console.error(error);
  exitCode = error.status ?? 1;
}
await writeFile(
  join(root, "result.json"),
  JSON.stringify(
    {
      platform: process.platform,
      sourceHead,
      coreHead: manifest.dshBuildCommit,
      runtimeInstallerSha256: expected,
      acceptance: input.acceptance,
      exitCode,
      nativeUIAcceptance: false,
      ...(companyDesktop ? { companyDesktopEntryAcceptance: exitCode === 0 } : {}),
    },
    null,
    2,
  ) + "\n",
);
process.exitCode = exitCode;
