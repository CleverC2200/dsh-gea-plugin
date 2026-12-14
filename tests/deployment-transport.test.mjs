import test from "node:test";
import assert from "node:assert/strict";
import { build } from "esbuild";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import companyDefaults from "../desktop/company.config.json" with { type: "json" };

const built = await build({
  stdin: {
    contents:
      "export { Business } from './src/host/business.ts'; export { createCapabilityRegistry } from './src/capability/registry.ts';",
    resolveDir: process.cwd(),
  },
  bundle: true,
  packages: "external",
  write: false,
  platform: "node",
  format: "cjs",
});
const mod = { exports: {} };
new Function("require", "module", "exports", built.outputFiles[0].text)(
  createRequire(import.meta.url),
  mod,
  mod.exports,
);
const { Business, createCapabilityRegistry } = mod.exports;
const environments = {
  production: "https://production.fixture/gea",
  test: "https://test.fixture/gea",
};
function fixture(t, extra = {}) {
  const business = new Business({
    runtimeDir: tmpdir(),
    geaEnvironments: environments,
    requestTimeoutMs: 1000,
    ...extra,
  });
  const login = (environment) =>
    business.restoreDesktopLogin({
      schema: 1,
      environment,
      base: environments[environment],
      auth: {
        token: environment + "-token",
        tenantId: "0",
        id: "user",
        name: "User",
        username: "user",
      },
    });
  login("production");
  t.after(() => business.dispose());
  return { business, login };
}

test("Host blocks a known wrong-environment gateway before sending credentials", async (t) => {
  const { business } = fixture(t);
  let calls = 0;
  t.mock.method(globalThis, "fetch", async () => {
    calls++;
    return Response.json({});
  });
  await assert.rejects(
    business.fetchExternal(environments.test + "/sys/user/getUserInfo", {
      headers: { "X-Access-Token": "production-token" },
    }),
    /GEA_TARGET_ENVIRONMENT_MISMATCH/,
  );
  await assert.rejects(
    business.fetchExternal("https://unknown.fixture/leak", {
      headers: { "X-Access-Token": "production-token" },
    }),
    /GEA_TARGET_NOT_REGISTERED/,
  );
  assert.equal(calls, 0);
});

test("one shared memory deployment retains each login environment and identity", async (t) => {
  const { business, login } = fixture(t, {
    memoryGatewayUrl: "https://shared-memory.fixture",
  });
  const calls = [];
  t.mock.method(globalThis, "fetch", async (url, init) => {
    const headers = new Headers(init.headers),
      environment = headers.get("X-GEA-Environment");
    calls.push(String(url));
    assert.equal(headers.get("X-Access-Token"), environment + "-token");
    return Response.json({
      success: true,
      result: {
        scope: { environment, tenantId: "0", userId: "user" },
        generationEnabled: false,
        revision: 0,
        bankGeneration: 0,
        count: 0,
        updatedAt: null,
      },
    });
  });
  const signal = new AbortController().signal;
  assert.equal((await business.memory.state(signal)).scope.environment, "production");
  login("test");
  assert.equal((await business.memory.state(signal)).scope.environment, "test");
  assert.deepEqual(calls, [
    "https://shared-memory.fixture/v1/memory/state",
    "https://shared-memory.fixture/v1/memory/state",
  ]);
});

test("warning scheduler uses the registered deployment and original login environment", async (t) => {
  const target = "https://scheduler.fixture/client";
  const { business } = fixture(t, {
    warningSchedulerEnvironments: { production: target },
  });
  business.setCapabilities(
    createCapabilityRegistry([
      {
        id: "aps",
        label: "APS",
        enabled: true,
        maxEffect: "view",
        skills: [],
        routing: { keywords: [], summary: "APS" },
        data: { consumerCode: "aps", tables: [], rules: [] },
      },
    ]),
  );
  t.mock.method(globalThis, "fetch", async (url, init) => {
    assert.equal(String(url), target);
    assert.equal(new Headers(init.headers).get("X-GEA-Environment"), "production");
    assert.equal(new Headers(init.headers).get("X-Access-Token"), "production-token");
    return Response.json({ ok: true, value: { job: null } });
  });
  assert.deepEqual(
    await business.warningScheduler({ operation: "poll" }, new AbortController().signal),
    { job: null },
  );
});

