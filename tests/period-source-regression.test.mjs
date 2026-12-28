import { tmpdir } from "node:os";
import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { build } from "esbuild";

const compiled = await build({
  entryPoints: ["src/host/business.ts"],
  bundle: true,
  write: false,
  platform: "node",
  format: "cjs",
  packages: "external",
});
const module = { exports: {} };
new Function(
  "require",
  "module",
  "exports",
  Buffer.from(compiled.outputFiles[0].contents).toString(),
)(createRequire(import.meta.url), module, module.exports);
const { Business } = module.exports;

const makeBusiness = () => {
  const business = new Business({
    runtimeDir: tmpdir(),
    geaEnvironments: { production: "https://gea.test", test: "https://test.gea.test" },
    requestTimeoutMs: 1000,
    inputByteBudget: 32000,
    pageSize: 50,
    periodPageSize: 100,
  });
  business.auth = { token: "fixture", tenantId: "0", id: "fixture" };
  return business;
};

test("sales plan startup authorizes current identity reads without an Agent and revokes them on environment change", (t) => {
  const business = makeBusiness();
  t.after(() => business.dispose());
  const scope = business.pageSessionScope();
  const signal = business.salesPlanStartupSignal(scope, "workbench/query", { kind: "periods" });
  assert.equal(business.salesPlanStartupSignal(scope, "workbench/query", { kind: "list" }), signal);
  assert.equal(business.salesPlanStartupSignal(scope, "workflow/config", {}), signal);
  assert.equal(business.salesPlanStartupSignal(scope, "approval/roles", {}), signal);
  assert.throws(
    () => business.salesPlanStartupSignal(scope, "approval/roles", { draft: {} }),
    /GEA_SALES_PLAN_STARTUP_READ_ONLY/,
  );
  for (const kind of [
    "versionSkus",
    "detail",
    "logs",
    "skuQuotes",
    "skuReview",
    "versions",
    "compare",
    "reportList",
    "reportBatch",
  ]) {
    assert.equal(business.salesPlanStartupSignal(scope, "workbench/query", { kind }), signal);
  }
  assert.equal(
    business.salesPlanStartupSignal(scope, "sales-plan/draft", { planId: "p", versionId: "v" }),
    signal,
  );
  for (const draft of [null, {}, false]) {
    assert.throws(
      () => business.salesPlanStartupSignal(scope, "sales-plan/draft", { draft }),
      /GEA_SALES_PLAN_STARTUP_READ_ONLY/,
    );
  }
  for (const endpoint of ["sales-plan/action", "model/advice", "plugin/sql"]) {
    assert.throws(
      () => business.salesPlanStartupSignal(scope, endpoint, { kind: "versionSkus" }),
      /GEA_SALES_PLAN_STARTUP_READ_ONLY/,
    );
  }
  assert.throws(
    () => business.salesPlanStartupSignal(scope, "workbench/query", { kind: "anything" }),
    /GEA_SALES_PLAN_STARTUP_READ_ONLY/,
  );
  assert.throws(
    () => business.salesPlanStartupSignal(scope, "sales-plan/submit", {}),
    /GEA_SALES_PLAN_STARTUP_READ_ONLY/,
  );
  assert.throws(
    () => business.salesPlanStartupSignal("old-scope", "workbench/query", { kind: "list" }),
    /PAGE_IDENTITY_CHANGED/,
  );
  business.selectEnvironment({ environment: "test" });
  assert.equal(signal.aborted, true);
  assert.throws(
    () => business.salesPlanStartupSignal(scope, "workbench/query", { kind: "list" }),
    /LOGIN_REQUIRED/,
  );
});

