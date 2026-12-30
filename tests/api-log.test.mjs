import test from "node:test";
import assert from "node:assert/strict";
import { build } from "esbuild";

const { outputFiles } = await build({
  entryPoints: ["src/host/api-log.ts"],
  bundle: true,
  write: false,
  platform: "node",
  format: "esm",
});
const { GeaApiLogCenter } = await import(
  "data:text/javascript;base64," + Buffer.from(outputFiles[0].contents).toString("base64")
);

const json = (value, init = {}) =>
  Response.json(value, {
    ...init,
    headers: { "X-Trace-Id": "trace-1", ...init.headers },
  });

test("audit keeps the original selected environment across admission waits and preserves target origin", async () => {
  let environment = "production";
  const center = new GeaApiLogCenter(
    () => environment,
    20,
    async () => json({ success: true }),
    async () => {
      environment = "test";
    },
  );
  const response = await center.fetch(
    "https://production.fixture/gea-boot/sales-plan/plans?secret=hidden",
  );
  await response.body.cancel();
  const [record] = center.snapshot().records;
  assert.equal(record.environment, "production");
  assert.equal(record.request.origin, "https://production.fixture");
  assert.equal(record.request.url, "/sales-plan/plans");
  assert.equal(JSON.stringify(record).includes("hidden"), false);
});

test("records known APIs and never exposes credentials", async () => {
  const calls = [];
  const center = new GeaApiLogCenter(
    () => "test",
    500,
    async (input, init) => {
      calls.push({ input: String(input), init });
      return json(
        {
          success: true,
          result: {
            id: "user-1",
            access_token: "response-secret",
            sessionId: "gateway-session-secret",
            qrcodeId: "qr-secret",
            credentials: "credential-secret",
            tokens: ["token-secret"],
            nested: { delegationToken: "delegation-secret" },
          },
        },
        {
          headers: { "MCP-Session-Id": "mcp-header-secret" },
        },
      );
    },
  );
  const response = await center.fetch("https://gea.example/company/gea/sys/user/getUserInfo", {
    headers: {
      "X-Access-Token": "request-secret",
      Authorization: "Bearer bearer-secret",
    },
  });
  await response.body.cancel();
  const snapshot = center.snapshot();
  assert.ok(snapshot.catalog.length >= 20);
  assert.equal(snapshot.records.length, 1);
  assert.equal(snapshot.records[0].catalogId, "identity.profile");
  assert.equal(snapshot.records[0].outcome, "success");
  assert.equal(snapshot.records[0].replayAvailable, true);
  const wire = JSON.stringify(snapshot);
  assert.equal(wire.includes("request-secret"), false);
  assert.equal(wire.includes("bearer-secret"), false);
  assert.equal(wire.includes("response-secret"), false);
  assert.equal(wire.includes("gateway-session-secret"), false);
  assert.equal(wire.includes("mcp-header-secret"), false);
  assert.equal(wire.includes("qr-secret"), false);
  assert.equal(wire.includes("credential-secret"), false);
  assert.equal(wire.includes("token-secret"), false);
  assert.equal(wire.includes("delegation-secret"), false);
  assert.match(wire, /已脱敏/);

  const replay = await center.replay(snapshot.records[0].id, false);
  assert.equal(calls.length, 2);
  const replayed = center.snapshot().records.find((record) => record.id === replay.recordId);
  assert.equal(replayed.replayedFrom, snapshot.records[0].id);
});

test("idempotent writes require confirmation and retain the original intent", async () => {
  const calls = [];
  const center = new GeaApiLogCenter(
    () => "production",
    500,
    async (input, init) => {
      calls.push({
        url: String(input),
        body: init.body,
        requestId: new Headers(init.headers).get("X-Request-Id"),
        idempotencyKey: new Headers(init.headers).get("Idempotency-Key"),
      });
      return json({ success: true, result: { auditId: "audit-1" } });
    },
  );
  const body = JSON.stringify({ action: "APPROVE", expectedStatus: 1 });
  const response = await center.fetch("https://gea.example/sales-plan/plans/versions/v-1/actions", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Request-Id": "request-1",
      "Idempotency-Key": "intent-1",
      "X-Access-Token": "secret",
    },
    body,
  });
  await response.body.cancel();
  const record = center.snapshot().records[0];
  assert.equal(record.replayPolicy, "idempotent");
  await assert.rejects(center.replay(record.id, false), /API_LOG_REPLAY_CONFIRMATION_REQUIRED/);
  await center.replay(record.id, true);
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[1], calls[0]);
});

