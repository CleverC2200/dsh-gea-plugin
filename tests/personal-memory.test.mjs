import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import { PersonalMemoryGateway, createGeaMemoryService } from "../src/host/memory-service.ts";
const scope = { environment: "production", tenantId: "10", userId: "alice" };
const state = {
  scope,
  generationEnabled: false,
  revision: 0,
  bankGeneration: 0,
  count: 0,
  updatedAt: null,
};
async function fixture(t, handler) {
  const server = createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const result = await handler(req, JSON.parse(raw));
    res.writeHead(result.status ?? 200, { "Content-Type": "application/json" });
    res.end(JSON.stringify(result.body ?? { success: true, result: state }));
  }).listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const epoch = new AbortController();
  let expired = 0;
  const gateway = new PersonalMemoryGateway("http://127.0.0.1:" + server.address().port, {
    allowPrivateHttp: true,
    timeoutMs: 2000,
    identity: () => ({ token: "host-secret", scope, signal: epoch.signal }),
    expire: () => {
      expired++;
    },
    fetch,
  });
  return { gateway, epoch, expired: () => expired };
}
test("Host forwards only owned credentials to fixed gateway and accepts scoped state", async (t) => {
  const { gateway } = await fixture(t, (req, body) => {
    assert.equal(req.url, "/v1/memory/state");
    assert.deepEqual(body, {});
    assert.equal(req.headers["x-access-token"], "host-secret");
    assert.equal(req.headers["x-gea-environment"], "production");
    assert.equal(req.headers["x-gea-memory-protocol"], "2");
    return {
      body: {
        success: true,
        result: {
          ...state,
          backendKey: "never-client",
          scope: { ...scope, token: "never-client" },
        },
      },
    };
  });
  assert.deepEqual(await gateway.state(new AbortController().signal), state);
});

test("Host preserves negotiated capability, recall counts and generation outcomes without backend fields", async (t) => {
  const { gateway } = await fixture(t, (req) => ({
    body: {
      success: true,
      result: req.url.endsWith("/state")
        ? { ...state, protocolVersion: 2, backendKey: "hidden" }
        : req.url.endsWith("/recall")
          ? { scope, memories: [], candidateCount: 7, partial: true, rawQuery: "hidden" }
          : {
              scope,
              operationId: "operation-123",
              status: "completed",
              outcome: "unchanged",
              rawText: "hidden",
            },
    },
  }));
  const signal = new AbortController().signal;
  assert.deepEqual(await gateway.state(signal), { ...state, protocolVersion: 2 });
  assert.deepEqual(await gateway.recall("工作习惯", signal), {
    scope,
    memories: [],
    candidateCount: 7,
    partial: true,
  });
  assert.deepEqual(await gateway.operation("operation-123", signal), {
    scope,
    operationId: "operation-123",
    status: "completed",
    outcome: "unchanged",
  });
});

test("Host negotiates recall status and preserves only an optional boolean skipped", async (t) => {
  let skipped = true;
  const { gateway } = await fixture(t, (req) => {
    assert.equal(req.headers["x-gea-memory-protocol"], "2");
    assert.equal(req.headers["x-gea-memory-recall-status"], "1");
    return {
      body: {
        success: true,
        result: { scope, memories: [], candidateCount: 0, partial: false, skipped },
      },
    };
  });
  const signal = new AbortController().signal;
  assert.equal((await gateway.recall("不要用个人记忆", signal)).skipped, true);
  skipped = false;
  assert.equal((await gateway.recall("我的岗位是什么", signal)).skipped, false);
  for (const invalid of ["true", 1, null]) {
    skipped = invalid;
    await assert.rejects(gateway.recall("我的岗位是什么", signal), /MEMORY_INVALID_RESPONSE/);
  }
  skipped = undefined;
  assert.equal((await gateway.recall("我的岗位是什么", signal)).skipped, undefined);
});

test("Host rejects cross-scope result and backend failures never expire GEA", async (t) => {
  const { gateway, expired } = await fixture(t, () => ({
    body: {
      success: true,
      result: { ...state, scope: { ...scope, userId: "bob" } },
    },
  }));
  await assert.rejects(gateway.state(new AbortController().signal), /MEMORY_SCOPE_MISMATCH/);
  assert.equal(expired(), 0);
  const backend = await fixture(t, () => ({
    status: 503,
    body: { success: false, errorCode: "MEMORY_BACKEND_UNAVAILABLE" },
  }));
  await assert.rejects(
    backend.gateway.state(new AbortController().signal),
    /MEMORY_BACKEND_UNAVAILABLE/,
  );
  assert.equal(backend.expired(), 0);
});
test("late invalid-login response cannot expire a replacement identity", async (t) => {
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  const { gateway, epoch, expired } = await fixture(t, async () => {
    await gate;
    return {
      status: 401,
      body: { success: false, errorCode: "MEMORY_UNAUTHENTICATED" },
    };
  });
  const pending = gateway.state(new AbortController().signal);
  epoch.abort();
  release();
  await assert.rejects(pending, /STALE_SELECTION/);
  assert.equal(expired(), 0);
});

