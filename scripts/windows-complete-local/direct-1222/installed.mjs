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

const plan=JSON.parse(readFileSync(join(dir,"pair.json")));
const environment=process.env;
assert.equal(process.platform,"win32");
assert.equal(environment.RUNNER_ENVIRONMENT,"github-hosted");
assert.equal(environment.GITHUB_REPOSITORY,"CleverC2200/dsh-gea-plugin");
assert.equal(environment.GITHUB_REF,"refs/heads/codex/gea-formal-519-1222-qa");
assert.equal(mode,"Recent");
assert.ok(["shipped","site"].includes(environment.STARTING_SUITE));
const shipped=environment.STARTING_SUITE==="shipped";
assert.equal(source,"recent");
const initial=plan.baseline;
assert.equal(initial.version,"0.2.0-rc.2.20261222.1");
assert.equal(plan.target.version,"0.2.0-rc.2.20261224.1");
assert.equal(plan.target.signed,true);
assert.equal(initial.signed,true);
const root = environment.TEMP;
environment.DSH_DESKTOP_UPDATE_JOURNAL_DIR=join(root,"test-update-records");
const companyHome = join(environment.APPDATA, "Synear GEA", "DSH");
const session = "session-" + randomUUID();
const draftKey = "dsh.conversation." + session;
const draft = "Windows installed update synthetic draft";
const dataTool = join(dir, "../..", "desktop-update-data.mjs");
const snapshot = join(root, "before.json");
const original =
  "https://synear-gea.oss-cn-hangzhou.aliyuncs.com/client-release/electron/win-x64-certum/";
