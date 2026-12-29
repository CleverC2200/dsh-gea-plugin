import test from "node:test";
import assert from "node:assert/strict";
import {
  readFileSync,
  writeFileSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  realpathSync,
  existsSync,
  statSync,
} from "node:fs";
import { join, dirname } from "node:path";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import { createWorkerBinding } from "./quality-worker-inputs.mjs";
import {
  own,
  hash,
  fixture,
  workbenchSource,
  deadline,
  cleanupInstallFixture,
  fileReady,
} from "./quality-worker-fixture.mjs";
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

test("the producer binding fixes actual sources, SDK builder and original execution inputs while retaining failed checks", (t) => {
  const f = fixture(t);
  const stages = f.read("quality-stages.json");
  stages.stages.checks.status = "failed";
  f.json("quality-stages.json", stages);
  const result = f.produce();
  assert.equal(result.status, 0, result.stderr);
  const original = readFileSync(join(f.root, "binding.json"));
  const second = f.produce();
  assert.equal(second.status, 0, second.stderr);
  assert.deepEqual(
    readFileSync(join(f.root, "binding.json")),
    original,
    "binding must remain byte-stable for producer export and later index creation",
  );
  const b = f.read("binding.json");
  const prior = Object.fromEntries(
    Object.keys(f.bindingEnvironment).map((key) => [key, process.env[key]]),
  );
  try {
    Object.assign(process.env, f.bindingEnvironment);
    assert.deepEqual(
      createWorkerBinding({
        root: f.root,
        executionPlan: f.read("quality-test-execution-plan.json"),
        stages: f.read("quality-stages.json"),
      }),
      b,
    );
  } finally {
    for (const [key, value] of Object.entries(prior))
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
  }
  assert.equal(b.planSha256, f.read("quality-test-execution-plan.json").planSha256);
  assert.equal(
    b.worker.sdkIdentity.builder,
    hash(readFileSync(join(f.manage, "scripts/prepare-official-sdk.mjs"))),
  );
  assert.equal(b.worker.environment.imageVersion, "fixture-image");
  assert.equal(f.read("quality-stages.json").stages.checks.status, "failed");
  assert.ok(b.worker.sources.some((x) => x.packageManager === "pnpm@11.17.0"));
});

test("the five-parameter worker CLI restores original bytes and installs every lock in an independent source-only worker without compiling", (t) => {
  const f = fixture(t);
  assert.equal(f.produce().status, 0);
  const exported = f.exportBundle();
  assert.equal(exported.status, 0, exported.stderr);
  const input = readFileSync(join(f.root, "candidate-input.json"));
  f.clear();
  const result = f.receive();
  assert.equal(result.status, 0, result.stdout + result.stderr);
  const receipt = f.read("quality-worker-inputs.json");
  assert.equal(receipt.status, "worker-inputs-ready");
  assert.equal(receipt.quality, "not-observed");
  assert.equal(receipt.tests, "not-run");
  assert.ok(receipt.resources.availableParallelism >= 1);
  assert.ok(receipt.resources.totalMemoryBytes > 0);
  assert.ok(receipt.bundleBytes > 0);
  assert.deepEqual(readFileSync(join(f.root, "candidate-input.json")), input);
  assert.ok(
    readFileSync(join(f.root, "candidate/dsh-agent-workbench/.git"), "utf8").includes(f.root),
  );
  const installs = f.commands().filter((x) => x.args.includes("ci") || x.args.includes("install"));
  assert.equal(installs.length, 4);
  assert.equal(new Set(installs.map((x) => realpathSync(join(x.cwd, "node_modules")))).size, 4);
  assert.ok(installs.every((x) => x.args.includes("--ignore-scripts")));
  assert.ok(installs.some((x) => x.cwd === f.manage && x.command === "corepack"));
  assert.ok(
    installs.some(
      (x) => x.cwd === join(f.root, "candidate/dsh-agent-workbench") && x.command === "npm",
    ),
  );
  assert.ok(
    receipt.steps.every(
      (x) => x.status === "passed" && x.durationMs >= 0 && x.finishedAt >= x.startedAt,
    ),
  );
});

