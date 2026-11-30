import test from "node:test";
import assert from "node:assert/strict";
import { createBusinessIdentityReader } from "../src/business-identity-client.ts";
import { mountBusinessIdentity } from "../src/host/business-identity.ts";

test("Host user identifiers remain exact strings and notify changes without accepting numeric IDs", async (t) => {
  const originalFetch = globalThis.fetch,
    originalWindow = globalThis.window;
  t.after(() => {
    globalThis.fetch = originalFetch;
    globalThis.window = originalWindow;
  });
  globalThis.window = new EventTarget();
  const user = {
    id: "9007199254740993",
    tenantId: "0",
    username: "alice",
    name: "Alice",
    avatar: "avatar",
  };
  globalThis.fetch = async () =>
    Response.json({
      scope: "host-scope",
      subject: "host-subject",
      status: { environment: "test", authenticated: true, loginState: "authenticated", user },
    });
  const read = createBusinessIdentityReader();
  let notices = 0;
  t.after(read.subscribe(() => notices++));
  await read.refresh();
  assert.deepEqual(read.getSnapshot().status.user, user);
  user.id = "9007199254740994";
  await read.refresh();
  assert.equal(read.getSnapshot().status.user.id, user.id);
  assert.equal(notices, 2);
  user.id = 9007199254740994;
  await assert.rejects(read.refresh(), { code: "IDENTITY_INVALID_RESPONSE" });
  assert.equal(read.getSnapshot().status.user.id, "9007199254740994");
});

test("the read-only identity route exposes configured environment choices without endpoint or credential state", async (t) => {
  const routes = new Map(),
    cleanups = [];
  const ctx = {
    effect(fn) {
      const dispose = fn();
      if (typeof dispose === "function") cleanups.push(dispose);
    },
    connection: {
      fetch: {
        register(route) {
          routes.set(route.path, route);
          return () => routes.delete(route.path);
        },
      },
    },
  };
  t.after(() => {
    for (const dispose of cleanups.reverse()) dispose();
  });
  const status = {
    environment: "test",
    environments: ["production", "test"],
    authenticated: false,
    loginState: "signed-out",
    user: null,
    source: "must-not-be-exposed",
    token: "must-not-be-exposed",
  };
  mountBusinessIdentity(ctx, { status: () => status, pageSessionScope: () => undefined });
  const route = routes.get("/api/gea-html/identity");
  assert.deepEqual(route.methods, ["GET"]);
  const response = await route.fetch(new Request("https://fixture.invalid/api/gea-html/identity"));
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.deepEqual(await response.json(), {
    scope: null,
    subject: null,
    pagesReady: true,
    status: {
      environment: "test",
      environments: ["production", "test"],
      authenticated: false,
      loginState: "signed-out",
      user: null,
    },
    customerInventory: null,
  });
});

test("page and observer share a confirmed identity read and release cancelled readers", async (t) => {
  const originalFetch = globalThis.fetch,
    originalWindow = globalThis.window;
  t.after(() => {
    globalThis.fetch = originalFetch;
    globalThis.window = originalWindow;
  });
  globalThis.window = new EventTarget();
  const pending = [],
    changes = [];
  window.addEventListener("gea-business-identity-changed", () => changes.push("changed"));
  globalThis.fetch = () => {
    const request = Promise.withResolvers();
    pending.push(request);
    return request.promise;
  };
  const read = createBusinessIdentityReader();
  const initial = read();
  pending[0].resolve(
    Response.json({
      scope: "A",
      status: { environment: "test", authenticated: true, loginState: "authenticated", user: null },
    }),
  );
  assert.equal(await initial, "A");
  assert.equal(
    changes.length,
    0,
    "initial confirmation must preserve a legitimate restored association",
  );
  const older = read(),
    newer = read();
  assert.equal(pending.length, 2);
  pending[1].resolve(
    Response.json({
      scope: "B",
      status: { environment: "test", authenticated: true, loginState: "authenticated", user: null },
    }),
  );
  assert.equal(await newer, "B");
  assert.equal(await older, "B");
  assert.equal(changes.length, 1);
  const controller = new AbortController();
  const cancelled = read(controller.signal);
  controller.abort();
  pending[2].resolve(Response.json({ scope: "C" }));
  await assert.rejects(cancelled, { name: "AbortError" });
  assert.equal(changes.length, 1, "an aborted read cannot notify mounted pages");
  await assert.rejects(read(controller.signal), { name: "AbortError" });
  assert.equal(pending.length, 3, "an already aborted owner cannot start another request");
  const disposing = new AbortController();
  const committing = read(disposing.signal);
  pending[3].resolve({
    ok: true,
    json: () => {
      queueMicrotask(() => queueMicrotask(() => disposing.abort()));
      return Promise.resolve({
        scope: "C",
        status: {
          environment: "test",
          authenticated: true,
          loginState: "authenticated",
          user: null,
        },
      });
    },
  });
  await assert.rejects(committing, { name: "AbortError" });
  assert.equal(
    changes.length,
    1,
    "disposal between parsing and publishing must not notify a newer page",
  );
});

