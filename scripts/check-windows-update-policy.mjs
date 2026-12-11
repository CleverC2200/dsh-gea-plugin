import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import { createWriteStream } from "node:fs";
import { mkdir, readFile, writeFile, symlink, rm } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { build } from "esbuild";
import { createPackageWithOptions } from "@electron/asar";
import { chromium } from "@playwright/test";
import { installedScenario } from "../tests/fixtures/plugin-updates/installed-runtime.mjs";
import { coreArtifactPaths } from "./windows-complete-local/input.mjs";

export async function runWindowsUpdatePolicy({
  app,
  runtime,
  root,
  sourceHead,
  input: baseline,
  restartUpdate,
}) {
  const evidence = join(root, "policy");
  await mkdir(evidence, { recursive: true });
  const sdk = join(root, "sdk-facade");
  for (const [alias, name] of [
    ["vendor/cordis", "cordis"],
    ["packages/session/session-persistence-jsonl", "dsh-session-persistence-jsonl"],
    ["packages/core/session", "dsh-session"],
  ]) {
    const destination = join(sdk, alias);
    await mkdir(dirname(destination), { recursive: true });
    await symlink(join(runtime, "dsh/node_modules/@deepseek-ai", name), destination, "junction");
  }
  const worker = join(evidence, "main.mjs");
  const hostFile = join(evidence, "host.mjs");
  const client = join(evidence, "client.js");
  await build({
    entryPoints: ["tests/fixtures/update-policy/native-main.mjs"],
    outfile: worker,
    bundle: true,
    packages: "external",
    platform: "node",
    format: "esm",
  });
  await build({
    entryPoints: ["tests/fixtures/update-policy/native-client.tsx"],
    outfile: client,
    bundle: true,
    platform: "browser",
    format: "esm",
    target: "es2022",
  });
  await build({
    entryPoints: ["tests/fixtures/update-policy/native-host.mjs"],
    outfile: hostFile,
    bundle: true,
    packages: "external",
    platform: "node",
    format: "esm",
  });
  const manifestFile = join(runtime, "package.json");
  const manifest = JSON.parse(await readFile(manifestFile, "utf8"));
  const packageApp = async (version) => {
    await writeFile(
      manifestFile,
      JSON.stringify({ ...manifest, main: "native-policy-entry.cjs", version }),
    );
    await writeFile(
      join(runtime, "native-policy-entry.cjs"),
      `import(${JSON.stringify(pathToFileURL(worker).href)}).catch(e=>{console.error(e);require('node:fs').writeFileSync(process.env.GEA_POLICY_NATIVE_FAILURE,String(e.stack));require('electron').app.exit(1)});`,
    );
    await rm(join(app, "resources/app.asar"), { force: true });
    await createPackageWithOptions(runtime, join(app, "resources/app.asar"), {
      unpack: "**/*.{node,exe,dll}",
    });
  };
  await packageApp("1.0.0");
  const proof = {
    kind: "desktop",
    root: runtime,
    head: baseline.coreHead,
    version: "0.2.0-rc.2",
    artifacts: await Promise.all(
      coreArtifactPaths.map(async (path) => ({
        path,
        sha256: createHash("sha256")
          .update(await readFile(join(runtime, path)))
          .digest("hex"),
      })),
    ),
  };
  process.env.GEA_PLUGIN_UPDATE_PNPM = join(app, "resources/runtime/pnpm/bin/pnpm.mjs");
  if (process.env.GEA_WINDOWS_PUBLISHED_TAR_DIR) {
    process.env.PATH = process.env.GEA_WINDOWS_PUBLISHED_TAR_DIR + ";" + process.env.PATH;
    process.env.TAR_OPTIONS = "--force-local --quoting-style=literal";
  }
  const fixture = await installedScenario({ after() {} }, proof, sdk, { prepareOnly: true });
  const input = {
    ...fixture.input,
    root: fixture.root,
    policyFile: join(evidence, "policy.json"),
    readyFile: join(evidence, "ready.json"),
    restartFile: join(evidence, "restart.json"),
    restartModule: restartUpdate,
    hostFile,
    hostReadyFile: join(evidence, "host-ready.json"),
    clientFile: client,
    cssFile: resolve("src/plugin-detail-updates.css"),
    fixtureCssFile: resolve("tests/fixtures/update-policy/native.css"),
  };
  input.deployment.runtimeDir = join(input.profile.dir, "gea");
  const inputFile = join(evidence, "input.json");
  const failureFile = join(evidence, "failure.log");
  const pluginRule = {
    id: "gea-native",
    enabled: true,
    packageName: "@cleverc2200/gea-dsh-prototype",
    restrictedVersions: ["3.0.0"],
    minimumVersion: "3.1.0",
    reason: "此版本插件需要更新",
  };
  const desktopRule = {
    id: "desktop-native",
    enabled: true,
    platform: "win32",
    restrictedVersions: ["1.0.0"],
    minimumVersion: "1.0.1",
    reason: "此版本客户端需要更新",
  };
  let revision = 0;
  const policy = async (plugins, desktop = []) =>
    writeFile(
      input.policyFile,
      JSON.stringify({ schema: 1, channel: "test", revision: ++revision, plugins, desktop }),
    );
  await policy([pluginRule]);
  await writeFile(inputFile, JSON.stringify(input));
  let child, browser, page;
  const stages = [];
  const waitFor = async (action, label, timeout = 120000) => {
    const end = Date.now() + timeout;
    while (Date.now() < end) {
      try {
        const value = await action();
        if (value) return value;
      } catch {}
      if (child?.exitCode !== null && child?.exitCode !== undefined)
        throw Error(`${label}: native process exited ${child.exitCode}`);
      await new Promise((r) => setTimeout(r, 250));
    }
    throw Error(`${label}: timed out`);
  };
  const start = async () => {
    await rm(input.readyFile, { force: true });
    await rm(input.restartFile, { force: true });
    const log = createWriteStream(join(evidence, `native-${stages.length}.log`));
    const env = {
      ...process.env,
      GEA_POLICY_NATIVE_INPUT: inputFile,
      GEA_POLICY_NATIVE_FAILURE: failureFile,
    };
    delete env.ELECTRON_RUN_AS_NODE;
    child = spawn(join(app, "GEA Desktop.exe"), ["--remote-debugging-port=9222"], {
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    child.stdout.pipe(log);
    child.stderr.pipe(log);
    const ready = await waitFor(
      async () => JSON.parse(await readFile(input.readyFile, "utf8")),
      "native startup",
    );
    browser = await waitFor(() => chromium.connectOverCDP("http://127.0.0.1:9222"), "native CDP");
    page = browser.contexts()[0].pages()[0];
    page.on("pageerror", (error) => console.error("NATIVE_RENDERER", error));
    await page.getByRole("button", { name: "执行受限业务", exact: true }).waitFor();
    assert.equal(ready.pid, child.pid);
    return ready;
  };
  const screenshot = (name) => page.screenshot({ path: join(evidence, name + ".png") });
  const blocked = async (name) => {
    if (await page.getByRole("dialog").isVisible())
      await page.getByRole("dialog").getByRole("button", { name: "返回", exact: true }).click();
    await page.getByRole("button", { name: "执行受限业务", exact: true }).click();
    await page.getByRole("dialog").waitFor();
    await page.waitForFunction(
      () => document.querySelector("[data-business-result]")?.textContent === "业务操作已拦截",
    );
    assert.equal(await page.locator("[data-business-result]").innerText(), "业务操作已拦截");
    await screenshot(name);
  };
  const allowed = async (name) => {
    await page.getByRole("dialog").waitFor({ state: "hidden", timeout: 20000 });
    await page.getByRole("button", { name: "执行受限业务", exact: true }).click();
    await page.waitForFunction(
      () => document.querySelector("[data-business-result]")?.textContent === "业务操作已执行",
    );
    assert.equal(await page.locator("[data-business-result]").innerText(), "业务操作已执行");
    await screenshot(name);
  };
  const restart = async () => {
    const previous = child;
    await page.getByRole("dialog").getByRole("button", { name: "立即更新", exact: true }).click();
    const receipt = await waitFor(
      async () => JSON.parse(await readFile(input.restartFile, "utf8")),
      "coordinated restart",
    );
    await new Promise((resolve) =>
      previous.exitCode !== null ? resolve() : previous.once("exit", resolve),
    );
    await browser.close().catch(() => {});
    return receipt;
  };
  const observeVersion = async (version) =>
    waitFor(async () => {
      const status = await page.evaluate(() =>
        fetch("/api/gea/plugin-updates/status", {
          method: "POST",
          body: JSON.stringify({ pageIdentity: "native-acceptance-receipt" }),
        }).then((response) => response.json()),
      );
      const row = status.value?.items.find(
        (item) => item.packageName === "@cleverc2200/gea-dsh-prototype",
      );
      return row?.runningHostVersion === version && row.runningClientVersion === version
        ? row
        : null;
    }, "actual Host and client versions");
  const report = {
    sourceHead,
    baseline,
    verification: "Windows native candidate with controlled update artifacts",
    signedInstallerUpgrade: false,
    stages,
  };
  try {
    const first = await start();
    await blocked("01-plugin-blocked");
    stages.push({ stage: "plugin-restricted", ...first, runtime: await observeVersion("3.0.0") });
    await policy([{ ...pluginRule, enabled: false }]);
    await page.getByRole("button", { name: "重新检查", exact: true }).click();
    await allowed("02-disabled-allowed");
    stages.push({ stage: "plugin-disabled-allowed" });
    await policy([pluginRule]);
    await page.evaluate(() => {
      const url = performance
        .getEntriesByType("resource")
        .map((entry) => entry.name)
        .filter((url) => url.includes("/api/gea/update-policy?"))
        .at(-1);
      return fetch(url + "&refresh=1");
    });
    await blocked("03-plugin-reenabled");
    const pluginRestart = await restart();
    assert.equal(pluginRestart.kind, "plugins");
    const second = await start();
    assert.notEqual(first.pid, second.pid);
    await allowed("04-plugin-new-process");
    const pluginManifest = JSON.parse(
      await readFile(
        join(input.profile.dir, "node_modules/@cleverc2200/gea-dsh-prototype/package.json"),
        "utf8",
      ),
    );
    assert.equal(pluginManifest.version, "3.1.0");
    stages.push({
      stage: "plugin-updated-after-restart",
      ...second,
      actualPluginVersion: pluginManifest.version,
      runtime: await observeVersion("3.1.0"),
      restart: pluginRestart,
    });
    await policy([pluginRule], [desktopRule]);
    await page.evaluate(() => {
      const url = performance
        .getEntriesByType("resource")
        .map((entry) => entry.name)
        .filter((url) => url.includes("/api/gea/update-policy?"))
        .at(-1);
      return fetch(url + "&refresh=1");
    });
    await blocked("05-desktop-blocked");
    await policy([pluginRule], [{ ...desktopRule, enabled: false }]);
    await page.getByRole("button", { name: "重新检查", exact: true }).click();
    await allowed("06-desktop-disabled");
    await policy([pluginRule], [desktopRule]);
    await page.evaluate(() => {
      const url = performance
        .getEntriesByType("resource")
        .map((entry) => entry.name)
        .filter((url) => url.includes("/api/gea/update-policy?"))
        .at(-1);
      return fetch(url + "&refresh=1");
    });
    await blocked("07-desktop-reenabled");
    const desktopRestart = await restart();
    assert.equal(desktopRestart.kind, "desktop");
    const unchanged = await start();
    await blocked("08-desktop-old-version-still-blocked");
    stages.push({ stage: "desktop-restart-with-old-version-denied", ...unchanged });
    await browser.close().catch(() => {});
    child.kill();
    await new Promise((resolve) =>
      child.exitCode !== null ? resolve() : child.once("exit", resolve),
    );
    await packageApp("1.0.1");
    for (const artifact of proof.artifacts)
      artifact.sha256 = createHash("sha256")
        .update(await readFile(join(runtime, artifact.path)))
        .digest("hex");
    await writeFile(inputFile, JSON.stringify(input));
    const third = await start();
    assert.equal(third.version, "1.0.1");
    assert.notEqual(third.pid, second.pid);
    await allowed("09-desktop-new-process");
    await fixture.verifySession();
    stages.push({ stage: "desktop-updated-after-restart", ...third, restart: desktopRestart });
    report.historyPreserved = true;
    report.productionDataTouched = false;
    report.success = true;
  } catch (error) {
    report.error = String(error.stack);
    await page?.screenshot({ path: join(evidence, "failure.png") }).catch(() => {});
    throw error;
  } finally {
    await writeFile(join(root, "update-policy-result.json"), JSON.stringify(report, null, 2));
    await browser?.close().catch(() => {});
    if (child && child.exitCode === null) child.kill();
  }
  console.log(JSON.stringify(report));
}
