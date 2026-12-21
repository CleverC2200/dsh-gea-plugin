import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { createReadStream, existsSync, readFileSync } from "node:fs";
import { readFile, writeFile, stat, readdir } from "node:fs/promises";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { createServer as createSocket } from "node:net";
import { join, dirname } from "node:path";
import { pipeline } from "node:stream/promises";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";

if (process.argv[2] === "--seed-session") {
  const [app, home, cwd, id] = process.argv.slice(3);
  const load = createRequire(join(app, "dsh/node_modules/@deepseek-ai/dsh/package.json"));
  const { Context } = await import(pathToFileURL(load.resolve("@deepseek-ai/cordis")));
  const { default: Persistence } = await import(
    pathToFileURL(load.resolve("@deepseek-ai/dsh-session-persistence-jsonl"))
  );
  const { SESSION_FORMAT_VERSION } = await import(
    pathToFileURL(load.resolve("@deepseek-ai/dsh-session"))
  );
  const ctx = new Context();
  try {
    await ctx.plugin(Persistence, {
      root: join(home, "sessions"),
      compression: "zstd",
    });
    const handle = await ctx.sessionPersistence.create({
      version: SESSION_FORMAT_VERSION,
      id,
      createdAt: 1000,
      cwd,
      isSeeded: false,
    });
    try {
      await handle.append([
        { type: "turn/start", seq: 0, time: 1001, data: { turn: 1 } },
        {
          type: "user/message",
          seq: 1,
          time: 1002,
          surfaceOp: "append",
          data: {
            id: "migration-message",
            role: "user",
            source: { kind: "user" },
            content: [{ type: "text", text: "Windows certificate migration fixture" }],
          },
        },
        {
          type: "turn/end",
          seq: 2,
          time: 1003,
          data: { turn: 1, reason: { kind: "completed" } },
        },
      ]);
      await handle.flush();
    } finally {
      await handle.close();
    }
  } finally {
    await ctx.fiber.dispose();
  }
  process.exit(0);
}

const [mode, source, ps] = process.argv.slice(2);
const me = fileURLToPath(import.meta.url);
const dir = dirname(me);
const plan = JSON.parse(readFileSync(join(dir, "identity.json")));
const diagnostic = plan.diagnostic === "nsis-b";
if (diagnostic) {
  assert.equal(plan.acceptance, false);
  assert.equal(plan.target.signed, false);
  assert.equal(plan.protected, true);
  assert.deepEqual(plan.cases, [mode]);
  assert.equal(source, { Fresh: "next", Recent: "recent", Retry: "old" }[mode]);
}
const environment = process.env;
assert.equal(process.platform, "win32");
assert.equal(environment.COMPUTERNAME, "GEA-VM");
assert.equal(environment.USERNAME, "Test" + mode);
assert.ok(plan.cases.includes(mode));
const initial =
  source === "old" ? plan.previous[0] : source === "recent" ? plan.previous[1] : plan.target;
const root = environment.TEMP;
const journal = join(root, "nsis-journal");
if (diagnostic) environment.DSH_DESKTOP_UPDATE_JOURNAL_DIR = journal;
const companyHome = join(environment.APPDATA, "Synear GEA", "DSH");
const session = "session-" + randomUUID();
const draftKey = "dsh.conversation." + session;
const draft = "Windows installed update synthetic draft";
const dataTool = join(dir, "scripts", "desktop-update-data.mjs");
const snapshot = join(root, "before.json");
const original =
  "https://synear-gea.oss-cn-hangzhou.aliyuncs.com/client-release/electron/win-x64-certum/";
