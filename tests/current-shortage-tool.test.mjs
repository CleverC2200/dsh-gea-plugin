import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import {
  registerCurrentShortageTool,
  currentShortageResult,
} from "../src/host/current-shortage-tool.ts";
import { allowedTools, PROFILES } from "../src/host/prompt-policy.ts";
import { currentShortageRankingResult } from "../src/host/current-shortage-ranking.ts";
const definitions = [
  ["aqkc", "base-safety-stock"],
  ["fc", "branch-inventory"],
  ["qll", "full-chain-inventory"],
  ["apsplan", "aps"],
];
const columns = [
  "snapshot_date",
  "location_type",
  "demand",
  "allocated",
  "remaining",
  "available",
  "shortage",
  "invalid",
];
const row = {
  snapshot_date: "2026-10-22",
  location_type: "基地",
  demand: "10",
  allocated: "2",
  remaining: "8",
  available: "3",
  shortage: "5",
  invalid: 0,
};
const rankingColumns = [
  ...columns,
  "sku",
  "material_name",
  "scope_invalid",
  "scope_shortage",
  "snapshot_count",
  "page_scope_total",
  "page_row_present",
];
const ranked = (sku, shortage) => ({
  ...row,
  sku,
  material_name: sku,
  shortage,
  scope_invalid: 0,
  scope_shortage: 20,
  snapshot_count: 1,
  page_scope_total: 2,
  page_row_present: 1,
});
const summarySnapshot = {
  rows: [
    {
      batch_id: "B1",
      business_date: "2026-10-22",
      stock_date: "2026-10-22",
      target_month: "2026-10-01",
      default_inventory_version: "月初",
      plan_scope_locked: 0,
    },
  ],
  returnedColumns: [
    "batch_id",
    "business_date",
    "stock_date",
    "target_month",
    "default_inventory_version",
    "plan_scope_locked",
  ],
  rejectedColumns: [],
};
test("base summary, locations, detail and SKU ranking use one authorized daily batch", async () => {
  const config = JSON.parse(
    await readFile("../dsh-agent-workbench/business/inventory-aqkc/sql.config.json", "utf8"),
  );
  for (const view of ["summary", "locations", "detail", "sku-ranking"]) {
    const id = "current-shortage." + view;
    const fields = config.queries[id].resultColumns;
    const f = fixture("aqkc", async (request) =>
      request.sql.includes("AS batch_id")
        ? summarySnapshot
        : {
            rows: [
              {
                ...row,
                sku: "S1",
                material_name: "商品",
                category: "汤圆",
                material_group: "商品组",
                location_code: "郑州",
                location_name: "郑州",
                base: "郑州",
                warehouse_code: null,
                page_scope_total: 1,
                page_row_present: 1,
                scope_invalid: 0,
                scope_shortage: 5,
                snapshot_count: 1,
              },
            ],
            returnedColumns: fields,
            rejectedColumns: [],
          },
    );
    const result = JSON.parse(await f.call({ view, base: "郑州" }));
    assert.equal(result.success, undefined, JSON.stringify(result));
    assert.equal(result.rows[0].shortage, "5");
    assert.ok(
      f.calls[0].request.sql ===
        config.queries[config.dailySummary.bundle.bootstrapQueryId].request.sql,
      "daily batch must be selected first",
    );
    assert.ok(
      f.calls.at(-1).request.sql === config.queries["snapshot." + id].request.sql,
      view + " must read the selected daily batch",
    );
    assert.equal(f.calls.at(-1).request.parameters.gea_p90001, "B1");
    assert.ok(f.calls.every((c) => !c.request.sql.includes("FROM agents_scm_execute_detail_d")));
  }
});
test("SKU ranking returns distinct positive SKU counts and same-scope page shares", async () => {
  const f = fixture("aqkc", async (request) =>
    request.sql.includes("AS batch_id")
      ? summarySnapshot
      : {
          rows: [ranked("S1", 12), ranked("S2", 8)],
          returnedColumns: rankingColumns,
          rejectedColumns: [],
        },
  );
  const result = JSON.parse(await f.call({ view: "sku-ranking", base: "郑州" }));
  assert.equal(result.shortageSkuCount, 2);
  assert.equal(result.totalShortage, "20");
  assert.equal(result.pageShortage, "20");
  assert.equal(result.pageSharePercent, "100.00");
  assert.deepEqual(
    result.rows.map((r) => r.rank),
    [1, 2],
  );
  assert.equal(result.coverage, "cross-base-sku-ranking-page");
  assert.equal(f.calls.length, 2);
  const request = f.calls.at(-1).request;
  assert.equal(request.parameters.gea_p1, "郑州");
  assert.equal(request.parameters.gea_p4, 10);
  assert.equal(request.parameters.gea_p90001, "B1");
  assert.match(request.sql, /GROUP BY f\.sku/);
  assert.match(request.sql, /agents_inv_order_summary_day/);
  assert.ok(!request.sql.includes("GROUP BY f.base"));
});
test("base shortage views never fall back to raw orders after missing or denied snapshot", async () => {
  for (const view of ["summary", "locations", "detail", "sku-ranking"]) {
    for (const response of [
      {
        rows: [],
        returnedColumns: summarySnapshot.returnedColumns,
        rejectedColumns: [],
      },
      {
        success: false,
        errorCode: "AI_GATEWAY_DATA_PERMISSION_DENIED",
        message: "denied",
        failure: { reasonCode: "ROW_SCOPE_DENIED" },
      },
    ]) {
      const f = fixture("aqkc", async () => response);
      const result = JSON.parse(await f.call({ view }));
      assert.equal(result.success, false);
      assert.equal(f.calls.length, 1);
    }
  }
});
test("SKU ranking rejects duplicates, zero rows, missing permissions and mixed scope totals", () => {
  const good = [ranked("S1", 12), ranked("S2", 8)];
  for (const rows of [
    [good[0], { ...good[1], sku: "S1" }],
    [good[0]],
    [good[0], { ...good[1], shortage: 0 }],
    [good[0], { ...good[1], scope_shortage: 21 }],
    good.map((r) => ({ ...r, scope_invalid: 1 })),
    good.map((r) => ({ ...r, snapshot_count: 2 })),
    [...good].reverse(),
  ])
    assert.throws(
      () => currentShortageRankingResult({ rows, returnedColumns: rankingColumns }, 1),
      /CURRENT_SHORTAGE_/,
    );
  assert.throws(
    () => currentShortageRankingResult({ rows: good, returnedColumns: rankingColumns.slice(1) }, 1),
    /INCOMPLETE/,
  );
  assert.throws(
    () =>
      currentShortageRankingResult(
        {
          rows: good,
          returnedColumns: rankingColumns,
          rejectedColumns: ["material_name"],
        },
        1,
      ),
    /INCOMPLETE/,
  );
  const denied = {
    success: false,
    failure: { reasonCode: "ROW_SCOPE_DENIED" },
  };
  assert.deepEqual(currentShortageRankingResult(denied, 1), denied);
});
test("SKU ranking supports a verified empty scope and never borrows another Agent resource", async () => {
  const empty = {
    ...ranked("S1", 0),
    sku: null,
    page_scope_total: 0,
    scope_shortage: 0,
    page_row_present: null,
  };
  const result = currentShortageRankingResult(
    { rows: [empty], returnedColumns: rankingColumns },
    1,
  );
  assert.equal(result.shortageSkuCount, 0);
  assert.deepEqual(result.rows, []);
  assert.equal(result.pageSharePercent, null);
  const f = fixture("fc");
  await assert.rejects(f.call({ view: "sku-ranking" }), /BASE_ONLY/);
  assert.equal(f.calls.length, 0);
});
function fixture(
  agent = "aqkc",
  execute = async (request) =>
    request.sql.includes("AS batch_id")
      ? summarySnapshot
      : {
          rows: [row],
          returnedColumns: columns,
          rejectedColumns: [],
        },
) {
  let tool,
    preset = "gea-html-inventory-" + agent,
    enabled = true;
  const calls = [],
    listeners = new Set(),
    identity = new AbortController(),
    source = new AbortController(),
    coreAgent = { id: "current-session" };
  const ctx = {
    effect: (fn) => fn(),
    tools: {
      register: (value) => {
        tool = value;
        return () => {};
      },
    },
    agents: { get: () => coreAgent },
    agentPresets: { presetForSession: () => preset },
    sessionProjections: { stateOf: () => preset },
    agentResources: {
      cubeSource: (id) =>
        enabled && id === "auto-negotiation"
          ? { consumerCode: "workbench", signal: source.signal }
          : undefined,
      list: async () => [{ id: preset, kind: "prompt", installed: true, enabled }],
      watch: (listener) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
    },
  };
  const business = {
    status: () => ({ authenticated: true }),
    config: { requestTimeoutMs: 1000, analysisAgentCode: "sales_forecast" },
    identitySignal: () => identity.signal,
    pluginSql: async (request, signal, configured) => {
      calls.push({ request, signal, configured });
      return execute(request, signal);
    },
    moduleMcp: async () => {
      throw Error("Cube must not be used");
    },
  };
  const packages = definitions.map(([id, consumer]) => ({
    directory: resolve("../dsh-agent-workbench/business/inventory-" + id),
    manifest: {
      id: "inventory-" + id,
      sqlConfig: "sql.config.json",
      gea: { consumerCode: consumer },
    },
  }));
  registerCurrentShortageTool(ctx, business, packages);
  return {
    call: (args) =>
      tool.execute(args, {
        agent: coreAgent,
        signal: new AbortController().signal,
      }),
    calls,
    identity,
    setEnabled: (value) => {
      enabled = value;
      for (const listener of listeners) listener();
    },
    disable: () => {
      enabled = false;
      source.abort();
      for (const listener of listeners) listener();
    },
    replace: () => {
      for (const listener of listeners) listener();
    },
    listeners,
    switchTo: (value) => (preset = value),
  };
}
test("orchestration selects the explicit fixed location scope without borrowing its Consumer", async () => {
  const f = fixture();
  f.switchTo("auto-negotiation");
  for (const [locationType, agent] of [
    ["基地", "aqkc"],
    ["分仓", "fc"],
  ]) {
    const result = JSON.parse(await f.call({ locationType, view: "summary" }));
    const config = JSON.parse(
      await readFile(
        "../dsh-agent-workbench/business/inventory-" + agent + "/sql.config.json",
        "utf8",
      ),
    );
    assert.equal(result.rows[0].shortage, "5");
    assert.equal(f.calls.at(-1).request.consumerCode, "workbench");
    assert.equal(
      f.calls.at(-1).request.sql,
      config.queries[(agent === "aqkc" ? "snapshot." : "") + "current-shortage.summary"].request
        .sql,
    );
  }
  await assert.rejects(f.call({}), /LOCATION_TYPE_REQUIRED/);
  f.disable();
  const count = f.calls.length;
  await assert.rejects(f.call({ locationType: "分仓" }), /GEA_|abort/i);
  assert.equal(f.calls.length, count);
});
test("four Session profiles reuse their installed page SQL without a page or Cube", async () => {
  for (const [agent, consumer] of definitions) {
    const f = fixture(agent),
      result = JSON.parse(await f.call({ base: "郑州" }));
    assert.equal(result.rows[0].shortage, "5");
    assert.equal(result.unit, "箱");
    assert.equal(result.coverage, "complete-scope-summary");
    assert.equal(f.calls.length, agent === "aqkc" ? 2 : 1);
    assert.equal(f.calls.at(-1).request.consumerCode, consumer);
    assert.equal(f.calls.at(-1).request.parameters.gea_p1, "郑州");
    assert.equal(f.calls.at(-1).configured, true);
    const config = JSON.parse(
      await readFile(
        "../dsh-agent-workbench/business/inventory-" + agent + "/sql.config.json",
        "utf8",
      ),
    );
    assert.equal(
      f.calls.at(-1).request.sql,
      config.queries[(agent === "aqkc" ? "snapshot." : "") + "current-shortage.summary"].request
        .sql,
    );
    assert.ok(allowedTools(PROFILES["gea-html-inventory-" + agent]).has("gea_current_shortage"));
  }
  assert.equal(allowedTools(PROFILES["gea-readonly"]).has("gea_current_shortage"), false);
});
test("branch ranking and a follow-up SKU page reuse one Session with explicit warehouse codes", async () => {
  const config = JSON.parse(
    await readFile("../dsh-agent-workbench/business/inventory-fc/sql.config.json", "utf8"),
  );
  const locations = [
    {
      ...row,
      location_type: "分仓",
      location_code: "W2",
      location_name: "乙分仓",
      base: "郑州",
      warehouse_code: "W2",
      shortage: 3,
    },
    {
      ...row,
      location_type: "分仓",
      location_code: "W1",
      location_name: "甲分仓",
      base: "郑州",
      warehouse_code: "W1",
      shortage: 8,
    },
  ];
  const locationColumns = config.queries["current-shortage.locations"].resultColumns;
  const detailColumns = config.queries["current-shortage.detail"].resultColumns;
  const f = fixture("fc", async (request) =>
    request.sql === config.queries["current-shortage.locations"].request.sql
      ? {
          rows: locations.map((row) => ({
            ...row,
            page_scope_total: 2,
            page_row_present: 1,
          })),
          returnedColumns: locationColumns,
          rejectedColumns: [],
          hasMorePages: false,
          totalRowCount: 2,
        }
      : {
          rows: [
            {
              ...locations[1],
              sku: "S1",
              page_scope_total: 1,
              page_row_present: 1,
            },
          ],
          returnedColumns: detailColumns,
          rejectedColumns: [],
        },
  );
  const ranking = JSON.parse(await f.call({ view: "locations" }));
  assert.ok(f.calls.length, JSON.stringify(ranking));
  assert.equal(f.calls[0].request.sql, config.queries["current-shortage.locations"].request.sql);
  assert.equal(f.calls.at(-1).request.parameters.gea_p49901, 50);
  assert.equal(f.calls.at(-1).request.parameters.gea_p49902, 0);
  assert.equal(ranking.coverage, "complete-location-ranking");
  assert.deepEqual(
    ranking.rows.map((r) => r.location_code),
    ["W1", "W2"],
  );
  const detail = JSON.parse(
    await f.call({
      view: "detail",
      warehouseCode: ranking.rows[0].location_code,
    }),
  );
  assert.equal(detail.rows[0].sku, "S1");
  assert.equal(f.calls[1].request.parameters.gea_p2, "W1");
  assert.ok(f.calls.every((c) => c.request.consumerCode === "branch-inventory"));
});
test("paginated branch rankings collect every location and reject an incomplete later page", async (t) => {
  const config = JSON.parse(
    await readFile("../dsh-agent-workbench/business/inventory-fc/sql.config.json", "utf8"),
  );
  const query = config.queries["current-shortage.locations"];
  if (!query.pagination) return t.skip("installed peer uses the earlier unpaged contract");
  const offsetKey = Object.entries(query.parameterSpec).find(
    ([, spec]) => spec.name === "offset",
  )[0];
  const locations = Array.from({ length: 51 }, (_, i) => ({
    ...row,
    location_type: "分仓",
    location_code: `W${i}`,
    location_name: `分仓${i}`,
    warehouse_code: `W${i}`,
    base: "郑州",
    shortage: i,
    page_scope_total: 51,
    page_row_present: 1,
  }));
  const run = (truncate) =>
    fixture("fc", async (request) => {
      const offset = request.parameters[offsetKey];
      return {
        rows: truncate && offset > 0 ? [] : locations.slice(offset, offset + 50),
        returnedColumns: query.resultColumns,
        rejectedColumns: [],
      };
    });
  const complete = run(false);
  const ranking = JSON.parse(await complete.call({ view: "locations" }));
  assert.equal(ranking.coverage, "complete-location-ranking");
  assert.equal(ranking.rows.length, 51);
  assert.equal(ranking.rows[0].location_code, "W50");
  assert.deepEqual(
    complete.calls.map((c) => c.request.parameters[offsetKey]),
    [0, 50],
  );
  const incomplete = JSON.parse(await run(true).call({ view: "locations" }));
  assert.equal(incomplete.success, false);
  assert.equal(incomplete.coverage, undefined);
});
test("location ranking uses the installed pagination contract for each profile", async () => {
  for (const [agent] of definitions) {
    const config = JSON.parse(
      await readFile(`../dsh-agent-workbench/business/inventory-${agent}/sql.config.json`, "utf8"),
    );
    const query = config.queries["current-shortage.locations"];
    const f = fixture(agent, async (request) =>
      request.sql.includes("AS batch_id")
        ? summarySnapshot
        : {
            rows: query.pagination?.atomicQuery
              ? [
                  {
                    ...Object.fromEntries(query.resultColumns.map((key) => [key, null])),
                    page_scope_total: 0,
                    page_row_present: null,
                  },
                ]
              : [],
            returnedColumns: query.resultColumns,
            rejectedColumns: [],
          },
    );
    const result = JSON.parse(
      await f.call({
        view: "locations",
        ...(agent === "aqkc" ? { base: "郑州" } : {}),
      }),
    );
    assert.equal(
      result.coverage,
      "complete-location-ranking",
      JSON.stringify({ agent, result, pagination: query.pagination }),
    );
    assert.equal(
      f.calls.at(-1).request.parameters.gea_p49901,
      agent === "apsplan" ? undefined : 50,
    );
    assert.equal(f.calls.at(-1).request.parameters.gea_p49902, agent === "apsplan" ? undefined : 0);
  }
});
test("a truncated location collection cannot claim a complete ranking", () => {
  assert.throws(
    () =>
      currentShortageResult(
        { rows: [row], returnedColumns: columns, hasMorePages: true },
        "locations",
        1,
      ),
    /CURRENT_SHORTAGE_INCOMPLETE/,
  );
});
test("a GEA authorization failure is preserved once with no fallback or zero", async () => {
  const f = fixture("aqkc", async () => {
    const { GeaSqlError } = await import("../src/html-sql.ts");
    throw Object.assign(new GeaSqlError("ROW_SCOPE_DENIED", "denied"), {
      failure: { reasonCode: "ROW_SCOPE_DENIED", stage: "AUTHORIZE" },
    });
  });
  const result = JSON.parse(await f.call({ base: "郑州" }));
  assert.equal(result.success, false);
  assert.equal(result.failure.reasonCode, "ROW_SCOPE_DENIED");
  assert.equal(result.rows, undefined);
  assert.equal(f.calls.length, 1);
});
test("disabled, changed and unrelated identities cannot execute or receive data", async () => {
  const disabled = fixture();
  disabled.disable();
  await assert.rejects(disabled.call({}), /GEA_AGENT_RESOURCE_DISABLED/);
  assert.equal(disabled.calls.length, 0);
  const unrelated = fixture();
  unrelated.switchTo("gea-readonly");
  await assert.rejects(unrelated.call({}), /GEA_CURRENT_SHORTAGE_NOT_AVAILABLE/);
  assert.equal(unrelated.calls.length, 0);
  let f;
  f = fixture("aqkc", async () => {
    f.switchTo("gea-html-inventory-fc");
    return { rows: [row], returnedColumns: columns };
  });
  await assert.rejects(f.call({}), /GEA_BUSINESS_IDENTITY_CHANGED/);
  let aborted;
  aborted = fixture("aqkc", async () => {
    aborted.identity.abort();
    return { rows: [row], returnedColumns: columns };
  });
  await assert.rejects(aborted.call({}), { name: "AbortError" });
});
for (const change of ["disable and re-enable", "replace with the same ID"]) {
  test(`a pending query cannot survive resource ${change}`, async () => {
    const started = Promise.withResolvers();
    const held = Promise.withResolvers();
    let signal;
    let first = true;
    const f = fixture("aqkc", async (_request, activeSignal) => {
      signal = activeSignal;
      if (first) {
        first = false;
        started.resolve();
        await held.promise;
      }
      return _request.sql.includes("AS batch_id")
        ? summarySnapshot
        : { rows: [row], returnedColumns: columns };
    });
    const pending = assert.rejects(f.call({}), { name: "AbortError" });
    await started.promise;
    if (change === "disable and re-enable") {
      f.setEnabled(false);
      f.setEnabled(true);
    } else {
      f.replace();
    }
    assert.equal(signal.aborted, true);
    held.resolve();
    await pending;
    assert.equal(f.listeners.size, 0);
    assert.equal(JSON.parse(await f.call({})).rows[0].shortage, "5");
    assert.equal(f.listeners.size, 0);
  });
}

