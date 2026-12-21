const net = require("node:net");

function installationReadiness(app, version, pipePath, lifetime) {
  const nonce = process.env.GEA_INSTALL_READINESS;
  if (!nonce) return;
  if (!/^[a-f0-9]{32}$/.test(nonce)) throw Error("GEA_INSTALL_READINESS_INVALID");
  let pageReady = false;
  let primary;
  let confirmed = false;
  let committed = false;
  pipePath ??= "\\\\.\\pipe\\SynearGEAReady-" + nonce;
  let supervised = Boolean(lifetime);
  let lost = false;
  let log;
  const fs = require("node:fs");
  if (process.platform === "win32" && !lifetime) {
    try {
      log = fs.openSync(
        require("node:path").join(
          require("node:os").tmpdir(),
          "Synear-GEA-ready-" + process.pid + ".log",
        ),
        "wx",
      );
    } catch {}
  }
  const record = (stage) => {
    if (log === undefined) return;
    try {
      fs.writeSync(log, Date.now() + " " + stage + "\n");
    } catch {}
  };
  const closeLog = () => {
    if (log === undefined) return;
    try {
      fs.closeSync(log);
    } catch {}
    log = undefined;
  };
  record("startup");
  const parentLost = () => {
    if (committed || lost) return;
    lost = true;
    record("parent-lost");
    app.quit();
  };
  if (!lifetime) {
    lifetime = net.createConnection(pipePath + "-parent");
    const expected = "parent-" + process.ppid + "\n";
    let proof = "";
    lifetime.on("data", (chunk) => {
      proof += chunk;
      if (!expected.startsWith(proof)) return lifetime.destroy();
      if (proof === expected) {
        supervised = true;
        record("parent-confirmed");
      }
    });
  }
  lifetime.on("close", parentLost);
  lifetime.on("end", parentLost);
  lifetime.on("error", parentLost);
  lifetime.resume();
  const server = net.createServer((socket) => {
    socket.on("error", () => socket.destroy());
    socket.setTimeout(5000, () => socket.destroy());
    let body = "";
    socket.on("data", (data) => {
      body += data;
      if (body.length > 1024) return socket.destroy();
      if (!body.endsWith("\n")) return;
      const [command, token] = body.trim().split("|");
      if (token !== nonce) return socket.destroy();
      const ready = supervised && !lost && pageReady && confirmed;
      if (command === "status") socket.end((ready ? "ready|" + version : "starting") + "\n");
      else if (command === "stop") {
        record("stop");
        socket.end("stop\n", () => app.quit());
      } else if (command === "commit" && ready) {
        committed = true;
        record("commit");
        closeLog();
        lifetime.destroy();
        delete process.env.GEA_INSTALL_READINESS;
        socket.end("commit\n");
      } else socket.destroy();
    });
  });
  server.on("error", () => {
    record("server-error");
    app.quit();
  });
  server.listen(pipePath);
  app.on("browser-window-created", (_event, window) => {
    if (
      !window.webContents
        .getLastWebPreferences()
        .additionalArguments?.includes("--dsh-company-desktop")
    )
      return;
    primary = window;
    record("primary-window");
    window.webContents.on("did-finish-load", () => {
      pageReady = true;
      record("page-ready");
    });
    window.webContents.on("did-fail-load", (_event, code, _description, _url, mainFrame) => {
      if (mainFrame && code !== -3) pageReady = false;
    });
    window.webContents.on("render-process-gone", () => {
      pageReady = false;
    });
    window.on("closed", () => {
      pageReady = false;
    });
  });
  let polling = false;
  const timer = setInterval(async () => {
    if (polling || !primary || !pageReady) return;
    polling = true;
    try {
      const proof = await primary.webContents.executeJavaScript(
        `fetch("/api/gea/plugin-updates/installation-ready", {method:"POST",headers:{"Content-Type":"application/json"},body:"{}"}).then(r=>r.json())`,
      );
      const ready = proof.ready === true && proof.desktopVersion === version;
      if (ready && !confirmed) record("host-ready");
      confirmed = ready;
    } catch {
      confirmed = false;
    } finally {
      polling = false;
    }
  }, 250);
  timer.unref();
  app.on("before-quit", () => {
    record("quit");
    closeLog();
    lifetime.removeListener("close", parentLost);
    lifetime.removeListener("end", parentLost);
    lifetime.removeListener("error", parentLost);
    lifetime.destroy();
    clearInterval(timer);
    server.close();
  });
}

module.exports = { installationReadiness };

