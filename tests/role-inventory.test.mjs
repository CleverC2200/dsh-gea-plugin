import test from "node:test";
import assert from "node:assert/strict";
import { inventorySources } from "../src/host/role-inventory.ts";

const today = "2026-12-31",
  yesterday = "2026-12-30";
const source = (row) => inventorySources.find((s) => s.row === row);
function run(row, scope, fixture, date = today) {
  assert.ok(source(row).scopes.includes(scope));
  const client = {
    async call(tool, { queries: [{ query: q }], response_mode }) {
      assert.equal(tool, "query_business_data");
      assert.equal(response_mode, "inline_complete");
      assert.deepEqual(Object.keys(q.order), q.dimensions);
      const variant = q.filters.find((f) => f.member.endsWith(".inv_variant_id"))?.values[0];
      const batch = {
        inv_batch_id: "batch",
        inv_business_date: q.timeDimensions?.[0].dateRange[0],
        inv_variant_id: variant,
        inv_rule_version: "v25",
      };
      const raw = fixture(q, variant);
      const rows = raw.slice(q.offset, q.offset + q.limit).map((r) => {
        const data = { ...batch, ...r };
        return Object.fromEntries(
          [...q.dimensions, ...q.measures].map((k) => [
            k.replace("inventory_sku_data_qa.", "agents_scm_inventory_sku_data_d."),
            data[k.split(".")[1]],
          ]),
        );
      });
      const partial = rows.some((r) => Object.values(r).includes(null));
      return JSON.stringify({
        datasets: [
          {
            rows,
            rowCount: rows.length,
            totalRowCount: raw.length,
            offset: q.offset,
            hasMorePages: q.offset + rows.length < raw.length,
            dataStatus: partial ? "partial" : rows.length ? "ok" : "no_data",
            warnings: partial ? [{ code: "METRIC_VALUE_UNAVAILABLE" }] : [],
          },
        ],
      });
    },
  };
  return source(row).measure({
    row,
    scope,
    date,
    client,
    dimensions: scope.split("*"),
    signal: new AbortController().signal,
  });
}
const batch = {
  stat_date: yesterday + "T00:00:00.000",
  belong_base: "华南",
  product_categ_name: "汤圆",
  warehouseid: "A230",
  live_qty_total: 200,
  overaged_qty_total: "2.0",
  base_overaged_sku_count: 1,
  base_overaged_qty_total: 10,
  base_overaged_inventory_share: "0.05",
  average_age_days: 30,
};
test("库存超龄严格大于 60 天，满 60 天两项包含边界，货龄和新鲜度使用正确维度", async () => {
  for (const [row, value, scope = "基地"] of [
    [11, 99, "品类"],
    [51, 2],
    [52, 1],
    [59, 1],
    [161, 30],
    [50, 30, "分仓"],
    [172, 5],
    [173, 10],
  ]) {
    const result = await run(row, scope, (q) => {
      assert.deepEqual(q.filters[0].values, ["20261230"]);
      assert.deepEqual(q.filters[1].values, [scope === "分仓" ? "分仓" : "基地仓"]);
      return [batch];
    });
    assert.equal(result.start, yesterday);
    assert.equal(result.end, yesterday);
    assert.deepEqual(result.rows, [
      {
        labels: [scope === "品类" ? "汤圆" : scope === "分仓" ? "A230" : "华南"],
        value,
        ...(row === 173 ? { total: 200 } : {}),
      },
    ]);
  }
});
test("缺数、量占比不符和负数不补零，拒绝过期及重复库存快照", async () => {
  for (const patch of [
    { base_overaged_qty_total: null },
    { base_overaged_inventory_share: 0.01 },
    { base_overaged_qty_total: -1 },
    { live_qty_total: 0 },
  ]) {
    const result = await run(172, "基地", () => [{ ...batch, ...patch }]);
    assert.equal(result.rows[0].value, null);
  }
  await assert.rejects(
    run(51, "基地", () => [{ ...batch, stat_date: today }]),
    /日期/,
  );
  await assert.rejects(
    run(51, "基地", () => [batch, batch]),
    /重复/,
  );
  await assert.rejects(
    run(51, "基地", () => [{ ...batch, overaged_qty_total: undefined }]),
    /字段/,
  );
});
const stock = {
  month: "2027-01-01",
  effective_version: "月初",
  stock_date: today,
  target_source_rows_total: 1,
  daily_demand_total: 100,
  belong_base: "华南",
  category: "面点",
  inventory_total: 156,
  target_total: 300,
  gap_total: -144,
  base_board_forecast_days: 8,
  base_board_target_days: 10,
  base_board_review_days: 7,
};
test("按完整版本汇总，保留有库存无计划的物料并校验库存减目标；展望对比目标，回顾减目标", async () => {
  for (const [row, value] of [
    [46, -144],
    [48, 8],
    [58, -3],
  ]) {
    const result = await run(row, "品类*基地", (q, v) => {
      assert.equal(v, "BASE_STOCK:月初");
      if (q.dimensions.includes("inv_base_sku_day_qa.effective_version"))
        return [
          stock,
          {
            ...stock,
            effective_version: null,
            target_source_rows_total: 0,
            daily_demand_total: null,
          },
        ];
      return [stock];
    });
    assert.deepEqual(result.rows, [
      { labels: ["面点", "华南"], value, ...(row === 48 ? { total: 10 } : {}) },
    ]);
  }
  const zero = await run(46, "基地", () => [{ ...stock, inventory_total: 0, gap_total: -300 }]);
  assert.equal(zero.rows[0].value, -300);
  const mismatch = await run(46, "基地", () => [{ ...stock, gap_total: -300 }]);
  assert.equal(mismatch.rows[0].value, null);
});
test("月初计划不可用时回退滚动，20 日前优先纠偏，批次切换中止核算", async () => {
  const roll = await run(48, "基地", (_, variant) =>
    variant === "BASE_STOCK:月初" ? [] : [{ ...stock, effective_version: "滚动" }],
  );
  assert.equal(roll.rows[0].value, 8);
  const early = await run(
    48,
    "基地",
    (_, variant) => {
      assert.equal(variant, "BASE_STOCK:纠偏");
      return [
        { ...stock, stock_date: "2026-12-20", month: "2026-12-01", effective_version: "纠偏" },
      ];
    },
    "2026-12-20",
  );
  assert.equal(early.rows[0].value, 8);
  await assert.rejects(
    run(46, "基地", () => [{ ...stock, effective_version: "滚动" }]),
    /版本/,
  );
  await assert.rejects(
    run(46, "基地", (q) => [{ ...stock, inv_batch_id: q.measures[0] }]),
    /批次/,
  );
});
const branch = {
  warehouseid: "A230",
  stock_date: today,
  inventory_qty_total: 130,
  rolling_ship_daily_total: 10,
  cycle_days: 7,
  plan_source: "分仓同步表",
  stat_month: "202612",
  record_count: 2,
  sku_count: 2,
  category: "汤圆",
  month_out_plan_total: 310,
  remaining_outbound_qty_total: 100,
  future30_qty_total: 310,
};
test("分仓回顾减目标按未来 30 日跨月折算，发货量缺失不兜底", async () => {
  const data = await run(57, "分仓", () => [branch]);
  assert.deepEqual(data.rows, [{ labels: ["A230"], value: 3 }]);
  const mid = await run(57, "分仓", () => [{ ...branch, stock_date: "2026-12-21" }], "2026-12-21");
  assert.equal(mid.rows[0].value, 3);
  const split = await run(57, "分仓", (q) =>
    q.dimensions.includes("inv_branch_sku_day_qa.stock_date")
      ? [
          { ...branch, rolling_ship_daily_total: 8 },
          { ...branch, stock_date: null, inventory_qty_total: null, rolling_ship_daily_total: 2 },
        ]
      : [branch],
  );
  assert.deepEqual(split.rows, [{ labels: ["A230"], value: 3 }]);
  const early = await run(
    57,
    "分仓",
    () => [{ ...branch, stock_date: "2026-12-20", remaining_outbound_qty_total: 110 }],
    "2026-12-20",
  );
  assert.equal(early.rows[0].value, 3);
  const partial = await run(57, "分仓", () => [{ ...branch, rolling_ship_daily_total: null }]);
  assert.equal(partial.rows[0].value, null);
});
const order = {
  record_count: 1,
  period_demand_total: 200,
  period_shortage_total: 2,
  period_invalid_total: 0,
  period_demand_present_count: 1,
  period_shortage_present_count: 1,
  period_invalid_present_count: 1,
  pickup_code: "分仓1",
  warehouseid: "A230",
  sku: "s1",
  category: "面点",
  belong_base: "华南",
};
test("三类订单满足率分别核算，分仓映射唯一且排除指定对象，基地保留有库存物料", async () => {
  const qll = await run(6, "分仓", () => [order]);
  assert.deepEqual(qll, {
    start: "2026-12-01",
    end: yesterday,
    rows: [{ labels: ["A230"], value: 99 }],
  });
  const ambiguous = await run(6, "分仓", (_, v) =>
    v === "BRANCH_CUSTOMER_PERIOD" ? [order, { ...order, warehouseid: "A240" }] : [order],
  );
  assert.deepEqual(ambiguous.rows, []);
  const base = await run(7, "品类*基地", (_, v) =>
    v === "BASE_AGE"
      ? [{ ...order, stock_date: yesterday, inventory_total: 5 }]
      : [order, { ...order, sku: "s2", period_shortage_total: 200 }],
  );
  assert.deepEqual(base.rows, [{ labels: ["面点", "华南"], value: 99 }]);
  const branch = await run(8, "分仓", () => [
    order,
    { ...order, category: "饺鲜说", period_shortage_total: 100 },
    { ...order, warehouseid: "A170" },
  ]);
  assert.deepEqual(branch.rows, [{ labels: ["A230"], value: 99 }]);
  const invalid = await run(8, "品类", () => [{ ...order, period_shortage_present_count: 0 }]);
  assert.equal(invalid.rows[0].value, null);
  await assert.rejects(
    run(6, "基地", () => [order], "2027-01-01"),
    /完整业务日/,
  );
});
const gap = {
  snapshot_date: today,
  belong_base: "华南",
  category: "面点",
  shortage_shortage_total: 30,
  shortage_invalid_total: 0,
  record_count: 1,
  shortage_shortage_present_count: 1,
  shortage_invalid_present_count: 1,
};
const plans = ["20270101", "20270102", "20270103"].map((d, i) => ({
  base_finish_day: d,
  factory_code: "7001",
  product_categ_name: "面点",
  measure_unit: "ST",
  data_source: "工厂",
  material_code: "s1",
  order_no: "order" + i,
  order_qty: 10,
  record_count: 1,
  order_count: 1,
  order_qty_source_total: 10,
}));
const shortage = (rows, source = [gap]) =>
  run(56, "品类*基地", (q, v) => {
    if (v === "BASE_CURRENT") return source;
    assert.deepEqual(q.filters[0].values, ["20270101", "20270102", "20270103"]);
    return rows;
  });
