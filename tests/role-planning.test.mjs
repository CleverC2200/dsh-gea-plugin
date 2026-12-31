import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { planningSources } from "../src/host/role-planning.ts";

const get = (row) => planningSources.find((source) => source.row === row);
const run = (row, scope, sql, options = {}) =>
  get(row).measure({
    row,
    scope,
    dimensions: scope.split("*"),
    date: "2026-12-24",
    sql,
    signal: new AbortController().signal,
    ...options,
  });

function fixture(t, row, scope) {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  const tables = get(row).resources(scope);
  for (const [name, fields] of Object.entries(tables))
    db.exec("CREATE TABLE " + name + "(" + fields.join(",") + ")");
  const insert = (name, record) => {
    if (!tables[name]) return;
    const keys = Object.keys(record).filter((k) => tables[name].includes(k));
    db.prepare(
      "INSERT INTO " +
        name +
        "(" +
        keys.join(",") +
        ") VALUES(" +
        keys.map(() => "?").join(",") +
        ")",
    ).run(...keys.map((k) => record[k]));
  };
  const sql = async ({ sql, parameters, includeTotal }) => {
    assert.equal(includeTotal, false);
    assert.match(sql, /^WITH /);
    assert.doesNotMatch(
      sql,
      /;|\b(?:UPDATE|DELETE|INSERT|OVER|USING|QUALIFY)\b|::|\b(?:SELECT|\w\.)\s*\*/i,
    );
    assert.deepEqual(
      new Set(sql.match(/:gea_p\d+/g).map((s) => s.slice(1))),
      new Set(Object.keys(parameters)),
    );
    const read = db.prepare(sql.replaceAll(/CAST\(([^()]+) AS DATE\)/g, "date($1)"));
    return {
      rows: read.all(parameters),
      returnedColumns: read.columns().map((c) => c.name),
      rejectedColumns: [],
    };
  };
  const sku = {
    material_code: "1001",
    product_categ_name: "汤圆",
    region_name: "华东区",
    province_region_name: "江苏",
    belong_name: "华东",
  };
  insert("agents_order_execute_isontime_mi", {
    new_material_code: "1001",
    product_categ_name: "汤圆",
    fromorderno_month: "2026-12-12",
  });
  insert("agents_dim_product_list_mi", {
    material_code: "1001",
    sub_category: "汤圆",
    stat_period: "2026-12-01",
  });
  const mes = (overrides) =>
    insert("agents_mes_prod_oee_line_result_d", {
      ...sku,
      factory_code: "6001",
      zdate: "20261223",
      order_code: "A",
      plan_qty: 100,
      actual_qty: 90,
      ...overrides,
    });
  const plan = (overrides) =>
    insert("agents_scm_demand_sales_f", {
      ...sku,
      source_flag: [13, 18].includes(row) ? "基地口径" : "销售口径",
      stat_month: "2026-12-01",
      plan_qty_initial: 100,
      plan_qty_adjusted: 80,
      order_qty_origin: 130,
      act_dl_qty: 72,
      ...overrides,
    });
  const budget = (overrides) =>
    insert("agents_scm_cust_plan_order_analysis_d", {
      ...sku,
      month: "202612",
      create_date: "2026-12-22",
      cust_code: "A",
      sales_group_code: "G",
      simulation_need_mny: 200,
      ...overrides,
    });
  const ship = (overrides) =>
    insert("agents_scm_cust_deliv_daily_di", {
      ...sku,
      act_ship_date: "20261222",
      income_excl_tax_local: 180,
      ...overrides,
    });
  const inbound = (overrides) =>
    insert("agents_scm_stock_detail_d", {
      ...sku,
      belong_base: "华东",
      data_month: "2026-12-01",
      the_date: "2026-12-23",
      produce_in_qty: 38,
      produce_plan_adj: 100,
      channel_name: "A",
      ...overrides,
    });
  mes();
  plan();
  budget();
  budget({ create_date: "2026-12-02", simulation_need_mny: 900 });
  ship();
  inbound();
  inbound({ the_date: "2026-12-02", produce_in_qty: 40, produce_plan_adj: 300 });
  return { sql, insert, mes, plan, budget, ship, inbound, read: () => run(row, scope, sql) };
}

