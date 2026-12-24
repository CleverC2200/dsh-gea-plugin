import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { writePluginStoreJson } from "./plugin-store.mjs";

export function startupStages(
  boot,
  started,
  hostTimeoutMs,
  confirmationTimeoutMs,
  now = () => performance.now(),
) {
  const directory = join(boot.profile, "gea/plugin-updates");
  const path = join(directory, boot.trial ? "startup-trial.json" : "startup-regular.json");
  const stages = [];
  let deadline = now() + hostTimeoutMs;
  let pending = Promise.resolve();
  let hostReady = false;
  function record(stage, pid = process.pid) {
    if (stages.some((row) => row.stage === stage)) return;
    const time = now();
    if (stage === "host-ready" && time < deadline) {
      hostReady = true;
      deadline = time + confirmationTimeoutMs;
    }
    stages.push({
      stage,
      pid,
      elapsedMs: Math.round(time - started),
      timestamp: new Date().toISOString(),
    });
    const data = {
      schema: 1,
      operationId: boot.graphId,
      processes: stages.slice(),
    };
    pending = pending
      .then(async () => {
        await mkdir(directory, { recursive: true, mode: 0o700 });
        await writePluginStoreJson(path, data);
      })
      .catch(() => {});
  }
  record("bootstrap-complete");
  return {
    record,
    expired: () => now() >= deadline,
    timeout: () => (hostReady ? "GEA_TRIAL_STARTUP_TIMEOUT" : "GEA_TRIAL_HOST_TIMEOUT"),
    flushed: () => pending,
  };
}
