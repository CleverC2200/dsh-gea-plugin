import { once } from "node:events";
import { existsSync, lstatSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

export function probeEnvironment(env) {
  return Object.fromEntries(
    Object.entries(env).filter(
      ([key]) =>
        !/^(ACTIONS_|INPUT_)|TOKEN|SECRET|PASSWORD|CREDENTIAL|PRIVATE_KEY|TRANSFER_KEY/i.test(key),
    ),
  );
}

export function probeStages(group, control) {
  const stages = [];
  if (control || group !== "A") {
    stages.push("prepared", "verified");
    if (!control || group === "B") stages.push("returned");
    stages.push("ready");
  }
  if (control)
    return [
      ...stages,
      "minute1",
      "minute2",
      "minute3",
      "minute4",
      "minute5",
      "msi-before",
      "msi-returned",
      "msi-verified",
      "msi-removed",
    ];
  if (["A", "B", "D"].includes(group)) stages.push("launched");
  if (group !== "H") stages.push("installed", "reopened");
  return stages;
}

function checkFields(record, allowed) {
  if (!record || Array.isArray(record) || typeof record !== "object")
    throw Error("checkpoint_shape");
  const fields = new Set(allowed.split(" "));
  for (const [key, value] of Object.entries(record)) {
    if (
      !fields.has(key) ||
      (value !== null &&
        !["number", "boolean"].includes(typeof value) &&
        !(typeof value === "string" && /^[A-Za-z0-9._:+-]{0,100}$/.test(value)))
    )
      throw Error("checkpoint_field");
  }
}

function validateReceipt(identity, file) {
  const stat = lstatSync(file);
  if (!stat.isFile() || stat.size > 8192 || stat.nlink !== 1) throw Error("unsafe_checkpoint");
  const record = JSON.parse(readFileSync(file, "utf8"));
  for (const [key, value] of Object.entries(identity)) {
    if (record[key] !== value) throw Error("wrong_checkpoint");
  }
  const { free = {}, previous = {}, candidates, msiControl, ...fields } = record;
  if (identity.stage.startsWith("msi-")) {
    checkFields(
      msiControl,
      "status definition payload package pid installCode content perUser removeCode removed",
    );
    if (
      identity.scope !== "guard-only" ||
      ![msiControl.definition, msiControl.payload, msiControl.package].every(
        (hash) => typeof hash === "string" && /^[a-f0-9]{64}$/i.test(hash),
      ) ||
      !["incomplete", "passed"].includes(msiControl.status) ||
      ["pid", "installCode", "removeCode"].some(
        (key) => key in msiControl && !Number.isSafeInteger(msiControl[key]),
      ) ||
      ["content", "perUser", "removed"].some(
        (key) => key in msiControl && typeof msiControl[key] !== "boolean",
      )
    )
      throw Error("invalid_msi_control");
  } else if (msiControl !== undefined) throw Error("unexpected_msi_control");
  checkFields(
    fields,
    "source run attempt job case stage scope status probePid started observed image boot session guardExpected guardVersion installedSignature sha256 signature publisherVerified exitCode active present baseline old shortcut fixture installerPid new reopen version",
  );
  checkFields(free, "C D");
  checkFields(previous, "installer version signature pid exited profile fixtureHash history");
  if (
    !Array.isArray(candidates) ||
    candidates.length !== (identity.scope === "guard-only" ? 0 : 2) ||
    candidates.some((hash) => typeof hash !== "string" || !/^[a-f0-9]{64}$/i.test(hash))
  )
    throw Error("checkpoint_package");
  return record;
}

async function publish(artifact, record, root) {
  const directory = mkdtempSync(join(root, "stage-"));
  try {
    const copy = join(directory, record.stage + ".json");
    writeFileSync(copy, JSON.stringify(record), { flag: "wx" });
    const name = `gea-stage-${record.case}-${record.stage}-${record.attempt}`;
    const uploaded = await Promise.race([
      artifact.uploadArtifact(name, [copy], directory, { retentionDays: 7 }),
      delay(70000, null, { ref: false }),
    ]);
    if (!Number.isSafeInteger(uploaded?.id) || uploaded.id < 1) throw Error("upload_unconfirmed");
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

export async function observeProbe(child, env, artifact) {
  const control = env.GEA_GUARD_ONLY === "true";
  const directory = join(env.RUNNER_TEMP, "gea-checkpoints");
  const scope = control ? "guard-only" : "execution";
  const observer = { pid: child.pid, confirmed: [] };
  let exited = false;
  const terminal = once(child, "exit")
    .then(
      ([exitCode, signal]) => ({ exitCode, signal }),
      () => ({ exitCode: null, spawnFailed: true }),
    )
    .finally(() => {
      exited = true;
    });
  for (const stage of probeStages(env.GEA_SIGNED_GROUP, control)) {
    const file = join(directory, stage + ".json");
    while (!exited && !existsSync(file)) await delay(150);
    if (!existsSync(file)) {
      observer.missing = stage;
      break;
    }
    let problem = "validation";
    try {
      const record = validateReceipt(
        {
          stage,
          scope,
          probePid: child.pid,
          case: env.GEA_CASE_ID,
          source: env.GITHUB_SHA,
          job: env.GITHUB_JOB,
          run: env.GITHUB_RUN_ID,
          attempt: env.GITHUB_RUN_ATTEMPT,
          status: "incomplete",
        },
        file,
      );
      problem = "upload";
      await publish(artifact, record, env.RUNNER_TEMP);
      observer.confirmed.push(stage);
      problem = "acknowledgement";
      writeFileSync(join(directory, stage + ".done"), "", { flag: "wx" });
      console.log("Confirmed Windows observation", stage);
    } catch {
      observer.unconfirmed = stage;
      observer.problem = problem;
      writeFileSync(join(directory, "upload.failed"), "", { flag: "wx" });
      break;
    }
  }
  Object.assign(observer, await terminal);
  const path = join(env.RUNNER_TEMP, "gea-360-evidence", "result.json");
  let result;
  try {
    result = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    result = { scope, group: env.GEA_SIGNED_GROUP, stages: {} };
  }
  const ok =
    observer.exitCode === 0 &&
    !observer.unconfirmed &&
    !observer.missing &&
    result.scope === scope &&
    result.group === env.GEA_SIGNED_GROUP &&
    !!result.completedUtc &&
    (control
      ? result.status === "observed" &&
        result.msiControl?.status === "passed" &&
        result.msiControl.installCode === 0 &&
        result.msiControl.content === true &&
        result.msiControl.perUser === true &&
        result.msiControl.removeCode === 0 &&
        result.msiControl.removed === true
      : result.status === "partial" && result.execution?.status === "passed");
  if (!ok) {
    result.status = "failed";
    result.failure ??= {
      stage: "observer",
      reason: observer.unconfirmed ? "checkpoint-unconfirmed" : "probe-incomplete",
    };
  }
  writeFileSync(path, JSON.stringify({ ...result, observer }, null, 2));
  return ok;
}