test("8项产销指标覆盖全部已登记维度，仅依赖双人授权表及字段，组合维度顺序不变", async (t) => {
  const expected = { 12: 90, 13: 81, 14: 90, 15: 81, 18: 90, 19: 90, 130: -12, 156: 78 };
  const label = { 品类: "汤圆", 基地: "华东", 省区: "江苏", 大区: "华东区" };
  let checks = 0;
  for (const [id, value] of Object.entries(expected)) {
    const row = Number(id);
    for (const scope of get(row).scopes) {
      const f = fixture(t, row, scope);
      const result = await f.read();
      assert.deepEqual(
        result,
        {
          start: "2026-12-01",
          end: "2026-12-23",
          rows: [{ labels: scope.split("*").map((k) => label[k]), value }],
        },
        id + scope,
      );
      checks++;
    }
  }
  assert.equal(checks, 22);
});

test("按源行求绝对偏差、分别汇总初版和纠偏，排除明确新品、粽子和饺鲜说", async (t) => {
  const f = fixture(t, 13, "基地");
  f.plan({ order_qty_origin: 60, act_dl_qty: 140, plan_qty_adjusted: 120, material_code: "1002" });
  f.plan({ material_code: "1003", product_categ_name: "粽子" });
  f.plan({ material_code: "1004", product_categ_name: "饺鲜说" });
  f.plan({ material_code: "1005" });
  f.insert("agents_dim_product_list_mi", {
    material_code: "1005",
    transfer_tag: "新品",
    stat_period: "2026-12-09",
  });
  assert.equal((await f.read()).rows[0].value, 76);
});

test("销售提报仅缺纠偏才回退月初，零计划保留，供应链中心与粽子不参与，空计划影响单一省区", async (t) => {
  const f = fixture(t, 19, "省区");
  f.plan({ material_code: "1002", plan_qty_adjusted: null, act_dl_qty: 80 });
  f.plan({ material_code: "1003", plan_qty_adjusted: 0, act_dl_qty: 10 });
  f.plan({ region_name: "供应链中心", act_dl_qty: 700 });
  f.plan({ product_categ_name: "粽子", act_dl_qty: 700 });
  f.plan({ province_region_name: "浙江", plan_qty_adjusted: null, plan_qty_initial: null });
  const rows = (await f.read()).rows;
  assert.equal(rows.length, 2);
  assert.equal(rows.find((r) => r.labels[0] === "江苏").value, 90);
  assert.equal(rows.find((r) => r.labels[0] === "浙江").value, null);
});

test("生产和销售按品类对齐，缺任一端不补零，已读分项同批复用", async (t) => {
  const f = fixture(t, 130, "品类");
  f.plan({ material_code: "1002", product_categ_name: "饼类" });
  const cache = new Map();
  const { rows } = await run(130, "品类", f.sql, { cache });
  assert.equal(rows.length, 2);
  assert.equal(rows.find((r) => r.labels[0] === "饼类").value, null);
  assert.equal(rows.find((r) => r.labels[0] === "汤圆").value, -12);
  assert.equal((await run(19, "品类", () => assert.fail(), { cache })).rows.length, 2);
});

test("重复MES工单、纠偏快照缺失、预算键重复、未更新的发货金额均不形成有效比率", async (t) => {
  for (const [row, scope, modify] of [
    [12, "基地", (f) => f.mes()],
    [156, "品类", (f) => f.inbound({ produce_plan_adj: null, channel_name: "B" })],
    [14, "省区", (f) => f.budget()],
    [14, "大区", (f) => f.ship({ income_excl_tax_local: null })],
    [15, "省区", (f) => f.plan({ plan_qty_adjusted: null })],
  ]) {
    const f = fixture(t, row, scope);
    modify(f);
    const item = (await f.read()).rows[0];
    assert.equal(item.value, null);
    assert.ok(item.reason);
  }
});

