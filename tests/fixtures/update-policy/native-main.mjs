import { app, BrowserWindow, ipcMain } from "electron";
import { readFile, writeFile, rm } from "node:fs/promises";
import { spawn } from "node:child_process";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { companyPackageNames } from "../../../src/shared/plugin-release.mjs";
const input = JSON.parse(await readFile(process.env.GEA_POLICY_NATIVE_INPUT, "utf8"));
app.setPath("userData", join(input.root, "electron-user-data"));
await app.whenReady();
await rm(input.hostReadyFile, { force: true });
const child = spawn(process.execPath, ["--expose-internals", input.hostFile], {
  env: { ...process.env, ELECTRON_RUN_AS_NODE: "1", GEA_DESKTOP_VERSION: app.getVersion() },
  stdio: ["ignore", "inherit", "inherit"],
});
app.on("will-quit", () => {
  if (child.exitCode === null) child.kill();
});
let host;
const deadline = Date.now() + 60000;
while (!host) {
  try {
    host = JSON.parse(await readFile(input.hostReadyFile, "utf8"));
  } catch {}
  if (child.exitCode !== null) throw Error("NATIVE_HOST_EXITED: " + child.exitCode);
  if (Date.now() > deadline) throw Error("NATIVE_HOST_STARTUP_TIMEOUT");
  if (!host) await new Promise((resolve) => setTimeout(resolve, 100));
}
const origin = `http://127.0.0.1:${host.port}`;
const request = async (path, body) => {
  const response = await fetch(origin + path, { method: "POST", body });
  if (!response.ok) throw Error("NATIVE_HOST_REQUEST_FAILED: " + path);
  return response.json();
};
const { DesktopRestartUpdate } = await import(pathToFileURL(input.restartModule));
const actions = [];
const targetVersion = "1.0.1";
const state = () => ({ phase: "available", version: targetVersion });
const finish = async (kind) => {
  await writeFile(
    input.restartFile,
    JSON.stringify({
      kind,
      version: app.getVersion(),
      pid: process.pid,
      hostPid: host.pid,
      actions,
    }),
  );
  setTimeout(() => app.exit(0), 250);
};
const nativeHost = {
  updateTasks: async (action) => {
    actions.push(action);
    return request("/native-lock", action);
  },
  updateOperation: (value) => request("/api/desktop/update", JSON.stringify(value)),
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
  stop: () => request("/native-stop", ""),
  relaunch: () => finish("plugins"),
  wait: async () => {
    await new Promise((resolve) => setTimeout(resolve, 100));
  },
});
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
const window = new BrowserWindow({
  width: 1080,
  height: 780,
  webPreferences: { nodeIntegration: true, contextIsolation: false, sandbox: false },
});
await window.loadURL(origin);
await writeFile(
  input.readyFile,
  JSON.stringify({
    pid: process.pid,
    hostPid: host.pid,
    version: app.getVersion(),
    port: host.port,
  }),
);
app.on("window-all-closed", () => {});
