import test from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";

test("the public quality CLI rejects an unknown stage before preparation", () => {
  const result = spawnSync(process.execPath, ["scripts/run-quality-ci.mjs", "--stage", "unknown"], {
    encoding: "utf8",
  });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /QUALITY_STAGE_REQUIRED/);
});

test("the public observe stage reports unknown for missing or unreadable evidence", (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "quality-observe-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const bytes of [null, "not JSON", JSON.stringify({ schemaVersion: 1, stages: {} })]) {
    if (bytes !== null) writeFileSync(join(root, "quality-stages.json"), bytes);
    const result = spawnSync(
      process.execPath,
      ["scripts/run-quality-ci.mjs", "--stage", "observe", "--root", root],
      { encoding: "utf8" },
    );
    assert.equal(result.status, 0, result.stderr);
    const observed = JSON.parse(result.stdout);
    assert.equal(observed.status, "unknown");
    assert.equal(observed.lastConfirmedStage, null);
    assert.equal(observed.testsStarted, null);
    assert.equal(existsSync(join(root, "quality-checks.json")), false);
    if (bytes !== null)
      assert.equal(readFileSync(join(root, "quality-stages.json"), "utf8"), bytes);
  }
});

import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
  appendFileSync,
  watch,
} from "node:fs";
import { resolve, join, dirname } from "node:path";
import { tmpdir } from "node:os";
import { createHash } from "node:crypto";
const hash = (bytes) => createHash("sha256").update(bytes).digest("hex");
const sourceRoot = resolve(import.meta.dirname, "..");
const fixtureSourceFiles = [
  "build-admission.mjs",
  "run-quality-ci.mjs",
  "quality-source-checks.mjs",
  "quality-ci-stages.mjs",
  "quality-docs.mjs",
  "quality-hosted-budget.mjs",
  "quality-hosted-run.mjs",
  "run-quality-checks.mjs",
  "quality-upstreams.mjs",
  "quality-upstreams.json",
  "quality-workbench.mjs",
  "source-profile.mjs",
  "source-combination-integrity.mjs",
  "source-composition.mjs",
  "supported-cores.mjs",
  "ci-platform-tests.mjs",
  "quality-test-reporter.mjs",
  "quality-test-execution.mjs",
  "quality-test-node-runner.mjs",
  "source-check-shards.mjs",
  "quality-test-timings.mjs",
  "quality-shards.mjs",
  "quality-worker-inputs.mjs",
  "quality-worker-control.mjs",
  "quality-prepared-inputs.mjs",
  "quality-prepared-tar.py",
  "quality-runner-environment.mjs",
  "quality-system-chrome.mjs",
  "fixtures/quality-ci-commands.mjs",
  "fixtures/quality-browser-install.cjs",
  "fixtures/delivery-history/navigation-r7-setup-failure.json.raw",
];
function fixture(
  t,
  {
    additionalTests = [],
    docs = false,
    docsWhitespace = false,
    macos = false,
    browser = false,
    runtime = false,
    platform,
  } = {},
) {
  const job = realpathSync(mkdtempSync(join(tmpdir(), "gea-ci-stages-")));
  t.after(() => rmSync(job, { recursive: true, force: true }));
  const write = (file, value) => {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, value);
  };
  const json = (file, value) => write(file, JSON.stringify(value));
  const git = (cwd, ...args) => {
    const result = spawnSync("git", args, { cwd, encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  };
  const commit = (cwd) => {
    git(cwd, "init", "-q");
    git(cwd, "add", ".");
    git(
      cwd,
      "-c",
      "user.name=fixture",
      "-c",
      "user.email=fixture@invalid",
      "commit",
      "-qm",
      "frozen fixture source",
    );
    git(cwd, "remote", "add", "source", "https://example.invalid/" + cwd.split("/").at(-1));
    return git(cwd, "rev-parse", "HEAD");
  };
  const gea = join(job, "candidate/dsh-gea-plugin"),
    manage = join(job, "candidate/dsh-agent-manage"),
    workbench = join(job, "source/dsh-agent-workbench"),
    core = join(job, "source/official-core");

  const loader = "tests/fixtures/workbench-source.mjs";
  write(join(gea, loader), readFileSync(join(sourceRoot, loader)));
  for (const file of fixtureSourceFiles)
    write(join(gea, "scripts", file), readFileSync(join(sourceRoot, "scripts", file)));
  const workbenchSource =
    process.env.GEA_FINAL_GROUP_WORKBENCH_SOURCE ?? resolve(sourceRoot, "../dsh-agent-workbench");
  const manageSource =
    process.env.GEA_FINAL_GROUP_MANAGE_SOURCE ?? resolve(sourceRoot, "../dsh-agent-manage");
  for (const file of ["candidate-input.mjs", "ci-test-plan.mjs"]) {
    mkdirSync(join(workbench, "scripts"), { recursive: true });
    copyFileSync(join(workbenchSource, "scripts", file), join(workbench, "scripts", file));
  }
  for (const file of ["prepare-official-sdk.mjs", "sdk-artifact-cache.mjs"]) {
    mkdirSync(join(manage, "scripts"), { recursive: true });
    copyFileSync(join(manageSource, "scripts", file), join(manage, "scripts", file));
  }
  write(join(core, "pnpm-lock.yaml"), "fixture original core lock\n");
  json(join(core, "package.json"), {
    packageManager: "pnpm@11.11.0",
    ...(docs ? { scripts: { "fixture:core": "node --version" } } : {}),
  });
  if (runtime) write(join(core, ".gitignore"), "apps/web/dist/\n");
  const coreHead = commit(core);
  json(join(gea, "scripts/supported-cores.json"), [
    {
      head: coreHead,
      nodeMajor: 24,
      lockSha256: hash(readFileSync(join(core, "pnpm-lock.yaml"))),
      packageManager: "pnpm@11.11.0",
    },
  ]);
  const fixed = JSON.parse(readFileSync(join(gea, "scripts/quality-upstreams.json")));
  for (const [name, definition] of [
    ["dsh-genui", fixed.genui],
    ["dsh-better-sidebar", fixed.sidebar],
  ]) {
    const root = join(job, "quality-upstreams/upstream-reference", name);
    json(join(root, "package.json"), {
      name: name === "dsh-genui" ? "@changfenhuang/dsh-genui" : name,
      packageManager: "pnpm@11.8.0",
      main: "lib/host.js",
      types: "lib/types/host.d.ts",
    });
    write(join(root, "pnpm-lock.yaml"), "fixture upstream lock\n");
    write(join(root, ".gitignore"), "lib/\nnode_modules/\n");
    definition.head = commit(root);
    definition.repository = "https://example.invalid/" + name;
    if (name === "dsh-better-sidebar") {
      definition.lockSha256 = hash(readFileSync(join(root, "pnpm-lock.yaml")));
      definition.packageManager = "pnpm@11.8.0";
      git(root, "config", "--local", "dsh.qualityUpstream", "independent-fixed-sidebar");
      for (const file of [
        "host.js",
        "client.js",
        "invariant.js",
        "client-registry.js",
        "client-editor.js",
        "client-locale.js",
        "client-mermaid.js",
        "types/host.d.ts",
        "types/client/service.d.ts",
      ])
        write(join(root, "lib", file), "fixture output\n");
    }
  }
  const upstreamPackage = join(
    job,
    "quality-upstreams/upstream-assets/genui-0.16.0-company.1/package.json",
  );
  write(upstreamPackage, "{}\n");
  fixed.genui.files = { "package.json": hash(readFileSync(upstreamPackage)) };
  json(join(gea, "scripts/quality-upstreams.json"), fixed);
  const packages = [
    [workbench, "@cleverc2200/dsh-agent-workbench", "npm@11.11.0", "package-lock.json"],
    [manage, "dsh-agent-manage", "pnpm@11.27.0", "pnpm-lock.yaml"],
    [gea, "@cleverc2200/gea-dsh-prototype", "pnpm@11.27.0", "pnpm-lock.yaml"],
  ];
  for (const [root, name, packageManager, lock] of packages) {
    json(join(root, "package.json"), {
      name,
      packageManager,
      type: "module",
      ...(root === manage ? { exports: { "./client": "./client/client.js" } } : {}),
    });
    write(join(root, lock), "{}\n");
    write(join(root, ".gitignore"), "lib/\nclient/\nnode_modules/\n.runtime/\n");
  }
  json(join(workbench, "tsconfig.official.json"), {
    compilerOptions: {
      paths: {
        "@deepseek-ai/cordis": [
          "../../official-latest-standard/vendor/cordis/lib/types/index.d.ts",
        ],
      },
    },
  });
  if (docs) {
    write(
      join(workbench, "scripts/check-agent-knowledge.mjs"),
      readFileSync(join(workbenchSource, "scripts/check-agent-knowledge.mjs")),
    );
    json(join(gea, "docs/agent-knowledge.json"), {
      entries: ["README.md"],
      history: [],
      peers: ["../../official-latest-standard", "../dsh-agent-workbench"],
      commandRoots: { "README.md": ["../../official-latest-standard"] },
    });
    write(
      join(gea, "README.md"),
      "Fixture documentation: `pnpm run fixture:core`\n\n[Index](docs/index.md)\n",
    );
    write(
      join(gea, "docs/index.md"),
      "[Recovery](../../dsh-agent-workbench/docs/presentation-recovery.md)\n",
    );
    write(join(workbench, "docs/presentation-recovery.md"), "Peer recovery documentation\n");
  }
  const workbenchHead = commit(workbench),
    manageHead = commit(manage);
  const baseline = {
    repositories: [
      { repo: "dsh-agent-workbench", head: workbenchHead },
      { repo: "dsh-agent-manage", head: manageHead },
      { repo: "dsh-gea-plugin", head: "a".repeat(40) },
    ],
  };
  json(join(gea, "scripts/quality-peer-baseline.json"), baseline);
  json(join(gea, "scripts/ci-test-policy.json"), {
    schemaVersion: 1,
    required: ["scripts/stage-fixture.test.mjs", ...additionalTests],
    tests: ["scripts/stage-fixture.test.mjs", ...additionalTests],
    rules: [],
  });
  if (runtime) write(join(gea, "tests/profile.mjs"), "export const profile = true;\n");
  write(
    join(gea, "scripts/stage-fixture.test.mjs"),
    `${runtime ? "import '../tests/profile.mjs';" : ""}${browser ? "import '@playwright/test';" : ""}import test from 'node:test'; import assert from 'node:assert/strict'; import { existsSync, readFileSync, appendFileSync } from 'node:fs'; test('fixed environment reaches a real test process', {skip: process.env.FIXTURE_SKIP === 'true'}, async () => { assert.equal(process.env.GEA_SOURCE_CHECK_SHARD, undefined); for (const key of ['GEA_PLUGIN_UPDATE_SDK', 'GEA_TEST_CANDIDATE_INPUTS']) { assert.ok(existsSync(process.env[key]), key); assert.ok(!process.env[key].includes('stale')); } assert.equal(JSON.parse(readFileSync(process.env.GEA_TEST_CANDIDATE_INPUTS)).core, ${JSON.stringify(coreHead)}); appendFileSync(${JSON.stringify(join(job, "tests-executed"))}, 'test ran\\n'); if (process.env.FIXTURE_FAIL === 'tests') assert.fail('controlled test failure'); });`,
  );
  for (const file of additionalTests)
    write(
      join(gea, file),
      "import test from 'node:test'; test('selected public file', () => {});\n",
    );
  if (macos) {
    json(join(job, "candidate-group.json"), { groupId: "macos-fixture" });
    for (const file of [
      "scripts/isolated-validation.test.mjs",
      "tests/host-config-keychain.test.mjs",
    ])
      write(
        join(gea, file),
        `import test from 'node:test'; import '../lib/host.js'; import { appendFileSync } from 'node:fs'; test('prepared Host reaches the native task', () => appendFileSync(${JSON.stringify(join(job, "native-tests-executed"))}, ${JSON.stringify(file + "\n")}));\n`,
      );
  }
  if (browser) {
    const directories = ["chromium", "headless", "ffmpeg"].map((name) =>
      join(job, ".quality-browser", name),
    );
    for (const directory of directories) write(join(directory, "executable"), "fixture browser");
    json(join(gea, "node_modules/@playwright/test/package.json"), {
      type: "module",
      version: "1.58.2",
      exports: { ".": "./index.mjs", "./cli": "./cli.js" },
    });
    write(
      join(gea, "node_modules/@playwright/test/cli.js"),
      `import { appendFileSync } from 'node:fs'; appendFileSync(${JSON.stringify(join(job, "playwright-cli.jsonl"))}, JSON.stringify(process.argv.slice(1))+'\\n'); if(process.argv.includes('--dry-run')) console.log(${JSON.stringify(directories.map((directory) => "Install location: " + directory).join("\n"))}); else await import('../../../scripts/fixtures/quality-browser-install.cjs');`,
    );
    write(
      join(gea, "node_modules/@playwright/test/index.mjs"),
      `export const chromium={executablePath:()=>${JSON.stringify(join(directories[0], "executable"))}};`,
    );
  }
  const geaHead = commit(gea);
  const manifest = {
    core: coreHead,
    repositories: [
      { repo: "dsh-agent-workbench", path: workbench, head: workbenchHead },
      { repo: "dsh-agent-manage", path: manage, head: manageHead },
      { repo: "dsh-gea-plugin", path: gea, head: geaHead },
    ],
  };
  if (docs) {
    write(
      join(gea, "README.md"),
      `Updated ordinary fixture documentation: \`pnpm run fixture:core\`${docsWhitespace ? "  " : ""}\n\n[Index](docs/index.md)\n`,
    );
    git(gea, "add", ".");
    git(
      gea,
      "-c",
      "user.name=fixture",
      "-c",
      "user.email=fixture@invalid",
      "commit",
      "-qm",
      "ordinary documentation",
    );
    manifest.repositories.find((entry) => entry.repo === "dsh-gea-plugin").head = git(
      gea,
      "rev-parse",
      "HEAD",
    );
    json(join(job, "candidate-group.json"), { groupId: "docs-fixture" });
  }
  const input = join(job, "candidate-input.json");
  json(input, manifest);

  const preload = join(gea, "scripts/fixtures/quality-ci-commands.mjs");
  const summary = join(job, "summary.md");
  const run = (stage, extra = {}, args = [], execution = {}) => {
    const env = {
      ...process.env,
      NODE_OPTIONS: `--import=${preload}`,
      QUALITY_STAGE_FIXTURE_ROOT: job,
      QUALITY_BASE_SHA: geaHead,
      GITHUB_STEP_SUMMARY: summary,
      QUALITY_POLICY_WORKBENCH: "/stale/policy",
      GEA_TEST_CANDIDATE_INPUTS: "/stale/candidate",
      GEA_TEST_SOURCE_INPUTS: "/stale/sources",
      ...(macos ? { QUALITY_STAGE_FIXTURE_MACOS: "1" } : {}),
      ...(platform ? { FIXTURE_PLATFORM: platform } : {}),
      ...extra,
    };
    for (const key of ["CI", "QUALITY_EXPECTED_SHA", "NODE_TEST_CONTEXT"])
      if (!Object.hasOwn(extra, key)) delete env[key];
    return (execution.async ? spawn : spawnSync)(
      process.execPath,
      [
        "scripts/run-quality-ci.mjs",
        ...(stage === undefined ? [] : ["--stage", stage]),
        "--prepare-sdk",
        "--prepare-inputs",
        "--input",
        input,
        "--final-group-sha256",
        hash(readFileSync(input)),
        "--final-group-workbench",
        workbench,
        "--core-source",
        core,
        ...args,
      ],
      { cwd: gea, env, encoding: "utf8", ...execution },
    );
  };
  return {
    job,
    gea,
    input,
    run,
    summary,
    head: geaHead,
    stageFile: join(job, "quality-stages.json"),
    read: () => JSON.parse(readFileSync(join(job, "quality-stages.json"))),
  };
}

function cleanupBrowserFixture(job, child) {
  const pids = [
    child.pid,
    ...["browser-leader-ready", "browser-grandchild-ready"]
      .filter((name) => existsSync(join(job, name)))
      .map((name) => Number(readFileSync(join(job, name), "utf8"))),
  ];
  for (const pid of pids)
    for (const target of [-pid, pid]) {
      try {
        process.kill(target, "SIGKILL");
      } catch (e) {
        if (e.code !== "ESRCH") throw e;
      }
    }
}

for (const [signal, sudoFailure] of [
  [null, false],
  ["SIGTERM", false],
  ["SIGINT", false],
  [null, true],
]) {
  test(
    "public browser preparation " +
      (signal ?? "timeout") +
      (sudoFailure
        ? " stops before tests and reports refused cleanup"
        : " stops before tests and reaps inherited descendants"),
    async (t) => {
      const f = fixture(t, { browser: true, platform: "linux" });
      const prepared = f.run("prepare");
      assert.equal(prepared.status, 0, prepared.stdout + prepared.stderr);
      const child = f.run(
        "build",
        {
          BROWSER_SCENARIO: "hang",
          FIXTURE_REQUIRE_SUDO: "1",
          FIXTURE_SUDO_FAIL: sudoFailure ? "1" : "0",
        },
        ["--browser-preparation-timeout-ms", signal ? "5000" : "500"],
        { async: true, detached: true },
      );
      let stdout = "",
        stderr = "";
      child.stdout.on("data", (data) => (stdout += data));
      child.stderr.on("data", (data) => (stderr += data));
      const closed = new Promise((resolve, reject) => {
        child.on("error", reject);
        child.on("close", (code, signal) => resolve({ code, signal }));
      });
      let readyTimer, deadlineTimer, watcher;
      try {
        await new Promise((resolveReady, reject) => {
          readyTimer = setTimeout(() => reject(Error("browser fixture did not start")), 5000);
          const check = () => {
            if (existsSync(join(f.job, "browser-grandchild-ready"))) {
              clearTimeout(readyTimer);
              watcher?.close();
              resolveReady();
            }
          };
          watcher = watch(f.job, check);
          check();
        });
        const beforeObserve = readFileSync(f.stageFile, "utf8");
        const observation = f.run("observe");
        assert.equal(observation.status, 0, observation.stderr);
        const observed = JSON.parse(observation.stdout);
        assert.equal(observed.lastConfirmedStage, "build");
        assert.equal(observed.lastConfirmedStep, "browser-install");
        assert.equal(observed.stepStatus, "running");
        assert.equal(observed.testsStarted, false);
        assert.ok(Number.isFinite(Date.parse(observed.lastConfirmedAt)));
        assert.equal(readFileSync(f.stageFile, "utf8"), beforeObserve);
        if (signal) child.kill(signal);
        const result = await Promise.race([
          closed,
          new Promise((_, reject) => {
            deadlineTimer = setTimeout(
              () => reject(Error("browser preparation did not stop at its budget")),
              sudoFailure ? 10000 : 5000,
            );
          }),
        ]);
        assert.equal(result.code, 1, stdout + stderr);
        assert.match(
          stderr,
          signal ? new RegExp("cancelled by " + signal) : /browser.*timed out.*500/,
        );
        assert.match(stdout, /browser install output/);
        assert.match(stderr, /browser install diagnostic/);
        const record = f.read();
        assert.equal(record.stages.build.status, "failed");
        assert.equal(record.stages.build.steps[0].status, "failed");
        assert.equal(record.stages.build.steps[0].budgetMs, signal ? 5000 : 500);
        assert.equal(record.stages.tests, undefined);
        assert.equal(existsSync(join(f.job, "tests-executed")), false);
        assert.equal(existsSync(join(f.job, "browser-preparation.json")), false);
        const rootCleanup = readFileSync(join(f.job, "commands.jsonl"), "utf8")
          .trim()
          .split("\n")
          .map(JSON.parse)
          .filter((entry) => entry.command === "sudo");
        assert.ok(
          rootCleanup.some((entry) => entry.args.includes("SIGKILL")),
          "Linux browser descendants did not receive privileged cleanup",
        );
        for (const command of rootCleanup)
          assert.equal(
            command.args.at(-1),
            "-" + readFileSync(join(f.job, "browser-leader-ready"), "utf8"),
          );
        if (sudoFailure) assert.match(stderr, /privileged install group cleanup failed/);
        for (const name of sudoFailure
          ? ["browser-leader-ready"]
          : ["browser-leader-ready", "browser-grandchild-ready"])
          assert.throws(() => process.kill(Number(readFileSync(join(f.job, name), "utf8")), 0), {
            code: "ESRCH",
          });
      } finally {
        clearTimeout(readyTimer);
        clearTimeout(deadlineTimer);
        watcher?.close();
        cleanupBrowserFixture(f.job, child);
        await closed;
      }
    },
  );
}

test("public browser preparation keeps normal and nonzero command results in its build evidence", (t) => {
  for (const scenario of ["normal", "fail"]) {
    const f = fixture(t, { browser: true });
    const prepare = f.run("prepare");
    assert.equal(prepare.status, 0, prepare.stdout + prepare.stderr);
    const result = f.run("build", { BROWSER_SCENARIO: scenario });
    assert.equal(result.status, scenario === "fail" ? 1 : 0, result.stdout + result.stderr);
    assert.match(result.stdout, /browser install output/);
    assert.match(result.stderr, /browser install diagnostic/);
    if (scenario === "fail") assert.match(result.stderr, /exit 19/);
    const build = f.read().stages.build;
    assert.equal(build.status, scenario === "fail" ? "failed" : "passed");
    const cli = join(f.gea, "node_modules/@playwright/test/cli.js");
    assert.deepEqual(build.steps[0].command, [
      process.execPath,
      cli,
      "install",
      ...(process.platform === "linux" ? ["--with-deps"] : []),
      "chromium",
    ]);
    assert.equal(build.steps[0].budgetMs, 600000);
    assert.equal(build.steps[0].status, build.status);
    assert.ok(build.steps[0].finishedAt);
    assert.equal(existsSync(join(f.job, "browser-preparation.json")), scenario !== "fail");
    assert.equal(existsSync(join(f.job, "tests-executed")), false);
    if (scenario === "normal") {
      const calls = readFileSync(join(f.job, "playwright-cli.jsonl"), "utf8")
        .trim()
        .split("\n")
        .map(JSON.parse);
      assert.deepEqual(calls, [
        [cli, "install", ...(process.platform === "linux" ? ["--with-deps"] : []), "chromium"],
        [cli, "install", "--dry-run", "chromium"],
      ]);
      assert.equal(
        JSON.parse(readFileSync(join(f.job, "browser-preparation.json"), "utf8")).playwright,
        "1.58.2",
      );
      for (const stage of ["checks", "tests"]) {
        const ran = f.run(stage);
        assert.equal(ran.status, 0, ran.stdout + ran.stderr);
      }
      const observation = JSON.parse(f.run("observe").stdout);
      assert.equal(observation.lastConfirmedStage, "tests");
      assert.equal(observation.testsStarted, true);
      assert.equal(observation.stageStatus, "passed");
    }
  }
});

test("public Windows browser preparation retains the corepack command shim and shell", (t) => {
  const f = fixture(t, { browser: true });
  const prepared = f.run("prepare", { FIXTURE_PLATFORM: "win32" });
  assert.equal(prepared.status, 0, prepared.stdout + prepared.stderr);
  const built = f.run("build", { FIXTURE_PLATFORM: "win32" });
  assert.equal(built.status, 0, built.stdout + built.stderr);
  const command = readFileSync(join(f.job, "commands.jsonl"), "utf8")
    .trim()
    .split("\n")
    .map(JSON.parse)
    .find((entry) => entry.command === "corepack.cmd" && entry.args.includes("playwright"));
  assert.ok(command, "browser install did not use the Windows corepack shim");
  assert.equal(command.shell, true);
  assert.equal(existsSync(join(f.job, "browser-preparation.json")), true);
});

test("browser preparation budgets can be shortened but cannot exceed the fixed upper bound", (t) => {
  const f = fixture(t, { browser: true });
  const prepared = f.run("prepare");
  assert.equal(prepared.status, 0, prepared.stderr);
  const result = f.run("build", {}, ["--browser-preparation-timeout-ms", "600001"]);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /QUALITY_BROWSER_BUDGET_REQUIRED/);
  assert.equal(existsSync(join(f.job, "browser-preparation.json")), false);
  assert.equal(existsSync(join(f.job, "tests-executed")), false);
});

