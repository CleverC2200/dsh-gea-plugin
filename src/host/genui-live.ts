import { setTimeout as delay } from "node:timers/promises";
import type { CompanyInstallation } from "../../desktop/company-installation.mjs";
import type { PluginUpdateOperation, RuntimePackageProof } from "../shared/plugin-update-state.ts";
const name = "@changfenhuang/dsh-genui";
type Proofs = RuntimePackageProof[];
export type GenuiEngine = {
  pollIntervalMs: number;
  idle(since: number): boolean;
  observedSince(page: string, since: number): boolean;
  replace(mount: () => Promise<void>): Promise<void>;
};
export async function switchGenui(
  installation: CompanyInstallation,
  operation: PluginUpdateOperation,
  signal: AbortSignal,
  engine: GenuiEngine,
  read: () => Promise<Proofs>,
  check: () => void,
  finish: (
    result: "completed" | "restored" | "unknown" | "failed",
    code: string | null,
    proofs: Proofs,
    handoff?: PluginUpdateOperation["handoff"],
  ) => Promise<void>,
) {
  const trace = (step: string) => console.info("GEA_GENUI_STEP", operation.id, step, Date.now());
  const before = (await read()).find((row) => row.name === name);
  if (before?.host.kind !== "active" || before.client.kind !== "observed") {
    await installation.cancelGenui(operation.id);
    throw Error("GENUI_NOT_READY");
  }
  const oldVersion = before.host.stamp.version;
  if (
    oldVersion !== before.client.stamp.version ||
    before.client.binding.hostProcessIdentity !== operation.processIdentity ||
    oldVersion === operation.targetVersion
  ) {
    await installation.cancelGenui(operation.id);
    throw Error("GENUI_BASELINE_MISMATCH");
  }
  const owner = before.client.binding;
  const host = before.host.identity;
  const client = before.client.identity;
  const verify = async (expected: string, restoring = false) => {
    const since = Date.now();
    const limit = since + Math.max(25000, engine.pollIntervalMs * 2 + 5000);
    let waiting = "host";
    do {
      signal.throwIfAborted();
      const proofs = await read();
      const row = proofs.find((item) => item.name === name);
      if (row?.host.kind !== "active" || row.host.stamp.version !== expected) waiting = "host";
      else if (row.client.kind !== "observed" || row.client.stamp.version !== expected)
        waiting = "client";
      else if (
        row.client.binding.hostProcessIdentity !== owner.hostProcessIdentity ||
        row.client.binding.pageIdentity !== owner.pageIdentity ||
        row.client.binding.nonce !== owner.nonce
      )
        waiting = "binding";
      else if (!engine.observedSince(owner.pageIdentity, since)) waiting = "heartbeat";
      else if (!restoring && (row.host.identity === host || row.client.identity === client))
        waiting = "identity";
      else {
        waiting = "installation";
        if (!restoring) check();
        signal.throwIfAborted();
        if (await installation.confirmRuntime(proofs, signal)) return proofs;
      }
      await delay(250, undefined, { signal });
    } while (Date.now() < limit);
    trace((restoring ? "restore-timeout-" : "activate-timeout-") + waiting);
    throw Error("GENUI_RUNTIME_TIMEOUT");
  };
  const since = Date.now();
  const id = operation.id;
  let confirmed: Proofs;
  try {
    while (!engine.idle(since)) {
      if (Date.now() - since > 90000) throw Error("GENUI_BUSY");
      await delay(200, undefined, { signal });
    }
    signal.throwIfAborted();
    check();
    trace("activate-lock");
    await engine.replace(async () => {
      signal.throwIfAborted();
      check();
      if (!engine.idle(since)) throw Error("GENUI_BUSY");
      trace("activate-mount");
      await installation.beginGenui(id);
      trace("activate-reconcile");
    });
    trace("activate-proof");
    confirmed = await verify(operation.targetVersion);
  } catch (error) {
    const diagnostic = error instanceof Error ? error.message : "GENUI_ACTIVATION_FAILED";
    if ((await installation.activationState(id)) === "pending") {
      await installation.cancelGenui(id);
      throw error;
    }
    let reason = "GENUI_ACTIVATION_FAILED";
    let restored: Proofs;
    let step = "restore-lock";
    try {
      trace(step);
      await engine.replace(async () => {
        step = "restore-mount";
        trace(step);
        reason = await installation.restoreGenui(id, diagnostic);
        signal.throwIfAborted();
        step = "restore-reconcile";
        trace(step);
      });
      step = "restore-proof";
      trace(step);
      restored = await verify(oldVersion, true);
      signal.throwIfAborted();
    } catch {
      trace("unconfirmed-" + step);
      await finish("unknown", "GENUI_RECOVERY_UNCONFIRMED", []);
      return;
    }
    trace("restore-receipt");
    await finish("restored", reason, restored);
    trace("restored");
    return;
  }
  if (signal.aborted) return finish("unknown", "GENUI_RECOVERY_UNCONFIRMED", []);
  await finish("completed", null, confirmed, {
    version: oldVersion,
    hostIdentity: host,
    clientIdentity: client,
    pageIdentity: owner.pageIdentity,
    nonce: owner.nonce,
  });
}
