import { tmpdir } from "node:os";
import test from "./fixtures/source-test.mjs";
import assert from "node:assert/strict";
import { profile } from "./profile.mjs";
import { build } from "esbuild";
import { createRequire } from "node:module";

test("cancelled login requests cannot publish a late QR challenge or identity", async (t) => {
  const { outputFiles } = await build({
    entryPoints: ["src/host/business.ts"],
    bundle: true,
    packages: "external",
    write: false,
    platform: "node",
    format: "cjs",
  });
  const module = { exports: {} };
  new Function("require", "module", "exports", outputFiles[0].text)(
    createRequire(import.meta.url),
    module,
    module.exports,
  );
  const business = new module.exports.Business({
    runtimeDir: tmpdir(),
    geaEnvironments: {
      production: "https://production.example/gea",
      test: "https://test.example/gea",
    },
    requestTimeoutMs: 1000,
  });
  t.after(() => business.dispose());
  let held = Promise.withResolvers(),
    entered = Promise.withResolvers();
  const fetchMock = t.mock.method(globalThis, "fetch", async () => {
    entered.resolve();
    return held.promise;
  });
  const controller = new AbortController();
  const cancelled = business.loginStart(controller.signal, { environment: "test" });
  await entered.promise;
  controller.abort();
  held.resolve(Response.json({ success: true, result: { qrcodeId: "late" } }));
  await assert.rejects(cancelled, /STALE_SELECTION/);
  assert.equal(business.status().authenticated, false);
  await assert.rejects(
    business.loginPoll({ loginId: "late" }, new AbortController().signal),
    /STALE_LOGIN/,
  );
  held = Promise.withResolvers();
  entered = Promise.withResolvers();
  fetchMock.mock.mockImplementation(async (url) => {
    if (url.includes("getLoginQrcode"))
      return Response.json({ success: true, result: { qrcodeId: "current" } });
    if (url.includes("getQrcodeToken"))
      return Response.json({ success: true, result: { success: true, token: "synthetic" } });
    entered.resolve();
    return held.promise;
  });
  const qr = await business.loginStart(new AbortController().signal, { environment: "production" });
  const polling = new AbortController();
  const late = business.loginPoll({ loginId: qr.loginId }, polling.signal);
  await entered.promise;
  polling.abort();
  held.resolve(
    Response.json({
      success: true,
      result: { userInfo: { id: "late", realname: "Late", tenantId: "0" } },
    }),
  );
  await assert.rejects(late, /STALE_SELECTION/);
  assert.equal(business.status().authenticated, false);
  assert.equal(business.status().user, null);
});