test("missing fields, invalid rows and partial pages cannot become zero shortage", () => {
  for (const r of [
    { ...row, invalid: 1 },
    { ...row, shortage: null },
    { ...row, invalid: null },
  ])
    assert.throws(
      () => currentShortageResult({ rows: [r], returnedColumns: columns }, false, 1),
      /CURRENT_SHORTAGE_INCOMPLETE/,
    );
  assert.throws(
    () => currentShortageResult({ rows: [row], returnedColumns: columns.slice(1) }, false, 1),
    /CURRENT_SHORTAGE_INCOMPLETE/,
  );
  const detailColumns = [
    ...columns,
    "location_code",
    "location_name",
    "sku",
    "page_scope_total",
    "page_row_present",
  ];
  const detail = {
    ...row,
    location_code: "郑州",
    location_name: "郑州",
    sku: "S1",
    page_scope_total: 11,
    page_row_present: 1,
  };
  assert.throws(
    () => currentShortageResult({ rows: [detail], returnedColumns: detailColumns }, true, 1),
    /CURRENT_SHORTAGE_PAGE_INCOMPLETE/,
  );
  assert.equal(
    currentShortageResult({ rows: [detail], returnedColumns: detailColumns }, true, 2).hasMorePages,
    false,
  );
  assert.equal(
    currentShortageResult({ rows: [{ ...row, shortage: 0 }], returnedColumns: columns }, false, 1)
      .rows[0].shortage,
    0,
  );
});

