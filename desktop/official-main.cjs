const { join } = require("node:path");
const { mkdirSync } = require("node:fs");
const { app, dialog } = require("electron");
const workspace = process.argv.includes("--gea-workspace=test") ? "test" : "production";
const testing = workspace === "test";
const appData = app.getPath("appData");
const userData = join(appData, testing ? "GEA Desktop Test" : "GEA Desktop");
mkdirSync(userData, { recursive: true });
app.setPath("userData", userData);
app.setPath("sessionData", userData);
app.on("browser-window-created", (_event, window) => {
  window.on("page-title-updated", (event, title) => {
    if (title === "DeepSeek Harness" || title.endsWith(" — DeepSeek Harness")) {
      event.preventDefault();
      window.setTitle(
        title.slice(0, -"DeepSeek Harness".length) + (testing ? "Synear GEA 测试" : "Synear GEA"),
      );
    }
  });
});
const { resumePendingInstallation } = require("./installation-readiness.cjs");
void resumePendingInstallation(app)
  .then((resuming) => {
    if (resuming) return;
    if (!app.requestSingleInstanceLock()) {
      app.quit();
      return;
    }
    process.env.DSH_HOME = join(appData, testing ? "Synear GEA Test" : "Synear GEA", "DSH");
    process.env.GEA_WARNING_HOME ||= join(process.env.DSH_HOME, "warning");
    process.env.GEA_DESKTOP_VERSION = app.getVersion();
    if (process.env.GEA_INSTALL_READINESS)
      require("./installation-readiness.cjs").installationReadiness(app, app.getVersion());
    const { startCompanyDesktop } = require("./company-desktop.mjs");
    return startCompanyDesktop({
      app,
      dialog,
      BrowserWindow: require("electron").BrowserWindow,
      root: __dirname,
      resources: process.resourcesPath,
      workspace,
      legacyHome: testing ? undefined : join(app.getPath("home"), ".dsh"),
      loadOfficial: () => require("./lib/main.js"),
    });
  })
  .catch((error) => {
    console.error("GEA_COMPANY_STARTUP_FAILED", error.stack);
    void app
      .whenReady()
      .then(() => dialog.showErrorBox("GEA 启动恢复失败", String(error.message).slice(-2000)));
  });
