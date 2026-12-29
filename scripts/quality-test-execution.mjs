import { createHash, randomUUID } from "node:crypto";
import {
  writeFileSync,
  readFileSync,
  renameSync,
  realpathSync,
  mkdirSync,
  statSync,
} from "node:fs";
import { resolve, relative, isAbsolute, sep, dirname } from "node:path";
import { spawnSync, spawn } from "node:child_process";
import { availableParallelism, totalmem } from "node:os";

export const executionDigest = (value) =>
  createHash("sha256").update(JSON.stringify(value)).digest("hex");

function requireConcurrency(concurrency) {
  if (concurrency !== 2 && concurrency !== 3 && concurrency !== 4)
    throw Error("QUALITY_TEST_CONCURRENCY_REQUIRED");
}

export function verifyExecutionCapacity({ concurrency, resources }) {
  requireConcurrency(concurrency);
  if (concurrency === 2) return { status: "not-required", concurrency };
  const observed = resources ?? {
    availableParallelism: availableParallelism(),
    totalMemoryBytes: totalmem(),
  };
  const required = { availableParallelism: 4, totalMemoryBytes: 12884901888 };
  if (
    !Number.isSafeInteger(observed.availableParallelism) ||
    observed.availableParallelism < required.availableParallelism ||
    !Number.isSafeInteger(observed.totalMemoryBytes) ||
    observed.totalMemoryBytes < required.totalMemoryBytes
  )
    throw Object.assign(Error("QUALITY_TEST_CAPACITY_REQUIRED"), {
      code: "QUALITY_TEST_CAPACITY_REQUIRED",
      required,
      observed: {
        availableParallelism: observed.availableParallelism ?? null,
        totalMemoryBytes: observed.totalMemoryBytes ?? null,
      },
    });
  return { status: "passed", concurrency, required, observed };
}

export function executionFile(root, file) {
  const name = relative(realpathSync(root), realpathSync(resolve(root, file)));
  if (!name || name === ".." || name.startsWith(".." + sep) || isAbsolute(name))
    throw Error("QUALITY_TEST_FILE_OUTSIDE_ROOT: " + file);
  return name.split(sep).join("/");
}

export function writeExecutionReceipt(file, value) {
  writeFileSync(file + ".tmp", JSON.stringify(value, null, 2) + "\n");
  renameSync(file + ".tmp", file);
}

export function packedSourceWorkers(files, runtime, limit) {
  const slots = 4;
  const previousRuntimeLimit = Math.ceil(runtime / limit);
  if (previousRuntimeLimit !== slots || files > limit * slots * 2) return limit;
  return Math.max(Math.ceil(runtime / slots), Math.ceil(files / (slots * 2)));
}

const independentTests = [
  "scripts/ci-policy-impact.test.mjs",
  "scripts/run-quality-ci-stages.test.mjs",
  "scripts/quality-worker-early.test.mjs",
  "scripts/quality-worker-install.test.mjs",
  "scripts/run-quality-ci.test.mjs",
  "scripts/source-quality.test.mjs",
];

function sourceGroups(selection, files) {
  const needsBuild = new Set([
    ...(selection.runtimeFiles ?? []),
    ...(selection.sourceWindowFiles ?? []),
    ...(selection.browserFiles ?? []),
  ]);
  const early = independentTests.filter(
    (file) =>
      files.includes(file) &&
      selection.buildIndependentFiles?.includes(file) &&
      !needsBuild.has(file),
  );
  if (!early.length || early.length === files.length) return;
  const remaining = files
    .filter((file) => !early.includes(file))
    .sort((a, b) => Number(needsBuild.has(b)) - Number(needsBuild.has(a)));
  return [
    { id: "1", files: early, beforeBuild: true },
    { id: "2", files: remaining },
  ];
}

