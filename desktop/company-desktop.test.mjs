import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtemp, mkdir, writeFile, readFile, readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { CompanyInstallation } from "./company-installation.mjs";
import { startCompanyDesktop } from "./company-desktop.mjs";
import { companyPackageNames } from "./company-archives.mjs";

async function trial(t) {
  const profile = await mkdtemp(join(tmpdir(), "gea company desktop "));
  const desktops = [];
  const coreHead = "b".repeat(40);
  await writeFile(
    join(profile, "package.json"),
    JSON.stringify({
      dependencies: Object.fromEntries(companyPackageNames.map((name) => [name, "1.0.0"])),
    }),
  );
  await writeFile(join(profile, "saved-session"), "history and draft");
  for (const name of companyPackageNames) {
    await mkdir(join(profile, "node_modules", name), { recursive: true });
    await writeFile(
      join(profile, "node_modules", name, "package.json"),
      JSON.stringify({
        name,
        version: "1.0.0",
        exports: { ".": "./host.mjs", "./client": "./client.mjs" },
      }),
    );
  }
  for (const name of companyPackageNames) {
    await writeFile(join(profile, "node_modules", name, "host.mjs"), "export function apply() {}");
    await writeFile(
      join(profile, "node_modules", name, "client.mjs"),
      "export function apply() {}",
    );
  }
  const installation = new CompanyInstallation(profile, coreHead);
  await installation.initialize();
  await installation.beginBoot();
  await installation.store.confirmBoot();
  await installation.prepare("candidate", async (stage) => {
    for (const name of companyPackageNames)
      await writeFile(
        join(stage, "node_modules", name, "package.json"),
        JSON.stringify({
          name,
          version: "2.0.0",
          exports: { ".": "./host.mjs", "./client": "./client.mjs" },
        }),
      );
  });
  await installation.beginBoot();
  const app = Object.assign(new EventEmitter(), {
    relaunches: 0,
    quits: 0,
    relaunch() {
      this.relaunches++;
    },
    quit() {
      this.quits++;
      this.emit("before-quit");
      this.emit("will-quit");
    },
    whenReady: async () => {},
    getPath: () => profile,
  });
  t.after(async () => {
    app.emit("will-quit");
    for (const desktop of desktops) await desktop.flushDiagnostics?.();
    await rm(profile, { recursive: true, force: true });
  });
  const progress = { closed: false };
  const options = {
    showTrial(_Window, decide) {
      progress.decide = decide;
      return {
        update(value) {
          progress.value = value;
        },
        close() {
          progress.closed = true;
        },
      };
    },
    app,
    dialog: { showMessageBox: async () => ({ response: 1 }) },
    root: "unused",
    resources: "unused",
    loadOfficial() {},
    runBootstrap: () => ({
      schema: 1,
      profile,
      coreHead,
      graphId: "candidate",
      trial: true,
    }),
    confirmationReminderMs: 500,
    hostReminderMs: 500,
  };
  async function start(input) {
    const desktop = await startCompanyDesktop(input);
    desktops.push(desktop);
    return desktop;
  }
  return { profile, installation, app, options, start, progress };
}

