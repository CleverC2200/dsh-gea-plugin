import { randomUUID } from "node:crypto";
import { mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { companyPackageNames } from "./company-archives.mjs";
import { writePluginStoreJson } from "./plugin-store.mjs";

async function readRecord(path) {
  try {
    return JSON.parse(await readFile(path, "utf8"));
  } catch {
    return null;
  }
}

export async function saveTrialFailure(profile, operationId, code, status, targets) {
  const root = join(profile, "gea/plugin-updates");
  const trace = await readRecord(join(root, "startup-trial.json"));
  const attempt = !targets && trace?.operationId === operationId ? trace : null;
  const observation = await readRecord(join(root, "trial-observation.json"));
  const relevant =
    attempt?.id && observation?.id === attempt.id && observation.operationId === operationId;
  const dir = join(root, "startup-failures");
  await mkdir(dir, { recursive: true, mode: 0o700 });
  await writePluginStoreJson(join(dir, randomUUID() + ".json"), {
    schema: 1,
    operationId,
    id: attempt?.id,
    code,
    status,
    timestamp: new Date().toISOString(),
    desktopVersion: attempt?.desktopVersion ?? process.env.GEA_DESKTOP_VERSION,
    processes: attempt?.processes,
    packages:
      attempt?.packages ?? targets?.map(({ name, version }) => ({ packageName: name, version })),
    ...(relevant
      ? {
          problem: {
            stage: observation.stage,
            packageName: observation.packageName,
            elapsedMs: observation.elapsedMs,
            durationMs: observation.durationMs,
          },
        }
      : {}),
  });
}

export function startupStages(
  boot,
  started,
  hostReminderMs,
  confirmationReminderMs,
  now = () => performance.now(),
) {
  const directory = join(boot.profile, "gea/plugin-updates");
  const path = join(directory, boot.trial ? "startup-trial.json" : "startup-regular.json");
  const stages = [];
  const id = randomUUID();
  const data = {
    schema: 1,
    id,
    operationId: boot.graphId,
    desktopVersion: process.env.GEA_DESKTOP_VERSION,
  };
  let remindAt = now() + hostReminderMs;
  let ready = false;
  let pending = Promise.resolve();
  if (boot.trial) {
    pending = Promise.all(
      companyPackageNames.map(async (packageName) => {
        const manifest = await readRecord(
          join(boot.profile, "node_modules", packageName, "package.json"),
        );
        return { packageName, version: manifest?.version };
      }),
    ).then((packages) => {
      data.packages = packages;
    });
  }
  function record(stage, pid = process.pid) {
    if (stages.some((row) => row.stage === stage)) return;
    const time = now();
    if (stage === "host-ready") {
      ready = true;
      remindAt = time + confirmationReminderMs;
    }
    stages.push({
      stage,
      pid,
      elapsedMs: Math.round(time - started),
      timestamp: new Date().toISOString(),
    });
    const processes = stages.slice();
    pending = pending
      .then(async () => {
        await mkdir(directory, { recursive: true, mode: 0o700 });
        await writePluginStoreJson(path, { ...data, processes });
      })
      .catch(() => console.error("GEA_STARTUP_TRACE_WRITE_FAILED"));
  }
  record("bootstrap-complete");
  return {
    id,
    record,
    progress() {
      const time = now();
      return {
        stage: !ready
          ? "host"
          : stages.some((row) => row.stage === "page-loaded")
            ? "plugins"
            : "page",
        seconds: Math.floor((time - started) / 1000),
        slow: time >= remindAt,
      };
    },
    flushed: () => pending,
  };
}
