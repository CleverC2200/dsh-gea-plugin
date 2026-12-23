import { tmpdir } from "node:os";
import test from "node:test";
import assert from "node:assert/strict";
import { build } from "esbuild";
import { createRequire } from "node:module";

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
const signal = () => new AbortController().signal;
const image = "data:image/jpg;base64,c3ludGhldGlj";
const user = { id: "user-1", username: "employee", realname: "测试用户", loginTenantId: 7 };
function fixture(t, override = () => undefined, store) {
  const business = new module.exports.Business(
    {
      runtimeDir: tmpdir(),
      geaEnvironments: {
        production: "https://production.example/gea-boot",
        test: "https://test.example/gea-boot",
      },
      requestTimeoutMs: 1000,
    },
    store,
  );
  t.after(() => business.dispose());
  const calls = [];
  t.mock.method(globalThis, "fetch", async (url, init) => {
    const request = { url: new URL(url), init };
    calls.push(request);
    const custom = await override(request);
    if (custom) return custom;
    const path = request.url.pathname;
    let result = {};
    if (path.includes("/randomImage/"))
      return Response.json({ success: true, code: 0, result: image });
    if (path.endsWith("/sys/login")) result = { token: "fixture-login-token", userInfo: user };
    if (path.endsWith("/getLoginQrcode")) result = { qrcodeId: "fixture-qr" };
    if (path.endsWith("/getQrcodeToken")) result = { success: true, token: "fixture-login-token" };
    if (path.endsWith("/getUserInfo")) result = { userInfo: user };
    if (path.endsWith("/getPermCode")) result = { codeList: ["read"] };
    return Response.json({ success: true, code: 200, result });
  });
  const prepare = () => business.passwordLoginPrepare(signal(), { environment: "production" });
  const input = (challenge) => ({
    challengeId: challenge.challengeId,
    username: " employee ",
    password: "  password-kept  ",
    captcha: "a1B2",
  });
  const login = async () => business.passwordLogin(input(await prepare()), signal());
  return { business, calls, prepare, input, login };
}

test("both login methods publish the same identity and revoke the token on logout without exposing credentials", async (t) => {
  const f = fixture(t);
  await f.login();
  const passwordIdentity = f.business.status();
  const request = f.calls.find((call) => call.url.pathname.endsWith("/sys/login"));
  assert.deepEqual(JSON.parse(request.init.body), {
    username: "employee",
    password: "  password-kept  ",
    captcha: "a1B2",
    checkKey: JSON.parse(request.init.body).checkKey,
  });
  assert.equal(new Headers(request.init.headers).get("X-Version"), "v3");
  assert.equal(new Headers(request.init.headers).get("X-Access-Token"), null);
  assert.equal(passwordIdentity.user.tenantId, "7");
  assert.equal(f.business.desktopLoginSnapshot().auth.token, "fixture-login-token");
  assert.equal(JSON.stringify(passwordIdentity).includes("fixture-login-token"), false);
  const loggedOut = await f.business.logout({});
  assert.equal(loggedOut.remoteLogout, "confirmed");
  assert.equal(f.business.desktopLoginSnapshot(), null);
  const logout = f.calls.find((call) => call.url.pathname.endsWith("/sys/logout"));
  assert.equal(logout.init.method, "POST");
  assert.equal(new Headers(logout.init.headers).get("X-Access-Token"), "fixture-login-token");
  const qr = await f.business.loginStart(signal(), { environment: "production" });
  await f.business.loginPoll({ loginId: qr.loginId }, signal());
  assert.deepEqual(f.business.status().user, passwordIdentity.user);
  assert.equal((await f.business.logout({})).authenticated, false);
});

for (const [code, failure] of [
  [412, "CAPTCHA_INVALID"],
  [500, "REJECTED"],
  [428, "PASSWORD_CHANGE_REQUIRED"],
  [429, "RATE_LIMITED"],
  [503, "UNAVAILABLE"],
]) {
  test(`HTTP 200 with authentication failure ${code} preserves its meaning and never retries`, async (t) => {
    const f = fixture(
      t,
      ({ url }) =>
        url.pathname.endsWith("/sys/login") &&
        Response.json({
          success: false,
          code,
          message: "echo password-kept",
          result: { token: "must-not-accept" },
        }),
    );
    await assert.rejects(f.login(), { message: "GEA_LOGIN_" + failure });
    assert.equal(f.business.status().authenticated, false);
    assert.equal(f.calls.filter((call) => call.url.pathname.endsWith("/sys/login")).length, 1);
  });
}