test("period discovery uses visible plans after the period dependency was removed", async () => {
  const original = globalThis.fetch;
  const requests = [];
  globalThis.fetch = async (input) => {
    const url = new URL(String(input));
    requests.push(url);
    if (url.pathname.endsWith("/periods")) {
      return Response.json(
        { code: "SALES_PLAN_DEPENDENCY_UNAVAILABLE", message: "period storage removed" },
        { status: 503 },
      );
    }
    assert.equal(url.pathname, "/sales-plan/plans");
    const pageNo = Number(url.searchParams.get("pageNo"));
    return Response.json({
      success: true,
      result: {
        records:
          pageNo === 1
            ? [
                {
                  planId: "p-jxs-2026-10-00001",
                  periodId: "17",
                  planTypeCode: "Y",
                  orderType: "M",
                  cust_code: "9223372036854775807",
                },
                {
                  planId: "p-jxs-2026-10-00002",
                  periodId: "20261002",
                  planTypeCode: "DC",
                  orderType: "M",
                  cust_code: JSON.rawJSON("9007199254740993"),
                },
              ]
            : [
                {
                  planId: "p-jxs-2026-09-00003",
                  periodId: "20260901",
                  planTypeCode: "Y",
                  orderType: "M",
                },
              ],
        total: 3,
        current: pageNo,
        size: 2,
        pages: 2,
      },
    });
  };
  const business = makeBusiness();
  try {
    const page = await business.workbenchQuery(
      { kind: "periods", query: { pageNo: 1, pageSize: 100 } },
      new AbortController().signal,
    );
    assert.deepEqual(
      page.records.map(({ periodId, periodMonth, planTypeCode, status }) => ({
        periodId,
        periodMonth,
        planTypeCode,
        status,
      })),
      [
        { periodId: "17", periodMonth: "2026-10", planTypeCode: "Y", status: "UNKNOWN" },
        { periodId: "20261002", periodMonth: "2026-10", planTypeCode: "DC", status: "UNKNOWN" },
        { periodId: "20260901", periodMonth: "2026-09", planTypeCode: "Y", status: "UNKNOWN" },
      ],
    );
    assert.equal(page.total, 3);
    assert.equal(
      requests.some((url) => url.pathname.endsWith("/periods")),
      false,
    );
    assert.deepEqual([...new Set(requests.map((url) => url.pathname))], ["/sales-plan/plans"]);
    assert.deepEqual(
      requests.map((url) => url.searchParams.get("pageNo")),
      ["1", "2"],
    );
  } finally {
    globalThis.fetch = original;
    business.dispose();
  }
});

test("a missing trusted plan month refuses a complete period index instead of dropping visible plans", async (t) => {
  t.mock.method(globalThis, "fetch", async () =>
    Response.json({
      success: true,
      result: {
        records: [
          { planId: "unrecognized-plan", periodId: "17", planTypeCode: "Y", orderType: "M" },
        ],
        total: 1,
        pages: 1,
        current: 1,
        size: 200,
      },
    }),
  );
  const business = makeBusiness();
  t.after(() => business.dispose());
  await assert.rejects(
    business.workbenchQuery({ kind: "periods", query: {} }, new AbortController().signal),
    /GEA_PLAN_MONTH_SOURCE_MISSING/,
  );
});

function visiblePlans(t, records) {
  const business = makeBusiness();
  t.after(() => business.dispose());
  const requests = [];
  t.mock.method(globalThis, "fetch", async (input) => {
    const url = new URL(String(input));
    requests.push(url);
    assert.equal(url.pathname, "/sales-plan/plans");
    const current = Number(url.searchParams.get("pageNo"));
    return Response.json({
      success: true,
      result: {
        records: records.slice((current - 1) * 2, current * 2),
        total: records.length,
        current,
        size: 2,
        pages: Math.ceil(records.length / 2),
      },
    });
  });
  return { business, requests };
}

