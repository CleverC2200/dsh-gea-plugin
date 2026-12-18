const net = require("node:net");

function installationReadiness(app, version, pipePath) {
  const nonce = process.env.GEA_INSTALL_READINESS;
  if (!nonce) return;
  if (!/^[a-f0-9]{32}$/.test(nonce)) throw Error("GEA_INSTALL_READINESS_INVALID");
  let pageReady = false;
  let primary;
  let confirmed = false;
  const server = net.createServer((socket) => {
    socket.setTimeout(5000, () => socket.destroy());
    let body = "";
    socket.on("data", (data) => {
      body += data;
      if (body.length > 1024) return socket.destroy();
      if (!body.endsWith("\n")) return;
      const [command, token] = body.trim().split("|");
      if (token !== nonce) return socket.destroy();
      const ready = pageReady && confirmed;
      if (command === "status") socket.end((ready ? "ready|" + version : "starting") + "\n");
      else if (command === "stop") {
        socket.end("stop\n", () => app.quit());
      } else if (command === "commit" && ready) {
        delete process.env.GEA_INSTALL_READINESS;
        socket.end("commit\n");
      } else socket.destroy();
    });
  });
  server.on("error", () => app.quit());
  server.listen(pipePath ?? "\\\\.\\pipe\\SynearGEAReady-" + nonce);
  app.on("browser-window-created", (_event, window) => {
    if (
      !window.webContents
        .getLastWebPreferences()
        .additionalArguments?.includes("--dsh-company-desktop")
    )
      return;
    primary = window;
    window.webContents.on("did-finish-load", () => {
      pageReady = true;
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
      confirmed = proof.ready === true && proof.desktopVersion === version;
    } catch {
      confirmed = false;
    } finally {
      polling = false;
    }
  }, 250);
  timer.unref();
  app.on("before-quit", () => {
    clearInterval(timer);
    server.close();
  });
}

module.exports = { installationReadiness };
