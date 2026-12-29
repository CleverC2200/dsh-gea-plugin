import { tmpdir } from "node:os";
import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { build } from "esbuild";
import { openGatewayMcp } from "../src/host/gateway-mcp-client.ts";
const { outputFiles } = await build({
  entryPoints: ["src/host/gateway-mcp.ts"],
  bundle: true,
  write: false,
  platform: "node",
  format: "esm",
});
const { prepareGatewayMcp } = await import(
  "data:text/javascript;base64," + Buffer.from(outputFiles[0].contents).toString("base64")
);
const consumer = { consumerType: "AGENT", consumerCode: "test-agent" };
const auth = { token: "login-secret", tenantId: "0" };
const session = () => ({
  success: true,
  result: {
    accessDecision: { allowed: true },
    gatewayContext: {
      ...consumer,
      sessionId: "business-session",
      conversationId: "conversation",
    },
    delegationToken: "delegation-secret",
  },
});

test("dedicated OpenBKN discovery and calls use only the authorized source", async () => {
  const calls = [];
  const signal = new AbortController().signal;
  const tool = (name, sourceCode) => ({
    name,
    inputSchema: { type: "object" },
    _meta: { sourceType: "MCP", sourceCode },
  });
  const name = "query_object_instance";
  const bkn = "openbkn";
  const deniedName = "run_cypher";
  const transport = await prepareGatewayMcp(
    "https://gea.example",
    auth,
    consumer,
    signal,
    5000,
    async (url, init) => {
      if (url.endsWith("/session")) return Response.json(session());
      const { method, id, params } = JSON.parse(init.body);
      if (method === "notifications/initialized") return new Response(null, { status: 202 });
      const result = {
        initialize: { protocolVersion: "2025-11-25" },
        "tools/list": {
          tools: [tool(name, "other"), tool(name, bkn), tool(deniedName, bkn)],
        },
        "tools/call": {
          structuredContent: { total_count: 1 },
          content: [{ type: "text", text: "ok" }],
        },
      }[method];
      if (method === "tools/call") calls.push(params);
      return Response.json({ jsonrpc: "2.0", id, result });
    },
    { dedicatedMcpCode: bkn },
  );
  const module = await openGatewayMcp(transport, signal, [name]);
  assert.deepEqual(
    module.tools().map((tool) => tool.name),
    [name],
  );
  await assert.rejects(module.call(deniedName, {}, signal), /GEA_MCP_TOOL_UNAVAILABLE/);
  await assert.rejects(
    module.call(name, { mcpCode: "other" }, signal),
    /PLATFORM_ARGUMENT_REJECTED/,
  );
  const args = { kn_id: "aged_product_handsmade" };
  assert.equal(JSON.parse(await module.call(name, args, signal)).structuredContent.total_count, 1);
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].arguments, args);
  assert.equal(calls[0]._meta.mcpCode, bkn);
});

