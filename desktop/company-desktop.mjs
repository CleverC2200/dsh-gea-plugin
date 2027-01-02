import { openTrialWindow } from "./company-trial-window.mjs";
import { startupStages, saveTrialFailure } from "./company-startup.mjs";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { join } from "node:path";
import { controlledPluginRestart, readyForPluginRestart } from "./controlled-restart.mjs";
import { CompanyInstallation } from "./company-installation.mjs";
import { upgradeCompanyDrafts } from "./company-draft-upgrade.mjs";

export async function startCompanyDesktop({
  app,
  dialog,
  root,
  resources,
  workspace,
  legacyHome,
  loadOfficial,
  runBootstrap,
  BrowserWindow,
  session,
  showTrial = openTrialWindow,
  preparationNoticeMs = 4000,
  confirmationReminderMs = 90_000,
  hostReminderMs = 180_000,
}) {
  const started = performance.now();
  process.env.GEA_COMPANY_CLIENT = "1";
  const gate = Promise.withResolvers();
  app.geaCompanyStartup = gate.promise;
  let entryFailed = false;
  try {
    loadOfficial();
  } catch {
    entryFailed = true;
  }
  const retryInstallation = process.env.GEA_RETRY_INSTALLATION === "1";
  delete process.env.GEA_RETRY_INSTALLATION;
  const bootstrap =
    runBootstrap ??
    (async (recover) => {
      const result = await promisify(execFile)(
        process.execPath,
        [
          "--expose-internals",
          join(root, "company-bootstrap.mjs"),
          root,
          join(resources, "runtime"),
          join(resources, "company-seed"),
          ...(workspace ? ["--workspace=" + workspace] : []),
          ...(legacyHome ? ["--legacy-home", legacyHome] : []),
          ...(recover ? ["--recover-installation"] : []),
          ...(!recover && retryInstallation ? ["--retry-installation"] : []),
        ],
        {
          env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
          windowsHide: true,
          encoding: "utf8",
          maxBuffer: 256_000,
        },
      );
      const line = result.stdout
        .split(/\r?\n/)
        .findLast((value) => value.startsWith("GEA_INSTALLATION_BOOT "));
      const boot = JSON.parse(line?.slice("GEA_INSTALLATION_BOOT ".length) ?? "null");
      if (
        boot?.schema !== 1 ||
        typeof boot.profile !== "string" ||
        typeof boot.coreHead !== "string" ||
        typeof boot.graphId !== "string" ||
        typeof boot.trial !== "boolean"
      )
        throw Error("GEA_BOOTSTRAP_RECEIPT_INVALID");
      return boot;
    });
  let panel,
    waiting = true,
    notice;
  const keepOpen = () => {};
  const protectPreparation = (event) => event.preventDefault();
  app.on("window-all-closed", keepOpen);
  app.on("before-quit", protectPreparation);
  const clearPreparation = () => {
    waiting = false;
    clearInterval(notice);
    app.off("before-quit", protectPreparation);
  };
  const noWindow = () => {
    if (waiting) {
      panel = undefined;
      clearInterval(notice);
    } else void fallback();
  };
  void app.whenReady().then(() => {
    if (!waiting) return;
    const show = () => {
      if (!waiting || performance.now() - started < preparationNoticeMs) return;
      try {
        panel ??= showTrial(BrowserWindow, decide, noWindow, app);
        const seconds = Math.floor((performance.now() - started) / 1000);
        panel.update({
          stage: "prepare",
          seconds,
          slow: seconds >= 150,
          busy: false,
          canRollback: false,
          error: "",
        });
      } catch {
        noWindow();
      }
    };
    notice = setInterval(show, 1000);
    show();
  });
  let boot;
  let recovered = false;
  while (!boot) {
    try {
      boot = await bootstrap(recovered);
    } catch {
      await app.whenReady();
      const result = await dialog.showMessageBox({
        type: "error",
        title: "GEA 启动恢复",
        message: "插件准备失败，尚未完成启动。",
        detail: "可重新检查安装，或尝试使用上次可用的插件。用户数据会保留。",
        buttons: ["重新检查", "使用上次可用的插件", "退出"],
        defaultId: 0,
        cancelId: 2,
        noLink: true,
      });
      if (result.response !== 0 && result.response !== 1) {
        clearPreparation();
        panel?.close();
        app.off("window-all-closed", keepOpen);
        gate.resolve(false);
        app.quit();
        return { status: "recovery-required" };
      }
      recovered = result.response === 1;
    }
  }
  if (process.platform === "win32" && workspace)
    await upgradeCompanyDrafts({
      app,
      BrowserWindow,
      workspace,
      home: process.env.DSH_HOME,
      session,
    }).catch(() => console.error("GEA_DRAFT_UPGRADE_DEFERRED"));
  clearPreparation();
  const installation = new CompanyInstallation(boot.profile, boot.coreHead);
  app.geaPluginReady = (id) => readyForPluginRestart(installation, id);
  app.geaControlledRestart = controlledPluginRestart;
  const stages = startupStages(boot, started, hostReminderMs, confirmationReminderMs);
  const reclaim = () => {
    if (
      process.env.GEA_INSTALL_READINESS ||
      recovered ||
      boot.recovered ||
      root !== join(resources, "app.asar")
    )
      return;
    void installation.collectGarbage({ repairRoot: root }).catch((error) => {
      console.error("GEA_STORAGE_MAINTENANCE_DEFERRED", error.code ?? error.message);
    });
  };
  let timer,
    timerFallback,
    polling = false,
    finished = false,
    busy = false,
    primary,
    failure,
    issue = "",
    lastDraw;
  let canRollback = false;
  const hostStarted = (pid) => stages.record("host-started", pid);
  const hostReady = (pid) => {
    stages.record("host-ready", pid);
    if (!boot.trial && !finished) reclaim();
  };
  const loaded = () => stages.record("page-loaded");
  const loadFailed = (_event, code, _description, _url, mainFrame) => {
    if (mainFrame && code !== -3) report("GEA_TRIAL_PAGE_FAILED");
  };
  const gone = (_event, details) => {
    if (details.reason !== "clean-exit") report("GEA_TRIAL_RENDERER_EXITED");
  };
  const detach = () => {
    primary?.off("did-finish-load", loaded);
    primary?.off("did-fail-load", loadFailed);
    primary?.off("render-process-gone", gone);
  };
  const created = (window) => {
    detach();
    primary = window.webContents;
    primary.once("did-finish-load", loaded);
    primary.on("did-fail-load", loadFailed);
    primary.on("render-process-gone", gone);
  };
  function finish() {
    if (finished) return;
    finished = true;
    clearInterval(timer);
    clearTimeout(timerFallback);
    app.off("gea-host-started", hostStarted);
    app.off("gea-host-ready", hostReady);
    app.off("gea-primary-window", created);
    app.off("will-quit", finish);
    detach();
    panel?.close();
  }
  function draw() {
    if (finished || !panel) return;
    const progress = stages.progress();
    const model = {
      ...progress,

      canRollback,
      busy,
      error: issue,
    };
    const key = JSON.stringify(model);
    if (key !== lastDraw) {
      lastDraw = key;
      panel.update(model);
    }
  }
  function report(code) {
    if (finished || failure) return;
    failure = code;
    issue = "启动遇到错误。请重试，或在有可用旧版时退回。";
    stages.record(code);
    draw();
  }
  async function poll() {
    if (polling || finished || busy) return;
    polling = true;
    try {
      const state = await installation.store.status();
      if (finished || busy) return;
      if (state.active === boot.graphId && state.verified === boot.graphId && !state.booting) {
        stages.record("verified");
        finish();
        reclaim();
        return;
      }
      if (state.active !== boot.graphId || state.booting !== boot.graphId) {
        finish();
        return;
      }
      canRollback = !state.pending && (state.verified || "baseline") !== boot.graphId;
      if (!failure && issue === "暂时无法读取更新状态，正在重新检查。") issue = "";
      const progress = stages.progress();
      if (progress.slow)
        stages.record(progress.stage === "host" ? "host-slow" : "confirmation-slow");
    } catch {
      if (!finished) {
        stages.record("state-unreadable");
        canRollback = false;
        issue = "暂时无法读取更新状态，正在重新检查。";
      }
    } finally {
      polling = false;
      draw();
    }
  }
  async function decide(action) {
    if (
      waiting ||
      !boot ||
      finished ||
      busy ||
      !["retry", "rollback"].includes(action) ||
      (action === "rollback" && !canRollback)
    )
      return false;
    busy = true;
    draw();
    try {
      const commit = async () => {
        if (finished) return false;
        const state = await installation.store.status();
        if (
          state.active !== boot.graphId ||
          state.booting !== boot.graphId ||
          state.verified === boot.graphId ||
          state.pending
        )
          return false;
        const retry = action === "retry";
        const code = retry ? "GEA_TRIAL_USER_RETRY" : "GEA_TRIAL_USER_ROLLBACK";
        stages.record(code);
        await stages.flushed();
        if (retry) {
          if (!(await installation.store.retryBoot(boot.graphId))) return false;
          await saveTrialFailure(boot.profile, boot.graphId, failure ?? code, "retry").catch(() =>
            console.error("GEA_TRIAL_ARCHIVE_FAILED"),
          );
        } else {
          const result = await installation.rollback(failure ?? code, boot.graphId);
          if (!result.changed) return false;
        }
        finish();
        return true;
      };
      if (app.listenerCount("gea-trial-restart")) {
        return await new Promise((resolve, reject) =>
          app.emit("gea-trial-restart", commit, resolve, reject),
        );
      }
      if (!(await commit())) return false;
      app.relaunch();
      app.quit();
      return true;
    } catch {
      issue = "暂时无法完成操作，请重新检查后再试。";
      return false;
    } finally {
      busy = false;
      draw();
    }
  }
  async function fallback() {
    if (finished) return;
    panel = undefined;
    const buttons = ["继续等待", "重试并重启", ...(canRollback ? ["退回上一版插件"] : [])];
    const result = await dialog.showMessageBox({
      type: "warning",
      title: "GEA 启动恢复",
      message: "仍在确认插件启动状态",
      detail: "继续等待不会自动回退。",
      buttons,
      defaultId: 0,
      cancelId: 0,
      noLink: true,
    });
    if (finished) return;
    if (result.response === 1 || result.response === 2)
      await decide(result.response === 1 ? "retry" : "rollback");
    if (!finished) timerFallback = setTimeout(() => void fallback(), 30000);
  }
  app.once("gea-host-started", hostStarted);
  app.once("gea-host-ready", hostReady);
  app.once("will-quit", finish);
  if (boot.trial) {
    process.env.GEA_TRIAL_GRAPH = boot.graphId;
    process.env.GEA_TRIAL_ATTEMPT = stages.id;
    app.on("gea-primary-window", created);
    timer = setInterval(() => void poll(), 250);
    void poll();
    void app.whenReady().then(() => {
      if (finished) return;
      try {
        panel ??= showTrial(BrowserWindow, decide, noWindow, app);
        draw();
      } catch {
        void fallback();
      }
    });
  } else {
    panel?.close();
    panel = undefined;
    delete process.env.GEA_TRIAL_GRAPH;
    delete process.env.GEA_TRIAL_ATTEMPT;
  }
  app.off("window-all-closed", keepOpen);
  if (recovered || boot.recovered) process.env.GEA_COMPANY_RECOVERY = "1";
  else delete process.env.GEA_COMPANY_RECOVERY;
  gate.resolve(!entryFailed);
  if (entryFailed) {
    if (!boot.trial) {
      finish();
      throw Error("GEA_MAIN_FAILED");
    }
    report("GEA_TRIAL_MAIN_FAILED");
  }
  return { status: "started", boot, flushDiagnostics: stages.flushed };
}
