import { app, BrowserWindow, ipcMain } from "electron";
import { readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { createHost } from "../plugin-updates/installed-runtime.mjs";
import { CompanyInstallation } from "../../../desktop/company-installation.mjs";
import { companyPackageNames } from "../../../src/shared/plugin-release.mjs";

const input = JSON.parse(await readFile(process.env.GEA_POLICY_NATIVE_INPUT, "utf8"));
app.setPath("userData", join(input.root, "electron-user-data"));
await app.whenReady();
process.env.ELECTRON_RUN_AS_NODE = "1";
process.env.GEA_DESKTOP_VERSION = app.getVersion();
const objects = new Map(input.objects.map(([url, bytes]) => [url, Buffer.from(bytes, "base64")]));
globalThis.fetch = async (url) => {
  if (String(url).startsWith("https://synear-gea.oss-cn-hangzhou.aliyuncs.com/update-policy/"))
    return new Response(await readFile(input.policyFile));
  if (!objects.has(String(url))) throw Error("UNEXPECTED_NATIVE_NETWORK: " + url);
  return new Response(objects.get(String(url)));
};
const installation = new CompanyInstallation(input.profile.dir, input.proof.head);
await installation.beginBoot();
const host = await createHost(input);
const { mountUpdatePolicy } = await import(pathToFileURL(input.subject));
const policy = mountUpdatePolicy(host.ctx, input.deployment.runtimeDir, "test");
const { DesktopRestartUpdate } = await import(pathToFileURL(input.restartModule));
let window;
let locked = false;
const actions = [];
const targetVersion = "1.0.1";
const state = () => ({ phase: "available", version: targetVersion });
const stop = async () => {
  policy.dispose();
  await host.ctx.fiber.dispose();
};
const finish = async (kind) => {
  await writeFile(
    input.restartFile,
    JSON.stringify({ kind, version: app.getVersion(), pid: process.pid, actions }),
  );
  setTimeout(() => app.exit(0), 250);
};
const nativeHost = {
  updateTasks: async (action) => {
    locked = action === "lock";
    actions.push(action);
    return false;
  },
  updateOperation: async (value) => {
    const response = await host.handlers.get("/api/desktop/update")(
      new Request("http://localhost/api/desktop/update", {
        method: "POST",
        body: JSON.stringify(value),
      }),
    );
    return response.json();
  },
};
const restart = new DesktopRestartUpdate({
  host: () => nativeHost,
  recoverLockedHost: async () => nativeHost,
  state,
  block: (value) => actions.push({ blocked: value }),
  progress: (value) => actions.push({ phase: value }),
  download: async () => ({ phase: "ready", version: targetVersion }),
  install: async () => {
    await finish("desktop");
    return { phase: "installing", version: targetVersion };
  },
  stop,
  relaunch: () => finish("plugins"),
  wait: async () => {
    await new Promise((resolve) => setTimeout(resolve, 100));
  },
});
const server = createServer(async (request, response) => {
  try {
    const origin = `http://127.0.0.1:${server.address().port}`;
    const url = new URL(request.url, origin);
    if (url.pathname === "/boot")
      return response.end(JSON.stringify(host.ctx.clientModules.graph()));
    if (url.pathname === "/module") {
      const name = url.searchParams.get("name");
      if (name !== "core" && !companyPackageNames.includes(name))
        throw Error("UNKNOWN_NATIVE_MODULE");
      const path =
        name === "core"
          ? join(input.proof.root, "dsh/node_modules/@deepseek-ai/dsh-client-modules/lib/client.js")
          : join(input.profile.dir, "node_modules", name, "lib/client.js");
      response.setHeader("Content-Type", "text/javascript");
      return response.end(await readFile(path));
    }
    if (url.pathname === "/app.js") {
      response.setHeader("Content-Type", "text/javascript");
      return response.end(await readFile(input.clientFile));
    }
    if (url.pathname === "/business-execute") {
      try {
        if (locked) throw Error("UPDATE_RUNNING");
        await policy.check();
        response.end(JSON.stringify({ allowed: true }));
      } catch (error) {
        response.statusCode = 409;
        response.end(JSON.stringify({ allowed: false, error: error.message }));
      }
      return;
    }
    const handler = host.handlers.get(url.pathname);
    if (handler) {
      const bytes = [];
      for await (const chunk of request) bytes.push(chunk);
      const result = await handler(
        new Request(url, {
          method: request.method,
          ...(bytes.length ? { body: Buffer.concat(bytes) } : {}),
        }),
      );
      response.statusCode = result.status;
      result.headers.forEach((value, name) => response.setHeader(name, value));
      response.end(Buffer.from(await result.arrayBuffer()));
      return;
    }
    response.setHeader("Content-Type", "text/html; charset=utf-8");
    const css = await readFile(input.cssFile, "utf8");
    response.end(
      `<html><head><meta charset="utf-8"><style>body{font:16px system-ui;padding:24px}${css}</style></head><body><div id="app"></div><script type="module" src="/app.js"></script></body></html>`,
    );
  } catch (error) {
    response.statusCode = 500;
    response.end(String(error.stack));
  }
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
ipcMain.on("policy-boot", (event) => {
  event.returnValue = {
    anchor: input.profile.installAnchor,
    names: companyPackageNames,
    version: app.getVersion(),
  };
});
ipcMain.handle("policy-version", () => app.getVersion());
ipcMain.handle("policy-status", state);
ipcMain.handle("policy-update", (_event, request) => restart.start(request));
window = new BrowserWindow({
  width: 1080,
  height: 780,
  webPreferences: { nodeIntegration: true, contextIsolation: false, sandbox: false },
});
await window.loadURL(`http://127.0.0.1:${server.address().port}`);
await writeFile(
  input.readyFile,
  JSON.stringify({ pid: process.pid, version: app.getVersion(), port: server.address().port }),
);
app.on("window-all-closed", () => {});
