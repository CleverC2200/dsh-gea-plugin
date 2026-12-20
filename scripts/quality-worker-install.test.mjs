import assert from "node:assert/strict";
import test from "node:test";
import {
  readFileSync,
  writeFileSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  realpathSync,
  existsSync,
  symlinkSync,
} from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  fixture,
  deadline,
  cleanupInstallFixture,
  fileReady,
} from "./fixtures/quality-worker-inputs.mjs";

test("worker CLI overlaps two real installs while keeping nested Workbench inventory serial", (t) => {
  const f = fixture(t, { runtime: true });
  assert.equal(f.produce().status, 0);
  const exported = f.exportBundle();
  assert.equal(exported.status, 0, exported.stderr);
  f.clear();
  const r = f.receive({ PROCESS_INSTALLS: "1", PAIR_BARRIER: "1" });
  assert.equal(r.status, 0, r.stderr);
  const events = readFileSync(join(f.root, "install-processes.jsonl"), "utf8")
    .trim()
    .split("\n")
    .map(JSON.parse);
  let active = 0,
    peak = 0;
  for (const e of events) {
    active += e.event === "start" ? 1 : -1;
    peak = Math.max(peak, active);
    assert.ok(active <= 2);
  }
  assert.equal(peak, 2, "two actual install processes must overlap");
  assert.equal(active, 0);
  assert.equal(events.filter((e) => e.event === "end").length, 6);
  const wbEnd = events.findIndex(
    (e) => e.event === "end" && e.cwd === join(f.root, "candidate/dsh-agent-workbench"),
  );
  const inventoryStart = events.findIndex(
    (e) => e.event === "start" && e.cwd.endsWith("business/inventory-apsplan/source"),
  );
  assert.ok(wbEnd < inventoryStart);
  const receipt = f.read("quality-worker-inputs.json");
  assert.equal(receipt.status, "worker-inputs-ready");
  const paths = receipt.steps.find((step) => step.name === "package-manager-paths");
  assert.equal(paths.result.queryCount, 18);
  assert.ok(
    f
      .commands()
      .filter((command) => command.command === "corepack" && command.args.includes("install"))
      .every((command) => command.args.includes("--config.enable-global-virtual-store=false")),
    "pnpm installs must explicitly keep their virtual stores local after effective configuration admission",
  );
  assert.equal(paths.result.facts.length, 6);
  assert.ok(paths.durationMs >= 0);
});

test("worker CLI reaps its owned install group and keeps the second failure before starting queued locks", async (t) => {
  const f = fixture(t, { runtime: true });
  assert.equal(f.produce().status, 0);
  assert.equal(f.exportBundle().status, 0);
  f.clear();
  const run = f.receiveAsync({ PROCESS_INSTALLS: "1", INSTALL_SCENARIO: "fail-second" });
  try {
    await installFixturesReady(f, run);
    const r = await deadline(run.closed);
    assert.equal(r.code, 1, r.stderr);
    assert.match(r.stderr, /controlled second install failure/);
    const receipt = f.read("quality-worker-inputs.json");
    assert.equal(receipt.status, "failed");
    assert.ok(receipt.steps.every((x) => x.status !== "running" && x.finishedAt));
    const events = readFileSync(join(f.root, "install-processes.jsonl"), "utf8")
      .trim()
      .split("\n")
      .map(JSON.parse);
    assert.equal(
      events.filter((e) => e.event === "start").length,
      2,
      "queued installs cannot start after failure",
    );
    for (const e of events.filter((e) => e.event === "start"))
      assert.throws(() => process.kill(-e.pid, 0), { code: "ESRCH" });
    assert.ok(!receipt.steps.some((x) => x.name === "sdk-cache"));
    writeFileSync(join(f.root, "release-grandchild"), "release");
    assert.ok(!existsSync(join(f.root, "late-write")));
  } finally {
    cleanupInstallFixture(f, run.child);
    await run.closed;
  }
});