test("login rejects missing token and wrong success code before requesting user info", async (t) => {
  for (const result of [
    { success: true, code: 201, result: { token: "bad" } },
    { success: true, code: 200, result: {} },
  ]) {
    const f = fixture(t, ({ url }) => url.pathname.endsWith("/sys/login") && Response.json(result));
    await assert.rejects(f.login(), /GEA_INVALID_LOGIN/);
    assert.equal(f.business.status().authenticated, false);
    assert.equal(
      f.calls.some((call) => call.url.pathname.endsWith("/getUserInfo")),
      false,
    );
    t.mock.restoreAll();
  }
});

test("refresh, expiry and environment changes invalidate old challenges before sending a password", async (t) => {
  const f = fixture(t);
  const first = await f.prepare();
  const next = await f.prepare();
  assert.notEqual(first.challengeId, next.challengeId);
  await assert.rejects(f.business.passwordLogin(f.input(first), signal()), /STALE_LOGIN/);
  const now = Date.now();
  t.mock.method(Date, "now", () => now + 61000);
  await assert.rejects(f.business.passwordLogin(f.input(next), signal()), /CAPTCHA_INVALID/);
  f.business.selectEnvironment({ environment: "test" });
  await assert.rejects(f.business.passwordLogin(f.input(next), signal()), /STALE_LOGIN/);
  assert.equal(
    f.calls.some((call) => call.url.pathname.endsWith("/sys/login")),
    false,
  );
});

test("switching methods rejects late passwords and late QR results", async (t) => {
  let held, entered;
  const f = fixture(t, async ({ url }) => {
    if (held && url.pathname.endsWith("/sys/login")) {
      entered.resolve();
      return held.promise;
    }
  });
  const qr = await f.business.loginStart(signal(), { environment: "production" });
  const challenge = await f.prepare();
  await assert.rejects(f.business.loginPoll({ loginId: qr.loginId }, signal()), /STALE_LOGIN/);
  held = Promise.withResolvers();
  entered = Promise.withResolvers();
  const pending = f.business.passwordLogin(f.input(challenge), signal());
  await entered.promise;
  await assert.rejects(f.business.passwordLogin(f.input(challenge), signal()), /IN_PROGRESS/);
  await f.business.loginStart(signal(), { environment: "test" });
  held.resolve(Response.json({ success: true, code: 200, result: { token: "late" } }));
  await assert.rejects(pending);
  assert.equal(f.business.status().authenticated, false);
  assert.equal(f.business.status().environment, "test");
});

test("cancelled identity reads never publish a password identity", async (t) => {
  const entered = Promise.withResolvers(),
    held = Promise.withResolvers();
  const f = fixture(t, ({ url }) => {
    if (url.pathname.endsWith("/getUserInfo")) {
      entered.resolve();
      return held.promise;
    }
  });
  const challenge = await f.prepare(),
    controller = new AbortController();
  const pending = f.business.passwordLogin(f.input(challenge), controller.signal);
  await entered.promise;
  controller.abort();
  held.resolve(Response.json({ success: true, result: { userInfo: user } }));
  await assert.rejects(pending);
  assert.equal(f.business.status().authenticated, false);
});

test("failed or late server logout clears local persistence and cannot clear a new login", async (t) => {
  const entered = Promise.withResolvers(),
    held = Promise.withResolvers();
  const f = fixture(t, ({ url }) => {
    if (url.pathname.endsWith("/sys/logout")) {
      entered.resolve();
      return held.promise;
    }
  });
  await f.login();
  const pending = f.business.logout({});
  await entered.promise;
  assert.equal(f.business.desktopLoginSnapshot(), null);
  await f.login();
  held.resolve(Response.json({ success: false }, { status: 503 }));
  assert.equal((await pending).remoteLogout, "unconfirmed");
  assert.equal(f.business.status().authenticated, true);
});

test("HTTP rate limits without JSON retain rate-limit semantics", async (t) => {
  const f = fixture(
    t,
    ({ url }) =>
      url.pathname.endsWith("/sys/login") && new Response("upstream unavailable", { status: 429 }),
  );
  await assert.rejects(f.login(), /GEA_LOGIN_RATE_LIMITED/);
  assert.equal(f.business.status().authenticated, false);
});

test("password login rejects incomplete identity and accepts tenant zero without inventing permissions", async (t) => {
  for (const tenant of ["invalid", 0]) {
    const f = fixture(
      t,
      ({ url }) =>
        url.pathname.endsWith("/getUserInfo") &&
        Response.json({ success: true, result: { userInfo: { ...user, loginTenantId: tenant } } }),
    );
    if (tenant === 0) {
      await f.login();
      assert.equal(f.business.status().user.tenantId, "0");
    } else {
      await assert.rejects(f.login(), /GEA_IDENTITY_INCOMPLETE/);
      assert.equal(f.business.status().authenticated, false);
    }
    t.mock.restoreAll();
  }
});