test("static quality builds current Workbench types and pure model, rejecting either failure before GEA build", (t) => {
  for (const failure of [null, "declarations", "workbench-model"]) {
    const f = fixture(t);
    const prepared = f.run("prepare");
    assert.equal(prepared.status, 0, prepared.stdout + prepared.stderr);
    const built = f.run("build", failure ? { FIXTURE_FAIL: failure } : {});
    assert.equal(built.status, failure ? 1 : 0, built.stdout + built.stderr);
    const commands = readFileSync(join(f.job, "commands.jsonl"), "utf8")
      .trim()
      .split("\n")
      .map(JSON.parse);
    const declarations = commands.findIndex((entry) => entry.command === "workbench-declarations");
    assert.ok(declarations >= 0);
    assert.equal(commands[declarations].cwd, join(f.job, "candidate/dsh-agent-workbench"));
    assert.deepEqual(commands[declarations].args, [
      "node_modules/typescript/bin/tsc",
      "-p",
      "tsconfig.official.json",
      "--noEmit",
      "false",
      "--emitDeclarationOnly",
      "true",
    ]);
    const model = commands.findIndex((entry) => entry.command === "workbench-model");
    if (failure === "declarations") assert.equal(model, -1);
    else {
      assert.ok(model > declarations);
      assert.equal(commands[model].cwd, join(f.job, "candidate/dsh-agent-workbench"));
      assert.deepEqual(commands[model].args, [
        "node_modules/esbuild/bin/esbuild",
        "src/sales-plan.ts",
        "--bundle",
        "--format=esm",
        "--platform=node",
        "--packages=external",
        "--outfile=lib/sales-plan.js",
      ]);
    }
    const geaBuild = commands.findIndex((entry) => entry.args.includes("build:plugin"));
    if (failure) assert.equal(geaBuild, -1);
    else assert.ok(geaBuild > model);
    assert.equal(
      commands.some(
        (entry) =>
          entry.cwd === join(f.job, "candidate/dsh-agent-workbench") &&
          entry.args.includes("build:plugin"),
      ),
      false,
    );
  }
});