test("MCP HTTP sends carry distinct request IDs through handshake, reconnect and resources", async (t) => {
  const received = [];
  let generation = 0;
  let toolAttempts = 0;
  const server = createServer(async (request, response) => {
    try {
      const chunks = [];
      for await (const chunk of request) chunks.push(chunk);
      const body = JSON.parse(Buffer.concat(chunks).toString());
      received.push({ path: request.url, headers: request.headers, body });
      response.setHeader("Content-Type", "application/json");
      response.setHeader("X-Request-Id", request.headers["x-request-id"] ?? "missing");
      if (request.url.endsWith("/session")) return response.end(JSON.stringify(session()));
      if (request.url.endsWith("/resources"))
        return response.end(JSON.stringify({ success: true, resources: [] }));
      let result = {};
      if (body.method === "initialize") {
        response.setHeader("MCP-Session-Id", `transport-${++generation}`);
        result = { protocolVersion: body.params.protocolVersion };
      } else if (body.method === "notifications/initialized") {
        response.statusCode = 202;
        return response.end();
      } else if (body.method === "tools/list") {
        result = {
          tools: [{ name: "read", _meta: { sourceType: "MCP", sourceCode: "read-service" } }],
        };
      } else if (body.method === "tools/call") {
        if (++toolAttempts === 1) {
          response.statusCode = 404;
          return response.end();
        }
        result = { content: [{ type: "text", text: "ok" }] };
      }
      response.end(JSON.stringify({ jsonrpc: "2.0", id: body.id, result }));
    } catch (error) {
      response.statusCode = 500;
      response.end(String(error));
    }
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(
    () =>
      new Promise((resolve) => {
        server.close(resolve);
        server.closeAllConnections();
      }),
  );
  const signal = new AbortController().signal;
  const { GeaRequestCapture } = await import("./helpers/feedback-capture.mjs");
  const base = `http://127.0.0.1:${server.address().port}`;
  const capture = new GeaRequestCapture(
    "/unused",
    () => ({ environment: "test", userId: "u", tenantId: "0", base }),
    () => base,
  );
  const sender = (input, init) => {
    const headers = new Headers(init.headers);
    capture.begin(String(input), init.method, headers);
    return fetch(input, { ...init, headers });
  };
  const connection = await prepareGatewayMcp(base, auth, consumer, signal, 3000, sender);
  const rpc = async (id, method, params) => {
    const response = await connection.fetch(connection.url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        "MCP-Protocol-Version": "2025-11-25",
        "X-Request-Id": "must-not-reuse-caller-id",
      },
      body: JSON.stringify({ jsonrpc: "2.0", ...(id ? { id } : {}), method, params }),
    });
    assert.ok(response.ok);
    assert.equal(response.headers.get("X-Request-Id"), received.at(-1).headers["x-request-id"]);
    return response.status === 202 ? response.text() : response.json();
  };
  await rpc("init", "initialize", { protocolVersion: "2025-11-25" });
  await rpc(null, "notifications/initialized");
  await rpc("list", "tools/list", {});
  const result = await rpc("tool", "tools/call", { name: "read", arguments: { query: "x" } });
  assert.equal(result.result.content[0].text, "ok");
  await connection.authorizedResources("read", signal);
  assert.equal(received.length, 9);
  const ids = received.map((item) => item.headers["x-request-id"]);
  for (const id of ids)
    assert.match(id, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  assert.equal(new Set(ids).size, received.length);
  const attempts = received.filter((item) => item.body.method === "tools/call");
  assert.equal(attempts.length, 2);
  assert.deepEqual(attempts[0].body, attempts[1].body);
  assert.equal(attempts[1].headers["mcp-session-id"], "transport-2");
  assert.deepEqual(attempts[1].body.params.arguments, { query: "x" });
  assert.equal(attempts[1].body.params._meta.mcpCode, "read-service");
  assert.equal(received[0].headers["x-access-token"], auth.token);
  for (const item of received.slice(1)) assert.equal(item.headers["x-access-token"], undefined);
  for (const item of received)
    t.diagnostic(`${item.body.method ?? item.path}: X-Request-Id=${item.headers["x-request-id"]}`);
});

test("stopping a setup or request does not poison the retained login transport", async () => {
  const identity = new AbortController();
  const setup = new AbortController();
  let sent = 0;
  const connection = await prepareGatewayMcp(
    "https://gea.test",
    auth,
    consumer,
    identity.signal,
    1000,
    async (url, init) => {
      init.signal.throwIfAborted();
      sent++;
      return url.endsWith("/session")
        ? Response.json(session())
        : Response.json({ jsonrpc: "2.0", result: {} });
    },
    { setupSignal: setup.signal },
  );
  setup.abort();
  const stopped = new AbortController();
  stopped.abort();
  const request = {
    method: "POST",
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize" }),
  };
  await assert.rejects(
    connection.fetch(connection.url, { ...request, signal: stopped.signal }),
    /abort/i,
  );
  assert.equal(sent, 1);
  await connection.fetch(connection.url, {
    ...request,
    signal: new AbortController().signal,
  });
  assert.equal(sent, 2);
  identity.abort();
  await assert.rejects(connection.fetch(connection.url, request), /abort|login|身份/i);
  assert.equal(sent, 2);
});

test("creates authorized session and isolates trusted meta from business arguments", async () => {
  const controller = new AbortController();
  const calls = [];
  const fake = async (url, init) => {
    calls.push({ url, init });
    if (!url.endsWith("/session") && JSON.parse(init.body).method === "tools/list")
      return Response.json({
        jsonrpc: "2.0",
        id: 1,
        result: {
          tools: [
            {
              name: "read",
              _meta: { sourceType: "MCP", sourceCode: "read-service" },
            },
          ],
        },
      });
    return url.endsWith("/session") ? Response.json(session()) : Response.json({ ok: true });
  };
  const connection = await prepareGatewayMcp(
    "https://gea.test",
    auth,
    consumer,
    controller.signal,
    1000,
    fake,
  );
  assert.equal(new Headers(calls[0].init.headers).get("X-Access-Token"), "login-secret");
  const create = JSON.parse(calls[0].init.body);
  assert.equal(create.consumerCode, "test-agent");
  assert.equal(create.tenantId, undefined);
  assert.ok(!JSON.stringify(connection).includes("secret"));
  await connection.fetch(connection.url, {
    method: "POST",
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
  });
  await connection.fetch(connection.url, {
    method: "POST",
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: {
        name: "read",
        arguments: { query: "x" },
        _meta: { sessionId: "forged", delegationToken: "forged" },
      },
    }),
  });
  const wire = JSON.parse(calls[2].init.body);
  assert.deepEqual(wire.params.arguments, { query: "x" });
  assert.deepEqual(wire.params._meta, {
    sessionId: "business-session",
    conversationId: "conversation",
    delegationToken: "delegation-secret",
    agentCode: "test-agent",
    mcpCode: "read-service",
  });
  assert.ok(!JSON.stringify(calls[2]).includes("login-secret"));
  assert.equal(calls[2].init.redirect, "error");
  await assert.rejects(() => connection.fetch("https://foreign.test", {}), /ENDPOINT_REJECTED/);
  controller.abort();
  await assert.rejects(() => connection.fetch(connection.url, {}));
  assert.equal(calls.length, 3);
});