test("identity changes disable old replay closures and the ring stays bounded", async () => {
  const center = new GeaApiLogCenter(
    () => "test",
    2,
    async () => json({ success: true, result: {} }),
  );
  for (const path of [
    "/sys/user/getUserInfo",
    "/sys/permission/getPermCode",
    "/api/v1/notifications?pageNo=1&pageSize=20",
  ]) {
    const response = await center.fetch("https://gea.example" + path);
    await response.body.cancel();
  }
  assert.equal(center.snapshot().records.length, 2);
  assert.ok(center.snapshot().records.every((record) => record.replayAvailable));
  center.invalidateReplays();
  assert.ok(center.snapshot().records.every((record) => !record.replayAvailable));
  await assert.rejects(
    center.replay(center.snapshot().records[0].id, false),
    /API_LOG_REPLAY_UNAVAILABLE/,
  );
});

test("concurrent calls cannot steal a replay's source relationship", async () => {
  let calls = 0;
  let center;
  center = new GeaApiLogCenter(
    () => "test",
    10,
    async () => {
      calls++;
      if (calls === 2) {
        const nested = await center.fetch("https://gea.example/sys/permission/getPermCode");
        await nested.body.cancel();
      }
      return json({ success: true, result: {} });
    },
  );
  const original = await center.fetch("https://gea.example/sys/user/getUserInfo");
  await original.body.cancel();
  const source = center.snapshot().records[0];
  const replay = await center.replay(source.id, false);
  const records = center.snapshot().records;
  const replayed = records.find((record) => record.id === replay.recordId);
  const nested = records.find((record) => record.catalogId === "identity.permissions");
  assert.equal(replayed.catalogId, "identity.profile");
  assert.equal(replayed.replayedFrom, source.id);
  assert.equal(nested.replayedFrom, undefined);
});

test("streaming and oversized response bodies are summarized instead of buffered into logs", async () => {
  for (const [response, expected] of [
    [
      new Response("data: secret\n\n", {
        headers: { "Content-Type": "text/event-stream" },
      }),
      "流式响应正文未保存",
    ],
    [
      new Response("x".repeat(5 * 1024 * 1024), {
        headers: { "Content-Type": "text/plain" },
      }),
      "正文超过 4 MiB",
    ],
  ]) {
    const center = new GeaApiLogCenter(
      () => "test",
      10,
      async () => response,
    );
    const result = await center.fetch(
      response.headers.get("content-type")?.startsWith("text/event-stream")
        ? "https://model.example/chat/completions"
        : "https://fixture/unknown-json",
      {
        method: "POST",
        body: "{}",
      },
    );
    await result.body.cancel();
    assert.match(String(center.snapshot().records[0].response.body), new RegExp(expected));
  }
});

test("authorized resource discovery is classified, redacted and cannot replay short-lived credentials", async () => {
  const center = new GeaApiLogCenter(
    () => "test",
    20,
    async () => Response.json({ success: true, resources: [] }),
  );
  const response = await center.fetch("https://fixture/ai/gateway/mcp/proxy/resources", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      agentCode: "sales_forecast",
      mcpCode: "cube",
      toolName: "query_business_data",
      delegationToken: "private-delegation",
      sessionId: "private-session",
      conversationId: "conversation",
    }),
  });
  await response.text();
  const snapshot = center.snapshot();
  assert.equal(snapshot.records[0].catalogId, "gateway.authorized-resources");
  assert.equal(snapshot.records[0].replayAvailable, false);
  assert.doesNotMatch(JSON.stringify(snapshot), /private-delegation|private-session/);
  await assert.rejects(center.replay(snapshot.records[0].id, false), /REPLAY/);
});

