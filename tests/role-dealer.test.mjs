import test from "node:test";
import assert from "node:assert/strict";
import { dealerSources } from "../src/host/role-dealer.ts";

const plan = "agents_scm_cust_plan_order_analysis_d";
const shipment = "agents_scm_cust_deliv_daily_di";
const category = "agents_dim_material_prod_sales_info_d";
const date = "2027-01-01";

function run(row, scope, respond, asOf = date) {
  const source = dealerSources.find((s) => s.row === row);
  assert.ok(source.scopes.includes(scope));
  const client = {
    async call(name, body) {
      assert.equal(name, "query_business_data");
      const query = body.queries[0].query;
      assert.equal(query.total, true);
      const rows = respond(query).map((record) =>
        Object.fromEntries(
          Object.entries(record).map(([k, v]) => [(row === 24 ? shipment : plan) + "." + k, v]),
        ),
      );
      return JSON.stringify({
        datasets: [
          {
            rows,
            rowCount: rows.length,
            totalRowCount: rows.length,
            hasMorePages: false,
            offset: 0,
            truncated: false,
            dataStatus: rows.length ? "ok" : "no_data",
          },
        ],
      });
    },
  };
  return source.measure({
    client,
    signal: new AbortController().signal,
    date: asOf,
    dimensions: [scope],
    scope,
    row,
  });
}

const snapshot = (day = "2026-12-31") => ({
  create_date: day,
  month: day.slice(0, 7).replace("-", ""),
  region_name: "华北",
});
const turn = (day, cust_code, stock_qty_total, daily_sales_total = 1) => ({
  ...snapshot(day),
  cust_code,
  stock_qty_total,
  daily_sales_total,
  in_transit_qty_total: 2,
  stock_qty_present_count: 1,
  in_transit_qty_present_count: 1,
  stock_qty_missing_count: 0,
  in_transit_qty_missing_count: 0,
});

test("经销商与客户八项授权覆盖对应表和字段", () => {
  assert.deepEqual(
    dealerSources.map((s) => s.row).sort((a, b) => a - b),
    [21, 23, 24, 26, 30, 33, 38, 105],
  );
  for (const s of dealerSources) {
    const resources = typeof s.resources === "function" ? s.resources("省区") : s.resources;
    assert.ok(resources[s.row === 24 ? shipment : plan].includes("province_region_name"));
    if (s.row === 30) assert.ok(resources[category].includes("prod_big_cls"));
    if (s.row === 26) assert.ok(s.resources("品类")[category].includes("prod_big_cls"));
  }
});

test("预算和计划用当月含在途已发货口径，遇月首按昨日选月，数量排除供应链中心与粽子", async () => {
  for (const row of [23, 30]) {
    const budget = row === 23;
    const meter = budget ? "shipped_budget_completion_rate" : "shipped_plan_completion_rate";
    const result = await run(row, "大区", (q) => {
      assert.deepEqual(q.measures, ["cust_plan_order_analysis_qa." + meter]);
      assert.ok(q.filters.some((f) => f.member.endsWith(".month") && f.values[0] === "202612"));
      assert.ok(
        q.filters.some(
          (f) =>
            f.member.endsWith(budget ? ".simulation_need_mny" : ".allnum") && f.operator === "gt",
        ),
      );
      if (!budget) {
        assert.ok(
          q.filters.some(
            (f) => f.member.endsWith(".region_name") && f.values.includes("供应链中心"),
          ),
        );
        assert.ok(
          q.filters.some(
            (f) => f.member.endsWith(".product_categ_name") && f.values?.includes("粽子"),
          ),
        );
      }
      return [
        { ...snapshot(), [meter]: "0.68" },
        { ...snapshot(), region_name: "华中", [meter]: null },
      ];
    });
    assert.equal(result.start, "2026-12-01");
    assert.equal(result.end, "2026-12-31");
    assert.equal(result.rows[0].value, 68);
    assert.equal(result.rows[1].value, null);
    assert.ok(result.rows[1].reason);
  }
});