test("runtime consumers request the Workbench plugin target and stop before downstream builds on failure", (t) => {
  const f = fixture(t, { runtime: true });
  const prepared = f.run("prepare");
  assert.equal(prepared.status, 0, prepared.stdout + prepared.stderr);
  const result = f.run("build", { FIXTURE_FAIL: "workbench-plugin" });
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.match(result.stderr, /QUALITY_COMMAND_FAILED/);
  const commands = readFileSync(join(f.job, "commands.jsonl"), "utf8")
    .trim()
    .split("\n")
    .map(JSON.parse);
  const builds = commands.filter(
    (entry) =>
      entry.cwd &&
      dirname(entry.cwd) === join(f.job, "candidate") &&
      entry.args.some((arg) => /^build(?::|$)/.test(arg)),
  );
  assert.deepEqual(
    builds.map(({ command, args, cwd }) => ({ command, args, cwd })),
    [
      {
        command: "npm",
        args: ["run", "build:plugin"],
        cwd: join(f.job, "candidate/dsh-agent-workbench"),
      },
    ],
  );
  assert.equal(existsSync(join(f.job, "tests-executed")), false);
});

test("the packaged Workbench consumer requests full plugin outputs before starting tests", (t) => {
  const f = fixture(t, { additionalTests: ["scripts/page-interaction-package.test.mjs"] });
  const prepared = f.run("prepare");
  assert.equal(prepared.status, 0, prepared.stdout + prepared.stderr);
  const result = f.run("build", { FIXTURE_FAIL: "workbench-plugin" });
  assert.equal(result.status, 1, result.stdout + result.stderr);
  const commands = readFileSync(join(f.job, "commands.jsonl"), "utf8")
    .trim()
    .split("\n")
    .map(JSON.parse);
  assert.ok(
    commands.some(
      (entry) =>
        entry.command === "npm" &&
        entry.cwd === join(f.job, "candidate/dsh-agent-workbench") &&
        entry.args.join(" ") === "run build:plugin",
    ),
  );
  assert.equal(
    commands.some((entry) => entry.command === "workbench-model"),
    false,
  );
  assert.equal(existsSync(join(f.job, "tests-executed")), false);
});

