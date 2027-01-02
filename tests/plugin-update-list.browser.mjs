import test from "node:test";
import { sourceTools } from "./fixtures/plugin-updates/source-tools.mjs";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { createServer } from "node:http";
import { build } from "esbuild";
import { clientBuildOptions } from "../scripts/client-build.mjs";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { chromium } from "@playwright/test";
const require = createRequire(import.meta.url);
const sdk = process.env.GEA_PLUGIN_UPDATE_SDK;
if (!sdk) throw Error("GEA_PLUGIN_UPDATE_SDK required");
const names = [
  "@cleverc2200/dsh-agent-workbench",
  "dsh-agent-manage",
  "@cleverc2200/gea-dsh-prototype",
  "@cleverc2200/dsh-personal-memory",
];

test("official installed list keeps status while the sidebar owns suite actions and restart", async (t) => {
  await mkdir(".runtime", { recursive: true });
  const root = await mkdtemp(join(process.cwd(), ".runtime/list-browser-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const clientOptions = clientBuildOptions(join(root, "gea-client.js"));
  await build({
    ...clientOptions,
    plugins: [...sourceTools(sdk), ...clientOptions.plugins],
  });
  const sources = {
    "@fixture/remote": "packages/test-support/client-runtime/src/remote.ts",
    "@deepseek-ai/dsh-client-ui-primitives/client":
      "packages/client/ui-primitives/src/client/index.ts",
    "@deepseek-ai/dsh-client-ui-primitives": "packages/client/ui-primitives/src/client/index.ts",
    "@deepseek-ai/dsh-client-ui-renderer/client": "packages/client/ui-renderer/src/client/index.ts",
    "@deepseek-ai/dsh-client-locale/client": "packages/client/locale/src/client/index.ts",
    "@deepseek-ai/dsh-client-ui-settings/client": "packages/client/ui-settings/src/client/index.ts",
    "@deepseek-ai/dsh-client-ui-plugin-manager/client":
      "packages/client/ui-plugin-manager/src/client/index.ts",
  };
  await build({
    entryPoints: ["tests/fixtures/plugin-updates/list-browser.tsx"],
    bundle: true,
    platform: "browser",
    format: "esm",
    outfile: join(root, "app.js"),
    jsx: "automatic",
    loader: { ".woff": "dataurl", ".woff2": "dataurl", ".ttf": "dataurl" },
    define: { "process.env.NODE_ENV": '"test"' },
    plugins: [
      ...sourceTools(sdk),
      {
        name: "official-source",
        setup(b) {
          b.onResolve({ filter: /^(react|react-dom)(\/.*)?$/ }, ({ path }) => ({
            path: require.resolve(path),
          }));
          b.onResolve({ filter: /^(@deepseek-ai\/|@fixture\/)/ }, ({ path }) =>
            sources[path] ? { path: join(sdk, sources[path]) } : undefined,
          );
        },
      },
    ],
  });
  let phase = "idle",
    managedOnly = false,
    checks = 0,
    batches = 0,
    singles = 0,
    singleTarget,
    revision = 0;
  const status = () => ({
    revision: ++revision,
    ...(managedOnly
      ? { managedOffer: "@future/new-plugin@1.0.0", testPluginRestart: phase === "pending-restart" }
      : {}),
    restartReady: phase === "pending-restart",
    operationId: phase === "pending-restart" ? "22222222-2222-4222-8222-222222222222" : null,
    ...(phase === "idle" ? { managedPause: { key: "a".repeat(64), reason: "dependency" } } : {}),
    hostProcessIdentity: "list-host",
    challenge: "list-nonce",
    checkTimeoutMs: 30000,
    pollIntervalMs: 1000,
    items: names.map((packageName) => ({
      packageName,
      state: managedOnly
        ? "current"
        : singleTarget && packageName !== singleTarget
          ? "current"
          : phase,
      installedVersion: phase === "pending-restart" ? "1.2.4" : "1.2.3",
      runningHostVersion: "1.2.3",
      runningClientVersion: "1.2.3",
      candidateVersion: phase === "idle" ? null : "1.2.4",
      planId: phase === "available" ? "plan-" + packageName : null,
      diagnostic: null,
    })),
  });
  const server = createServer(async (req, res) => {
    if (req.url.startsWith("/api/gea/plugin-updates/")) {
      let body = "";
      for await (const chunk of req) body += chunk;
      const payload = JSON.parse(body);
      if (req.url.endsWith("/check")) {
        assert.deepEqual(payload, {});
        checks++;
        await new Promise((resolve) => setTimeout(resolve, 120));
        if (phase !== "pending-restart") phase = "available";
      }
      if (req.url.endsWith("/update")) {
        singles++;
        assert.deepEqual(payload, {
          packageName: names[1],
          planId: "plan-" + names[1],
        });
        singleTarget = names[1];
        phase = "installing";
      }
      if (req.url.endsWith("/update-all")) {
        if (managedOnly) phase = "pending-restart";
        if (phase === "pending-restart") {
          assert.deepEqual(payload, { latest: true });
          res.end(JSON.stringify({ ok: true, value: { ready: true, id: status().operationId } }));
          return;
        }
        batches++;
        assert.deepEqual(
          payload.plans,
          names.map((packageName) => ({
            packageName,
            planId: "plan-" + packageName,
          })),
        );
        phase = "installing";
      }
      res.setHeader("content-type", "application/json");
      res.end(
        JSON.stringify({
          ok: true,
          value: req.url.endsWith("/status") ? status() : null,
        }),
      );
      return;
    }
    if (req.url === "/gea-client.js") {
      res.setHeader("content-type", "text/javascript");
      res.end(await readFile(join(root, "gea-client.js")));
      return;
    }
    if (req.url === "/app.js" || req.url === "/app.css") {
      res.setHeader("content-type", req.url.endsWith("css") ? "text/css" : "text/javascript");
      res.end(await readFile(join(root, req.url.slice(1))));
      return;
    }
    res.setHeader("content-type", "text/html");
    res.end(
      '<style>body{margin:0;font-family:var(--dsw-font-family);background:var(--dsw-alias-bg-layer-1)}</style><div id="root"><div id="app"></div></div><link rel="stylesheet" href="/app.css"><script>window.nativeRequests=[];window.dshDesktop={protocolVersion:1,appVersion:async()=>"1.0.0",updates:{status:async()=>({phase:"idle"}),subscribe:()=>()=>{},restartUpdate:async request=>{window.nativeRequests.push(request)}}};window.__ModuleLoader__={load(entry){window.geaFactory=entry.factory}}</script><script src="/gea-client.js"></script><script type="module" src="/app.js"></script>',
    );
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(
    () =>
      new Promise((resolve) => {
        server.closeAllConnections();
        server.close(resolve);
      }),
  );
  const browser = await chromium.launch({
    headless: true,
    executablePath: process.env.GEA_TEST_CHROMIUM,
  });
  t.after(() => browser.close());
  const page = await browser.newPage({
    locale: "zh-CN",
    viewport: { width: 835, height: 800 },
  });
  const errors = [];
  page.on("pageerror", (e) => errors.push(String(e)));
  page.setDefaultTimeout(8000);
  const url = `http://127.0.0.1:${server.address().port}`;
  await page.goto(url);
  await page
    .locator("[data-plugin-package]")
    .first()
    .waitFor()
    .catch(async (error) => {
      console.error({ errors, html: await page.locator("body").innerHTML() });
      throw error;
    });
  const cards = page.locator("[data-plugin-package]");
  assert.equal(await cards.count(), names.length);
  for (const name of ["dsh-agent-workbench", "dsh-agent-manage", "gea-dsh-prototype"])
    assert.equal(await page.getByRole("button", { name: `查看 ${name}`, exact: true }).count(), 1);
  assert.equal(await page.getByRole("button", { name: /@cleverc2200/ }).count(), 0);
  assert.equal(await page.getByRole("button", { name: "查看更新状态", exact: true }).count(), 0);
  const footer = page.locator("footer");
  await footer.getByText(/可选插件连续 3 次安装失败.*依赖下载/).waitFor();
  assert.equal(checks, 0);
  await footer.getByRole("button", { name: "账户菜单", exact: true }).click();
  await footer.getByRole("menuitem", { name: "检查更新", exact: true }).click();
  assert.equal(checks, 0);
  await footer.getByRole("button", { name: "是", exact: true }).click();
  await footer.getByRole("button", { name: "更新全部", exact: true }).click();
  assert.equal(checks, 1);
  assert.equal(await footer.getByText(/可选插件连续 3 次安装失败/).count(), 0);
  await page.evaluate(() => window.fixture.closeSettings());
  assert.equal(batches, 1);
  assert.equal(singles, 0);
  assert.deepEqual(await page.evaluate(() => window.nativeRequests), []);
  phase = "pending-restart";
  await page.goto(url + "?sidebar");
  await footer.getByRole("button", { name: "更新全部", exact: true }).waitFor();
  assert.equal(await footer.locator(".gea-update-dot").count(), 0);
  const previous = batches;
  await mkdir(".runtime/takeover-visual", { recursive: true });
  await page.screenshot({ path: ".runtime/takeover-visual/entry.png" });
  await footer.getByRole("button", { name: "更新全部", exact: true }).click();
  await page.waitForFunction(() => window.nativeRequests.length === 1);
  assert.deepEqual(await page.evaluate(() => window.nativeRequests), [{ kind: "plugins-restart" }]);
  assert.equal(batches, previous);
  phase = "current";
  managedOnly = true;
  await page.goto(url + "?sidebar");
  await footer.getByRole("button", { name: "更新全部", exact: true }).click();
  await page.waitForFunction(() => window.nativeRequests.length === 1);
  assert.deepEqual(await page.evaluate(() => window.nativeRequests), [{ kind: "plugins-restart" }]);
  managedOnly = false;
  phase = "confirming";
  await page.goto(url + "?sidebar");
  await footer.getByText("正在确认插件更新", { exact: true }).waitFor();
  assert.equal(await page.getByText("需要重启", { exact: true }).count(), 0);
  assert.equal(await footer.getByRole("button", { name: "更新全部", exact: true }).count(), 0);
  phase = "completed";
  await footer.getByRole("article", { name: "版本更新", exact: true }).waitFor({ state: "hidden" });
  phase = "confirming";
  await page.clock.install();
  await page.goto(url + "?sidebar");
  await footer.getByText("正在确认插件更新", { exact: true }).waitFor();
  await page.clock.fastForward(125_000);
  await footer.getByText("未确认", { exact: true }).waitFor();
  assert.equal(await footer.getByRole("button", { name: "更新全部", exact: true }).count(), 0);
  assert.deepEqual(errors, []);
  await page.evaluate(() => window.fixture.dispose());
});
