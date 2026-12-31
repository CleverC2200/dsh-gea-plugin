import test from "node:test";
import assert from "node:assert/strict";
import { build } from "esbuild";
import { createRequire } from "node:module";
import { runInNewContext } from "node:vm";
import { clientBuildOptions } from "../scripts/client-build.mjs";
const require = createRequire(import.meta.url);
const rendererProvidedModules = new Set([
  "@deepseek-ai/dsh-client-store",
  "@deepseek-ai/dsh-client-ui-primitives",
]);
const requireClientModule = (name) => (rendererProvidedModules.has(name) ? {} : require(name));
const { outputFiles } = await build({
  entryPoints: ["src/client.tsx"],
  bundle: true,
  write: false,
  format: "cjs",
  platform: "node",
  external: [...clientBuildOptions("").external, "react-dom", "react-dom/*"],
  loader: { ".css": "text", ".module.css": "text" },
});
test("public account actions consume the same GEA Host identity and reject expired login without inventing client authentication", async () => {
  const module = { exports: {} };
  const endpoints = [];
  const identityResponse = Promise.withResolvers();
  let authenticated = false;
  let pollStatus = "pending";
  let remoteLogout = "confirmed";
  let environment = "production";
  const fetch = async (url, options) => {
    endpoints.push([url, options]);
    if (url === "/api/gea-html/identity") {
      await identityResponse.promise;
      return Response.json({
        scope: authenticated ? "host-owned" : null,
        status: {
          environment,
          environments: ["production", "test"],
          authenticated,
          loginState: authenticated
            ? "authenticated"
            : pollStatus === "expired"
              ? "expired"
              : "signed-out",
          user: authenticated ? { name: "真实Host投影" } : null,
        },
      });
    }
    const endpoint = url.split("/").pop();
    let value;
    if (endpoint === "start") {
      environment = JSON.parse(options.body).environment;
      authenticated = false;
      value = { loginId: "host-qr", image: "data:image/png;base64,host", expiresIn: 120 };
    }
    if (endpoint === "poll") {
      authenticated = pollStatus === "authenticated";
      value = { status: pollStatus };
    }
    if (endpoint === "prepare") {
      environment = JSON.parse(options.body).environment;
      authenticated = false;
      value = {
        challengeId: "host-captcha",
        image: "data:image/jpg;base64,fixture",
        expiresIn: 60,
      };
    }
    if (endpoint === "password") {
      authenticated = true;
      value = { authenticated: true };
    }
    if (endpoint === "accounts") value = { shared: false, entries: [] };
    if (endpoint === "logout") {
      authenticated = false;
      value = { authenticated: false, remoteLogout };
    }
    return Response.json({ ok: true, value });
  };
  runInNewContext(outputFiles[0].text, {
    module,
    exports: module.exports,
    require: requireClientModule,
    fetch,
    Response,
    AbortController,
    AbortSignal,
    CustomEvent,
    window: new EventTarget(),
    crypto: globalThis.crypto,
    console,
    setTimeout,
    clearTimeout,
  });
  const provided = new Map();
  const ctx = {
    inject() {},
    effect: () => {},
    provide: (name, value) => provided.set(name, value),
    locale: { bind: () => (key) => key },
    slots: { inject: () => {} },
    agentWorkbench: {},
    remote: {},
  };
  module.exports.apply(ctx);
  const account = provided.get("businessAccount"),
    identity = provided.get("geaIdentity");
  assert.equal(account.getSnapshot, identity.getSnapshot);
  assert.equal(account.subscribe, identity.subscribe);
  const signal = new AbortController().signal;
  assert.equal((await account.startLogin(signal, "test")).loginId, "host-qr");
  assert.equal(account.getSnapshot().state, "unknown");
  identityResponse.resolve();
  await account.refreshIdentity(signal);
  assert.equal(account.getSnapshot().status.environment, "test");
  assert.deepEqual([...account.getSnapshot().status.environments], ["production", "test"]);
  assert.equal(await account.pollLogin("host-qr", signal), false);
  assert.equal(account.getSnapshot().state, "confirmed");
  pollStatus = "expired";
  await assert.rejects(account.pollLogin("host-qr", signal), /过期/);
  assert.equal(account.getSnapshot().status.authenticated, false);
  pollStatus = "authenticated";
  assert.equal(await account.pollLogin("host-qr", signal), true);
  await account.refreshIdentity(signal);
  assert.equal(account.getSnapshot().status.authenticated, true);
  await account.logout(signal);
  await account.refreshIdentity(signal);
  assert.equal(account.getSnapshot().status.authenticated, false);
  assert.equal(account.getSnapshot().scope, null);
  const list = await account.manageLoginAccounts({ environment: "test", action: "list" }, signal);
  assert.equal(list.entries.length, 0);
  const challenge = await account.preparePasswordLogin(signal, "test");
  assert.equal(challenge.challengeId, "host-captcha");
  await account.refreshIdentity(signal);
  assert.equal(account.getSnapshot().status.environment, "test");
  await account.loginWithPassword(
    {
      challengeId: challenge.challengeId,
      username: "employee",
      password: " synthetic ",
      captcha: "a1B2",
    },
    signal,
  );
  await account.refreshIdentity(signal);
  assert.equal(account.getSnapshot().status.authenticated, true);
  remoteLogout = "unconfirmed";
  await assert.rejects(account.logout(signal), { code: "GEA_LOGOUT_UNCONFIRMED" });
  await account.refreshIdentity(signal);
  assert.equal(account.getSnapshot().status.authenticated, false);
  assert.equal(account.getSnapshot().scope, null);
  await assert.rejects(account.logout(signal, true), { code: "GEA_LOGOUT_BOTH_FAILED" });
  assert.deepEqual(
    JSON.parse(endpoints.filter(([url]) => url.endsWith("/logout")).at(-1)[1].body),
    { forget: true },
  );
  await account.startLogin(signal, "production");
  await account.refreshIdentity(signal);
  assert.equal(account.getSnapshot().status.environment, "production");
  assert.deepEqual(
    endpoints
      .filter(([url]) => url.includes("/login/start"))
      .map(([, options]) => JSON.parse(options.body)),
    [{ environment: "test" }, { environment: "production" }],
  );
  assert.deepEqual(
    endpoints
      .filter(([url]) => url.includes("/login/poll"))
      .map(([, options]) => JSON.parse(options.body)),
    [{ loginId: "host-qr" }, { loginId: "host-qr" }, { loginId: "host-qr" }],
  );
});