async function until(check) {
  const end = Date.now() + 5000;
  while (!(await check())) {
    if (Date.now() > end) throw Error("TRIAL_CONDITION_NOT_MET");
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
}
async function failures(f) {
  const root = join(f.profile, "gea/plugin-updates/startup-failures");
  return Promise.all(
    (await readdir(root)).map(async (file) => JSON.parse(await readFile(join(root, file)))),
  );
}
test("an actual startup error also waits for an explicit rollback", async (t) => {
  const f = await trial(t);
  await f.start({
    ...f.options,
    loadOfficial() {
      throw Error("HOST_START_FAILED");
    },
  });
  await until(() => f.progress.value?.canRollback);
  assert.equal(f.app.relaunches, 0);
  assert.ok(f.progress.value.error);
  assert.equal(await f.progress.decide("rollback"), true);
  assert.equal(f.app.relaunches, 1);
  assert.equal(f.app.quits, 1);
  assert.equal((await f.installation.beginBoot()).id, "baseline");
  assert.equal(await readFile(join(f.profile, "saved-session"), "utf8"), "history and draft");
  assert.equal((await failures(f))[0].code, "GEA_TRIAL_MAIN_FAILED");
});
test("neither reminder rolls back and late proof dismisses progress without restarting", async (t) => {
  const f = await trial(t);
  await f.start({ ...f.options, hostReminderMs: 20, confirmationReminderMs: 20 });
  await until(() => f.progress.value?.slow);
  assert.equal(f.progress.value.stage, "host");
  f.app.emit("gea-host-ready", 102);
  await until(() => f.progress.value?.slow && f.progress.value.stage === "page");
  assert.equal(f.app.relaunches, 0);
  assert.equal((await f.installation.store.status()).booting, "candidate");
  assert.equal(await confirmTrial(f), true);
  await until(() => f.progress.closed);
  assert.equal(await f.progress.decide("rollback"), false);
  assert.equal(f.app.relaunches, 0);
});
test("retry boots the same graph once and preserves each decision after another candidate succeeds", async (t) => {
  const f = await trial(t);
  await f.start(f.options);
  await until(() => f.progress.value?.canRollback);
  await f.installation.confirmRuntime([]);
  assert.deepEqual(await Promise.all([f.progress.decide("retry"), f.progress.decide("rollback")]), [
    true,
    false,
  ]);
  assert.equal((await f.installation.store.status()).retrySelection, "candidate");
  assert.equal((await f.installation.beginBoot()).id, "candidate");
  assert.equal((await f.installation.store.status()).retrySelection, undefined);
  assert.equal((await f.installation.store.status()).verified, "baseline");
  f.progress.value = null;
  await f.start(f.options);
  await until(() => f.progress.value?.canRollback);
  assert.equal(await f.progress.decide("rollback"), true);
  assert.equal((await f.installation.beginBoot()).id, "baseline");
  await f.installation.store.confirmBoot("baseline");
  await f.installation.prepare("newer", async () => {});
  assert.equal((await f.installation.beginBoot()).id, "newer");
  assert.equal(await f.installation.store.confirmBoot("newer"), true);
  const records = await failures(f);
  assert.equal(records.length, 2);
  const first = records.find((r) => r.code === "GEA_TRIAL_USER_RETRY");
  const second = records.find((r) => r.code === "GEA_TRIAL_USER_ROLLBACK");
  assert.notEqual(first.id, second.id);
  assert.equal(first.problem.stage, "host-missing");
  assert.equal(first.packages.length, 3);
  assert.equal(first.packages[0].version, "2.0.0");
  assert.equal(second.problem, undefined);
  assert.equal(await readFile(join(f.profile, "saved-session"), "utf8"), "history and draft");
});
test("cancelled task checks and concurrent successful confirmations cannot be overwritten by a decision", async (t) => {
  const f = await trial(t);
  await f.start(f.options);
  await until(() => f.progress.value?.canRollback);
  f.app.once("gea-trial-restart", (_commit, resolve) => resolve(false));
  assert.equal(await f.progress.decide("retry"), false);
  assert.equal((await f.installation.store.status()).booting, "candidate");
  f.app.once("gea-trial-restart", async (commit, resolve) => {
    await confirmTrial(f);
    resolve(await commit());
  });
  assert.equal(await f.progress.decide("rollback"), false);
  assert.equal(await f.installation.store.retryBoot("candidate"), false);
  assert.equal((await f.installation.store.status()).verified, "candidate");
  assert.equal(f.app.relaunches, 0);
});

test("slow preparation yields the UI before a single bootstrap finishes, with no forced recovery", async (t) => {
  const f = await trial(t);
  const gate = Promise.withResolvers();
  const calls = [];
  const pending = f.start({
    ...f.options,
    preparationNoticeMs: 0,
    runBootstrap(recover) {
      calls.push(recover);
      return gate.promise;
    },
  });
  await until(() => f.progress.value?.stage === "prepare");
  assert.equal(await f.progress.decide("retry"), false);
  assert.equal(await f.progress.decide("rollback"), false);
  assert.deepEqual(calls, [false]);
  gate.resolve(f.options.runBootstrap());
  await pending;
  assert.equal(await f.app.geaCompanyStartup, true);
  await until(() => f.progress.value?.stage === "host");
  assert.deepEqual(calls, [false]);
});
test("bootstrap failure starts a verified graph through user-selected recovery", async (t) => {
  const f = await trial(t);
  const calls = [];
  await f.installation.rollback("BOOTSTRAP_FAILED");
  await f.installation.beginBoot();
  await f.start({
    ...f.options,
    runBootstrap: (recover) => {
      calls.push(recover);
      if (!recover) throw Error("INSTALL_INTERRUPTED");
      return {
        schema: 1,
        profile: f.profile,
        coreHead: f.installation.coreHead,
        graphId: "baseline",
        trial: false,
      };
    },
  });
  assert.deepEqual(calls, [false, true]);
  assert.equal(f.app.relaunches, 0);
  assert.equal((await f.installation.store.status()).active, "baseline");
});

test("a verified fallback returned on the first bootstrap skips desktop maintenance", async (t) => {
  const f = await trial(t);
  await f.installation.store.confirmBoot("candidate");
  const maintenance = t.mock.method(
    CompanyInstallation.prototype,
    "collectGarbage",
    async () => {},
  );
  for (const recovered of [true, false]) {
    await f.start({
      ...f.options,
      root: join(f.options.resources, "app.asar"),
      runBootstrap: () => ({
        ...f.options.runBootstrap(),
        trial: false,
        recovered,
      }),
    });
    await f.app.whenReady();
    assert.equal(maintenance.mock.callCount(), 0);
    f.app.emit("gea-host-ready", 123);
    assert.equal(maintenance.mock.callCount(), recovered ? 0 : 1);
  }
});

test("official pre-ready registration runs before the first asynchronous turn", async (t) => {
  const f = await trial(t);
  let yielded = false;
  queueMicrotask(() => {
    yielded = true;
  });
  await f.start({
    ...f.options,
    loadOfficial() {
      assert.equal(yielded, false);
    },
  });
});

function desktopWindow(primary) {
  return {
    webContents: Object.assign(new EventEmitter(), {
      getLastWebPreferences: () => ({
        additionalArguments: primary ? ["--dsh-company-desktop"] : [],
      }),
    }),
  };
}

async function confirmTrial(f) {
  return f.installation.confirmRuntime(
    companyPackageNames.map((name) => ({
      name,
      resolvedDir: join(f.profile, "node_modules", name),
      host: { kind: "active", stamp: { name, version: "2.0.0" } },
      client: { kind: "observed", stamp: { name, version: "2.0.0" } },
    })),
  );
}

test("auxiliary window failures do not roll back a trial and a main window failure asks for recovery", async (t) => {
  const f = await trial(t);
  const primary = desktopWindow(true),
    auxiliary = desktopWindow(false);
  await f.start({
    ...f.options,
    confirmationReminderMs: 15_000,
    loadOfficial() {},
  });
  f.app.emit("browser-window-created", {}, auxiliary);
  f.app.emit("browser-window-created", {}, primary);
  auxiliary.webContents.emit(
    "did-fail-load",
    {},
    -105,
    "NAME_NOT_RESOLVED",
    "https://example.invalid",
    true,
  );
  auxiliary.webContents.emit("render-process-gone", {}, { reason: "crashed" });
  primary.webContents.emit("render-process-gone", {}, { reason: "clean-exit" });
  await new Promise((resolve) => setTimeout(resolve, 350));
  assert.equal(f.app.relaunches, 0);
  assert.equal((await f.installation.store.status()).active, "candidate");
  primary.webContents.emit("did-fail-load", {}, -105, "NAME_NOT_RESOLVED", "dsh://app/", true);
  await until(() => f.progress.value?.error && f.progress.value.canRollback);
  assert.equal(f.app.relaunches, 0);
  assert.equal(await f.progress.decide("rollback"), true);
  assert.equal(f.app.relaunches, 1);
  assert.equal((await f.installation.store.status()).active, "baseline");
});

test("a confirmed trial rejects a late main window failure before the coordinator polls", async (t) => {
  const f = await trial(t);
  const primary = desktopWindow(true);
  await f.start({
    ...f.options,
    loadOfficial() {},
  });
  f.app.emit("browser-window-created", {}, primary);
  assert.equal(await confirmTrial(f), true);
  const confirmed = await f.installation.store.status();
  primary.webContents.emit("did-fail-load", {}, -105, "NAME_NOT_RESOLVED", "dsh://app/", true);
  await new Promise((resolve) => setTimeout(resolve, 350));
  assert.equal(f.app.relaunches, 0);
  assert.deepEqual(await f.installation.store.status(), confirmed);
});

test("an unconfirmed baseline without an alternate graph opens startup recovery", async (t) => {
  const f = await trial(t);
  const installation = new CompanyInstallation(f.profile, "c".repeat(40));
  await installation.initialize();
  await installation.beginBoot();
  await f.start({
    ...f.options,
    runBootstrap: () => ({
      schema: 1,
      profile: f.profile,
      coreHead: installation.coreHead,
      graphId: "baseline",
      trial: true,
    }),
    loadOfficial() {
      throw Error("HOST_START_FAILED");
    },
  });
  await until(() => f.progress.value?.error);
  assert.equal(f.progress.value.canRollback, false);
  assert.equal(await f.progress.decide("rollback"), false);
  assert.equal(f.app.relaunches, 0);
  assert.equal(f.app.quits, 0);
});
test("a late Host begins an independent reminder without resetting it on duplicate signals", async (t) => {
  const { startupStages } = await import("./company-startup.mjs");
  const f = await trial(t);
  let now = 0;
  const stages = startupStages(f.options.runBootstrap(), 0, 180000, 90000, () => now);
  now = 320000;
  assert.equal(stages.progress().slow, true);
  stages.record("host-ready", 103);
  now += 89999;
  stages.record("host-ready", 107);
  assert.equal(stages.progress().slow, false);
  now++;
  assert.equal(stages.progress().slow, true);
  stages.record("page-loaded");
  assert.equal(stages.progress().stage, "plugins");
  await stages.flushed();
});

test("late Host startup still requires the mounted packages and page observations", async (t) => {
  const f = await trial(t);
  await f.start({ ...f.options, hostReminderMs: 5000 });
  await new Promise((resolve) => setTimeout(resolve, 750));
  assert.equal(f.app.relaunches, 0);
  f.app.emit("gea-host-ready", 321);
  assert.equal(await f.installation.confirmRuntime([]), false);
  const pending = JSON.parse(
    await readFile(join(f.profile, "gea/plugin-updates/trial-observation.json")),
  );
  assert.equal(pending.stage, "host-missing");
  assert.equal(pending.packageName, companyPackageNames[0]);
  assert.equal(await confirmTrial(f), true);
  await new Promise((resolve) => setTimeout(resolve, 600));
  assert.equal(f.app.relaunches, 0);
  assert.equal((await f.installation.store.status()).verified, "candidate");
});

test("recovery exit requires a final state from the same operation or a completed Host stop", async () => {
  const { requestPluginExit } = await import("./company-restart.cjs");
  for (const [state, id, stopped, accepted] of [
    ["running", "A", false, false],
    ["unknown", "A", false, false],
    ["ready", "B", false, false],
    ["failed", "A", false, true],
    ["ready", "A", false, true],
    ["lost", "A", false, false],
    ["lost", "A", true, true],
  ]) {
    const host = {
      updateTasks: async (action) => assert.equal(action, "lock"),
      updateOperation: async (request) => {
        assert.equal(request.operationId, "A");
        if (state === "lost") throw Error("HOST_LOST");
        return { ok: true, value: { operationId: id, state } };
      },
    };
    const key = {
      request: { kind: "plugins-restart" },
      operationId: "A",
      promise: Promise.resolve(),
    };
    const takeover = {
      operation: key,
      paused: true,
      dependencies: { host: () => host },
    };
    let quits = 0;
    const exit = () =>
      requestPluginExit(
        takeover,
        () => stopped,
        () => quits++,
      );
    const pending = exit();
    assert.equal(await exit(), false);
    assert.equal(await pending, accepted);
    assert.equal(quits, Number(accepted));
    assert.equal(takeover.recovery, undefined);
    key.request.kind = "desktop";
    assert.equal(await exit(), false);
  }
});

test("a recovered Host cannot finalize a superseded plugin exit", async () => {
  const { requestPluginExit } = await import("./company-restart.cjs");
  const host = {
    updateTasks: async () => {},
    updateOperation: async () => {
      takeover.operation = undefined;
      return { ok: true, value: { operationId: "A", state: "ready" } };
    },
  };
  const takeover = {
    operation: {
      request: { kind: "plugins" },
      operationId: "A",
      promise: Promise.resolve(),
    },
    paused: true,
    dependencies: { host: () => host },
  };
  let quits = 0;
  assert.equal(
    await requestPluginExit(
      takeover,
      () => false,
      () => quits++,
    ),
    false,
  );
  assert.equal(quits, 0);
});
