import React, { useState } from "react";
import { createRoot } from "react-dom/client";
import { UpdatePolicyNotice } from "../../../src/update-policy-client.tsx";
import { createDesktopUpdates } from "../../../src/desktop-updates-client.ts";
import { createPluginDetailUpdates } from "../../../src/plugin-updates-client.ts";

const node = (window as unknown as { require: NodeRequire }).require;
const { ipcRenderer } = node("electron");
const boot = ipcRenderer.sendSync("policy-boot");
const load = node("node:module").createRequire(boot.anchor);
const { Context } = load("@deepseek-ai/cordis");
const { default: Loader } = load("@deepseek-ai/cordis-plugin-loader");
const queue: { id: string; factory: (require: (id: string) => unknown) => unknown }[] = [];
(window as any).__ModuleLoader__ = { load: (entry: (typeof queue)[number]) => queue.push(entry) };
for (const name of ["core", ...boot.names]) {
  const script = document.createElement("script");
  script.src = "/module?name=" + encodeURIComponent(name);
  document.head.append(script);
  await new Promise<void>((resolve, reject) => {
    script.onload = () => resolve();
    script.onerror = reject;
  });
}
const core = queue.find((entry) => entry.id === "@deepseek-ai/dsh-client-modules")!;
const { ClientModuleSystem, parseBootManifest } = core.factory(() => {
  throw Error("unexpected module dependency");
}) as any;
const graph = await fetch("/boot").then((response) => response.json());
const modules = new ClientModuleSystem({
  manifest: parseBootManifest(graph),
  staticModules: {},
  registrationTarget: { mode: "queue", pendingQueue: queue.filter((entry) => entry !== core) },
  bootstrapModule: { id: core.id, exports: {} },
});
const context = new Context();
await context.plugin(Loader);
context.loader.internal = modules;
context.provide("modules", modules);
await modules.entries.start(context.loader, modules.manifest);
(window as any).dshDesktop = {
  protocolVersion: 1,
  appVersion: () => ipcRenderer.invoke("policy-version"),
  updates: {
    subscribe: () => () => {},
    status: () => ipcRenderer.invoke("policy-status"),
    check: () => ipcRenderer.invoke("policy-status"),
    open: async () => {},
    restartUpdate: (request: unknown) => ipcRenderer.invoke("policy-update", request),
  },
};
const desktop = createDesktopUpdates();
const updates = createPluginDetailUpdates(context, { restartUpdate: desktop.restartUpdate });
updates.retain();
function Page() {
  const [result, setResult] = useState("未执行");
  const status =
    result === "业务操作已执行" ? "allowed" : result === "业务操作已拦截" ? "blocked" : "idle";
  return (
    <main className="gea-acceptance">
      <header className="gea-acceptance-brand">
        <strong>GEA</strong>
        <span>Windows 原生验证</span>
      </header>
      <div className="gea-acceptance-heading">
        <h1>更新验证</h1>
        <p>检查版本规则是否生效，确认更新后可以继续操作。</p>
      </div>
      <section className="gea-acceptance-panel" aria-labelledby="acceptance-operation-title">
        <dl className="gea-acceptance-runtime">
          <div>
            <dt>运行平台</dt>
            <dd>Windows</dd>
          </div>
          <div>
            <dt>当前客户端</dt>
            <dd>{boot.version}</dd>
          </div>
        </dl>
        <div className="gea-acceptance-operation">
          <div className="gea-acceptance-section-heading">
            <h2 id="acceptance-operation-title">业务操作</h2>
            <span className={`gea-acceptance-status ${status}`}>
              {status === "allowed" ? "可以继续" : status === "blocked" ? "需要更新" : "待检查"}
            </span>
          </div>
          <p>执行一次操作，检查当前版本是否受到更新限制。</p>
          <div className="gea-acceptance-actions">
            <button
              className="gea-acceptance-primary"
              onClick={async () => {
                const response = await fetch("/business-execute", { method: "POST" });
                const value = await response.json();
                setResult(value.allowed ? "业务操作已执行" : "业务操作已拦截");
              }}
            >
              执行受限业务
            </button>
            <UpdatePolicyNotice context={context} desktop={desktop} updates={updates} />
          </div>
          <p className={`gea-acceptance-result ${status}`} role="status" data-business-result>
            {result}
          </p>
        </div>
        <footer>如需更新，请安装并重启，然后再次执行操作确认结果。</footer>
      </section>
      <p className="gea-acceptance-note">独立验收环境 · 不修改正式业务数据</p>
    </main>
  );
}
createRoot(document.getElementById("app")!).render(<Page />);