test("a cancelled account login cannot refresh the identity or accept its late challenge", async () => {
  const module = { exports: {} };
  const pending = Promise.withResolvers();
  let reads = 0;
  const fetch = async (url) => {
    if (url === "/api/gea-html/identity") {
      reads++;
      return Response.json({
        scope: null,
        status: { environment: "test", environments: ["test"], authenticated: false, user: null },
      });
    }
    return pending.promise;
  };
  runInNewContext(outputFiles[0].text, {
    module,
    exports: module.exports,
    require: requireClientModule,
    fetch,
    Response,
    AbortController,
    AbortSignal,
    CustomEvent,
    window: new EventTarget(),
    crypto: globalThis.crypto,
    console,
    setTimeout,
    clearTimeout,
  });
  const provided = new Map();
  module.exports.apply({
    inject() {},
    effect: () => {},
    provide: (name, value) => provided.set(name, value),
  });
  const account = provided.get("businessAccount"),
    controller = new AbortController();
  const cancelled = account.startLogin(controller.signal, "test");
  controller.abort();
  pending.resolve(
    Response.json({ ok: true, value: { loginId: "late", image: "fixture", expiresIn: 120 } }),
  );
  await assert.rejects(cancelled, { name: "AbortError" });
  assert.equal(reads, 0);
  assert.equal(account.getSnapshot().state, "unknown");
});