test("only a current, verified GEA invalid-login response expires identity", async (t) => {
  const current = await fixture(t, () => ({
    status: 401,
    body: { success: false, errorCode: "MEMORY_UNAUTHENTICATED" },
  }));
  await assert.rejects(
    current.gateway.state(new AbortController().signal),
    /MEMORY_UNAUTHENTICATED/,
  );
  assert.equal(current.expired(), 1);
  const backend = await fixture(t, () => ({
    status: 401,
    body: { success: false, errorCode: "MEMORY_BACKEND_UNAVAILABLE" },
  }));
  await assert.rejects(
    backend.gateway.state(new AbortController().signal),
    /MEMORY_BACKEND_UNAVAILABLE/,
  );
  assert.equal(backend.expired(), 0);
});

test("private HTTP deployment input requires boolean authorization and a fixed origin", async () => {
  const { resolveMemoryGatewayUrl } = await import("../src/shared/memory-gateway.js");
  assert.equal(
    resolveMemoryGatewayUrl("http://100.100.1.228:1934", true),
    "http://100.100.1.228:1934",
  );
  for (const value of [
    "http://100.100.1.228:1934",
    "http://public.example:1934",
    "http://127.0.0.1:1934?",
    "https://memory.example/#",
    "https://memory.example/path",
  ]) {
    assert.throws(() => resolveMemoryGatewayUrl(value, false), /INVALID_MEMORY_GATEWAY_URL/);
  }
  assert.throws(
    () => resolveMemoryGatewayUrl("http://100.100.1.228:1934", "true"),
    /INVALID_MEMORY_GATEWAY_ALLOW_PRIVATE_HTTP/,
  );
});

test("Host authorizes a current memory source using a durable trusted session binding", async (t) => {
  const { createGeaMemoryService } = await import("../src/host/memory-service.ts");
  const { MemorySessionLedger } = await import("../src/host/memory-session-ledger.ts");
  const { mkdtemp, rm, writeFile } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const path = await mkdtemp(join(tmpdir(), "memory-scope-"));
  t.after(() => rm(path, { recursive: true, force: true }));
  let current = scope;
  const epoch = new AbortController();
  const item = {
    id: "memory-1",
    source: { sessionId: "session-1", messageId: "message-1", time: "now" },
  };
  const business = {
    memory: {
      state: async () => ({ ...state, scope: current }),
      get: async () => ({ scope: current, item }),
    },
    identitySignal: () => epoch.signal,
    status: () => ({ authenticated: true }),
    watchIdentity: () => () => {},
  };
  let inspections = 0;
  let messages = [{ type: "user/message", data: { id: "message-1", source: { kind: "user" } } }];
  const sessions = {
    readSession: async () => {
      inspections++;
      return {
        session: { id: "session-1" },
        inheritedEventCount: 0,
        events: messages,
      };
    },
  };
  const service = () =>
    createGeaMemoryService(business, {
      ledger: new MemorySessionLedger(path),
      sessions,
    });
  const signal = new AbortController().signal;
  await assert.rejects(service().source("memory-1", signal), /MEMORY_SOURCE_UNAVAILABLE/);
  assert.equal(inspections, 0);
  await service().bindSession("session-1", signal);
  assert.deepEqual(await service().source("memory-1", signal), {
    scope,
    sessionId: "session-1",
  });
  messages = [];
  await assert.rejects(service().source("memory-1", signal), /MEMORY_SOURCE_UNAVAILABLE/);
  current = { ...scope, userId: "bob" };
  const before = inspections;
  await assert.rejects(service().source("memory-1", signal), /MEMORY_SOURCE_UNAVAILABLE/);
  await assert.rejects(service().bindSession("session-1", signal), /MEMORY_SESSION_SCOPE_MISMATCH/);
  assert.equal(inspections, before);
  await writeFile(join(path, "personal-memory-sessions.json"), "broken-json");
  current = scope;
  await assert.rejects(service().source("memory-1", signal), /MEMORY_SESSION_LEDGER_UNAVAILABLE/);
});

