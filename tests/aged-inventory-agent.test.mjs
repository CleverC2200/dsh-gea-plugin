import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Context } from "@deepseek-ai/cordis";
import { SkillRegistry } from "@deepseek-ai/dsh-skill";
import { BusinessResources } from "dsh-agent-manage/business-resources";
import { mountAgedInventoryAgent } from "../src/host/aged-inventory-agent.ts";
import { assertBusinessResourceAvailable, sessionConsumer } from "../src/host/business-identity.ts";
import { registerAgedOpenBkn } from "../src/host/aged-openbkn.ts";

test("aged inventory opens a chat preset with its packaged persona and all eight callable skills", async (t) => {
  const home = await mkdtemp(join(tmpdir(), "aged-inventory-preset-"));
  const core = new Context();
  const skills = new SkillRegistry(core);
  const presets = new Map();
  const releases = [];
  const agentResources = new BusinessResources(
    {
      skills,
      agentPresets: {
        readDocument: async () => ({ content: '- name: "@deepseek-ai/dsh-persona"\n' }),
        register: async (entry) => {
          presets.set(entry.id, entry);
          return async () => presets.delete(entry.id);
        },
        resolve: async (id) => ({ id }),
      },
    },
    join(home, "selected.json"),
  );
  t.after(async () => {
    for (const release of releases.reverse()) await release();
    await agentResources.dispose();
    await core.fiber.dispose();
    await rm(home, { recursive: true, force: true });
  });
  const ctx = {
    agentResources,
    effect: (setup) => releases.push(setup()),
    agents: { get: () => ({ session: {} }) },
    agentPresets: { presetForSession: () => "aged-inventory" },
    sessionProjections: { stateOf: () => "aged-inventory" },
  };
  const contract = await mountAgedInventoryAgent(ctx);
  const expectedSkills = [
    "analysis",
    "base",
    "filter",
    "management",
    "product",
    "report",
    "sales",
    "warehouse",
  ].map((name) => "aged-inventory-" + name);
  assert.equal(contract.id, "aged-inventory");
  assert.equal(contract.view, undefined);
  assert.equal(contract.maxEffect, "view");
  assert.equal(sessionConsumer(ctx, { config: {} }, "aged-session"), "aged-inventory");
  assert.equal(agentResources.cubeSource("aged-inventory"), undefined);
  await assertBusinessResourceAvailable(ctx, "aged-inventory");

  const preset = presets.get("aged-inventory");
  const prompt = await readFile(
    new URL(
      "business-resources/aged-inventory/prompt.md",
      import.meta.resolve("dsh-agent-manage/package.json"),
    ),
    "utf8",
  );
  assert.equal(preset.name, "大日期库存 Agent");
  assert.ok(
    preset.plugins
      .find(({ name }) => name === "@deepseek-ai/dsh-persona")
      .config.prefix.endsWith(prompt),
  );
  const selection = preset.plugins.find(({ id }) => id === "user-agent-skills").config.skills;
  assert.deepEqual(selection.map(({ name }) => name).sort(), expectedSkills);
  for (const selected of selection) {
    assert.equal(selected.enabled, true);
    const skill = await skills.get(selected.name, { cwd: home });
    assert.equal(skill.invocation.modelInvocable, true);
    assert.ok(skill.content.trim());
  }
  await releases[0]();
  await assert.rejects(assertBusinessResourceAvailable(ctx, "aged-inventory"), {
    code: "GEA_AGENT_RESOURCE_MISSING",
  });
});

test("aged inventory reports an unregistered Agent before accessing the MCP", async (t) => {
  let preset = "sales_forecast";
  let tool;
  let requests = 0;
  const dispose = registerAgedOpenBkn(
    {
      agentResources: {
        list: async () => [{ id: preset, kind: "prompt", installed: true, enabled: true }],
      },
      agentPresets: { presetForSession: () => preset },
      sessionProjections: { stateOf: () => preset },
      tools: {
        register: (definition) => {
          tool = definition;
          return () => {};
        },
      },
    },
    {
      watchIdentity: () => () => {},
      openMcpConnection: async (consumer) => {
        requests++;
        assert.deepEqual(consumer, { consumerType: "AGENT", consumerCode: "aged-inventory" });
        throw Object.assign(Error("当前用户无权访问该Agent"), {
          code: "AGENT_ACCESS_DENIED",
          accessDecisionStage: "AGENT",
        });
      },
    },
  );
  t.after(dispose);
  const exec = { agent: { session: {} }, signal: new AbortController().signal };
  await assert.rejects(tool.execute({}, exec), /GEA_AGED_INVENTORY_PRESET_REQUIRED/);
  assert.equal(requests, 0);
  preset = "aged-inventory";
  await assert.rejects(tool.execute({}, exec), {
    code: "AGENT_ACCESS_DENIED",
    message: /发布状态及当前账号的 Agent 使用授权/,
  });
  assert.equal(requests, 1);
});

import { registerAgedSalesTool, evidenceTools } from "../src/host/aged-sales-tool.ts";