test("concurrent initial reads share one Host request and errors never invent a login", async (t) => {
  const originalFetch = globalThis.fetch,
    originalWindow = globalThis.window;
  t.after(() => {
    globalThis.fetch = originalFetch;
    globalThis.window = originalWindow;
  });
  globalThis.window = new EventTarget();
  const pending = Promise.withResolvers();
  let requests = 0;
  globalThis.fetch = () => {
    requests++;
    return pending.promise;
  };
  const read = createBusinessIdentityReader();
  assert.equal(read.getSnapshot().state, "unknown");
  const first = read.readScope(),
    second = read.readScope(new AbortController().signal);
  assert.equal(requests, 1);
  pending.resolve(
    Response.json({
      scope: "A",
      status: {
        environment: "test",
        authenticated: true,
        loginState: "authenticated",
        user: { name: "Alice" },
      },
    }),
  );
  assert.deepEqual(await Promise.all([first, second]), ["A", "A"]);
  assert.equal(read.getSnapshot().status.user.name, "Alice");
  let notices = 0;
  const unsubscribe = read.subscribe(() => notices++);
  globalThis.fetch = async () => {
    throw Error("offline");
  };
  for (let attempt = 0; attempt < 3; attempt++) await assert.rejects(read.refresh(), /offline/);
  assert.equal(
    read.getSnapshot().scope,
    "A",
    "a transient read failure keeps the last confirmed identity",
  );
  assert.equal(read.getSnapshot().state, "confirmed");
  assert.equal(read.getSnapshot().error, "offline");
  await assert.rejects(
    read.readScope(),
    /offline/,
    "new page opens require current identity confirmation",
  );
  assert.equal(notices, 1, "a repeated identical failure is one visible condition");
  globalThis.fetch = async () =>
    Response.json({
      scope: "A",
      status: {
        environment: "test",
        authenticated: true,
        loginState: "authenticated",
        user: { name: "Alice" },
      },
    });
  assert.equal(await read.refresh(), "A");
  assert.equal(read.getSnapshot().error, undefined);
  assert.equal(notices, 2, "recovery clears the warning even when identity is unchanged");
  unsubscribe();
});

test("an account change cancels a read for the previous identity", async (t) => {
  const originalFetch = globalThis.fetch,
    originalWindow = globalThis.window;
  t.after(() => {
    globalThis.fetch = originalFetch;
    globalThis.window = originalWindow;
  });
  globalThis.window = new EventTarget();
  const pending = [];
  globalThis.fetch = () => {
    const request = Promise.withResolvers();
    pending.push(request);
    return request.promise;
  };
  const read = createBusinessIdentityReader();
  const initial = assert.rejects(read(), { name: "AbortError" });
  const refresh = read.refreshAfterAccountChange();
  const scope = read.readScope();
  pending[1].resolve(
    Response.json({
      scope: null,
      status: {
        authenticated: false,
        loginState: "signed-out",
        user: null,
        environment: "test",
        environments: ["production", "test"],
      },
    }),
  );
  assert.equal(await refresh, null);
  assert.equal(await scope, null);
  pending[0].resolve(
    Response.json({
      scope: "old",
      status: {
        authenticated: true,
        loginState: "authenticated",
        user: { name: "Old" },
        environment: "production",
        environments: ["production"],
      },
    }),
  );
  await initial;
  assert.equal(read.getSnapshot().status.authenticated, false);
  assert.equal(read.getSnapshot().status.environment, "test");
  assert.deepEqual(read.getSnapshot().status.environments, ["production", "test"]);
});