test("周转天数汇总库存及在途，再除同范围日均动销，缺在途不补零", async () => {
  const result = await run(21, "大区", () => [
    turn(undefined, "A", 4),
    turn(undefined, "B", 12, 3),
    {
      ...turn(undefined, "C", 10),
      region_name: "华中",
      in_transit_qty_missing_count: 1,
    },
  ]);
  assert.equal(result.start, "2026-12-31");
  assert.equal(result.rows[0].value, 5);
  assert.equal(result.rows[0].coverageNote, undefined);
  assert.equal(result.rows[1].value, null);
});

test("经销商周转同比和环比锁定共同客户，闰日及短月按月末对齐", async () => {
  for (const [row, asOf, past] of [
    [33, "2024-03-01", "2023-02-28"],
    [38, "2024-04-01", "2024-02-29"],
  ]) {
    const result = await run(
      row,
      "大区",
      (query) => {
        const when = query.filters.find((f) => f.member.endsWith(".create_date")).values[0];
        if (when === past) return [turn(when, "A", 8), turn(when, "D", 25)];
        return [turn(when, "A", 9), turn(when, "B", 220)];
      },
      asOf,
    );
    assert.equal(result.rows[0].value, 10);
  }
  const none = await run(33, "大区", (query) =>
    query.filters.some((f) => f.values?.[0] === "2026-12-31") ? [turn(undefined, "A", 10)] : [],
  );
  assert.equal(none.rows[0].value, null);
});