test("the public macOS task prepares only fixed Host dependencies before executing both native contracts", (t) => {
  const f = fixture(t, { macos: true });
  const result = f.run(undefined, {}, ["--phase", "macos-isolation"]);
  if (process.platform !== "darwin") {
    assert.equal(result.status, 1);
    assert.match(result.stderr, /QUALITY_MACOS_ISOLATION_REQUIRED/);
    assert.equal(existsSync(join(f.job, "native-tests-executed")), false);
    return;
  }
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.deepEqual(
    readFileSync(join(f.job, "native-tests-executed"), "utf8").trim().split("\n").sort(),
    ["scripts/isolated-validation.test.mjs", "tests/host-config-keychain.test.mjs"],
  );
  const commands = readFileSync(join(f.job, "commands.jsonl"), "utf8")
    .trim()
    .split("\n")
    .map(JSON.parse);
  const install = commands.findIndex(
    (entry) => entry.command === "corepack" && entry.args.includes("install"),
  );
  const host = commands.findIndex((entry) => entry.command === "host-build");
  const model = commands.findIndex((entry) => entry.command === "workbench-model");
  assert.ok(model >= 0 && install > model && host > install);
  assert.equal(commands[model].cwd, join(f.job, "candidate/dsh-agent-workbench"));
  assert.deepEqual(commands[model].args, [
    "node_modules/esbuild/bin/esbuild",
    "src/sales-plan.ts",
    "--bundle",
    "--format=esm",
    "--platform=node",
    "--packages=external",
    "--outfile=lib/sales-plan.js",
  ]);
  assert.deepEqual(commands[host].args, ["scripts/build.mjs", "--target", "host"]);
  assert.equal(
    commands.some((entry) => entry.args.includes("build:plugin") || entry.args.includes("build")),
    false,
  );
  const blocked = fixture(t, { macos: true });
  const failed = blocked.run(undefined, { FIXTURE_FAIL: "build" }, ["--phase", "macos-isolation"]);
  assert.equal(failed.status, 1);
  assert.match(failed.stderr, /QUALITY_COMMAND_FAILED/);
  assert.equal(existsSync(join(blocked.job, "native-tests-executed")), false);
});

test("separate CLI processes prepare once, preserve the plan, restore fixed environment and summarize real stages", (t) => {
  const f = fixture(t);
  for (const stage of ["prepare", "build", "checks", "tests", "summary"]) {
    const result = f.run(stage);
    assert.equal(result.status, 0, stage + ": " + result.stdout + result.stderr);
  }
  const record = f.read();
  assert.equal(record.status, "passed");
  assert.deepEqual(Object.keys(record.stages), ["prepare", "build", "checks", "tests"]);
  for (const stage of Object.values(record.stages)) {
    assert.equal(stage.status, "passed");
    assert.ok(stage.durationMs >= 0);
    assert.ok(stage.finishedAt >= stage.startedAt);
  }
  assert.equal(record.checks.length, 3);
  assert.ok(existsSync(join(f.job, "tests-executed")));
  assert.match(readFileSync(f.summary, "utf8"), /Completed-stage summary/);
  const commands = readFileSync(join(f.job, "commands.jsonl"), "utf8")
    .trim()
    .split("\n")
    .map(JSON.parse);
  assert.equal(
    commands.filter((entry) => entry.command === "sdk" && entry.args.includes("--prepare")).length,
    1,
  );
  assert.equal(commands.filter((entry) => entry.command === "sdk").length, 5);
  assert.equal(commands.filter((entry) => entry.command === "workbench-declarations").length, 1);
  assert.equal(commands.filter((entry) => entry.command === "workbench-model").length, 1);
});