test("rejects denied, incomplete and wrong-consumer sessions despite HTTP success", async () => {
  const cases = [
    [(p) => (p.result.accessDecision.allowed = false), /AGENT_ACCESS_DENIED/],
    [(p) => (p.result.delegationToken = ""), /SESSION_REJECTED/],
    [(p) => (p.result.gatewayContext.conversationId = ""), /SESSION_REJECTED/],
    [(p) => (p.result.gatewayContext.consumerCode = "other"), /SESSION_REJECTED/],
    [(p) => (p.success = false), /SESSION_REJECTED/],
  ];
  for (const [mutate, expected] of cases) {
    const payload = session();
    mutate(payload);
    await assert.rejects(
      () =>
        prepareGatewayMcp(
          "https://gea.test",
          auth,
          consumer,
          new AbortController().signal,
          1000,
          async () => Response.json(payload),
        ),
      expected,
    );
  }
});

test("discovery gets the complete authorization context; init remains protocol-only", async () => {
  const messages = [];
  const connection = await prepareGatewayMcp(
    "https://gea.test",
    auth,
    { consumerType: "CLIENT_APP", consumerCode: "client" },
    new AbortController().signal,
    1000,
    async (url, init) => {
      if (url.endsWith("/session")) {
        const p = session();
        Object.assign(p.result.gatewayContext, {
          consumerType: "CLIENT_APP",
          consumerCode: "client",
        });
        return Response.json(p);
      }
      messages.push(JSON.parse(init.body));
      return Response.json({});
    },
  );
  for (const method of ["initialize", "tools/list", "resources/list", "resources/read"])
    await connection.fetch(connection.url, {
      method: "POST",
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params: {} }),
    });
  assert.equal(messages[0].params._meta, undefined);
  for (const message of messages.slice(1)) {
    assert.equal(message.params._meta.delegationToken, "delegation-secret");
    assert.equal(message.params._meta.agentCode, undefined);
  }
});

test("late session responses cannot survive identity invalidation", async () => {
  const controller = new AbortController();
  await assert.rejects(() =>
    prepareGatewayMcp("https://gea.test", auth, consumer, controller.signal, 1000, async () => {
      controller.abort();
      return Response.json(session());
    }),
  );
});