const categoriesArgs = { locationType: "基地", view: "base-categories" };
const locationPage = (rows) => ({
  rows,
  returnedColumns: [...columns, "base", "location_code"],
  rejectedColumns: [],
});
const categoryPage = (rows) => ({
  rows,
  returnedColumns: [...columns, "base", "category"],
  rejectedColumns: [],
});

test("APS 只隔离异常品类，保留同品类待映射上限并按授权基地分开核实", async () => {
  const ok = { ...row, base: "华东", category: "汤圆" };
  const unknown = { ...ok, location_type: "待映射", invalid: 1, available: null, shortage: null };
  const bad = { ...ok, category: "饺子", invalid: 1, shortage: null };
  const other = { ...ok, base: "华南" };
  const all = [ok, unknown, bad, other];
  const f = fixture("apsplan", async (request) => {
    if (!request.parameters.gea_p1) return locationPage(all);
    return categoryPage(all.filter((r) => r.base === request.parameters.gea_p1));
  });
  const result = JSON.parse(await f.call(categoriesArgs));
  assert.equal(result.unit, "件");
  assert.equal(result.partial, true);
  assert.equal(result.skipped.length, 1);
  assert.equal(result.skipped[0].category, "饺子");
  assert.deepEqual(result.rows, [
    { base: "华东", category: "汤圆", shortage: 5, unmappedRemaining: 8 },
    { base: "华南", category: "汤圆", shortage: 5, unmappedRemaining: 0 },
  ]);
  assert.equal(f.calls.length, 3);
  assert.ok(f.calls.every((c) => c.request.consumerCode === "aps" && c.configured));
});