test("Host deletion and clear preserve versioned requests and scoped pending cleanup receipts", async (t) => {
  const calls = [];
  const { gateway } = await fixture(t, (req, body) => {
    calls.push({ endpoint: req.url, body });
    return {
      body: {
        success: true,
        result: {
          scope,
          operationId: body.operationId,
          status: "unknown",
          state: {
            ...state,
            revision: 2,
            pendingCleanup: {
              operationId: body.operationId,
              kind: req.url.endsWith("/delete") ? "delete" : "clear",
            },
          },
        },
      },
    };
  });
  const signal = new AbortController().signal;
  const deletion = {
    operationId: "delete-host-memory",
    id: "logical-memory",
    expectedVersion: 2,
    expectedRevision: 1,
    bankGeneration: 0,
  };
  const clear = {
    operationId: "clear-host-memory",
    expectedRevision: 2,
    bankGeneration: 0,
    confirmation: "清空",
  };
  assert.equal((await gateway.delete(deletion, signal)).state.pendingCleanup.kind, "delete");
  assert.equal((await gateway.clear(clear, signal)).state.pendingCleanup.kind, "clear");
  assert.deepEqual(calls, [
    { endpoint: "/v1/memory/delete", body: deletion },
    { endpoint: "/v1/memory/clear", body: clear },
  ]);
});

test("a transport that ignores abort cannot use an old 401 to expire the replacement account", async () => {
  let release, started;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  const ready = new Promise((resolve) => {
    started = resolve;
  });
  const epoch = new AbortController();
  let expired = 0;
  const gateway = new PersonalMemoryGateway("https://memory.invalid", {
    timeoutMs: 2000,
    identity: () => ({ token: "old-token", scope, signal: epoch.signal }),
    expire: () => {
      expired++;
    },
    fetch: async () => {
      started();
      await gate;
      return Response.json(
        { success: false, errorCode: "MEMORY_UNAUTHENTICATED" },
        { status: 401 },
      );
    },
  });
  const pending = gateway.state(new AbortController().signal);
  await ready;
  epoch.abort();
  release();
  await assert.rejects(pending, /STALE_SELECTION/);
  assert.equal(expired, 0);
});

test("Host merges safe same-turn activity into the current identity list without exposing IDs or text", async (t) => {
  const { gateway } = await fixture(t, () => ({
    body: { success: true, result: { scope, state, items: [] } },
  }));
  const epoch = new AbortController();
  const business = {
    memory: gateway,
    identitySignal: () => epoch.signal,
    status: () => ({ authenticated: true }),
  };
  const service = createGeaMemoryService(business, {});
  const identity = service.identitySignal();
  service.reportActivity(identity, {
    id: "3aeebdaf-a850-4f8e-a931-bf84f92275ef",
    recall: { status: "matched", injectedCount: 1, candidateCount: 4, content: "secret" },
    text: "secret",
  });
  const initial = await service.list({}, identity);
  assert.equal(initial.activity.length, 1);
  assert.match(initial.activity[0].at, /^\d{4}-\d{2}-\d{2}T/);
  service.reportActivity(identity, {
    id: "3aeebdaf-a850-4f8e-a931-bf84f92275ef",
    generation: "updated",
  });
  const final = await service.list({}, identity);
  assert.deepEqual(final.activity, [
    {
      at: initial.activity[0].at,
      recall: { status: "matched", injectedCount: 1, candidateCount: 4 },
      generation: "updated",
    },
  ]);
  final.activity[0].recall.injectedCount = 5;
  assert.equal((await service.list({}, identity)).activity[0].recall.injectedCount, 1);
});

