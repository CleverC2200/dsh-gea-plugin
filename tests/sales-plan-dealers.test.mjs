import test from "node:test";
import assert from "node:assert/strict";
import { salesPlanDealers } from "../src/host/sales-plan-dealers.ts";

const periods = [{ periodId: "17", planTypeCode: "Y" }];
const month = "2027-01";
const page = (total, q) => ({
  total,
  rows: Array.from(
    { length: Math.min(q.pageSize, total - (q.pageNo - 1) * q.pageSize) },
    (_, index) => ({
      customer: String(10000 + (q.pageNo - 1) * q.pageSize + index),
      cust_name: "测试经销商",
      cust_status: "启用",
      belong_base: "测试基地",
      region_code: "R",
      region_name: "大区",
      province_region_code: "P",
      province_region_name: "省区",
      sales_group_code: "G",
      sales_group_name: "区域",
      other: "hidden",
    }),
  ),
});
const checked = async (period, codes) =>
  codes.map((cust_code) => ({ cust_code, submitted: false, operatorName: "hidden" }));
const load = (read, check = checked, signal = new AbortController().signal) =>
  salesPlanDealers(month, periods, read, check, signal);
test("dealer scope uses ordered master pages, checks every dealer and projects only directory fields", async () => {
  const calls = [];
  const result = await load(
    async (q) => {
      assert.match(
        q.sql,
        /FROM agents_dim_dealer_data_d d LEFT JOIN agents_sales_target_data_d t[\s\S]*t.bill_date=:month WHERE d.cust_type=:type AND d.cust_status IN \(:enabled,:thawed\)[\s\S]*ORDER BY d.cust_code/,
      );
      assert.deepEqual(q.parameters, {
        type: "jxs",
        month: "202701",
        enabled: "启用",
        thawed: "解冻",
      });
      return page(1241, q);
    },
    async (p, ids) => {
      assert.equal(p, periods[0]);
      calls.push(ids.length);
      return checked(p, ids);
    },
  );
  assert.deepEqual(calls, [200, 500, 500, 41]);
  assert.equal(result.total, 1241);
  assert.equal(result.dealers.at(-1).dealerCode, "11240");
  assert.equal(result.dealers[0].orgCode, "G");
  assert.ok(!JSON.stringify(result).includes("hidden"));
});
test("an empty authorized directory exposes no customers", async () => {
  assert.deepEqual(
    await load(
      async (q) => page(0, q),
      async () => assert.fail(),
    ),
    { month, total: 0, dealers: [] },
  );
});
test("one denied batch cannot yield partial totals", async () => {
  let reads = 0;
  await assert.rejects(
    load(
      async (q) => {
        reads++;
        return page(5000, q);
      },
      async () => {
        throw Error("DENIED");
      },
    ),
    /DENIED/,
  );
  assert.equal(reads, 1);
});
test("rejects omitted columns, duplicates, changed totals and incomplete pages", async () => {
  for (const bad of [
    { rows: [] },
    { total: 203 },
    { rejectedColumns: ["cust_name"] },
    { rows: [{ customer: "10000" }] },
  ]) {
    await assert.rejects(
      load(async (q) => (q.pageNo === 1 ? page(201, q) : { ...page(201, q), ...bad })),
      /GEA_/,
    );
  }
});
test("status proof must bind every requested customer to the right period and type", async () => {
  for (const bad of [
    [],
    [{ cust_code: "other", submitted: false }],
    [{ cust_code: "10000", submitted: true, periodId: "18" }],
    [{ cust_code: "10000", submitted: true, planTypeCode: "DC" }],
    [{ cust_code: "10000" }],
  ]) {
    await assert.rejects(
      load(
        async (q) => page(1, q),
        async () => bad,
      ),
      /GEA_DEALER_SCOPE/,
    );
  }
});
test("changing identity during a scope check discards the entire response", async () => {
  const c = new AbortController();
  await assert.rejects(
    load(
      async (q) => page(1, q),
      async (p, codes) => {
        c.abort();
        return checked(p, codes);
      },
      c.signal,
    ),
    { name: "AbortError" },
  );
});

test("only enabled and unfrozen dealers contribute after full authorization", async () => {
  const states = ["冻结", "启用", "关户", "解冻", "停用"];
  const seen = [];
  const result = await load(
    async (q) => {
      const data = page(205, q);
      data.rows.forEach((r, i) => (r.cust_status = states[i % 5]));
      return data;
    },
    async (period, codes) => {
      seen.push(...codes);
      return checked(period, codes);
    },
  );
  assert.equal(seen.length, 205);
  assert.equal(result.total, 82);
  assert.deepEqual([...new Set(result.dealers.map((d) => d.dealerStatus))], ["启用", "解冻"]);
  assert.ok(!result.dealers.some((d) => ["10000", "10002", "10004"].includes(d.dealerCode)));
});
test("missing dealer status never restores the unfiltered denominator", async () => {
  for (const state of [null, undefined, "  "]) {
    await assert.rejects(
      load(async (q) => {
        const data = page(1, q);
        data.rows[0].cust_status = state;
        return data;
      }),
      /GEA_DEALER_STATUS_MISSING/,
    );
  }
});

test("dealer targets retain exact zero and never replace an absent or negative amount", async () => {
  const result = await load(async (q) => {
    const data = page(6, q);
    data.rows.forEach(
      (r, i) =>
        (r.monthly_target = ["12.3400", null, "-44", "0", "0.123", "7777777777777777.77"][i]),
    );
    return data;
  });
  assert.deepEqual(
    result.dealers.map((d) => [d.monthlyTargetAmount, d.targetIssue]),
    [
      ["12.34", null],
      [null, null],
      [null, "INVALID"],
      ["0", null],
      [null, "INVALID"],
      ["7777777777777777.77", null],
    ],
  );
});