test("跨快照、汇总冲突只隔离对应基地，拒绝权限变化、列裁剪及分页不完整", async () => {
  const ok = { ...row, base: "华东", category: "汤圆" };
  const other = { ...ok, base: "华南" };
  for (const change of [{ snapshot_date: "2026-10-23" }, { remaining: 9 }]) {
    const f = fixture("apsplan", async ({ parameters: { gea_p1 } }) =>
      gea_p1
        ? categoryPage([gea_p1 === ok.base ? ok : { ...other, ...change }])
        : locationPage([ok, other]),
    );
    const result = JSON.parse(await f.call(categoriesArgs));
    assert.deepEqual(
      result.rows.map((r) => r.base),
      ["华东"],
    );
    assert.equal(result.skipped[0].base, "华南");
  }
  for (const change of [
    { hasMore: true },
    { rejectedColumns: ["shortage"] },
    { truncated: true },
    { totalRowCount: 3 },
  ]) {
    const f = fixture("apsplan", async () => ({ ...locationPage([ok]), ...change }));
    await assert.rejects(f.call(categoriesArgs), /CURRENT_SHORTAGE_INCOMPLETE/);
  }
  const denied = fixture("apsplan", async () => ({ success: false, errorCode: "DENIED" }));
  assert.equal(JSON.parse(await denied.call(categoriesArgs)).errorCode, "DENIED");
  const f = fixture("apsplan", async () => {
    f.switchTo("gea-readonly");
    return locationPage([ok]);
  });
  await assert.rejects(f.call(categoriesArgs));
  assert.equal(f.calls.length, 1);
  for (const agent of ["aqkc", "fc", "qll"]) {
    const wrong = fixture(agent);
    await assert.rejects(wrong.call(categoriesArgs), /CURRENT_SHORTAGE_APS_SCOPE_REQUIRED/);
    assert.equal(wrong.calls.length, 0);
  }
  await assert.rejects(
    fixture("apsplan").call({ ...categoriesArgs, sku: "1" }),
    /CURRENT_SHORTAGE_APS_SCOPE_REQUIRED/,
  );
});

test("已核实范围内单个基地分页不完整不影响其他基地", async () => {
  const ok = { ...row, base: "华东", category: "汤圆" };
  const f = fixture("apsplan", async ({ parameters: { gea_p1: base } }) => {
    if (!base) return locationPage([ok, { ...ok, base: "华南" }]);
    return { ...categoryPage([{ ...ok, base }]), hasMore: base === "华南" };
  });
  const result = JSON.parse(await f.call(categoriesArgs));
  assert.deepEqual(
    result.rows.map((r) => r.base),
    ["华东"],
  );
  assert.equal(result.skipped[0].base, "华南");
  assert.equal(result.partial, true);
});