test("the public documentation stage admits the actual tuple and checks knowledge without SDK, install, build or tests", (t) => {
  const f = fixture(t, { docs: true });
  const resultFile = join(f.job, "docs.json");
  const result = f.run("docs", {}, ["--root", f.job, "--docs-results", resultFile]);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  const receipt = JSON.parse(readFileSync(resultFile));
  assert.equal(receipt.applicability, "docs");
  assert.deepEqual(receipt.plan.files, []);
  assert.deepEqual(receipt.plan.platformTasks, []);
  assert.deepEqual(
    receipt.checks.map((check) => check.name),
    ["whitespace", "knowledge"],
  );
  assert.equal(receipt.admission.status, "passed");
  assert.ok(!existsSync(f.stageFile));
  assert.ok(!existsSync(join(f.job, "commands.jsonl")));
  assert.equal(
    realpathSync(join(f.job, "official-latest-standard")),
    realpathSync(join(f.job, "source/official-core")),
  );
  assert.equal(
    realpathSync(join(f.job, "candidate/dsh-agent-workbench")),
    realpathSync(join(f.job, "source/dsh-agent-workbench")),
  );
  assert.ok(!existsSync(join(f.job, "official-latest-standard/.git/dsh-sdk-artifacts.json")));
  assert.ok(!existsSync(join(f.job, "tests-executed")));
  appendFileSync(join(f.gea, "README.md"), "uncommitted drift\n");
  assert.equal(f.run("docs", {}, ["--root", f.job, "--docs-results", resultFile]).status, 1);
});

test("the documentation CLI refuses an existing canonical peer directory from another source", (t) => {
  const f = fixture(t, { docs: true });
  mkdirSync(join(f.job, "candidate/dsh-agent-workbench"));
  const result = f.run("docs", {}, ["--root", f.job, "--docs-results", join(f.job, "docs.json")]);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /QUALITY_DOCS_SOURCE_CHANGED/);
  assert.ok(!existsSync(join(f.job, "commands.jsonl")));
});

test("the documentation CLI rejects committed whitespace while still checking canonical Core command references", (t) => {
  const f = fixture(t, { docs: true, docsWhitespace: true });
  const resultFile = join(f.job, "docs.json");
  const result = f.run("docs", {}, ["--root", f.job, "--docs-results", resultFile]);
  assert.equal(result.status, 1, result.stdout + result.stderr);
  const receipt = JSON.parse(readFileSync(resultFile));
  assert.equal(receipt.status, "failed");
  assert.deepEqual(
    receipt.checks.map(({ name, status }) => ({ name, status })),
    [
      { name: "whitespace", status: "failed" },
      { name: "knowledge", status: "passed" },
    ],
  );
});

test("one producer executes the existing tests stage and indexes its original receipt without transport", (t) => {
  const f = fixture(t);
  const hosted = {
    GITHUB_ACTIONS: "true",
    GITHUB_WORKSPACE: f.job,
    GITHUB_REPOSITORY: "CleverC2200/dsh-gea-plugin",
    GITHUB_RUN_ID: "7",
    GITHUB_RUN_ATTEMPT: "2",
    FIXTURE_PLATFORM: "linux",
    QUALITY_STAGE_FIXTURE_ROOT: f.job,
    NODE_OPTIONS: `--import=${join(f.gea, "scripts/fixtures/quality-ci-commands.mjs")}`,
  };
  writeFileSync(
    join(f.job, "candidate-group.json"),
    JSON.stringify({ groupId: "producer-fixture" }),
  );
  const output = join(f.job, "github-output");
  const planned = f.run("plan", { ...hosted, GITHUB_OUTPUT: output }, ["--root", f.job]);
  assert.equal(planned.status, 0, planned.stdout + planned.stderr);
  assert.equal(
    readFileSync(output, "utf8"),
    "browser=false\napplicability=source\ndependency-review-applicable=false\n",
  );
  for (const stage of ["prepare", "build", "checks", "tests", "verify-tests"]) {
    const result = f.run(stage, hosted);
    assert.equal(result.status, 0, stage + ": " + result.stdout + result.stderr);
  }
  const indexFile = join(f.job, "quality-index.json");
  const invoke = (extra = {}) =>
    spawnSync(
      process.execPath,
      ["scripts/quality-shards.mjs", "--mode", "index", "--root", f.job, "--output", indexFile],
      { cwd: f.gea, encoding: "utf8", env: { ...process.env, ...hosted, ...extra } },
    );
  const wrongWorkspace = invoke({ GITHUB_WORKSPACE: f.gea });
  assert.equal(wrongWorkspace.status, 1);
  assert.match(wrongWorkspace.stderr, /original GITHUB_WORKSPACE required/);
  const indexed = invoke();
  assert.equal(indexed.status, 0, indexed.stdout + indexed.stderr);
  const index = JSON.parse(readFileSync(indexFile));
  assert.equal(index.execution, "producer");
  assert.deepEqual(
    index.receipt,
    JSON.parse(readFileSync(join(f.job, "quality-test-execution.json"))),
  );
  assert.equal(index.binding.worker, undefined);
  assert.equal(index.bundleArtifactId, undefined);
  assert.equal(existsSync(join(f.job, "transfer")), false);
  assert.equal(existsSync(join(f.job, "system-chrome-preparation.json")), false);
  const result = JSON.parse(readFileSync(join(f.job, "quality-test-execution.json")));
  for (const change of [
    (record) => {
      record.planSha256 = "a".repeat(64);
    },
    (record) => {
      record.buildSha256 = "a".repeat(64);
    },
    (record) => {
      record.results = [];
    },
    (record) => {
      record.results.push(record.results[0]);
    },
    (record) => {
      record.results[0].report.summary.counts.skipped = 1;
    },
    (record) => {
      record.status = "failed";
    },
    (record) => {
      record.terminal = false;
    },
  ]) {
    const broken = structuredClone(result);
    change(broken);
    writeFileSync(join(f.job, "quality-test-execution.json"), JSON.stringify(broken));
    assert.equal(invoke().status, 1);
  }
});

test("the public plan stage reports the complete selection before any preparation or runtime writes", (t) => {
  const f = fixture(t);
  const result = f.run("plan");
  assert.equal(result.status, 0, result.stdout + result.stderr);
  const plan = JSON.parse(result.stdout);
  assert.deepEqual(plan.selected, ["scripts/stage-fixture.test.mjs"]);
  assert.deepEqual(
    plan.shards.map((shard) => shard.files),
    [["scripts/stage-fixture.test.mjs"]],
  );
  assert.equal(plan.estimates.unknownFiles, 1);
  assert.equal(plan.shards[0].estimatedMs, null);
  assert.equal(existsSync(join(f.job, "commands.jsonl")), false);
  assert.equal(existsSync(f.stageFile), false);
  assert.equal(existsSync(join(f.job, "official-latest-standard")), false);
  assert.equal(existsSync(join(f.gea, ".runtime")), false);
});

test("the public CLI refuses unsupported file concurrency before preparation", (t) => {
  const f = fixture(t);
  for (const value of [
    "0",
    "1",
    "5",
    "03",
    "3.0",
    "3e0",
    " 3",
    "3 ",
    "3\n",
    "04",
    "4.0",
    "NaN",
    "",
  ]) {
    const result = f.run("plan", {}, ["--test-file-concurrency", value]);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /QUALITY_TEST_CONCURRENCY_REQUIRED/);
  }
  assert.equal(existsSync(join(f.job, "commands.jsonl")), false);
  assert.equal(existsSync(f.stageFile), false);
});