test("changing login cancels an adapter that ignores abort and cannot publish its response", async (t) => {
  const { business, login } = fixture(t);
  const entered = Promise.withResolvers(),
    release = Promise.withResolvers();
  t.mock.method(globalThis, "fetch", async () => {
    entered.resolve();
    await release.promise;
    return Response.json({ success: true });
  });
  const pending = business.fetchExternal(environments.production + "/sys/user/getUserInfo");
  await entered.promise;
  login("test");
  release.resolve();
  await assert.rejects(pending);
});

test("custom DMS environment collisions are rejected before any signed or bearer request is sent", async (t) => {
  let calls = 0;
  t.mock.method(globalThis, "fetch", async () => {
    calls++;
    return Response.json({});
  });
  for (const testTarget of ["https://dms.fixture/base/", "https://dms.fixture/base/test"]) {
    const deployment = (gatewayUrl) => ({
      gatewayUrl,
      secretEnv: "DMS_FIXTURE",
      users: [],
    });
    const { business, login } = fixture(t, {
      dms: {
        production: deployment("https://dms.fixture/base"),
        test: deployment(testTarget),
      },
    });
    login("test");
    await assert.rejects(
      business.fetchExternal(testTarget.replace(/\/$/, "") + "/dms/order/submit", {
        method: "POST",
        headers: { Authorization: "Bearer dms-fixture" },
      }),
      /DMS_ENVIRONMENTS_NOT_DISTINCT/,
    );
  }
  assert.equal(calls, 0);
});

test("company scheduler accepts framework-resolved empty configuration", async (t) => {
  const business = new Business({
    ...companyDefaults,
    warningSchedulerEnvironments: {},
    runtimeDir: tmpdir(),
  });
  t.after(() => business.dispose());
  business.restoreDesktopLogin({
    schema: 1,
    environment: "production",
    base: companyDefaults.geaEnvironments.production,
    auth: {
      token: "fixture-token",
      tenantId: "0",
      id: "user",
      name: "User",
      username: "user",
    },
  });
  business.setCapabilities(
    createCapabilityRegistry([
      {
        id: "aps",
        label: "APS",
        enabled: true,
        maxEffect: "view",
        skills: [],
        routing: { keywords: [], summary: "APS" },
        data: { consumerCode: "aps", tables: [], rules: [] },
      },
    ]),
  );
  let calls = 0;
  t.mock.method(globalThis, "fetch", async (url, init) => {
    calls++;
    assert.equal(String(url), "https://gea.synear.cn:4443/gea-warning/client");
    assert.equal(new Headers(init.headers).get("X-Access-Token"), "fixture-token");
    assert.equal(new Headers(init.headers).get("X-GEA-Environment"), "production");
    return Response.json({ ok: true, value: { enabled: true } });
  });
  assert.deepEqual(
    await business.warningScheduler({ operation: "feishu-status" }, new AbortController().signal),
    { enabled: true },
  );
  assert.equal(calls, 1);
});

test("empty scheduler configuration never registers the company endpoint for a custom deployment", async (t) => {
  const { business } = fixture(t, { warningSchedulerEnvironments: {} });
  business.setCapabilities(
    createCapabilityRegistry([
      {
        id: "aps",
        label: "APS",
        enabled: true,
        maxEffect: "view",
        skills: [],
        routing: { keywords: [], summary: "APS" },
        data: { consumerCode: "aps", tables: [], rules: [] },
      },
    ]),
  );
  let calls = 0;
  t.mock.method(globalThis, "fetch", async () => {
    calls++;
    return Response.json({ ok: true });
  });
  await assert.rejects(
    business.warningScheduler({ operation: "feishu-status" }, new AbortController().signal),
    /WARNING_SCHEDULER_NOT_CONFIGURED/,
  );
  assert.equal(calls, 0);
});

