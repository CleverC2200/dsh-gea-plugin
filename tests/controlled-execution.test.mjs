import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { toolConsumer, sessionConsumer } from "../src/host/business-identity.ts";
import { createPageBridge } from "../../dsh-agent-workbench/src/page-bridge/host.ts";

async function bundled(entryPoint) {
  const { build } = await import("esbuild");
  const { outputFiles } = await build({
    entryPoints: [entryPoint],
    bundle: true,
    write: false,
    platform: "node",
    format: "cjs",
    packages: "external",
  });
  const module = { exports: {} };
  new Function("require", "module", "exports", outputFiles[0].text)(
    createRequire(import.meta.url),
    module,
    module.exports,
  );
  return module.exports;
}
test("a generic Skill session can use ordinary model routing but cannot claim a business Consumer", () => {
  const ctx = {
    agents: { get: () => ({ session: {} }) },
    agentPresets: { presetForSession: () => "agent-resource-skill" },
    sessionProjections: { stateOf: () => "agent-resource-skill" },
  };
  const business = {
    checkUpdates: async () => {},
    config: { analysisAgentCode: "sales" },
    currentPageIdentity: () => ({ consumerCode: "branch-inventory" }),
  };
  assert.equal(sessionConsumer(ctx, business, "generic"), "workbench");
  assert.throws(
    () => toolConsumer(ctx, business, "generic", undefined),
    /GEA_BUSINESS_PROFILE_REQUIRED/,
  );
  assert.throws(
    () => toolConsumer(ctx, business, "generic", "branch-inventory"),
    /GEA_BUSINESS_PROFILE_REQUIRED/,
  );
});
test("page bridge cancellation ends the wait and rejects late, unknown and previous-owner replies", async () => {
  const bridge = createPageBridge();
  const signal = new AbortController();
  const id = bridge.enqueue("session", { toolCallName: "view", args: {} });
  const pending = bridge.wait("session", id, 30, 1, signal.signal);
  signal.abort(new Error("Caller stopped"));
  await assert.rejects(pending, /Caller stopped/);
  bridge.pull("session", [{ id: "late", role: "tool", toolCallId: id, content: "late" }]);
  assert.equal(bridge.take("session", id), undefined);
  const older = bridge.enqueue("session", { toolCallName: "view", args: {} });
  bridge.reset("session");
  bridge.pull("session", [{ id: "old", role: "tool", toolCallId: older, content: "old owner" }]);
  assert.equal(bridge.take("session", older), undefined);
});

