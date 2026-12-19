import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { parse } from "yaml";
import {
  createExecutionPlan,
  executionDigest,
  runExecutionPlan,
} from "./quality-test-execution.mjs";
import {
  aggregateSourceCheckShards,
  publishedSourceBuild,
  publishedDependencyPolicy,
  awaitSourceBuild,
  verifySourceBuildOutput,
  sourceCheckShard,
  sourceCheckMatrix,
  sourceCheckCost,
  sourceCheckWorkerTarget,
  sourceWorkerSlots,
} from "./source-check-shards.mjs";

const head = "a".repeat(40);
const expected = { head, runId: "42", runAttempt: "1" };
const write = (file, value) => writeFileSync(file, JSON.stringify(value) + "\n");

test("source planning shows unknown costs and uses valid timings without changing coverage", (t) => {
  const root = mkdtempSync(join(tmpdir(), "source-cost-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const selection = {
    joint: true,
    files: ["tests/a.test.mjs", "tests/b.test.mjs"],
    runtimeFiles: ["tests/a.test.mjs"],
  };
  const environment = {
    platform: "linux",
    node: "24.22.0",
    core: "a".repeat(40),
    fileConcurrency: 3,
  };
  const unknown = sourceCheckCost({ selection, root, environment });
  assert.equal(unknown.estimates.estimatedMs, null);
  assert.equal(unknown.estimates.unknownFiles, 2);
  assert.equal(unknown.estimates.profileFiles, 1);
  assert.equal(unknown.shards.length, 1);
  mkdirSync(join(root, "tests"));
  for (const file of selection.files) writeFileSync(join(root, file), file);
  const timings = {
    schemaVersion: 2,
    source: environment,
    files: selection.files.map((file, i) => ({
      file,
      durationMs: [900, 300][i],
      sha256: createHash("sha256").update(file).digest("hex"),
      fixtures: [],
    })),
  };
  const observed = sourceCheckCost({ selection, root, environment, timings });
  assert.equal(observed.estimates.knownFiles, 2);
  assert.equal(observed.estimates.estimatedMs, 900);
  assert.deepEqual(observed.selected, selection.files);
  writeFileSync(join(root, selection.files[0]), "changed");
  const changed = sourceCheckCost({ selection, root, environment, timings });
  assert.equal(changed.estimates.unknownFiles, 1);
  assert.equal(changed.estimates.estimatedMs, null);
});
function fixture(t, count = 2, attempts = {}) {
  const parent = mkdtempSync(join(tmpdir(), "gea-source-shards-"));
  t.after(() => rmSync(parent, { recursive: true, force: true }));
  const root = join(parent, "results"),
    source = join(parent, "cases");
  mkdirSync(root);
  mkdirSync(source);
  const files =
    count === 2
      ? ["a.test.mjs", "b.test.mjs", "c.test.mjs", "d.test.mjs"]
      : Array.from({ length: count === 3 ? 17 : 80 }, (_, i) => `case-${i}.test.mjs`);
  for (const file of files)
    writeFileSync(
      join(source, file),
      `import test from 'node:test'; test(${JSON.stringify(file)},()=>{});`,
    );
  const plan = createExecutionPlan({
    selection: { files, required: files },
    platformPlan: { files },
    binding: {
      runId: expected.runId,
      runAttempt: expected.runAttempt,
      platform: "linux",
      inputSha256: "b".repeat(64),
      manifest: { repositories: [{ repo: "dsh-gea-plugin", head }] },
    },
    shardCount: count,
  });
  const artifacts = { output: { "lib/host.js": "c".repeat(64) } };
  for (const id of Array.from({ length: count }, (_, i) => String(i + 1))) {
    const worker = join(root, "source-checks-" + id);
    mkdirSync(worker);
    write(join(worker, "source-checks-scope.json"), {
      schemaVersion: 1,
      head,
      runId: expected.runId,
      runAttempt: expected.runAttempt,
      shard: { id, count },
      plan: {
        joint: true,
        files,
        runtimeFiles: count === 3 ? files.slice(0, 7) : count === 10 ? files.slice(0, 30) : files,
      },
    });
    const workerPlan = structuredClone(plan);
    workerPlan.binding.runAttempt = attempts[id] ?? expected.runAttempt;
    delete workerPlan.planSha256;
    workerPlan.planSha256 = executionDigest(workerPlan);
    const scope = JSON.parse(readFileSync(join(worker, "source-checks-scope.json")));
    scope.runAttempt = workerPlan.binding.runAttempt;
    write(join(worker, "source-checks-scope.json"), scope);
    write(join(worker, "quality-test-execution-plan.json"), workerPlan);
    write(join(worker, "quality-stages.json"), {
      binding: {
        executionPlan: workerPlan,
        manifest: workerPlan.binding.manifest,
        inputSha256: workerPlan.binding.inputSha256,
      },
      artifacts,
      sharedBuild: { producerAttempt: "1", manifestSha256: "b".repeat(64) },
      stages: Object.fromEntries(
        ["prepare", "build", "checks", "tests"].map((name) => [name, { status: "passed" }]),
      ),
    });
    runExecutionPlan({
      plan: workerPlan,
      root: source,
      shardId: id,
      resultFile: join(worker, "quality-test-execution.json"),
      reporter: resolve("scripts/quality-test-reporter.mjs"),
      buildSha256: executionDigest(artifacts),
      environment: { NODE_TEST_CONTEXT: undefined },
    });
  }
  const change = (file, mutate) => {
    const path = join(root, "source-checks-2", file);
    const value = JSON.parse(readFileSync(path));
    mutate(value);
    write(path, value);
  };
  return { root, plan, change };
}

test("a worker cannot substitute or omit the shared build even with identical stage outputs", (t) => {
  const f = fixture(t);
  f.change("quality-stages.json", (record) => (record.sharedBuild.manifestSha256 = "c".repeat(64)));
  assert.throws(() => aggregateSourceCheckShards(f.root, expected), /worker preparation or build/);
  f.change("quality-stages.json", (record) => delete record.sharedBuild);
  assert.throws(() => aggregateSourceCheckShards(f.root, expected), /worker preparation or build/);
});

function firstAttemptProducers() {
  return {
    schemaVersion: 1,
    jobFilter: "latest",
    expected: { repository: "CleverC2200/dsh-gea-plugin", runId: 42, runAttempt: 1, headSha: head },
    run: { id: 42, run_attempt: 1, head_sha: head },
    pagination: { complete: true, totalCount: 2, pageCount: 1, perPage: 100 },
    jobs: [1, 2].map((id) => ({
      id,
      name: `source-checks (${id})`,
      run_id: 42,
      run_attempt: 1,
      head_sha: head,
      status: "completed",
      conclusion: "success",
    })),
  };
}

test("source workers bind a bounded shard count and reject malformed assignment", () => {
  assert.equal(sourceCheckShard({}), undefined);
  for (const count of [2, 8, 16, 20, 40])
    for (let id = 1; id <= count; id++)
      assert.deepEqual(
        sourceCheckShard({
          GEA_SOURCE_CHECK_SHARD: String(id),
          GEA_SOURCE_CHECK_SHARD_COUNT: String(count),
        }),
        { id: String(id), count },
      );
  for (const env of [
    { GEA_SOURCE_CHECK_SHARD: "1" },
    { GEA_SOURCE_CHECK_SHARD: "0", GEA_SOURCE_CHECK_SHARD_COUNT: "2" },
    { GEA_SOURCE_CHECK_SHARD: "3", GEA_SOURCE_CHECK_SHARD_COUNT: "2" },
    { GEA_SOURCE_CHECK_SHARD: "01", GEA_SOURCE_CHECK_SHARD_COUNT: "2" },
    { GEA_SOURCE_CHECK_SHARD: "1", GEA_SOURCE_CHECK_SHARD_COUNT: "41" },
  ])
    assert.throws(() => sourceCheckShard(env), /shard/);
});

test("source matrices retain small runs, reserve room for long tests and expand at six profiles per worker", () => {
  const files = Array.from({ length: 260 }, (_, i) => "tests/fixture-" + i + ".test.mjs");
  for (const [runtime, count] of [
    [4, 2],
    [30, 10],
    [66, 22],
    [69, 23],
    [70, 23],
    [124, 23],
    [131, 23],
    [138, 23],
    [139, 24],
    [200, 34],
    [216, 36],
    [234, 39],
    [235, 40],
    [245, 40],
  ]) {
    const selected = files.slice(0, runtime);
    const matrix = sourceCheckMatrix({ joint: true, files: selected, runtimeFiles: selected });
    assert.equal(matrix.shards.length, count);
  }
  assert.equal(
    sourceCheckMatrix({ joint: true, files, runtimeFiles: files.slice(0, 124) }).shards.length,
    23,
  );
});

test("large runtime selections expand within the shared account concurrency allowance", () => {
  const files = Array.from({ length: 209 }, (_, i) => `tests/fixture-${i}.test.mjs`);
  const matrix = sourceCheckMatrix({ joint: true, files, runtimeFiles: files.slice(0, 120) });
  assert.equal(matrix.shards.length, sourceCheckWorkerTarget);
  assert.deepEqual(
    matrix.shards,
    Array.from({ length: sourceCheckWorkerTarget }, (_, i) => String(i + 1)),
  );
});

test("independent actual Node workers prove complete exact-once file and case coverage", (t) => {
  const f = fixture(t);
  assert.equal(aggregateSourceCheckShards(f.root, expected).files, 4);
});

test("first-attempt producer diagnostics distinguish missing, duplicate and unsuccessful jobs", (t) => {
  const f = fixture(t);
  assert.equal(
    aggregateSourceCheckShards(f.root, { ...expected, producers: firstAttemptProducers() }).files,
    4,
  );
  for (const [condition, matches] of [
    ["missing", 0],
    ["duplicate", 2],
    ["failure", 1],
    ["cancelled", 1],
    ["in_progress", 1],
  ]) {
    const producers = firstAttemptProducers();
    if (condition === "missing") producers.jobs.pop();
    else if (condition === "duplicate") producers.jobs.push({ ...producers.jobs[1], id: 3 });
    else if (condition === "in_progress") {
      producers.jobs[1].status = "in_progress";
      producers.jobs[1].conclusion = null;
    } else producers.jobs[1].conclusion = condition;
    producers.pagination.totalCount = producers.jobs.length;
    assert.throws(
      () => aggregateSourceCheckShards(f.root, { ...expected, producers }),
      (error) => {
        assert.ok(error.message.includes(`shard=2 expectedAttempt=1 latestMatches=${matches}`));
        if (condition === "missing") assert.match(error.message, /observedJobs=\[\]/);
        else {
          assert.match(error.message, /"id":2,"name":"source-checks \(2\)","attempt":1/);
          if (condition !== "duplicate")
            assert.ok(error.message.includes(JSON.stringify(condition)), error.message);
        }
        return true;
      },
    );
  }
});

test("the aggregate CLI reports the missing hosted producer without making network requests", (t) => {
  const f = fixture(t);
  const currentHead = execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim();
  for (const id of [1, 2]) {
    const file = join(f.root, `source-checks-${id}`, "source-checks-scope.json");
    const scope = JSON.parse(readFileSync(file));
    write(file, { ...scope, head: currentHead });
  }
  const producers = firstAttemptProducers();
  producers.run.head_sha = currentHead;
  producers.jobs = [{ ...producers.jobs[0], head_sha: currentHead }];
  const api = join(f.root, "..", "hosted-api.json");
  const preload = join(f.root, "..", "hosted-api.mjs");
  write(api, producers);
  writeFileSync(
    preload,
    `import { readFileSync } from "node:fs";
const snapshot = JSON.parse(readFileSync(${JSON.stringify(api)}));
globalThis.fetch = async (url) => Response.json(String(url).includes("/jobs?")
  ? { total_count: snapshot.jobs.length, jobs: snapshot.jobs } : snapshot.run);
`,
  );
  const result = spawnSync(
    process.execPath,
    ["--import", preload, "scripts/source-check-shards.mjs", "--aggregate", f.root],
    {
      encoding: "utf8",
      env: {
        ...process.env,
        GITHUB_REPOSITORY: "CleverC2200/dsh-gea-plugin",
        GITHUB_RUN_ID: "42",
        GITHUB_RUN_ATTEMPT: "1",
        GITHUB_TOKEN: "",
      },
    },
  );
  assert.notEqual(result.status, 0);
  assert.equal(result.stdout, "");
  assert.match(result.stderr, /SOURCE_CHECK_SHARDS_REJECTED: latest successful worker producer/);
  assert.match(result.stderr, /shard=2 expectedAttempt=1 latestMatches=0/);
  assert.match(result.stderr, /observedJobs=\[\]/);
});

test("three actual workers prove the expanded assignment without missing or duplicate cases", (t) => {
  const f = fixture(t, 3);
  assert.equal(aggregateSourceCheckShards(f.root, expected).files, 17);
  rmSync(join(f.root, "source-checks-3"), { recursive: true });
  assert.throws(() => aggregateSourceCheckShards(f.root, expected), /worker inventory/);
});

test("ten actual workers aggregate numeric shard names and still reject missing workers", (t) => {
  const f = fixture(t, 10);
  assert.equal(aggregateSourceCheckShards(f.root, expected).files, 80);
  rmSync(join(f.root, "source-checks-10"), { recursive: true });
  assert.throws(() => aggregateSourceCheckShards(f.root, expected), /worker inventory/);
});

test("tools and single-file joint selections retain one complete worker", () => {
  for (const plan of [
    { joint: false, files: ["a", "b"] },
    { joint: true, files: ["a"] },
    { joint: true, files: [] },
    { joint: true, files: ["a", "b"] },
    { joint: true, files: ["a", "tests/host-config-keychain.test.mjs"] },
  ])
    assert.deepEqual(sourceCheckMatrix(plan), { parallel: false, shards: ["single"] });

  assert.throws(() => sourceCheckMatrix({}), /source plan/);
});

test("workflow preserves the reusable single job and requires independent receipts before its gate", () => {
  const { jobs } = parse(readFileSync(".github/workflows/source-quality.yml", "utf8"));
  const workers = jobs["source-checks"];
  assert.equal(
    workers.name,
    "${{ matrix.shard == 'single' && 'source-checks' || format('source-checks ({0})', matrix.shard) }}",
  );
  assert.equal(workers.strategy["fail-fast"], false);
  assert.equal(workers["timeout-minutes"], 60);
  const upload = workers.steps.find(
    (step) =>
      step.uses?.startsWith("actions/upload-artifact@") &&
      step.with.name.startsWith("source-checks-"),
  );
  assert.equal(upload.with.name, "source-checks-${{ matrix.shard }}");
  assert.equal(upload.with.overwrite, true);
  const failureArchive = workers.steps.find(
    (step) =>
      step.with?.name === "failed-source-checks-${{ matrix.shard }}-a${{ github.run_attempt }}",
  );
  assert.equal(failureArchive.if, "failure()");
  assert.ok(failureArchive.with.path.includes("quality-test-execution.json"));
  for (const receipt of [
    "source-checks-scope.json",
    "quality-stages.json",
    "quality-test-execution-plan.json",
    "quality-test-execution.json",
    "quality-test-results/",
  ])
    assert.ok(upload.with.path.split("\n").includes(receipt), receipt);
  const gate = jobs["candidate-quality"].steps;
  const aggregate = gate.findIndex((step) => step.run?.includes("--aggregate source-check-shards"));
  const final = gate.findIndex((step) => step.run?.includes("--phase final"));
  assert.ok(aggregate > 0 && aggregate < final);
  const performance = gate.findIndex((step) =>
    step.run?.includes("--source-report source-budget.json --mode in-gate"),
  );
  assert.ok(performance > final);
  assert.equal(
    gate[performance].if,
    "always() && (needs.source-plan.result != 'success' || needs.source-plan.outputs.validate != 'false')",
  );
  assert.equal(jobs["candidate-quality"].permissions.actions, "read");
  assert.ok(
    jobs["source-plan"].steps.some(
      (step) =>
        step.with?.name === "source-cost-${{ github.run_attempt }}" &&
        step.with.path.includes(".runtime/source-check-cost.json"),
    ),
  );
  assert.equal(
    gate[aggregate].if,
    "(needs.source-plan.result != 'success' || needs.source-plan.outputs.validate != 'false') && needs.source-plan.outputs.parallel == 'true' && needs.source-checks.result == 'success'",
  );
  assert.equal(gate[aggregate - 1].with.pattern, "source-checks-*");
});

for (const [name, file, mutate] of [
  [
    "moved source",
    "source-checks-scope.json",
    (x) => {
      x.head = "d".repeat(40);
    },
  ],
  [
    "duplicate assignment",
    "source-checks-scope.json",
    (x) => {
      x.shard.id = "1";
    },
  ],
  [
    "missing selection",
    "source-checks-scope.json",
    (x) => {
      x.plan = {};
    },
  ],
  [
    "different plan",
    "quality-test-execution-plan.json",
    (x) => {
      x.binding.runId = "another-run";
    },
  ],
  [
    "different build",
    "quality-stages.json",
    (x) => {
      x.artifacts.output["lib/host.js"] = "d".repeat(64);
    },
  ],
  [
    "failed check",
    "quality-stages.json",
    (x) => {
      x.stages.checks.status = "failed";
    },
  ],
  [
    "cancelled worker",
    "quality-test-execution.json",
    (x) => {
      x.status = "failed";
      x.error = "cancelled";
    },
  ],
  [
    "partial worker",
    "quality-test-execution.json",
    (x) => {
      x.terminal = false;
    },
  ],
  [
    "missing execution",
    "quality-test-execution.json",
    (x) => {
      x.results = [];
    },
  ],
  [
    "skipped test",
    "quality-test-execution.json",
    (x) => {
      x.results[0].report.files[0].counts.skipped = 1;
    },
  ],
])
  test("source aggregation rejects " + name, (t) => {
    const f = fixture(t);
    f.change(file, mutate);
    assert.throws(() => aggregateSourceCheckShards(f.root, expected));
  });

test("missing workers and another run or source cannot satisfy the source gate", (t) => {
  const f = fixture(t);
  assert.throws(
    () => aggregateSourceCheckShards(f.root, { ...expected, runId: "foreign" }),
    /worker source/,
  );
  assert.throws(
    () => aggregateSourceCheckShards(f.root, { ...expected, head: "f".repeat(40) }),
    /worker source/,
  );
  rmSync(join(f.root, "source-checks-2"), { recursive: true });
  assert.throws(() => aggregateSourceCheckShards(f.root, expected), /worker inventory/);
});

test("the public CLI rejects a source shard on other stages before preparation", () => {
  const child = spawnSync(
    process.execPath,
    ["scripts/run-quality-ci.mjs", "--source-only", "--stage", "plan"],
    {
      encoding: "utf8",
      env: { ...process.env, GEA_SOURCE_CHECK_SHARD: "1", GEA_SOURCE_CHECK_SHARD_COUNT: "2" },
    },
  );
  assert.notEqual(child.status, 0);
  assert.match(child.stderr, /SOURCE_CHECK_SHARDS_REJECTED/);
});

test("the source workflow admits workers only after successful or inapplicable policy preparation", () => {
  const workflow = parse(readFileSync(".github/workflows/source-quality.yml", "utf8"));
  const producer = workflow.jobs["dependency-policy"];
  const worker = workflow.jobs["source-checks"];
  assert.deepEqual(worker.needs, ["source-plan", "dependency-policy"]);
  assert.equal(worker.strategy["max-parallel"], 40);
  const expression = worker.if
    .replaceAll("needs.source-plan", 'needs["source-plan"]')
    .replaceAll("needs.dependency-policy", 'needs["dependency-policy"]');
  const admit = new Function("needs", "always", "return " + expression);
  for (const [source, policy, validate, mode, expected] of [
    ["success", "success", "true", "code", true],
    ["success", "skipped", "true", "code", true],
    ["success", "failure", "true", "code", false],
    ["success", "cancelled", "true", "code", false],
    ["failure", "success", "true", "code", false],
    ["success", "success", "false", "code", false],
    ["success", "success", "true", "docs", false],
  ])
    assert.equal(
      Boolean(
        admit(
          {
            "source-plan": { result: source, outputs: { validate, mode } },
            "dependency-policy": { result: policy },
          },
          () => true,
        ),
      ),
      expected,
    );
  assert.equal(
    workflow.jobs["source-plan"].outputs["dependency-policy-required"],
    "${{ steps.source-matrix.outputs.parallel }}",
  );
  assert.equal(
    producer.if,
    "needs.source-plan.outputs.validate == 'true' && needs.source-plan.outputs.engineering == 'true' && needs.source-plan.outputs.dependency-policy-required == 'true'",
  );
  const upload = producer.steps.find((step) => step.uses?.startsWith("actions/upload-artifact@"));
  assert.equal(upload.with["if-no-files-found"], "error");
  assert.equal(producer.outputs["artifact-id"], "${{ steps.upload.outputs.artifact-id }}");
  const download = worker.steps.find(
    (step) => step.with?.path === "${{ runner.temp }}/dependency-policy-input",
  );
  assert.equal(download.with["artifact-ids"], "${{ needs.dependency-policy.outputs.artifact-id }}");
  assert.equal(download.with.name, undefined);
  assert.ok(!upload.with.path.includes("node_modules"));
  const restore = worker.steps.findIndex(
    (step) => step.name === "Restore policies into this worker's private cache",
  );
  const install = worker.steps.findIndex(
    (step) => step.name === "Prepare or verify SDK through existing cache contract",
  );
  assert.ok(restore >= 0 && restore < install);
  assert.match(worker.env.PNPM_CONFIG_CACHE_DIR, /github.workspace/);
});

test("failed-only reruns aggregate original successful workers with the actual latest hosted producers", (t) => {
  const f = fixture(t, 2, { 2: "2" });
  const retry = { ...expected, runAttempt: "2" };
  const producers = {
    schemaVersion: 1,
    jobFilter: "latest",
    expected: { repository: "CleverC2200/dsh-gea-plugin", runId: 42, runAttempt: 2, headSha: head },
    run: { id: 42, run_attempt: 2, head_sha: head, run_started_at: "2026-11-02T03:46:11Z" },
    pagination: { complete: true, totalCount: 2, pageCount: 1, perPage: 100 },
    jobs: [1, 2].map((id) => ({
      id,
      name: `source-checks (${id})`,
      run_id: 42,
      run_attempt: id,
      head_sha: head,
      status: "completed",
      conclusion: "success",
      started_at: id === 1 ? "2026-11-02T03:37:16Z" : "2026-11-02T03:46:15Z",
      completed_at: id === 1 ? "2026-11-02T03:37:39Z" : "2026-11-02T03:46:40Z",
      runner_id: id + 100,
      steps: [{ name: "Execute", status: "completed", conclusion: "success" }],
    })),
  };
  producers.producerJobs = [
    {
      attempt: 1,
      jobs: producers.jobs.map((job) => ({ ...job, run_attempt: 1 })),
      pagination: producers.pagination,
    },
  ];
  producers.producerJobs[0].jobs[1].conclusion = "failure";
  assert.throws(
    () => aggregateSourceCheckShards(f.root, retry),
    (error) => {
      assert.match(error.message, /worker source/);
      assert.match(error.message, /shard=1 expectedAttempt=2 observedAttempt=1/);
      return true;
    },
  );
  assert.equal(aggregateSourceCheckShards(f.root, { ...retry, producers }).files, 4);
  producers.jobs[0].conclusion = "failure";
  assert.throws(
    () => aggregateSourceCheckShards(f.root, { ...retry, producers }),
    (error) => {
      assert.match(error.message, /producer/);
      assert.match(error.message, /shard=1 expectedAttempt=1 latestMatches=1/);
      assert.match(error.message, /"id":1,"name":"source-checks \(1\)","attempt":1/);
      assert.match(error.message, /"status":"completed","conclusion":"failure"/);
      return true;
    },
  );
  producers.jobs[0].conclusion = "success";
  producers.jobs[0].run_attempt = 2;
  producers.jobs[0].started_at = "2026-11-02T03:46:15Z";
  producers.jobs[0].completed_at = "2026-11-02T03:46:40Z";
  assert.throws(
    () => aggregateSourceCheckShards(f.root, { ...retry, producers }),
    (error) => {
      assert.match(error.message, /producer/);
      assert.match(error.message, /shard=1 expectedAttempt=1 latestMatches=1/);
      assert.match(error.message, /observedProducerAttempt=2/);
      assert.match(error.message, /"attempt":2,"status":"completed","conclusion":"success"/);
      return true;
    },
  );
  delete producers.producerJobs;
  assert.throws(
    () => aggregateSourceCheckShards(f.root, { ...retry, producers }),
    (error) => {
      assert.match(error.message, /HOSTED_PRODUCER_HISTORY_REQUIRED/);
      assert.match(error.message, /shard=1 expectedAttempt=1 latestMatches=1/);
      assert.match(error.message, /observedProducerAttempt=unknown/);
      return true;
    },
  );
});

test("a small mixed source selection uses one preparation and still assigns every file", () => {
  const files = Array.from({ length: 13 }, (_, index) => `tests/gateway-${index}.test.mjs`);
  const plan = { joint: true, files, runtimeFiles: files.slice(0, 2) };
  assert.deepEqual(sourceCheckMatrix(plan), { parallel: false, shards: ["single"] });
  const cost = sourceCheckCost({
    selection: plan,
    root: process.cwd(),
    environment: { platform: "linux", fileConcurrency: 3 },
  });
  assert.deepEqual(cost.shards.flatMap((shard) => shard.files).sort(), files.sort());
});

test("a collapsed main matrix rechecks the original scope in its worker before skipping execution", () => {
  const { jobs } = parse(readFileSync(".github/workflows/source-quality.yml", "utf8"));
  const planner = jobs["source-plan"];
  const worker = jobs["source-checks"];
  const lookup = worker.steps.find((step) => step.id === "reuse");
  const prior = planner.steps.find((step) => step.id === "prior");
  const execute = worker.steps.find((step) => step.run?.endsWith("--phase affected-check"));
  assert.equal(
    prior.if,
    "github.event_name == 'push' && steps.source-matrix.outputs.parallel == 'true'",
  );
  assert.equal(prior.env.SOURCE_ORIGINAL_SHARDS, "${{ steps.source-matrix.outputs.shards }}");
  assert.equal(
    worker.env.SOURCE_ORIGINAL_SHARDS,
    "${{ needs.source-plan.outputs.original-shards }}",
  );
  assert.equal(
    planner.outputs["original-shards"],
    "${{ steps.source-matrix.outputs.shards || '[\"single\"]' }}",
  );
  assert.equal(lookup.run, prior.run);
  assert.match(lookup.run, /source-result\.mjs --phase lookup$/);
  assert.equal(lookup.if, "needs.source-plan.outputs.engineering == 'true'");
  assert.equal(
    execute.if,
    "needs.source-plan.outputs.engineering == 'true' && steps.reuse.outputs.hit != 'true'",
  );
  assert.ok(worker.steps.indexOf(lookup) < worker.steps.indexOf(execute));
  for (const job of [planner, worker]) {
    assert.equal(job.permissions.actions, "read");
    assert.equal(job.permissions["pull-requests"], "read");
    assert.equal(job.permissions.contents, "read");
  }
});

test("shared build overlaps checkout only and requires policy success before installation", () => {
  const { jobs } = parse(readFileSync(".github/workflows/source-quality.yml", "utf8"));
  const producer = jobs["source-build"],
    worker = jobs["source-checks"],
    gate = jobs["candidate-quality"];
  assert.equal(producer.needs, "source-plan");
  assert.equal(producer.if, "needs.source-plan.outputs.parallel == 'true'");
  assert.deepEqual(producer.permissions, { contents: "read", actions: "read" });
  assert.deepEqual(worker.needs, ["source-plan", "dependency-policy"]);
  const barrier = producer.steps.findIndex((step) => step.id === "policy");
  assert.ok(barrier > producer.steps.findIndex((step) => step.id === "affected"));
  assert.equal(producer.steps[barrier].run, "node scripts/source-check-shards.mjs --await-policy");
  assert.equal(producer.steps[barrier].if, undefined);
  assert.equal(producer.steps[barrier]["continue-on-error"], undefined);
  assert.equal(
    producer.steps[barrier + 1].with["artifact-ids"],
    "${{ steps.policy.outputs.artifact-id }}",
  );
  assert.equal(
    producer.steps[barrier + 2].env.DEPENDENCY_POLICY_PRODUCER_ATTEMPT,
    "${{ steps.policy.outputs.run-attempt }}",
  );
  assert.equal(
    producer.steps[barrier + 2].env.DEPENDENCY_POLICY_RECEIPT_SHA256,
    "${{ steps.policy.outputs.receipt-sha256 }}",
  );
  assert.match(producer.steps[barrier + 2].run, /dependency-policy.mjs --restore/);
  assert.ok(
    producer.steps.findIndex((step) => step.name === "Enable build toolchain") > barrier + 2,
  );
  assert.ok(producer.steps.findIndex((step) => step.id === "build") > barrier + 2);
  assert.equal(
    jobs["dependency-policy"].steps.at(-1).name,
    "Source policy receipt ${{ steps.prepare.outputs.run-attempt }} ${{ steps.upload.outputs.artifact-id }} ${{ steps.prepare.outputs.receipt-sha256 }}",
  );
  assert.equal(
    producer.steps.filter((step) => step.run?.endsWith("--phase affected-build")).length,
    1,
  );
  const upload = producer.steps.find((step) => step.id === "build-upload");
  assert.equal(upload.with["if-no-files-found"], "error");
  assert.equal(producer.outputs["build-id"], "${{ steps.build-upload.outputs.artifact-id }}");
  assert.equal(producer.outputs["build-sha256"], "${{ steps.build.outputs.manifest-sha256 }}");
  assert.equal(
    producer.steps.at(-1).name,
    "Source build receipt ${{ github.run_attempt }} ${{ steps.build-upload.outputs.artifact-id }} ${{ steps.build.outputs.manifest-sha256 }}",
  );
  const download = worker.steps.find(
    (step) => step.with?.["artifact-ids"] === "${{ steps.shared.outputs.build-id }}",
  );
  const wait = worker.steps.find((step) => step.id === "shared");
  const check = worker.steps.find((step) => step.run?.endsWith("--phase affected-check"));
  const prepare = worker.steps.find((step) => step.run?.endsWith("--phase affected-prepare"));
  assert.equal(
    download.if,
    "needs.source-plan.outputs.parallel == 'true' && steps.reuse.outputs.hit != 'true'",
  );
  assert.equal(wait.if, download.if);
  assert.ok(
    worker.steps.indexOf(prepare) < worker.steps.indexOf(wait) &&
      worker.steps.indexOf(wait) < worker.steps.indexOf(download) &&
      worker.steps.indexOf(download) < worker.steps.indexOf(check),
  );
  assert.equal(check.env.GEA_SOURCE_BUILD_SHA256, "${{ steps.shared.outputs.build-sha256 }}");
  assert.equal(check.env.GEA_SOURCE_BUILD_ATTEMPT, "${{ steps.shared.outputs.build-attempt }}");
  assert.ok(gate.needs.includes("source-build"));
  assert.equal(
    gate.steps.find((step) => step.run?.includes("--aggregate")).env.SOURCE_BUILD_SHA256,
    "${{ needs.source-build.outputs.build-sha256 }}",
  );
});

function sourceBuildSnapshot() {
  const s = firstAttemptProducers();
  const job = s.jobs[0];
  job.name = "source-build";
  job.steps = [
    {
      name: "Source build receipt 1 123 " + "a".repeat(64),
      status: "completed",
      conclusion: "success",
    },
  ];
  return s;
}

test("worker waits for a successful producer and the gate independently binds the outputs", async () => {
  const snapshot = sourceBuildSnapshot(),
    running = sourceBuildSnapshot();
  Object.assign(running.jobs[0], { status: "in_progress", conclusion: null });
  const responses = [running, snapshot];
  const receipt = await awaitSourceBuild(
    async () => responses.shift(),
    async () => {},
  );
  const shared = { producerAttempt: "1", manifestSha256: "a".repeat(64) };
  assert.deepEqual(receipt, { ...shared, artifactId: "123" });
  const env = {
    SOURCE_BUILD_RESULT: "success",
    SOURCE_BUILD_ID: "123",
    SOURCE_BUILD_ATTEMPT: "1",
    SOURCE_BUILD_SHA256: shared.manifestSha256,
  };
  verifySourceBuildOutput(snapshot, shared, env);
  for (const key of Object.keys(env))
    assert.throws(() => verifySourceBuildOutput(snapshot, shared, { ...env, [key]: "other" }));
  assert.throws(() =>
    verifySourceBuildOutput(snapshot, { ...shared, manifestSha256: "c".repeat(64) }, env),
  );
  await assert.rejects(
    awaitSourceBuild(
      async () => running,
      async () => {},
    ),
    /SOURCE_BUILD_TIMEOUT/,
  );
});

test("failed, duplicate, stale and foreign build identities cannot reach download", () => {
  for (const mutate of [
    (s) => (s.jobs[0].conclusion = "failure"),
    (s) => (s.jobs[0].head_sha = "f".repeat(40)),
    (s) => (s.jobs[0].run_id = 55),
    (s) => (s.jobs[1].name = "source-build"),
    (s) => (s.jobs[0].steps[0].conclusion = "skipped"),
    (s) => (s.jobs[0].steps[0].name = "Source build receipt 2 123 " + "a".repeat(64)),
    (s) => (s.jobs[0].steps[0].name = "Source build receipt 1 12 bad"),
    (s) => s.jobs[0].steps.push(s.jobs[0].steps[0]),
  ]) {
    const snapshot = sourceBuildSnapshot();
    mutate(snapshot);
    assert.throws(() => publishedSourceBuild(snapshot));
  }
});

test("failed-only workers restore the actual original build from the same run", () => {
  const s = sourceBuildSnapshot();
  Object.assign(s.jobs[0], {
    runner_id: 5,
    started_at: "2026-10-26T01:00:01Z",
    completed_at: "2026-10-26T01:00:20Z",
  });
  s.producerJobs = [{ attempt: 1, pagination: s.pagination, jobs: structuredClone(s.jobs) }];
  s.run.run_attempt = s.expected.runAttempt = 2;
  for (const job of s.jobs) job.run_attempt = 2;
  assert.equal(publishedSourceBuild(s).producerAttempt, "1");
  s.producerJobs[0].jobs[0].steps = [];
  assert.throws(() => publishedSourceBuild(s));
});

test("concurrent source batches share bounded worker slots, rotate long checks and retain single-run cancellation", () => {
  const w = parse(readFileSync(".github/workflows/source-quality.yml", "utf8"));
  const job = w.jobs["source-checks"];
  assert.deepEqual(job.concurrency, {
    group:
      "gea-source-worker-${{ matrix.shard == 'single' && github.run_id || fromJSON(needs.source-plan.outputs.slots)[strategy.job-index] }}",
    queue: "max",
    "cancel-in-progress": false,
  });
  assert.equal(w.concurrency["cancel-in-progress"], true);
  assert.equal(
    w.jobs["source-plan"].outputs.slots,
    "${{ steps.source-matrix.outputs.slots || '[1]' }}",
  );
  const first = sourceWorkerSlots(27, 101);
  const second = sourceWorkerSlots(27, 102);
  assert.deepEqual(first, sourceWorkerSlots(27, 101));
  assert.notEqual(first[0], second[0]);
  assert.equal(new Set(first).size, 27);
  assert.equal(new Set([...first, ...second]).size, 32);
  assert.equal(sourceWorkerSlots(40, 1).length, 40);
  assert.equal(new Set(sourceWorkerSlots(40, 1)).size, 32);
  for (const [count, run] of [
    [0, 1],
    [41, 1],
    [2, NaN],
    [2, 0],
  ])
    assert.throws(() => sourceWorkerSlots(count, run), /SOURCE_CHECK_SHARDS_REJECTED/);
});

test("source matrices publish syntax evidence and require SDK, upstream and signed index preparation", () => {
  const { jobs } = parse(readFileSync(".github/workflows/source-quality.yml", "utf8"));
  const policy = jobs["dependency-policy"];
  const prepare = policy.steps.find((step) => step.id === "prepare");
  assert.match(prepare.run, /--phase publish-check &/);
  assert.match(prepare.run, /wait "\$checks" \|\| policy_status=\$\?/);
  assert.equal(policy.outputs["checked-source"], "${{ steps.prepare.outputs.checked-source }}");
  const worker = jobs["source-checks"];
  assert.equal(
    worker.steps.find((s) => s.name === "Check applicable repository source").env
      .GEA_CHECKED_SOURCE,
    "${{ needs.dependency-policy.outputs.checked-source }}",
  );
  for (const name of ["source-build", "source-checks"]) {
    const step = jobs[name].steps.find(
      (s) => s.name === "Prepare or verify SDK through existing cache contract",
    );
    assert.match(step.run, /quality-upstreams\.mjs --prepare/);
    assert.match(step.run, /--with-web/);
    assert.match(step.run, /--with-flock/);
    assert.match(step.run, /wait "\$upstream_pid" \|\| status=\$\?/);
    assert.match(step.run, /exit "\$status"/);
    const restore = jobs[name].steps.find((s) => s.id === "sdk-cache");
    assert.match(restore.with.key, /-web-v1/);
    assert.ok(restore.with.key.startsWith(restore.with["restore-keys"]));
    if (name === "source-checks") {
      assert.match(step.run, /timeout 300 bash -eo pipefail/);
      assert.match(step.run, /update --error-on=any/);
      assert.match(step.run, /wait "\$apt_pid" \|\| status=\$\?/);
    }
  }
});

function policySnapshot() {
  const snapshot = sourceBuildSnapshot();
  const job = snapshot.jobs[0];
  job.name = "dependency-policy";
  job.steps[0].name = job.steps[0].name.replace("Source build", "Source policy");
  return snapshot;
}

test("policy admission rejects unverified, stale and foreign outputs before the build", () => {
  const valid = policySnapshot();
  assert.deepEqual(publishedDependencyPolicy(valid), {
    artifactId: "123",
    producerAttempt: "1",
    receiptSha256: "a".repeat(64),
  });
  for (const mutate of [
    (j) => (j.conclusion = "failure"),
    (j) => (j.conclusion = "skipped"),
    (j) => (j.conclusion = "cancelled"),
    (j) => (j.head_sha = "f".repeat(40)),
    (j) => j.run_id++,
    (j) => (j.steps[0].conclusion = "skipped"),
    (j) => (j.steps[0].name = j.steps[0].name.replace("1 123", "2 123")),
    (j) => (j.steps[0].name += "a"),
    (j) => j.steps.push(j.steps[0]),
    (j) => (j.steps = []),
  ]) {
    const snapshot = policySnapshot();
    mutate(snapshot.jobs[0]);
    assert.throws(() => publishedDependencyPolicy(snapshot));
  }
  const pending = policySnapshot();
  Object.assign(pending.jobs[0], { status: "in_progress", conclusion: null });
  assert.equal(publishedDependencyPolicy(pending), null);
  const older = policySnapshot();
  Object.assign(older.jobs[0], {
    runner_id: 5,
    started_at: "2026-10-26T01:00:01Z",
    completed_at: "2026-10-26T01:00:20Z",
  });
  older.producerJobs = [
    { attempt: 1, pagination: older.pagination, jobs: structuredClone(older.jobs) },
  ];
  older.run.run_attempt = older.expected.runAttempt = 2;
  for (const job of older.jobs) job.run_attempt = 2;
  assert.equal(publishedDependencyPolicy(older).producerAttempt, "1");
  older.producerJobs[0].jobs[0].steps = [];
  assert.throws(() => publishedDependencyPolicy(older));
});

test("short build waits stay responsive and transient failures cannot manufacture a receipt", async () => {
  const pending = sourceBuildSnapshot();
  Object.assign(pending.jobs[0], { status: "in_progress", conclusion: null });
  const waits = [];
  let polls = 0;
  const receipt = await awaitSourceBuild(
    async () => {
      polls++;
      if (polls === 1) throw Error("HOSTED_API_READ_FAILED: 503");
      return polls <= 10 ? pending : sourceBuildSnapshot();
    },
    async (ms) => waits.push(ms),
  );
  assert.equal(receipt.artifactId, "123");
  assert.equal(waits.length, 10);
  assert.ok(waits.every((ms) => ms >= 2500 && ms < 3500));
  await assert.rejects(
    awaitSourceBuild(async () => {
      throw Error("HOSTED_API_READ_FAILED: 403");
    }),
    /403/,
  );
});

test("only the build job can resolve a verified policy receipt through the hosted CLI", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "policy-admission-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const output = join(dir, "output");
  const snapshot = policySnapshot();
  const api = join(dir, "run.json");
  const mock = join(dir, "mock.mjs");
  const checkout = execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim();
  snapshot.run.head_sha = checkout;
  for (const job of snapshot.jobs) job.head_sha = checkout;
  writeFileSync(
    mock,
    `import { readFileSync } from "node:fs";
const s=JSON.parse(readFileSync(${JSON.stringify(api)}));
globalThis.fetch=async url=>Response.json(String(url).includes("/jobs?")?{total_count:s.jobs.length,jobs:s.jobs}:s.run);
`,
  );
  const invoke = (job) => {
    write(api, snapshot);
    writeFileSync(output, "");
    return spawnSync(
      process.execPath,
      ["--import", mock, "scripts/source-check-shards.mjs", "--await-policy"],
      {
        encoding: "utf8",
        env: {
          ...process.env,
          GITHUB_REPOSITORY: snapshot.expected.repository,
          GITHUB_TOKEN: "",
          GITHUB_RUN_ID: "42",
          GITHUB_RUN_ATTEMPT: "1",
          GITHUB_OUTPUT: output,
          GITHUB_JOB: job,
        },
      },
    );
  };
  const ok = invoke("source-build");
  assert.equal(ok.status, 0, ok.stderr);
  assert.equal(
    readFileSync(output, "utf8"),
    "artifact-id=123\nrun-attempt=1\nreceipt-sha256=" + "a".repeat(64) + "\n",
  );
  assert.notEqual(invoke("source-checks").status, 0);
  assert.equal(readFileSync(output, "utf8"), "");
  snapshot.jobs[0].conclusion = "failure";
  assert.notEqual(invoke("source-build").status, 0);
  assert.equal(readFileSync(output, "utf8"), "");
});
