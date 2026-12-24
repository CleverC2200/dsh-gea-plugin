import { fileURLToPath } from "node:url";

const document = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none';style-src 'unsafe-inline';base-uri 'none';form-action 'none'">
<title>GEA 插件更新</title>
<style>
*{box-sizing:border-box}
body{margin:0;padding:24px 28px;color:#212126;background:#fff;font:14px/1.55 system-ui,"Microsoft YaHei",sans-serif}
header,footer,ol{display:flex;align-items:center;justify-content:space-between;gap:10px}
header{font-weight:600;color:#b71928}time{font-variant-numeric:tabular-nums;font-size:13px;color:#61616b;font-weight:400}
h1{font-size:21px;line-height:1.45;margin:12px 0 16px}
ol{padding:0;margin:0;list-style:none}
li{flex:1;border-top:5px solid #ececf0;padding-top:7px;color:#656571;font-size:13px}
li[aria-current]{border-color:#c71b2e;color:#a01423;font-weight:600}
li.done{border-color:#218354;color:#19663f}
p{margin:16px 0 8px;min-height:44px;color:#50505b}
aside{font-size:13px;color:#646471;min-height:41px}
footer{margin-top:17px;justify-content:flex-end}
button{background:#fff;color:#24242c;border:1px solid #d7d7df;border-radius:8px;font:inherit;padding:8px 15px;cursor:pointer}
button:hover{background:#f3f3f6}button:focus-visible{outline:3px solid #557ac0;outline-offset:2px}
button:disabled{opacity:.55;cursor:default}
#wait{background:#222228;color:white;border-color:#222228}#wait:hover{background:#393941}
#rollback{margin-right:auto;color:#a01423}
</style>
</head>
<body>
<header>GEA 插件更新<time></time></header>
<h1 aria-live="polite">正在启动后台服务</h1>
<ol aria-label="更新进度"><li>准备完成</li><li>启动后台</li><li>加载页面</li><li>核对插件</li></ol>
<p></p>
<aside>退回只会恢复上次可用的插件。新版发布后，可再次检查更新。</aside>
<footer><button id="rollback" hidden>退回上一版插件</button><button id="retry">重新启动</button><button id="wait">继续等待</button></footer>
</body></html>`;

export function openTrialWindow(BrowserWindow, decide, unavailable, app) {
  const window = new BrowserWindow({
    title: "GEA 插件更新",
    width: 520,
    height: 356,
    useContentSize: true,
    show: false,
    resizable: false,
    maximizable: false,
    autoHideMenuBar: true,
    backgroundColor: "#ffffff",
    webPreferences: {
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      preload: fileURLToPath(new URL("./company-trial-preload.cjs", import.meta.url)),
    },
  });
  window.setMenu(null);
  let closed = false,
    loaded = false,
    model,
    previous = "";
  function display() {
    if (closed || !loaded || !model || window.isDestroyed()) return;
    window.webContents.send("gea-trial-state", model);
    const alert = model.error || (model.slow ? model.stage : "normal");
    if (alert !== previous && (!previous || alert !== "normal")) {
      if (window.isMinimized()) window.restore();
      window.show();
    }
    previous = alert;
  }
  const wait = () => {
    if (!closed) window.minimize();
  };
  let quitting;
  const quit = (event) => {
    quitting = event;
  };
  app?.on("before-quit", quit);
  window.once("closed", () => app?.off("before-quit", quit));
  window.on("close", (event) => {
    if (!closed && (!quitting || quitting.defaultPrevented)) {
      event.preventDefault();
      wait();
    }
  });
  window.webContents.on("will-navigate", (event) => event.preventDefault());
  window.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  window.webContents.on("ipc-message", (event, channel, action) => {
    if (
      closed ||
      channel !== "gea-trial-action" ||
      event.senderFrame !== window.webContents.mainFrame
    )
      return;
    if (action === "wait") wait();
    else if (action === "retry" || action === "rollback") void decide(action);
  });
  function close() {
    closed = true;
    if (!window.isDestroyed()) window.destroy();
  }
  function failed() {
    if (closed) return;
    close();
    unavailable();
  }
  window.webContents.once("render-process-gone", failed);
  window.loadURL("data:text/html;charset=utf-8," + encodeURIComponent(document)).then(() => {
    loaded = true;
    display();
  }, failed);
  return {
    update(value) {
      model = value;
      display();
    },
    close,
  };
}