for (const concurrency of [3, 4])
  test(`explicit ${concurrency}-file CLI plans bind every stage and reject omitted or changed settings`, (t) => {
    const f = fixture(t),
      flag = ["--test-file-concurrency", String(concurrency)];
    const result = f.run("plan", {}, flag);
    assert.equal(result.status, 0, result.stderr);
    const plan = JSON.parse(result.stdout);
    assert.equal(plan.concurrency, concurrency);
    assert.equal(plan.estimates.unknownFiles, 1);
    assert.equal(plan.estimates.estimatedMs, null);
    const file = join(f.job, "frozen-plan.json");
    writeFileSync(file, JSON.stringify(plan));
    const args = [...flag, "--execution-plan", file];
    for (const stage of ["prepare", "build", "checks", "tests", "summary"]) {
      const omitted = f.run(stage, {}, ["--execution-plan", file]);
      assert.equal(omitted.status, 1);
      assert.match(omitted.stderr, /QUALITY_TEST_PLAN_CHANGED/);
      const changed = f.run(stage, {}, [
        "--execution-plan",
        file,
        "--test-file-concurrency",
        concurrency === 3 ? "4" : "2",
      ]);
      assert.equal(changed.status, 1);
      assert.match(changed.stderr, /QUALITY_TEST_PLAN_CHANGED/);
      const execution = f.run(stage, {}, args);
      assert.equal(execution.status, 0, stage + execution.stdout + execution.stderr);
    }
    const receipt = JSON.parse(readFileSync(join(f.job, "quality-test-execution.json")));
    assert.equal(receipt.capacity.status, "passed");
    assert.equal(receipt.capacity.concurrency, concurrency);
    if (concurrency === 3)
      assert.deepEqual(receipt.results[0].libuvPool, {
        status: "declared",
        size: Math.min(4, Math.floor(receipt.capacity.observed.availableParallelism / 3)),
        activeFiles: 1,
        availableParallelism: receipt.capacity.observed.availableParallelism,
        source: "capacity.observed.availableParallelism",
      });
    else assert.equal(Object.hasOwn(receipt.results[0], "libuvPool"), false);
    assert.equal(f.read().binding.executionPlan.planSha256, plan.planSha256);
    assert.equal(
      f.run("verify-tests", {}, [
        ...args,
        "--test-results",
        join(f.job, "quality-test-execution.json"),
      ]).status,
      0,
    );
  });

test("the public plan keeps unknown timings and every selected file in nonempty deterministic groups", (t) => {
  const f = fixture(t, { additionalTests: ["tests/slow.test.mjs", "tests/unknown.test.mjs"] });
  const timings = join(f.job, "timings.json");
  writeFileSync(
    timings,
    JSON.stringify({
      schemaVersion: 2,
      source: {
        runId: "measured-fixture",
        platform: process.platform,
        node: process.versions.node,
        core: JSON.parse(readFileSync(f.input)).core,
        fileConcurrency: 2,
      },
      files: [
        {
          file: "tests/slow.test.mjs",
          durationMs: 300,
          sha256: hash(readFileSync(join(f.gea, "tests/slow.test.mjs"))),
          fixtures: [],
        },
        {
          file: "scripts/stage-fixture.test.mjs",
          durationMs: 100,
          sha256: hash(readFileSync(join(f.gea, "scripts/stage-fixture.test.mjs"))),
          fixtures: [],
        },
      ],
    }),
  );
  const run = () => f.run("plan", {}, ["--test-timings", timings, "--test-shards", "8"]);
  const result = run();
  assert.equal(result.status, 0, result.stderr);
  const plan = JSON.parse(result.stdout);
  assert.equal(plan.shards.length, 3);
  assert.ok(plan.shards.every((shard) => shard.files.length > 0));
  assert.deepEqual(plan.shards.flatMap((shard) => shard.files).sort(), plan.selected);
  assert.equal(plan.estimates.knownFiles, 2);
  assert.equal(plan.estimates.unknownFiles, 1);
  assert.equal(plan.estimates.knownSumMs, 400);
  assert.equal(plan.estimates.estimatedMs, null);
  assert.equal(
    plan.shards.find((shard) => shard.files.includes("tests/unknown.test.mjs")).estimatedMs,
    null,
  );
  assert.deepEqual(JSON.parse(run().stdout), plan);
});

test("the public staged test entry proves every actual file exactly once and rechecks its receipts", (t) => {
  const f = fixture(t);
  for (const stage of ["prepare", "build", "checks", "tests"]) {
    const result = f.run(stage);
    assert.equal(result.status, 0, result.stdout + result.stderr);
  }
  const receipt = join(f.job, "quality-test-execution.json");
  const record = JSON.parse(readFileSync(receipt));
  assert.equal(record.status, "passed");
  assert.equal(record.results.length, 1);
  assert.deepEqual(
    record.results[0].report.files.map((file) => file.file),
    ["scripts/stage-fixture.test.mjs"],
  );
  assert.equal(record.results[0].report.files[0].startCount, 1);
  const checked = f.run("verify-tests", {}, ["--test-results", receipt]);
  assert.equal(checked.status, 0, checked.stdout + checked.stderr);
  assert.equal(JSON.parse(checked.stdout).status, "passed");
  const oldAttempt = f.run("verify-tests", { GITHUB_RUN_ATTEMPT: "different-attempt" }, [
    "--test-results",
    receipt,
  ]);
  assert.equal(oldAttempt.status, 1);
  assert.match(oldAttempt.stderr, /QUALITY_STAGE_INPUT_CHANGED/);
  record.results[0].report.files[0].startCount = 2;
  writeFileSync(receipt, JSON.stringify(record));
  const duplicate = f.run("verify-tests", {}, ["--test-results", receipt]);
  assert.equal(duplicate.status, 1);
  assert.match(duplicate.stderr, /QUALITY_TEST_EXECUTION_REJECTED/);
});

test("checks failure blocks real tests and the final receipt fails", (t) => {
  const f = fixture(t);
  for (const stage of ["prepare", "build"]) assert.equal(f.run(stage).status, 0);
  assert.equal(f.run("checks", { FIXTURE_FAIL: "checks" }).status, 1);
  assert.equal(f.run("tests").status, 1);
  assert.equal(existsSync(join(f.job, "tests-executed")), false);
  assert.equal(f.run("summary").status, 1);
  assert.deepEqual(
    f.read().checks.map((entry) => entry.status),
    ["passed", "failed"],
  );
});

test("summary revalidates build artifacts instead of trusting passed stage JSON", (t) => {
  const f = fixture(t);
  for (const stage of ["prepare", "build", "checks", "tests"]) assert.equal(f.run(stage).status, 0);
  writeFileSync(join(f.gea, "lib/host.js"), "substituted output\n");
  const result = f.run("summary");
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.match(result.stderr, /QUALITY_STAGE_ARTIFACT_CHANGED/);
});

test("source-only checks reject a shared runtime changed after the build", (t) => {
  const f = fixture(t);
  for (const stage of ["prepare", "build"]) {
    const result = f.run(stage);
    assert.equal(result.status, 0, result.stdout + result.stderr);
  }
  writeFileSync(
    join(f.job, "candidate/dsh-agent-workbench/lib/sales-plan.js"),
    "changed shared runtime\n",
  );
  const result = f.run("checks");
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.match(result.stderr, /QUALITY_STAGE_ARTIFACT_CHANGED/);
});

test("prepare or build failures block dependent stages and missing receipts cannot summarize green", (t) => {
  for (const fail of ["prepare", "build"]) {
    const f = fixture(t);
    if (fail === "build") assert.equal(f.run("prepare").status, 0);
    assert.equal(f.run(fail, { FIXTURE_FAIL: fail }).status, 1);
    assert.equal(f.run("checks").status, 1);
    assert.equal(f.run("tests").status, 1);
    assert.equal(f.run("summary").status, 1);
    assert.equal(existsSync(join(f.job, "tests-executed")), false);
  }
  const empty = fixture(t);
  assert.equal(empty.run("build").status, 1);
  assert.equal(empty.run("summary").status, 1);
  assert.equal(empty.read().status, "failed");
  assert.match(readFileSync(empty.summary, "utf8"), /missing/);
});

