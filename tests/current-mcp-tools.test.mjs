import test from "node:test";
import assert from "node:assert/strict";
import {
  currentMcp,
  queryTool,
  inspectTool,
  query,
  rawResult,
  serverSchema,
  cubeCode,
} from "./fixtures/current-mcp.mjs";

test("current registered MCP tools retain server schemas and exact direct results", async (t) => {
  const f = await currentMcp(t);
  assert.deepEqual(
    f.ctx.tools.schemas(f.agents.get("sales")).find((tool) => tool.name === queryTool).parameters,
    serverSchema,
    cubeCode,
  );
  const result = await f.execute();
  assert.equal(result.isError, false, JSON.stringify(result));
  assert.equal(result.value, rawResult);
  assert.deepEqual(
    f.calls.find(({ wire }) => wire.method === "tools/call").wire.params.arguments,
    query,
  );
  assert.equal(f.calls.filter(({ wire }) => wire.method === "tools/call").length, 1);
  assert.equal(
    f.calls.some(({ wire }) => wire.method === "resources/read"),
    false,
  );
  for (const old of ["gea_gateway_catalog", "gea_cube_query", "gea_module_mcp"])
    assert.equal(f.ctx.tools.get(old), undefined);
  assert.ok(f.ctx.tools.get(inspectTool));
});

test("three Cube sources expose the configured schema and route for existing and future tools", async (t) => {
  const configured = "mcp.cube";
  const names = ["inspect_cube_model", "inspect_cube_views", "query_business_data", "new_report"];
  const sources = ["mcp.cube-finance-qa", configured, "mcp.cube-sales-qa"];
  const tools = sources.flatMap((sourceCode) =>
    names.map((name) => ({
      name,
      description: sourceCode,
      inputSchema:
        sourceCode === configured && name === "query_business_data"
          ? serverSchema
          : { type: "object", title: sourceCode },
      _meta: { sourceType: "MCP", sourceCode },
    })),
  );
  const f = await currentMcp(t, {
    cubeMcpCodes: { production: configured },
    toolsHandler: (_wire, _init, reply) => reply({ tools }),
  });
  const published = f.ctx.tools.schemas(f.agents.get("sales"));
  for (const name of names) {
    const key = "mcp__gea-gateway__" + name;
    const matches = published.filter((tool) => tool.name === key);
    assert.equal(matches.length, 1);
    assert.deepEqual(
      matches[0].parameters,
      key === queryTool ? serverSchema : { type: "object", title: configured },
    );
    assert.equal((await f.execute(key, key === queryTool ? query : {})).isError, false);
  }
  const calls = f.calls.filter(({ wire }) => wire.method === "tools/call");
  assert.deepEqual(
    calls.map(({ wire }) => [wire.params.name, wire.params._meta.mcpCode]),
    names.map((name) => [name, configured]),
  );
});

test("registered direct pages preserve partial, unknown and zero facts and read the next page with unchanged filters", async (t) => {
  const f = await currentMcp(t);
  const first = await f.execute();
  assert.equal(first.isError, false);
  assert.match(first.value, /9007199254740993\.1234/);
  const page = JSON.parse(first.value).datasets[0];
  assert.equal(page.dataStatus, "partial");
  assert.equal(page.rows[0]["inventory.unknown"], null);
  assert.equal(page.rows[0]["inventory.zero"], 0);
  assert.equal(page.rows[0]["inventory.code"], "001");
  assert.equal(page.hasMorePages, true);
  const next = structuredClone(query);
  next.queries[0].query.offset = 1;
  f.setHandler((wire, _init, reply) =>
    reply({
      structuredContent: {
        action: "query",
        status: "completed",
        executedQueryCount: 1,
        datasets: [
          {
            name: "inventory",
            rowCount: 1,
            dataStatus: "ok",
            totalRowCount: 2,
            offset: 1,
            hasMorePages: false,
            fields: [{ name: "inventory.qty" }],
            rows: [{ "inventory.qty": "0.0000" }],
          },
        ],
      },
    }),
  );
  const second = await f.execute(queryTool, next);
  assert.equal(second.isError, false, JSON.stringify(second));
  assert.equal(JSON.parse(second.value).datasets[0].hasMorePages, false);
  assert.equal(JSON.parse(second.value).datasets[0].rows[0]["inventory.qty"], "0.0000");
  const sent = f.calls.filter(({ wire }) => wire.method === "tools/call");
  assert.equal(sent.length, 2);
  assert.deepEqual(sent[0].wire.params.arguments, query);
  assert.deepEqual(sent[1].wire.params.arguments, next);
  assert.equal(
    f.calls.some(({ wire }) => wire.method === "resources/read"),
    false,
  );
});