test("worker CLI rechecks all fresh dependency roots after managers are ready before either install starts", (t) => {
  const f = fixture(t);
  assert.equal(f.produce().status, 0);
  assert.equal(f.exportBundle().status, 0);
  f.clear();
  const r = f.receive({ MUTATE_AFTER_MANAGERS: "1" });
  assert.equal(r.status, 1, r.stderr);
  assert.match(r.stderr, /independent fresh node_modules required: official-core/);
  assert.equal(
    f.commands().filter((x) => x.args.includes("ci") || x.args.includes("install")).length,
    0,
  );
  assert.ok(
    !existsSync(join(f.root, "install-created.jsonl")),
    "no install process may be created before the full preflight succeeds",
  );
  assert.equal(f.read("quality-worker-inputs.json").status, "failed");
});

async function installFixturesReady(f, run) {
  const waiting = new AbortController();
  try {
    await Promise.race([
      Promise.all([
        fileReady(join(f.root, "grandchild-ready"), 15000, waiting.signal),
        fileReady(join(f.root, "second-install-ready"), 15000, waiting.signal),
      ]),
      run.closed.then((result) => {
        throw Error("worker exited before install fixtures became ready", { cause: result });
      }),
    ]);
  } finally {
    waiting.abort();
  }
}

test("worker readiness preserves an early CLI failure instead of masking it as a readiness timeout", async (t) => {
  const f = fixture(t, { runtime: true });
  assert.equal(f.produce().status, 0);
  assert.equal(f.exportBundle().status, 0);
  f.clear();
  const run = f.receiveAsync({
    PROCESS_INSTALLS: "1",
    INSTALL_SCENARIO: "cancel",
    WRONG_MANAGER: "1",
  });
  try {
    await assert.rejects(installFixturesReady(f, run), (error) => {
      assert.equal(error.message, "worker exited before install fixtures became ready");
      assert.equal(error.cause.code, 1);
      assert.equal(error.cause.signal, null);
      assert.match(error.cause.stderr, /actual package manager changed: dsh-agent-manage/);
      assert.equal(existsSync(join(f.root, "grandchild-ready")), false);
      assert.equal(existsSync(join(f.root, "second-install-ready")), false);
      return true;
    });
  } finally {
    cleanupInstallFixture(f, run.child);
    await run.closed;
  }
});

for (const signal of ["SIGTERM", "SIGINT"]) {
  test(
    "worker CLI cancellation by " +
      signal +
      " closes owned install descendants before returning failure",
    async (t) => {
      const f = fixture(t, { runtime: true });
      assert.equal(f.produce().status, 0);
      assert.equal(f.exportBundle().status, 0);
      f.clear();
      const run = f.receiveAsync({ PROCESS_INSTALLS: "1", INSTALL_SCENARIO: "cancel" });
      let failure;
      try {
        await installFixturesReady(f, run);
        run.child.kill(signal);
        const r = await deadline(run.closed);
        assert.equal(r.code, 1, r.stderr);
        assert.match(r.stderr, new RegExp("cancelled by " + signal));
        const receipt = f.read("quality-worker-inputs.json");
        assert.equal(receipt.status, "failed");
        assert.ok(receipt.steps.every((x) => x.status !== "running" && x.finishedAt));
        const events = readFileSync(join(f.root, "install-processes.jsonl"), "utf8")
          .trim()
          .split("\n")
          .map(JSON.parse);
        assert.equal(events.filter((e) => e.event === "start").length, 2);
        for (const e of events.filter((e) => e.event === "start"))
          assert.throws(() => process.kill(-e.pid, 0), { code: "ESRCH" });
        writeFileSync(join(f.root, "release-grandchild"), "release");
        assert.ok(!existsSync(join(f.root, "late-write")));
        assert.ok(!receipt.steps.some((x) => x.name === "sdk-cache"));
        assert.equal(
          f.commands().some((entry) => entry.command === "sudo"),
          false,
        );
      } catch (error) {
        failure = error;
        throw error;
      } finally {
        cleanupInstallFixture(f, run.child);
        const worker = await run.closed;
        if (failure)
          t.diagnostic(
            JSON.stringify({
              signal,
              ready: Object.fromEntries(
                ["grandchild-ready", "second-install-ready"].map((name) => [
                  name,
                  existsSync(join(f.root, name)),
                ]),
              ),
              events: existsSync(join(f.root, "install-processes.jsonl"))
                ? readFileSync(join(f.root, "install-processes.jsonl"), "utf8")
                : "",
              worker,
            }),
          );
      }
    },
  );
}

