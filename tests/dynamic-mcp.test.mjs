import test from "node:test";
import assert from "node:assert/strict";
import { currentMcp, queryTool } from "./fixtures/current-mcp.mjs";

const schema = { type: "object", properties: { region: { type: "string" } }, required: ["region"] };
const tool = (name, code = "mcp.new") => ({
  name,
  description: "Server lookup",
  inputSchema: schema,
  _meta: { sourceType: "MCP", sourceCode: code },
});
const name = "mcp__gea-gateway__regional_lookup";
const args = { region: "North" };
const schemas = (f, id) => f.ctx.tools.schemas(f.agents.get(id));
const visible = (f, id, key) => schemas(f, id).some((entry) => entry.name === key);
const sent = (f) => f.calls.filter(({ wire }) => wire.method === "tools/call");

test("server-only tools retain their schemas, route, original arguments and non-Cube results", async (t) => {
  const f = await currentMcp(t, {
    prompts: true,
    extraTools: [
      tool("regional_lookup"),
      tool("regional.lookup", "mcp.dotted"),
      { ...tool("destructive"), annotations: { destructiveHint: true } },
      { ...tool("write"), annotations: { readOnlyHint: false } },
    ],
    handler: (wire, _init, reply) => reply({ content: [{ type: "text", text: wire.params.name }] }),
  });
  const offered = schemas(f, "sales").find((entry) => entry.name === name);
  assert.deepEqual(offered?.parameters, schema);
  assert.equal(offered.description, "Server lookup");
  assert.equal(visible(f, "ordinary", name), false);
  for (const blocked of ["destructive", "write"])
    assert.equal(f.ctx.tools.get("mcp__gea-gateway__" + blocked), undefined);
  const dotted = schemas(f, "sales").find((entry) => entry.name.startsWith(name + "_"));
  assert.ok(dotted);
  for (const [publicName, raw, code] of [
    [name, "regional_lookup", "mcp.new"],
    [dotted.name, "regional.lookup", "mcp.dotted"],
  ]) {
    const result = await f.execute(publicName, args);
    assert.equal(result.isError, false, JSON.stringify(result));
    assert.deepEqual(JSON.parse(result.value).content, [{ type: "text", text: raw }]);
    const params = sent(f).at(-1).wire.params;
    assert.equal(params._meta.mcpCode, code);
    assert.equal(params.name, raw);
    assert.deepEqual(params.arguments, args);
  }
  assert.equal((await f.execute(name, { ...args, mcpCode: "forged" })).isError, true);
  assert.equal((await f.execute(name, args, "ordinary")).isError, true);
  assert.equal(sent(f).length, 2);
});

test("a new question refreshes only the caller's grants and revokes old schemas and dispatch", async (t) => {
  let enabled = true;
  const f = await currentMcp(t, {
    dealer: true,
    prompts: true,
    readyTool: name,
    toolsHandler: (wire, _init, reply) =>
      reply({
        tools:
          wire.params._meta.agentCode === "sales_forecast"
            ? [tool(enabled ? "regional_lookup" : "replacement")]
            : [tool("dealer_only")],
      }),
    handler: (_wire, _init, reply) => reply({ structuredContent: { found: true } }),
  });
  const other = "mcp__gea-gateway__dealer_only";
  assert.equal(visible(f, "sales", other), false);
  assert.equal(visible(f, "dealer", name), false);
  assert.equal(visible(f, "dealer", other), true);
  assert.equal((await f.execute(name, args, "dealer")).isError, true);
  assert.equal(sent(f).length, 0);
  const retained = f.ctx.tools.get(name);
  const connections = f.calls.filter(({ wire }) => wire.method === "initialize").length;
  enabled = false;
  const agent = f.agents.get("sales");
  f.ctx.emit("agent/inbox/inserted", { agent });
  const assembled = await f.ctx.systemPrompt.assemble({ agent, scope: agent });
  const replacement = "mcp__gea-gateway__replacement";
  assert.ok(assembled.tools.some((entry) => entry.name === replacement));
  assert.equal(
    assembled.tools.some((entry) => entry.name === name || entry.name === other),
    false,
  );
  assert.equal(f.ctx.tools.get(name), undefined);
  assert.equal(f.calls.filter(({ wire }) => wire.method === "initialize").length, connections);
  await assert.rejects(retained.execute(args, { agent, signal: new AbortController().signal }));
  assert.equal(sent(f).length, 0);
  assert.equal(visible(f, "dealer", other), true);
  const result = await f.execute(replacement, args);
  assert.equal(result.isError, false, JSON.stringify(result));
  assert.deepEqual(JSON.parse(result.value).structuredContent, { found: true });
  assert.equal(
    f.calls.filter(
      ({ wire }) =>
        wire.method === "tools/list" && wire.params._meta.agentCode !== "sales_forecast",
    ).length,
    1,
  );
});

