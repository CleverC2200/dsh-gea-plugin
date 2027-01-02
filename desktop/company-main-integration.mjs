export function companyStartupIntegration(source) {
  function replace(search, replacement) {
    if (source.split(search).length !== 2)
      throw Error("GEA_DESKTOP_STARTUP_CONTRACT_DRIFT " + search);
    source = source.replace(search, () => replacement);
  }
  replace("this.readyResolve({", 'app.emit("gea-host-ready", child.pid); this.readyResolve({');
  replace("this.child = child;", 'this.child = child; app.emit("gea-host-started", child.pid);');
  replace(
    "app.whenReady().then(main).catch(",
    "app.whenReady().then(async () => { if (await app.geaCompanyStartup) return main(); }).catch(",
  );
  replace(
    "const window = createWindow(appPreload, false, true);",
    'const window = createWindow(appPreload, false, true); app.emit("gea-primary-window",window);',
  );
  replace(
    "const finishQuit = () => {",
    String.raw`
  let guarding = false;
  const geaGuard = async () => {
    if (guarding) return false;
    if (!enteredWorkspace) return true;
    guarding = true;
    const win = mainWindow;
    let safe = false;
    let timer;
    let locationHint = "";
    let target;
    const probe = async (expected) => {
      const check = () => {
        const detail = { drafts: 0, attachments: 0 };
        const ok = window.dispatchEvent(new CustomEvent("gea-prepare-close", { detail, cancelable: true }))
          && detail.drafts === 1 && detail.attachments === 1;
        return { ok, detail };
      };
      let result = check();
      if (expected !== undefined) {
        return !result.ok && expected === result.detail.target && result.detail.reveal?.() === true;
      }
      if (!result.ok && result.detail.attachments === 1 && typeof result.detail.refresh === "function" && await result.detail.refresh()) result = check();
      return result.ok || { hint: result.detail.blocked, target: result.detail.target };
    };
    const ready = () => win && win === mainWindow && !win.isDestroyed() && !win.webContents.isLoadingMainFrame();
    const inspect = (expected) => win.webContents.executeJavaScript("(" + probe.toString() + ")(" + (JSON.stringify(expected) ?? "") + ")");
    try {
      if (!win || win.isDestroyed() || win.webContents.isLoadingMainFrame()) throw Error("not ready");
      win.setEnabled(false);
      const ok = await Promise.race([
        inspect(),
        new Promise(resolve => timer = setTimeout(() => resolve(false),3000))
      ]);
      if (typeof ok?.target === "string" && ok.target.length <= 8192) target = ok.target;
      if (typeof ok?.hint === "string") locationHint = ok.hint.replace(/[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/g, "").slice(0,80);
      if (ok !== true || !ready()) throw Error("draft not verified");
      win.webContents.session.flushStorageData();
      safe = true;
      return true;
    } catch {
      if (win && !win.isDestroyed()) { win.setEnabled(true); win.show(); }
      const message = locationHint ? "请先检查「" + locationHint + "」的未发送附件和草稿，再退出或更新。" : "尚未确认草稿和附件已保存，请返回检查后再退出或更新。";
      if (target && ready()) {
        const choice = await dialog.showMessageBox(win, { type: "warning", message, buttons: ["查看原会话", "取消"], cancelId: 1, defaultId: 0 });
        if (choice.response === 0 && ready()) {
          const opened = await inspect(target).catch(() => false);
          if (!opened && ready()) await dialog.showMessageBox(win, { type: "warning", message: "原会话或附件已变化，请重新检查。", buttons: ["知道了"] });
        }
      } else {
        await dialog.showMessageBox({ type: "warning", message, buttons: ["返回检查"] });
      }
      return false;
    } finally {
      clearTimeout(timer);
      guarding = false;
      if (!safe && win && !win.isDestroyed()) win.setEnabled(true);
    }
  };

  const pluginRestart = app.geaControlledRestart({
    available: () => enteredWorkspace && !quitting && !shuttingDown && !shellInstallerOwnsQuit &&
      !appImagePathLocked && !guarding && !isMandatory() && !recovery.active &&
      !["downloading", "installing", "verifying"].includes(updates.state.phase) &&
      !!mainWindow && !mainWindow.isDestroyed() && !mainWindow.webContents.isLoadingMainFrame(),
    host: () => backend.host,
    ready: id => app.geaPluginReady(id),
    confirm: async () => (await dialog.showMessageBox(mainWindow, {
      type: "question", title: "GEA", message: "重启客户端，重新核验并加载插件？",
      buttons: ["重启并更新", "稍后"], defaultId: 1, cancelId: 1, noLink: true,
    })).response === 0,
    guard: geaGuard,
    resume: () => { if (mainWindow && !mainWindow.isDestroyed()) mainWindow.setEnabled(true); },
    restart: () => { app.relaunch(); finishQuit(); },
  });
  ipcMain.handle("gea:restart-plugins", async (event, id) => {
    assertProductSender(event);
    return pluginRestart(id);
  });
  app.on("gea-trial-restart", async (commit, resolve, reject) => {
    try {
      if (quitting || shuttingDown || shellInstallerOwnsQuit || appImagePathLocked || !await quitConfirmation.confirm() || !await geaGuard()) return resolve(false);
      if (quitting || shuttingDown || shellInstallerOwnsQuit || appImagePathLocked || !await commit()) {
        if (mainWindow && !mainWindow.isDestroyed()) mainWindow.setEnabled(true);
        return resolve(false);
      }
      app.relaunch();
      finishQuit();
      resolve(true);
    } catch(error) {
      if (mainWindow && !mainWindow.isDestroyed()) mainWindow.setEnabled(true);
      reject(error);
    }
  });
  const finishQuit = () => {`,
  );
  replace(
    'const stillActive = await host.updateTasks("lock");',
    'if (!await geaGuard()) return false; const stillActive = await host.updateTasks("lock");',
  );
  replace(
    "if (!updateStoppedHost) await host.updateTasks(",
    "if (mainWindow && !mainWindow.isDestroyed()) mainWindow.setEnabled(true); if (!updateStoppedHost) await host.updateTasks(",
  );
  replace(
    "quitConfirmation.confirm().then((approved) => {",
    "quitConfirmation.confirm().then(async (approved) => {",
  );
  replace(
    "if (approved) {\n\t\t\t\tfinishQuit();",
    "if (approved) {\n\t\t\t\tif (await geaGuard()) finishQuit();",
  );
  replace(
    "if (!quitting && !shellInstallerOwnsQuit) finishQuit();",
    "if (!quitting && !shellInstallerOwnsQuit && !enteredWorkspace) finishQuit();",
  );
  return source;
}
