const test = require("node:test");
const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { runInNewContext } = require("node:vm");

async function start(ownsLock, workspace = "production", warningHome, options = {}) {
  const events = [];
  let finish, fail;
  const finished = new Promise((resolve, reject) => {
    finish = resolve;
    fail = reject;
  });
  const env = { DSH_HOME: "/other-shared-home" };
  if (warningHome) env.GEA_WARNING_HOME = warningHome;
  const testing = workspace === "test";
  const electron = testing ? "GEA Desktop Test" : "GEA Desktop";
  const company = testing ? "Synear GEA Test" : "Synear GEA";
  const paths = {};
  runInNewContext(readFileSync(__dirname + "/official-main.cjs", "utf8"), {
    __dirname: "/app",
    process: {
      argv: ["/app/GEA", ...(testing ? ["--gea-workspace=test"] : [])],
      execPath: "/app/GEA",
      resourcesPath: "/resources",
      env,
    },
    require(name) {
      if (name === "node:path") return require(name).posix;
      if (name === "node:fs") return { mkdirSync() {} };
      if (name === "./installation-readiness.cjs")
        return {
          ...require(name),
          resumePendingInstallation: (app) =>
            options.resume ? options.resume(app) : Promise.resolve(false),
        };
      if (name === "electron")
        return {
          dialog: {
            showErrorBox(_title, message) {
              fail(Error(message));
            },
          },
          app: {
            setPath(key, value) {
              paths[key] = value;
            },
            on() {},
            getVersion() {
              return "0.2.0-rc.2.20261104.1";
            },
            requestSingleInstanceLock() {
              assert.deepEqual(paths, {
                userData: "/user/AppData/Roaming/" + electron,
                sessionData: "/user/AppData/Roaming/" + electron,
              });
              events.push("lock");
              return ownsLock;
            },
            quit() {
              events.push("quit");
              finish();
            },
            exit(code) {
              events.push(["exit", code]);
              finish();
            },
            whenReady() {
              return Promise.resolve();
            },
            getPath() {
              return "/user/AppData/Roaming";
            },
          },
        };
      if (name === "./company-desktop.mjs")
        return {
          async startCompanyDesktop(options) {
            assert.equal(options.root, "/app");
            assert.equal(options.resources, "/resources");
            assert.equal(options.workspace, workspace);
            assert.equal(options.legacyHome, testing ? undefined : "/user/AppData/Roaming/.dsh");
            assert.equal(env.DSH_HOME, "/user/AppData/Roaming/" + company + "/DSH");
            assert.equal(env.GEA_WARNING_HOME, warningHome ?? env.DSH_HOME + "/warning");
            events.push(["bootstrap", options.app.getPath("appData") + "/dsh-gea-desktop"]);
            env.GEA_COMPANY_CLIENT = "1";
            options.loadOfficial();
          },
        };
      if (name === "./lib/main.js") {
        assert.equal(env.GEA_COMPANY_CLIENT, "1");
        events.push("official-main");
        finish();
      } else throw Error(name);
    },
  });
  options.synchronous?.({ events, paths, env });
  await finished;
  return events;
}

test("a second desktop instance never starts bootstrap or cleanup", async () => {
  assert.deepEqual(await start(false), ["lock", "quit"]);
});

test("the shipped company entry delegates preparation and rollback before loading official main", async () => {
  const events = await start(true);
  assert.equal(events[0], "lock");
  assert.equal(events[1][0], "bootstrap");
  assert.equal(events[1].at(-1), "/user/AppData/Roaming/dsh-gea-desktop");
  assert.equal(events[2], "official-main");
});

test("the test workspace uses its own Electron and company data without migrating from .dsh", async () => {
  assert.equal((await start(true, "test")).at(-1), "official-main");
});

test("the company workspace preserves an explicitly configured warning service directory", async () => {
  assert.equal((await start(true, "test", "/configured-warning-service")).at(-1), "official-main");
});

test("the bundled model picker policy applies only in the company client", () => {
  const { parseDocument } = require("yaml");
  const document = parseDocument(readFileSync(__dirname + "/../cordis.patch.yml", "utf8"), {
    customTags: [{ tag: "tag:yaml.org,2002:js", resolve: (value) => ({ expression: value }) }],
  });
  assert.deepEqual(document.errors, []);
  const rows = document.toJS();
  const expression = rows.find((row) => row.id === "ui-model-selection").config.visibleProviders
    .expression;
  const ordinary = runInNewContext(expression, { process: { env: {} } });
  assert.equal(ordinary, undefined);
  const company = runInNewContext(expression, { process: { env: { GEA_COMPANY_CLIENT: "1" } } });
  assert.deepEqual(Array.from(company), ["gea-analysis"]);
});

