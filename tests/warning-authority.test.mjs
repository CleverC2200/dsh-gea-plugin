import assert from "node:assert/strict";
import test from "node:test";
import { warningAuthority } from "../src/host/warning-authority.ts";
const access = { operator: "a", recipient: "002", name: "负责人", operation: "warning-access" };
const measure = {
  ...access,
  operation: "warning-measure",
  metric: "作废率",
  date: "2026-12-21",
  dimensions: ["品类"],
};
const fields =
  "record_key updated_at province_name candidate_count source_order_no known_count director_name pending_count record_type pickup_point base_denominator item_name order_no rule_version pending_reason_text stat_time judgement_state quantity_unit_code numerator customer_code category_name pending_reason_code calc_extra_json denominator aggregation_rule_code sales_region calculation_scope region_name line_no snapshot_date data_cutoff_time metric_code sku_code base_name".split(
    " ",
  );
function identity(id) {
  const grant = {
    allowed: true,
    rowFilter: { schemaVersion: 1, mode: "ALL" },
    returnFields: [...fields],
  };
  return {
    userId: id,
    username: id === "a" ? "001" : "002",
    userMissing: false,
    identityConsistent: true,
    state: "ACTIVE",
    authorizationVersion: 1,
    employmentVersion: 1,
    capabilities: ["AGENT:aps", "MCP:mcp.cube"].map((capabilityCode) => ({
      capabilityCode,
      decision: "ALLOW",
    })),
    dataResources: {
      pageNo: 1,
      pageSize: 50,
      total: 1,
      records: [
        {
          resourceCode: "orders",
          physicalName: "order_kpi_result_v1",
          resourceType: "TABLE",
          uncontrolled: false,
          effective: { actions: { QUERY: grant }, queryFieldExceptions: [] },
        },
      ],
    },
  };
}
function fixture(t) {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-12-20T17:00:00Z") });
  const users = ["a", "b"].map(identity);
  const page = {
    rowCount: 2,
    totalRowCount: 2,
    hasMorePages: false,
    truncated: false,
    dataStatus: "partial",
    warnings: [{ code: "METRIC_VALUE_UNAVAILABLE" }],
    rows: [null, 7].map((value) => {
      const m = {
        metricCode: "cancellation",
        period: { start: "2026-12-01", endExclusive: "2026-12-21" },
        unit: "%",
        target: "<6%",
        dataset_generation: "batch1",
        current: { value: 72 },
        value,
        numerator: value ?? 0,
        denominator: value ? 100 : 0,
        pending: 0,
        provisional: false,
        missingReason: value ? null : "分母为零",
      };
      return Object.fromEntries(
        Object.entries({
          metric_result: JSON.stringify(m),
          category_name: value ? "汤圆" : null,
          value_final: value,
          numerator_final: m.numerator,
          denominator_final: m.denominator,
          pending_final: 0,
        }).map(([k, v]) => ["order_kpi_result_v1." + k, v]),
      );
    }),
  };
  const calls = [];
  const opt = {
    auth: { id: "a", username: "001", token: "fake", tenantId: "0" },
    base: "https://fixture.invalid",
    cube: "mcp.cube",
    signal: AbortSignal.timeout(5000),
    fetcher: async (url, o) => {
      assert.equal(o.redirect, "error");
      if (url.includes("/queryUserComponentData?"))
        return Response.json({
          success: true,
          result: { records: [{ username: "002", realname: "负责人", status: 1, id: "b" }] },
        });
      assert.ok(url.endsWith("/aidata/user-authorization/effective-preview"));
      assert.deepEqual(JSON.parse(o.body).userIds, ["a", "b"]);
      return Response.json({ success: true, result: { runtimeMode: "UNIFIED", users } });
    },
    client: async () => ({
      call: async (name, input) => {
        assert.equal(name, "query_business_data");
        assert.equal(input.response_mode, "inline_complete");
        assert.ok(input.queries[0].query.total);
        calls.push(input);
        return JSON.stringify({ datasets: [page.load?.(input.queries[0].query) ?? page] });
      },
    }),
  };
  return { users, page, calls, run: (input = measure) => warningAuthority(input, opt) };
}
test("双人授权及上海月初至昨日取数，完整分页内明确的缺数允许继续", async (t) => {
  const { run, calls } = fixture(t);
  assert.deepEqual(await run(access), { allowed: true });
  const result = await run();
  assert.equal(calls.length, 1);
  assert.deepEqual(
    result.rows.map((r) => r.value),
    [null, 7],
  );
  assert.equal(result.rows[0].reason, "分母为零");
  assert.equal(result.end, "2026-12-20");
  assert.equal(result.complete, true);
});
test("任何一方字段受限、行受限、能力未授权或身份不符均不读取业务数据", async (t) => {
  const { run, calls, users } = fixture(t);
  for (const i of [0, 1]) {
    const grant = users[i].dataResources.records[0].effective.actions.QUERY;
    grant.rowFilter.mode = "SOME";
    assert.equal((await run()).allowed, false);
    grant.rowFilter.mode = "ALL";
    grant.returnFields = [];
    assert.equal((await run()).allowed, false);
    users[i] = identity(users[i].userId);
    users[i].capabilities[1].decision = "DENY";
    assert.equal((await run()).allowed, false);
    users[i] = identity(users[i].userId);
  }
  await assert.rejects(run({ ...access, operator: "b" }), /身份/);
  await assert.rejects(run({ ...access, name: "同名" }), /接收人/);
  await assert.rejects(run({ ...measure, dimensions: ["基地", "品类"] }), /维度/);
  users[1].dataResources.total = 2;
  await assert.rejects(run(), /分页/);
  users[1].username = "003";
  await assert.rejects(run(), /身份/);
  assert.equal(calls.length, 0);
});
test("拒绝截断、未知部分错误、漏页、明细不一致及无明确原因的空值", async (t) => {
  const { page, run } = fixture(t);
  page.truncated = true;
  await assert.rejects(run(), /分页/);
  page.truncated = false;
  page.warnings.push({ code: "UNKNOWN" });
  await assert.rejects(run(), /分页/);
  page.warnings.pop();
  page.totalRowCount++;
  await assert.rejects(run(), /分页/);
  page.totalRowCount--;
  const k = "order_kpi_result_v1.value_final";
  page.rows[1][k] = 8;
  await assert.rejects(run(), /不符/);
  page.rows[1][k] = 7;
  const v = "order_kpi_result_v1.metric_result";
  page.rows[0][v] = page.rows[0][v].replace("分母为零", "");
  await assert.rejects(run(), /空值/);
});
test("多页必须取齐，汇总批次发生变化时整次核验失败", async (t) => {
  const { page, run, calls } = fixture(t);
  const key = "order_kpi_result_v1.metric_result";
  let changed = false;
  page.load = ({ offset, limit }) => {
    const count = Math.min(limit, 101 - offset);
    return {
      rowCount: count,
      totalRowCount: 101,
      hasMorePages: offset === 0,
      truncated: false,
      dataStatus: "ok",
      rows: Array.from({ length: count }, (_, i) => ({
        ...page.rows[1],
        "order_kpi_result_v1.category_name": "分组" + (i + offset),
        [key]:
          changed && offset > 0 ? page.rows[1][key].replace("batch1", "batch2") : page.rows[1][key],
      })),
    };
  };
  const ok = await run();
  assert.equal(ok.rows.length, 101);
  assert.deepEqual(
    calls.map((c) => c.queries[0].query.offset),
    [0, 100],
  );
  changed = true;
  await assert.rejects(run(), /汇总版本变化/);
});
test("接收人只收授权结果，执行人必须有 APS，明确拒绝和数据限制仍拦截", async (t) => {
  const { users, run, calls } = fixture(t);
  users[1].capabilities.shift();
  assert.equal((await run(access)).allowed, true);
  assert.equal((await run()).complete, true);
  users[1].dataResources.records[0].effective.actions.QUERY.allowed = false;
  assert.equal((await run()).allowed, false);
  users[1] = identity("b");
  users[1].capabilities[0].decision = "DENY";
  assert.equal((await run()).allowed, false);
  users[1].capabilities.shift();
  users[0].capabilities.shift();
  assert.equal((await run()).allowed, false);
  assert.equal(calls.length, 1);
});

