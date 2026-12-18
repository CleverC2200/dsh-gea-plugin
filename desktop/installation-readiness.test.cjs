const test = require("node:test");
const assert = require("node:assert/strict");
const net = require("node:net");
const { EventEmitter, once } = require("node:events");
const { mkdtemp, rm } = require("node:fs/promises");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { installationReadiness } = require("./installation-readiness.cjs");
const ipcPath = (folder) =>
  process.platform === "win32"
    ? "\\\\.\\pipe\\GEA-readiness-test-" + require("node:crypto").randomUUID()
    : join(folder, "ready.sock");

test("installation waits for both the real primary page and current Host proof before accepting commit", async (t) => {
  const folder = await mkdtemp(join(tmpdir(), "gea-ready-"));
  const pipe = ipcPath(folder);
  const nonce = "ab".repeat(16);
  process.env.GEA_INSTALL_READINESS = nonce;
  const app = new EventEmitter();
  let quits = 0;
  app.quit = () => {
    quits++;
    app.emit("before-quit");
  };
  let proof = { ready: false, desktopVersion: "candidate" };
  const window = new EventEmitter();
  window.webContents = new EventEmitter();
  window.webContents.getLastWebPreferences = () => ({
    additionalArguments: ["--dsh-company-desktop"],
  });
  window.webContents.executeJavaScript = async () => proof;
  const lifetime = new (require("node:stream").PassThrough)();
  installationReadiness(app, "candidate", pipe, lifetime);
  t.after(async () => {
    app.emit("before-quit");
    delete process.env.GEA_INSTALL_READINESS;
    await rm(folder, { recursive: true, force: true });
  });
  const query = async (command, token = nonce) => {
    const socket = net.createConnection(pipe);
    await once(socket, "connect");
    socket.write(command + "|" + token + "\n");
    let reply = "";
    for await (const chunk of socket) reply += chunk;
    return reply.trim();
  };
  assert.equal(await query("status"), "starting");
  assert.equal(await query("runtime"), "");
  app.emit("browser-window-created", {}, window);
  window.webContents.emit("did-finish-load");
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(await query("status"), "starting");
  proof = { ready: true, desktopVersion: "old" };
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(await query("status"), "starting");
  proof = { ready: true, desktopVersion: "candidate" };
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(await query("status"), "ready|candidate");
  proof = { ready: false, desktopVersion: "candidate" };
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(await query("status"), "starting");
  proof = { ready: true, desktopVersion: "candidate" };
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(await query("status"), "ready|candidate");
  assert.equal(await query("commit", "cd".repeat(16)), "");
  assert.equal(await query("commit"), "commit");
  lifetime.end();
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(quits, 0);
  window.webContents.emit("render-process-gone");
  assert.equal(await query("status"), "starting");
});

test("losing the original coordinator before commit exits the candidate", async (t) => {
  const { PassThrough } = require("node:stream");
  const folder = await mkdtemp(join(tmpdir(), "gea-lifetime-"));
  const input = new PassThrough();
  const app = new EventEmitter();
  let quit = 0;
  app.quit = () => {
    quit++;
    app.emit("before-quit");
  };
  process.env.GEA_INSTALL_READINESS = "ef".repeat(16);
  installationReadiness(app, "candidate", ipcPath(folder), input);
  t.after(async () => {
    if (!quit) app.emit("before-quit");
    delete process.env.GEA_INSTALL_READINESS;
    await rm(folder, { recursive: true, force: true });
  });
  input.end();
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(quit, 1);
});
