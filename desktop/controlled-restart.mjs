import { readFile } from "node:fs/promises";
import { join } from "node:path";

export async function readyForPluginRestart(installation, id) {
  if (typeof id !== "string" || !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(id))
    return false;
  const root = join(installation.profile, "gea", "plugin-updates");
  const read = async (...args) => JSON.parse(await readFile(join(root, ...args), "utf8"));
  const pointer = await read("latest.json");
  if (pointer.schema !== 1 || pointer.id !== id || pointer.replacementId !== undefined)
    return false;
  const receipt = await read("operations", id, "receipt.json");
  if (receipt.schema !== 2 || receipt.id !== id || receipt.installationId !== id) return false;
  const selection = await installation.store.status();
  if (selection.booting || !selection.active || selection.verified !== selection.active)
    return false;
  if (receipt.stage === "pending-restart")
    return selection.pending === id && receipt.diagnostic === null;
  return (
    receipt.stage === "unknown" &&
    receipt.diagnostic === "GENUI_RECOVERY_UNCONFIRMED" &&
    receipt.packageName === "@changfenhuang/dsh-genui" &&
    !receipt.completionProof &&
    !receipt.targets?.length &&
    !receipt.managedTargets?.length &&
    !selection.referencesUncertain &&
    selection.pending === null &&
    selection.previous === id &&
    selection.active !== id &&
    selection.rollback?.operationId === id &&
    !!selection.error &&
    selection.rollback.diagnostic === selection.error &&
    (await installation.verifiedMounted())?.id === selection.active
  );
}

export function controlledPluginRestart(deps) {
  let busy = false;
  return async function restart(id) {
    if (busy || !deps.available()) throw Error("PLUGIN_RESTART_BUSY");
    busy = true;
    const host = deps.host();
    const current = () => host && deps.host() === host && deps.available();
    let locked = false;
    let guarded = false;
    let committed = false;
    try {
      if (
        !current() ||
        !(await deps.ready(id)) ||
        !current() ||
        (await host.updateTasks("inspect"))
      )
        throw Error("PLUGIN_RESTART_NOT_READY");
      if (!current()) throw Error("PLUGIN_RESTART_NOT_READY");
      if (!(await deps.confirm())) return "deferred";
      if (!current()) throw Error("PLUGIN_RESTART_NOT_READY");
      guarded = await deps.guard();
      if (!guarded || !current()) throw Error("PLUGIN_RESTART_UNSAVED");
      locked = true;
      if ((await host.updateTasks("lock")) || !current() || !(await deps.ready(id)) || !current())
        throw Error("PLUGIN_RESTART_NOT_READY");
      deps.restart();
      committed = true;
    } finally {
      try {
        if (locked && !committed && deps.host() === host) await host.updateTasks("unlock");
      } finally {
        if (guarded && !committed) deps.resume();
        busy = committed;
      }
    }
  };
}