test("registered inspect refreshes the current authorized server schema without a legacy resource catalog", async (t) => {
  const f = await currentMcp(t);
  const before = f.calls.filter(({ wire }) => wire.method === "initialize").length;
  const result = await f.execute(inspectTool, { keyword: "inventory" });
  assert.equal(result.isError, false, JSON.stringify(result));
  assert.deepEqual(JSON.parse(result.value), {
    semanticModel: [{ name: "inventory", measures: [{ name: "inventory.qty" }] }],
  });
  assert.equal(f.calls.filter(({ wire }) => wire.method === "initialize").length, before + 1);
  assert.deepEqual(f.calls.find(({ wire }) => wire.method === "tools/call").wire.params.arguments, {
    keyword: "inventory",
  });
});

test("registered inspect retains all server member metadata and sparse sample facts without local catalog projection", async (t) => {
  const f = await currentMcp(t);
  const catalog = {
    semanticModel: [
      {
        name: "inventory",
        title: "库存货龄",
        description: "当前授权模型",
        dimensions: [
          { name: "inventory.month", type: "string", samples: ["2026-08"] },
          { name: "inventory.region", type: "string", samples: ["", null] },
          { name: "inventory.quantity", type: "number" },
          { name: "inventory.date", type: "time" },
        ],
        measures: [
          ...Array.from({ length: 11 }, (_, i) => ({
            name: `inventory.check_${i}`,
            type: "number",
          })),
          {
            name: "inventory.available_qty",
            type: "number",
            description: "单快照可用量；缺失保留未知",
            meta: { unit: "件" },
          },
        ],
      },
      { name: "counts_only", measures: [{ name: "counts_only.row_count", type: "number" }] },
      { name: "other", measures: [], dimensions: [] },
      {
        name: "inventory_view",
        type: "view",
        dimensions: [
          { name: "inventory_view.region", aliasMember: "inventory.region", type: "string" },
        ],
        measures: [],
      },
    ],
  };
  f.setHandler((wire, _init, reply) =>
    wire.method === "tools/call" ? reply({ structuredContent: catalog }) : undefined,
  );
  const result = await f.execute(inspectTool, { keyword: "货龄" });
  assert.equal(result.isError, false, JSON.stringify(result));
  assert.deepEqual(JSON.parse(result.value), catalog);
  assert.equal(f.calls.filter(({ wire }) => wire.method === "tools/call").length, 1);
  assert.deepEqual(f.calls.find(({ wire }) => wire.method === "tools/call").wire.params.arguments, {
    keyword: "货龄",
  });
  assert.equal(
    f.calls.some(({ wire }) => wire.method === "resources/read"),
    false,
  );
});

test("registered tools reject ordinary or missing callers and disabled business resources before external execution", async (t) => {
  const f = await currentMcp(t);
  const before = f.calls.length;
  for (const id of ["ordinary", "missing"]) {
    const result = await f.execute(queryTool, query, id);
    assert.equal(result.isError, true);
    assert.match(
      JSON.stringify(result),
      /business Agent|业务 Agent|BUSINESS_PROFILE_REQUIRED|TOOL_NOT_FOUND/,
    );
  }
  f.setEnabled(false);
  const disabled = await f.execute();
  assert.equal(disabled.isError, true);
  assert.match(JSON.stringify(disabled), /GEA MCP requires an enabled business Agent/);
  assert.equal(f.calls.length, before);
  f.setEnabled(true);
  assert.equal((await f.execute()).isError, false);
});

test("registered tools reject caller supplied Consumer and routing without dispatch", async (t) => {
  const f = await currentMcp(t, {
    schema: { ...serverSchema, additionalProperties: true },
  });
  const before = f.calls.length;
  for (const field of ["consumerCode", "agentCode", "sessionId", "mcpCode", "tenantId", "_meta"]) {
    const result = await f.execute(queryTool, { ...query, [field]: "forged" });
    assert.equal(result.isError, true);
    assert.match(JSON.stringify(result), /PLATFORM_ARGUMENT_REJECTED/);
  }
  assert.equal(f.calls.length, before);
});

