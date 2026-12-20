import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync, existsSync, chmodSync } from "node:fs";
import { join } from "node:path";
import { createServer } from "node:http";
import { once } from "node:events";
import {
  fixture,
  deadline,
  cleanupInstallFixture,
  fileReady,
  own,
  hash,
} from "./fixtures/quality-worker-inputs.mjs";

test("the early control freezes original public source-plan bytes without claiming built or installed inputs", (t) => {
  const f = fixture(t, { publicQuality: true, withShards: true, runtime: true, browser: true });
  const plan = f.quality("plan", ["--root", f.root]);
  assert.equal(plan.status, 0, plan.stderr);
  const result = f.run(
    "scripts/quality-worker-control.mjs",
    ["--mode", "freeze", "--root", f.root, "--output", join(f.root, "early.json")],
    { GITHUB_REPOSITORY: "CleverC2200/dsh-gea-plugin" },
  );
  assert.equal(result.status, 0, result.stderr);
  const control = f.read("early.json");
  assert.equal(control.scope, "source-plan-only");
  assert.deepEqual(control.plan, JSON.parse(plan.stdout));
  assert.equal(control.candidateBytes, readFileSync(join(f.root, "candidate-input.json"), "utf8"));
  assert.equal(control.metadata.sources.length, 4);
  assert.equal(control.runtime, true);
  assert.equal(control.buildSha256, undefined);
  assert.equal(control.installedDependencies, undefined);
});