function loginStore() {
  const entries = new Map();
  return {
    entries,
    shared: false,
    async setShared(value) {
      this.shared = value;
    },
    read: async (scope) => entries.get(scope) ?? null,
    write: async (scope, value) => {
      if (value) entries.set(scope, value);
      else entries.delete(scope);
    },
  };
}
test("desktop remembers only an opted-in successful login and keeps secrets out of the challenge", async (t) => {
  const store = loginStore();
  const f = fixture(t, undefined, store);
  await f.login();
  assert.equal(store.entries.size, 0);
  const input = f.input(await f.prepare());
  await f.business.passwordLogin({ ...input, remember: "password" }, signal());
  assert.equal(store.entries.size, 2);
  await f.business.logout({});
  const other = await f.business.passwordLoginPrepare(signal(), { environment: "test" });
  assert.deepEqual(other.accounts.entries, []);
  const challenge = await f.prepare();
  assert.equal(challenge.accounts.entries[0].username, "employee");
  assert.equal(challenge.accounts.entries[0].hasPassword, true);
  assert.ok(!JSON.stringify(challenge).includes(input.password));
  const saved = {
    username: "employee",
    captcha: "a1B2",
    useSavedPassword: true,
    selection: challenge.accounts.entries[0].selection,
    challengeId: challenge.challengeId,
    remember: "account",
  };
  const count = f.calls.length;
  await assert.rejects(
    f.business.passwordLogin({ ...saved, username: "other" }, signal()),
    /INVALID_LOGIN_INPUT/,
  );
  await assert.rejects(
    f.business.passwordLogin({ ...saved, password: "other" }, signal()),
    /INVALID_LOGIN_INPUT/,
  );
  await assert.rejects(
    f.business.passwordLogin({ ...saved, captcha: "" }, signal()),
    /INVALID_LOGIN_INPUT/,
  );
  assert.equal(f.calls.length, count);
  await f.business.passwordLogin(saved, signal());
  assert.deepEqual(JSON.parse(f.calls[count].init.body), {
    username: "employee",
    captcha: "a1B2",
    password: input.password,
    checkKey: saved.challengeId,
  });
  assert.ok(!JSON.stringify(f.business.desktopLoginSnapshot()).includes(input.password));
  const account = await f.prepare();
  assert.equal(account.accounts.entries[0].hasPassword, false);
  await f.business.passwordLogin({ ...f.input(account), remember: "none" }, signal());
  assert.deepEqual((await f.prepare()).accounts.entries, []);
});

test("authentication failure never saves or replaces a password", async (t) => {
  const store = loginStore();
  let reject = false;
  const f = fixture(
    t,
    ({ url }) =>
      reject && url.pathname.endsWith("/sys/login") && Response.json({ success: false, code: 500 }),
    store,
  );
  await f.business.passwordLogin({ ...f.input(await f.prepare()), remember: "account" }, signal());
  reject = true;
  await assert.rejects(
    f.business.passwordLogin({ ...f.input(await f.prepare()), remember: "password" }, signal()),
    /GEA_LOGIN_REJECTED/,
  );
  assert.deepEqual([...store.entries.values()][0].accounts, [
    { username: "employee", userId: "user-1", secret: undefined },
  ]);
});

test("missing or inaccessible storage keeps manual login available without disclosing errors", async (t) => {
  const store = loginStore();
  store.read = async () => {
    throw Error("fixture-private-detail");
  };
  const f = fixture(t, undefined, store);
  const challenge = await f.prepare();
  assert.equal(challenge.accounts, undefined);
  await assert.rejects(
    f.business.passwordLogin({ ...f.input(challenge), remember: "password" }, signal()),
    /INVALID_LOGIN_INPUT/,
  );
  await f.business.passwordLogin(f.input(challenge), signal());
  assert.equal(f.business.status().authenticated, true);
  store.read = async () => null;
  store.write = async () => {
    throw Error("fixture-private-detail");
  };
  await assert.rejects(
    f.business.passwordLogin({ ...f.input(await f.prepare()), remember: "password" }, signal()),
    { message: "GEA_LOGIN_STORAGE_UNAVAILABLE" },
  );
  assert.equal(f.business.status().authenticated, false);
  assert.equal(store.entries.size, 0);
});