for (const failure of [
  {
    code: "AI_GATEWAY_DATA_PERMISSION_DENIED",
    category: "AUTHORIZATION",
    suggestedAction: "CONFIGURE_DATA_GRANTS",
    details: {
      reasonCode: "RESOURCE_ALLOW_MISSING",
      resourceCode: "inventory-cube",
      decisionId: "fixture-decision",
    },
    message: "授权资源未允许",
  },
  {
    code: "AI_GATEWAY_AUDIT_UNAVAILABLE",
    category: "AUDIT",
    message: "审计服务不可用",
  },
  {
    code: "AI_GATEWAY_RATE_LIMITED",
    category: "RATE_LIMIT",
    retryAfterMs: 2000,
    retryable: true,
    message: "请稍后再试",
  },
  {
    code: "AI_GATEWAY_MCP_RESULT_TOO_LARGE",
    retryable: true,
    message: "结果过大",
  },
]) {
  test(`registered query preserves ${failure.code} without returning data or retrying`, async (t) => {
    const f = await currentMcp(t, {
      handler: (_wire, _init, reply) =>
        reply({
          isError: true,
          structuredContent: {
            success: false,
            businessCode: failure.code,
            requestId: "fixture-request",
            traceId: "fixture-trace",
            ...failure,
          },
        }),
    });
    const result = await f.execute();
    assert.equal(result.isError, true);
    const text = JSON.stringify(result);
    assert.match(text, new RegExp(failure.code));
    assert.match(text, /fixture-request/);
    assert.match(text, /fixture-trace/);
    assert.doesNotMatch(text, /fixture-private|9007199254740993/);
    if (failure.code === "AI_GATEWAY_MCP_RESULT_TOO_LARGE")
      assert.match(text, /缩小查询.*分页|减少返回列/);
    assert.equal(f.calls.filter(({ wire }) => wire.method === "tools/call").length, 1);
  });
}

test("member publication failure stays failed and an independent query can run in the same turn", async (t) => {
  const f = await currentMcp(t, {
    handler: (_wire, _init, reply) =>
      reply({
        isError: true,
        structuredContent: {
          success: false,
          code: "DATA_QUERY_MEMBER_NOT_PUBLISHED",
          message: "成员尚未发布",
        },
      }),
  });
  const failed = await f.execute();
  assert.equal(failed.isError, true);
  assert.match(JSON.stringify(failed), /DATA_QUERY_MEMBER_NOT_PUBLISHED/);
  assert.equal(f.calls.filter(({ wire }) => wire.method === "tools/call").length, 1);
  f.setHandler(undefined);
  assert.equal((await f.execute()).isError, false);
  assert.equal(f.calls.filter(({ wire }) => wire.method === "tools/call").length, 2);
});

for (const transition of ["preset", "resource", "identity"]) {
  test(`registered late query cannot publish after ${transition} changes`, async (t) => {
    let release, entered;
    const started = new Promise((done) => {
      entered = done;
    });
    const f = await currentMcp(t, {
      handler: async (_wire, _init, reply) => {
        entered();
        await new Promise((done) => {
          release = done;
        });
        return reply({ structuredContent: JSON.parse(rawResult) });
      },
    });
    const pending = f.execute();
    await started;
    if (transition === "preset") f.agents.get("sales").preset = "standard";
    if (transition === "resource") f.setEnabled(false);
    if (transition === "identity") f.business.logout({});
    release();
    const result = await pending;
    assert.equal(result.isError, true);
    assert.doesNotMatch(JSON.stringify(result), /9007199254740993|inventory\.unknown/);
    assert.match(
      JSON.stringify(result),
      {
        preset: /GEA_BUSINESS_PROFILE_REQUIRED/,
        resource: /GEA_CUBE_SOURCE_UNAVAILABLE/,
        identity: /operation was aborted/,
      }[transition],
    );
  });
}