let executable, resources, kind;
let blocked = mode === "Retry";
let denied = 0;
let stage = "begin";
const mark = (key, ...args) => {
  stage = key;
  console.log(key, ...args);
};
async function until(label, read, timeout = 120000) {
  const start = Date.now();
  while (Date.now() - start < timeout) {
    const value = await read();
    if (value) return value;
    await sleep(500);
  }
  throw Error(`CERTUM_MIGRATION_TIMEOUT ${label}`);
}
function bundled(args) {
  return execFileSync(executable, ["--expose-internals", ...args], {
    env: { ...environment, ELECTRON_RUN_AS_NODE: "1" },
    encoding: "utf8",
    timeout: 50000,
    windowsHide: true,
  });
}
function readVersion() {
  return bundled([
    "-p",
    "require(process.argv[1]).version",
    join(resources, "app.asar/package.json"),
  ]).trim();
}
async function freePort() {
  const socket = createSocket();
  await new Promise((ready, reject) => socket.once("error", reject).listen(0, "127.0.0.1", ready));
  const port = socket.address().port;
  await new Promise((done) => socket.close(done));
  return port;
}
async function evaluate(page, expression) {
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  try {
    return await new Promise((done, reject) => {
      const timer = setTimeout(() => reject(Error("CERTUM_MIGRATION_CDP_TIMEOUT")), 12000);
      ws.addEventListener(
        "open",
        () =>
          ws.send(
            JSON.stringify({
              id: 1,
              method: "Runtime.evaluate",
              params: { expression, returnByValue: true, awaitPromise: true },
            }),
          ),
        { once: true },
      );
      ws.addEventListener(
        "error",
        () => {
          clearTimeout(timer);
          reject(Error("CERTUM_MIGRATION_CDP_ERROR"));
        },
        { once: true },
      );
      ws.addEventListener("message", (event) => {
        const message = JSON.parse(event.data);
        if (message.id !== 1) return;
        clearTimeout(timer);
        if (message.error || message.result.exceptionDetails)
          reject(Error("CERTUM_MIGRATION_RENDERER_EVALUATION_FAILED"));
        else done(message.result.result.value);
      });
    });
  } finally {
    ws.close();
  }
}
async function target(port, prefix) {
  const all = await fetch(`http://127.0.0.1:${port}/json/list`, {
    signal: AbortSignal.timeout(2000),
  })
    .then((r) => r.json())
    .catch(() => []);
  return all.find((entry) => entry.type === "page" && entry.url.startsWith(prefix));
}
async function openWorkspace() {
  const port = await freePort();
  const child = spawn(
    executable,
    [`--remote-debugging-port=${port}`, "--remote-debugging-address=127.0.0.1"],
    { env: environment, stdio: "ignore" },
  );
  child.unref();
  await until(
    "workspace or welcome available",
    async () => {
      if (child.exitCode !== null) throw Error(`CERTUM_MIGRATION_DESKTOP_EXIT_${child.exitCode}`);
      const welcome = await target(port, "file:");
      if (welcome?.url.includes("welcome"))
        await evaluate(welcome, `document.getElementById('company-login')?.click()`).catch(
          () => {},
        );
      const branded = await target(port, "dsh-app://shell/welcome");
      if (branded)
        await evaluate(branded, `document.getElementById('company-login')?.click()`).catch(
          () => {},
        );
      return target(port, "dsh-app://app/");
    },
    180000,
  );
  const page = await until("app renderer ready", () => target(port, "dsh-app://app/"));
  await until("official updater entry", () =>
    evaluate(page, "Boolean(window.dshDesktop?.updates?.open)").catch(() => false),
  );
  return { port, page, pid: child.pid };
}
const serve = new Map();
const requests = [];
const server = createServer(async (request, response) => {
  try {
    const key = new URL(request.url, "http://localhost").pathname;
    const path = serve.get(key);
    if (!path) {
      response.writeHead(404).end();
      return;
    }
    if (blocked && key.endsWith(".exe") && request.method === "GET") {
      denied++;
      response.writeHead(503).end();
      return;
    }
    const { size } = await stat(path);
    const match = /^bytes=(\d+)-(\d+)$/.exec(request.headers.range ?? "");
    if (request.headers.range && !match) {
      response.writeHead(416).end();
      return;
    }
    const start = match ? Number(match[1]) : 0;
    const end = match ? Math.min(Number(match[2]), size - 1) : size - 1;
    if (start > end || end >= size) {
      response.writeHead(416).end();
      return;
    }
    response.writeHead(match ? 206 : 200, {
      "Content-Length": end - start + 1,
      "Accept-Ranges": "bytes",
      ...(match ? { "Content-Range": `bytes ${start}-${end}/${size}` } : {}),
      "Cache-Control": "no-store",
    });
    if (request.method === "HEAD") response.end();
    else {
      await pipeline(createReadStream(path, { start, end }), response);
      if (request.method === "GET") {
        requests.push(key);
        if (diagnostic && key.endsWith(".exe") && !match) mark("served-full", size);
      }
    }
  } catch {
    response.destroy();
  }
});