let executable, resources, kind;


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
  kind = "legacy";
  mark("registration", kind, row.version);
  executable = probe("registration", row.version);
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
  const settings = await readFile(join(resources, "app-update.yml"), "utf8");
  assert.ok(
    settings.includes(original) &&
      settings.includes("CN=思念食品有限公司") &&
      settings.includes("nightly"),
  );
  mark("verified", row.version);
}
async function observe(){
 const p=spawnSync(ps,["-NoProfile","-NonInteractive","-File",join(dir,"observe.ps1"),executable],{encoding:"utf8",timeout:30000,windowsHide:true});
 console.log("observation",p.status===0?p.stdout.trim():p.status)
}
async function ready(row, updated = false) {
  const start=Date.now();
  const moments=[0,18000,50000,97000,164000,220000];
  return until(
    "ready",
    async () => {
      if(row.version===plan.target.version && moments.length && Date.now()-start>=moments[0]){moments.shift();await observe()}
      const pair = JSON.parse(probe(updated ? "successor" : "ready", row.version));
      if(updated && pair && !pair.updated)console.log("unexpected-successor",pair.client,pair.backend);
      if (!pair || (updated && !pair.updated)) return;
      for (const port of pair.ports) {
        const res = await fetch("http://127.0.0.1:" + port + "/", {
          signal: AbortSignal.timeout(3000),
        }).catch(() => null);
        if (res && [200, 401, 403].includes(res.status)) {
          {
            await sleep(10000);
            assert.equal(probe("responsive", pair.client), "1");
            mark("responsive", pair.client,pair.recognizedTitle?"product-title":"workspace-controls");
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
  await observe();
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
function latestVersionShown(state, version) {
  return (
    (state?.message === "已是最新版本" && state.detail === "当前版本：" + version) ||
    (state?.message === "You’re up to date!" && state.detail === "Current version: " + version)
  );
}
function recordData(kind, data) {
  assert.equal(data.status,"passed")
  assert.ok(data.history.historicalSessions>0 && data.history.historicalEvents>0)
  const parts=Buffer.from(JSON.stringify(data)).toString("hex").match(/.{1,148}/g)
  parts.forEach((v,i)=>mark("proof",kind,i,parts.length,v))
}
  const verifyPackages=async (moment, baseline=false)=>{
    const expected = baseline ? {
      "@cleverc2200/dsh-agent-workbench":shipped?"0.1.295":"0.1.296",
      "dsh-agent-manage":"0.6.3-company.115",
      "@cleverc2200/gea-dsh-prototype":shipped?"0.0.509":"0.0.510"
    } : {"@cleverc2200/dsh-agent-workbench": "0.1.305", "dsh-agent-manage": "0.6.3-company.116", "@cleverc2200/gea-dsh-prototype": "0.0.519"};
    const profile = join(companyHome,"profiles","desktop");
    const actual = await until("verified-packages",async()=>{
      try {
        const marker=JSON.parse(await readFile(join(profile,"gea/installation.json"),"utf8"));
        const selected=JSON.parse(await readFile(join(profile,"gea/installations",marker.coreHead,"plugins/selection.json"),"utf8"));
        if (!selected.verified || selected.active!==selected.verified || selected.active!==marker.graphId || selected.booting || selected.pending) return;
        const result=[];
        for(const [name,target] of Object.entries(expected)){
          const pkg=JSON.parse(await readFile(join(profile,"node_modules",name,"package.json"),"utf8"));
          if(pkg.name!==name || pkg.version!==target) return;
          result.push(pkg.version)
        }
        return result;
      }catch{return}
    },230000);
    mark("suite-"+moment,...actual);
    if (baseline) return;
    const root=join(profile,"gea/plugin-updates");
    const marker=JSON.parse(await readFile(join(profile,"gea/installation.json"),"utf8"));
    const name=moment==="successor"?"trial":"regular";
    const trace=await until("startup-record-"+moment,async()=>{
      try{
        const info=JSON.parse(await readFile(join(root,"startup-"+name+".json"),"utf8"));
        if (info.operationId===marker.graphId && info.desktopVersion===plan.target.version &&
            info.processes.some(x=>x.stage===(name==="trial"?"verified":"host-ready")))return info;
      } catch {}
    },30000);
    for(const row of trace.processes) {
      assert.match(row.stage,/^[A-Za-z0-9_-]+$/);
      assert.ok(Number.isSafeInteger(row.elapsedMs) && row.elapsedMs>=0);
      mark("timing-"+moment,row.stage,row.elapsedMs);
    }
    if(name==="trial"){
      for(const item of trace.packages)assert.equal(item.version,expected[item.packageName]);
      assert.equal(trace.packages.length,3);
      assert.ok(!trace.processes.some(x=>x.stage.includes("ROLLBACK") || x.stage.includes("RETRY")));
    }
    const failures=join(root,"startup-failures");
    const history=existsSync(failures)?await readdir(failures):[];
    mark("startup-failure-count-"+moment,history.filter(x=>x.endsWith(".json")).length);

  };

async function prepareBaseline() {
  const first=await openWorkspace();
  assert.equal(await ready(initial),first.pid);
  const profile=join(companyHome,"profiles","desktop");
  const marker=JSON.parse(await readFile(join(profile,"gea/installation.json"),"utf8"));
  assert.equal(marker.graphId,"baseline");
  const selectionFile=join(profile,"gea/installations",marker.coreHead,"plugins/selection.json");
  await until("initial-selection",async()=>{
    const state=JSON.parse(await readFile(selectionFile,"utf8"));
    return !state.booting && !state.pending && state.active==="baseline" && state.verified==="baseline"
  },150000);
  await close(first.pid);
  if (shipped) {mark("shipped-baseline");await verify(initial);return;}
  mark("preparing-site-baseline");
  const result = spawnSync(executable, ["--expose-internals", join(dir,"prepare510.mjs"),resources,companyHome], {
    env: {...environment, DSH_HOME: companyHome, ELECTRON_RUN_AS_NODE: "1", GEA_DESKTOP_VERSION: initial.version,GEA_COMPANY_CLIENT:"1"},
    encoding:"utf8", timeout:300000,windowsHide:true
  });
  mark("profile-stage",result.status ?? -1);
  assert.equal(result.status,0);
  assert.match(result.stdout,/baseline-pending [a-f0-9-]{36}/);
  await verify(initial);
}
async function update() {
  const prefix="next";
  const name = plan.target.artifact;
  serve.set("/nightly.yml", join(dir, "nightly.yml"));
  serve.set("/" + name, join(dir, prefix+".exe"));
  if (existsSync(join(dir,prefix+".blockmap")))
    serve.set("/" + name + ".blockmap", join(dir,prefix+".blockmap"));
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  const path = join(resources, "app-update.yml");
  const before = await readFile(path, "utf8");
  const local = "http://127.0.0.1:" + server.address().port + "/";
  assert.ok(before.includes(original))
  mark("controlled-port",server.address().port)
  await prepareBaseline();
  await writeFile(path, before.replace(original, local));
  mark("open-baseline");
  const app = await openWorkspace();
  assert.equal(await ready(initial), app.pid);
  await verifyPackages("baseline",true);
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
  mark("downloading");
  const popupReady = async page => {
    if (!page || page.url !== "dsh-app://shell/update-dialog.html") return false;
    return await evaluate(page, "(" + (async () => {
      if (location.href !== "dsh-app://shell/update-dialog.html" ||
          document.visibilityState !== "visible" || document.readyState === "loading" ||
          typeof window.dshUpdateDialog?.status !== "function") return false;
      const ui = await window.dshUpdateDialog.status();
      const button = document.querySelector("#actions button");
      return !!button && !button.disabled && /restart|重启|重新启动/iu.test(ui?.buttons?.[0]) &&
        button.textContent.trim() === ui.buttons[0].trim() &&
        button.checkVisibility({visibilityProperty:true,opacityProperty:true});
    }).toString() + ")()").catch(e => {
      if (!/^CERTUM_MIGRATION_(RENDERER_EVALUATION_FAILED|CDP_ERROR|CDP_TIMEOUT)$/.test(e.message)) throw e;
      return false;
    });
  };
  const prompt = await until(
    "restart",
    async () => {
      const s = await state();
      if (s.phase === "error") throw Error("update");
      if (s.phase !== "installing" || s.version !== plan.target.version) return;
      const page = await dialog();
      if (await popupReady(page)) return page;
    },
    360000,
  );
  mark("dialog-ready");
  assert.ok(requests.includes("/nightly.yml") && requests.includes("/" + name));
  assert.match(before,/^updaterCacheDirName: synear-gea-desktop-updater\s*$/m);
  const folder=join(environment.LOCALAPPDATA,"synear-gea-desktop-updater","pending");
  const pending=(await readdir(folder,{withFileTypes:true})).filter(row=>/\.exe$/i.test(row.name));
  assert.equal(pending.length,1);
  assert.ok(pending[0].isFile());
  const downloaded=join(folder,pending[0].name);
  const hash=createHash("sha256");
  for await(const chunk of createReadStream(downloaded)) hash.update(chunk);
  assert.equal(hash.digest("hex"),plan.target.sha256);
  const {publisherIdentity,verifyWindowsSetup}=await import("../../../desktop/windows-update-trust.mjs");
  const {X509Certificate}=await import("node:crypto");
  const publisher=publisherIdentity(new X509Certificate(readFileSync(join(dir,"../../../desktop/build/codesign-certum.cer"))));
  const sha512=createHash("sha512");
  for await(const chunk of createReadStream(join(dir,prefix+".exe"))) sha512.update(chunk);
  mark("pending-hash",plan.target.sha256);
  const expectedDigest=sha512.digest("base64")
  assert.equal(await verifyWindowsSetup(downloaded,expectedDigest,publisher),true);
  mark("pending-verified",plan.target.sha256);
  const { clickRestart } = await import("../restart-first-frame.mjs");
  const current = await state();
  assert.equal(current.phase, "installing");
  assert.equal(current.version,plan.target.version);
  const active = await dialog();
  assert.equal(prompt.id,active?.id);
  assert.equal(await popupReady(active),true);
  mark("restart-click");
  await clickRestart(active, false);
  mark("restart-confirmed", plan.target.version);
  kind = "legacy";
  await until("installed", () => probe("settled", plan.target.version) === "1", 720000);
  mark("settled", plan.target.version);
  const previousExe=executable;
  await verify(plan.target);
  assert.equal(executable.toLowerCase(),previousExe.toLowerCase());
  mark("same-path");
  const next = await ready(plan.target, true);
  assert.notEqual(next, app.pid);
  await verifyPackages("successor");
  await close(next);
  await cold();
  mark("compare-data");
  const freshConfig=await readFile(path,"utf8");
  assert.ok(freshConfig.includes(original))
  await writeFile(path,freshConfig.replace(original,local))
  const seen=requests.length
  const reopened = await openWorkspace();
  await readDraft(reopened);
  await verifyPackages("cold");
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
  recordData("upgrade",result)
  await evaluate(reopened.page, "window.dshDesktop.updates.open().catch(()=>{});true")
  const latest=await until("latest",async()=>{
    const page=await target(reopened.port,"dsh-app://shell/update-dialog.html")
    if(!page)return false
    const contents=await evaluate(page,"({message:document.querySelector('#title')?.innerText,detail:document.querySelector('#detail')?.innerText})").catch(()=>null)
    return latestVersionShown(contents,plan.target.version)&&requests.slice(seen).includes("/nightly.yml")&&page
  })
  mark("current-and-latest",plan.target.version)
  await evaluate(latest,"document.querySelector('#close').click(); true")
  await close(reopened.pid);
  await writeFile(path,freshConfig)
  assert.equal(await readFile(path,"utf8"),freshConfig)
}
try {
  let installer=join(dir,source+".exe")
  assert.ok(!existsSync(companyHome));
  mark("install", initial.version);
  const result = spawnSync(installer, ["/S"], {
    timeout: 600000,
    windowsHide: true,
    stdio: "ignore",
  });
  mark("installer-exit", result.status ?? -1);
  assert.equal(result.status, 0);
  await verify(initial);
  await update();
  mark("finished");
} catch (error) {
  if(/^(GEA_UPDATE_[A-Z_]+|CERTUM_MIGRATION_[A-Z_]+|FEEDBACK_[A-Z_]+)$/.test(error.message)) console.log("failure-code",error.message);
  const line = error.stack?.match(/installed\.mjs:(\d+)/)?.[1] ?? 0;
  const reason = String(error.stderr ?? "").match(
    /DESKTOP_UPDATE_[A-Z_]+(?: (?:ENOENT|EPERM|EACCES|EBUSY|EINVAL|MODULE_NOT_FOUND))?/,
  )?.[0];
  if (reason) console.log("data-error", reason);
  console.log("error", stage, line, error.name.replace(/[^a-zA-Z]/g, ""), error.status ?? -1);
  if(executable) await observe();
  if (stage==="desktop-shortcut" || stage==="same-path"){
    mark("failed-before-second-activation");
    try{
      probe("launch",plan.target.version);
      await sleep(18000);
      await observe();
    }catch{}
  }
  process.exitCode = 1;
} finally {
  server.closeAllConnections();
  server.close();
}