test("registered cancellation preserves the current identity and allows the next query without spending a failure budget", async (t) => {
  let entered;
  const started = new Promise((done) => {
    entered = done;
  });
  const f = await currentMcp(t, {
    handler: async (_wire, init) => {
      entered();
      await new Promise((_resolve, reject) => {
        if (init.signal.aborted) reject(init.signal.reason);
        else
          init.signal.addEventListener("abort", () => reject(init.signal.reason), { once: true });
      });
    },
  });
  const controller = new AbortController();
  const pending = f.execute(queryTool, query, "sales", controller.signal);
  await started;
  controller.abort(Error("fixture-user-cancel"));
  const result = await pending;
  assert.equal(result.isError, true);
  assert.doesNotMatch(JSON.stringify(result), /9007199254740993/);
  assert.equal(f.business.status().authenticated, true);
  assert.equal(f.business.turnStopped("sales"), undefined);
  f.setHandler(undefined);
  assert.equal((await f.execute()).isError, false);
  assert.equal(f.calls.filter(({ wire }) => wire.method === "tools/call").length, 2);
});

for (const code of ["AI_GATEWAY_SESSION_MAX_LIFETIME_EXCEEDED", "AI_GATEWAY_SESSION_EXPIRED"]) {
  test(`registered overnight query renews ${code} and completes the original call`, async (t) => {
    let issued = 0;
    const f = await currentMcp(t, {
      orchestration: true,
      prompts: true,
      sessionHandler: (wire) =>
        Response.json({
          success: true,
          result: {
            accessDecision: { allowed: true },
            gatewayContext: {
              consumerType: "AGENT",
              consumerCode: wire.consumerCode,
              sessionId: `session-${++issued}`,
              conversationId: wire.conversationId,
            },
            delegationToken: `fixture-delegation-${issued}`,
          },
        }),
    });
    assert.equal((await f.execute(queryTool, query, "orchestration")).isError, false);
    const sessions = f.calls.filter(({ url }) => url.endsWith("/session")).length;
    let rejected = false;
    f.setHandler((_wire, _init, reply) => {
      if (rejected) return;
      rejected = true;
      return reply({
        isError: true,
        structuredContent: { success: false, code, message: "会话已过期" },
      });
    });
    const result = await f.execute(queryTool, query, "orchestration");
    assert.equal(result.isError, false, JSON.stringify(result));
    assert.equal(result.value, rawResult);
    assert.equal(f.business.turnStopped("orchestration"), undefined);
    const handshakes = f.calls.filter(({ url }) => url.endsWith("/session"));
    assert.equal(handshakes.length, sessions + 1);
    assert.equal(handshakes.at(-1).wire.consumerCode, "workbench");
    assert.equal(handshakes.at(-1).headers.get("X-Access-Token"), "fixture-private-login");
    assert.equal(handshakes.at(-1).headers.get("X-Tenant-Id"), "0");
    const workbenchSessions = handshakes.filter(({ wire }) => wire.consumerCode === "workbench");
    assert.notEqual(
      workbenchSessions.at(-1).wire.conversationId,
      workbenchSessions[0].wire.conversationId,
    );
    const queries = f.calls.filter(({ wire }) => wire.method === "tools/call");
    assert.equal(queries.length, 3);
    assert.equal(queries[1].wire.params._meta.sessionId, queries[0].wire.params._meta.sessionId);
    assert.notEqual(
      queries.at(-1).wire.params._meta.sessionId,
      queries[1].wire.params._meta.sessionId,
    );
    assert.equal(queries.at(-1).wire.params._meta.sessionId, `session-${issued}`);
    assert.equal(queries.at(-1).wire.params._meta.delegationToken, `fixture-delegation-${issued}`);
    assert.deepEqual(queries.at(-1).wire.params.arguments, query);
  });
}

test("registered gateway still expired after one renewal retains diagnostics and stops the turn", async (t) => {
  const f = await currentMcp(t, {
    handler: (_wire, _init, reply) =>
      reply({
        isError: true,
        structuredContent: {
          success: false,
          code: "AI_GATEWAY_SESSION_EXPIRED",
          requestId: "00000000-0000-4000-8000-000000000001",
          message: "会话已过期",
        },
      }),
  });
  const before = f.calls.filter(({ url }) => url.endsWith("/session")).length;
  const first = await f.execute();
  assert.equal(first.isError, true);
  assert.equal(f.calls.filter(({ url }) => url.endsWith("/session")).length, before + 1);
  assert.equal(f.calls.filter(({ wire }) => wire.method === "tools/call").length, 2);
  assert.match(JSON.stringify(first), /GEA_GATEWAY_SESSION_EXPIRED/);
  assert.match(JSON.stringify(first), /00000000-0000-4000-8000-000000000001/);
  assert.match(JSON.stringify(await f.execute()), /TURN_STOPPED/);
  const sessions = f.calls.filter(({ url }) => url.endsWith("/session")).length;
  f.setHandler(undefined);
  f.business.clearTurnStops("sales");
  assert.equal((await f.execute()).isError, false);
  assert.equal(f.calls.filter(({ url }) => url.endsWith("/session")).length, sessions + 1);
});