test("source drift while dependencies install never becomes worker ready", (t) => {
  const f = fixture(t);
  assert.equal(f.produce().status, 0);
  assert.equal(f.exportBundle().status, 0);
  f.clear();
  const r = f.receive({ MUTATE_SOURCE: "1" });
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.equal(f.read("quality-worker-inputs.json").status, "failed");
});

test("old run, image, Node, source head, original lock and SDK builder changes reject before any install", (t) => {
  for (const scenario of ["run", "image", "node", "head", "lock", "builder"]) {
    const f = fixture(t);
    assert.equal(f.produce().status, 0);
    assert.equal(f.exportBundle().status, 0);
    f.clear();
    const env = {};
    if (scenario === "run") env.GITHUB_RUN_ATTEMPT = "2";
    if (scenario === "image") env.ImageOS = "other-os-image";
    if (scenario === "node") env.FIXTURE_NODE = "24.0.0";
    if (scenario === "head") {
      f.put("source/dsh-agent-workbench/README.md", "new source");
      f.commit(f.wb);
    }
    if (scenario === "lock") f.put("candidate/dsh-agent-manage/pnpm-lock.yaml", "changed lock");
    if (scenario === "builder")
      f.put(
        "candidate/dsh-agent-manage/scripts/prepare-official-sdk.mjs",
        'throw Error("substituted builder")',
      );
    const r = f.receive(env);
    assert.equal(r.status, 1, scenario);
    assert.equal(f.read("quality-worker-inputs.json").status, "failed");
    assert.ok(
      !existsSync(join(f.root, "commands.jsonl")),
      scenario + " installed before rejecting",
    );
  }
});

test("a producer SDK receipt cannot self-authorize its builder and a missing output cannot trigger compilation", (t) => {
  for (const scenario of ["identity", "missing"]) {
    const f = fixture(t);
    assert.equal(f.produce().status, 0);
    if (scenario === "identity") {
      const receipt = f.read("official-latest-standard/.git/dsh-sdk-artifacts.json");
      receipt.identity.builder = "f".repeat(64);
      f.json("official-latest-standard/.git/dsh-sdk-artifacts.json", receipt);
    }
    assert.equal(f.exportBundle().status, 0);
    f.clear();
    if (scenario === "missing")
      f.put("transport.tar", readFileSync(join(f.root, "transport.tar")).subarray(0, 100));
    const r = f.receive();
    assert.equal(r.status, 1, scenario);
    assert.equal(f.read("quality-worker-inputs.json").status, "failed");
    if (scenario === "identity") assert.match(r.stderr, /SDK_CACHE_IDENTITY_MISMATCH/);
    else assert.match(r.stderr, /bundle hash changed/);
    assert.ok(!f.commands().some((x) => x.args.includes("build") || x.args.includes("--prepare")));
  }
});

test("an install failure is recorded and cannot be reported as worker ready", (t) => {
  const f = fixture(t);
  assert.equal(f.produce().status, 0);
  assert.equal(f.exportBundle().status, 0);
  f.clear();
  const r = f.receive({ FAIL_INSTALL: "1" });
  assert.equal(r.status, 1);
  const record = f.read("quality-worker-inputs.json");
  assert.equal(record.status, "failed");
  assert.equal(record.steps.find((x) => x.name === "install:official-core").status, "failed");
  assert.ok(!record.steps.some((x) => x.name === "sdk-cache"));
});

test("runtime workers install the inherited npm inventory lock separately and assemble frozen Workbench assets", (t) => {
  const f = fixture(t, { runtime: true });
  const made = f.produce();
  assert.equal(made.status, 0, made.stderr);
  const exported = f.exportBundle();
  assert.equal(exported.status, 0, exported.stderr);
  f.clear();
  const r = f.receive();
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const record = f.read("quality-worker-inputs.json");
  assert.equal(record.status, "worker-inputs-ready");
  assert.equal(
    f.commands().filter((x) => x.args.includes("ci") || x.args.includes("install")).length,
    5,
  );
  assert.ok(existsSync(join(f.root, "prepared-workbench-assets/lib/host.js")));
  assert.ok(!existsSync(join(f.root, "prepared-workbench-assets/.git")));
  assert.equal(
    readFileSync(
      join(
        f.root,
        "prepared-workbench-assets/lib/business/inventory-aqkc/skills/inventory-policy/SKILL.md",
      ),
      "utf8",
    ),
    "Only admitted inventory rows may be read.\n",
  );
  assert.ok(record.steps.some((x) => x.name === "workbench-assets" && x.status === "passed"));
});