async function earlyWorkerFixture(
  t,
  {
    producerState = "completed",
    earlyManagePlaywright,
    concurrency = 2,
    runtime = true,
    browser = true,
  } = {},
) {
  const f = fixture(t, {
    publicQuality: true,
    withShards: true,
    runtime,
    browser,
    earlyManagePlaywright,
    concurrency,
  });
  assert.equal(f.quality("plan", ["--root", f.root]).status, 0);
  const frozen = f.run(
    "scripts/quality-worker-control.mjs",
    ["--mode", "freeze", "--root", f.root, "--output", join(f.root, "early.json")],
    { GITHUB_REPOSITORY: "CleverC2200/dsh-gea-plugin" },
  );
  assert.equal(frozen.status, 0, frozen.stderr);
  assert.equal(f.produce().status, 0);
  const exported = f.exportBundle();
  assert.equal(exported.status, 0, exported.stderr);
  f.put("quality-worker-binding.json", readFileSync(join(f.root, "binding.json")));
  f.put("transport-export.json", exported.stdout);
  const indexed = f.run("scripts/quality-shards.mjs", [
    "--mode",
    "index",
    "--root",
    f.root,
    "--transport",
    join(f.root, "transport-export.json"),
    "--bundle",
    join(f.root, "transport.tar"),
    "--artifact-id",
    "42",
    "--output",
    join(f.root, "producer-index.json"),
  ]);
  assert.equal(indexed.status, 0, indexed.stderr);
  const control = f.read("early.json"),
    core = control.plan.binding.manifest.core;
  const expectedHead = control.plan.binding.manifest.repositories.find(
    (x) => x.repo === "dsh-gea-plugin",
  ).head;
  let producerPolled;
  const waiting = new Promise((resolve) => {
    producerPolled = resolve;
  });
  const server = createServer((request, response) => {
    f.put("api-polled", "actual worker HTTP read");
    const body = request.url.endsWith("/attempts/1")
      ? { id: 123, run_attempt: 1, head_sha: expectedHead, status: "in_progress" }
      : request.url.includes("/jobs?")
        ? {
            total_count: 1,
            jobs: [
              {
                id: 7,
                run_id: 123,
                head_sha: expectedHead,
                name: "prepare-" + core,
                status: producerState,
                conclusion: producerState === "completed" ? "success" : null,
              },
            ],
          }
        : {
            total_count: 2,
            artifacts: ["index", "bundle"].map((kind, i) => ({
              id: i + 41,
              name: `quality-a1-${kind}-${core}`,
              expired: false,
              workflow_run: { id: 123, head_sha: expectedHead },
            })),
          };
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify(body));
    if (request.url.includes("/jobs?")) producerPolled();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  f.put(
    "bin/gh",
    `#!/usr/bin/env node
import {readFileSync,writeFileSync,mkdirSync,copyFileSync,existsSync} from 'node:fs';import {join} from 'node:path';
const root=${JSON.stringify(f.root)},args=process.argv.slice(2),name=args[args.indexOf('--name')+1],out=args[args.indexOf('--dir')+1];
for(const path of ['official-latest-standard','quality-upstreams/upstream-reference/dsh-better-sidebar','candidate/dsh-agent-workbench','candidate/dsh-agent-workbench/business/inventory-apsplan/source','candidate/dsh-agent-manage'])if(!existsSync(join(root,path,'node_modules/fixture')))throw Error('five locks not prepared before receive');
if(existsSync(join(root,'candidate/dsh-gea-plugin/node_modules')))throw Error('GEA installed before GenUI transport');
mkdirSync(out,{recursive:true});if(name.includes('-index-'))copyFileSync(join(root,'producer-index.json'),join(out,'quality-index.json'));else{copyFileSync(join(root,'transport.json'),join(out,'manifest.json'));copyFileSync(join(root,'transport.tar'),join(out,'prepared.tar'))}
writeFileSync(join(root,'download-'+(name.includes('-index-')?'index':'bundle')),'actual fixture gh command');
`,
  );
  chmodSync(join(f.root, "bin/gh"), 0o755);
  f.clear();
  return { f, apiBase: "http://127.0.0.1:" + server.address().port, waiting };
}

test("early worker browser installation times out before producer wait and leaves no owned descendants", async (t) => {
  const { f, apiBase } = await earlyWorkerFixture(t);
  const run = f.earlyReceiveAsync(
    apiBase,
    { EARLY_BROWSER_CLOSURE: "1", BROWSER_SCENARIO: "hang", FIXTURE_REQUIRE_SUDO: "1" },
    ["--browser-preparation-timeout-ms", "500"],
  );
  try {
    await fileReady(join(f.root, "browser-grandchild-ready"), 15000);
    const observation = f.run(join(own, "scripts/run-quality-ci.mjs"), [
      "--stage",
      "observe",
      "--root",
      f.root,
    ]);
    assert.equal(observation.status, 0, observation.stderr);
    assert.equal(JSON.parse(observation.stdout).lastConfirmedStage, "prepare");
    assert.equal(
      JSON.parse(observation.stdout).lastConfirmedStep,
      "early-browser-system-libraries",
    );
    const result = await deadline(run.closed);
    assert.equal(result.code, 1, result.stderr);
    assert.match(result.stderr, /browser.*timed out.*500/);
    const receipt = f.read("quality-worker-inputs.json");
    assert.equal(receipt.status, "failed");
    const step = receipt.steps.find((x) => x.name === "early-browser-system-libraries");
    assert.equal(step.status, "failed");
    assert.equal(step.budgetMs, 500);
    assert.equal(receipt.tests, "not-run");
    assert.equal(
      receipt.steps.some((x) => x.name === "producer-wait"),
      false,
    );
    assert.equal(existsSync(join(f.root, "api-polled")), false);
    assert.ok(
      f.commands().some((entry) => entry.command === "sudo" && entry.args.includes("SIGKILL")),
    );
    assert.equal(existsSync(join(f.root, "tests-executed")), false);
    for (const name of ["browser-leader-ready", "browser-grandchild-ready"])
      assert.throws(() => process.kill(Number(readFileSync(join(f.root, name), "utf8")), 0), {
        code: "ESRCH",
      });
  } finally {
    cleanupInstallFixture(f, run.child);
    await run.closed;
  }
});

test("one live three-file worker prepares five independent locks before receiving this run then reaches the original tests CLI", async (t) => {
  const { f, apiBase } = await earlyWorkerFixture(t, { concurrency: 3 });
  assert.equal(f.read("early.json").plan.concurrency, 3);
  assert.equal(f.read("producer-index.json").plan.concurrency, 3);
  assert.equal(
    f.read("producer-index.json").stages.stages.checks.status,
    "passed",
    "an executable producer has passed source checks",
  );
  const started = f.earlyReceiveAsync(apiBase, { EARLY_BROWSER_CLOSURE: "1" });
  const received = await started.closed;
  assert.equal(received.code, 0, received.stdout + received.stderr);
  const record = f.read("quality-worker-inputs.json");
  assert.equal(record.status, "worker-inputs-ready");
  assert.equal(record.quality, "not-observed");
  assert.equal(record.tests, "not-run");
  assert.equal(record.steps.filter((x) => x.name.startsWith("install:")).length, 6);
  assert.ok(
    record.steps.findIndex((x) => x.name === "early-browser-system-libraries") <
      record.steps.findIndex((x) => x.name === "producer-wait"),
  );
  assert.equal(
    record.steps.find((x) => x.name === "early-browser-system-libraries").result.status,
    "executed",
  );
  assert.equal(readFileSync(join(f.root, "early-apt-executed"), "utf8"), "actual Node CLI");
  const checked = f.read("quality-stages.json");
  f.json("quality-stages.json", {
    ...checked,
    stages: { ...checked.stages, checks: { ...checked.stages.checks, status: "failed" } },
  });
  const blocked = f.quality("tests");
  assert.equal(blocked.status, 1, blocked.stdout + blocked.stderr);
  assert.match(blocked.stderr, /QUALITY_STAGE_DEPENDENCY: checks/);
  assert.equal(existsSync(join(f.root, "tests-executed")), false);
  assert.equal(f.read("quality-stages.json").stages.checks.status, "failed");
  f.json("quality-stages.json", checked);
  const quality = f.quality("tests");
  assert.equal(quality.status, 0, quality.stdout + quality.stderr);
  assert.equal(readFileSync(join(f.root, "tests-executed"), "utf8"), "actual Node test");
  const execution = f.read("quality-test-execution.json");
  assert.equal(execution.capacity.concurrency, 3);
  assert.equal(execution.capacity.status, "passed");
  assert.equal(execution.status, "passed");
  assert.equal(
    f.read("quality-stages.json").stages.checks.status,
    "passed",
    "running tests must retain the passed source checks",
  );
  const cleaned = f.run("scripts/quality-system-chrome.mjs", ["cleanup", "--root", f.root]);
  assert.equal(cleaned.status, 0, cleaned.stderr);
});

async function producerWaitReady(f, run, waiting) {
  await deadline(
    Promise.race([
      waiting,
      run.closed.then((result) => {
        throw Error("worker exited before producer wait", { cause: result });
      }),
    ]),
    "worker did not enter producer wait",
    30000,
  );
  const observation = f.run(join(own, "scripts/run-quality-ci.mjs"), [
    "--stage",
    "observe",
    "--root",
    f.root,
  ]);
  assert.equal(observation.status, 0, observation.stderr);
  const observed = JSON.parse(observation.stdout);
  assert.equal(observed.lastConfirmedStage, "prepare");
  assert.equal(observed.lastConfirmedStep, "producer-wait");
  assert.equal(observed.stageStatus, "running");
  assert.equal(observed.stepStatus, "running");
  assert.equal(observed.testsStarted, false);
}

test("early producer wait readiness preserves a worker failure before polling", async (t) => {
  const { f, apiBase, waiting } = await earlyWorkerFixture(t, {
    producerState: "in_progress",
    runtime: false,
    browser: false,
  });
  const run = f.earlyReceiveAsync(apiBase, { WRONG_MANAGER: "1" });
  try {
    await assert.rejects(producerWaitReady(f, run, waiting), (error) => {
      assert.equal(error.message, "worker exited before producer wait");
      assert.equal(error.cause.code, 1);
      assert.equal(error.cause.signal, null);
      assert.match(error.cause.stderr, /actual package manager changed: dsh-agent-manage/);
      assert.equal(existsSync(join(f.root, "api-polled")), false);
      return true;
    });
  } finally {
    cleanupInstallFixture(f, run.child);
    await run.closed;
  }
});

test("early wait cancellation fails within the same invocation without transport or an accepted resume token", async (t) => {
  const { f, apiBase, waiting } = await earlyWorkerFixture(t, {
    producerState: "in_progress",
    runtime: false,
    browser: false,
  });
  assert.equal(f.read("early.json").runtime, false);
  const run = f.earlyReceiveAsync(apiBase);
  try {
    await producerWaitReady(f, run, waiting);
    run.child.kill("SIGTERM");
    const result = await deadline(run.closed);
    assert.equal(result.code, 1, result.stderr);
    assert.match(result.stderr, /cancelled by SIGTERM/);
    const receipt = f.read("quality-worker-inputs.json");
    assert.equal(receipt.status, "failed");
    assert.equal(receipt.steps.find((x) => x.name === "producer-wait").status, "failed");
    assert.equal(
      receipt.steps.some((x) => x.name === "transport"),
      false,
    );
    assert.equal(receipt.tests, "not-run");
    for (const name of ["download-index", "download-bundle", "tests-executed"])
      assert.equal(existsSync(join(f.root, name)), false);
  } finally {
    cleanupInstallFixture(f, run.child);
    await run.closed;
  }
});

test("cancelling an actual early artifact download drains its owned descendant before failure", async (t) => {
  const { f, apiBase } = await earlyWorkerFixture(t);
  f.put(
    "bin/gh",
    `#!/usr/bin/env node
import {spawn} from 'node:child_process';import {watch} from 'node:fs';
process.on('SIGTERM',()=>{});
spawn(process.execPath,['-e',${JSON.stringify("const fs=require('node:fs');process.on('SIGTERM',()=>{});fs.writeFileSync(process.env.GITHUB_WORKSPACE+'/download-descendant',String(process.pid));fs.watch(process.env.GITHUB_WORKSPACE,()=>{if(fs.existsSync(process.env.GITHUB_WORKSPACE+'/release-download'))fs.writeFileSync(process.env.GITHUB_WORKSPACE+'/late-download','escaped');});")}],{stdio:'inherit'});
watch(process.env.GITHUB_WORKSPACE,()=>{});await new Promise(()=>{});
`,
  );
  chmodSync(join(f.root, "bin/gh"), 0o755);
  const run = f.earlyReceiveAsync(apiBase, { EARLY_BROWSER_CLOSURE: "1" });
  try {
    await fileReady(join(f.root, "download-descendant"), 15000);
    run.child.kill("SIGINT");
    const result = await deadline(run.closed);
    assert.equal(result.code, 1, result.stderr);
    assert.match(result.stderr, /cancelled by SIGINT/);
    const pid = Number(readFileSync(join(f.root, "download-descendant"), "utf8"));
    assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
    f.put("release-download", "release");
    assert.equal(existsSync(join(f.root, "late-download")), false);
    assert.equal(f.read("quality-worker-inputs.json").status, "failed");
  } finally {
    cleanupInstallFixture(f, run.child);
    await run.closed;
  }
});

test("the public source planner and final catalog reconcile original producer indexes and reject altered allocation or missing Core", async (t) => {
  const { f } = await earlyWorkerFixture(t, { concurrency: 3 });
  const control = f.read("early.json"),
    candidate = control.plan.binding.manifest;
  const expected = {
    repository: control.repository,
    cores: [candidate.core],
    runId: control.plan.binding.runId,
    runAttempt: control.plan.binding.runAttempt,
    node: control.plan.binding.node,
    groupId: JSON.parse(control.groupBytes).groupId,
    sources: candidate.repositories.map(({ repo, head }) => ({ repo, head })),
  };
  f.put("controls/one/control.json", readFileSync(join(f.root, "early.json")));
  const failedChecks = f.read("producer-index.json");
  failedChecks.stages.stages.checks.status = "failed";
  f.json("indexes/one/quality-index.json", failedChecks);
  f.put("expected.json", JSON.stringify(expected));
  const planArgs = [
    "--mode",
    "plan",
    "--controls",
    join(f.root, "controls"),
    "--expected",
    join(f.root, "expected.json"),
  ];
  const planned = f.run("scripts/quality-worker-control.mjs", [
    ...planArgs,
    "--output",
    join(f.root, "allocation.json"),
  ]);
  assert.equal(planned.status, 0, planned.stderr);
  const allocation = f.read("allocation.json");
  assert.equal(allocation.matrix.include.length, control.plan.shards.length);
  assert.ok(
    allocation.matrix.include.every(
      (x) => x.controlSha256 === hash(readFileSync(join(f.root, "early.json"))),
    ),
  );
  const catalogArgs = [
    "--mode",
    "catalog",
    "--controls",
    join(f.root, "controls"),
    "--indexes",
    join(f.root, "indexes"),
    "--allocation",
    join(f.root, "allocation.json"),
  ];
  const catalog = f.run("scripts/quality-worker-control.mjs", [
    ...catalogArgs,
    "--output",
    join(f.root, "catalog.json"),
  ]);
  assert.equal(catalog.status, 0, catalog.stderr);
  assert.ok(f.read("catalog.json").requiredJobs.includes("source-plan-" + candidate.core));
  assert.equal(f.read("catalog.json").indexes[0].plan.concurrency, 3);
  assert.equal(
    f.read("catalog.json").producerChecks,
    "failed",
    "catalog cannot promote failed checks after transport success",
  );
  allocation.matrix.include[0].shard = "forged";
  f.put("allocation.json", JSON.stringify(allocation));
  const changed = f.run("scripts/quality-worker-control.mjs", [
    ...catalogArgs,
    "--output",
    join(f.root, "changed-catalog.json"),
  ]);
  assert.equal(changed.status, 1);
  assert.match(changed.stderr, /early allocation changed/);
  f.put("expected.json", JSON.stringify({ ...expected, cores: ["a".repeat(40)] }));
  const missing = f.run("scripts/quality-worker-control.mjs", [
    ...planArgs,
    "--output",
    join(f.root, "missing.json"),
  ]);
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /Core control missing/);
});