test("registered renewal rechecks server authorization and never queries a denied session", async (t) => {
  let sessions = 0;
  const f = await currentMcp(t, {
    sessionHandler: () => {
      if (++sessions === 1) return;
      return Response.json({
        success: true,
        result: {
          accessDecision: {
            allowed: false,
            code: "AGENT_ACCESS_DENIED",
            message: "当前授权已撤销",
          },
        },
      });
    },
    handler: (_wire, _init, reply) =>
      reply({
        isError: true,
        structuredContent: {
          success: false,
          code: "AI_GATEWAY_SESSION_MAX_LIFETIME_EXCEEDED",
          message: "会话已过期",
        },
      }),
  });
  const result = await f.execute();
  assert.equal(result.isError, true);
  assert.match(JSON.stringify(result), /AGENT_ACCESS_DENIED/);
  assert.equal(sessions, 2);
  assert.equal(f.calls.filter(({ wire }) => wire.method === "tools/call").length, 1);
  assert.equal(f.business.status().authenticated, true);
});

test("registered renewal cannot reuse a tool omitted from the new server grant", async (t) => {
  let sessions = 0;
  const f = await currentMcp(t, {
    sessionHandler: () => {
      sessions++;
    },
    toolsHandler: (_wire, _init, reply) =>
      sessions === 1
        ? undefined
        : reply({
            tools: [
              {
                name: "inspect_cube_model",
                inputSchema: { type: "object" },
                _meta: { sourceType: "MCP", sourceCode: cubeCode },
              },
            ],
          }),
    handler: (_wire, _init, reply) =>
      reply({
        isError: true,
        structuredContent: {
          success: false,
          code: "AI_GATEWAY_SESSION_EXPIRED",
          message: "会话已过期",
        },
      }),
  });
  const result = await f.execute();
  assert.equal(result.isError, true);
  assert.match(JSON.stringify(result), /GEA_MCP_TOOL_UNAVAILABLE/);
  assert.equal(sessions, 2);
  assert.equal(f.calls.filter(({ wire }) => wire.method === "tools/call").length, 1);
});

test("registered revoked sessions never renew automatically", async (t) => {
  const f = await currentMcp(t, {
    handler: (_wire, _init, reply) =>
      reply({
        isError: true,
        structuredContent: {
          success: false,
          code: "AI_GATEWAY_SESSION_REVOKED",
          message: "会话已撤销",
        },
      }),
  });
  assert.equal((await f.execute()).isError, true);
  assert.equal(f.calls.filter(({ url }) => url.endsWith("/session")).length, 1);
  assert.equal(f.calls.filter(({ wire }) => wire.method === "tools/call").length, 1);
});

for (const transition of ["identity", "resource", "preset", "cancel", "stop"]) {
  test(`registered expiry cannot renew after ${transition} changes`, async (t) => {
    let entered, release;
    const started = new Promise((done) => {
      entered = done;
    });
    const f = await currentMcp(t, {
      handler: async (_wire, _init, reply) => {
        entered();
        await new Promise((done) => {
          release = done;
        });
        return reply({
          isError: true,
          structuredContent: {
            success: false,
            code: "AI_GATEWAY_SESSION_EXPIRED",
            message: "会话已过期",
          },
        });
      },
    });
    const controller = new AbortController();
    const pending = f.execute(queryTool, query, "sales", controller.signal);
    await started;
    if (transition === "identity") f.business.logout({});
    if (transition === "resource") f.setEnabled(false);
    if (transition === "preset") f.agents.get("sales").preset = "standard";
    if (transition === "cancel") controller.abort(Error("fixture-user-cancel"));
    if (transition === "stop") f.business.stopTurn("sales", "fixture-turn-stopped");
    release();
    const result = await pending;
    assert.equal(result.isError, true);
    assert.doesNotMatch(JSON.stringify(result), /9007199254740993/);
    assert.equal(f.calls.filter(({ url }) => url.endsWith("/session")).length, 1);
    assert.equal(f.calls.filter(({ wire }) => wire.method === "tools/call").length, 1);
  });
}