for (const signal of [null, "SIGTERM", "SIGINT"]) {
  test(
    "worker browser installation " +
      (signal ?? "timeout") +
      " reaps its owned descendants before readiness",
    async (t) => {
      const f = fixture(t, { browser: true });
      assert.equal(f.produce().status, 0);
      assert.equal(f.exportBundle().status, 0);
      f.clear();
      const browserLaunches = readFileSync(join(f.root, "browser-launches.jsonl"), "utf8");
      const run = f.receiveAsync(
        { BROWSER_SCENARIO: "hang", FIXTURE_REQUIRE_SUDO: "1" },
        undefined,
        ["--browser-preparation-timeout-ms", signal ? "5000" : "500"],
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
        assert.equal(JSON.parse(observation.stdout).lastConfirmedStep, "browser-system-libraries");
        if (signal) run.child.kill(signal);
        const r = await deadline(run.closed);
        assert.equal(r.code, 1, r.stderr);
        assert.match(
          r.stderr,
          signal ? new RegExp("cancelled by " + signal) : /browser.*timed out.*500/,
        );
        assert.match(r.stdout, /browser install output/);
        assert.match(r.stderr, /browser install diagnostic/);
        const receipt = f.read("quality-worker-inputs.json");
        assert.equal(receipt.status, "failed");
        assert.equal(receipt.tests, "not-run");
        const cleanup = f.commands().filter((entry) => entry.command === "sudo");
        assert.ok(cleanup.some((entry) => entry.args.includes("SIGKILL")));
        for (const command of cleanup)
          assert.equal(
            command.args.at(-1),
            "-" + readFileSync(join(f.root, "browser-leader-ready"), "utf8"),
          );
        assert.equal(
          receipt.steps.find((x) => x.name === "browser-system-libraries").status,
          "failed",
        );
        assert.equal(readFileSync(join(f.root, "browser-launches.jsonl"), "utf8"), browserLaunches);
        for (const name of ["browser-leader-ready", "browser-grandchild-ready"]) {
          const pid = Number(readFileSync(join(f.root, name), "utf8"));
          assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
        }
      } finally {
        cleanupInstallFixture(f, run.child);
        await run.closed;
      }
    },
  );
}

test("each browser worker prepares system libraries and probes both system Chrome and received Chromium before readiness", (t) => {
  const f = fixture(t, { browser: true });
  const made = f.produce();
  assert.equal(made.status, 0, made.stderr);
  const exported = f.exportBundle();
  assert.equal(exported.status, 0, exported.stderr);
  f.clear();
  const r = f.receive();
  assert.equal(r.status, 0, r.stderr);
  assert.ok(
    existsSync(join(f.root, "browser-launches.jsonl")),
    "worker did not probe its actual browser boundary",
  );
  const launches = readFileSync(join(f.root, "browser-launches.jsonl"), "utf8")
    .trim()
    .split("\n")
    .map(JSON.parse);
  assert.equal(launches.length, 3);
  launches.shift();
  assert.equal(launches[0].channel, "chrome");
  assert.equal(launches[1].channel, undefined);
  assert.ok(f.commands().some((x) => x.args.includes("install-deps")));
  const record = f.read("quality-worker-inputs.json");
  assert.ok(
    record.steps.some((x) => x.name === "browser-system-libraries" && x.status === "passed"),
  );
  assert.equal(
    record.steps.find((x) => x.name === "browser-availability").result.chromeVersion,
    "Google Chrome 154.0.8037.97",
  );
});

test("missing VM browser libraries, unavailable browsers and system Chrome drift cannot become ready", (t) => {
  for (const extra of [
    { FAIL_SYSTEM_LIBS: "1" },
    { FAIL_BROWSER: "1" },
    { CHROME_VERSION: "Chrome other version" },
  ]) {
    const f = fixture(t, { browser: true });
    assert.equal(f.produce().status, 0);
    assert.equal(f.exportBundle().status, 0);
    f.clear();
    const r = f.receive(extra);
    assert.equal(r.status, 1, JSON.stringify(extra));
    const receipt = f.read("quality-worker-inputs.json");
    assert.equal(receipt.status, "failed");
    assert.ok(
      receipt.steps.some(
        (x) =>
          (x.name.startsWith("browser-") || x.name === "system-chrome-mount") &&
          x.status === "failed",
      ),
    );
    assert.ok(!f.commands().some((x) => x.args.includes("install") && x.args.includes("chromium")));
  }
});

