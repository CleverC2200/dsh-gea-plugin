const test = require("node:test");
const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { runInNewContext } = require("node:vm");

function start(ownsLock, workspace = "production", warningHome) {
  const events = [];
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
      if (name === "node:path") return require(name);
      if (name === "node:fs") return { mkdirSync() {} };
      if (name === "electron")
        return {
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
      } else throw Error(name);
    },
  });
  return events;
}

test("a second desktop instance never starts bootstrap or cleanup", () => {
  assert.deepEqual(start(false), ["lock", "quit"]);
});

test("the shipped company entry delegates preparation and rollback before loading official main", () => {
  const events = start(true);
  assert.equal(events[0], "lock");
  assert.equal(events[1][0], "bootstrap");
  assert.equal(events[1].at(-1), "/user/AppData/Roaming/dsh-gea-desktop");
  assert.equal(events[2], "official-main");
});

test("the test workspace uses its own Electron and company data without migrating from .dsh", () => {
  assert.equal(start(true, "test").at(-1), "official-main");
});

test("the company workspace preserves an explicitly configured warning service directory", () => {
  assert.equal(start(true, "test", "/configured-warning-service").at(-1), "official-main");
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
    "company-desktop.mjs",
    "company-installation.mjs",
    "company-pnpm.mjs",
    "windows-job.mjs",
    "company-bootstrap.mjs",
    "company.config.json",
    "company-home-migration.mjs",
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