async function ageRun(scope, response) {
  const sql = async (query) => {
    assert.equal(query.includeTotal, false);
    assert.deepEqual(query.parameters, {
      gea_p1: "2026-12-31",
      gea_p2: "202612",
      gea_p1001: 200,
      gea_p1002: 0,
    });
    assert.match(query.sql, /SUM\(p.avg_stock_age \* p.stock_qty\)/);
    assert.match(query.sql, /p.avg_stock_age>=0 AND p.stock_qty>0/);
    assert.match(query.sql, /COUNT\(\*\) AS entries/);
    if (scope === "品类") assert.match(query.sql, /COUNT\(DISTINCT NULLIF\(TRIM\(m.prod_big_cls\)/);
    else assert.match(query.sql, /GROUP BY o.customer HAVING COUNT\(\*\)=1/);
    return {
      returnedColumns: ["dealer_area", "duplicates_check", "weighted_days", "qty"],
      rejectedColumns: [],
      rows: [{ dealer_area: "一", duplicates_check: 1, weighted_days: "2800", qty: 40 }],
      ...response,
    };
  };
  return dealerSources
    .find((s) => s.row === 26)
    .measure({ row: 26, scope, date, signal: new AbortController().signal, sql });
}
test("货龄由 APS 对唯一归属的有效客户 SKU 按库存量加权", async () => {
  for (const scope of ["品类", "大区", "省区"]) {
    const { rows } = await ageRun(scope, {});
    assert.equal(rows[0].value, 70);
  }
});
test("客户货龄禁止缺授权、重复 SKU 或截断的数据形成预警", async () => {
  await assert.rejects(ageRun("大区", { rejectedColumns: ["qty"] }));
  await assert.rejects(ageRun("大区", { truncated: true }));
  const { rows } = await ageRun("省区", {
    rows: [{ dealer_area: "一", duplicates_check: 2, weighted_days: "2800", qty: 40 }],
  });
  assert.equal(rows[0].value, null);
});
test("前30天日均动销量按件，同前30天比较，并返回截至昨日的连续无发货天数", async () => {
  const result = await run(24, "省区", (q) => {
    assert.deepEqual(q.measures, ["cust_deliv_daily_qa.act_dl_qty_total"]);
    return Array.from({ length: 60 }, (_, i) => {
      const act_ship_date = new Date(Date.parse(date) - (i + 1) * 86400000)
        .toISOString()
        .slice(0, 10)
        .replaceAll("-", "");
      const record = {
        act_ship_date,
        province_region_name: "沪",
        act_dl_qty_total: 2,
      };
      return i < 15 ? [record] : [record, { ...record, province_region_name: "晋" }];
    }).flat();
  });
  assert.equal(result.start, "2026-12-02");
  const delayed = result.rows.find((v) => v.labels[0] === "晋");
  assert.equal(delayed.value, 1);
  assert.equal(delayed.change, -50);
  assert.equal(delayed.idleDays, 15);
});

test("拒绝错月、重复、缺字段及上游发货断日，不把异常数据判作正常", async () => {
  const r = { ...snapshot(), shipped_budget_completion_rate: 0 };
  await assert.rejects(run(23, "大区", () => [{ ...r, month: "202611" }]));
  await assert.rejects(run(23, "大区", () => [r, r]));
  await assert.rejects(run(23, "大区", () => [snapshot()]));
  await assert.rejects(
    run(24, "省区", () => [
      {
        act_ship_date: "20261231",
        province_region_name: "沪",
        act_dl_qty_total: 1,
      },
    ]),
  );
});

test("无对照期的动销记录保留可核实的无发货天数，环比不补零", async () => {
  const { rows } = await run(24, "省区", () => {
    const days = Array.from({ length: 60 }, (_, i) => ({
      act_ship_date: new Date(Date.parse(date) - (i + 1) * 86400000).toISOString().slice(0, 10),
      province_region_name: "沪",
      act_dl_qty_total: 2,
    }));
    return [...days, { ...days[7], province_region_name: "冀", act_dl_qty_total: 30 }];
  });
  const v = rows.find((r) => r.labels[0] === "冀");
  assert.equal(v.value, 1);
  assert.equal(v.change, undefined);
  assert.equal(v.idleDays, 7);
});

test("周转变化按十进制计算，正好 10% 不因浮点误差越线", async () => {
  const { rows } = await run(38, "大区", (query) => {
    const day = query.filters.find((f) => f.member.endsWith(".create_date")).values[0];
    return [{ ...turn(day, "A", day === "2026-12-31" ? "0.33" : "0.3"), in_transit_qty_total: 0 }];
  });
  assert.equal(rows[0].value, 10);
});

test("缺在途的客户单独剔除，保留同一范围内其他有效客户并标记覆盖", async () => {
  const {
    rows: [row],
  } = await run(21, "大区", () => [
    turn(undefined, "A", 4),
    { ...turn(undefined, "B", 12), in_transit_qty_total: null, in_transit_qty_missing_count: 1 },
  ]);
  assert.equal(row.value, 6);
  assert.match(row.coverageNote, /1\/2/);
});
test("客户净差额只认正式已报库存，排除缺失或非正目标，保留负数和真实零", async () => {
  const { rows } = await run(105, "大区", (q) => {
    assert.ok(q.filters.some((f) => f.member.endsWith(".stock_qty") && f.operator === "set"));
    const base = {
      ...snapshot(),
      inventory_gap_total: "-22.8",
      stock_qty_present_count: 10,
      stock_qty_missing_count: 0,
      target_inventory_missing_count: 2,
      target_inventory_nonpositive_count: 1,
    };
    return [
      base,
      { ...base, region_name: "华南", inventory_gap_total: 0 },
      { ...base, region_name: "华东", stock_qty_present_count: 3 },
      { ...base, region_name: "西南", stock_qty_missing_count: 1 },
    ];
  });
  assert.deepEqual(
    rows.map((r) => r.value),
    [-22.8, 0, null, null],
  );
  assert.match(rows[0].coverageNote, /7\/10/);
});

test("完整可比时不误报部分覆盖，无对比记录时明确说明", async () => {
  const a = await run(105, "大区", () => [
    {
      ...snapshot(),
      inventory_gap_total: 0,
      stock_qty_present_count: 1,
      stock_qty_missing_count: 0,
      target_inventory_missing_count: 0,
      target_inventory_nonpositive_count: 0,
    },
  ]);
  assert.equal(a.rows[0].coverageNote, undefined);
  const b = await run(38, "大区", (q) => [turn(q.filters[0].values[0], "A", 22)]);
  assert.equal(b.rows[0].coverageNote, undefined);
  const c = await run(33, "大区", (q) =>
    q.filters[0].values[0] === "2026-12-31" ? [turn(undefined, "A", 22)] : [],
  );
  assert.equal(c.rows[0].value, null);
  assert.match(c.rows[0].reason, /对比期无/);
});