test("the Host environment choices notify subscribers without changing the identity scope", async (t) => {
  const originalFetch = globalThis.fetch,
    originalWindow = globalThis.window;
  t.after(() => {
    globalThis.fetch = originalFetch;
    globalThis.window = originalWindow;
  });
  globalThis.window = new EventTarget();
  let environments = ["production"],
    notices = 0,
    identityChanges = 0;
  window.addEventListener("gea-business-identity-changed", () => identityChanges++);
  globalThis.fetch = async () =>
    Response.json({
      scope: null,
      subject: null,
      status: {
        environment: "production",
        environments,
        authenticated: false,
        loginState: "signed-out",
        user: null,
      },
    });
  const reader = createBusinessIdentityReader();
  reader.subscribe(() => notices++);
  await reader.refresh();
  await reader.refresh();
  assert.equal(notices, 1);
  environments = ["production", "test"];
  await reader.refresh();
  assert.equal(notices, 2);
  assert.deepEqual(reader.getSnapshot().status.environments, environments);
  assert.equal(identityChanges, 0, "a changed choice list does not invent a new Host identity");
  const controller = new AbortController();
  const pending = Promise.withResolvers();
  globalThis.fetch = () => pending.promise;
  const cancelled = reader.refresh(controller.signal);
  controller.abort();
  pending.resolve(
    Response.json({
      scope: null,
      status: { environment: "test", environments: ["test"], authenticated: false, user: null },
    }),
  );
  await assert.rejects(cancelled, { name: "AbortError" });
  assert.equal(notices, 2);
  assert.equal(reader.getSnapshot().status.environment, "production");
});

test("the reader preserves the Host subject verbatim and notifies a subject change without deriving identity or writing credentials", async (t) => {
  const originalFetch = globalThis.fetch,
    originalWindow = globalThis.window;
  t.after(() => {
    globalThis.fetch = originalFetch;
    globalThis.window = originalWindow;
  });
  globalThis.window = new EventTarget();
  const requests = [],
    events = [];
  let subject = "host-canonical-A";
  window.addEventListener("gea-business-identity-changed", (event) => events.push(event.detail));
  globalThis.fetch = async (path, options) => {
    requests.push({ path, options });
    return Response.json({
      scope: "unchanged-live-scope",
      subject,
      status: {
        authenticated: true,
        user: { name: "same display name" },
        environment: "test",
        loginState: "authenticated",
      },
      delegationToken: "must-not-be-projected",
    });
  };
  const reader = createBusinessIdentityReader();
  let notices = 0;
  reader.subscribe(() => notices++);
  await reader();
  assert.equal(reader.getSnapshot().subject, "host-canonical-A");
  subject = "host-canonical-B";
  await reader.refresh();
  assert.equal(reader.getSnapshot().subject, "host-canonical-B");
  assert.equal(notices, 2);
  assert.equal(events.length, 1);
  assert.equal(events[0].subject, "host-canonical-B");
  assert.equal(JSON.stringify(reader.getSnapshot()).includes("must-not-be-projected"), false);
  assert.ok(
    requests.every(
      (request) => request.options.method === undefined && request.options.body === undefined,
    ),
  );
});