test("Business login notifications and transport capabilities follow logout and environment changes", async () => {
  const { createRequire } = await import("node:module");
  const compiled = await build({
    entryPoints: ["src/host/business.ts"],
    bundle: true,
    write: false,
    platform: "node",
    format: "cjs",
    packages: "external",
  });
  const module = { exports: {} };
  new Function(
    "require",
    "module",
    "exports",
    Buffer.from(compiled.outputFiles[0].contents).toString(),
  )(createRequire(import.meta.url), module, module.exports);
  const { Business } = module.exports;
  const business = new Business({
    runtimeDir: tmpdir(),
    geaEnvironments: {
      production: "https://gea.test",
      test: "https://test.gea.test",
    },
    requestTimeoutMs: 1000,
    analysisAgentCode: "test-agent",
    cubeMcpCodes: { production: "cube-fixture", test: "cube-fixture" },
    mcpMaxResponseBytes: 8388608,
  });
  const original = globalThis.fetch;
  let notifications = 0;
  const unwatch = business.watchIdentity(() => notifications++);
  globalThis.fetch = async (url) => {
    if (url.includes("/getLoginQrcode"))
      return Response.json({ success: true, result: { qrcodeId: "qr" } });
    if (url.includes("/getQrcodeToken"))
      return Response.json({
        success: true,
        result: { success: true, token: "login-secret" },
      });
    if (url.includes("/getUserInfo"))
      return Response.json({
        success: true,
        result: {
          userInfo: {
            id: "user",
            username: "user",
            tenantId: "0",
            avatar: "https://avatar.test/user.png",
          },
        },
      });
    if (url.endsWith("/session")) return Response.json(session());
    return Response.json({});
  };
  try {
    await assert.rejects(
      () => business.openMcpConnection(consumer, new AbortController().signal),
      /LOGIN_REQUIRED/,
    );
    const qr = await business.loginStart(new AbortController().signal);
    await business.loginPoll({ loginId: qr.loginId }, new AbortController().signal);
    assert.equal(business.status().authenticated, true);
    assert.equal(business.status().user.avatar, "https://avatar.test/user.png");
    assert.equal(notifications, 2);
    const setup = new AbortController();
    const connection = await business.openMcpConnection(consumer, setup.signal);
    assert.equal(connection.maxResponseBytes, 8388608);
    setup.abort();
    await connection.fetch(connection.url, {
      method: "POST",
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize" }),
    });
    business.logout({});
    assert.equal(notifications, 3);
    await assert.rejects(() => connection.fetch(connection.url, {}));
    await assert.rejects(() =>
      connection.authorizedResources("query_business_data", new AbortController().signal),
    );
    business.selectEnvironment({ environment: "test" });
    assert.equal(notifications, 4);
    unwatch();
    business.logout({});
    assert.equal(notifications, 4);
  } finally {
    business.dispose();
    globalThis.fetch = original;
  }
});

test("routes discovered gateway and remote tools without trusting caller metadata", async () => {
  const wires = [];
  const fake = async (url, init) => {
    if (url.endsWith("/session")) return Response.json(session());
    const wire = JSON.parse(init.body);
    wires.push(wire);
    if (wire.method === "tools/list")
      return Response.json({
        jsonrpc: "2.0",
        id: wire.id,
        result: {
          tools: [
            {
              name: "gateway.session.currentUser.resolve",
              _meta: { sourceType: "MCP", sourceCode: "mcp.gateway.session" },
            },
            {
              name: "weknora_list_knowledge_bases",
              _meta: { sourceType: "MCP", sourceCode: "mcp.weknora" },
            },
          ],
        },
      });
    const expected =
      wire.params.name === "weknora_list_knowledge_bases" ? "mcp.weknora" : "mcp.gateway.session";
    assert.equal(wire.params._meta.mcpCode, expected);
    assert.equal(wire.params._meta.delegationToken, "delegation-secret");
    assert.deepEqual(wire.params.arguments, {});
    return Response.json({
      jsonrpc: "2.0",
      id: wire.id,
      result: { content: [] },
    });
  };
  const connection = await prepareGatewayMcp(
    "https://gea.test",
    auth,
    consumer,
    new AbortController().signal,
    1000,
    fake,
  );
  const send = (method, params) =>
    connection.fetch(connection.url, {
      method: "POST",
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    });
  await send("tools/list", {});
  for (const name of ["gateway.session.currentUser.resolve", "weknora_list_knowledge_bases"])
    await send("tools/call", {
      name,
      arguments: {},
      _meta: { mcpCode: "forged", delegationToken: "forged" },
    });
});