test("worker CLI refuses installation path configuration introduced while managers become ready", (t) => {
  const f = fixture(t, { runtime: true });
  assert.equal(f.produce().status, 0);
  assert.equal(f.exportBundle().status, 0);
  f.clear();
  const r = f.receive({ MUTATE_INSTALL_CONFIG: "1" });
  assert.equal(r.status, 1, r.stderr);
  assert.ok(
    !existsSync(join(f.root, "install-created.jsonl")),
    "path configuration must be rejected before creating an install process",
  );
  assert.match(r.stderr, /install configuration changed/);
  assert.equal(f.read("quality-worker-inputs.json").status, "failed");
});

test("worker CLI retains exact managers and rejects existing or shared dependency roots before installs", (t) => {
  for (const scenario of ["manager", "existing", "shared"]) {
    const f = fixture(t);
    assert.equal(f.produce().status, 0);
    assert.equal(f.exportBundle().status, 0);
    f.clear();
    if (scenario === "existing")
      f.put("candidate/dsh-agent-manage/node_modules/marker", "existing");
    if (scenario === "shared") {
      f.put("shared-dependencies/marker", "shared");
      symlinkSync(join(f.root, "shared-dependencies"), join(f.manage, "node_modules"), "dir");
    }
    const r = f.receive(scenario === "manager" ? { WRONG_MANAGER: "1" } : {});
    assert.equal(r.status, 1, r.stderr);
    assert.match(
      r.stderr,
      scenario === "manager"
        ? /actual package manager changed: dsh-agent-manage/
        : scenario === "shared"
          ? /clean full source required|independent fresh node_modules required: dsh-agent-manage/
          : /independent fresh node_modules required: dsh-agent-manage/,
    );
    assert.equal(
      (existsSync(join(f.root, "commands.jsonl")) ? f.commands() : []).filter(
        (x) => x.args.includes("install") || x.args.includes("ci"),
      ).length,
      0,
    );
    assert.equal(f.read("quality-worker-inputs.json").status, "failed");
  }
});

test("worker CLI reaps descendants holding stdio after a successful install leader exits", async (t) => {
  const f = fixture(t, { runtime: true });
  assert.equal(f.produce().status, 0);
  assert.equal(f.exportBundle().status, 0);
  f.clear();

  const run = f.receiveAsync({
    PROCESS_INSTALLS: "1",
    PAIR_BARRIER: "1",
    INSTALL_SCENARIO: "leader-exit",
  });
  try {
    const r = await deadline(run.closed);
    assert.equal(r.code, 1, r.stderr);
    assert.match(r.stderr, /install left an owned process group/);
    const receipt = f.read("quality-worker-inputs.json");
    assert.equal(receipt.status, "failed");
    assert.ok(receipt.steps.every((step) => step.status !== "running" && step.finishedAt));
    assert.ok(!receipt.steps.some((step) => step.name === "sdk-cache"));
    const events = readFileSync(join(f.root, "install-processes.jsonl"), "utf8")
      .trim()
      .split("\n")
      .map(JSON.parse);
    assert.equal(events.filter((event) => event.event === "leader-exit-zero").length, 1);
    assert.equal(
      events.filter((event) => event.event === "start").length,
      2,
      "no queued lock starts after leader leaves its group",
    );
    for (const event of events.filter((event) => event.event === "start"))
      assert.throws(() => process.kill(-event.pid, 0), { code: "ESRCH" });
    writeFileSync(join(f.root, "release-grandchild"), "release");
    assert.ok(!existsSync(join(f.root, "late-write")));
  } finally {
    cleanupInstallFixture(f, run.child);
    await run.closed;
  }
});