async function readDraft(workspace, hop) {
  const value = await evaluate(
    workspace.page,
    `JSON.parse(localStorage.getItem(${JSON.stringify(draftKey)})??'null')?.draft`,
  );
  assert.ok(value === draft, "COMPOSER_DRAFT_MISMATCH");
  if (hop) hop.composerDraftRetained = true;
}

function probe(action, version, timeout = 60000) {
  const result = spawnSync(
    ps,
    [
      "-NoProfile",
      "-NonInteractive",
      "-File",
      join(dir, "client.ps1"),
      action,
      String(version),
      kind,
      executable ?? "",
    ],
    { encoding: "utf8", timeout, windowsHide: true },
  );
  if (result.status !== 0) {
    mark(
      "probe-error",
      action,
      result.status ?? -1,
      result.stderr?.match(/client\.ps1:(\d+)/)?.[1] ?? 0,
    );
    throw Error("probe");
  }
  return result.stdout.trim();
}
async function verify(row) {
  kind = row === plan.target && !plan.rehearsal && !diagnostic ? "msi" : "legacy";
  mark("registration", kind, row.version);
  executable = probe(diagnostic ? "nsis-diagnostic" : "registration", row.version);
  resources = join(dirname(executable), "resources");
  assert.equal(readVersion(), row.version);
  for (const [file, expected] of [
    [executable, row.exeHash],
    [join(resources, "app.asar"), row.asarHash],
  ]) {
    const hash = createHash("sha256");
    for await (const part of createReadStream(file)) hash.update(part);
    assert.equal(hash.digest("hex"), expected);
  }
  if (diagnostic && row === plan.target) {
    assert.equal(mode, "Fresh");
    mark("verified", row.version);
    return;
  }
  const settings = await readFile(join(resources, "app-update.yml"), "utf8");
  assert.ok(
    settings.includes(original) &&
      settings.includes("CN=思念食品有限公司") &&
      settings.includes("nightly"),
  );
  if (kind === "msi") {
    const compiler = probe("compiler", row.version);
    assert.ok(compiler === "system" || compiler === row.compilerHash);
    mark("compiler", compiler);
  }
  mark("verified", row.version);
}
async function ready(row, updated = false) {
  return until(
    "ready",
    async () => {
      const pair = JSON.parse(probe(updated ? "successor" : "ready", row.version));
      if (!pair || (updated && !pair.updated)) return;
      for (const port of pair.ports) {
        const res = await fetch("http://127.0.0.1:" + port + "/", {
          signal: AbortSignal.timeout(3000),
        }).catch(() => null);
        if (res && [200, 401, 403].includes(res.status)) {
          if (plan.protected) {
            await sleep(10000);
            assert.equal(probe("responsive", pair.client), "1");
            mark("responsive", pair.client);
          }
          mark(updated ? "successor" : "window-host", pair.client, pair.backend, res.status);
          return pair.client;
        }
      }
    },
    240000,
  );
}
async function close(pid) {
  mark("quit", pid);
  const method = probe("exit", pid, 150000);
  mark("exit-method", method);
  assert.match(method, /^(application-menu-(click|control|uia)|tray-menu)$/);
  await until("closed", () => probe("closed", pid) === "1", 60000);
  mark("closed", method);
}
async function cold() {
  assert.equal(probe("closed", plan.target.version), "1");
  mark("desktop-shortcut");
  probe("launch", plan.target.version);
  const pid = await ready(plan.target);
  await close(pid);
  return pid;
}
async function update() {
  const name = plan.target.artifact;
  serve.set("/nightly.yml", join(dir, "nightly.yml"));
  serve.set("/" + name, join(dir, "next.exe"));
  if (existsSync(join(dir, "next.blockmap")))
    serve.set("/" + name + ".blockmap", join(dir, "next.blockmap"));
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  const path = join(resources, "app-update.yml");
  const before = await readFile(path, "utf8");
  const local = "http://127.0.0.1:" + server.address().port + "/";
  await writeFile(path, before.replace(original, local));
  mark("open-baseline");
  const app = await openWorkspace();
  assert.equal(await ready(initial), app.pid);
  mark("seed");
  bundled([me, "--seed-session", join(resources, "app.asar"), companyHome, root, session]);
  await evaluate(
    app.page,
    "localStorage.setItem(" +
      JSON.stringify(draftKey) +
      "," +
      JSON.stringify(JSON.stringify({ draft, view: null, viewRequest: null })) +
      ");true",
  );
  mark("capture");
  const captured = JSON.parse(bundled([dataTool, "--home", companyHome, "--capture", snapshot]));
  assert.equal(captured.version, initial.version);
  assert.ok(captured.sessions >= 1 && captured.events >= 3);
  mark("baseline", captured.sessions, captured.events);
  await evaluate(app.page, "window.dshDesktop.updates.open().catch(()=>{});true");
  const dialog = () => target(app.port, "dsh-app://shell/update-dialog.html");
  let previous;
  const state = async () => {
    const value = await evaluate(app.page, "window.dshDesktop.updates.status()");
    const label = [value.phase, value.failure, value.version].filter(Boolean).join("-");
    if (label !== previous) {
      mark("state", label);
      previous = label;
    }
    return value;
  };
  const click = async (page, selector) =>
    evaluate(
      page,
      "(()=>{const b=[...document.querySelectorAll(" +
        JSON.stringify(selector) +
        ")].find(x=>x.getClientRects().length&&x.checkVisibility({visibilityProperty:true,opacityProperty:true})&&!x.disabled&&x.getAttribute('aria-disabled')!=='true');if(!b)return false;b.click();return true})()",
    );
  if (blocked) {
    await until("failed", async () => {
      const s = await state();
      return (
        denied &&
        s.phase === "error" &&
        ["download", "download-network"].includes(s.failure) &&
        s.version === plan.target.version
      );
    });
    mark("download-failed-503", denied);
    const error = await until("error-dialog", dialog);
    await until("dismiss", async () => {
      const s = await evaluate(error, "window.dshUpdateDialog.status()");
      return s?.buttons?.length === 1 && s.dismissible && (await click(error, "#actions button"));
    });
    await until("dismissed", async () => {
      const d = await dialog();
      return !d || !(await evaluate(d, "window.dshUpdateDialog.status()").catch(() => null));
    });
    await sleep(1000);
    mark("retry-entry");
    blocked = false;
    await until("visible-retry", () => click(app.page, ".gea-update-start"), 45000);
    mark("retry-click");
  }
  mark("downloading");
  if (diagnostic) {
    await until(
      "signature rejection",
      async () => {
        const status = await state();
        assert.ok(!["installing", "ready"].includes(status.phase));
        if (!requests.includes("/" + name) || status.phase !== "error") return false;
        assert.equal(status.version, plan.target.version);
        const error = await dialog();
        if (error) {
          const reason = await evaluate(
            error,
            "Promise.resolve(window.dshUpdateDialog.status()).then(s => s?.technicalDetails ?? '')",
          ).catch(() => "");
          if (
            reason.includes(
              "New version " + plan.target.version + " is not signed by the application owner:",
            )
          ) {
            mark("publisher-rejected");
            return true;
          }
        }
        const files = (await readdir(journal)).filter((file) => file.endsWith(".jsonl"));
        for (const file of files) {
          const events = (await readFile(join(journal, file), "utf8"))
            .trim()
            .split("\n")
            .map(JSON.parse);
          if (
            events.some(
              (entry) =>
                entry.pid === app.pid && entry.errorCode === "ERR_UPDATER_INVALID_SIGNATURE",
            )
          )
            return true;
        }
        return false;
      },
      360000,
    );
    assert.ok(requests.includes("/nightly.yml"));
    mark("feed-requested", plan.target.version);
    assert.equal(readVersion(), initial.version);
    mark("blocked-signature");
    await writeFile(path, before);
    return;
  }
  const prompt = await until(
    "restart",
    async () => {
      const s = await state();
      if (s.phase === "error" && (!denied || requests.includes("/" + name))) throw Error("update");
      const page = await dialog();
      if (!page) return;
      const ui = await evaluate(page, "window.dshUpdateDialog.status()");
      if (
        s.phase === "installing" &&
        s.version === plan.target.version &&
        /restart|重启|重新启动/i.test(ui?.buttons?.[0])
      )
        return page;
    },
    360000,
  );
  assert.ok(requests.includes("/nightly.yml") && requests.includes("/" + name));
  mark("restart-click");
  const { clickRestart } = await import("./restart-first-frame.mjs");
  await clickRestart(prompt, false);
  mark("restart-confirmed", plan.target.version);
  kind = plan.rehearsal ? "legacy" : "msi";
  await until("installed", () => probe("settled", plan.target.version) === "1", 720000);
  mark("settled", plan.target.version);
  await verify(plan.target);
  const next = await ready(plan.target, true);
  assert.notEqual(next, app.pid);
  await close(next);
  await cold();
  mark("compare-data");
  const reopened = await openWorkspace();
  await readDraft(reopened);
  const out = join(root, "comparison.json");
  bundled([dataTool, "--home", companyHome, "--before", snapshot, "--output", out]);
  const result = JSON.parse(await readFile(out));
  assert.equal(result.fromVersion, initial.version);
  assert.equal(result.toVersion, plan.target.version);
  for (const item of [result, result.configuration, result.history])
    assert.equal(item.status, "passed");
  mark(
    "config-history-session-draft",
    result.history.historicalSessions,
    result.history.historicalEvents,
  );
  await close(reopened.pid);
}
try {
  mark("install", initial.version);
  const result = spawnSync(join(dir, source + ".exe"), ["/S"], {
    timeout: 600000,
    windowsHide: true,
    stdio: "ignore",
  });
  mark("installer-exit", result.status ?? -1);
  assert.equal(result.status, 0);
  await verify(initial);
  if (mode === "Fresh") {
    if (!plan.rehearsal && !diagnostic) await close(await ready(plan.target, true));
    await cold();
    await cold();
  } else await update();
  mark("finished");
} catch (error) {
  const line = error.stack?.match(/installed\.mjs:(\d+)/)?.[1] ?? 0;
  const reason = String(error.stderr ?? "").match(
    /DESKTOP_UPDATE_[A-Z_]+(?: (?:ENOENT|EPERM|EACCES|EBUSY|EINVAL|MODULE_NOT_FOUND))?/,
  )?.[0];
  if (reason) console.log("data-error", reason);
  console.log("error", stage, line, error.name.replace(/[^a-zA-Z]/g, ""), error.status ?? -1);
  process.exitCode = 1;
} finally {
  server.closeAllConnections();
  server.close();
}
