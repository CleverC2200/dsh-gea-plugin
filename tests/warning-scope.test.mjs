import test from "node:test";
import assert from "node:assert/strict";
import { warningScopeDirectory } from "../src/host/warning-scope.ts";

test("组织目录按上海月份分页，拒绝不完整和越界响应", async () => {
  const calls = [];
  const result = await warningScopeDirectory(
    "region",
    async (request) => {
      assert.match(
        request.sql,
        /FROM agents_scm_cust_plan_order_analysis_d AS t WHERE t\.month = :gea_p1/,
      );
      calls.push(request.parameters);
      return { rows: Array(calls.length === 1 ? 200 : 1).fill({ region_id: "r" }) };
    },
    new Date("2026-12-31T16:00:00Z"),
  );
  assert.equal(result.rows.length, 201);
  assert.deepEqual(
    calls.map((c) => [c.gea_p1, c.gea_p3]),
    [
      ["202701", 0],
      ["202701", 200],
    ],
  );
  for (const invalid of [
    { failure: true },
    { truncated: true },
    { dataStatus: "partial" },
    { rejectedColumns: ["region_id"] },
    { hasMore: true },
  ]) {
    await assert.rejects(
      () => warningScopeDirectory("region", async () => ({ rows: [], ...invalid })),
      /不完整/,
    );
  }
  await assert.rejects(() => warningScopeDirectory("bad", async () => assert.fail()), /无效/);
});
test("分仓目录取正式仓库编码并沿用分仓库存排除范围", async () => {
  await warningScopeDirectory("branch", async ({ sql, parameters }) => {
    assert.match(sql, /t\.warehouseid AS branch_id/);
    assert.match(sql, /t\.warehouseid NOT IN \('N436', 'Y204', 'A221', 'A170', 'A540'\)/);
    assert.deepEqual(parameters, { gea_p2: 200, gea_p3: 0 });
    return { rows: [] };
  });
});