export function createExecutionPlan({
  selection,
  platformPlan,
  binding,
  timings,
  packSource = false,
  overlapBuild = false,
  shardCount = 1,
  concurrency = 2,
}) {
  requireConcurrency(concurrency);
  if (!Number.isSafeInteger(shardCount) || shardCount < 1)
    throw Error("QUALITY_TEST_SHARDS_REQUIRED");
  const files = [...platformPlan.files];
  const measured = new Map();
  if (timings) {
    if (!timings.source || !Array.isArray(timings.files))
      throw Error("QUALITY_TEST_TIMINGS_REQUIRED");
    for (const entry of timings.files) {
      if (measured.has(entry.file) || !Number.isFinite(entry.durationMs) || entry.durationMs < 0)
        throw Error("QUALITY_TEST_TIMING_INVALID");
      measured.set(entry.file, entry.durationMs);
    }
  }
  const ordering = new Map(measured);
  if (timings?.orderingFiles !== undefined) {
    if (!Array.isArray(timings.orderingFiles)) throw Error("QUALITY_TEST_TIMING_INVALID");
    const seen = new Set();
    for (const entry of timings.orderingFiles) {
      if (seen.has(entry.file) || !Number.isFinite(entry.durationMs) || entry.durationMs < 0)
        throw Error("QUALITY_TEST_TIMING_INVALID");
      seen.add(entry.file);
      if (!ordering.has(entry.file)) ordering.set(entry.file, entry.durationMs);
    }
  }
  const known = files.filter((file) => measured.has(file));
  const maximum = Math.max(0, ...files.map((file) => ordering.get(file) ?? 0));
  const dispatchCost = (assigned, weights = ordering) => {
    const slots = Array(concurrency).fill(0);
    for (const file of assigned) {
      const slot = slots.indexOf(Math.min(...slots));
      slots[slot] += weights.get(file) ?? (maximum || 1);
    }
    return Math.max(...slots);
  };
  const groups = Array.from({ length: Math.min(shardCount, files.length) }, (_, index) => ({
    id: String(index + 1),
    files: [],
  }));
  const runtimeFiles = new Set(files.filter((file) => selection.runtimeFiles?.includes(file)));
  const runtimeLimit = Math.ceil(runtimeFiles.size / groups.length);
  if (packSource) {
    if (concurrency !== 4 || runtimeLimit > 4 || files.length > groups.length * 8)
      throw Error("QUALITY_SOURCE_PACKING_CAPACITY");
    const ordered = [...files].sort(
      (a, b) =>
        Number(runtimeFiles.has(b)) - Number(runtimeFiles.has(a)) ||
        Number(ordering.has(a)) - Number(ordering.has(b)) ||
        (ordering.get(b) ?? 0) - (ordering.get(a) ?? 0) ||
        a.localeCompare(b),
    );
    ordered.forEach((file, i) => groups[i % groups.length].files.push(file));
  } else {
    for (const file of [...files].sort(
      (left, right) =>
        Number(ordering.has(left)) - Number(ordering.has(right)) ||
        (ordering.get(right) ?? 0) - (ordering.get(left) ?? 0) ||
        left.localeCompare(right),
    )) {
      const eligible = runtimeFiles.has(file)
        ? groups.filter(
            (entry) =>
              entry.files.filter((assigned) => runtimeFiles.has(assigned)).length < runtimeLimit,
          )
        : groups;
      const group =
        eligible.find((entry) => !entry.files.length) ??
        [...eligible].sort(
          (left, right) =>
            dispatchCost([...left.files, file]) - dispatchCost([...right.files, file]) ||
            Number(left.id) - Number(right.id),
        )[0];
      group.files.push(file);
    }
  }
  const split =
    overlapBuild &&
    shardCount === 1 &&
    concurrency === 4 &&
    selection.mode === "source-affected" &&
    binding.inputSha256
      ? sourceGroups(selection, groups[0]?.files ?? [])
      : undefined;
  const shards = (split ?? groups).map((group) => ({
    ...group,
    runtimeFiles: group.files.filter((file) => selection.runtimeFiles?.includes(file)),
    estimatedMs:
      !split && group.files.every((file) => measured.has(file))
        ? dispatchCost(group.files, measured)
        : null,
  }));
  const plan = {
    schemaVersion: 1,
    binding,
    selectionSha256: executionDigest(selection),
    browser: selection.browser === true,
    selected: [...selection.files],
    files,
    required: [...(selection.applicability === "docs" ? [] : (selection.required ?? []))],
    platformTasks: platformPlan.platformTasks ?? [],
    concurrency,
    timingSource: timings ? { ...timings.source, sha256: executionDigest(timings) } : null,
    estimates: {
      selectedFiles: selection.files.length,
      requiredFiles: selection.applicability === "docs" ? 0 : (selection.required ?? []).length,
      profileFiles: (selection.runtimeFiles ?? []).length,
      knownFiles: known.length,
      advisoryFiles: files.filter((file) => ordering.has(file) && !measured.has(file)).length,
      unknownFiles: files.length - known.length,
      knownSumMs: known.reduce((sum, file) => sum + measured.get(file), 0),
      estimatedMs:
        !split && files.length === known.length
          ? Math.max(0, ...shards.map((shard) => shard.estimatedMs))
          : null,
    },
    shards,
  };
  return { ...plan, planSha256: executionDigest(plan) };
}