test(
  "expired QR, late identity, 401 and business 403 preserve distinct states",
  { timeout: 60000 },
  async (t) => {
    const app = await profile(t);
    assert.equal(
      (
        await fetch(app.origin + "/api/gea-proof/status", {
          method: "POST",
          body: "{}",
        })
      ).status,
      401,
    );
    assert.equal(
      (
        await fetch(app.origin + "/api/gea-proof/status", {
          method: "POST",
          headers: { Cookie: app.cookie, Origin: "https://foreign.invalid" },
          body: "{}",
        })
      ).status,
      403,
    );
    assert.equal((await app.rpc("plans")).error.code, "LOGIN_REQUIRED");
    app.route((req, res, reply) => {
      if (req.url.pathname.endsWith("/getQrcodeToken")) {
        reply({ success: true, result: { token: "-2" } });
        return true;
      }
    });
    const qr = (await app.rpc("login/start")).value;
    assert.equal((await app.rpc("login/poll", { loginId: qr.loginId })).value.status, "expired");
    let release, started;
    const held = new Promise((resolve) => {
      release = resolve;
    });
    const entered = new Promise((resolve) => {
      started = resolve;
    });
    app.route(async (req, res, reply) => {
      if (req.url.pathname.endsWith("/getUserInfo")) {
        started();
        await held;
        reply({
          success: true,
          result: {
            userInfo: { id: "old", realname: "Old identity", tenantId: "0" },
          },
        });
        return true;
      }
    });
    const first = (await app.rpc("login/start")).value;
    const late = app.rpc("login/poll", { loginId: first.loginId });
    await entered;
    await app.rpc("login/start");
    release();
    assert.equal((await late).ok, false);
    assert.equal((await app.rpc("status")).value.authenticated, false);
    app.route(undefined);
    await app.login();
    const page = (await app.rpc("plans")).value;
    const selected = { queryId: page.queryId, planId: page.records[0].planId };
    const prepared = (await app.rpc("prepare", selected)).value;
    app.route((req, res, reply) => {
      if (req.url.pathname.endsWith("/plans")) {
        reply({ message: "Please sign in again" }, 401);
        return true;
      }
    });
    assert.equal((await app.rpc("plans")).error.code, "GEA_HTTP_401");
    assert.equal((await app.rpc("status")).value.loginState, "expired");
    assert.equal((await app.rpc("prepare", selected)).error.code, "LOGIN_REQUIRED");
    assert.equal(
      (await app.rpc("submit", { previewId: prepared.previewId })).error.code,
      "LOGIN_REQUIRED",
    );
    app.route(undefined);
    await app.login();
    app.route((req, res, reply) => {
      if (req.url.pathname.endsWith("/plans")) {
        reply(
          {
            message: "No sales-plan permission",
            errorCode: "SALES_PLAN_FORBIDDEN",
          },
          403,
        );
        return true;
      }
    });
    const denied = await app.rpc("plans");
    assert.equal(denied.error.code, "GEA_HTTP_403");
    assert.match(denied.error.message, /No sales-plan permission/);
    assert.equal((await app.rpc("status")).value.authenticated, true);
    app.route(undefined);
    assert.equal((await app.rpc("plans")).ok, true);

    const identityLookups = [
      "/sys/logout",
      "/ai/gateway/session",
      "/ai/gateway/agent/session",
      "/ai/gateway/agent/session/current-user/resolve",
    ];
    const isMcpDiscovery = (request) =>
      request.method === "POST" &&
      request.url.pathname.endsWith("/ai/gateway/mcp/proxy/mcp") &&
      ["initialize", "notifications/initialized", "tools/list"].includes(
        JSON.parse(request.body).method,
      );
    assert.ok(
      app.requests.every(
        (request) =>
          request.method === "GET" ||
          identityLookups.some((path) => request.url.pathname.endsWith(path)) ||
          isMcpDiscovery(request),
      ),
      JSON.stringify(
        app.requests
          .filter(
            (request) =>
              request.method !== "GET" &&
              !identityLookups.some((path) => request.url.pathname.endsWith(path)) &&
              !isMcpDiscovery(request),
          )
          .map((request) => ({ method: request.method, path: request.url.pathname })),
      ),
      JSON.stringify(
        app.requests
          .filter(
            (request) =>
              request.method !== "GET" &&
              !identityLookups.some((path) => request.url.pathname.endsWith(path)),
          )
          .map((request) => ({ method: request.method, path: request.url.pathname })),
      ),
    );
  },
);

test(
  "public Host accepts captcha password login and both login methods share server logout",
  { timeout: 60000 },
  async (t) => {
    const app = await profile(t);
    const submissions = [];
    app.route((request, _response, reply) => {
      if (request.url.pathname.includes("/sys/randomImage/")) {
        reply({ success: true, code: 0, result: "data:image/jpg;base64,c3ludGhldGlj" });
        return true;
      }
      if (request.url.pathname.endsWith("/sys/login")) {
        submissions.push({ headers: request.headers, body: JSON.parse(request.body) });
        reply({ success: true, code: 200, result: { token: "fixture-gea-token" } });
        return true;
      }
    });
    const qr = (await app.rpc("login/start")).value;
    const challenge = (await app.rpc("login/password/prepare", { environment: "production" }))
      .value;
    assert.equal(challenge.expiresIn, 60);
    assert.equal((await app.rpc("login/poll", { loginId: qr.loginId })).ok, false);
    const authenticated = await app.rpc("login/password", {
      challengeId: challenge.challengeId,
      username: "fixture",
      password: " synthetic-password ",
      captcha: "a1B2",
    });
    assert.equal(authenticated.ok, true);
    assert.equal(authenticated.value.authenticated, true);
    assert.equal(JSON.stringify(authenticated).includes("fixture-gea-token"), false);
    assert.equal(submissions.length, 1);
    assert.deepEqual(submissions[0].body, {
      username: "fixture",
      password: " synthetic-password ",
      captcha: "a1B2",
      checkKey: challenge.challengeId,
    });
    assert.equal(submissions[0].headers["x-version"], "v3");
    assert.equal(submissions[0].headers["x-access-token"], undefined);
    assert.equal((await app.rpc("logout")).value.remoteLogout, "confirmed");
    await app.login();
    assert.equal((await app.rpc("status")).value.authenticated, true);
    assert.equal((await app.rpc("logout")).value.remoteLogout, "confirmed");
    assert.equal((await app.rpc("status")).value.authenticated, false);
    assert.equal(
      app.requests.filter((request) => request.url.pathname.endsWith("/sys/logout")).length,
      2,
    );
  },
);
