import assert from "node:assert/strict";
import { spawn, execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { mkdir, mkdtemp, open, readFile, readdir, realpath, rm, stat, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { createServer as createSocket } from "node:net";
import { homedir, tmpdir } from "node:os";
import { basename, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { prepareDesktopRelease } from "../scripts/desktop-release.mjs";
import { runtimeProfileEvidence } from "./runtime-profile-evidence.mjs";

assert.equal(process.platform, "darwin");
const [mode, oldDmg, oldVersion, oldSha256, candidateDir, inputPath, output, windowProbe] = process.argv.slice(2);
assert.ok(["overwrite", "online", "smoke"].includes(mode));
const runner = process.env.GITHUB_ACTIONS === "true";
const root = await realpath(await mkdtemp(join(tmpdir(), "gea-mac-update-")));
assert.ok(runner || mode === "smoke");
const home = runner ? join(await realpath(homedir()), ".dsh") : join(root, ".dsh");
await mkdir(home);
if (output) await mkdir(output, { recursive: true });
const app = join(root, "Synear GEA.app");
const contents = join(app, "Contents");
const executable = join(contents, "MacOS", "Synear GEA");
const resources = join(contents, "Resources");
const appRoot = join(resources, "app.asar");
const snapshot = join(root, "session-snapshot.private.json");
const journal = join(root,"update-journal");
const companyHome = join(await realpath(homedir()), "Library/Application Support/Synear GEA/DSH");
const draftPath = "profiles/desktop/gea/approval-drafts/qa-desktop-draft.txt";
const baselineHome = ["0.2.0-rc.2.20261207.2", "0.2.0-rc.2.20261207.3"].includes(oldVersion) ? companyHome : home;
const draft = join(baselineHome, draftPath);
const dataTool = fileURLToPath(new URL("../scripts/desktop-update-data.mjs", import.meta.url));
const seeder = fileURLToPath(new URL("./seed-history.mjs", import.meta.url));
const result = { status: "failed", mode, fromVersion: oldVersion };
const command = (file, args, options = {}) => execFileSync(file, args, {
  encoding: "utf8", timeout: 65000, stdio: ["ignore", "pipe", "pipe"], ...options,
}).trim();
const env = Object.fromEntries(Object.entries(process.env)
  .filter(([name]) => !/KEY|SECRET|TOKEN|PASSWORD|^NODE_OPTIONS$|^ELECTRON_RUN_AS_NODE$/iu.test(name)));
env.DSH_DESKTOP_UPDATE_JOURNAL_DIR = journal;
delete env.GEA_WARNING_HOME;
if (runner) delete env.DSH_HOME;
else env.DSH_HOME = home;
const bundled = args => command(executable, ["--expose-internals", ...args], {
  env: { ...env, ELECTRON_RUN_AS_NODE: "1" },
});
const getVersion = () => command("/usr/bin/plutil", [
  "-extract", "CFBundleShortVersionString", "raw", "-o", "-", join(contents, "Info.plist"),
]);
const processRows = () => command("/bin/ps", ["-axo", "pid=,command="]).split("\n").flatMap(row => {
  const match = /^\s*(\d+)\s+(.*)$/.exec(row);
  const path = match?.[2].replace(/^\/private(?=\/var\/)/, "");
  const expected = executable.replace(/^\/private(?=\/var\/)/, "");
  return match && (path === expected || path.startsWith(expected + " "))
    ? [{ pid: Number(match[1]), flags: path.slice(expected.length).trim() }]
    : [];
});
const json = async file => JSON.parse(await readFile(file, "utf8"));
const shaStream = async path => {
  const h = createHash("sha256");
  for await (const bytes of createReadStream(path)) h.update(bytes);
  return h.digest("hex");
};
let server;
const sockets = [];
const children = new Set();
const appLogs = [];
const updaterStates = new Set();
let feedRequests = [];
const stages = [];
const report = name => { result.stage = name; stages.push(name); };
async function until(label, probe, timeout = 75000) {
  const end = Date.now() + timeout;
  let failure;
  while (Date.now() < end) {
    try {
      const value = await probe();
      if (value) return value;
    } catch (error) { failure = error; }
    await sleep(300);
  }
  throw Object.assign(Error(label), { cause: failure?.message });
}
async function port() {
  const s = createSocket();
  await new Promise((yes,no) => s.once("error",no).listen(0,"127.0.0.1",yes));
  const n = s.address().port;
  await new Promise(yes => s.close(yes));
  return n;
}
async function session(url) {
  const socket = new WebSocket(url);
  sockets.push(socket);
  await new Promise((yes,no) => {
    socket.addEventListener("open", yes, { once: true });
    socket.addEventListener("error", no, { once: true });
  });
  let next = 0;
  const commands = new Map();
  const pauses = [];
  socket.addEventListener("message", ({ data }) => {
    const response = JSON.parse(data);
    if (response.method === "Debugger.paused") pauses.push(response.params);
    const task = commands.get(response.id);
    if (!task) return;
    commands.delete(response.id);
    clearTimeout(task.timer);
    if (response.error) task.reject(Error(response.error.message));
    else task.resolve(response.result);
  });
  const call = (method, params = {}) => new Promise((resolve, reject) => {
    const id = ++next;
    const timer = setTimeout(() => { commands.delete(id); reject(Error("CDP " + method)); }, 8000);
    commands.set(id, { resolve, reject, timer });
    socket.send(JSON.stringify({ id, method, params }));
  });
  const evaluate = async (expression, awaitPromise = false) => {
    const evaluated = await call("Runtime.evaluate", { returnByValue: true, awaitPromise, expression });
    if (evaluated.exceptionDetails) throw Error("CDP runtime expression failed");
    return evaluated.result.value;
  };
  return { socket, call, evaluate, pauses };
}
const endpoints = port => fetch("http://127.0.0.1:" + port + "/json/list", {
  signal: AbortSignal.timeout(1100),
}).then(response => response.json());
async function renderer(port, url) {
  const endpoint = (await endpoints(port)).find(entry => entry.type === "page" && entry.url.startsWith(url));
  return endpoint?.webSocketDebuggerUrl;
}
async function copyDmg(image) {
  command("/usr/bin/xcrun", ["stapler", "validate", image]);
  const mount = await mkdtemp(join(root, "dmg-"));
  let mounted = false;
  try {
    command("/usr/bin/hdiutil", ["attach", image, "-readonly", "-nobrowse", "-mountpoint", mount, "-quiet"]);
    mounted = true;
    const [name] = (await readdir(mount)).filter(name => name.endsWith(".app"));
    assert.equal(name, basename(app));
    if (await stat(app).catch(() => null)) await rm(app, { recursive: true });
    command("/usr/bin/ditto", [join(mount, name), app]);
  } finally {
    if (mounted) {
      try { command("/usr/bin/hdiutil", ["detach", mount, "-quiet"]); }
      catch { console.log("Isolated image detach deferred"); }
    }
  }
  command("/usr/bin/codesign", ["--verify","--deep","--strict",app]);
  command("/usr/sbin/spctl", ["--assess","--type","execute",app], { timeout: 120000 });
}
async function launch(stagedConfig, { updater = true, workspace = "production" } = {}) {
  const debugPort = await port();
  const uiPort = await port();
  const logPath = join(root, "app-" + randomUUID() + ".log");
  appLogs.push(logPath);
  const log = await open(logPath, "w");
  const child = spawn(executable, [
    "--inspect-brk=127.0.0.1:" + debugPort,
    "--remote-debugging-address=127.0.0.1",
    "--remote-debugging-port=" + uiPort,
    ...(workspace === "test" ? ["--gea-workspace=test"] : []),
  ], { env, stdio: ["ignore",log.fd,log.fd] });
  children.add(child);
  await log.close();
  const main = await session(await until("packaged Electron inspector", async () =>
    (await endpoints(debugPort))[0]?.webSocketDebuggerUrl));
  await main.call("Debugger.enable");
  const url = pathToFileURL(join(appRoot,"official-main.cjs")).href;
  await main.call("Debugger.setBreakpointByUrl", { url,lineNumber: 0 });
  await main.call("Runtime.runIfWaitingForDebugger");
  let frame;
  for (let index = 0; index < 8; index++) {
    frame = (await until("packaged Electron paused", () => main.pauses.shift())).callFrames[0];
    const state = await main.call("Debugger.evaluateOnCallFrame", {
      callFrameId: frame.callFrameId,
      returnByValue: true,
      expression: "(() => {" +
        "if (typeof require !== 'function') return false;" +
        "const e = require('electron'); if (e.app.isReady() || !e.app.isPackaged || e.app.getAppPath() !== " + JSON.stringify(appRoot) + ") return false;" +
        (!runner ? "for(const key of ['appData','sessionData','temp','logs','crashDumps']) {" +
          "const path=require('node:path').join(" + JSON.stringify(root) + ",key); " +
          "require('node:fs').mkdirSync(path,{recursive:true}); e.app.setPath(key,path);}" : "") +
        (stagedConfig ? "require(require('node:module').createRequire(" + JSON.stringify(join(appRoot,"official-main.cjs")) + ").resolve('electron-updater')).autoUpdater.updateConfigPath = " + JSON.stringify(stagedConfig) + ";" : "") +
        "return true;})()",
    });
    await main.call("Debugger.resume");
    if (state.result?.value === true) break;
    if (index === 7) throw Error("packaged startup context unavailable");
  }
  let welcome;
  const endpoint = await until("native workspace loaded", async () => {
    const workspace = await renderer(uiPort,"dsh-app://app/");
    if (workspace) return workspace;
    const candidate = (await endpoints(uiPort)).find(entry =>
      entry.type === "page" && /^(file:|dsh-app:\/\/shell\/).*welcome/i.test(entry.url));
    if (candidate?.webSocketDebuggerUrl && welcome !== candidate.webSocketDebuggerUrl) {
      const page = await session(candidate.webSocketDebuggerUrl);
      const clicked = await page.evaluate(`(() => {
        const login = document.getElementById('company-login');
        if (!login) return false;
        login.click();
        return true;
      })()`);
      if (clicked) welcome = candidate.webSocketDebuggerUrl;
      page.socket.close();
    }
  },140000);
  const page = await session(endpoint);
  const native = await until("native workspace responsive", async () => page.evaluate(
    updater ? "Boolean(window.dshDesktop?.updates && document.body?.children.length)"
      : "Boolean(document.body?.children.length)"
  ));
  assert.equal(native,true);
  main.socket.close();
  return { child, page, uiPort };
}
async function end() {
  const alive = () => [...children].filter(child => child.exitCode === null && child.signalCode === null);
  for (const child of alive()) child.kill("SIGTERM");
  for (const { pid } of processRows()) {
    try { process.kill(pid, "SIGTERM"); } catch (error) { if (error.code !== "ESRCH") throw error; }
  }
  await sleep(1200);
  for (const child of alive()) child.kill("SIGKILL");
  await until("isolated client stopped", () => processRows().length === 0, 15000);
}
async function pluginProof(input, homeDirectory = companyHome) {
  const profile = join(homeDirectory, "profiles","desktop");
  const selection = join(profile, "gea","installations",input.seed.core.head,"plugins","selection.json");
  return until("actual Host and renderer confirmed signed plugin suite", async () => {
    const state = await json(selection);
    if (!state.verified || state.active !== state.verified || state.booting || state.pending) return false;
    const packages = [];
    for (const {name,version} of input.seed.packages) {
      const observed = await json(join(profile,"node_modules",name,"package.json"));
      if (observed.name !== name || observed.version !== version) return false;
      packages.push({name,version});
    }
    return {selection:state.active,packages};
  }, 165000);
}
function serve(plan) {
  const names = new Map(plan.files.map(file=>[file.name,file]));
  const requests = feedRequests;
  server = createServer((req,res) => {
    const name = new URL(req.url,"http://127.0.0.1").pathname.slice(1);
    requests.push(name);
    const payload = names.get(name);
    if (!payload) { res.writeHead(404).end(); return; }
    const range = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range ?? "");
    const start = range ? Number(range[1]) : 0;
    const stop = range && range[2] ? Number(range[2]) : payload.size - 1;
    if (start > stop || stop >= payload.size) { res.writeHead(416).end(); return; }
    const headers = {"Content-Length":stop-start+1,"Accept-Ranges":"bytes","Content-Type":"application/octet-stream"};
    if (range) headers["Content-Range"] = "bytes "+start+"-"+stop+"/"+payload.size;
    res.writeHead(range ? 206 : 200, headers);
    if (req.method === "HEAD") { res.end(); return; }
    createReadStream(payload.path,{start,end:stop}).on("error",()=>res.destroy()).pipe(res);
  });
  return requests;
}
try {
  report("install-old-signed-client");
  assert.equal(await shaStream(oldDmg),oldSha256);
  await copyDmg(oldDmg);
  assert.equal(getVersion(),oldVersion);
  if (mode === "smoke") {
    await launch(undefined, { updater: false });
    const seedId = "session-" + randomUUID();
    if (runner && oldVersion.includes("20261109")) {
      bundled([seeder,"--seed-session",appRoot,home,root,seedId]);
      const before = JSON.parse(bundled([dataTool,"--home",home,"--capture",snapshot]));
      assert.equal(before.version,oldVersion);
      assert.ok(before.sessions > 0 && before.events >= 3);
      result.legacyHistoryCaptured=true;
    }
    result.window = true;
    result.status = "passed";
  } else {
    const input = await json(inputPath);
    const plan = await prepareDesktopRelease(candidateDir,input.geaSourceSha);
    assert.equal(plan.platform,"mac-arm64");
    assert.equal(plan.version,input.desktopVersion);
    const dmg = plan.files.find(({name})=>name.endsWith(".dmg"));
    const zip = plan.files.find(({name})=>name.endsWith(".zip"));
    assert.ok(dmg && zip);
    Object.assign(result,{toVersion:plan.version,sourceSha:plan.sourceSha,installerSha256:dmg.sha256,feedSha256:plan.files.at(-1).sha256});
    let staged, requests;
    if (mode === "online") {
      requests=serve(plan);
      await new Promise((yes,no)=>server.once("error",no).listen(0,"127.0.0.1",yes));
      const config = await readFile(join(resources,"app-update.yml"),"utf8");
      const old = "https://synear-gea.oss-cn-hangzhou.aliyuncs.com/client-release/electron/mac-arm64/";
      assert.ok(config.includes(old));
      const url = "http://127.0.0.1:" + server.address().port + "/";
      staged = join(root,"test-app-update.yml");
      await writeFile(staged,config.replace(old,url),{flag:"wx",mode:0o600});
    }
    report("open-old-client-and-capture-history");
    const old = await launch(staged,{ updater: mode === "online" });
    const oldPlugin = join(baselineHome,"profiles","desktop","node_modules","@cleverc2200","gea-dsh-prototype","package.json");
    const baselinePlugin = await until("old client selected the older company plugin",async () => {
      const identity=await json(oldPlugin);
      return identity.name==="@cleverc2200/gea-dsh-prototype" && identity.version;
    });
    const expectedBaseline = ["0.2.0-rc.2.20261207.2", "0.2.0-rc.2.20261207.3"].includes(oldVersion) ? "0.0.426" : "0.0.399";
    assert.equal(baselinePlugin,expectedBaseline);
    result.baselinePluginVersion=baselinePlugin;
    const seedId = "session-" + randomUUID();
    bundled([seeder,"--seed-session",appRoot,baselineHome,root,seedId]);
    const before = JSON.parse(bundled([dataTool,"--home",baselineHome,"--capture",snapshot]));
    assert.equal(before.version,oldVersion);
    assert.ok(before.sessions > 0 && before.events >= 3);
    await mkdir(join(baselineHome,"profiles/desktop/gea/approval-drafts"),{recursive:true});
    await writeFile(draft,"macOS QA draft\n",{flag:"wx",mode:0o600});
    if (mode === "overwrite") {
      report("overwrite-with-signed-candidate");
      await end();
      await copyDmg(dmg.path);
      assert.equal(getVersion(),plan.version);
      const successor=await launch();
      result.successorWindow=(await successor.page.evaluate("Boolean(document.body)"))===true;
    } else {
      report("verify-old-workspace-interactive");
      await until("normal workspace prompt fully rendered", async () => old.page.evaluate(
        "Array.from(document.querySelectorAll('textarea,[role=textbox],[contenteditable=true]')).some(x=>x.getBoundingClientRect().width>80)"
      ),75000);
      report("request-update-in-product");
      await old.page.evaluate("window.dshDesktop.updates.open().catch(()=>{}); true");
      let dialog;
      let dialogUrl;
      let clicked = false;
      const opened = await until("product updater downloaded signed candidate",async()=>{
        const endpoint = await renderer(old.uiPort,"dsh-app://shell/update-dialog.html");
        if (!endpoint) return false;
        if (dialogUrl!==endpoint) {
          dialog = await session(endpoint);
          dialogUrl = endpoint;
        }
        const status = await dialog.evaluate("window.dshUpdateDialog.status()",true);
        const button = status?.buttons?.[0] ?? "";
        updaterStates.add(JSON.stringify({button,title:status?.title,message:status?.message}));
        if (!clicked && /download|下载/i.test(button)) {
          clicked = await dialog.evaluate(`(() => {
            const primary = document.querySelector('#actions button');
            if (primary?.textContent !== ${JSON.stringify(button)}) return false;
            primary.click();
            return true;
          })()`);
        }
        return /restart|重启|重新启动/i.test(button) ? button : false;
      },210000);
      assert.ok(requests.includes(plan.feed) && requests.includes(zip.name));
      result.productUpdateDownloadVerified=true;
      report("native-install-and-restart");
      await until("actual restart confirmation click",async()=>{
        const endpoint = await renderer(old.uiPort,"dsh-app://shell/update-dialog.html");
        if (!endpoint) return false;
        if (dialogUrl!==endpoint) {
          dialog = await session(endpoint);
          dialogUrl = endpoint;
        }
        return dialog.evaluate(`(() => {
          const primary = document.querySelector('#actions button');
          if (primary?.textContent !== ${JSON.stringify(opened)}) return false;
          primary.click();
          return true;
        })()`);
      },15000);
      const successor = await until("macOS native replacement and relaunch",async()=>{
        if (!result.restartDialogDismissed && await renderer(old.uiPort,"dsh-app://shell/update-dialog.html").catch(()=>null)===undefined) result.restartDialogDismissed=true;
        if (getVersion() !== plan.version) return false;
        const rows=processRows();
        if (rows.some(row=>row.pid===old.child.pid)) return false;
        return rows.find(row=>row.pid!==old.child.pid);
      },170000);
      result.nativeRelaunch={automatic:true,newPid:successor.pid,manualSuccessorLaunch:false,flagsUnmodified:true};
      result.successorWindow=await until("auto-relaunched desktop has a real window",()=>{
        return command(windowProbe,[String(successor.pid)])==="visible";
      },65000);
    }
    report("verify-signature-plugin-load-and-user-history");
    command("/usr/bin/codesign",["--verify","--deep","--strict",app]);
    command("/usr/sbin/spctl",["--assess","--type","execute",app],{timeout:120000});
    result.signatureVerified=true;
    result.packageActivation=await pluginProof(input);
    const dataPath=join(output,mode+"-data.json");
    bundled([dataTool,"--home",companyHome,"--before",snapshot,"--output",dataPath]);
    assert.equal((await json(dataPath)).status,"passed");
    assert.equal(await readFile(draft,"utf8"),"macOS QA draft\n");
    assert.equal(await readFile(join(companyHome,draftPath),"utf8"),"macOS QA draft\n");
    result.draftPreserved=true;
    report("verify-both-workspace-warning-directories");
    const testHome = join(companyHome, "../../Synear GEA Test/DSH");
    const testWorkspace = await launch(undefined, { updater: false, workspace: "test" });
    assert.ok(await testWorkspace.page.evaluate("Boolean(document.body?.children.length)"));
    await pluginProof(input, testHome);
    assert.ok((await stat(join(companyHome, "warning"))).isDirectory());
    assert.ok((await stat(join(testHome, "warning"))).isDirectory());
    assert.notEqual(await realpath(join(companyHome, "warning")), await realpath(join(testHome, "warning")));
    result.warningDirectoriesVerified = true;
    result.status="passed";
  }
} catch (error) {
  result.failure=String(error.message).split("\n")[0].replaceAll(root,"<QA_ROOT>").replaceAll(home,"<QA_HOME>");
  if (result.successorWindow) {
    const input = await json(inputPath);
    result.relocatedProfile = await runtimeProfileEvidence(companyHome, input.seed.packages, input.seed.core.head);
    result.legacyProfile = await runtimeProfileEvidence(home, input.seed.packages, input.seed.core.head);
    try {
      const path = join(output, "failure-data.json");
      bundled([dataTool,"--home",companyHome,"--before",snapshot,"--output",path]);
      result.migrationData = await json(path);
    } catch (failure) {
      result.migrationData = { error: String(failure.stderr ?? "").match(/DESKTOP_UPDATE_[A-Z_]+/)?.[0] ?? failure.code ?? failure.name };
    }
  }
  if (typeof error.cause === "string") result.detail=error.cause.split("\n")[0].replaceAll(root,"<QA_ROOT>").replaceAll(home,"<QA_HOME>");
  result.installedVersionAtFailure=(()=>{try{return getVersion();}catch{return null;}})();
  result.oldExitStatuses=[...children].map(child=>({pid:child.pid,code:child.exitCode,signal:child.signalCode}));
  result.isolatedProcesses=processRows().map(({pid})=>pid);
  result.updateJournal=(await Promise.all((await readdir(journal).catch(()=>[])).map(async file=>
    (await readFile(join(journal,file),"utf8")).trim().split("\n").filter(Boolean).map(line=>{
      const {version,event,phase,targetVersion,failedOperation,errorCode}=JSON.parse(line);
      return {version,event,phase,targetVersion,failedOperation,errorCode};
    })
  ))).flat();
  result.nativeUpdaterLogs=(await Promise.all(["ShipIt_stderr.log","ShipIt_stdout.log"].flatMap(file=>
    ["com.cleverc2200.gea.desktop.ShipIt"].map(dir=>
      readFile(join(homedir(),"Library/Caches",dir,file),"utf8").catch(()=>"")
    )
  ))).flatMap(log=>log.split("\n").filter(Boolean)).slice(-20).map(line=>line.slice(0,280).replaceAll(root,"<QA_ROOT>"));
  result.updaterStates=[...updaterStates].slice(0,20).map(JSON.parse);
  result.requestedFiles=[...new Set(feedRequests)].slice(0,12);
  result.bundleIdentifier=(()=>{try{return command("/usr/bin/plutil",["-extract","CFBundleIdentifier","raw","-o","-",join(contents,"Info.plist")]);}catch{return null;}})();
  const lines=(await Promise.all(appLogs.map(path=>readFile(path,"utf8").catch(()=>""))))
    .join("\n").split("\n").filter(line=>!/token|authorization|cookie|Debugger|commit|staging user/i.test(line));
  const safeLine = line => line.slice(0,630).replaceAll(root,"<QA_ROOT>").replaceAll(home,"<QA_HOME>");
  result.updaterMessages=lines.filter(line=>/update|ShipIt|signature|notariz|fatal|Error:|web-boot/i.test(line))
    .filter(line=>!/import failed: client-modules/.test(line)).slice(-24).map(safeLine);
  result.clientDependencyFailure=lines.filter(line=>line.includes("could not load") && !line.includes("not loaded because dependency")).slice(0,6).map(safeLine);
  process.exitCode=1;
} finally {
  result.stages=stages;
  console.log(JSON.stringify(result));
  if (output) await writeFile(join(output,mode+"-result.json"),JSON.stringify(result,null,2)+"\n");
  for (const socket of sockets) socket.close();
  server?.closeAllConnections();
  server?.close();
  await end().catch(()=>{});
  process.exit(process.exitCode ?? 0);
}
