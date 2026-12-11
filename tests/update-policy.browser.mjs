import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdir, readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { build } from "esbuild";
import { chromium } from "@playwright/test";

test("required update dialog supports keyboard dismissal, retry and desktop restart without releasing the old version", async (t) => {
  const output = resolve(".runtime/update-policy-browser");
  await mkdir(output, { recursive: true });
  const bundle = await build({
    stdin: {
      contents: `
      import React from 'react';
      import { createRoot } from 'react-dom/client';
      import { UpdatePolicyNotice } from './src/update-policy-client.tsx';
      window.calls = [];
      window.pluginVersion = '1.2.3';
      const context = { get: () => undefined, loader: { entries: () => [] } };
      const desktop = {
        getSnapshot: () => ({ supported: window.nativeSupported !== false }),
        check: async () => { window.calls.push('check'); return { version: '1.2.4', phase: 'available' }; },
        restartUpdate: async (request) => window.calls.push(request),
      };
      const updates = {
        check: async () => { window.calls.push('plugin-check'); return true; },
        getSnapshot: () => ({ items: [{ packageName: '@cleverc2200/gea-dsh-prototype', candidateVersion: window.pluginVersion }], restartReady: false, transportError: null }),
        updateAll: async () => { window.calls.push('plugin-install'); },
      };
      createRoot(document.getElementById('root')).render(<UpdatePolicyNotice context={context} desktop={desktop} updates={updates} />);
    `,
      resolveDir: process.cwd(),
      loader: "tsx",
    },
    bundle: true,
    write: false,
    platform: "browser",
    format: "esm",
  });
  let policyRequests = 0;
  let enabled = true;
  let plugin = false;
  const css = await readFile("src/plugin-detail-updates.css", "utf8");
  const server = createServer((req, res) => {
    if (req.url.startsWith("/api/gea/update-policy")) {
      policyRequests++;
      res.setHeader("Content-Type", "application/json");
      res.end(
        JSON.stringify(
          req.method === "POST"
            ? { ok: true }
            : {
                nonce: "fixture",
                denial: 1,
                packages: [],
                cached: false,
                restrictions: enabled
                  ? [
                      {
                        id: plugin ? "plugin-fix" : "desktop-fix",
                        kind: plugin ? "plugin" : "desktop",
                        ...(plugin ? { packageName: "@cleverc2200/gea-dsh-prototype" } : {}),
                        currentVersion: "1.2.3",
                        minimumVersion: "1.2.4",
                        reason: "此版本的业务数据读取存在问题，请更新后继续。",
                      },
                    ]
                  : [],
              },
        ),
      );
    } else if (req.url === "/app.js") {
      res.setHeader("Content-Type", "text/javascript");
      res.end(bundle.outputFiles[0].text);
    } else
      res.end(
        `<html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><style>body { font-family: system-ui; } ${css}</style></head><body><button>业务操作</button><div id="root"></div><script type="module" src="/app.js"></script></body></html>`,
      );
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const browser = await chromium.launch({ headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1100, height: 760 } });
  await page.goto(`http://127.0.0.1:${server.address().port}`);
  await page.getByRole("dialog", { name: "需要更新才能继续" }).waitFor();
  assert.equal(await page.evaluate(() => document.activeElement.textContent), "立即更新");
  await page.screenshot({ path: resolve(output, "desktop.png") });
  await page.keyboard.press("Escape");
  assert.equal(await page.getByRole("dialog").count(), 0);
  await page.getByRole("button", { name: "立即更新", exact: true }).click();
  const bounds = await page.locator("dialog").boundingBox();
  assert.ok(bounds.x >= 0 && bounds.x + bounds.width <= 1100);
  await page.getByRole("dialog").getByRole("button", { name: "立即更新", exact: true }).click();
  await page.getByText("正在更新，请稍候…").waitFor();
  assert.deepEqual(await page.evaluate(() => window.calls), [
    "check",
    { kind: "desktop", version: "1.2.4" },
  ]);
  assert.equal(await page.locator("dialog:modal").count(), 1);
  enabled = false;
  await page.getByRole("button", { name: "重新检查" }).click();
  await page.waitForFunction(() => !document.querySelector("dialog").open);
  plugin = true;
  enabled = true;
  await page.reload();
  await page.getByRole("dialog").waitFor();
  await page.getByText("GEA 业务服务", { exact: true }).waitFor();
  await page.evaluate(() => {
    document.body.setAttribute("data-ds-dark-theme", "");
    for (const [name, value] of Object.entries({
      "--workbench-surface": "#24262b",
      "--workbench-text": "#edf0f5",
      "--workbench-muted": "#aab3bf",
      "--workbench-muted-surface": "#30343b",
      "--workbench-border": "#414751",
      "--workbench-brand": "#ff8092",
      "--workbench-brand-hover": "#ff9aa8",
      "--workbench-brand-soft": "#442630",
    }))
      document.body.style.setProperty(name, value);
  });
  await page.screenshot({ path: resolve(output, "dark.png") });
  await page.getByRole("dialog").getByRole("button", { name: "立即更新", exact: true }).click();
  await page.getByText("尚无满足要求的插件更新，请在插件设置中检查更新后重试。").waitFor();
  assert.deepEqual(await page.evaluate(() => window.calls), ["plugin-check"]);
  await page.evaluate(() => {
    window.pluginVersion = "1.2.4";
  });
  await page.getByRole("dialog").getByRole("button", { name: "立即更新", exact: true }).click();
  await page.getByText("正在更新，请稍候…").waitFor();
  assert.deepEqual(await page.evaluate(() => window.calls), [
    "plugin-check",
    "plugin-check",
    "plugin-install",
  ]);
  await page.close();
  const unsupported = await browser.newPage();
  await unsupported.addInitScript(() => {
    window.nativeSupported = false;
  });
  const previousRequests = policyRequests;
  await unsupported.goto(`http://127.0.0.1:${server.address().port}`);
  await unsupported.waitForLoadState("networkidle");
  assert.equal(policyRequests, previousRequests);
  assert.equal(await unsupported.locator("dialog").count(), 0);
  await unsupported.close();
});