function requireExecution(condition, detail) {
  if (!condition) throw Error("QUALITY_TEST_EXECUTION_REJECTED: " + detail);
}
function sameFiles(actual, expected) {
  return (
    Array.isArray(actual) &&
    new Set(actual).size === actual.length &&
    JSON.stringify([...actual].sort()) === JSON.stringify([...expected].sort())
  );
}
export function verifyExecutionPlan(plan) {
  requireConcurrency(plan.concurrency);
  const { planSha256, ...contents } = plan;
  requireExecution(
    plan.schemaVersion === 1 && executionDigest(contents) === planSha256,
    "plan hash",
  );
  requireExecution(
    sameFiles(
      plan.shards.flatMap((shard) => shard.files),
      plan.files,
    ),
    "assigned files",
  );
  requireExecution(
    new Set(plan.shards.map((shard) => shard.id)).size === plan.shards.length,
    "duplicate shard",
  );
  requireExecution(
    plan.shards.every((shard) => shard.files.length > 0 && /^\d+$/.test(shard.id)),
    "empty or invalid shard",
  );
  if (plan.shards.some((shard) => shard.beforeBuild)) {
    const [early, late] = plan.shards;
    requireExecution(
      plan.concurrency === 4 &&
        plan.shards.length === 2 &&
        early.beforeBuild === true &&
        !late.beforeBuild &&
        early.id === "1" &&
        late.id === "2" &&
        /^[0-9a-f]{64}$/.test(plan.binding.inputSha256) &&
        !early.runtimeFiles.length &&
        early.files.every((file) => independentTests.includes(file)),
      "independent source tests",
    );
  }
  const delegated = plan.platformTasks.flatMap((task) => task.files);
  requireExecution(
    plan.selected.every((file) => plan.files.includes(file) || delegated.includes(file)) &&
      plan.files.every((file) => plan.selected.includes(file)),
    "selection coverage",
  );
}
const contextFor = (plan, shardId, buildSha256, executionId) => ({
  planSha256: plan.planSha256,
  shardId,
  ...(plan.shards.find((s) => s.id === shardId)?.beforeBuild
    ? { sourceSha256: plan.binding.inputSha256, phase: "before-build" }
    : { buildSha256 }),
  executionId,
});
function libuvPoolDeclaration(plan, shard, capacity) {
  if (plan.concurrency !== 3) return undefined;
  requireExecution(
    capacity?.status === "passed" && capacity.concurrency === 3 && capacity.observed,
    "libuv capacity declaration",
  );
  const { observed } = verifyExecutionCapacity({ concurrency: 3, resources: capacity.observed });
  const activeFiles = Math.min(plan.concurrency, shard.files.length);
  return {
    status: "declared",
    size: Math.min(4, Math.max(1, Math.floor(observed.availableParallelism / plan.concurrency))),
    activeFiles,
    availableParallelism: observed.availableParallelism,
    source: "capacity.observed.availableParallelism",
  };
}
const validCounts = (counts) =>
  counts &&
  ["tests", "passed", "failed", "cancelled", "skipped", "todo"].every(
    (key) => Number.isSafeInteger(counts[key]) && counts[key] >= 0,
  ) &&
  counts.tests === counts.passed &&
  ["failed", "cancelled", "skipped", "todo"].every((key) => counts[key] === 0);

