import test from "node:test";
import assert from "node:assert/strict";
import { createSalesPlanDashboardRead } from "../src/host/sales-plan-dashboard.ts";

function fixture({ enabled = true, authorize = true } = {}) {
  const calls = [];
  const identity = new AbortController();
  const ctx = {
    agentResources: {
      list: async () => [{ id: "gea-html-inventory-fc", enabled, installed: true, kind: "prompt" }],
    },
  };
  const business = {
    identitySignal: () => identity.signal,
    assertExecutionAllowed(code) {
      calls.push(code);
      if (!authorize) throw Error("分仓读取权限不足");
    },
    pluginSql() {
      assert.fail("The rejected request reached SQL execution");
    },
  };
  const dashboard = createSalesPlanDashboardRead(ctx, business, []);
  return { dashboard, calls, signal: new AbortController().signal };
}

test("sales dashboard rejects arbitrary fields and unscoped warehouse reads", async () => {
  const { dashboard, calls, signal } = fixture();
  await assert.rejects(dashboard({ section: "orders", asOf: "2026-12-08" }, signal), /有效的分仓/);
  await assert.rejects(
    dashboard(
      { section: "orders", asOf: "2026-12-08", warehouse: "A030", queryId: "orders.summary" },
      signal,
    ),
    /参数无效/,
  );
  assert.deepEqual(calls, []);
});

test("sales dashboard uses branch authorization and rejects disabled inventory resources", async () => {
  const request = { section: "warehouses", asOf: "2026-12-08" };
  const denied = fixture({ authorize: false });
  await assert.rejects(denied.dashboard(request, denied.signal), /分仓读取权限不足/);
  assert.deepEqual(denied.calls, ["branch-inventory"]);
  const disabled = fixture({ enabled: false });
  await assert.rejects(disabled.dashboard(request, disabled.signal), {
    code: "GEA_AGENT_RESOURCE_DISABLED",
  });
  assert.deepEqual(disabled.calls, ["branch-inventory"]);
});

test("sales list filters validate section and scope before authorization", async () => {
  const { dashboard, signal, calls } = fixture({ authorize: false });
  const request = { warehouse: "A030", asOf: "2026-12-21", section: "age" };
  for (const params of [
    { ageBand: "60-90,90+", category: "汤圆", ageRisk: "预警" },
    { section: "replenishment", neededOnly: true, businessOnly: true, filter: "shortage" },
  ]) {
    await assert.rejects(dashboard({ ...request, ...params }, signal), /分仓读取权限不足/);
  }
  for (const params of [
    { ageBand: "60" },
    { ageRisk: "all" },
    { section: "current-orders", ageBand: "90+" },
    { businessOnly: true },
  ]) {
    await assert.rejects(dashboard({ ...request, ...params }, signal), /参数无效|有效的分仓/);
  }
  assert.equal(calls.length, 2);
});
