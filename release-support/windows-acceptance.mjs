import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { createHash, randomUUID, X509Certificate } from "node:crypto";
import { runtimeProfileEvidence } from "./runtime-profile-evidence.mjs";
import { createReadStream } from "node:fs";
import { mkdir, mkdtemp, readFile, readdir, realpath, stat, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { createServer as createSocket } from "node:net";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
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
    await ctx.plugin(Persistence, { root: join(home, "sessions"), compression: "zstd" });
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
            content: [{ type: "text", text: "Windows desktop upgrade fixture" }],
          },
        },
        { type: "turn/end", seq: 2, time: 1003, data: { turn: 1, reason: { kind: "completed" } } },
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

assert.equal(process.platform, "win32");
const [mode, baseline, targetDirectory, inputPath, outputDirectory] = process.argv.slice(2);
assert.ok(["first-install", "overwrite", "retry", "online", "shortcut"].includes(mode));
assert.equal(process.env.GITHUB_ACTIONS, "true");
const me = fileURLToPath(import.meta.url);
const output = resolve(outputDirectory);
const root = await realpath(await mkdtemp(join(tmpdir(), "gea-qa-")));
const install = join(root, "app");
const home = join(await realpath(homedir()), ".dsh");
const companyHome = join(process.env.APPDATA, "Synear GEA", "DSH");
const draftPath = "profiles/desktop/gea/approval-drafts/qa-legacy-draft.txt";
const journal = join(root, "journal");
const executable = join(install, "GEA Desktop.exe");
const resources = join(install, "resources");
const snapshot = join(root, "old-data.json");
const dataTool = fileURLToPath(new URL("../scripts/desktop-update-data.mjs", import.meta.url));
const ps = join(root, "probe.ps1");
const session = "session-" + randomUUID();
const plan = JSON.parse(await readFile(inputPath, "utf8"));
assert.notEqual(plan.version, plan.baseline.version);
const baselineHome = plan.baseline.version === "0.2.0-rc.2.20261207.2" ? companyHome : home;
const result = {
  mode,
  status: "failed",
  from: mode === "first-install" ? null : plan.baseline.version,
  to: plan.version,
  sourceSha: plan.sourceSha,
  installerSha256: plan.installer.sha256,
  feedSha256: plan.feed.sha256,
};
const environment = Object.fromEntries(
  Object.entries(process.env).filter(
    ([name]) => !/KEY|SECRET|TOKEN|PASSWORD|^NODE_OPTIONS$|^ELECTRON_RUN_AS_NODE$/iu.test(name),
  ),
);
Object.assign(environment, { DSH_DESKTOP_UPDATE_JOURNAL_DIR: journal, TEMP: root, TMP: root });
delete environment.DSH_HOME;
delete environment.GEA_WARNING_HOME;
await mkdir(output, { recursive: true });
await mkdir(home);
const certificate = fileURLToPath(new URL("../desktop/build/codesign-certum.cer", import.meta.url));
const installer = join(targetDirectory, plan.installer.name);
const { certumWindowsUpdateUrl } = plan;
const installerWatchers = new Map();
const installerExitStatuses = new Map();
let updaterCache;
async function powershell(source, args = [], timeout = 30000) {
  await writeFile(
    ps,
    `$ErrorActionPreference='Stop'\n$env:PSModulePath=Join-Path $PSHOME 'Modules'\n[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false)\n& {\n${source}\n} @args`,
  );
  return execFileSync(
    "powershell.exe",
    ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", ps, ...args],
    { env: environment, encoding: "utf8", timeout, windowsHide: true },
  ).trim();
}
async function processRows() {
  return JSON.parse(
    await powershell(
      `param([string]$Executable)
$paths=Get-CimInstance Win32_Process
$ids=@($paths | Where-Object {$_.ExecutablePath -eq $Executable} | Select-Object -ExpandProperty ProcessId)
ConvertTo-Json -InputObject @($paths | Where-Object { $_.ProcessId -in $ids -or $_.ParentProcessId -in $ids } | Select-Object ProcessId,ParentProcessId,ExecutablePath,CreationDate,@{Name='updated';Expression={$_.CommandLine -match '(?:^|\\s)--updated(?:\\s|$)'}},@{Name='host';Expression={$_.CommandLine -match 'dsh-desktop-host[\\\\/]lib[\\\\/]index.js'}}) -Compress`,
      [executable],
    ),
  );
}
async function handoffProcesses() {
  return JSON.parse(
    await powershell(
      String.raw`param([string]$Executable,[string]$Installer)
$paths=Get-CimInstance Win32_Process
ConvertTo-Json -InputObject @($paths | Where-Object {
  $_.ExecutablePath -eq $Executable -or $_.Name -eq $Installer -or
  $_.Name -eq 'GEA Desktop.exe' -or $_.Name -eq 'elevate.exe' -or
  ($_.Name -eq 'powershell.exe' -and $_.CommandLine -match 'gea-installer-recovery[.]ps1')
} | Select-Object ProcessId,ParentProcessId,Name,CreationDate,
  @{Name='AtExpectedPath';Expression={$_.ExecutablePath -eq $Executable}},
  @{Name='Updated';Expression={$_.CommandLine -match '(?:^|\s)"?--updated"?(?:\s|$)'}},
  @{Name='ForceRun';Expression={$_.CommandLine -match '(?:^|\s)"?--force-run"?(?:\s|$)'}},
  @{Name='RecoveryWatch';Expression={$_.CommandLine -match 'gea-installer-recovery[.]ps1'}},
  @{Name='RecoveryReady';Expression={
    if ($_.CommandLine -match '(?:^|\s)-Ready\s+"([^"]+)"') { Test-Path -LiteralPath $Matches[1] }
    else { $false }
  }},
  @{Name='WindowTitle';Expression={(Get-Process -Id $_.ProcessId -ErrorAction SilentlyContinue).MainWindowTitle}}) -Compress`,
      [executable, plan.installer.name],
    ),
  );
}
function watchInstaller(pid) {
  if (installerWatchers.has(pid)) return;
  const watcher = spawn(
    "powershell.exe",
    [
      "-NoProfile",
      "-NonInteractive",
      "-ExecutionPolicy",
      "Bypass",
      "-File",
      fileURLToPath(new URL("./installer-exit.ps1", import.meta.url)),
      String(pid),
    ],
    { env: environment, windowsHide: true, stdio: ["ignore", "pipe", "ignore"] },
  );
  const chunks = [];
  watcher.stdout.on("data", (chunk) => chunks.push(chunk));
  installerWatchers.set(
    pid,
    new Promise((done) => {
      watcher.once("error", () => done(null));
      watcher.once("close", (status) => {
        const text = Buffer.concat(chunks).toString("utf8").trim();
        const exit = status === 0 && /^-?[0-9]+$/.test(text) ? { pid, status: Number(text) } : null;
        if (exit) installerExitStatuses.set(pid, exit.status);
        done(exit);
      });
    }),
  );
}
async function installerDiagnostics() {
  const dismiss = [];
  const directory = updaterCache && join(updaterCache, "installer-logs");
  for (const name of directory ? await readdir(directory).catch(() => []) : []) {
    if (!name.endsWith(".log")) continue;
    const text = await readFile(join(directory, name), "utf8");
    dismiss.push({
      name,
      text: text.slice(-7000).replaceAll(root, "<QA_ROOT>").replaceAll(home, "<QA_HOME>"),
    });
  }
  const registry = JSON.parse(
    await powershell(
      String.raw`param([string]$Install)
$roots = @('HKCU:\Software','HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall')
$rows = @(foreach ($root in $roots) {
  Get-ChildItem -LiteralPath $root -ErrorAction SilentlyContinue | ForEach-Object {
    $item = Get-ItemProperty -LiteralPath $_.PSPath -ErrorAction SilentlyContinue
    if ($item.InstallLocation -eq $Install -or
      ($item.GeaPendingDirectoryRollback -and $item.GeaPendingDirectoryRollback.StartsWith($Install + '.old-'))) {
      [pscustomobject]@{
        matchesInstall = $item.InstallLocation -eq $Install
        hasRollback = [bool]$item.GeaPendingDirectoryRollback
        displayVersion = $item.DisplayVersion
      }
    }
  }
})
ConvertTo-Json -InputObject $rows -Compress`,
      [install],
    ),
  );
  return {
    reports: dismiss,
    registry,
    directories: (await readdir(root)).filter((name) => /^app(?:[.]|$)/.test(name)),
  };
}
async function records() {
  const entries = await readdir(journal).catch(() => []);
  return (
    await Promise.all(
      entries.map(async (name) =>
        (await readFile(join(journal, name), "utf8")).split("\n").filter(Boolean).map(JSON.parse),
      ),
    )
  ).flat();
}
async function until(label, read, timeout = 120000, interval = 500) {
  const start = Date.now();
  while (Date.now() - start < timeout) {
    const value = await read();
    if (value) return value;
    await sleep(interval);
  }
  throw Error(`WINDOWS_RELEASE_QA_TIMEOUT ${label}`);
}
async function digest(path, algorithm = "sha256", encoding = "hex") {
  const hash = createHash(algorithm);
  for await (const part of createReadStream(path)) hash.update(part);
  return hash.digest(encoding);
}
async function signature(path, certificate) {
  const thumbprint = new X509Certificate(await readFile(certificate)).fingerprint.replaceAll(
    ":",
    "",
  );
  const actual = await powershell(
    `param([string]$File,[string]$Thumbprint)
$s=Get-AuthenticodeSignature -LiteralPath $File
if($s.Status -ne 'Valid' -or $s.SignerCertificate.Thumbprint -ne $Thumbprint -or !$s.TimeStamperCertificate){throw 'WINDOWS_RELEASE_QA_INVALID_SIGNATURE'}
$s.SignerCertificate.Thumbprint`,
    [path, thumbprint],
  );
  assert.equal(actual, thumbprint);
  return actual;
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
async function endApplication() {
  await powershell(
    `param([string]$Executable)
Get-CimInstance Win32_Process | Where-Object {$_.ExecutablePath -eq $Executable} | ForEach-Object {& taskkill.exe /PID $_.ProcessId /T /F | Out-Null}`,
    [executable],
  );
  await until("isolated application stopped", async () => !(await processRows()).length, 30000);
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
      const timer = setTimeout(() => reject(Error("WINDOWS_RELEASE_QA_CDP_TIMEOUT")), 12000);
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
          reject(Error("WINDOWS_RELEASE_QA_CDP_ERROR"));
        },
        { once: true },
      );
      ws.addEventListener("message", (event) => {
        const message = JSON.parse(event.data);
        if (message.id !== 1) return;
        clearTimeout(timer);
        if (message.error || message.result.exceptionDetails)
          reject(Error("WINDOWS_RELEASE_QA_RENDERER_EVALUATION_FAILED"));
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
async function launchShortcut(name, args) {
  const argumentsText = args.join(" ");
  const receipt = JSON.parse(await powershell(
    String.raw`param([string]$Executable,[string]$ShortcutPath,[string]$EncodedArguments)
$shortcutArguments=[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($EncodedArguments))
if (-not $shortcutArguments.Contains('--gea-workspace=test')) { throw 'GEA_SHORTCUT_FIXTURE_ARGUMENT_REQUIRED' }
$shell=New-Object -ComObject WScript.Shell
$directories=@(
  [Environment]::GetFolderPath('Desktop'),
  [Environment]::GetFolderPath('CommonDesktopDirectory'),
  [Environment]::GetFolderPath('Programs'),
  [Environment]::GetFolderPath('CommonPrograms')
) | Where-Object { $_ -and (Test-Path -LiteralPath $_) }
$installed=@($directories | Select-Object -Unique | ForEach-Object {
  Get-ChildItem -LiteralPath $_ -Filter '*.lnk' -File -Recurse -ErrorAction SilentlyContinue
} | Where-Object { $shell.CreateShortcut($_.FullName).TargetPath -eq $Executable }) | Select-Object -First 1
if ($installed) { Copy-Item -LiteralPath $installed.FullName -Destination $ShortcutPath }
$shortcut=$shell.CreateShortcut($ShortcutPath)
$shortcut.TargetPath=$Executable
$shortcut.WorkingDirectory=Split-Path -Parent $Executable
$shortcut.Arguments=$shortcutArguments
$shortcut.Save()
$verified=$shell.CreateShortcut($ShortcutPath)
if ($verified.TargetPath -ne $Executable -or $verified.Arguments -cne $shortcutArguments) { throw 'GEA_SHORTCUT_SAVE_MISMATCH' }
$client=Start-Process -FilePath $ShortcutPath -PassThru
if (-not $client.Id) { throw 'GEA_SHORTCUT_NO_PROCESS' }
ConvertTo-Json -Compress @{pid=$client.Id;arguments=$verified.Arguments;copiedInstalledShortcut=($null -ne $installed)}
`,
    [executable, join(root, name + ".lnk"), Buffer.from(argumentsText).toString("base64")],
  ));
  assert.equal(receipt.arguments, argumentsText, "WINDOWS_SHORTCUT_ARGUMENTS_CHANGED");
  return receipt;
}
async function openWorkspace({ updater = true, workspace = "production", shortcut = false } = {}) {
  const port = await freePort();
  const args = [
    ...(workspace === "test" ? ["--gea-workspace=test"] : []),
    `--remote-debugging-port=${port}`,
    "--remote-debugging-address=127.0.0.1",
  ];
  const launch = shortcut ? await launchShortcut("Synear GEA Test renderer", args) : undefined;
  const child = launch ?? spawn(executable, args, { env: environment, stdio: "ignore" });
  await until(
    "workspace or welcome available",
    async () => {
      if (child.exitCode != null) throw Error(`WINDOWS_RELEASE_QA_DESKTOP_EXIT_${child.exitCode}`);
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
  if (updater)
    await until("official updater entry", () =>
      evaluate(page, "Boolean(window.dshDesktop?.updates?.open)").catch(() => false),
    );
  await until("started real desktop host", async () =>
    (await processRows()).some((row) => row.host && row.ParentProcessId === child.pid),
  );
  return { port, page, launch, pid: child.pid };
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
    requests.push(key);
    response.writeHead(match ? 206 : 200, {
      "Content-Length": end - start + 1,
      "Accept-Ranges": "bytes",
      ...(match ? { "Content-Range": `bytes ${start}-${end}/${size}` } : {}),
      "Cache-Control": "no-store",
    });
    if (request.method === "HEAD") response.end();
    else await pipeline(createReadStream(path, { start, end }), response);
  } catch {
    response.destroy();
  }
});

const profile = join(companyHome, "profiles", "desktop");
const store = join(profile, "gea", "installations", plan.coreSha, "plugins");
const selectionFile = join(store, "selection.json");
const bootstrapReceipt = join(profile, "gea", "bootstrap", "receipt.json");
const appRoot = join(resources, "app.asar");
const json = async (path) => JSON.parse(await readFile(path, "utf8"));
const exist = async (path) =>
  stat(path).then(
    () => true,
    (error) => {
      if (error.code === "ENOENT") return false;
      throw error;
    },
  );

async function installPackage(path, version, expectedCertificate = certificate) {
  const completed = spawnSync(path, ["/S", "/D=" + install], {
    timeout: 180000,
    windowsHide: true,
    env: environment,
    stdio: "ignore",
  });
  assert.equal(completed.status, 0, completed.error?.message);
  assert.equal(readVersion(), version);
  if (expectedCertificate) await signature(executable, expectedCertificate);
}
async function loadProof() {
  const observed = await until(
    "Host and renderer confirm the installed plugin set",
    async () => {
      const state = await json(selectionFile).catch((error) => {
        if (error.code === "ENOENT") return null;
        throw error;
      });
      if (
        !state ||
        state.booting ||
        state.pending ||
        !state.verified ||
        state.active !== state.verified
      )
        return false;
      const installed = await Promise.all(
        plan.packages.map(async ({ name, version }) => {
          const loaded = await json(join(profile, "node_modules", name, "package.json"));
          return loaded.name === name && loaded.version === version ? { name, version } : null;
        }),
      );
      return installed.every(Boolean) ? { selection: state.active, packages: installed } : false;
    },
    145000,
  );
  result.packageActivation = observed;
  return observed;
}
async function seedAndSnapshot() {
  bundled([me, "--seed-session", appRoot, baselineHome, root, session]);
  const before = JSON.parse(bundled([dataTool, "--home", baselineHome, "--capture", snapshot]));
  assert.equal(before.version, plan.baseline.version);
  assert.ok(before.sessions > 0 && before.events >= 3);
  await mkdir(join(baselineHome, "profiles/desktop/gea/approval-drafts"), { recursive: true });
  await writeFile(join(baselineHome, draftPath), "isolated update draft\n", { flag: "wx" });
}
async function dataProof() {
  const path = join(output, mode + "-data.json");
  bundled([dataTool, "--home", companyHome, "--before", snapshot, "--output", path]);
  result.data = await json(path);
  assert.equal(result.data.toVersion, plan.version);
  assert.equal(await readFile(join(baselineHome, draftPath), "utf8"), "isolated update draft\n");
  assert.equal(await readFile(join(companyHome, draftPath), "utf8"), "isolated update draft\n");
  result.draftPreserved = true;
}
async function initParser() {
  const code =
    "const YAML=require(require('node:module').createRequire(process.argv[1]).resolve('yaml')); console.log(JSON.stringify(YAML.parse(require('fs').readFileSync(process.argv[2],'utf8'))));";
  const path = join(resources, "app-update.yml");
  const original = await readFile(path, "utf8");
  const configuration = JSON.parse(bundled(["-e", code, join(appRoot, "dsh/package.json"), path]));
  assert.equal(configuration.url, certumWindowsUpdateUrl);
  assert.equal(configuration.provider, "generic");
  assert.equal(configuration.channel, "nightly");
  assert.equal(configuration.useMultipleRangeRequest, false);
  assert.ok(configuration.publisherName);
  assert.match(configuration.updaterCacheDirName, /^[\w@.-]+$/);
  updaterCache = join(environment.LOCALAPPDATA, configuration.updaterCacheDirName);
  return original;
}
async function runOnlineUpdate() {
  const originalConfig = await initParser();
  await new Promise((ready, reject) => server.once("error", reject).listen(0, "127.0.0.1", ready));
  const url = "http://127.0.0.1:" + server.address().port + "/";
  serve.set("/nightly.yml", join(targetDirectory, "nightly.yml"));
  serve.set("/" + plan.installer.name, installer);
  serve.set(
    "/" + plan.installer.name + ".blockmap",
    join(targetDirectory, plan.installer.name + ".blockmap"),
  );
  await writeFile(
    join(resources, "app-update.yml"),
    originalConfig.replace(certumWindowsUpdateUrl, url),
  );
  const workspace = await openWorkspace();
  result.baselineWindow = true;
  await seedAndSnapshot();
  const oldRows = await processRows();
  await evaluate(workspace.page, "window.dshDesktop.updates.open().catch(()=>{}); true");
  const dialog = await until(
    "candidate downloaded in the actual updater dialog",
    async () => {
      const states = await records();
      const failed = states.find(
        (row) => row.phase === "error" && row.version === plan.baseline.version,
      );
      assert.ok(!failed, "UPDATE_ERROR_" + failed?.errorCode);
      const page = await target(workspace.port, "dsh-app://shell/update-dialog.html");
      if (!page) return false;
      const state = await evaluate(page, "window.dshUpdateDialog.status()");
      const button = state?.buttons?.[0];
      if (/download|下载/i.test(button) && !states.some((row) => row.phase === "downloading"))
        await evaluate(page, "document.querySelector('#actions button').click(); true");
      return states.some((row) => row.phase === "ready" && row.targetVersion === plan.version) &&
        /restart|重启|重新启动/i.test(button)
        ? page
        : false;
    },
    300000,
  );
  assert.ok(requests.includes("/nightly.yml") && requests.includes("/" + plan.installer.name));
  result.productUpdateDownloadVerified = true;
  result.handoffProcessSnapshots = [];
  const handoffStarted = Date.now();
  await evaluate(
    dialog,
    "setTimeout(()=>document.querySelector('#actions button').click(),250); true",
  );
  const successor = await until(
    "native updater replaces and relaunched the application",
    async () => {
      const rows = await processRows();
      const relevant = await handoffProcesses();
      for (const row of relevant)
        if (row.Name === plan.installer.name) watchInstaller(row.ProcessId);
      const last = result.handoffProcessSnapshots.at(-1);
      const directories = (await readdir(root)).filter((name) => /^app(?:[.]|$)/.test(name));
      if (
        JSON.stringify([last?.processes, last?.directories]) !==
        JSON.stringify([relevant, directories])
      )
        result.handoffProcessSnapshots.push({
          elapsedMs: Date.now() - handoffStarted,
          processes: relevant,
          oldPids: oldRows
            .filter((old) =>
              rows.some(
                (row) => old.ProcessId === row.ProcessId && old.CreationDate === row.CreationDate,
              ),
            )
            .map((old) => old.ProcessId),
          directories,
        });
      if (
        oldRows.some((old) =>
          rows.some(
            (row) => old.ProcessId === row.ProcessId && old.CreationDate === row.CreationDate,
          ),
        )
      )
        return false;
      const failed = [...installerExitStatuses.values()].find((status) => status !== 0);
      if (failed !== undefined) throw Error("WINDOWS_RELEASE_QA_INSTALLER_EXIT_" + failed);
      return rows.find((row) => row.ExecutablePath === executable && row.updated);
    },
    180000,
  );
  assert.equal(readVersion(), plan.version);
  result.recoveryReadyWhileStaging = result.handoffProcessSnapshots.some(
    (snapshot) => snapshot.directories.some((directory) => directory.startsWith("app.new-")) &&
      snapshot.processes.some((row) => row.RecoveryWatch && row.RecoveryReady),
  );
  assert.equal(result.recoveryReadyWhileStaging, true, "WINDOWS_DIRECTORY_RECOVERY_DID_NOT_START_DURING_STAGING");
  result.nativeRelaunch = { pid: successor.ProcessId, updatedFlag: true };
  await until("new Host process", async () =>
    (await processRows()).find((row) => row.host && row.ParentProcessId === successor.ProcessId),
  );
  await until("new desktop window", async () =>
    (
      await powershell(
        "param([int]$ClientPid); $app=Get-Process -Id $ClientPid; if($app.MainWindowHandle -ne 0){$app.MainWindowTitle}",
        [String(successor.ProcessId)],
      )
    ).match(/GEA|DeepSeek/iu),
  );
  result.successorSignature = await signature(executable, certificate);
  result.successorWindow = true;
  await initParser();
  await loadProof();
  await dataProof();
  await verifyWindowsShortcut(successor.ProcessId);
}
async function verifyWindowsShortcut(formalPid) {
  const testHome = join(process.env.APPDATA, "Synear GEA Test", "DSH");
  const directArgs = ["--gea-workspace=test"];
  const exact = await launchShortcut("Synear GEA Test", directArgs);
  result.shortcut = { exactArgs: exact.arguments, copiedInstalledShortcut: exact.copiedInstalledShortcut };
  const actual = await until("the exact Windows shortcut passed test mode and opened a window", async () => {
    const found = await powershell(
      String.raw`param([int]$ClientPid,[string]$Executable)
$application=Get-Process -Id $ClientPid -ErrorAction SilentlyContinue
$row=Get-CimInstance Win32_Process -Filter "ProcessId=$ClientPid"
if ($application -and $application.MainWindowHandle -ne 0 -and $row.ExecutablePath -eq $Executable) {
  ConvertTo-Json -Compress @{ forwarded=($row.CommandLine -match '(?:^|\s)"?--gea-workspace=test"?(?:\s|$)');title=$application.MainWindowTitle }
}
`,
      [String(exact.pid), executable],
    );
    return found && JSON.parse(found);
  }, 65000);
  Object.assign(result.shortcut, actual, { formalWindowStaysOpen: (await processRows()).some(
    row => row.ProcessId === formalPid,
  ) });
  assert.equal(actual.forwarded, true, "WINDOWS_SHORTCUT_TEST_ARGUMENT_NOT_FORWARDED");
  assert.equal(result.shortcut.formalWindowStaysOpen, true);
  await powershell("param([int]$ClientPid); Stop-Process -Id $ClientPid", [String(exact.pid)]);
  await until("unmodified shortcut probe stopped", async () =>
    !(await processRows()).some(row => row.ProcessId === exact.pid),
  );
  const testWindow = await openWorkspace({ updater: false, workspace: "test", shortcut: true });
  result.shortcut.renderer = await until("the test login receives the actual GEA environment", async () =>
    evaluate(testWindow.page, `(async () => {
      const response = await fetch('/api/gea-proof/status', {method: 'POST', headers: {'content-type': 'application/json'}, body: '{}'});
      const result = await response.json();
      const value = result.value;
      return result.ok && { environment: value.environment, environments: value.environments, authenticated: value.authenticated };
    })()`).catch(() => false),
  );
  assert.equal(result.shortcut.renderer.environment, "test");
  assert.deepEqual(result.shortcut.renderer.environments, ["test"]);
  result.shortcut.loginChoices = await until("the actual login dialog displays the test environment", async () =>
    evaluate(testWindow.page, `(() => {
      const dialog = document.querySelector('.gea-environments');
      if (!dialog) {
        const menu = document.querySelector('.gea-account-menu');
        if (!menu) document.querySelector('.gea-account-launcher[aria-expanded="false"]')?.click();
        else [...menu.querySelectorAll('button[role="menuitem"]')].find((item) =>
          /^(登录 GEA|Sign in to GEA)$/.test(item.textContent.trim()) && !item.disabled
        )?.click();
        return false;
      }
      const choices = [...dialog.querySelectorAll('input[name="gea-login-environment"]')];
      if (!choices.length || !dialog.getClientRects().length) return false;
      return choices.map((item) => ({ value: item.value, checked: item.checked, label: item.parentElement.textContent.trim() }));
    })()`),
  );
  assert.deepEqual(result.shortcut.loginChoices.map(({ value, checked }) => ({ value, checked })), [
    { value: "test", checked: true },
  ]);
  await until("test workspace verifies its loaded plugins", async () => {
    const evidence = await runtimeProfileEvidence(testHome, plan.packages, plan.coreSha);
    const state = evidence.selection;
    return state.verified && state.active === state.verified &&
      evidence.installed.every(({ expected, observed }) => expected === observed);
  });
  assert.ok((await stat(join(companyHome, "warning"))).isDirectory());
  assert.ok((await stat(join(testHome, "warning"))).isDirectory());
  assert.notEqual(await realpath(join(companyHome, "warning")), await realpath(join(testHome, "warning")));
  result.warningDirectoriesVerified = true;
}
async function reproduceFailedMemoryAddition() {
  const unavailable = "http://127.0.0.1:1";
  const run = spawnSync(executable, [
    "--expose-internals", join(appRoot, "company-bootstrap.mjs"), appRoot,
    join(resources, "runtime"), join(resources, "company-seed"),
  ], {
    env: {
      ...Object.fromEntries(Object.entries(environment).filter(([key]) => !/proxy/i.test(key))),
      ELECTRON_RUN_AS_NODE: "1",
      npm_config_https_proxy: unavailable,
      npm_config_proxy: unavailable,
      HTTPS_PROXY: unavailable,
      HTTP_PROXY: unavailable,
      NODE_USE_ENV_PROXY: "1",
    },
    encoding: "utf8",
    windowsHide: true,
    timeout: 100000,
  });
  assert.notEqual(run.status, 0, "BASELINE_MEMORY_ADDITION_MUST_FAIL");
  const original = await readFile(bootstrapReceipt, "utf8");
  const receipt = JSON.parse(original);
  assert.equal(receipt.status, "failed");
  assert.match(receipt.diagnostic, /^GEA_COMPANY_INSTALL_FAILED: /);
  const log = receipt.diagnostic.slice("GEA_COMPANY_INSTALL_FAILED: ".length);
  const output = await readFile(log, "utf8");
  const offlineCode = "ERR_PNPM_NO_OFFLINE_TARBALL";
  const networkCode = "ERR_PNPM_MINIMUM_RELEASE_AGE_VIOLATION";
  const diagnosed = output.includes(offlineCode) ? offlineCode :
    output.includes(networkCode) && output.includes("fetch failed") ? networkCode : null;
  assert.ok(diagnosed, `UNEXPECTED_LEGACY_FAILURE: ${output.match(/ERR_PNPM_[A-Z_]+/g)?.at(-1) ?? "none"}`);
  result.previousFailure = diagnosed;
  assert.equal(JSON.parse(await readFile(join(profile, "node_modules/@cleverc2200/gea-dsh-prototype/package.json"))).version, "0.0.198");
  return original;
}
try {
  assert.equal(await digest(installer), plan.installer.sha256);
  assert.equal(await digest(join(targetDirectory, "nightly.yml")), plan.feed.sha256);
  assert.equal(
    await digest(join(targetDirectory, plan.installer.name + ".blockmap")),
    plan.blockmap.sha256,
  );
  result.installerSigner = await signature(installer, certificate);
  if (mode === "shortcut") {
    await installPackage(installer, plan.version);
    const formal = await openWorkspace({ updater: false });
    result.successorWindow = true;
    await loadProof();
    await verifyWindowsShortcut(formal.pid);
  } else if (mode === "first-install") {
    await installPackage(installer, plan.version);
    const marker = join(home, "qa-draft.txt");
    await writeFile(marker, "first-install interrupted user draft", { flag: "wx" });
    const child = spawn(executable, [], { env: environment, stdio: "ignore" });
    const interrupted = await until(
      "real first boot writes an unfinished install",
      async () => {
        assert.equal(child.exitCode, null);
        const receipt = await json(bootstrapReceipt).catch((error) => {
          if (error.code === "ENOENT") return null;
          throw error;
        });
        if (receipt?.status === "installing")
          return { type: "bootstrap", packages: receipt.packages };
        if (await exist(join(store, "prepare.lock"))) {
          const row = await json(join(store, "prepare.lock")).catch(() => null);
          if (row?.stage?.startsWith("baseline-"))
            return { type: "initialization", stage: row.stage };
        }
        return false;
      },
      145000,
      60,
    );
    execFileSync("taskkill.exe", ["/PID", String(child.pid), "/T", "/F"], { stdio: "ignore" });
    await endApplication();
    assert.ok(
      (await exist(join(store, "prepare.lock"))) ||
        (await json(bootstrapReceipt).catch(() => null))?.status === "installing",
    );
    result.interrupted = interrupted;
    await openWorkspace();
    await loadProof();
    assert.equal(await readFile(marker, "utf8"), "first-install interrupted user draft");
    assert.equal((await json(bootstrapReceipt)).status, "installed");
  } else {
    assert.equal(await digest(baseline), plan.baseline.sha256);
    if (mode === "online") {
      await signature(baseline, certificate);
      await installPackage(baseline, plan.baseline.version);
      await runOnlineUpdate();
    } else {
      await installPackage(baseline, plan.baseline.version, null);
      await openWorkspace({ updater: false });
      await seedAndSnapshot();
      await endApplication();
      const oldPackage = await json(join(profile, "node_modules/@cleverc2200/gea-dsh-prototype/package.json"));
      assert.equal(oldPackage.version, "0.0.198");
      assert.equal(await exist(join(profile, "node_modules/@cleverc2200/dsh-personal-memory/package.json")), false);
      result.before = { gea: oldPackage.version, memoryAbsent: true };
      let earlierFailure;
      if (mode === "retry") {
        const released = process.env.GEA_RELEASED_INSTALLER;
        assert.equal(await digest(released), plan.failedUpgrade.sha256);
        await signature(released, certificate);
        await installPackage(released, plan.failedUpgrade.version);
        earlierFailure = await reproduceFailedMemoryAddition();
      }
      await installPackage(installer, plan.version);
      await openWorkspace();
      await loadProof();
      await dataProof();
      if (earlierFailure) {
        const parent = join(bootstrapReceipt, "..");
        const backups = (await readdir(parent)).filter(name => name.startsWith("receipt.before-recovery-"));
        const snapshots = await Promise.all(backups.map(name => readFile(join(parent, name), "utf8")));
        assert.ok(snapshots.includes(earlierFailure));
        result.failureRecordPreserved = true;
      }
    }
  }
  result.status = "passed";
} catch (error) {
  if (result.successorWindow) {
    result.relocatedProfile = await runtimeProfileEvidence(companyHome, plan.packages, plan.coreSha);
    result.legacyProfile = await runtimeProfileEvidence(home, plan.packages, plan.coreSha);
    try {
      const path = join(output, "failure-data.json");
      bundled([dataTool,"--home",companyHome,"--before",snapshot,"--output",path]);
      result.migrationData = await json(path);
    } catch (failure) {
      result.migrationData = { error: String(failure.stderr ?? "").match(/DESKTOP_UPDATE_[A-Z_]+/)?.[0] ?? failure.code ?? failure.name };
    }
  }
  result.failure = String(error.message)
    .split("\n")[0]
    .replaceAll(root, "<QA_ROOT>")
    .replaceAll(home, "<QA_HOME>");
  if (result.successorWindow) {
    try {
      const parsed = JSON.parse(await powershell(
        String.raw`param([string]$Executable)
ConvertTo-Json -Compress -InputObject @(Get-CimInstance Win32_Process | Where-Object {$_.ExecutablePath -eq $Executable} | ForEach-Object {
  @{ testArgument=($_.CommandLine -match '(?:^|\s)"?--gea-workspace=test"?(?:\s|$)');title=(Get-Process -Id $_.ProcessId -ErrorAction SilentlyContinue).MainWindowTitle }
})
`,
        [executable],
      ));
      result.shortcutFailureWindows = parsed.filter(row => row.title);
    } catch {}
  }
  try {
    result.installedVersionAtFailure = readVersion();
  } catch {
    result.installedVersionAtFailure = null;
  }
  result.installerExits = await Promise.race([
    Promise.all(installerWatchers.values()),
    sleep(3000).then(() => []),
  ]);
  result.installerDiagnostics = await installerDiagnostics();
  result.updateEvents = (await records().catch(() => [])).map(
    ({ version, event, phase, targetVersion, failedOperation, errorCode }) => ({
      version,
      event,
      phase,
      targetVersion,
      failedOperation,
      errorCode,
    }),
  );
  throw error;
} finally {
  server.closeAllConnections();
  server.close();
  await writeFile(join(output, mode + "-result.json"), JSON.stringify(result, null, 2));
  await endApplication().catch(() => {});
}