test("startup reuses only a fresh complete period index under the same identity and roles", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: new Date("2026-11-18T00:00:00Z") });
  const f = visiblePlans(t, [
    { planId: "p-jxs-2026-10-00011", periodId: "17", planTypeCode: "Y", orderType: "M" },
    { planId: "p-jxs-2026-11-00011", periodId: "20261101", planTypeCode: "Y", orderType: "M" },
    { planId: "p-jxs-2026-11-00012", periodId: "20261102", planTypeCode: "DC", orderType: "M" },
  ]);
  const read = (periodIndex, query = {}) =>
    f.business.workbenchQuery(
      { kind: "periods", query: { pageNo: 1, pageSize: 100, ...query } },
      new AbortController().signal,
      { periodIndex },
    );
  const current = await read("reuse");
  assert.equal(f.requests.length, 2);
  assert.equal(current.total, 3);
  assert.deepEqual(await read("reuse"), current);
  assert.equal(f.requests.length, 2);
  assert.equal((await read("reuse", { periodMonth: "2026-10" })).total, 1);
  assert.equal(f.requests.length, 4);
  assert.deepEqual(await read("refresh"), current);
  assert.equal(f.requests.length, 6);
  f.business.auth.roles = [{ code: "fixture-role", name: "Fixture" }];
  assert.deepEqual(await read("reuse"), current);
  assert.equal(f.requests.length, 8);
  t.mock.timers.tick(60_000);
  assert.deepEqual(await read("reuse"), current);
  assert.equal(f.requests.length, 10);
  f.business.selectEnvironment({ environment: "test" });
  await assert.rejects(read("reuse"), /LOGIN_REQUIRED/);
  f.business.auth = { token: "next-fixture", tenantId: "2", id: "next" };
  assert.ok((await read("reuse")).records.every((row) => row.tenantId === "2"));
  assert.equal(f.requests.length, 12);
});

test("monthly and correction tabs discover a shared period regardless of M/Z row order", async (t) => {
  const monthly = {
    planId: "p-jxs-2026-10-00011",
    periodId: "20261001",
    planTypeCode: "Y",
    orderType: "M",
  };
  const correction = { ...monthly, planId: "p-jxs-2026-10-00012", orderType: "Z" };
  for (const records of [
    [monthly, correction],
    [correction, monthly],
  ]) {
    await t.test(records.map((row) => row.orderType).join(","), async (t) => {
      const f = visiblePlans(t, records);
      for (const planType of ["MONTHLY", "CORRECTION"]) {
        const page = await f.business.workbenchQuery(
          { kind: "periods", query: { planType, periodMonth: "2026-10" } },
          new AbortController().signal,
        );
        assert.equal(page.total, 1);
        assert.deepEqual(page.records, [
          {
            periodId: "20261001",
            tenantId: "0",
            periodMonth: "2026-10",
            planType,
            planTypeCode: "Y",
            status: "UNKNOWN",
          },
        ]);
      }
      assert.equal(
        f.requests.every((url) => url.pathname === "/sales-plan/plans"),
        true,
      );
    });
  }
});

test("an M-only month remains discoverable for read-only correction browsing with unknown period status", async (t) => {
  const f = visiblePlans(t, [
    {
      planId: "p-jxs-2026-10-00011",
      periodId: "20261001",
      planTypeCode: "Y",
      orderType: "M",
      status: 5,
    },
  ]);
  const page = await f.business.workbenchQuery(
    { kind: "periods", query: { planType: "CORRECTION", periodMonth: "2026-10" } },
    new AbortController().signal,
  );
  assert.equal(page.total, 1);
  assert.deepEqual(page.records, [
    {
      periodId: "20261001",
      tenantId: "0",
      periodMonth: "2026-10",
      planType: "CORRECTION",
      planTypeCode: "Y",
      status: "UNKNOWN",
    },
  ]);
  assert.equal(f.requests.length, 1);
});