test("only known declared incompatibility defers early APT to the original late command", async (t) => {
  const { f, apiBase } = await earlyWorkerFixture(t, { earlyManagePlaywright: "1.58.3" });
  const result = await f.earlyReceiveAsync(apiBase, { EARLY_BROWSER_CLOSURE: "1" }).closed;
  assert.equal(result.code, 0, result.stderr);
  const record = f.read("quality-worker-inputs.json");
  assert.equal(
    record.steps.find((x) => x.name === "early-browser-system-libraries").result.status,
    "deferred",
  );
  assert.equal(existsSync(join(f.root, "early-apt-executed")), false);
  assert.ok(f.commands().some((x) => x.args.includes("install-deps")));
  assert.equal(record.steps.find((x) => x.name === "browser-availability").status, "passed");
  assert.equal(f.run("scripts/quality-system-chrome.mjs", ["cleanup", "--root", f.root]).status, 0);
});

test("early APT failures and before/after package drift cannot fall back to a late successful command", async (t) => {
  for (const [variable, expected] of [
    ["FAIL_EARLY_APT", /19/],
    ["MUTATE_EARLY_BROWSER", /changed its shipped packages/],
    ["MUTATE_EARLY_WIRING", /changed its shipped packages/],
    ["MUTATE_LATE_BROWSER", /differs from executed early CLI/],
    ["EARLY_GROUP_DRIFT", /received plan\/group bytes differ/],
  ]) {
    await t.test(variable, async (t) => {
      const { f, apiBase } = await earlyWorkerFixture(t);
      if (variable === "EARLY_GROUP_DRIFT") {
        const control = f.read("early.json");
        control.groupBytes = JSON.stringify({ ...JSON.parse(control.groupBytes), foreign: true });
        f.json("early.json", control);
      }
      const result = await f.earlyReceiveAsync(apiBase, {
        EARLY_BROWSER_CLOSURE: "1",
        [variable]: "1",
      }).closed;
      assert.equal(result.code, 1, result.stdout + result.stderr);
      assert.match(result.stderr, expected);
      const record = f.read("quality-worker-inputs.json");
      assert.equal(record.status, "failed");
      assert.equal(record.tests, "not-run");
      assert.equal(
        record.steps.some((x) => x.name === "browser-availability"),
        false,
      );
      assert.equal(
        record.steps.some((x) => x.name === "browser-system-libraries"),
        false,
      );
    });
  }
});