test("worker CLI rejects a real pnpm global virtual store before any independent install", (t) => {
  const external = realpathSync(mkdtempSync(join(tmpdir(), "quality-global-config-")));
  t.after(() => rmSync(external, { recursive: true, force: true }));
  mkdirSync(join(external, "pnpm"));
  const shared = join(external, "shared-virtual-store"),
    sentinel = "do-not-print-auth-config";
  writeFileSync(
    join(external, "pnpm/config.yaml"),
    "virtualStoreDir: " +
      JSON.stringify(shared) +
      "\nregistries:\n  default:\n    authToken: " +
      sentinel +
      "\n",
  );
  const f = fixture(t, { runtime: true, actualPnpmConfig: true });
  assert.equal(f.produce().status, 0);
  assert.equal(f.exportBundle().status, 0);
  f.clear();
  const r = f.receive({ XDG_CONFIG_HOME: external });
  assert.equal(r.status, 1, r.stderr);
  assert.match(r.stderr, /effective install path.*virtualStoreDir/);
  assert.equal(
    f.commands().filter((x) => x.args.includes("ci") || x.args.includes("install")).length,
    0,
  );
  assert.equal(f.read("quality-worker-inputs.json").status, "failed");
  assert.ok(!r.stdout.includes(sentinel) && !r.stderr.includes(sentinel));
  assert.ok(!existsSync(shared));
});

test("worker CLI rejects unverified external user and global npmrc entries before installing", (t) => {
  const external = realpathSync(mkdtempSync(join(tmpdir(), "quality-user-config-")));
  t.after(() => rmSync(external, { recursive: true, force: true }));
  const file = join(external, "shared.npmrc"),
    shared = join(external, "shared-virtual-store");
  writeFileSync(file, "virtual-store-dir=" + shared + "\n");
  for (const key of [
    "npm_config_userconfig",
    "NPM_CONFIG_USERCONFIG",
    "npm_config_globalconfig",
    "NPM_CONFIG_GLOBALCONFIG",
  ]) {
    const f = fixture(t, { runtime: true, actualPnpmConfig: true });
    assert.equal(f.produce().status, 0);
    assert.equal(f.exportBundle().status, 0);
    f.clear();
    const r = f.receive({ [key]: file, XDG_CONFIG_HOME: external });
    assert.equal(r.status, 1, r.stderr);
    assert.match(r.stderr, /unverified install configuration entry/);
    assert.equal(
      f.commands().filter((x) => x.args.includes("ci") || x.args.includes("install")).length,
      0,
    );
    assert.equal(f.read("quality-worker-inputs.json").status, "failed");
    assert.ok(!existsSync(shared));
  }
});

test("worker CLI path query failures do not publish external configuration contents", (t) => {
  const external = realpathSync(mkdtempSync(join(tmpdir(), "quality-private-config-")));
  t.after(() => rmSync(external, { recursive: true, force: true }));
  mkdirSync(join(external, "pnpm"));
  const sentinel = "do-not-print-private-configuration";
  writeFileSync(join(external, "pnpm/config.yaml"), "virtualStoreDir: [" + sentinel + "\n");
  const f = fixture(t, { actualPnpmConfig: true });
  assert.equal(f.produce().status, 0);
  assert.equal(f.exportBundle().status, 0);
  f.clear();
  const r = f.receive({ XDG_CONFIG_HOME: external });
  assert.equal(r.status, 1, r.stderr);
  assert.ok(
    !r.stdout.includes(sentinel) && !r.stderr.includes(sentinel),
    "only path query status may be published, never config parser contents",
  );
  assert.ok(!readFileSync(join(f.root, "quality-worker-inputs.json"), "utf8").includes(sentinel));
  assert.equal(
    f.commands().filter((x) => x.args.includes("ci") || x.args.includes("install")).length,
    0,
  );
});