test("registered renewed session rechecks local resource ownership before repeating the query", async (t) => {
  let sessions = 0;
  let disable;
  const f = await currentMcp(t, {
    sessionHandler: () => {
      if (++sessions === 2) disable();
    },
    handler: (_wire, _init, reply) =>
      reply({
        isError: true,
        structuredContent: {
          success: false,
          code: "AI_GATEWAY_SESSION_EXPIRED",
          message: "会话已过期",
        },
      }),
  });
  disable = () => f.setEnabled(false);
  const result = await f.execute();
  assert.equal(result.isError, true);
  assert.match(JSON.stringify(result), /GEA_CUBE_SOURCE_UNAVAILABLE/);
  assert.equal(sessions, 2);
  assert.equal(f.calls.filter(({ wire }) => wire.method === "tools/call").length, 1);
});

test("registered malformed data stays failed without blocking an independent valid query", async (t) => {
  const f = await currentMcp(t, {
    handler: (_wire, _init, reply) =>
      reply({
        structuredContent: {
          action: "query",
          executedQueryCount: 1,
          datasets: [{ name: "inventory", rows: [] }],
        },
      }),
  });
  const result = await f.execute();
  assert.equal(result.isError, true);
  assert.match(JSON.stringify(result), /GEA_CUBE_NEW_/);
  f.setHandler(undefined);
  assert.equal((await f.execute()).isError, false);
  assert.equal(f.calls.filter(({ wire }) => wire.method === "tools/call").length, 2);
});

test("registered no_data retains an explicit empty dataset without converting missing values into zero", async (t) => {
  const empty = {
    action: "query",
    status: "completed",
    executedQueryCount: 1,
    datasets: [
      {
        name: "inventory",
        rowCount: 0,
        dataStatus: "no_data",
        totalRowCount: 0,
        offset: 0,
        hasMorePages: false,
        fields: [{ name: "inventory.qty" }],
        rows: [],
      },
    ],
  };
  const f = await currentMcp(t, {
    handler: (_wire, _init, reply) => reply({ structuredContent: empty }),
  });
  const result = await f.execute();
  assert.equal(result.isError, false, JSON.stringify(result));
  assert.deepEqual(JSON.parse(result.value), empty);
  assert.equal(f.calls.filter(({ wire }) => wire.method === "tools/call").length, 1);
});

test("registered qualified-member guard rejects bare members and forwards valid month and ordering unchanged", async (t) => {
  const f = await currentMcp(t);
  const before = f.calls.length;
  const invalid = structuredClone(query);
  invalid.queries[0].query.measures = ["qty"];
  const rejected = await f.execute(queryTool, invalid);
  assert.equal(rejected.isError, true);
  assert.match(JSON.stringify(rejected), /MEMBER_REQUIRED/);
  assert.equal(f.calls.length, before);
  const args = structuredClone(query);
  args.queries[0].query.filters = [
    { member: "inventory.month", operator: "equals", values: ["2026-08"] },
  ];
  const result = await f.execute(queryTool, args);
  assert.equal(result.isError, false);
  assert.deepEqual(
    f.calls.find(({ wire }) => wire.method === "tools/call").wire.params.arguments,
    args,
  );
  assert.deepEqual(args.queries[0].query.order, { "inventory.qty": "desc" });
});

test("one Host derives independent sales and dealer Consumers from their current business Sessions", async (t) => {
  const f = await currentMcp(t, { dealer: true });
  const sales = await f.execute();
  const dealer = await f.execute(queryTool, query, "dealer");
  assert.equal(sales.isError, false, JSON.stringify(sales));
  assert.equal(dealer.isError, false, JSON.stringify(dealer));
  const calls = f.calls.filter(({ wire }) => wire.method === "tools/call");
  assert.deepEqual(
    calls.map(({ wire }) => wire.params._meta.agentCode),
    ["sales_forecast", "dealer-inventory-replenishment"],
  );
  assert.ok(calls.every(({ wire }) => !Object.hasOwn(wire.params.arguments, "consumerCode")));
});