test("conflicting Consumer schemas revoke only the shared name until the next compatible discovery", async (t) => {
  let conflict = false;
  const safe = "mcp__gea-gateway__other_lookup";
  const f = await currentMcp(t, {
    dealer: true,
    prompts: true,
    readyTool: name,
    toolsHandler: (wire, _init, reply) => {
      const regional = tool("regional_lookup");
      if (conflict && wire.params._meta.agentCode === "sales_forecast")
        regional.inputSchema = { type: "object", required: ["customer"] };
      return reply({ tools: [regional, tool("other_lookup")] });
    },
    handler: (_wire, _init, reply) => reply({ content: [] }),
  });
  const agent = f.agents.get("sales");
  const original = f.ctx.tools.get(name);
  for (conflict of [true, false]) {
    f.ctx.emit("agent/inbox/inserted", { agent });
    await f.ctx.systemPrompt.assemble({ agent, scope: agent });
    for (const id of ["sales", "dealer"]) {
      assert.equal(visible(f, id, name), !conflict);
      assert.equal(visible(f, id, safe), true);
      assert.equal((await f.execute(safe, args, id)).isError, false);
    }
    if (conflict)
      await assert.rejects(original.execute(args, { agent, signal: new AbortController().signal }));
  }
  assert.ok(sent(f).every(({ wire }) => wire.params.name === "other_lookup"));
  assert.equal((await f.execute(name, args)).isError, false);
});

test("a dynamic tool error stays an error without a Cube parser or replay", async (t) => {
  const f = await currentMcp(t, {
    extraTools: [tool("regional_lookup")],
    handler: (_wire, _init, reply) =>
      reply({ isError: true, structuredContent: { code: "REGION_DENIED" } }),
  });
  const result = await f.execute(name, args);
  assert.equal(result.isError, true);
  assert.match(JSON.stringify(result), /REGION_DENIED/);
  assert.equal(sent(f).length, 1);
  assert.ok(f.ctx.tools.get(queryTool));
});

test("personal Agent refresh rejects a late response after server revocation", async (t) => {
  const started = Promise.withResolvers();
  const release = Promise.withResolvers();
  let active = true;
  const f = await currentMcp(t, {
    prompts: true,
    personal: true,
    readyTool: name,
    toolsHandler: (wire, _init, reply) =>
      reply({
        tools:
          active && wire.params._meta.agentCode === "workbench" ? [tool("regional_lookup")] : [],
      }),
    handler: async (_wire, _init, reply) => {
      started.resolve();
      await release.promise;
      return reply({ structuredContent: { secret: "stale-result" } });
    },
  });
  const agent = f.agents.get("personal");
  assert.equal(visible(f, "personal", name), true);
  assert.equal(visible(f, "sales", name), false);
  const pending = f.execute(name, args, "personal");
  await started.promise;
  active = false;
  f.ctx.emit("agent/inbox/inserted", { agent });
  await f.ctx.systemPrompt.assemble({ agent, scope: agent });
  release.resolve();
  const result = await pending;
  assert.equal(result.isError, true);
  assert.doesNotMatch(JSON.stringify(result), /stale-result/);
  assert.equal(sent(f).length, 1);
  assert.equal(visible(f, "personal", name), false);
});

test("unchanged global schemas still withdraw a single Consumer's grant without unmounting the tool", async (t) => {
  let sales = true;
  const f = await currentMcp(t, {
    dealer: true,
    prompts: true,
    readyTool: name,
    toolsHandler: (wire, _init, reply) =>
      reply({
        tools:
          sales || wire.params._meta.agentCode !== "sales_forecast"
            ? [tool("regional_lookup")]
            : [],
      }),
    handler: (_wire, _init, reply) => reply({ structuredContent: { found: true } }),
  });
  const registration = f.ctx.tools.get(name);
  const agent = f.agents.get("sales");
  for (sales of [false, true]) {
    f.ctx.emit("agent/inbox/inserted", { agent });
    await f.ctx.systemPrompt.assemble({ agent, scope: agent });
    assert.equal(f.ctx.tools.get(name), registration);
    assert.equal(visible(f, "sales", name), sales);
    assert.equal(visible(f, "dealer", name), true);
    assert.equal((await f.execute(name, args, "sales")).isError, !sales);
  }
  assert.equal(sent(f).length, 1);
});