test("未开订单缺货量仅在基地三天齐全且无该品类排产时补零，缺天和重复单分别标缺失", async () => {
  const data = await shortage(plans, [gap, { ...gap, category: "汤圆" }]);
  assert.deepEqual(data.rows, [
    { labels: ["面点", "华南"], value: 30, total: 30 },
    { labels: ["汤圆", "华南"], value: 30, total: 0 },
  ]);
  const noGap = await shortage([], [{ ...gap, shortage_shortage_total: 0 }]);
  assert.equal(noGap.rows[0].value, 0);
  for (const rows of [
    plans.slice(1),
    [...plans, { ...plans[0], order_qty: 12, order_qty_source_total: 12 }],
    [{ ...plans[0], order_qty: null }, ...plans.slice(1)],
  ]) {
    const result = await shortage(rows);
    assert.equal(result.rows[0].value, null);
    assert.equal(result.rows[0].total, undefined);
  }
});
test("分仓库存差额按分仓、周期和品类上卷有符号净额，目标缺失、为零或缺现存不参与", async () => {
  const result = await run(106, "品类", (q) => {
    const filter = (field) => q.filters.find((f) => f.member.endsWith("." + field));
    assert.equal(filter("future30_qty").operator, "gt");
    assert.equal(filter("inventory_qty").operator, "gte");
    assert.deepEqual(filter("inventory_qty").values, ["0"]);
    assert.ok(filter("warehouseid").values.includes("A540"));
    return [branch, { ...branch, warehouseid: "A240", inventory_qty_total: 0, cycle_days: 8 }];
  });
  assert.deepEqual(result.rows, [{ labels: ["汤圆"], value: -80 }]);
  const early = await run(
    106,
    "分仓",
    (q) => {
      assert.ok(q.measures.includes("inv_branch_sku_day_qa.month_out_plan_total"));
      return [{ ...branch, stock_date: "2026-12-20", month_out_plan_total: 620 }];
    },
    "2026-12-20",
  );
  assert.deepEqual(early.rows, [{ labels: ["A230"], value: -70 }]);
  for (const patch of [
    { stat_month: "202611" },
    { sku_count: 1 },
    { stock_date: yesterday },
    { plan_source: null },
  ])
    assert.equal((await run(106, "分仓", () => [{ ...branch, ...patch }])).rows[0].value, null);
});