test("first connection failure stays unknown until Host recovery without emitting a logout", async (t) => {
  const originalFetch = globalThis.fetch,
    originalWindow = globalThis.window;
  t.after(() => {
    globalThis.fetch = originalFetch;
    globalThis.window = originalWindow;
  });
  globalThis.window = new EventTarget();
  const events = [];
  window.addEventListener("gea-business-identity-changed", (event) => events.push(event.detail));
  globalThis.fetch = async () => {
    throw new TypeError("Failed to fetch");
  };
  const reader = createBusinessIdentityReader();
  await assert.rejects(reader(), /Failed to fetch/);
  assert.deepEqual(reader.getSnapshot(), {
    state: "unknown",
    scope: null,
    subject: null,
    status: null,
    customerInventory: null,
  });
  globalThis.fetch = async () =>
    Response.json({
      scope: "host-A",
      subject: "user-A",
      status: {
        environment: "test",
        environments: ["test"],
        authenticated: true,
        loginState: "authenticated",
        user: { name: "Alice" },
      },
    });
  await reader.refresh();
  assert.equal(reader.getSnapshot().status.user.name, "Alice");
  assert.equal(reader.getSnapshot().error, undefined);
  assert.equal(
    reader.getSnapshot().customerInventory,
    null,
    "recovery cannot invent customer grants",
  );
  assert.deepEqual(events, [], "initial recovery must not invalidate restored Sessions or drafts");
});

test("confirmed identity retries one transient failure and reports consecutive failures with their code", async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1000 });
  const originalFetch = globalThis.fetch,
    originalWindow = globalThis.window;
  globalThis.window = new EventTarget();
  const identity = {
    scope: "A",
    status: { environment: "test", authenticated: true, loginState: "authenticated", user: null },
  };
  const responses = [200, 503, 200, 503, 503, 503, 200];
  globalThis.fetch = async () => {
    const status = responses.shift();
    return Response.json(status === 200 ? identity : { secret: "not-for-logs" }, { status });
  };
  const warnings = t.mock.method(console, "warn", () => {});
  const reader = createBusinessIdentityReader();
  const stop = reader.start();
  t.after(() => {
    stop();
    globalThis.fetch = originalFetch;
    globalThis.window = originalWindow;
  });
  await new Promise(setImmediate);
  assert.equal(reader.getSnapshot().status.authenticated, true);
  const poll = async () => {
    t.mock.timers.tick(1000);
    await new Promise(setImmediate);
    return reader.getSnapshot().errorCode;
  };
  assert.equal(await poll(), undefined, "one transient failure keeps the warning hidden");
  assert.equal(await poll(), undefined, "the next successful read resets the failure count");
  assert.equal(await poll(), undefined);
  assert.equal(await poll(), "IDENTITY_HTTP_503", "two consecutive failures show the warning");
  assert.equal(await poll(), "IDENTITY_HTTP_503");
  assert.equal(await poll(), undefined, "recovery clears the warning");
  assert.equal(reader.getSnapshot().status.authenticated, true);
  assert.deepEqual(
    warnings.mock.calls.map(({ arguments: [message] }) => JSON.parse(message)),
    [
      {
        event: "GEA_IDENTITY_READ_FAILED",
        code: "IDENTITY_HTTP_503",
        consecutiveFailures: 1,
        warningVisible: false,
      },
      {
        event: "GEA_IDENTITY_READ_FAILED",
        code: "IDENTITY_HTTP_503",
        consecutiveFailures: 1,
        warningVisible: false,
      },
      {
        event: "GEA_IDENTITY_READ_FAILED",
        code: "IDENTITY_HTTP_503",
        consecutiveFailures: 2,
        warningVisible: true,
      },
    ],
  );
  let requests = 0;
  globalThis.fetch = async () => {
    requests++;
    return Response.json({}, { status: 503 });
  };
  const refresh = assert.rejects(reader.refresh(), { code: "IDENTITY_HTTP_503" });
  await new Promise(setImmediate);
  assert.equal(reader.getSnapshot().error, undefined);
  const scope = assert.rejects(reader.readScope(), { code: "IDENTITY_HTTP_503" });
  assert.equal(requests, 1, "the scope request shares the ongoing retry");
  await poll();
  await Promise.all([refresh, scope]);
  assert.equal(requests, 2);
});

