const test = require("node:test");
const assert = require("node:assert/strict");
const net = require("node:net");
const { EventEmitter, once } = require("node:events");
const { mkdtemp, rm } = require("node:fs/promises");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { installationReadiness } = require("./installation-readiness.cjs");

test("installation waits for both the real primary page and current Host proof before accepting commit", async (t) => {
  const folder = await mkdtemp(join(tmpdir(), "gea-ready-"));
  const pipe = join(folder, "ready.sock");
  const nonce = "ab".repeat(16);
  process.env.GEA_INSTALL_READINESS = nonce;
  const app = new EventEmitter();
  app.quit = () => app.emit("before-quit");
  let proof = { ready: false, desktopVersion: "candidate" };
  const window = new EventEmitter();
  window.webContents = new EventEmitter();
  window.webContents.getLastWebPreferences = () => ({
    additionalArguments: ["--dsh-company-desktop"],
  });
  window.webContents.executeJavaScript = async () => proof;
  installationReadiness(app, "candidate", pipe);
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
  window.webContents.emit("render-process-gone");
  assert.equal(await query("status"), "starting");
});