test("model request/history and JSON response text stay out of the API log snapshot", async () => {
  const center = new GeaApiLogCenter(
    () => "test",
    500,
    async () =>
      new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                content: "PRIVATE_ANSWER_SENTINEL",
                reasoning_content: "PRIVATE_REASONING_SENTINEL",
              },
            },
          ],
        }),
        { headers: { "Content-Type": "application/json" } },
      ),
  );
  const response = await center.fetch("https://fixture/chat/completions", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      model: "model-id",
      messages: [
        {
          role: "assistant",
          content: "PRIVATE_PROMPT_SENTINEL",
          reasoning_content: "PRIVATE_HISTORY_SENTINEL",
          tool_calls: [{ function: { arguments: "PRIVATE_ARGUMENTS_SENTINEL" } }],
        },
      ],
    }),
  });
  assert.match(
    await response.text(),
    /PRIVATE_REASONING_SENTINEL/,
    "the model adapter still owns the original response",
  );
  const snapshot = JSON.stringify(center.snapshot());
  assert.doesNotMatch(snapshot, /PRIVATE_(?:ANSWER|REASONING|PROMPT|HISTORY|ARGUMENTS)_SENTINEL/);
  assert.equal(center.snapshot().records[0].replayAvailable, false);
});

test("log ownership is captured before admission waits and hidden across identity changes", async () => {
  let scope = "old";
  let admit;
  const center = new GeaApiLogCenter(
    () => "test",
    500,
    async () => json({ privateValue: "old" }),
    async () => {
      await new Promise((resolve) => {
        admit = resolve;
      });
      return () => {};
    },
    undefined,
    () => scope,
  );
  const pending = center.fetch("https://gea.example/sys/user/getUserInfo");
  scope = "new";
  admit();
  await (await pending).text();
  assert.deepEqual(center.snapshot().records, []);
  center.clear();
  scope = "old";
  assert.equal(center.snapshot().records.length, 1);
  assert.deepEqual(center.snapshot().records[0].response.body, { privateValue: "old" });
  assert.equal("ownerScope" in center.snapshot().records[0], false);
});

test("service submission and its detail reads retain only audit metadata and cannot replay raw payloads", async () => {
  const center = new GeaApiLogCenter(
    () => "test",
    20,
    async () =>
      json({
        success: true,
        requestId: "request-1",
        traceId: "trace-1",
        result: {
          auditId: "audit-1",
          items: [{ skuCode: "sku-private" }],
          idempotencyKey: "private-key",
        },
      }),
  );
  for (const [path, method] of [
    ["/api/v1/internal/sales-plans", "POST"],
    ["/sales-plan/plans/resubmit", "POST"],
    ["/sales-plan/plans/private-plan", "GET"],
    ["/sales-plan/plans/versions/private-version/skus", "GET"],
    ["/sales-plan/plans", "GET"],
    ["/sales-plan/plans/private-plan/versions", "GET"],
    ["/sales-plan/plans/private-plan/logs", "GET"],
  ]) {
    const response = await center.fetch(
      "https://private.example/gea-boot" + path + "?private=sku-private",
      {
        method,
        headers: {
          "Content-Type": "application/json",
          "Idempotency-Key": "private-key",
          "X-Request-Id": "request-1",
        },
        ...(method === "POST"
          ? {
              body: JSON.stringify({
                items: [{ skuCode: "sku-private" }],
                idempotencyKey: "private-key",
              }),
            }
          : {}),
      },
    );
    await response.body.cancel();
  }
  const snapshot = center.snapshot();
  const wire = JSON.stringify(snapshot.records);
  for (const value of ["private-plan", "private-version", "sku-private", "private-key"])
    assert.equal(wire.includes(value), false, value);
  for (const record of snapshot.records) {
    assert.equal(record.request.origin, "https://private.example");
    assert.equal(record.replayAvailable, false);
    assert.equal(
      snapshot.catalog.find((entry) => entry.id === record.catalogId).replayPolicy,
      "blocked",
    );
    assert.equal(record.request.headers["x-request-id"], "request-1");
    assert.equal(record.response.body.traceId, "trace-1");
    assert.equal(record.response.body.auditId, "audit-1");
    await assert.rejects(center.replay(record.id, true), /API_LOG_REPLAY_UNAVAILABLE/);
  }
});