function verifyShardResult(plan, shard, result, buildSha256) {
  const libuvPool = libuvPoolDeclaration(plan, shard, result.capacity);
  if (libuvPool)
    requireExecution(
      result.libuvPool && executionDigest(result.libuvPool) === executionDigest(libuvPool),
      "libuv pool declaration",
    );
  requireExecution(
    typeof result.executionId === "string" && result.executionId.length > 0,
    "child execution identity",
  );
  const report = result.report;
  requireExecution(
    result.exitCode === 0 && result.signal === null && !result.error,
    "child exit " + shard.id,
  );
  requireExecution(
    report?.schemaVersion === 1 &&
      report.terminal === true &&
      report.status === "completed" &&
      executionDigest(report.context) ===
        executionDigest(contextFor(plan, shard.id, buildSha256, result.executionId)),
    "report input or terminal state",
  );
  requireExecution(
    Number.isFinite(report.durationMs) &&
      report.durationMs >= 0 &&
      Number.isFinite(Date.parse(report.startedAt)) &&
      Number.isFinite(Date.parse(report.finishedAt)) &&
      Date.parse(report.finishedAt) >= Date.parse(report.startedAt),
    "report timing",
  );
  requireExecution(
    report.summary?.success === true && validCounts(report.summary.counts),
    "run case outcomes",
  );
  requireExecution(
    sameFiles(
      report.files?.map((file) => file.file),
      shard.files,
    ),
    "file coverage",
  );
  for (const file of report.files) {
    requireExecution(
      file.startCount === 1 && file.completeCount === 1 && file.summaryCount === 1,
      "file execution count " + file.file,
    );
    requireExecution(
      file.passed === true && file.success === true && validCounts(file.counts),
      "file case outcomes " + file.file,
    );
    requireExecution(
      Number.isFinite(file.durationMs) &&
        file.durationMs >= 0 &&
        Number.isFinite(Date.parse(file.startedAt)) &&
        Number.isFinite(Date.parse(file.finishedAt)) &&
        Date.parse(file.finishedAt) >= Date.parse(file.startedAt),
      "file timing " + file.file,
    );
  }
  requireExecution(
    report.files.reduce((sum, file) => sum + file.counts.tests, 0) === report.summary.counts.tests,
    "case total",
  );
}

export function verifyExecutionResults({ plan, receipt, buildSha256, shardId }) {
  verifyExecutionPlan(plan);
  requireExecution(
    receipt.schemaVersion === 1 &&
      receipt.terminal === true &&
      ["completed", "passed"].includes(receipt.status) &&
      !receipt.error &&
      typeof receipt.executionId === "string" &&
      receipt.executionId.length > 0 &&
      receipt.planSha256 === plan.planSha256 &&
      receipt.buildSha256 === buildSha256,
    "receipt input or terminal state",
  );
  if (plan.shards.some((shard) => shard.beforeBuild))
    requireExecution(
      shardId === undefined && /^[a-f0-9]{64}$/.test(buildSha256),
      "joint build receipt",
    );
  const shards =
    shardId === undefined ? plan.shards : plan.shards.filter((shard) => shard.id === shardId);
  requireExecution(shardId === undefined || shards.length === 1, "shard assignment");
  requireExecution(
    sameFiles(
      receipt.results?.map((result) => result.shardId),
      shards.map((shard) => shard.id),
    ),
    "shard coverage",
  );
  for (const shard of shards) {
    const result = receipt.results.find((entry) => entry.shardId === shard.id);
    verifyShardResult(plan, shard, result, buildSha256);
  }
  return {
    status: "passed",
    planSha256: plan.planSha256,
    ...(shardId === undefined ? {} : { scope: "shard", shardId }),
    files: shards.reduce((count, shard) => count + shard.files.length, 0),
    shards: shards.length,
    execution: plan.files.length ? "observed" : "not-applicable",
  };
}

