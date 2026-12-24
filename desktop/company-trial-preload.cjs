const { ipcRenderer } = require("electron");
const labels = {
  prepare: "正在准备插件文件",
  host: "正在启动后台服务",
  page: "正在加载工作台",
  plugins: "正在核对插件版本和安装位置",
};
const select = (selector) => document.querySelector(selector);
window.addEventListener("DOMContentLoaded", () => {
  for (const action of ["retry", "rollback", "wait"])
    select("#" + action).addEventListener("click", () =>
      ipcRenderer.send("gea-trial-action", action),
    );
  ipcRenderer.on(
    "gea-trial-state",
    (_event, { stage, seconds, slow, error, canRollback, busy }) => {
      const current = ["host", "page", "plugins"].indexOf(stage) + 1;
      select("time").textContent =
        "已等待 " + Math.floor(seconds / 60) + " 分 " + (seconds % 60) + " 秒";
      select("h1").textContent = busy
        ? "正在确认本次操作"
        : error
          ? "插件尚未启动成功"
          : labels[stage];
      document.querySelectorAll("li").forEach((el, i) => {
        el.classList.toggle("done", i < current);
        if (i === current) el.setAttribute("aria-current", "step");
        else el.removeAttribute("aria-current");
      });
      const preparing = stage === "prepare";
      select("li").textContent = preparing ? "准备插件" : "准备完成";
      select("#retry").hidden = preparing;
      select("p").textContent = preparing
        ? slow
          ? "准备时间较长，仍在等待安装完成。请勿强制关闭。"
          : "正在检查安装文件，完成后将启动后台服务。"
        : error ||
          (slow
            ? "这一步比平时久。可以继续等待，也可以重试。系统不会因为等待时间长而自动回退。"
            : "完成后此窗口会自动关闭。选择继续等待可最小化窗口，耗时较长时会再次提醒。");
      select("aside").textContent = preparing
        ? "文件准备期间可最小化此窗口。为保护数据，暂不能重启或切换版本。"
        : canRollback
          ? "退回只会恢复上次可用的插件。新版发布后，可再次检查更新。"
          : "当前没有可退回的插件版本。重试会重新启动客户端。";
      select("#rollback").hidden = !canRollback;
      select("#retry").textContent = "重试并重启";
      select("#wait").textContent = error ? "最小化" : "继续等待";
      for (const button of document.querySelectorAll("button")) button.disabled = busy;
    },
  );
});