test("invalid identity and local HTTP authorization failures are visible immediately without inventing signed out", async (t) => {
  const originalFetch = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = originalFetch;
  });
  for (const response of [
    Response.json({ unexpected: true }),
    Response.json({}, { status: 401 }),
    Response.json({}, { status: 403 }),
  ]) {
    globalThis.fetch = async () => response;
    const reader = createBusinessIdentityReader();
    await assert.rejects(reader());
    assert.equal(reader.getSnapshot().state, "error");
    assert.equal(reader.getSnapshot().status, null);
    assert.match(reader.getSnapshot().errorCode, /^IDENTITY_(INVALID_RESPONSE|HTTP_40[13])$/);
  }
});

test("failed diagnostic writes are retried after recovery and pending warnings report actual visibility", async (t) => {
  const originalFetch = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = originalFetch;
  });
  t.mock.method(console, "warn", () => {});
  const stored = [];
  let acceptsReports = false;
  const reader = createBusinessIdentityReader(async (reports) => {
    if (!acceptsReports) throw Error("Host unavailable");
    stored.push(...reports);
  });
  globalThis.fetch = async () => Response.json({}, { status: 403 });
  await assert.rejects(reader.refresh(), { code: "IDENTITY_HTTP_403" });
  globalThis.fetch = async () => Response.json({}, { status: 503 });
  await assert.rejects(reader.refresh(), { code: "IDENTITY_HTTP_503" });
  assert.equal(reader.getSnapshot().errorCode, "IDENTITY_HTTP_403");
  acceptsReports = true;
  globalThis.fetch = async () =>
    Response.json({
      scope: "A",
      status: { environment: "test", authenticated: true, loginState: "authenticated", user: null },
    });
  assert.equal(await reader.refresh(), "A");
  await new Promise(setImmediate);
  assert.deepEqual(
    stored.map(({ code, warningVisible }) => [code, warningVisible]),
    [
      ["IDENTITY_HTTP_403", true],
      ["IDENTITY_HTTP_503", true],
    ],
  );
  assert.ok(stored.every(({ observedAt }) => Number.isSafeInteger(observedAt)));
});

test("startup budget is fixed across retries and publishes failure even while a request is pending", async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1000 });
  const originalFetch = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = originalFetch;
  });
  globalThis.fetch = async () => Response.json({}, { status: 404 });
  const reader = createBusinessIdentityReader();
  await assert.rejects(reader());
  assert.equal(reader.getSnapshot().state, "unknown");
  t.mock.timers.tick(19000);
  await assert.rejects(reader());
  const pending = Promise.withResolvers();
  globalThis.fetch = () => pending.promise;
  const reading = reader.refresh();
  t.mock.timers.tick(999);
  assert.equal(reader.getSnapshot().state, "unknown");
  t.mock.timers.tick(1);
  assert.equal(reader.getSnapshot().state, "error");
  assert.equal(reader.getSnapshot().errorCode, "IDENTITY_STARTUP_TIMEOUT");
  pending.resolve(
    Response.json({
      scope: "A",
      status: { environment: "test", authenticated: true, loginState: "authenticated", user: null },
    }),
  );
  await reading;
  assert.equal(reader.getSnapshot().state, "confirmed");
  assert.equal(reader.getSnapshot().error, undefined);
});

test("a stopped observer cancels its request and a later owner cannot renew the initial budget", async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1000 });
  const originalFetch = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = originalFetch;
  });
  let signal;
  globalThis.fetch = async (_path, options) => {
    signal = options.signal;
    throw new TypeError("offline");
  };
  const reader = createBusinessIdentityReader();
  const stop = reader.start();
  await new Promise((resolve) => setImmediate(resolve));
  t.mock.timers.tick(19000);
  stop();
  assert.equal(signal.aborted, true);
  t.mock.timers.tick(2000);
  const stopNext = reader.start();
  t.after(stopNext);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(reader.getSnapshot().state, "error");
});