test("大日期问答和固定报告工具分别发现网关权限并执行随包快照程序", async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), "aged-bridge-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  let enabled = true;
  let cypher = false;
  let denied = false;
  let upstreamError = false;
  const calls = [];
  const tools = new Map();
  let preset = "aged-inventory";
  const ctx = {
    effect: (fn) => t.after(fn()),
    tools: {
      register: (tool) => {
        tools.set(tool.name, tool);
        return () => tools.delete(tool.name);
      },
    },
    agentPresets: { presetForSession: () => preset },
    sessionProjections: { stateOf: () => preset },
    agentResources: {
      list: async () => [{ id: preset, kind: "prompt", installed: true, enabled }],
    },
  };
  const business = {
    config: { runtimeDir: cwd },
    watchIdentity: () => () => {},
    openMcpConnection: async (consumer) => {
      assert.deepEqual(consumer, { consumerType: "AGENT", consumerCode: "aged-inventory" });
      return {
        url: "https://gea.example/mcp",
        fetch: async (_, init) => {
          const { id, method, params } = JSON.parse(init.body);
          if (method === "notifications/initialized") return new Response(null, { status: 202 });
          let result = { protocolVersion: "2025-11-25" };
          if (method === "tools/list")
            result = {
              tools: [
                "bkn_start_interaction",
                "bkn_finish_interaction",
                "query_object_instance",
                ...(cypher ? ["run_cypher"] : []),
                "get_object_types",
              ].map((name) => ({
                name,
                inputSchema: { type: "object" },
                _meta: { sourceType: "MCP", sourceCode: "openbkn" },
              })),
            };
          if (method === "tools/call") {
            const { name, arguments: args } = params;
            calls.push(name);
            let body = {};
            if (name === "query_object_instance") body = { total_count: 2 };
            if (name === "bkn_start_interaction")
              body = { conversation_id: "c", interaction_id: "i" };
            if (name === "get_object_types") {
              assert.equal(args.bkn_context.interaction_id, "i");
              body = {
                object_types: [
                  {
                    id: "inv",
                    name: "库存记录",
                    data_properties: args.ids
                      ? [
                          "real_date",
                          "goods_age",
                          "live_qty",
                          "product_no",
                          "base",
                          "warehouse_classify_name",
                        ].map((name) => ({ name }))
                      : undefined,
                  },
                ],
              };
            }
            if (name === "run_cypher") {
              assert.equal(args.bkn_context.interaction_id, "i");
              assert.equal(args.parameters.day, "20261215");
              assert.equal(args.kn_id, "aged_product_handsmade");
              body = upstreamError
                ? {
                    success: false,
                    businessCode: "MCP_UPSTREAM_TOOL_ERROR",
                    requestId: "test-request",
                  }
                : denied
                  ? { success: false, code: "AI_PERMISSION_DENIED" }
                  : {
                      entries: args.query.includes("count(*)")
                        ? [{ n: 1, qty: 2, products: 1 }]
                        : [
                            {
                              source_id: "a",
                              material_code: "1001",
                              live_qty: 2,
                              inventory_age: 60,
                              warehouse_classify: "01",
                              base: "郑州",
                              product_categ: "水饺",
                              ck_nx: "内销",
                            },
                          ],
                    };
            }
            result = { structuredContent: body };
          }
          return Response.json({ id, jsonrpc: "2.0", result });
        },
      };
    },
  };
  registerAgedSalesTool(ctx, business);
  t.after(registerAgedOpenBkn(ctx, business));
  for (const key of evidenceTools) assert.ok(tools.has(key));
  const exec = { agent: { session: { header: { cwd } } }, signal: AbortSignal.timeout(20000) };
  const ask = tools.get("gea_aged_openbkn");
  const report = tools.get("gea_aged_prepare_report");
  const args = { snapshot: "2026-12-15" };
  assert.equal(
    JSON.parse(await ask.execute({ toolName: "query_object_instance" }, exec)).structuredContent
      .total_count,
    2,
  );
  enabled = false;
  await assert.rejects(ask.execute({}, exec), /RESOURCE_DISABLED/);
  enabled = true;
  await assert.rejects(report.execute(args, exec), /TOOLS_MISSING.*run_cypher/);
  cypher = true;
  await assert.rejects(ask.execute({ toolName: "run_cypher" }, exec), /toolName.*must be one of/);
  const receipt = JSON.parse(await report.execute(args, exec));
  assert.equal(receipt.rows, 1);
  assert.equal(receipt.quantity, "2");
  assert.deepEqual(calls, [
    "query_object_instance",
    "bkn_start_interaction",
    "run_cypher",
    "run_cypher",
    "bkn_finish_interaction",
  ]);
  denied = true;
  await assert.rejects(report.execute(args, exec), /AI_PERMISSION_DENIED/);
  assert.deepEqual(calls.slice(5), [
    "bkn_start_interaction",
    "run_cypher",
    "bkn_finish_interaction",
  ]);
  denied = false;
  upstreamError = true;
  await assert.rejects(
    report.execute(args, exec),
    /GEA_AGED_FIELDS_MISSING.*warehouse_type、product_item、ck_nx.*test-request/,
  );
  assert.deepEqual(calls.slice(-5), [
    "bkn_start_interaction",
    "run_cypher",
    "get_object_types",
    "get_object_types",
    "bkn_finish_interaction",
  ]);
  preset = "sales_forecast";
  await assert.rejects(report.execute(args, exec), /PRESET_REQUIRED/);
});