test("inventory warnings are owner-bound, read one previous-day snapshot and reject missing columns or truncated pages", async () => {
  const input = { operation: "warning-inventory-age", operator: "a" };
  const prefix = "agents_scm_inventory_sku_data_d.";
  const row = {
    [prefix + "belong_base"]: "华南",
    [prefix + "base_overaged_qty_total"]: 20,
    [prefix + "live_qty_total"]: 1000,
    [prefix + "base_overaged_inventory_share"]: 0.02,
  };
  const page = {
    rows: [row],
    offset: 0,
    totalRowCount: 1,
    rowCount: 1,
    dataStatus: "ok",
    hasMorePages: false,
  };
  let calls = 0;
  const opts = {
    auth: { id: "a", tenantId: "1" },
    cube: "mcp.cube",
    signal: new AbortController().signal,
    client: async () => ({
      call: async (tool, body) => {
        calls++;
        assert.equal(tool, "query_business_data");
        const query = body.queries[0].query;
        assert.equal(query.timezone, "UTC");
        assert.equal(query.total, true);
        assert.ok(query.measures.includes("inventory_sku_data_qa.base_overaged_qty_total"));
        assert.ok(JSON.stringify(query.filters).includes("A170"));
        const day = query.filters[0].values[0];
        row[prefix + "stat_date"] =
          day.slice(0, 4) + "-" + day.slice(4, 6) + "-" + day.slice(6) + "T00:00:00.000";
        return JSON.stringify({ datasets: [page] });
      },
    }),
  };
  await assert.rejects(warningAuthority({ ...input, operator: "b" }, opts), /身份/);
  await assert.rejects(warningAuthority({ ...input, filters: [] }, opts));
  assert.equal(calls, 0);
  assert.deepEqual((await warningAuthority(input, opts)).rows, [
    { base: "华南", qty: 20, total: 1000, share: 0.02 },
  ]);
  page.hasMorePages = true;
  await assert.rejects(warningAuthority(input, opts), /不完整/);
  page.hasMorePages = false;
  delete row[prefix + "live_qty_total"];
  await assert.rejects(warningAuthority(input, opts), /字段/);
});