test("worker CLI keeps the original cancellation cause while reading effective manager paths", async (t) => {
  const f = fixture(t);
  assert.equal(f.produce().status, 0);
  assert.equal(f.exportBundle().status, 0);
  f.clear();
  const run = f.receiveAsync({ PROCESS_INSTALLS: "1", INSTALL_SCENARIO: "cancel-path" });
  try {
    await deadline(fileReady(join(f.root, "grandchild-ready")));
    run.child.kill("SIGINT");
    const r = await deadline(run.closed);
    assert.equal(r.code, 1, r.stderr);
    assert.match(r.stderr, /installation cancelled by SIGINT/);
    const receipt = f.read("quality-worker-inputs.json");
    assert.equal(receipt.status, "failed");
    assert.ok(receipt.steps.every((step) => step.status !== "running" && step.finishedAt));
    assert.ok(!receipt.steps.some((step) => step.name.startsWith("install:")));
    const events = readFileSync(join(f.root, "install-processes.jsonl"), "utf8")
      .trim()
      .split("\n")
      .map(JSON.parse);
    for (const event of events.filter((event) => event.event === "start"))
      assert.throws(() => process.kill(-event.pid, 0), { code: "ESRCH" });
  } finally {
    cleanupInstallFixture(f, run.child);
    await run.closed;
  }
});

test("worker CLI rejects an enabled global virtual store before its per-install isolation flag", (t) => {
  const external = realpathSync(mkdtempSync(join(tmpdir(), "quality-enabled-global-store-")));
  t.after(() => rmSync(external, { recursive: true, force: true }));
  mkdirSync(join(external, "pnpm"));
  writeFileSync(join(external, "pnpm/config.yaml"), "enableGlobalVirtualStore: true\n");
  const f = fixture(t, { actualPnpmConfig: true });
  assert.equal(f.produce().status, 0);
  assert.equal(f.exportBundle().status, 0);
  f.clear();
  const r = f.receive({ XDG_CONFIG_HOME: external });
  assert.equal(r.status, 1, r.stderr);
  assert.match(r.stderr, /effective install path.*enableGlobalVirtualStore/);
  assert.equal(
    f.commands().filter((x) => x.args.includes("ci") || x.args.includes("install")).length,
    0,
  );
  assert.equal(f.read("quality-worker-inputs.json").status, "failed");
});

test("worker CLI records real safe pnpm path facts without exposing its global config contents", (t) => {
  const external = realpathSync(mkdtempSync(join(tmpdir(), "quality-safe-global-config-")));
  t.after(() => rmSync(external, { recursive: true, force: true }));
  mkdirSync(join(external, "pnpm"));
  const sentinel = "private-registry-setting-not-for-receipts";
  const config = join(external, "pnpm/config.yaml");
  writeFileSync(
    config,
    "virtualStoreDir: node_modules/.pnpm\nenableGlobalVirtualStore: false\nregistries:\n  default:\n    authToken: " +
      sentinel +
      "\n",
  );
  const f = fixture(t, { runtime: true, actualPnpmConfig: true });
  assert.equal(f.produce().status, 0);
  assert.equal(f.exportBundle().status, 0);
  f.clear();
  const r = f.receive({ XDG_CONFIG_HOME: external });
  assert.equal(r.status, 0, r.stderr);
  const receipt = f.read("quality-worker-inputs.json");
  assert.equal(receipt.status, "worker-inputs-ready");
  const paths = receipt.steps.find((step) => step.name === "package-manager-paths");
  assert.equal(paths.result.queryCount, 18);
  const core = paths.result.facts.find((fact) => fact.name === "official-core");
  assert.equal(core.modulesDir, join(f.root, "official-latest-standard/node_modules"));
  assert.equal(core.virtualStoreDir, join(core.modulesDir, ".pnpm"));
  assert.equal(core.globalConfigPath, config);
  assert.equal(core.globalVirtualStoreOrigin, "observed-false-and-enforced");
  assert.ok(!r.stdout.includes(sentinel) && !r.stderr.includes(sentinel));
});