async function trustedRecoverySource(source, executable, version) {
  const { execFile } = require("node:child_process");
  const { join } = require("node:path");
  if (!process.env.SystemRoot) throw Error("GEA_INSTALL_RECOVERY_IDENTITY_UNVERIFIED");
  const script =
    "$ErrorActionPreference='Stop'; $info=[Diagnostics.FileVersionInfo]::GetVersionInfo($env:GEA_SIGNATURE_SOURCE); if($info.ProductName -ne 'Synear GEA' -or $info.FileDescription -ne 'Synear GEA Windows Installer Recovery 1' -or $info.FileVersion -ne $env:GEA_SIGNATURE_VERSION){exit 23}; $main=Get-AuthenticodeSignature -LiteralPath $env:GEA_SIGNATURE_MAIN; $source=Get-AuthenticodeSignature -LiteralPath $env:GEA_SIGNATURE_SOURCE; if($main.Status -ne 'Valid' -or $source.Status -ne 'Valid' -or !$main.TimeStamperCertificate -or !$source.TimeStamperCertificate -or !$main.SignerCertificate -or !$source.SignerCertificate -or $main.SignerCertificate.Thumbprint -ne $source.SignerCertificate.Thumbprint){exit 23}; [Console]::Out.Write('trusted')";
  await new Promise((accept, reject) => {
    execFile(
      join(process.env.SystemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe"),
      ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", script],
      {
        windowsHide: true,
        timeout: 20000,
        maxBuffer: 4096,
        env: {
          ...process.env,
          GEA_SIGNATURE_MAIN: executable,
          GEA_SIGNATURE_SOURCE: source,
          GEA_SIGNATURE_VERSION: version,
        },
      },
      (error, output) =>
        error || output !== "trusted"
          ? reject(Error("GEA_INSTALL_RECOVERY_IDENTITY_UNVERIFIED"))
          : accept(),
    );
  });
}

async function resumePendingInstallation(app, options = {}) {
  if ((options.platform ?? process.platform) !== "win32" || process.env.GEA_INSTALL_READINESS)
    return false;
  const { join, resolve, dirname } = require("node:path");
  const { readFileSync, realpathSync, lstatSync, createReadStream } = require("node:fs");
  const { createHash } = require("node:crypto");
  const { spawn } = require("node:child_process");
  const local = options.localAppData ?? process.env.LOCALAPPDATA;
  if (!local) throw Error("GEA_INSTALL_RECOVERY_HOME_UNCONFIRMED");
  const projection = join(local, "Synear-GEA-pending-installation.json");
  let state;
  try {
    const identity = lstatSync(projection);
    if (identity.isSymbolicLink() || !identity.isFile() || identity.size > 16384)
      throw Error("GEA_INSTALL_RECOVERY_PROJECTION_INVALID");
    const bytes = readFileSync(projection);
    if (bytes.length > 16384) throw Error("GEA_INSTALL_RECOVERY_PROJECTION_INVALID");
    state = JSON.parse(bytes.toString("utf8"));
  } catch (error) {
    if (error.code === "ENOENT") return false;
    throw error;
  }
  const executable = options.execPath ?? process.execPath;
  const ownTarget = resolve(dirname(executable));
  if (
    typeof state.Target !== "string" ||
    resolve(state.Target).toLowerCase() !== ownTarget.toLowerCase()
  )
    return false;
  if (
    !/^[a-f0-9]{64}$/.test(state.SourceDigest) ||
    typeof state.RecoverySource !== "string" ||
    !/^0\.2\.0-rc\.2\.20\d{6}\.\d{1,3}$/.test(state.Version)
  )
    throw Error("GEA_INSTALL_RECOVERY_SOURCE_INVALID");
  const root = resolve(local, "Synear-GEA-install-sources", state.SourceDigest);
  const source = resolve(state.RecoverySource);
  if (
    dirname(source).toLowerCase() !== root.toLowerCase() ||
    !source.toLowerCase().endsWith(".exe") ||
    realpathSync(source).toLowerCase() !== source.toLowerCase() ||
    !lstatSync(source).isFile()
  )
    throw Error("GEA_INSTALL_RECOVERY_SOURCE_INVALID");
  const identity = lstatSync(source);
  const digest = createHash("sha256");
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), 30000);
  try {
    for await (const chunk of createReadStream(source, {
      signal: abort.signal,
    }))
      digest.update(chunk);
  } finally {
    clearTimeout(timer);
  }
  if (digest.digest("hex") !== state.SourceDigest)
    throw Error("GEA_INSTALL_RECOVERY_SOURCE_INVALID");
  await (options.verifySource ?? trustedRecoverySource)(source, executable, state.Version);
  const observed = lstatSync(source);
  if (
    observed.ino !== identity.ino ||
    observed.size !== identity.size ||
    observed.mtimeMs !== identity.mtimeMs ||
    observed.ctimeMs !== identity.ctimeMs ||
    realpathSync(source).toLowerCase() !== source.toLowerCase()
  )
    throw Error("GEA_INSTALL_RECOVERY_SOURCE_CHANGED");
  const environment = { ...process.env };
  delete environment.ELECTRON_RUN_AS_NODE;
  delete environment.GEA_INSTALL_READINESS;
  await new Promise((accept, reject) => {
    const child = (options.spawn ?? spawn)(
      source,
      ["/S", "--gea-resume-startup=" + (options.originPid ?? process.pid)],
      {
        detached: true,
        stdio: "ignore",
        windowsHide: true,
        env: environment,
      },
    );
    child.once("error", reject);
    child.once("spawn", () => {
      child.unref();
      accept();
    });
  });
  app.exit(0);
  return true;
}

module.exports.resumePendingInstallation = resumePendingInstallation;