test("HTTP 500 and image service errors do not implicate the account", async (t) => {
  const f = fixture(
    t,
    ({ url }) =>
      url.pathname.endsWith("/sys/login") && new Response("gateway failure", { status: 500 }),
  );
  await assert.rejects(f.login(), { message: "GEA_LOGIN_UNAVAILABLE" });
  t.mock.restoreAll();
  const imageFailure = fixture(t, () => Response.json({ success: false, code: 500 }));
  await assert.rejects(imageFailure.prepare(), { message: "GEA_LOGIN_UNAVAILABLE" });
});

function reuse(challenge, username, remember = "password") {
  const row = challenge.accounts.entries.find((row) => row.username === username);
  return {
    username,
    selection: row.selection,
    challengeId: challenge.challengeId,
    captcha: "a1B2",
    useSavedPassword: true,
    remember,
  };
}

const scope = JSON.stringify(["production", "https://production.example/gea-boot"]);
const manage = (f, action, username) =>
  f.business.manageLoginAccounts({ environment: "production", action, username });

test("legacy password survives another account and migrates only after success, new records are individually protected", async (t) => {
  const store = loginStore();
  store.entries.set(scope, { username: "old", password: "legacy-secret" });
  let tenant = 1;
  let uid = "1";
  const f = fixture(
    t,
    ({ url }) =>
      url.pathname.endsWith("/getUserInfo") &&
      Response.json({
        success: true,
        result: { userInfo: { ...user, id: uid, loginTenantId: tenant } },
      }),
    store,
  );
  const save = async (username, password, remember) =>
    f.business.passwordLogin(
      { ...f.input(await f.prepare()), username, password, remember },
      signal(),
    );
  await save("second", "second-secret", "password");
  uid = "2";
  await save("guest", "guest-secret", "none");
  const first = await f.prepare();
  assert.deepEqual(
    first.accounts.entries.map((row) => row.username),
    ["second", "old"],
  );
  assert.equal(JSON.stringify(first).includes("secret"), false);
  assert.equal(store.entries.has(scope), true);
  const old = reuse(first, "old");
  const count = f.calls.length;
  await assert.rejects(
    f.business.passwordLogin({ ...old, username: "second" }, signal()),
    /INVALID_LOGIN_INPUT/,
  );
  assert.equal(f.calls.length, count);
  await f.business.passwordLogin(old, signal());
  assert.equal(store.entries.has(scope), false);
  assert.equal(JSON.parse(f.calls[count].init.body).password, "legacy-secret");
  const second = await f.prepare();
  assert.deepEqual(
    second.accounts.entries.map((row) => row.username),
    ["old", "second"],
  );
  uid = "1";
  tenant = 2;
  await assert.rejects(
    f.business.passwordLogin({ ...reuse(second, "second"), selection: old.selection }, signal()),
    /INVALID_LOGIN_INPUT/,
  );
  await f.business.passwordLogin(reuse(second, "second"), signal());
  assert.equal(f.business.status().user.tenantId, "2");
  assert.equal(
    JSON.parse(f.calls.filter((c) => c.url.pathname.endsWith("/sys/login")).at(-1).init.body)
      .password,
    "second-secret",
  );
  await f.business.logout({ forget: true });
  assert.deepEqual(
    (await manage(f, "list")).entries.map((row) => row.username),
    ["old"],
  );
  const stale = reuse(await f.prepare(), "old");
  await manage(f, "password", "old");
  await assert.rejects(f.business.passwordLogin(stale, signal()), /STALE_LOGIN/);
  assert.equal((await manage(f, "list")).entries[0].hasPassword, false);
  await manage(f, "remove", "old");
  assert.deepEqual((await manage(f, "list")).entries, []);
  assert.ok([...store.entries.values()].every((item) => !("password" in item)));
});