for (const options of [{ initializeStatus: 500 }, { protocolVersion: "unsupported-fixture" }]) {
  test(`registered discovery refuses failed negotiation ${JSON.stringify(options)}`, async (t) => {
    const f = await currentMcp(t, { ...options, discoveryFailure: true });
    assert.equal(f.ctx.tools.get(queryTool), undefined);
    assert.equal(f.ctx.tools.get(inspectTool), undefined);
    assert.ok(f.warnings.some((warning) => warning.includes("discovery failed")));
    assert.equal(f.calls.filter(({ wire }) => wire.method === "initialize").length, 1);
    assert.equal(
      f.calls.some(({ wire }) => wire.method === "tools/list" || wire.method === "tools/call"),
      false,
    );
  });
}

test("registered successful code OK remains exact business data", async (t) => {
  const raw = rawResult.replace('{"action":', '{"code":"OK","action":');
  const f = await currentMcp(t, {
    handler: (wire) =>
      new Response(
        '{"jsonrpc":"2.0","id":' +
          JSON.stringify(wire.id) +
          ',"result":{"structuredContent":' +
          raw +
          "}}",
        { headers: { "content-type": "application/json" } },
      ),
  });
  const result = await f.execute();
  assert.equal(result.isError, false, JSON.stringify(result));
  assert.equal(result.value, raw);
  assert.equal(f.calls.filter(({ wire }) => wire.method === "tools/call").length, 1);
});

for (const failure of ["http", "permission"])
  test(`a failed MCP ${failure} handshake permits the next explicit authorized query`, async (t) => {
    let reject = false;
    const options = {
      sessionHandler: () =>
        reject && failure === "permission"
          ? Response.json({
              success: true,
              result: { accessDecision: { allowed: false, code: "AGENT_ACCESS_DENIED" } },
            })
          : undefined,
    };
    const f = await currentMcp(t, options);
    f.business.invalidateModuleMcp("sales_forecast");
    reject = true;
    if (failure === "http") options.initializeStatus = 502;
    const before = f.calls.filter(({ url }) => url.endsWith("/session")).length;
    const failed = await f.execute();
    assert.equal(failed.isError, true);
    assert.match(JSON.stringify(failed), failure === "http" ? /HTTP_502/ : /AGENT_ACCESS_DENIED/);
    assert.equal(f.calls.filter(({ url }) => url.endsWith("/session")).length, before + 1);
    if (failure === "http") {
      const blocked = await f.execute();
      assert.equal(blocked.isError, true);
      assert.match(JSON.stringify(blocked), /GEA_TURN_STOPPED/);
      assert.equal(f.calls.filter(({ url }) => url.endsWith("/session")).length, before + 1);
      f.business.clearTurnStops("sales");
    }
    reject = false;
    options.initializeStatus = undefined;
    const next = await f.execute();
    assert.equal(next.isError, false, JSON.stringify(next));
    assert.equal(f.calls.filter(({ url }) => url.endsWith("/session")).length, before + 2);
  });

for (const transition of ["caller", "identity"])
  test(`cancelled MCP initialization after ${transition} revocation permits a fresh connection`, async (t) => {
    let pause = false;
    const entered = Promise.withResolvers();
    const released = Promise.withResolvers();
    const f = await currentMcp(t, {
      initializeHandler: async () => {
        if (!pause) return;
        entered.resolve();
        await released.promise;
      },
    });
    const controller = new AbortController();
    f.business.invalidateModuleMcp("sales_forecast");
    pause = true;
    const pending = f.execute(queryTool, query, "sales", controller.signal);
    await entered.promise;
    if (transition === "caller") controller.abort();
    else
      f.business.restoreDesktopLogin({
        schema: 1,
        environment: "production",
        base: "https://mcp.fixture.invalid",
        auth: {
          token: "fixture-private-login",
          tenantId: "0",
          id: "fixture-user",
          name: "Fixture",
          username: "fixture",
        },
      });
    pause = false;
    released.resolve();
    assert.equal((await pending).isError, true);
    await f.ctx.systemPrompt.assemble({
      scope: f.agents.get("sales"),
      agent: f.agents.get("sales"),
      signal: new AbortController().signal,
    });
    assert.equal((await f.execute()).isError, false);
  });