test("the real selector maps the shared worker implementation to both public CLI contracts", async (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "worker-policy-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const git = (cwd, ...args) => {
    const r = spawnSync("git", ["-C", cwd, ...args], { encoding: "utf8" });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout.trim();
  };
  const put = (cwd, file, body) => {
    mkdirSync(dirname(join(cwd, file)), { recursive: true });
    writeFileSync(join(cwd, file), body);
  };
  const commit = (cwd) => {
    git(cwd, "add", ".");
    git(
      cwd,
      "-c",
      "user.name=fixture",
      "-c",
      "user.email=fixture@invalid",
      "commit",
      "-qm",
      "fixture",
    );
    return git(cwd, "rev-parse", "HEAD");
  };
  const repositories = ["dsh-agent-workbench", "dsh-agent-manage", "dsh-gea-plugin"].map((repo) => {
    const path = join(root, repo);
    mkdirSync(path);
    git(path, "init", "-q");
    put(path, "README.md", "fixture");
    return { repo, path, head: commit(path) };
  });
  const ownRepo = repositories[2];
  const policy = JSON.parse(readFileSync(join(own, "scripts/ci-test-policy.json")));
  policy.tests = policy.tests.filter((file) => !file.startsWith("desktop/"));
  delete policy.testOwners;
  policy.required = ["tests/required.test.mjs"];
  put(ownRepo.path, "scripts/ci-test-policy.json", JSON.stringify(policy));
  put(ownRepo.path, "scripts/quality-peer-baseline.json", JSON.stringify({ repositories }));
  for (const file of [
    "tests/required.test.mjs",
    ...policy.versionTests,
    ...(policy.companionPeerTests ?? []),
    ...policy.browserFixtures,
    ...policy.tests.filter((file) => !file.includes("*")),
    "scripts/quality-worker-early.test.mjs",
    "scripts/quality-worker-inputs.test.mjs",
    "scripts/quality-worker-install.test.mjs",
    "scripts/quality-prepared-inputs.test.mjs",
    "tests/unrelated.test.mjs",
    "tests/unrelated.contract.mjs",
    "tests/unrelated.browser.mjs",
  ])
    put(ownRepo.path, file, "export const fixture=true;");
  ownRepo.head = commit(ownRepo.path);
  const base = ownRepo.head;
  put(ownRepo.path, "scripts/quality-worker-inputs.mjs", "export const worker=true;");
  ownRepo.head = commit(ownRepo.path);
  const { selectCiTests } = await import(
    pathToFileURL(join(workbenchSource, "scripts/ci-test-plan.mjs"))
  );
  const plan = selectCiTests({ repositories, repo: ownRepo.repo, base });
  assert.deepEqual(plan.reasons[ownRepo.repo + "/scripts/quality-worker-inputs.mjs"], [
    "scripts/quality-worker-early.test.mjs",
    "scripts/quality-worker-inputs.test.mjs",
    "scripts/quality-worker-install.test.mjs",
    "scripts/run-quality-ci-stages.test.mjs",
    "scripts/run-quality-ci.test.mjs",
  ]);
  assert.ok(plan.files.includes("scripts/quality-worker-inputs.test.mjs"));
  assert.ok(!plan.files.includes("tests/unrelated.test.mjs"));
  assert.ok(!plan.files.includes("tests/unrelated.browser.mjs"));
  put(ownRepo.path, "scripts/quality-runner-environment.mjs", "export const environment=true;");
  ownRepo.head = commit(ownRepo.path);
  const environmentPlan = selectCiTests({ repositories, repo: ownRepo.repo, base });
  assert.deepEqual(
    environmentPlan.reasons[ownRepo.repo + "/scripts/quality-runner-environment.mjs"],
    [
      "scripts/quality-prepared-inputs.test.mjs",
      "scripts/quality-worker-early.test.mjs",
      "scripts/quality-worker-inputs.test.mjs",
      "scripts/quality-worker-install.test.mjs",
    ],
  );
  put(ownRepo.path, "scripts/unknown-worker.py", "# not mapped");
  ownRepo.head = commit(ownRepo.path);
  assert.throws(
    () => selectCiTests({ repositories, repo: ownRepo.repo, base }),
    /CI_TEST_IMPACT_UNMAPPED/,
  );
});

