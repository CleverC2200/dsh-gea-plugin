export function companyStartupIntegration(source) {
  function replace(search, replacement) {
    if (source.split(search).length !== 2) throw Error("GEA_DESKTOP_STARTUP_CONTRACT_DRIFT");
    source = source.replace(search, () => replacement);
  }
  replace(
    'if (message.type === "ready") this.readyResolve({',
    'if (message.type === "ready") app.emit("gea-host-ready", child.pid);\n\t\t\tif (message.type === "ready") this.readyResolve({',
  );
  replace(
    "const failure = updateStopFailure;",
    "if (restartTakeover.operation) restartTakeover.operation.hostStopped = true;\n\t\t\t\tconst failure = updateStopFailure;",
  );
  replace(
    "recoverLockedHost: async () => {",
    "recoverLockedHost: async () => {\n\t\t\tif (restartTakeover.operation) restartTakeover.operation.hostStopped = false;",
  );
  replace(
    'buttons: phase === "unknown" ? [locale.messages.takeoverCheck]',
    'buttons: phase === "unknown" ? (pluginRecovery ? [locale.messages.takeoverCheck, "安全退出"] : [locale.messages.takeoverCheck])',
  );
  replace(
    'const parent = mainWindow;\n\t\tif (parent === void 0 || parent.isDestroyed()) return;\n\t\tconst message = phase === "preparing"',
    'const parent = mainWindow;\n\t\tif (parent === void 0 || parent.isDestroyed()) return;\n\t\tconst pluginRecovery = phase === "unknown" && restartTakeover.operation && restartTakeover.operation.request.kind !== "desktop";\n\t\tconst message = phase === "preparing"',
  );
  replace(
    'cancelId: 1\n\t\t}).then(async (result) => {\n\t\t\tif (phase === "unknown"',
    `cancelId: pluginRecovery ? -1 : 1
    }).then(async (result) => {
      if (pluginRecovery && result.response === 1 && restartTakeover.active) {
        takeoverView = "";
        showTakeoverProgress("preparing");
        const exited = await createRequire(import.meta.url)("../company-restart.cjs").requestPluginExit(
          restartTakeover, () => restartTakeover.operation.hostStopped === true && !backend.host, finishQuit);
        if (!exited && restartTakeover.paused) {
          takeoverView = "";
          showTakeoverProgress("unknown");
        }
        return;
      }
      if (phase === "unknown"`,
  );
  replace(
    'detail: phase === "unknown" ? locale.messages.takeoverUnknownDetail',
    'detail: pluginRecovery ? "重新检查可继续更新。安全退出会先确认安装已停止，写入期间请勿强制关闭。" : phase === "unknown" ? locale.messages.takeoverUnknownDetail',
  );
  replace(
    "this.child = child;\n\t\tchild.stderr?.setEncoding",
    'this.child = child;\n\t\tapp.emit("gea-host-started", child.pid);\n\t\tchild.stderr?.setEncoding',
  );
  replace(
    "let restartRequest;\n\tipcMain.handle(DESKTOP_IPC.restart,",
    `app.on("gea-trial-restart", async (commit, resolve, reject) => {
      const blocked = () => quitting || shuttingDown || shellInstallerOwnsQuit || desktopUpdating();
      try {
        if (blocked() || !await quitConfirmation.confirm() || blocked() || !await commit()) return resolve(false);
        app.relaunch();
        finishQuit();
        resolve(true);
      } catch(error) { reject(error); }
    });
    let restartRequest;
\tipcMain.handle(DESKTOP_IPC.restart,`,
  );
  replace(
    "app.whenReady().then(main).catch(",
    "app.whenReady().then(async () => { if (await app.geaCompanyStartup) return main(); }).catch(",
  );
  replace(
    "const window = createWindow(appPreload, false, true);",
    'const window = createWindow(appPreload, false, true);\n\t\tapp.emit("gea-primary-window",window);',
  );
  return source;
}