test("cancelled processes retain running receipts and summary refuses cancellation or skipped steps", (t) => {
  const f = fixture(t);
  assert.equal(f.run("prepare").status, 0);
  assert.equal(f.run("build").status, 0);
  const cancelled = f.run("checks", { FIXTURE_BLOCK: "checks" }, [], { timeout: 1000 });
  assert.equal(cancelled.signal, "SIGTERM");
  assert.equal(f.read().stages.checks.status, "running");
  assert.equal(f.run("tests").status, 1);
  assert.equal(f.run("summary").status, 1);
  const good = fixture(t);
  for (const stage of ["prepare", "build", "checks", "tests"])
    assert.equal(good.run(stage).status, 0);
  const results = {
    CI: "true",
    QUALITY_EXPECTED_SHA: good.head,
    QUALITY_STAGE_PREPARE_RESULT: "success",
    QUALITY_STAGE_BUILD_RESULT: "success",
    QUALITY_STAGE_CHECKS_RESULT: "success",
    QUALITY_STAGE_TESTS_RESULT: "success",
  };
  assert.equal(good.run("summary", results).status, 0);
  for (const value of ["cancelled", "skipped", "failure", ""])
    assert.equal(good.run("summary", { ...results, QUALITY_STAGE_TESTS_RESULT: value }).status, 1);
});

test("the default full CLI starts real tests only after passed checks", (t) => {
  for (const fail of [undefined, "checks", "tests"]) {
    const f = fixture(t);
    const result = f.run(undefined, { FIXTURE_FAIL: fail });
    assert.equal(result.status, fail ? 1 : 0, result.stdout + result.stderr);
    assert.equal(existsSync(join(f.job, "tests-executed")), fail !== "checks");
    assert.equal(f.read().checks.length, fail === "checks" ? 2 : 3);
  }
});

test("later stages reject changed input bytes, source drift, plan changes and altered build outputs", (t) => {
  const f = fixture(t);
  assert.equal(f.run("prepare").status, 0);
  appendFileSync(f.input, "\n");
  assert.match(f.run("build").stderr, /QUALITY_STAGE_INPUT_CHANGED/);
  writeFileSync(f.input, readFileSync(f.input, "utf8").slice(0, -1));
  assert.match(
    f.run("build", {}, ["--final-group-sha256", "0".repeat(64)]).stderr,
    /CANDIDATE_INPUT_HASH/,
  );
  writeFileSync(join(f.gea, "changed-source.txt"), "dirty\n");
  assert.match(f.run("build").stderr, /CANDIDATE_DIRTY/);
  rmSync(join(f.gea, "changed-source.txt"));
  const record = f.read();
  record.binding.plan.files = [];
  writeFileSync(f.stageFile, JSON.stringify(record));
  assert.match(f.run("build").stderr, /QUALITY_STAGE_INPUT_CHANGED/);
});

test("a required fixture skip fails the staged test entry and final summary", (t) => {
  const f = fixture(t);
  for (const stage of ["prepare", "build", "checks"]) assert.equal(f.run(stage).status, 0);
  const skipped = f.run("tests", { FIXTURE_SKIP: "true" });
  assert.equal(skipped.status, 1, skipped.stdout + skipped.stderr);
  assert.match(skipped.stderr, /QUALITY_REQUIRED_TEST_SKIPPED/);
  assert.equal(f.run("summary").status, 1);
});

test("a frozen worker executes only its assigned shard and cannot claim complete coverage", (t) => {
  const f = fixture(t, { additionalTests: ["tests/worker-only.test.mjs"] });
  const flags = ["--test-shards", "2"];
  const planned = f.run("plan", {}, flags);
  assert.equal(planned.status, 0, planned.stderr);
  const plan = JSON.parse(planned.stdout);
  const planFile = join(f.job, "worker-plan.json");
  writeFileSync(planFile, planned.stdout);
  for (const stage of ["prepare", "build", "checks"])
    assert.equal(f.run(stage, {}, flags).status, 0, stage);
  const shard = plan.shards.find((entry) => entry.files.includes("tests/worker-only.test.mjs"));
  const workerFlags = [...flags, "--execution-plan", planFile, "--test-shard", shard.id];
  const result = f.run("tests", {}, workerFlags);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.equal(existsSync(join(f.job, "tests-executed")), false, "unassigned file must not run");
  const receipt = JSON.parse(readFileSync(join(f.job, "quality-test-execution.json")));
  assert.equal(receipt.scope, "shard");
  assert.equal(receipt.results.length, 1);
  assert.equal(receipt.results[0].shardId, shard.id);
  const incomplete = f.run("verify-tests", {}, [...flags, "--execution-plan", planFile]);
  assert.equal(incomplete.status, 1);
  assert.match(incomplete.stderr, /QUALITY_TEST_EXECUTION_REJECTED/);
});

test("automatic metadata routing freezes one shard before preparation and later stages reject rerouting", (t) => {
  const f = fixture(t, { additionalTests: ["tests/metadata-only.test.mjs"] }),
    planned = f.run("plan", {}, ["--test-shards", "auto"]);
  assert.equal(planned.status, 0, planned.stdout + planned.stderr);
  const plan = JSON.parse(planned.stdout);
  assert.equal(plan.shards.length, 1);
  assert.equal(existsSync(join(f.job, "commands.jsonl")), false);
  const file = join(f.job, "quality-test-execution-plan.json");
  writeFileSync(file, planned.stdout);
  const flags = ["--test-shards", "1", "--execution-plan", file];
  const prepared = f.run("prepare", {}, flags);
  assert.equal(prepared.status, 0, prepared.stdout + prepared.stderr);
  assert.equal(
    readFileSync(file, "utf8"),
    planned.stdout,
    "later stages preserve original plan bytes",
  );
  const changed = f.run("build", {}, ["--test-shards", "2", "--execution-plan", file]);
  assert.equal(changed.status, 1);
  assert.match(changed.stderr, /QUALITY_TEST_PLAN_CHANGED/);
});

test("source workers prepare the full public input and execute only their own frozen shard", (t) => {
  for (const id of ["1", "2"]) {
    const f = sourceWorkerFixture(t);
    const result = f.run(
      "full",
      { GEA_SOURCE_CHECK_SHARD: id, GEA_SOURCE_CHECK_SHARD_COUNT: "2" },
      ["--source-only"],
    );
    assert.equal(result.status, 0, result.stdout + result.stderr);
    const plan = JSON.parse(readFileSync(join(f.job, "quality-test-execution-plan.json")));
    const receipt = JSON.parse(readFileSync(join(f.job, "quality-test-execution.json")));
    assert.equal(plan.shards.length, 2);
    assert.equal(plan.selected.length, 2);
    assert.equal(receipt.scope, "shard");
    assert.equal(receipt.status, "passed");
    assert.deepEqual(
      receipt.results.map((entry) => entry.shardId),
      [id],
    );
    assert.deepEqual(
      receipt.results[0].report.files.map((entry) => entry.file).sort(),
      plan.shards.find((shard) => shard.id === id).files.sort(),
    );
  }
});

function sourceWorkerFixture(t, browser = false) {
  const f = fixture(t, { browser, additionalTests: ["tests/source-worker-fixture.test.mjs"] });
  for (const file of ["scripts/stage-fixture.test.mjs", "tests/source-worker-fixture.test.mjs"])
    appendFileSync(join(f.gea, file), "\n");
  const git = (...args) => {
    const child = spawnSync("git", args, { cwd: f.gea, encoding: "utf8" });
    assert.equal(child.status, 0, child.stderr);
    return child.stdout.trim();
  };
  git("add", ".");
  git(
    "-c",
    "user.name=fixture",
    "-c",
    "user.email=fixture@invalid",
    "commit",
    "-qm",
    "changed public test inputs",
  );
  const candidate = JSON.parse(readFileSync(f.input));
  candidate.repositories.find((entry) => entry.repo === "dsh-gea-plugin").head = git(
    "rev-parse",
    "HEAD",
  );
  writeFileSync(f.input, JSON.stringify(candidate));
  return f;
}