test("releasing a page tool owner cancels queued commands and the waiting public execution", async () => {
  const { createPageToolRegistry } = await bundled(
    "../dsh-agent-workbench/src/page-bridge/registry.ts",
  );
  const bridge = createPageBridge();
  let tool;
  const agent = {
    id: "session-owned",
    ctx: {
      tools: {
        register: (value) => {
          tool = value;
          return () => {};
        },
      },
    },
  };
  const registry = createPageToolRegistry({ agents: { get: () => agent } }, bridge, {
    waitMs: 10000,
  });
  registry.declare(agent.id, {
    surface: "owned",
    tool: "owned_view",
    description: "view",
    elements: [{ id: "row:1", role: "row", label: "Row", actions: ["expand"] }],
  });
  const signal = new AbortController();
  await assert.rejects(
    tool.execute(
      { kind: "invoke", target: "row:1", action: "expand" },
      { agent: { id: "other-session" }, signal: signal.signal },
    ),
    /PAGE_TOOL_SESSION_MISMATCH/,
  );
  assert.deepEqual(bridge.pull(agent.id, []), [], "another Session cannot queue commands");
  const pending = tool.execute(
    { kind: "invoke", target: "row:1", action: "expand" },
    { agent, signal: signal.signal },
  );
  await new Promise((resolve) => setTimeout(resolve, 1));
  registry.dispose(agent.id);
  await assert.rejects(pending, /PAGE_TOOL_OWNER_RELEASED/);
  assert.deepEqual(bridge.pull(agent.id, []), []);
  assert.equal(registry.receipts()[0].outcome, "failed");
  registry.shutdown();
});
test("business masks deny unavailable GEA tools while preserving official preset capabilities", async () => {
  const { mountBusinessPrompts } = await bundled("src/host/prompt-runtime.ts");
  const handlers = new Map();
  let guard;
  let mask;
  let preset = "gea-readonly";
  let denied = false;
  let executionChecks = 0;
  const native = new Set(["skill", "skill_reference_read"]);
  const identity = new AbortController().signal;
  const tools = {
    register: () => () => {},
    guard: (fn) => {
      guard = fn;
      return () => {};
    },
    schemas: () =>
      [
        "gea_capabilities",
        "skill",
        "skill_reference_read",
        "mcp__gea-gateway__query_business_data",
        "run_code",
        "gea_order_amendment",
      ].map((name) => ({ name })),
    get: (name, selectedAgent) => {
      assert.equal(selectedAgent, agent, "native loader lookup uses the selected Agent ancestry");
      return native.has(name) ? { name } : undefined;
    },
  };
  const agent = {
    id: "owned",
    session: { header: { cwd: process.cwd() }, snapshotEvents: () => [] },
    ctx: {
      effect: (fn) => fn(),
      tools: {
        restrict: (filter) => {
          mask = filter;
          return () => {};
        },
      },
    },
  };
  const ctx = {
    tools,
    agents: { get: () => agent, list: () => [agent] },
    agentPresets: { presetForSession: () => preset },
    sessionProjections: { stateOf: () => preset },
    agentResources: {
      cubeSource: (id) =>
        id === "gea-readonly"
          ? { sourceRef: id, consumerCode: "sales", signal: identity }
          : undefined,
      list: async () => [{ id: "gea-readonly", kind: "prompt", installed: true, enabled: true }],
    },
    on: (name, fn) => {
      handlers.set(name, fn);
      return () => {};
    },
    inject: () => {},
  };
  const business = {
    checkUpdates: async () => {},
    config: {
      runtimeDir: process.cwd() + "/.scratch",
      analysisAgentCode: "sales",
    },
    status: () => ({ authenticated: true, user: { id: "one" } }),
    identitySignal: () => identity,
    watchIdentity: () => () => {},
    readTurnRevision: () => 1,
    surfaceFor: () => undefined,
    assertExecutionAllowed: (consumer) => {
      executionChecks++;
      assert.equal(consumer, "sales");
      if (denied) throw Error("fixture permission revoked");
    },
  };
  const dispose = mountBusinessPrompts(ctx, business, { readModules: () => [] }, new Map());
  await handlers.get("agent/pre-step")({ agent, messages: [] }, async () => ({
    kind: "enter",
    messages: [],
  }));
  assert.equal(mask.allow, undefined);
  assert.deepEqual(mask.deny, [
    "gea_aged_base_evidence",
    "gea_aged_finish_report",
    "gea_aged_openbkn",
    "gea_aged_prepare_report",
    "gea_aged_product_evidence",
    "gea_aged_sales_evidence",
    "gea_aged_warehouse_evidence",
    "gea_base_inventory",
    "gea_branch_inventory",
    "gea_current_shortage",
    "gea_order_amendment",
    "gea_order_kpi",
    "gea_order_ontime",
    "gea_page",
    "gea_plugin_page_apply",
    "gea_plugin_read",
    "gea_warning_read",
    "gea_workbench_apply",
    "plan_daily_report",
    "read_uploaded_file",
  ]);
  for (const nativeName of ["skill", "skill_reference_read", "run_code"]) {
    assert.equal(mask.deny.includes(nativeName), false);
    assert.equal(guard({ name: nativeName, agent, arguments: {} }), undefined);
  }
  assert.equal(mask.deny.includes("mcp__gea-gateway__query_business_data"), false);
  assert.equal(mask.deny.includes("skill"), false);
  assert.equal(mask.deny.includes("run_code"), false);
  assert.equal(executionChecks, 1);
  denied = true;
  await assert.rejects(
    handlers.get("agent/pre-step")({ agent, messages: [] }, async () => ({
      kind: "enter",
      messages: [],
    })),
    /fixture permission revoked/,
  );
  assert.equal(executionChecks, 2);
  preset = "agent-resource-skill";
  assert.match(
    guard({ name: "mcp__gea-gateway__query_business_data", agent, arguments: {} }),
    /GEA_BUSINESS_PROFILE_REQUIRED/,
  );
  assert.match(
    guard({ name: "mcp__gea-gateway__query_business_data", arguments: {} }),
    /GEA_BUSINESS_PROFILE_REQUIRED/,
  );
  assert.equal(guard({ name: "skill", agent, arguments: {} }), undefined);
  dispose();
});