test("SSE discovery preserves unchanged responses and withdraws conflicting routes on refresh", async () => {
  let tools = [{ name: "first", _meta: { sourceCode: "one" } }];
  const sent = [];
  let body;
  const connection = await prepareGatewayMcp(
    "https://gea.test",
    auth,
    consumer,
    new AbortController().signal,
    1000,
    async (url, init) => {
      if (url.endsWith("/session")) return Response.json(session());
      const wire = JSON.parse(init.body);
      sent.push(wire);
      if (wire.method !== "tools/list")
        return Response.json({
          jsonrpc: "2.0",
          id: wire.id,
          result: { content: [] },
        });
      body =
        ": heartbeat\n\nevent: message\ndata: " +
        JSON.stringify({ jsonrpc: "2.0", id: wire.id, result: { tools } }) +
        "\n\n";
      return new Response(body, {
        headers: { "content-type": "text/event-stream" },
      });
    },
  );
  const send = (method, params = {}) =>
    connection.fetch(connection.url, {
      method: "POST",
      body: JSON.stringify({ jsonrpc: "2.0", id: 2, method, params }),
    });
  assert.equal(await (await send("tools/list")).text(), body);
  tools = [...tools, { name: "second", _meta: { sourceCode: "two" } }];
  await send("tools/list");
  for (const name of ["first", "second"]) await send("tools/call", { name, arguments: {} });
  assert.deepEqual(
    sent.slice(-2).map((x) => x.params._meta.mcpCode),
    ["one", "two"],
  );
  tools = tools.slice(1);
  await send("tools/list");
  await assert.rejects(
    () => send("tools/call", { name: "first", _meta: { mcpCode: "one" } }),
    /ROUTE_REQUIRED/,
  );
  tools = [
    { name: "second", _meta: { sourceCode: "two" } },
    { name: "second", _meta: { sourceCode: "other" } },
    { name: "safe", _meta: { sourceCode: "other" } },
  ];
  const filtered = await (await send("tools/list")).text();
  assert.doesNotMatch(filtered, /"second"/);
  assert.match(filtered, /"safe"/);
  const before = sent.length;
  await assert.rejects(() => send("tools/call", { name: "second" }), /ROUTE_AMBIGUOUS/);
  await assert.rejects(
    connection.authorizedResources("second", new AbortController().signal),
    /ROUTE_AMBIGUOUS/,
  );
  assert.equal(sent.length, before);
  await send("tools/call", { name: "safe" });
  assert.equal(sent.at(-1).params._meta.mcpCode, "other");
  tools = [{ name: "invalid" }];
  await assert.rejects(() => send("tools/list"), /ROUTE_INVALID/);
});