test("授权拒绝、分页截断、列缺失、孤立重复和当月首日均不输出推送数值", async () => {
  for (const reply of [
    { rows: [], rejectedColumns: ["act_dl_qty"] },
    { rows: [], returnedColumns: ["missing"], rejectedColumns: [] },
    { rows: [], truncated: true, rejectedColumns: [] },
    { rows: [{}], returnedColumns: ["base", "actual", "plan_qty", "invalid"], rejectedColumns: [] },
    { rows: [{}, {}], hasMore: true, rejectedColumns: [] },
  ]) {
    await assert.rejects(
      run(18, "基地", async () => reply),
      /授权|拒绝|不完整|不全/,
    );
  }
  await assert.rejects(
    run(12, "基地", () => assert.fail(), { date: "2027-01-01" }),
    /本月/,
  );
  await assert.rejects(
    run(12, "基地", async () => ({
      rows: [{ base: "郑州", actual: 10, plan_qty: 10, invalid: 0, last_day: "20261222" }],
      returnedColumns: ["base", "actual", "plan_qty", "invalid", "last_day"],
      rejectedColumns: [],
    })),
    /昨日/,
  );
});

test("月内保留带符号的退货，销售按计划总量计算，预算唯一明细缺金额时按发布口径处理", async (t) => {
  const orders = fixture(t, 19, "大区");
  orders.plan({ material_code: "1002", act_dl_qty: -8, plan_qty_adjusted: 0 });
  assert.equal((await orders.read()).rows[0].value, 80);
  const budget = fixture(t, 14, "大区");
  budget.budget({ material_code: "1002", simulation_need_mny: null });
  assert.equal((await budget.read()).rows[0].value, 90);
  budget.budget({ material_code: "1003", simulation_need_mny: 40, cust_code: null });
  assert.equal((await budget.read()).rows[0].value, null);
});

test("产销按同一新版品类对齐，历史无计划无实际的空渠道不影响有效渠道", async (t) => {
  const f = fixture(t, 130, "品类");
  f.inbound({ material_code: "1002", produce_in_qty: 52, produce_plan_adj: 80 });
  f.inbound({
    material_code: "1002",
    the_date: "2026-12-01",
    channel_name: "旧",
    produce_in_qty: 0,
    produce_plan_adj: 0,
  });
  f.plan({ material_code: "1002", product_categ_name: "调理肉制品" });
  f.insert("agents_scm_material_in_out_summary_d", {
    material_code: "1002",
    product_categ_name: "调理肉制品",
  });
  const { rows } = await f.read();
  assert.equal(rows.find((r) => r.labels[0] === "调理肉制品").value, -25);
});

test("分页逐页校验授权和唯一归属，网关调用异常与权限异常分开处理", async () => {
  const rows = Array.from({ length: 200 }, (_, idx) => ({
    base: "B" + idx,
    actual: 20,
    plan_qty: 40,
    invalid: 0,
  }));
  const page = { rows, returnedColumns: Object.keys(rows[0]), rejectedColumns: [] };
  const twice = async (next) =>
    run(18, "基地", async ({ parameters }) => (parameters.gea_p1002 === 0 ? page : next));
  assert.equal((await twice({ ...page, rows: [{ ...rows[0], base: "最后" }] })).rows.length, 201);
  await assert.rejects(twice({ ...page, rows: [rows[0]] }), /重复/);
  await assert.rejects(twice({ ...page, rows: [], returnedColumns: ["base"] }), /授权/);
  await assert.rejects(
    run(18, "基地", async () => ({ failure: { reasonCode: "TIMEOUT" } })),
    /查询失败/,
  );
  await assert.rejects(
    run(18, "基地", async () => {
      throw Object.assign(Error("GEA"), { failure: { reasonCode: "NO_RETURN_COLUMN_ALLOWED" } });
    }),
    /未获授权/,
  );
  const bad = await run(18, "基地", async () => ({
    ...page,
    rows: [{ ...rows[0], actual: "0x02" }],
  }));
  assert.equal(bad.rows[0].value, null);
});