test("the company desktop packages every module used by cleanup and refresh", async () => {
  const { officialGeaBranding } = await import("./official-branding.mjs");
  const result = officialGeaBranding(
    { files: [], extraResources: [], extraMetadata: {} },
    { companySeed: "/seed" },
  );
  const files = result.files.find((row) => typeof row === "object" && row.to === ".").filter;
  for (const file of [
    "official-main.cjs",
    "installation-readiness.cjs",
    "company-desktop.mjs",
    "company-installation.mjs",
    "company-pnpm.mjs",
    "windows-job.mjs",
    "company-bootstrap.mjs",
    "company.config.json",
    "company-home-migration.mjs",
    "company-draft-upgrade.mjs",
    "company-workspace.mjs",
    "company-gea-refresh.mjs",
    "company-update.mjs",
    "company-archives.mjs",
    "legacy-gea-cleanup.mjs",
    "plugin-storage.mjs",
    "plugin-store-lock.mjs",
    "physical-fs.mjs",
  ])
    assert.ok(files.includes(file), file);
  const policy = result.extraResources.find((resource) => resource.to === "scripts");
  assert.deepEqual(policy?.filter, [
    "ci-core-policy.mjs",
    "ci-core-policy.json",
    "supported-cores.json",
  ]);
});

test("ordinary startup with no Pending preserves synchronous setup before asynchronous bootstrap", async (t) => {
  const { mkdtemp, rm } = require("node:fs/promises");
  const { tmpdir } = require("node:os");
  const { join } = require("node:path");
  const { resumePendingInstallation } = require("./installation-readiness.cjs");
  const folder = await mkdtemp(join(tmpdir(), "gea-entry-no-pending-"));
  t.after(() => rm(folder, { recursive: true, force: true }));
  let beforeAsync;
  const events = await start(true, "production", undefined, {
    resume: (app) =>
      resumePendingInstallation(app, {
        platform: "win32",
        localAppData: folder,
        execPath: "/app/GEA",
      }),
    synchronous: (state) => {
      beforeAsync = [...state.events];
      assert.equal(state.paths.userData, "/user/AppData/Roaming/GEA Desktop");
      assert.equal(state.env.DSH_HOME, "/other-shared-home");
    },
  });
  assert.deepEqual(beforeAsync, []);
  assert.equal(events[0], "lock");
  assert.equal(events[1][0], "bootstrap");
  assert.equal(events[2], "official-main");
});

test(
  "valid Pending is verified asynchronously and handed off before locking or bootstrap",
  { timeout: 10000 },
  async (t) => {
    const { mkdtemp, rm, mkdir, writeFile, realpath } = require("node:fs/promises");
    const { tmpdir } = require("node:os");
    const { join } = require("node:path");
    const { createHash } = require("node:crypto");
    const { EventEmitter } = require("node:events");
    const { resumePendingInstallation } = require("./installation-readiness.cjs");
    const folder = await realpath(await mkdtemp(join(tmpdir(), "gea-entry-pending-")));
    t.after(() => rm(folder, { recursive: true, force: true }));
    const bytes = "controlled source identity";
    const digest = createHash("sha256").update(bytes).digest("hex");
    const cache = join(folder, "Synear-GEA-install-sources", digest);
    await mkdir(cache, { recursive: true });
    const source = join(cache, "installer.exe");
    await writeFile(source, bytes);
    const executable = "/app/GEA";
    const target = require("node:path").dirname(require("node:path").resolve(executable));
    await writeFile(
      join(folder, "Synear-GEA-pending-installation.json"),
      JSON.stringify({
        Target: target,
        RecoverySource: source,
        SourceDigest: digest,
        Version: "0.2.0-rc.2.20261218.905",
        Phase: "installed-pending-reboot",
      }),
    );
    const verified = Promise.withResolvers();
    const continueVerification = Promise.withResolvers();
    let state, launched;
    const starting = start(true, "production", undefined, {
      synchronous: (value) => {
        state = value;
        assert.deepEqual(value.events, []);
      },
      resume: (app) =>
        resumePendingInstallation(app, {
          platform: "win32",
          localAppData: folder,
          execPath: executable,
          verifySource: async (actual, entry, version) => {
            assert.equal(actual, source);
            assert.equal(entry, executable);
            assert.equal(version, "0.2.0-rc.2.20261218.905");
            verified.resolve();
            await continueVerification.promise;
          },
          spawn: (file, args, setup) => {
            launched = { file, args, setup };
            const child = new EventEmitter();
            child.unref = () => {};
            process.nextTick(() => child.emit("spawn"));
            return child;
          },
        }),
    });
    await verified.promise;
    assert.deepEqual(state.events, []);
    assert.equal(state.env.DSH_HOME, "/other-shared-home");
    assert.equal(launched, undefined);
    continueVerification.resolve();
    const events = await starting;
    assert.deepEqual(events, [["exit", 0]]);
    assert.equal(launched.file, source);
    assert.deepEqual(launched.args, ["/S", "--gea-resume-startup=" + process.pid]);
    assert.equal(state.env.GEA_COMPANY_CLIENT, undefined);
    assert.equal(state.env.DSH_HOME, "/other-shared-home");
  },
);