test("paginated discovery resolves names across pages, regardless of order, and replaces old grants", async () => {
  const tool = (name, sourceCode, title = sourceCode) => ({
    name,
    inputSchema: { type: "object", title },
    _meta: { sourceType: "MCP", sourceCode },
  });
  const signal = new AbortController().signal;
  const sent = [];
  let pages = [
    [tool("later", "a"), tool("shared", "first"), tool("exact", "a"), tool("changed", "a")],
    [
      tool("later", "cube"),
      tool("shared", "second"),
      tool("exact", "a"),
      tool("changed", "a", "new"),
    ],
    [tool("later", "b"), tool("shared", "first"), tool("unique", "b")],
  ];
  const transport = await prepareGatewayMcp(
    "https://gea.test",
    auth,
    consumer,
    signal,
    1000,
    async (url, init) => {
      if (url.endsWith("/session")) return Response.json(session());
      const { method, params, id } = JSON.parse(init.body);
      if (method === "notifications/initialized") return new Response(null, { status: 202 });
      const reply = (result) => Response.json({ jsonrpc: "2.0", id, result });
      if (method === "initialize") return reply({ protocolVersion: "2025-11-25" });
      if (method === "tools/list") {
        const page = Number(params.cursor ?? 0);
        return reply({
          tools: pages[page],
          nextCursor: pages[page + 1] ? String(page + 1) : undefined,
        });
      }
      sent.push([params.name, params._meta.mcpCode]);
      return reply({ content: [] });
    },
    { cubeMcpCode: "cube" },
  );
  const client = await openGatewayMcp(transport, signal);
  for (let i = 0; i < 2; i++) {
    assert.deepEqual(
      client
        .tools()
        .map((t) => t.name)
        .sort(),
      ["exact", "later", "unique"],
    );
    assert.equal(client.tools().find((t) => t.name === "later").inputSchema.title, "cube");
    await client.call("later", {}, signal);
    await assert.rejects(client.call("shared", {}, signal), /TOOL_UNAVAILABLE/);
    await assert.rejects(client.call("changed", {}, signal), /TOOL_UNAVAILABLE/);
    pages.reverse();
    await client.refresh(signal);
  }
  pages = [[tool("shared", "second"), tool("inspect_cube_views", "other")]];
  await client.refresh(signal);
  assert.deepEqual(
    client.tools().map((t) => t.name),
    ["shared"],
  );
  await assert.rejects(client.call("later", {}, signal), /TOOL_UNAVAILABLE/);
  await client.call("shared", {}, signal);
  assert.deepEqual(sent, [
    ["later", "cube"],
    ["later", "cube"],
    ["shared", "second"],
  ]);
});

test("incomplete and superseded tool lists never supply a route to the next discovery", async () => {
  const pending = Promise.withResolvers();
  const entered = Promise.withResolvers();
  const calls = [];
  const transport = await prepareGatewayMcp(
    "https://gea.test",
    auth,
    consumer,
    new AbortController().signal,
    1000,
    async (url, init) => {
      if (url.endsWith("/session")) return Response.json(session());
      const { method, id, params } = JSON.parse(init.body);
      if (method === "tools/call") calls.push(params._meta.mcpCode);
      if (id === "slow") {
        entered.resolve();
        await pending.promise;
      }
      const result = {
        tools: [{ name: "read", _meta: { sourceType: "MCP", sourceCode: id } }],
        nextCursor: { start: "one", middle: "two", cycle: "one" }[id],
      };
      return Response.json({ jsonrpc: "2.0", id, result });
    },
  );
  const send = (id, cursor) =>
    transport.fetch(transport.url, {
      method: "POST",
      body: JSON.stringify({
        jsonrpc: "2.0",
        id,
        method: id === "call" ? "tools/call" : "tools/list",
        params: { cursor, name: "read" },
      }),
    });
  await send("start");
  await assert.rejects(send("call"), /ROUTE_REQUIRED/);
  await send("middle", "one");
  await assert.rejects(send("cycle", "two"), /CURSOR_INVALID/);
  const late = send("slow");
  await entered.promise;
  await send("latest");
  pending.resolve();
  await assert.rejects(late, /SUPERSEDED/);
  await send("call");
  assert.deepEqual(calls, ["latest"]);
});

test("local Skill file URI is rejected before gateway IO with the correct reader guidance", async () => {
  const messages = [];
  const connection = await prepareGatewayMcp(
    "https://gea.test",
    auth,
    consumer,
    new AbortController().signal,
    1000,
    async (url, init) => {
      if (url.endsWith("/session")) return Response.json(session());
      messages.push(JSON.parse(init.body));
      return Response.json({
        jsonrpc: "2.0",
        id: 1,
        error: { code: -32002, message: "Resource URI 不合法" },
      });
    },
  );
  await assert.rejects(
    () =>
      connection.fetch(connection.url, {
        method: "POST",
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "resources/read",
          params: { uri: "file:///suite/references/rules-and-conflicts.md" },
        }),
      }),
    /skill_reference_read/,
  );
  assert.equal(messages.length, 0);
  const uri = "data-artifact://gateway/returned-artifact";
  await connection.fetch(connection.url, {
    method: "POST",
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 2,
      method: "resources/read",
      params: { uri },
    }),
  });
  assert.equal(messages[0].params.uri, uri);
  assert.equal(messages[0].params._meta.sessionId, "business-session");
});