test("Host keeps ten distinct rounds and ignores evicted, invalid or previous-identity reports", async (t) => {
  const { gateway } = await fixture(t, () => ({
    body: { success: true, result: { scope, state, items: [] } },
  }));
  let epoch = new AbortController();
  let authenticated = true;
  const service = createGeaMemoryService(
    {
      memory: gateway,
      identitySignal: () => epoch.signal,
      status: () => ({ authenticated }),
    },
    {},
  );
  const firstIdentity = service.identitySignal();
  const ids = Array.from(
    { length: 11 },
    (_, index) => `3aeebdaf-a850-4f8e-a931-${String(index).padStart(12, "0")}`,
  );
  for (const [index, id] of ids.entries())
    service.reportActivity(firstIdentity, {
      id,
      recall: { status: "empty", injectedCount: 0, candidateCount: index },
    });
  service.reportActivity(firstIdentity, { id: ids[0], generation: "created" });
  const rounds = (await service.list({}, firstIdentity)).activity;
  assert.equal(rounds.length, 10);
  assert.deepEqual(
    rounds.map((round) => round.recall.candidateCount),
    [10, 9, 8, 7, 6, 5, 4, 3, 2, 1],
  );
  for (const recall of [
    { status: "matched", injectedCount: 6 },
    { status: "matched", injectedCount: -1 },
    { status: "matched", injectedCount: 1.5 },
    { status: "matched", injectedCount: 2, candidateCount: 1 },
    { status: "invented", injectedCount: 0 },
  ])
    assert.doesNotThrow(() => service.reportActivity(firstIdentity, { id: ids[1], recall }));
  assert.doesNotThrow(() =>
    service.reportActivity(firstIdentity, { id: ids[1], generation: "secret text" }),
  );
  assert.deepEqual((await service.list({}, firstIdentity)).activity, rounds);
  epoch = new AbortController();
  service.reportActivity(firstIdentity, {
    id: ids[1],
    recall: { status: "matched", injectedCount: 1 },
  });
  assert.equal((await service.list({}, epoch.signal)).activity, undefined);
  service.reportActivity(epoch.signal, {
    id: ids[1],
    recall: { status: "skipped", injectedCount: 0 },
  });
  assert.equal((await service.list({}, epoch.signal)).activity.length, 1);
  authenticated = false;
  await assert.rejects(service.list({}, epoch.signal), /MEMORY_UNAUTHENTICATED/);
});

test("a list in flight cannot return old activity after an identity change", async (t) => {
  let release, entered;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  const ready = new Promise((resolve) => {
    entered = resolve;
  });
  let epoch = new AbortController();
  const { gateway } = await fixture(t, async () => {
    entered();
    await gate;
    return { body: { success: true, result: { scope, state, items: [] } } };
  });
  const service = createGeaMemoryService(
    {
      memory: gateway,
      identitySignal: () => epoch.signal,
      status: () => ({ authenticated: true }),
    },
    {},
  );
  service.reportActivity(epoch.signal, {
    id: "3aeebdaf-a850-4f8e-a931-bf84f92275ef",
    recall: { status: "matched", injectedCount: 1 },
  });
  const pending = service.list({}, new AbortController().signal);
  await ready;
  epoch.abort();
  epoch = new AbortController();
  release();
  await assert.rejects(pending, /STALE_SELECTION/);
  assert.equal((await service.list({}, epoch.signal)).activity, undefined);
});

test("Host rejects malformed extension fields while preserving old receipts", async (t) => {
  let result = state;
  const { gateway } = await fixture(t, () => ({ body: { success: true, result } }));
  const signal = new AbortController().signal;
  for (const protocolVersion of ["2", 3]) {
    result = { ...state, protocolVersion };
    await assert.rejects(gateway.state(signal), /MEMORY_INVALID_RESPONSE/);
  }
  for (const fields of [{ candidateCount: -1 }, { candidateCount: 1.5 }, { partial: "true" }]) {
    result = { scope, memories: [], ...fields };
    await assert.rejects(gateway.recall("工作习惯", signal), /MEMORY_INVALID_RESPONSE/);
  }
  result = { scope, operationId: "operation-123", status: "completed", outcome: "saved" };
  await assert.rejects(gateway.operation("operation-123", signal), /MEMORY_INVALID_RESPONSE/);
  delete result.outcome;
  assert.deepEqual(await gateway.operation("operation-123", signal), result);
});

test("profile transport accepts an untouched account and validates sparse saved settings", async () => {
  const { memoryProfileSchema, memoryProfileInputSchema } =
    await import("../src/shared/memory-contract.ts");
  const binding = "b".repeat(64);
  const initial = { scope, state, status: "new", version: 0, values: {}, binding };
  assert.deepEqual(memoryProfileSchema(initial), initial);
  const save = {
    mode: "saved",
    binding,
    expectedRevision: 0,
    expectedVersion: 0,
    operationId: "profile-test",
    bankGeneration: 0,
    values: { province: ["浙江省区"], format: ["结论先行"] },
  };
  assert.deepEqual(memoryProfileInputSchema(save), save);
  assert.throws(() =>
    memoryProfileInputSchema({ ...save, values: { style: ["简洁概括", "详细展开"] } }),
  );
  assert.throws(() =>
    memoryProfileInputSchema({ ...save, values: { workNotes: ["x".repeat(201)] } }),
  );
  assert.throws(() => memoryProfileInputSchema({ ...save, binding: "" }));
});