test("personal memory audit keeps the action path and omits private data and replay", async () => {
  const center = new GeaApiLogCenter(
    () => "test",
    20,
    async () => json({ success: true, result: { content: "saved-personal-content" } }),
  );
  const endpoints = [
    "state",
    "profile",
    "profile-save",
    "settings",
    "list",
    "get",
    "recall",
    "generate",
    "update",
    "delete",
    "clear",
    "operations",
  ];
  for (const endpoint of endpoints) {
    const prefix = endpoint === "recall" ? "/private-routing-prefix" : "";
    const response = await center.fetch(
      `https://memory.example${prefix}/v1/memory/${endpoint}?query=private-query`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Access-Token": "memory-token" },
        body: JSON.stringify({ text: "original-personal-input", content: "manual-edit-content" }),
      },
    );
    await response.body.cancel();
  }
  const snapshot = center.snapshot();
  const wire = JSON.stringify(snapshot);
  assert.deepEqual(
    snapshot.records.toReversed().map(({ request }) => [request.path, request.url, request.query]),
    endpoints.map((endpoint) => {
      const path = `/v1/memory/${endpoint}`;
      return [path, path, {}];
    }),
  );
  for (const secret of [
    "original-personal-input",
    "saved-personal-content",
    "manual-edit-content",
    "memory-token",
    "private-routing-prefix",
    "private-query",
  ])
    assert.equal(wire.includes(secret), false);
  assert.ok(
    snapshot.records.every(
      (record) =>
        !record.replayAvailable && record.request.body === null && !record.response.body.content,
    ),
  );
});

test("password, captcha and logout keep only safe audit fields and cannot be replayed", async () => {
  const center = new GeaApiLogCenter(
    () => "test",
    500,
    async (url) =>
      json({
        success: false,
        code: String(url).includes("randomImage") ? 0 : 500,
        message: "synthetic-password",
        result: {
          token: "synthetic-auth-token",
          userInfo: { username: "synthetic-username" },
          image: "synthetic-captcha-image",
        },
      }),
  );
  const headers = { "Content-Type": "application/json", "X-Access-Token": "synthetic-auth-token" };
  for (const path of ["/sys/login", "/sys/randomImage/synthetic-check-key", "/sys/logout"]) {
    const response = await center.fetch(
      "https://gea.example/gea-boot" + path,
      path.includes("randomImage")
        ? {}
        : {
            method: "POST",
            headers,
            body: JSON.stringify({
              username: "synthetic-username",
              password: "synthetic-password",
              captcha: "a1B2",
              checkKey: "synthetic-check-key",
            }),
          },
    );
    await response.body.cancel();
  }
  const snapshot = center.snapshot();
  assert.deepEqual(snapshot.records.map((record) => record.catalogId).sort(), [
    "auth.captcha",
    "auth.logout",
    "auth.password",
  ]);
  for (const record of snapshot.records) {
    assert.equal(record.request.body, null);
    assert.equal(record.response.body.success, false);
    assert.equal(record.replayAvailable, false);
    assert.equal(record.replayPolicy, "blocked");
    assert.ok([0, 500].includes(record.response.body.code));
  }
  for (const secret of [
    "synthetic-password",
    "synthetic-auth-token",
    "synthetic-username",
    "synthetic-captcha-image",
    "synthetic-check-key",
    "a1B2",
  ])
    assert.equal(JSON.stringify(snapshot).includes(secret), false);
});