test("a ten-second cold startup stays unknown until the Host confirms the restored identity", async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1000 });
  const originalFetch = globalThis.fetch,
    originalWindow = globalThis.window;
  globalThis.window = new EventTarget();
  let ready = false;
  globalThis.fetch = async () =>
    ready
      ? Response.json({
          scope: "restored-scope",
          subject: "restored-user",
          status: {
            environment: "production",
            authenticated: true,
            loginState: "authenticated",
            user: { id: "restored-user" },
          },
        })
      : new Response(null, { status: 404 });
  const reader = createBusinessIdentityReader();
  const states = [];
  const unsubscribe = reader.subscribe(() => states.push(reader.getSnapshot().state));
  const stop = reader.start();
  t.after(() => {
    stop();
    unsubscribe();
    globalThis.fetch = originalFetch;
    globalThis.window = originalWindow;
  });
  await new Promise(setImmediate);
  for (let second = 1; second <= 10; second++) {
    ready = second === 10;
    t.mock.timers.tick(1000);
    await new Promise(setImmediate);
    if (!ready) {
      assert.equal(reader.getSnapshot().state, "unknown", `startup second ${second}`);
      assert.equal(reader.getSnapshot().status, null);
      assert.equal(reader.getSnapshot().error, undefined);
    }
  }
  assert.equal(reader.getSnapshot().state, "confirmed");
  assert.equal(reader.getSnapshot().status.authenticated, true);
  assert.equal(reader.getSnapshot().subject, "restored-user");
  assert.deepEqual(states, ["confirmed"]);
});

test("a stalled startup request still aborts after five seconds within the startup grace period", async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1000 });
  const originalFetch = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = originalFetch;
  });
  t.mock.method(AbortSignal, "timeout", (milliseconds) => {
    const controller = new AbortController();
    setTimeout(
      () => controller.abort(new DOMException("request timed out", "TimeoutError")),
      milliseconds,
    );
    return controller.signal;
  });
  let signal;
  globalThis.fetch = (_path, options) => {
    signal = options.signal;
    return new Promise((_resolve, reject) =>
      signal.addEventListener("abort", () => reject(signal.reason), { once: true }),
    );
  };
  const reader = createBusinessIdentityReader();
  const reading = assert.rejects(reader.refresh(), { code: "IDENTITY_TIMEOUT" });
  t.mock.timers.tick(4999);
  assert.equal(signal.aborted, false);
  t.mock.timers.tick(1);
  await reading;
  assert.equal(signal.aborted, true);
  assert.equal(reader.getSnapshot().state, "unknown");
  assert.equal(reader.getSnapshot().error, undefined);
});

test("page capability readiness notifies the existing projection without changing the business identity", async (t) => {
  const previousFetch = globalThis.fetch,
    previousWindow = globalThis.window;
  t.after(() => {
    globalThis.fetch = previousFetch;
    globalThis.window = previousWindow;
  });
  globalThis.window = new EventTarget();
  let ready = false,
    notifications = 0,
    identityChanges = 0;
  window.addEventListener("gea-business-identity-changed", () => identityChanges++);
  globalThis.fetch = async () =>
    Response.json({
      scope: "same-scope",
      subject: "same-user",
      pagesReady: ready,
      status: {
        environment: "production",
        authenticated: true,
        loginState: "authenticated",
        user: null,
      },
    });
  const reader = createBusinessIdentityReader();
  t.after(reader.subscribe(() => notifications++));
  await reader.refresh();
  assert.equal(reader.getSnapshot().pagesReady, false);
  ready = true;
  await reader.refresh();
  assert.equal(reader.getSnapshot().pagesReady, true);
  assert.equal(notifications, 2);
  assert.equal(identityChanges, 0);
  ready = "invalid";
  await assert.rejects(reader.refresh(), { code: "IDENTITY_INVALID_RESPONSE" });
});
