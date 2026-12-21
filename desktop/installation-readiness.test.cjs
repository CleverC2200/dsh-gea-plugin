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

test("normal desktop startup hands off only its exact retained recovery source", async (t) => {
  const { mkdir, writeFile, realpath, symlink, rename } = require("node:fs/promises");
  const { createHash } = require("node:crypto");
  const { resumePendingInstallation } = require("./installation-readiness.cjs");
  const folder = await realpath(await mkdtemp(join(tmpdir(), "gea-startup-recovery-")));
  t.after(() => rm(folder, { recursive: true, force: true }));
  const appRoot = join(folder, "installed");
  const options = {
    platform: "win32",
    localAppData: folder,
    execPath: join(appRoot, "GEA Desktop.exe"),
    verifySource: async (source, executable) => {
      if (!source.endsWith("installer.exe") || executable !== join(appRoot, "GEA Desktop.exe"))
        throw Error("Unexpected signer probe target");
    },
  };
  const app = {
    exit: (code) => {
      app.exited = code;
    },
  };
  assert.equal(await resumePendingInstallation(app, options), false);
  const payload = "trusted pending installer";
  const digest = createHash("sha256").update(payload).digest("hex");
  const cache = join(folder, "Synear-GEA-install-sources", digest);
  await mkdir(cache, { recursive: true });
  const source = join(cache, "installer.exe");
  await writeFile(source, payload);
  const state = {
    Target: appRoot,
    RecoverySource: source,
    SourceDigest: digest,
    Phase: "installed-pending-reboot",
    Version: "0.2.0-rc.2.20261215.919",
  };
  const projection = join(folder, "Synear-GEA-pending-installation.json");
  await writeFile(projection, JSON.stringify(state));
  let launched;
  options.spawn = (file, args, setup) => {
    launched = { file, args, setup };
    const child = new EventEmitter();
    child.unref = () => {};
    process.nextTick(() => child.emit("spawn"));
    return child;
  };
  assert.equal(await resumePendingInstallation(app, options), true);
  assert.equal(app.exited, 0);
  assert.equal(launched.file, source);
  assert.deepEqual(launched.args, ["/S", "--gea-resume-startup=" + process.pid]);
  assert.equal(launched.setup.env.ELECTRON_RUN_AS_NODE, undefined);
  await writeFile(projection, JSON.stringify({ ...state, Target: join(folder, "other") }));
  assert.equal(await resumePendingInstallation(app, options), false);
  await writeFile(projection, JSON.stringify(state));
  const verifier = options.verifySource;
  options.verifySource = async () => {
    throw Error("GEA_INSTALL_RECOVERY_IDENTITY_UNVERIFIED");
  };
  launched = undefined;
  app.exited = undefined;
  await assert.rejects(
    resumePendingInstallation(app, options),
    /GEA_INSTALL_RECOVERY_IDENTITY_UNVERIFIED/,
  );
  assert.equal(launched, undefined);
  assert.equal(app.exited, undefined);
  options.verifySource = async () => {
    await writeFile(source, "source changed while signer was checked");
  };
  await assert.rejects(
    resumePendingInstallation(app, options),
    /GEA_INSTALL_RECOVERY_SOURCE_CHANGED/,
  );
  assert.equal(launched, undefined);
  await writeFile(source, payload);
  options.verifySource = verifier;
  await writeFile(source, "changed cached installer");
  await assert.rejects(
    resumePendingInstallation(app, options),
    /GEA_INSTALL_RECOVERY_SOURCE_INVALID/,
  );
  await writeFile(source, payload);
  await rename(source, source + ".original");
  await symlink(source + ".original", source);
  await assert.rejects(
    resumePendingInstallation(app, options),
    /GEA_INSTALL_RECOVERY_SOURCE_INVALID/,
  );
});

test("Windows installer follows its own parent connection even when Electron gives stdin immediate EOF", async (t) => {
  const folder = await mkdtemp(join(tmpdir(), "gea-guard-"));
  const pipe = ipcPath(folder);
  const app = new EventEmitter();
  let quits = 0;
  app.quit = () => {
    quits++;
    app.emit("before-quit");
  };
  const original = Object.getOwnPropertyDescriptor(process, "stdin");
  const input = new (require("node:stream").Readable)();
  input.push(null);
  Object.defineProperty(process, "stdin", {
    configurable: true,
    get: () => input,
  });
  const parent = net.createServer();
  const nonce = "fa".repeat(16);
  process.env.GEA_INSTALL_READINESS = nonce;
  t.after(async () => {
    Object.defineProperty(process, "stdin", original);
    delete process.env.GEA_INSTALL_READINESS;
    if (!quits) app.emit("before-quit");
    parent.close();
    await rm(folder, { recursive: true, force: true });
  });
  parent.listen(pipe + "-parent");
  await once(parent, "listening");
  const connected = once(parent, "connection");
  installationReadiness(app, "candidate", pipe);
  const [peer] = await connected;
  const window = new EventEmitter();
  window.webContents = new EventEmitter();
  window.webContents.getLastWebPreferences = () => ({
    additionalArguments: ["--dsh-company-desktop"],
  });
  window.webContents.executeJavaScript = async () => ({
    ready: true,
    desktopVersion: "candidate",
  });
  app.emit("browser-window-created", {}, window);
  window.webContents.emit("did-finish-load");
  const status = async () => {
    const socket = net.createConnection(pipe);
    await once(socket, "connect");
    socket.write("status|" + nonce + "\n");
    let reply = "";
    for await (const data of socket) reply += data;
    return reply.trim();
  };
  await new Promise((resolve) => setTimeout(resolve, 320));
  assert.equal(quits, 0);
  assert.equal(await status(), "starting");
  peer.write("parent-");
  peer.write(process.ppid + "\n");
  await new Promise((resolve) => setTimeout(resolve, 35));
  assert.equal(await status(), "ready|candidate");
  const quit = once(app, "before-quit");
  peer.destroy();
  await quit;
  assert.equal(quits, 1);
});