test("untyped period discovery keeps tuple deduplication, month filtering and result pagination", async (t) => {
  const f = visiblePlans(t, [
    {
      planId: "p-jxs-2026-10-00011",
      periodId: "20261001",
      planTypeCode: "Y",
      orderType: "M",
    },
    {
      planId: "p-jxs-2026-10-00012",
      periodId: "20261001",
      planTypeCode: "Y",
      orderType: "Z",
    },
    {
      planId: "p-jxs-2026-10-00013",
      periodId: "20261002",
      planTypeCode: "DC",
      orderType: "M",
    },
    {
      planId: "p-jxs-2026-09-00014",
      periodId: "20260901",
      planTypeCode: "Y",
      orderType: "M",
    },
  ]);
  const all = await f.business.workbenchQuery(
    { kind: "periods", query: {} },
    new AbortController().signal,
  );
  assert.equal(all.total, 3);
  assert.deepEqual(
    all.records.map((row) => row.periodId),
    ["20261001", "20261002", "20260901"],
  );
  const filtered = await f.business.workbenchQuery(
    { kind: "periods", query: { periodMonth: "2026-10", pageNo: 2, pageSize: 1 } },
    new AbortController().signal,
  );
  assert.equal(filtered.total, 2);
  assert.equal(filtered.current, 2);
  assert.equal(filtered.size, 1);
  assert.equal(filtered.pages, 2);
  assert.equal(filtered.records[0].periodId, "20261002");
  assert.equal(filtered.records[0].status, "UNKNOWN");
  assert.deepEqual(
    f.requests.map((url) => url.searchParams.get("pageNo")),
    ["1", "2", "1", "2"],
  );
});

test("a rejected month retires the previous visible page even if a late heartbeat arrives", (t) => {
  const business = makeBusiness();
  t.after(() => business.dispose());
  const session = "session-10000000-0000-4000-8000-000000000001";
  business.setSurface(session, { menu: "gea-proof", title: "销售计划" });
  const send = (sequence, month, count = 1) =>
    business.updateVisibleWorkbenchContext(session, {
      format: "gea-workbench-visible-v1",
      sequence,
      view: "regional-approval",
      scope: { month, planType: "Y", approvalStage: "region", dimension: null },
      visibleRows: Array.from({ length: count }, (_, i) => ({ planId: String(i) })),
      selectedPlanIds: [],
      pagination: { page: 1, pageSize: 20, total: count },
      evidence: {
        source: "gea-user-session",
        completeness: "paged-queue",
        queryState: "success",
        dataVersion: "v1",
      },
    });
  send(1, "2026-10");
  assert.equal(business.workbenchStateSnapshot(session).state.scope.month, "2026-10");
  assert.throws(() => send(2, "2026-11", 101), /INVALID_WORKBENCH_CONTEXT/);
  send(1, "2026-10");
  assert.equal(business.workbenchStateSnapshot(session), undefined);
  assert.equal(JSON.parse(business.visibleWorkbenchContext(session)).coverage, "none");
  send(3, "2026-12");
  business.updateVisibleWorkbenchContext(session, {
    format: "gea-workbench-unavailable-v1",
    sequence: 2,
  });
  assert.equal(business.workbenchStateSnapshot(session).state.scope.month, "2026-12");
  business.updateVisibleWorkbenchContext(session, {
    format: "gea-workbench-unavailable-v1",
    sequence: 4,
  });
  send(3, "2026-12");
  assert.equal(business.workbenchStateSnapshot(session), undefined);
  business.clearVisibleWorkbenchContext(session);
  send(1, "2027-01");
  assert.equal(business.workbenchStateSnapshot(session).state.scope.month, "2027-01");
});

