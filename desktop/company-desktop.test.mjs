import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtemp, mkdir, writeFile, readFile, rm } from "node:fs/promises";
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
    },
    whenReady: async () => {},
    getPath: () => profile,
  });
  t.after(async () => {
    app.emit("before-quit");
    for (const desktop of desktops) await desktop.flushDiagnostics?.();
    await rm(profile, { recursive: true, force: true });
  });
  const options = {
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
    trialTimeoutMs: 500,
    hostTimeoutMs: 500,
  };
  async function start(input) {
    const desktop = await startCompanyDesktop(input);
    desktops.push(desktop);
    return desktop;
  }
  return { profile, installation, app, options, start };
}

test("the actual company desktop coordinator restores the verified selection when trial loading throws", async (t) => {
  const f = await trial(t);
  const result = await f.start({
    ...f.options,
    loadOfficial() {
      throw Error("HOST_START_FAILED");
    },
  });
  assert.equal(result.status, "started");
  assert.equal(f.app.relaunches, 1);
  assert.equal(f.app.quits, 1);
  assert.equal((await f.installation.beginBoot()).id, "baseline");
  assert.equal(await readFile(join(f.profile, "saved-session"), "utf8"), "history and draft");
});

test("a confirmed Host and client prevent rollback, while a missing startup confirmation causes rollback", async (t) => {
  for (const confirmed of [true, false])
    await t.test(String(confirmed), async (t) => {
      const f = await trial(t);
      await f.start(f.options);
      if (confirmed) await f.installation.store.confirmBoot("candidate");
      if (confirmed) await new Promise((resolve) => setTimeout(resolve, 850));
      else {
        const deadline = Date.now() + 5000;
        while (!f.app.relaunches && Date.now() < deadline)
          await new Promise((resolve) => setTimeout(resolve, 50));
      }
      assert.equal(f.app.relaunches, confirmed ? 0 : 1);
      assert.equal(
        (await f.installation.store.status()).active,
        confirmed ? "candidate" : "baseline",
      );
    });
});

test("bootstrap failure starts a verified graph through the recovery entry without rerunning installation", async (t) => {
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

test("auxiliary window failures do not roll back a trial and a main window failure does", async (t) => {
  const f = await trial(t);
  const primary = desktopWindow(true),
    auxiliary = desktopWindow(false);
  await f.start({
    ...f.options,
    trialTimeoutMs: 15_000,
    loadOfficial() {
      f.app.emit("browser-window-created", {}, auxiliary);
      f.app.emit("browser-window-created", {}, primary);
    },
  });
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
  const deadline = Date.now() + 3000;
  while (!f.app.relaunches && Date.now() < deadline)
    await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(f.app.relaunches, 1);
  assert.equal((await f.installation.store.status()).active, "baseline");
});

test("a confirmed trial rejects a late main window failure before the coordinator polls", async (t) => {
  const f = await trial(t);
  const primary = desktopWindow(true);
  await f.start({
    ...f.options,
    loadOfficial() {
      f.app.emit("browser-window-created", {}, primary);
    },
  });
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
  const dialogs = [];
  await f.start({
    ...f.options,
    dialog: {
      showMessageBox: async (options) => {
        dialogs.push(options);
        return { response: 1 };
      },
    },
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
  assert.equal(dialogs.length, 1);
  assert.equal(dialogs[0].title, "GEA 启动恢复");
  assert.equal(f.app.relaunches, 0);
  assert.equal(f.app.quits, 1);
});

test("a slow Host has a separate bounded window for client proof", async (t) => {
  const { startupStages } = await import("./company-startup.mjs");
  const f = await trial(t);
  let now = 33_000;
  const stages = startupStages(f.options.runBootstrap(), 0, 180_000, 90_000, () => now);
  stages.record("host-started", 103);
  now += 111_000;
  assert.equal(stages.expired(), false);
  stages.record("host-ready", 103);
  now += 89_999;
  stages.record("host-ready", 107);
  assert.equal(stages.expired(), false);
  now++;
  assert.equal(stages.expired(), true);
  assert.equal(stages.timeout(), "GEA_TRIAL_STARTUP_TIMEOUT");
  await stages.flushed();
  const log = JSON.parse(await readFile(join(f.profile, "gea/plugin-updates/startup-trial.json")));
  assert.deepEqual(
    log.processes.map((row) => row.elapsedMs),
    [33000, 33000, 144000],
  );
  const hung = startupStages(f.options.runBootstrap(), now, 180_000, 90_000, () => now);
  now += 180_000;
  hung.record("host-ready", 103);
  assert.equal(hung.expired(), true);
  assert.equal(hung.timeout(), "GEA_TRIAL_HOST_TIMEOUT");
  await hung.flushed();
});

test("late Host startup still requires the mounted packages and page observations", async (t) => {
  const f = await trial(t);
  await f.start({ ...f.options, hostTimeoutMs: 5000 });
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