for (const [desktop, authenticated, expected] of [
  [true, false, 0],
  [true, true, 0],
  [false, false, 0],
])
  test(`GEA account leaves login presentation to Workbench: desktop=${desktop}, authenticated=${authenticated}`, async () => {
    const module = { exports: {} },
      provided = new Map(),
      opened = [];
    const window = new EventTarget();
    if (desktop) window.dshDesktop = { protocolVersion: 1 };
    runInNewContext(outputFiles[0].text, {
      module,
      exports: module.exports,
      require: requireClientModule,
      fetch: async (url) =>
        Response.json(
          url === "/api/gea-html/identity"
            ? {
                scope: authenticated ? "host-owned" : null,
                status: {
                  environment: "production",
                  authenticated,
                  loginState: authenticated ? "authenticated" : "signed-out",
                  user: null,
                },
              }
            : { ok: true, value: { loginId: "company", expiresIn: 120 } },
        ),
      Response,
      AbortController,
      AbortSignal,
      CustomEvent,
      window,
      crypto: globalThis.crypto,
      console,
      setTimeout,
      clearTimeout,
    });
    const disposers = [];
    const scope = {
      slots: {
        inject: (_name, callback) => disposers.push(callback()),
        entries: () => [{ options: { key: "gea-proof" } }],
      },
      agentWorkbench: {
        open: async (id) => {
          opened.push(id);
          return true;
        },
      },
    };
    module.exports.apply({
      effect: () => {},
      provide: (name, value) => provided.set(name, value),
      inject: (names, callback) => {
        if (!names.includes("geaIdentity")) return callback(scope);
      },
    });
    assert.equal(opened.length, 0);
    await provided.get("businessAccount").startLogin(new AbortController().signal, "production");
    assert.equal(opened.length, expected);
    if (expected) assert.equal(opened[0], "gea-proof");
    for (const dispose of disposers) dispose?.();
  });

test("the public catalog provider uses Host RPC and refreshes the same identity projection after directory failure", async () => {
  const module = { exports: {} },
    provided = new Map(),
    requests = [];
  let authenticated = true,
    failed = false,
    pending;
  const catalog = {
    agents: [{ id: "fixture-agent", agentCode: null, agentName: null, businessDomain: null }],
    domains: { kind: "unavailable", message: "业务分类暂不可用" },
  };
  runInNewContext(outputFiles[0].text, {
    module,
    exports: module.exports,
    require: requireClientModule,
    fetch: async (url, options) => {
      requests.push({ url, options });
      if (url === "/api/gea-html/identity")
        return Response.json({
          scope: authenticated ? "catalog-scope" : null,
          status: {
            environment: "production",
            authenticated,
            loginState: authenticated ? "authenticated" : "expired",
            user: null,
          },
        });
      assert.equal(url, "/api/gea-proof/navigation/catalog");
      assert.equal(options.method, "POST");
      assert.deepEqual(JSON.parse(options.body), {});
      if (pending) return pending.promise;
      if (failed) {
        authenticated = false;
        return Response.json({ ok: false, error: { code: "GEA_HTTP_401", message: "请重新登录" } });
      }
      return Response.json({ ok: true, value: catalog });
    },
    Response,
    AbortController,
    AbortSignal,
    CustomEvent,
    window: new EventTarget(),
    crypto: globalThis.crypto,
    console,
    setTimeout,
    clearTimeout,
  });
  module.exports.apply({
    inject() {},
    effect: () => {},
    provide: (name, value) => provided.set(name, value),
  });
  const navigation = provided.get("businessNavigation"),
    account = provided.get("businessAccount");
  assert.ok(navigation, "GEA must provide Workbench's public businessNavigation contract");
  const signal = new AbortController().signal;
  await account.refreshIdentity(signal);
  assert.deepEqual(JSON.parse(JSON.stringify(await navigation.read(signal))), catalog);
  failed = true;
  await assert.rejects(navigation.read(signal), /请重新登录/);
  assert.equal(account.getSnapshot().status.loginState, "expired");
  assert.equal(provided.get("geaIdentity").getSnapshot().scope, null);
  pending = Promise.withResolvers();
  const controller = new AbortController();
  const cancelled = navigation.read(controller.signal);
  controller.abort();
  pending.resolve(Response.json({ ok: true, value: catalog }));
  await assert.rejects(cancelled, { name: "AbortError" });
  assert.equal(requests.filter((request) => request.url === "/api/gea-html/identity").length, 2);
});