function shardCommand(
  {
    plan,
    root,
    resultFile,
    reporter,
    buildSha256,
    environment = {},
    nodeArgs = [],
    verifyUnchanged = () => {},
  },
  shard,
  capacity,
  executionId,
) {
  for (const file of shard.files)
    requireExecution(
      executionFile(root, file) === file && statSync(resolve(root, file)).isFile(),
      "file path " + file,
    );
  verifyUnchanged();
  const libuvPool = libuvPoolDeclaration(plan, shard, capacity);
  const reportFile = resolve(
    dirname(resultFile),
    "quality-test-results",
    executionId,
    shard.id + ".json",
  );
  mkdirSync(dirname(reportFile), { recursive: true });
  const args = [
    process.execPath,
    [
      ...nodeArgs,
      resolve(import.meta.dirname, "quality-test-node-runner.mjs"),
      reporter,
      String(shard.beforeBuild ? plan.concurrency - 1 : plan.concurrency),
      JSON.stringify(nodeArgs),
      ...shard.files,
    ],
    {
      cwd: root,
      stdio: "inherit",
      env: {
        ...process.env,
        ...environment,
        ...(libuvPool ? { UV_THREADPOOL_SIZE: String(libuvPool.size) } : {}),
        QUALITY_TEST_ROOT: root,
        QUALITY_TEST_FILES: JSON.stringify(shard.files),
        QUALITY_TEST_RECEIPT: reportFile,
        QUALITY_TEST_CONTEXT: JSON.stringify(contextFor(plan, shard.id, buildSha256, executionId)),
      },
    },
  ];
  return {
    args,
    collect(result) {
      let report;
      try {
        report = JSON.parse(readFileSync(reportFile));
      } catch {}
      return {
        shardId: shard.id,
        executionId,
        exitCode: result.status,
        signal: result.signal,
        error: result.error?.message ?? null,
        report,
        ...(libuvPool ? { capacity, libuvPool } : {}),
      };
    },
  };
}

export function startIndependentTests(options) {
  const { plan } = options;
  verifyExecutionPlan(plan);
  const shard = plan.shards.find((s) => s.beforeBuild);
  if (!shard) return;
  const capacity = verifyExecutionCapacity({ concurrency: plan.concurrency });
  const task = shardCommand(options, shard, capacity, randomUUID());
  const child = spawn(...task.args);
  const started = performance.now();
  const done = new Promise((resolve) => {
    let error;
    child.once("error", (cause) => {
      error = cause;
    });
    child.once("close", (status, signal) => {
      console.log(
        JSON.stringify({
          phase: "independent-tests",
          files: shard.files.length,
          status,
          signal,
          durationMs: Math.round(performance.now() - started),
        }),
      );
      resolve(task.collect({ status, signal, error }));
    });
  });
  return {
    done,
    stop: async () => {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
      await done;
    },
  };
}

export function runExecutionPlan({
  earlyResult,
  plan,
  root,
  resultFile,
  reporter,
  buildSha256,
  shardId,
  environment = {},
  nodeArgs = [],
  verifyUnchanged = () => {},
}) {
  verifyExecutionPlan(plan);
  const assigned =
    shardId === undefined ? plan.shards : plan.shards.filter((shard) => shard.id === shardId);
  requireExecution(shardId === undefined || assigned.length === 1, "unknown or empty shard");
  const capacity = verifyExecutionCapacity({ concurrency: plan.concurrency });
  mkdirSync(dirname(resultFile), { recursive: true });
  const receipt = {
    schemaVersion: 1,
    executionId: randomUUID(),
    scope: shardId === undefined ? "platform" : "shard",
    status: "running",
    terminal: false,
    planSha256: plan.planSha256,
    buildSha256,
    capacity,
    results: [],
  };
  const persist = () => writeExecutionReceipt(resultFile, receipt);
  persist();
  try {
    for (const shard of assigned) {
      if (shard.beforeBuild) {
        requireExecution(earlyResult?.shardId === shard.id, "missing independent execution");
        receipt.results.push(earlyResult);
      } else {
        const task = shardCommand(
          { plan, root, resultFile, reporter, buildSha256, environment, nodeArgs, verifyUnchanged },
          shard,
          capacity,
          receipt.executionId,
        );
        receipt.results.push(task.collect(spawnSync(...task.args)));
      }
      persist();
      verifyUnchanged();
    }
    receipt.terminal = true;
    receipt.status = "completed";
    let verified;
    if (shardId === undefined) verified = verifyExecutionResults({ plan, receipt, buildSha256 });
    else {
      verifyShardResult(plan, assigned[0], receipt.results[0], buildSha256);
      verified = {
        status: "passed",
        planSha256: plan.planSha256,
        files: assigned[0].files.length,
        shards: 1,
        execution: "observed",
      };
    }
    receipt.status = "passed";
    persist();
    return { ...verified, receipt };
  } catch (error) {
    Object.assign(receipt, { status: "failed", terminal: true, error: error.message });
    persist();
    throw error;
  }
}