test("a transported execution plan cannot drift from the opaque producer binding even with a valid tar", (t) => {
  const f = fixture(t);
  assert.equal(f.produce().status, 0);
  const plan = f.read("quality-test-execution-plan.json");
  plan.planSha256 = "f".repeat(64);
  f.json("quality-test-execution-plan.json", plan);
  assert.equal(f.exportBundle().status, 0);
  f.clear();
  const r = f.receive();
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.equal(f.read("quality-worker-inputs.json").status, "failed");
  assert.ok(!f.commands().some((x) => x.args.includes("install") || x.args.includes("ci")));
});

test("the actual producer binding and index CLI preserve the exact bytes consumed by a source-only worker", (t) => {
  const f = fixture(t, { withShards: true, browser: true, runtime: true, publicQuality: true });
  const prepared = f.run("scripts/quality-shards.mjs", [
    "--mode",
    "prepare-browser",
    "--root",
    f.root,
  ]);
  assert.equal(prepared.status, 0, prepared.stderr);
  const made = f.produce();
  assert.equal(made.status, 0, made.stderr);
  const bound = f.run("scripts/quality-shards.mjs", [
    "--mode",
    "binding",
    "--root",
    f.root,
    "--output",
    join(f.root, "quality-worker-binding.json"),
  ]);
  assert.equal(bound.status, 0, bound.stderr);
  const original = readFileSync(join(f.root, "quality-worker-binding.json"));
  f.put("binding.json", original);
  const exported = f.exportBundle();
  assert.equal(exported.status, 0, exported.stderr);
  f.put("transport-export.json", exported.stdout);
  const admit = f.run("--input-type=module", [
    "-e",
    `import {readFinalGroup} from ${JSON.stringify(join(f.wb, "scripts/candidate-input.mjs"))};import {writeFileSync} from 'node:fs';const group=await readFinalGroup({input:${JSON.stringify(join(f.root, "candidate-input.json"))},sha256:${JSON.stringify(hash(readFileSync(join(f.root, "candidate-input.json"))))},checkout:${JSON.stringify(f.gea)},repo:'dsh-gea-plugin',coreSource:${JSON.stringify(f.coreSource)}});writeFileSync(${JSON.stringify(join(f.root, "quality-source-admission.json"))},JSON.stringify(group.receipt));`,
  ]);
  assert.equal(admit.status, 0, admit.stderr);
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
    join(f.root, "quality-index.json"),
  ]);
  assert.equal(indexed.status, 0, indexed.stderr);
  const index = f.read("quality-index.json");
  assert.deepEqual(Buffer.from(index.bindingBytes), original);
  assert.deepEqual(index.binding, JSON.parse(original));
  assert.equal(index.bundleBytes, statSync(join(f.root, "transport.tar")).size);
  f.clear();
  rmSync(join(f.root, "binding.json"));
  f.put("binding.json", index.bindingBytes);
  const received = f.receive({
    ImageVersion: "fixture-image-next",
    SYSTEM_CHROME_VERSION: "155.0.8059.39",
  });
  assert.equal(received.status, 0, received.stderr);
  const record = f.read("quality-worker-inputs.json");
  assert.equal(record.bindingSha256, hash(Buffer.from(index.bindingBytes)));
  assert.equal(record.bundleBytes, index.bundleBytes);
  assert.equal(record.status, "worker-inputs-ready");
  assert.equal(record.chromeObservation.version, "Google Chrome 155.0.8059.39");
  assert.equal(
    record.steps.find((x) => x.name === "browser-availability").result.chromeVersion,
    "Google Chrome 154.0.8037.97",
  );
  assert.equal(f.read("mount-state.json").readonly, true);
  assert.equal(index.binding.worker.browser.systemChrome.sourceRootMode, 0o775);
  assert.equal(statSync(join(f.root, ".quality-system-chrome")).mode & 0o7777, 0o755);
  assert.equal(statSync(join(f.root, ".quality-system-chrome/empty-locale")).mode & 0o7777, 0o755);
  assert.equal(record.environment.producer.imageVersion, "fixture-image");
  assert.equal(record.environment.consumer.imageVersion, "fixture-image-next");
  const consumer = f.run(join(f.manage, "scripts/prepare-official-sdk.mjs"), [
    "--core",
    join(f.root, "official-latest-standard"),
    "--core-head",
    index.candidate.core,
    "--consumer",
    f.gea,
  ]);
  assert.equal(consumer.status, 0, consumer.stderr);
  assert.equal(JSON.parse(consumer.stdout).status, "prepared");
  assert.ok(JSON.parse(consumer.stdout).artifacts.length > 0);

  f.put("candidate/dsh-gea-plugin/lib/combination.json", "GEA lib metadata");
  f.put("candidate/dsh-agent-manage/lib/combination.json", "Manage lib metadata");
  const tested = f.quality("tests", [
    "--execution-plan",
    join(f.root, "quality-test-execution-plan.json"),
    "--test-shard",
    "1",
  ]);
  assert.equal(tested.status, 0, tested.stdout + tested.stderr);
  assert.equal(readFileSync(join(f.root, "tests-executed"), "utf8"), "actual Node test");
  assert.equal(f.read("quality-test-execution.json").status, "passed");
  const sdk = f.commands().find((x) => x.command === "sdk-consumer");
  assert.ok(sdk.args.includes("--with-web"));
  assert.ok(sdk.args.includes("--with-flock"));
  assert.ok(!sdk.args.includes("--prepare"));

  rmSync(join(f.root, "tests-executed"));
  f.json("quality-stages.json", index.stages);
  f.put("candidate/dsh-agent-manage/client/client.js.map", "changed after worker readiness");
  const changed = f.quality("tests", [
    "--execution-plan",
    join(f.root, "quality-test-execution-plan.json"),
    "--test-shard",
    "1",
  ]);
  assert.equal(changed.status, 1, changed.stdout + changed.stderr);
  assert.match(changed.stderr, /QUALITY_STAGE_ARTIFACT_CHANGED.*dsh-agent-manage\/client/);
  assert.equal(existsSync(join(f.root, "tests-executed")), false);
  f.json("quality-stages.json", index.stages);
  f.put("candidate/dsh-agent-manage/client/client.js.map", "fixed public sourcemap");
  f.put("candidate/dsh-agent-manage/client/combination.json", "unexpected client metadata");
  const extra = f.quality("tests", [
    "--execution-plan",
    join(f.root, "quality-test-execution-plan.json"),
    "--test-shard",
    "1",
  ]);
  assert.equal(extra.status, 1, extra.stdout + extra.stderr);
  assert.match(extra.stderr, /QUALITY_STAGE_ARTIFACT_REQUIRED: exact Manage client outputs/);
  assert.equal(existsSync(join(f.root, "tests-executed")), false);
  const cleanup = f.run("scripts/quality-system-chrome.mjs", ["cleanup", "--root", f.root]);
  assert.equal(cleanup.status, 0, cleanup.stderr);
});

test("worker independently reads Linux OS and ABI and rejects drift or missing facts before source preparation or install", (t) => {
  const cases = [{ FIXTURE_OS_RELEASE: "MISSING" }, { FIXTURE_GLIBC: "2.40" }];
  for (const environment of cases) {
    const f = fixture(t, { browser: true });
    const producer = f.produce();
    assert.equal(producer.status, 0, producer.stderr);
    assert.equal(f.exportBundle().status, 0);
    f.clear();
    const r = f.receive(environment);
    assert.equal(r.status, 1, JSON.stringify(environment));
    const record = f.read("quality-worker-inputs.json");
    assert.equal(record.status, "failed");
    assert.ok(!record.steps.some((step) => step.name === "sdk-source"));
    assert.ok(!existsSync(join(f.root, "commands.jsonl")));
    if (environment.FIXTURE_GLIBC === "2.40") {
      assert.equal(record.environment.producer.glibc, "2.39");
      assert.equal(record.environment.consumer.glibc, "2.40");
      assert.equal(record.chromeObservation.version, "Google Chrome 154.0.8037.97");
      assert.equal(record.chromeObservation.status, "observed");
    }
  }
});