const diagnosticPages = new Set(["gea-proof", "inventory-fc"]);
test("page diagnostics keep the original cause after recovery without logging session data", (t) => {
  const business = makeBusiness();
  t.after(() => business.dispose());
  const now = Date.now();
  const scope = business.pageSessionScope();
  const log = {
    page: "gea-proof",
    id: crypto.randomUUID(),
    startedAt: now,
    trigger: "open",
    steps: [
      {
        stage: "open",
        result: "retry",
        code: "PAGE_AGENT_NOT_READY",
        at: now,
        status: 503,
        delayMs: 545,
      },
    ],
  };
  const recovered = {
    ...log,
    steps: [...log.steps, { stage: "bind", at: now + 555, result: "connected" }],
  };
  const send = (record) => business.recordPageConnection({ scope, record }, diagnosticPages);
  assert.throws(
    () => send({ ...log, page: "session-" + crypto.randomUUID() }),
    /INVALID_CONNECTION/,
  );
  assert.throws(() => send({ ...log, page: "unregistered" }), /INVALID_CONNECTION/);
  send(recovered);
  send(log);
  assert.deepEqual(business.apiLogSnapshot({}).connections, [recovered]);
  assert.equal(business.apiLogSnapshot({}).records.length, 0);
  assert.throws(() => send({ ...log, sessionId: "PRIVATE" }), /INVALID_CONNECTION/);
  assert.throws(
    () => send({ ...log, steps: [{ ...log.steps[0], code: "SECRET_TOKEN" }] }),
    /INVALID_CONNECTION/,
  );
  assert.throws(() => send({ ...log, page: "/?token=private" }), /INVALID_CONNECTION/);
  assert.throws(
    () => business.recordPageConnection({ scope: "previous", record: log }, diagnosticPages),
    /PAGE_IDENTITY_CHANGED/,
  );
  assert.deepEqual(business.apiLogClear({}).connections, []);
  send({ ...log, id: crypto.randomUUID(), startedAt: Date.now() + 1 });
  business.clearLogin();
  business.auth = { token: "changed", tenantId: "2", id: "other" };
  assert.deepEqual(business.apiLogSnapshot({}).connections, []);
  assert.throws(() => send(log), /PAGE_IDENTITY_CHANGED/);
});

test("the connection buffer evicts whole incidents independently from request logs", (t) => {
  const business = makeBusiness();
  t.after(() => business.dispose());
  const scope = business.pageSessionScope();
  const limit = business.apiLogSnapshot({}).connectionLimit;
  assert.equal(limit, 100);
  const at = Date.now();
  for (let i = 0; i <= limit; i++) {
    const record = {
      id: crypto.randomUUID(),
      page: "inventory-fc",
      trigger: "open",
      startedAt: at + i,
      steps: [{ stage: "events", at: at + i, result: "failed", code: "NETWORK_ERROR" }],
    };
    business.recordPageConnection({ scope, record }, diagnosticPages);
  }
  business.recordPageConnection(
    {
      scope,
      record: {
        id: crypto.randomUUID(),
        page: "inventory-fc",
        trigger: "open",
        startedAt: at - 1000,
        steps: [{ stage: "events", at: at - 1000, result: "retry", delayMs: 500, code: "TIMEOUT" }],
      },
    },
    diagnosticPages,
  );
  const { connections, records } = business.apiLogSnapshot({});
  assert.equal(connections.length, limit);
  assert.equal(connections.at(-1).startedAt, at + 1);
  assert.equal(records.length, 0);
});

test("page diagnostics accept safe binding and gateway codes and preserve the outer status", (t) => {
  const business = makeBusiness();
  t.after(() => business.dispose());
  const scope = business.pageSessionScope();
  const now = Date.now();
  for (const code of [
    "PAGE_AGENT_PRESET_NOT_ALLOWED",
    "PAGE_METRIC_CONTEXT_TOO_LARGE",
    "INVALID_PAGE_CONTEXT",
    "GEA_MCP_SESSION_REJECTED",
    "GEA_MCP_SESSION_HTTP_403",
  ]) {
    const record = {
      page: "inventory-apsplan",
      id: crypto.randomUUID(),
      trigger: "manual",
      startedAt: now,
      steps: [{ stage: "open", at: now + 15, result: "failed", code, status: 400 }],
    };
    const send = () => business.recordPageConnection({ scope, record }, new Set([record.page]));
    send();
    assert.deepEqual(
      business.apiLogSnapshot({}).connections.find((row) => row.id === record.id),
      record,
    );
    record.steps[0].code += ": private data";
    assert.throws(send, /INVALID_CONNECTION_RECORD/);
  }
});
