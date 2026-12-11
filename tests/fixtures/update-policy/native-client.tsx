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
  return (
    <main>
      <h1>Windows 原生强更验收</h1>
      <p>实际客户端版本：{boot.version}</p>
      <button
        onClick={async () => {
          const response = await fetch("/business-execute", { method: "POST" });
          const value = await response.json();
          setResult(value.allowed ? "业务操作已执行" : "业务操作已拦截");
        }}
      >
        执行受限业务
      </button>
      <p role="status" data-business-result>
        {result}
      </p>
      <UpdatePolicyNotice context={context} desktop={desktop} updates={updates} />
    </main>
  );
}
createRoot(document.getElementById("app")!).render(<Page />);