test("SDK calls recover an expired transport session once, including concurrent calls", async () => {
  const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
  const { StreamableHTTPClientTransport } =
    await import("@modelcontextprotocol/sdk/client/streamableHttp.js");
  let generation = 0,
    expired = false,
    initialized = false;
  const calls = [];
  const connection = await prepareGatewayMcp(
    "https://gea.test",
    auth,
    consumer,
    new AbortController().signal,
    1000,
    async (url, init) => {
      if (url.endsWith("/session")) return Response.json(session());
      if (init.method !== "POST") return new Response(null, { status: 405 });
      const message = JSON.parse(init.body);
      if (message.method === "initialize") {
        generation++;
        expired = false;
        initialized = false;
        return Response.json(
          {
            jsonrpc: "2.0",
            id: message.id,
            result: {
              protocolVersion: message.params.protocolVersion,
              capabilities: { tools: {} },
              serverInfo: { name: "test", version: "1" },
            },
          },
          { headers: { "MCP-Session-Id": "transport-" + generation } },
        );
      }
      if (expired || new Headers(init.headers).get("MCP-Session-Id") !== "transport-" + generation)
        return new Response(null, { status: 404 });
      if (message.method === "notifications/initialized") {
        initialized = true;
        return new Response(null, { status: 202 });
      }
      assert.equal(initialized, true);
      assert.equal(message.params._meta.delegationToken, "delegation-secret");
      if (message.method === "tools/list")
        return Response.json({
          jsonrpc: "2.0",
          id: message.id,
          result: {
            tools: ["first", "second", "third"].map((name) => ({
              name,
              inputSchema: { type: "object" },
              _meta: { sourceCode: "test-mcp" },
            })),
          },
        });
      assert.equal(message.params._meta.mcpCode, "test-mcp");
      calls.push(message.params.name);
      return Response.json({
        jsonrpc: "2.0",
        id: message.id,
        result: { content: [{ type: "text", text: "ok" }] },
      });
    },
  );
  const client = new Client({ name: "regression", version: "1" });
  const transport = new StreamableHTTPClientTransport(new URL(connection.url), {
    fetch: connection.fetch,
  });
  await client.connect(transport);
  await client.listTools();
  try {
    expired = true;
    const results = await Promise.all(
      ["first", "second"].map((name) => client.callTool({ name, arguments: {} })),
    );
    assert.equal(results.length, 2);
    await client.callTool({ name: "third", arguments: {} });
    assert.equal(generation, 2, "concurrent failures share one initialization");
    assert.deepEqual(calls.sort(), ["first", "second", "third"]);
  } finally {
    await client.close();
  }
});

test("HTTP failures preserve their status, do not leak bodies and have bounded retries", async () => {
  for (const status of [400, 401, 403, 404, 500]) {
    let attempts = 0,
      initializations = 0;
    const connection = await prepareGatewayMcp(
      "https://gea.test",
      auth,
      consumer,
      new AbortController().signal,
      1000,
      async (url, init) => {
        if (url.endsWith("/session")) return Response.json(session());
        const message = JSON.parse(init.body);
        if (message.method === "initialize") {
          initializations++;
          return Response.json(
            { result: { protocolVersion: "2025-11-25" } },
            { headers: { "MCP-Session-Id": "session-" + initializations } },
          );
        }
        if (message.method === "notifications/initialized")
          return new Response(null, { status: 202 });
        attempts++;
        return new Response("upstream-secret", { status });
      },
    );
    const headers = { "MCP-Protocol-Version": "2025-11-25" };
    await connection.fetch(connection.url, {
      method: "POST",
      headers,
      body: JSON.stringify({ method: "initialize" }),
    });
    await assert.rejects(
      () =>
        connection.fetch(connection.url, {
          method: "POST",
          headers,
          body: JSON.stringify({ method: "resources/list", params: {} }),
        }),
      (error) =>
        error.message.includes(`GEA_MCP_HTTP_${status}`) &&
        !error.message.includes("upstream-secret"),
    );
    assert.equal(attempts, status === 404 ? 2 : 1);
    assert.equal(initializations, status === 404 ? 2 : 1);
  }
});