test("a source shard installs once before download and resumes only its verified inputs", async (t) => {
  const f = sourceWorkerFixture(t, true);
  const env = {
    GEA_SOURCE_CHECK_SHARD: "1",
    GEA_SOURCE_CHECK_SHARD_COUNT: "2",
    GITHUB_JOB: "source-checks",
    GITHUB_RUN_ID: process.env.GITHUB_RUN_ID || "123",
    GITHUB_RUN_ATTEMPT: process.env.GITHUB_RUN_ATTEMPT || "1",
  };
  const run = (more) => f.run("full", { ...env, ...more }, ["--source-only"]);
  const prepared = run({ GEA_SOURCE_WORKER_INSTALL: "true" });
  assert.equal(prepared.status, 0, prepared.stdout + prepared.stderr);
  const original = f.read();
  assert.equal(original.stages.prepare.status, "passed");
  assert.equal(
    original.stages.prepare.steps.find((x) => x.name === "browser-install").status,
    "passed",
  );
  if (process.platform === "linux") {
    const steps = original.stages.prepare.steps;
    const npm = steps.find((s) => s.name === "install-workbench");
    const pnpm = steps.filter((s) => s.name === "install-plugin");
    assert.equal(pnpm.length, 2);
    assert.ok(pnpm[0].startedAt < npm.finishedAt && npm.startedAt < pnpm[0].finishedAt);
    assert.ok(pnpm[0].finishedAt <= pnpm[1].startedAt);
    assert.ok(steps.every((s) => s.status === "passed"));
  }
  assert.equal(original.stages.build, undefined);
  assert.ok(!existsSync(join(f.job, "quality-test-execution.json")));
  writeFileSync(join(f.job, "candidate-group.json"), "{}");
  for (const file of ["candidate-input.json", "candidate-group.json"])
    copyFileSync(join(f.job, file), join(f.job, "prepared-" + file));
  const output = join(f.job, "bundle");
  mkdirSync(output);
  const { transferSourceBuild } = await import("./quality-prepared-inputs.mjs");
  const plan = original.binding.executionPlan;
  const { sourceChecks, sourceCheckBinding } = await import("./quality-source-checks.mjs");
  const checks = {
    finalGroup: "passed",
    source: {
      schemaVersion: 1,
      status: "passed",
      checks: sourceChecks.map((name) => ({ name, status: "passed" })),
      binding: {
        ...sourceCheckBinding({ root: f.gea, inputSha256: plan.binding.inputSha256 }),
        baseSha: f.head,
      },
    },
  };
  const roots = [];
  for (const file of [
    "dsh-agent-workbench/lib/sales-plan.js",
    "dsh-agent-manage/lib/host.js",
    "dsh-agent-manage/client/client.js",
    "dsh-agent-manage/client/client.js.map",
    "dsh-gea-plugin/lib/host.js",
  ]) {
    const path = join(f.job, "candidate", file);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, "generated");
    roots.push(path);
  }
  const build = transferSourceBuild({
    checks,
    root: f.job,
    directory: output,
    action: "export",
    binding: { ...plan.binding, selectionSha256: plan.selectionSha256 },
    producerAttempt: env.GITHUB_RUN_ATTEMPT,
  });
  for (const path of roots) rmSync(path);
  const resume = {
    GEA_SOURCE_BUILD_DIR: output,
    GEA_SOURCE_BUILD_ATTEMPT: build.producerAttempt,
    GEA_SOURCE_BUILD_SHA256: build.manifestSha256,
  };
  const wrong = run({ ...resume, GEA_SOURCE_CHECK_SHARD: "2" });
  assert.notEqual(wrong.status, 0);
  assert.match(wrong.stderr, /QUALITY_STAGE_INPUT_CHANGED/);
  writeFileSync(join(f.job, "candidate-group.json"), "changed");
  const changed = run(resume);
  assert.notEqual(changed.status, 0);
  assert.match(changed.stderr, /SOURCE_PREPARED_INPUT_CHANGED/);
  assert.ok(!existsSync(join(f.job, "quality-test-execution.json")));
  writeFileSync(join(f.job, "candidate-group.json"), "{}");
  const checked = run(resume);
  assert.equal(checked.status, 0, checked.stdout + checked.stderr);
  assert.deepEqual(f.read().stages.prepare, original.stages.prepare);
  assert.deepEqual(f.read().sharedBuild, build);
  assert.equal(f.read().stages.tests.status, "passed");
  assert.equal(f.read().checks[0].evidence, "verified-shared-build");
  const commands = readFileSync(join(f.job, "commands.jsonl"), "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  assert.ok(!commands.some((c) => c.args.includes("test:final-group")));
  assert.ok(
    commands.some((c) => c.args.includes("quality:fast") && c.args.includes("--source-receipt-in")),
  );

  assert.equal(
    readFileSync(join(f.job, "playwright-cli.jsonl"), "utf8")
      .trim()
      .split("\n")
      .filter((line) => !line.includes("--dry-run")).length,
    1,
  );
});

test("source worker preparation blocks browser and tests if either install fails or upstream proof changes", (t) => {
  for (const failure of ["npm-install", "corepack-install", "upstream"]) {
    const f = sourceWorkerFixture(t, true);
    const receipt = join(f.job, "wrong-upstream.json");
    writeFileSync(receipt, "{}");
    const result = f.run(
      "full",
      {
        FIXTURE_PLATFORM: "linux",
        FIXTURE_FAIL: failure,
        GEA_SOURCE_CHECK_SHARD: "1",
        GEA_SOURCE_CHECK_SHARD_COUNT: "2",
        GITHUB_JOB: "source-checks",
        GITHUB_RUN_ID: process.env.GITHUB_RUN_ID || "123",
        GITHUB_RUN_ATTEMPT: process.env.GITHUB_RUN_ATTEMPT || "1",
        GEA_SOURCE_WORKER_INSTALL: "true",
        ...(failure === "upstream" ? { GEA_SOURCE_UPSTREAM_RECEIPT: receipt } : {}),
      },
      ["--source-only"],
    );
    assert.notEqual(result.status, 0);
    assert.match(
      result.stderr,
      failure === "upstream"
        ? /SOURCE_UPSTREAM_INPUT_CHANGED|QUALITY_UPSTREAM_SOURCE_REMOTE_REQUIRED/
        : /SOURCE_INSTALL_FAILED/,
    );
    assert.equal(f.read().stages.prepare.status, "failed");
    assert.equal(existsSync(join(f.job, "tests-executed")), false);
    assert.equal(existsSync(join(f.job, "playwright-cli.jsonl")), false);
  }
});

test("source build publishes bound checks only after final-group and the complete source suite pass", (t) => {
  for (const failure of ["group", "checks", "partial", ""]) {
    const f = sourceWorkerFixture(t);
    const directory = join(f.job, "published");
    const result = f.run(
      "full",
      {
        GITHUB_JOB: "source-build",
        GITHUB_OUTPUT: join(f.job, "output"),
        GITHUB_RUN_ID: process.env.GITHUB_RUN_ID || "123",
        GITHUB_RUN_ATTEMPT: process.env.GITHUB_RUN_ATTEMPT || "1",
        GEA_SOURCE_BUILD_EXPORT: "true",
        GEA_SOURCE_BUILD_DIR: directory,
        FIXTURE_FAIL: failure,
      },
      ["--source-only"],
    );
    const receipt = join(directory, "manifest.json");
    if (failure) {
      assert.notEqual(result.status, 0);
      assert.match(
        result.stderr,
        failure === "partial" ? /QUALITY_SOURCE_RECEIPT_REJECTED/ : /QUALITY_COMMAND_FAILED/,
      );
      assert.equal(existsSync(receipt), false);
    } else {
      assert.equal(result.status, 0, result.stdout + result.stderr);
      const { checks } = JSON.parse(readFileSync(receipt));
      assert.equal(checks.finalGroup, "passed");
      assert.equal(checks.source.binding.inputSha256, hash(readFileSync(f.input)));
      assert.equal(checks.source.checks.length, 5);
      assert.equal(existsSync(join(f.job, "tests-executed")), false);
    }
  }
});