function warningFixture(t, reply) {
  const { business, login } = fixture(t, {
    warningSchedulerEnvironments: { production: "https://production.fixture/warning" },
  });
  business.setCapabilities(
    createCapabilityRegistry([
      {
        id: "aps",
        label: "APS",
        enabled: true,
        maxEffect: "view",
        skills: [],
        routing: { keywords: [], summary: "APS" },
        data: { consumerCode: "aps", tables: [], rules: [] },
      },
    ]),
  );
  const calls = [];
  t.mock.method(globalThis, "fetch", async (_, init) => {
    const input = JSON.parse(init.body);
    calls.push(input);
    return reply(input);
  });
  const send = (operation, params = {}) =>
    business.warningScheduler({ operation, ...params }, new AbortController().signal);
  return { send, calls, login, business };
}
const denied = () => Response.json({ ok: false, reason: "AGENT_ACCESS_DENIED" }, { status: 403 });
const allowed = (value = { job: null }) => Response.json({ ok: true, value });
test("explicit APS denial blocks both timers for five simulated minutes and rechecks once", async (t) => {
  let granted = false;
  const { send, calls } = warningFixture(t, () => (granted ? allowed() : denied()));
  const both = () => Promise.all([send("poll"), send("feishu-status")]);
  assert.ok((await both()).every((x) => x.paused));
  for (let i = 0; i < 20; i++) await both();
  assert.equal(calls.length, 1);
  granted = true;
  await send("complete", { logId: 1 });
  await send("feishu-status", { manual: true });
  assert.equal(calls.length, 3);
  const check = () => send("feishu-status", { recheck: true });
  const results = await Promise.all([check(), check()]);
  assert.equal(results.filter((x) => x.resumed).length, 1);
  assert.equal(calls.length, 4);
  await both();
  assert.equal(calls.length, 6);
  granted = false;
  await both();
  const after = calls.length;
  await both();
  assert.equal(calls.length, after);
});
test("legacy 403, network failure and 5xx do not disable background operations", async (t) => {
  const replies = [
    () => Response.json({ ok: false }, { status: 403 }),
    () => {
      throw Error("timeout");
    },
    () => Response.json({ ok: false, reason: "AGENT_ACCESS_DENIED" }, { status: 503 }),
    () => allowed(),
  ];
  const { send, calls } = warningFixture(t, () => replies.shift()());
  for (let i = 0; i < 3; i++) await assert.rejects(send("poll"));
  assert.deepEqual(await send("poll"), { job: null });
  assert.equal(calls.length, 4);
});
test("late denial and receipts cannot cross login epochs", async (t) => {
  let unblock;
  const pending = new Promise((resolve) => {
    unblock = resolve;
  });
  let first = true;
  const { send, calls, login } = warningFixture(t, () => {
    if (first) {
      first = false;
      return pending;
    }
    return allowed({ job: { logId: 1 } });
  });
  const stale = send("poll");
  login("production");
  unblock(denied());
  await assert.rejects(stale);
  const { receiptSession } = await send("poll");
  assert.ok(receiptSession);
  login("test");
  await assert.rejects(send("poll"));
  login("production");
  await assert.rejects(send("complete", { receiptSession, logId: 1 }), /STALE_LOGIN/);
  await send("poll");
  assert.equal(calls.length, 3);
});

test("allowed first requests serialize without sharing their business results", async (t) => {
  let release;
  const wait = new Promise((resolve) => {
    release = resolve;
  });
  const { send, calls } = warningFixture(t, ({ operation }) =>
    operation === "poll" ? wait : allowed({ enabled: true }),
  );
  const first = send("poll");
  const second = send("feishu-status");
  assert.equal(calls.length, 1);
  release(allowed());
  assert.deepEqual(await first, { job: null });
  assert.deepEqual(await second, { enabled: true });
  assert.equal(calls.length, 2);
});
test("a paused session still completes a claimed job and does not resume on ordinary errors", async (t) => {
  let reply = () => allowed({ job: { logId: 27 } });
  const { send, calls } = warningFixture(t, () => reply());
  const { receiptSession } = await send("poll");
  reply = denied;
  await send("feishu-status");
  reply = () => allowed();
  await send("complete", { logId: 27, receiptSession });
  assert.deepEqual(calls.at(-1), { operation: "complete", logId: 27 });
  reply = () => Response.json({ ok: false }, { status: 503 });
  await assert.rejects(send("feishu-status", { recheck: true }));
  assert.equal((await send("poll")).paused, true);
  assert.equal(calls.length, 4);
});
test("401 invalidates the current identity and prevents further requests", async (t) => {
  const { send, calls } = warningFixture(t, () => Response.json({ ok: false }, { status: 401 }));
  await assert.rejects(send("poll"));
  await assert.rejects(send("feishu-status"));
  assert.equal(calls.length, 1);
});