test("rejected password is paused, captcha errors leave it usable, shared computers retain no sessions", async (t) => {
  const store = loginStore();
  let code = 0;
  const f = fixture(
    t,
    ({ url }) =>
      code && url.pathname.endsWith("/sys/login") && Response.json({ success: false, code }),
    store,
  );
  await f.business.passwordLogin({ ...f.input(await f.prepare()), remember: "password" }, signal());
  const snapshot = f.business.desktopLoginSnapshot();
  code = 412;
  await assert.rejects(
    f.business.passwordLogin(reuse(await f.prepare(), "employee"), signal()),
    /CAPTCHA_INVALID/,
  );
  code = 500;
  await assert.rejects(
    f.business.passwordLogin(reuse(await f.prepare(), "employee"), signal()),
    /LOGIN_REJECTED/,
  );
  const paused = await f.prepare();
  assert.equal(paused.accounts.entries[0].paused, true);
  await assert.rejects(
    f.business.passwordLogin(reuse(paused, "employee"), signal()),
    /INVALID_LOGIN_INPUT/,
  );
  code = 0;
  await f.business.passwordLogin({ ...f.input(paused), remember: "password" }, signal());
  await f.business.logout({});
  assert.equal((await manage(f, "list")).entries[0].paused, false);
  await manage(f, "shared");
  f.business.restoreDesktopLogin(snapshot);
  assert.equal(f.business.status().authenticated, false);
  const shared = await f.prepare();
  assert.deepEqual(shared.accounts, { shared: true, entries: [] });
  await assert.rejects(
    f.business.passwordLogin({ ...f.input(shared), remember: "password" }, signal()),
    /INVALID_LOGIN_INPUT/,
  );
  await f.business.passwordLogin(f.input(shared), signal());
  assert.equal(f.business.desktopLoginSnapshot(), null);
  await f.business.logout({});
  await manage(f, "personal");
  assert.deepEqual((await manage(f, "list")).entries, []);
});

test("changes of user ID stop reuse and cannot silently rebind a saved account", async (t) => {
  const store = loginStore();
  let id = "before";
  const f = fixture(
    t,
    ({ url }) =>
      url.pathname.endsWith("/getUserInfo") &&
      Response.json({ success: true, result: { userInfo: { ...user, id } } }),
    store,
  );
  await f.business.passwordLogin({ ...f.input(await f.prepare()), remember: "password" }, signal());
  id = "after";
  await assert.rejects(
    f.business.passwordLogin(reuse(await f.prepare(), "employee"), signal()),
    /ACCOUNT_CHANGED/,
  );
  assert.equal(f.business.status().authenticated, false);
  await manage(f, "remove", "employee");
  await f.business.passwordLogin({ ...f.input(await f.prepare()), remember: "account" }, signal());
  assert.equal(f.business.status().user.id, id);
});

test("failed old credential removal is retried without reviving forgotten accounts", async (t) => {
  const store = loginStore();
  store.entries.set(scope, { username: "employee", password: "saved" });
  const f = fixture(t, undefined, store);
  const write = store.write;
  store.write = async (key, value) => {
    if (key === scope && !value) throw Error("temporary");
    await write(key, value);
  };
  await assert.rejects(manage(f, "clear"), /STORAGE_UNAVAILABLE/);
  store.write = write;
  assert.deepEqual((await f.prepare()).accounts.entries, []);
  assert.equal(store.entries.has(scope), false);
});

test("cancelled save and unavailable storage preserve the previous password and allow manual sign-in", async (t) => {
  const store = loginStore();
  const f = fixture(t, undefined, store);
  await f.business.passwordLogin({ ...f.input(await f.prepare()), remember: "password" }, signal());
  const controller = new AbortController();
  const write = store.write;
  store.write = async (key, value) => {
    await write(key, value);
    if (value?.password === "new") controller.abort();
  };
  await assert.rejects(
    f.business.passwordLogin(
      { ...f.input(await f.prepare()), password: "new", remember: "password" },
      controller.signal,
    ),
    /STALE_LOGIN/,
  );
  assert.equal(f.business.status().authenticated, false);
  const challenge = await f.prepare();
  assert.equal(
    [...store.entries.values()].some((item) => item.password === "new"),
    false,
  );
  assert.equal(
    [...store.entries.values()].some((item) => item.password === "  password-kept  "),
    true,
  );
  store.write = async () => {
    throw Error("synthetic");
  };
  await assert.rejects(
    f.business.passwordLogin({ ...f.input(challenge), remember: "account" }, signal()),
    /STORAGE_UNAVAILABLE/,
  );
  await f.business.passwordLogin(f.input(await f.prepare()), signal());
  assert.equal(f.business.status().authenticated, true);
});

test("clearing a login directory is scoped by both environment and address", async (t) => {
  const store = loginStore();
  const f = fixture(t, undefined, store);
  const other = JSON.stringify(["test", "https://test.example/gea-boot"]);
  const previous = JSON.stringify(["production", "https://old.example/gea-boot"]);
  for (const key of [scope, other, previous])
    store.entries.set(key, { username: "employee", password: "fixture" });
  await manage(f, "clear");
  assert.equal(store.entries.has(scope), false);
  assert.equal(store.entries.has(other), true);
  assert.equal(store.entries.has(previous), true);
  await manage(f, "shared");
  assert.equal(store.entries.has(other), false);
  assert.equal(store.entries.has(previous), true);
});