test("logout during transport recovery prevents replay", async () => {
  const controller = new AbortController();
  let initializations = 0,
    calls = 0;
  const connection = await prepareGatewayMcp(
    "https://gea.test",
    auth,
    consumer,
    controller.signal,
    1000,
    async (url, init) => {
      if (url.endsWith("/session")) return Response.json(session());
      if (JSON.parse(init.body).method === "initialize") {
        if (++initializations === 2) controller.abort();
        return Response.json(
          { result: { protocolVersion: "2025-11-25" } },
          { headers: { "MCP-Session-Id": "transport" } },
        );
      }
      calls++;
      return new Response(null, { status: 404 });
    },
  );
  const headers = { "MCP-Protocol-Version": "2025-11-25" };
  await connection.fetch(connection.url, {
    method: "POST",
    headers,
    body: JSON.stringify({ method: "initialize" }),
  });
  await assert.rejects(
    () =>
      connection.fetch(connection.url, {
        method: "POST",
        headers,
        body: JSON.stringify({ method: "resources/list", params: {} }),
      }),
    { name: "AbortError" },
  );
  assert.equal(calls, 1);
});

test("网关拒绝 MCP 会话时给出稳定错误码，宿主据此止损", async () => {
  await assert.rejects(
    prepareGatewayMcp(
      "https://gea.test",
      auth,
      consumer,
      new AbortController().signal,
      1000,
      async () =>
        Response.json({
          success: true,
          result: {
            accessDecision: {
              allowed: false,
              code: "AGENT_ACCESS_DENIED",
              stage: "AGENT",
              message: "当前用户无权访问该Agent",
            },
          },
        }),
    ),
    (error) =>
      error.code === "AGENT_ACCESS_DENIED" &&
      error.accessDecisionStage === "AGENT" &&
      /无权访问/.test(error.message),
  );

  await assert.rejects(
    prepareGatewayMcp(
      "https://gea.test",
      auth,
      consumer,
      new AbortController().signal,
      1000,
      async () => Response.json({ success: true, result: { gatewayContext: {} } }),
    ),
    { message: "GEA_MCP_SESSION_REJECTED" },
  );
  await assert.rejects(
    prepareGatewayMcp(
      "https://gea.test",
      auth,
      consumer,
      new AbortController().signal,
      1000,
      async () => new Response("nope", { status: 502 }),
    ),
    { message: "GEA_MCP_SESSION_HTTP_502" },
  );
});

test("HTTP 429 按 Retry-After 给出等待建议，不当作连接坏了", async () => {
  let calls = 0;
  const connection = await prepareGatewayMcp(
    "https://gea.test",
    auth,
    consumer,
    new AbortController().signal,
    1000,
    async (url, init) => {
      if (url.endsWith("/session")) return Response.json(session());
      const message = JSON.parse(init.body);
      if (message.method === "initialize")
        return Response.json(
          { result: { protocolVersion: "2025-11-25" } },
          { headers: { "MCP-Session-Id": "session-1" } },
        );
      if (message.method === "notifications/initialized")
        return new Response(null, { status: 202 });
      calls++;
      return new Response("rate limited", {
        status: 429,
        headers: { "Retry-After": "3" },
      });
    },
  );
  const headers = { "MCP-Protocol-Version": "2025-11-25" };
  await connection.fetch(connection.url, {
    method: "POST",
    headers,
    body: JSON.stringify({ method: "initialize" }),
  });
  await assert.rejects(
    () =>
      connection.fetch(connection.url, {
        method: "POST",
        headers,
        body: JSON.stringify({ method: "resources/list", params: {} }),
      }),
    (error) => {
      assert.match(error.message, /GEA_MCP_RATE_LIMITED/);
      assert.match(error.message, /等 3 秒再试/);
      assert.equal(error.message.includes("upstream-secret"), false);

      assert.equal(error.message.includes("请检查连接或重新登录"), false);
      assert.equal(error.retryable, true);
      return true;
    },
  );

  assert.equal(calls, 1);
});
