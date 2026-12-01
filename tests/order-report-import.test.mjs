import test from "node:test";
import assert from "node:assert/strict";
import { orderReportWithEdits } from "../src/host/order-report-edits.ts";
import { normalizeOrderImport } from "../src/host/order-report-import.ts";
const identity = {
  tenantId: "0",
  id: "editor",
  reportScope: { key: "order:base:郑州", base: "郑州" },
};
const period = { type: "WEEK", start: "2026-10-19", end: "2026-10-26" };
const batch = {
  schemaVersion: 1,
  batchId: "workbook-20261025",
  period,
  source: { kind: "message", name: "用户复盘" },
  summary: { risk: "原因待核验" },
  unmet: [
    {
      key: "row1",
      base: "郑州",
      source: { sheet: "当前对话", row: 1 },
      dimension: "base",
      entity: "郑州",
      reason: "原因待核验",
      measure: "待制定改善措施",
    },
  ],
};
function database() {
  const rows = new Map();
  let writes = 0;
  return {
    rows,
    get writes() {
      return writes;
    },
    execute: async (sql, p) => {
      if (sql.startsWith("SELECT")) return { rows: rows.has(p.scope) ? [rows.get(p.scope)] : [] };
      writes++;
      rows.set(p.scope, {
        report_data: p.report,
        schema_version: 1,
        version: p.next,
        last_request_id: p.request,
      });
      return { affectedRows: 1 };
    },
  };
}
const invoke = (db, input) => orderReportWithEdits({ period, ...input }, identity, db.execute);
test("report-wide short and long actions retain departments and scope through idempotent saving", async () => {
  const scoped = {
    ...identity,
    reportScope: {
      key: "order:bases:authorized",
      base: "",
      bases: ["华东", "华南", "西南", "遂平", "郑州"],
    },
  };
  const candidate = {
    ...structuredClone(batch),
    summary: {},
    unmet: [],
    short: Array.from({ length: 4 }, (_, i) => ({
      key: `short-${i}`,
      base: "",
      source: { sheet: "当前对话", row: i + 1 },
      direction: "专项压降",
      measure: "跟进明细与压降进度；主导责任部门：销售管理部、省区总",
      issue: "作废及改单",
    })),
    long: Array.from({ length: 3 }, (_, i) => ({
      key: `long-${i}`,
      base: "",
      source: { sheet: "当前对话", row: i + 5 },
      mechanism: "清零管控",
      content: "按月复核；主导部门：销售管理部",
      goal: "治理整单清零重下",
      status: "待核验",
    })),
  };
  const db = database();
  const preview = await orderReportWithEdits(
    { operation: "preview-import", period, batch: candidate },
    scoped,
    db.execute,
  );
  assert.equal(db.writes, 0);
  assert.deepEqual(preview.counts, { summary: 0, unmet: 0, short: 4, long: 3 });
  for (const name of ["short", "long"]) {
    assert.throws(
      () =>
        normalizeOrderImport(
          { ...candidate, [name]: [{ ...candidate[name][0], base: "濮阳" }] },
          period,
          scoped.reportScope,
        ),
      /ORDER_IMPORT_SCOPE_DENIED/,
    );
    assert.throws(
      () =>
        normalizeOrderImport(
          { ...candidate, [name]: [{ ...candidate[name][0], base: undefined }] },
          period,
          scoped.reportScope,
        ),
      /base.*必须填写文本/,
    );
  }
  const request = {
    operation: "commit-import",
    period,
    batch: candidate,
    previewId: preview.previewId,
    expectedVersion: preview.editVersion,
    requestId: "action-import-20261201",
  };
  await assert.rejects(
    orderReportWithEdits(request, identity, db.execute),
    /ORDER_IMPORT_PREVIEW_STALE/,
  );
  const saved = await orderReportWithEdits(request, scoped, db.execute);
  assert.equal(saved.saved, true);
  assert.deepEqual(saved.edits.imports[0].batch.short, candidate.short);
  assert.deepEqual(saved.edits.imports[0].batch.long, candidate.long);
  assert.equal((await orderReportWithEdits(request, scoped, db.execute)).unchanged, true);
  assert.equal(db.writes, 1);
});
test("cross-base item imports bind to the current authorized report scope without inventing a base", async () => {
  const scoped = {
    ...identity,
    reportScope: {
      key: "order:bases:authorized",
      base: "",
      bases: ["华东", "华南", "西南", "遂平", "郑州"],
    },
  };
  const candidate = {
    ...structuredClone(batch),
    summary: {},
    unmet: ["火锅料", "面点", "预制食材", "水饺"].map((entity, index) => ({
      ...batch.unmet[0],
      key: `item-${index}`,
      base: "",
      dimension: "item",
      entity,
    })),
  };
  const db = database();
  const preview = await orderReportWithEdits(
    { operation: "preview-import", period, batch: candidate },
    scoped,
    db.execute,
  );
  assert.equal(preview.canCommit, true);
  assert.equal(preview.scope.key, scoped.reportScope.key);
  assert.equal(preview.counts.unmet, 4);
  assert.ok(preview.batch.unmet.every((row) => row.base === ""));
  assert.equal(db.writes, 0);
  await assert.rejects(
    orderReportWithEdits(
      {
        operation: "commit-import",
        period,
        batch: candidate,
        previewId: preview.previewId,
        expectedVersion: preview.editVersion,
        requestId: "scope-change-request-001",
      },
      identity,
      db.execute,
    ),
    /ORDER_IMPORT_PREVIEW_STALE/,
  );
  assert.equal(db.writes, 0);
  const single = normalizeOrderImport(candidate, period, identity.reportScope);
  assert.equal(single.unmet[0].base, "");
  for (const dimension of ["base", "director"])
    assert.throws(
      () =>
        normalizeOrderImport(
          { ...candidate, unmet: [{ ...candidate.unmet[0], dimension }] },
          period,
          scoped.reportScope,
        ),
      /base.*不能为空/,
    );
  for (const base of ["全国", "濮阳"])
    assert.throws(
      () =>
        normalizeOrderImport(
          { ...candidate, unmet: [{ ...candidate.unmet[0], base }] },
          period,
          scoped.reportScope,
        ),
      /ORDER_IMPORT_SCOPE_DENIED/,
    );
  assert.throws(
    () => normalizeOrderImport(candidate, period, { key: "none", base: "", bases: [] }),
    /ORDER_IMPORT_SCOPE_UNAVAILABLE/,
  );
  assert.throws(
    () =>
      normalizeOrderImport(
        { ...candidate, unmet: [{ ...candidate.unmet[0], base: undefined }] },
        period,
        scoped.reportScope,
      ),
    /base.*必须填写文本/,
  );
});
test("text failures identify the exact field and reason without echoing business content", () => {
  for (const [change, path, reason] of [
    [
      (b) => {
        b.unmet[0].reason = "";
      },
      "unmet[0].reason",
      "不能为空",
    ],
    [
      (b) => {
        b.unmet[0].reason = "缺货".repeat(801);
      },
      "unmet[0].reason",
      "超过 1600 字",
    ],
    [
      (b) => {
        b.unmet[0].measure = "参见 https://example.com/private-report";
      },
      "unmet[0].measure",
      "HTML 或链接",
    ],
    [
      (b) => {
        delete b.unmet[0].measure;
      },
      "unmet[0].measure",
      "必须填写文本",
    ],
    [
      (b) => {
        b.source.name = "<p>复盘</p>";
      },
      "source.name",
      "HTML 或链接",
    ],
  ]) {
    const candidate = structuredClone(batch);
    change(candidate);
    assert.throws(
      () => normalizeOrderImport(candidate, period, identity.reportScope),
      (error) => {
        assert.equal(error.code, "ORDER_IMPORT_TEXT_INVALID");
        assert.ok(error.message.includes(path));
        assert.ok(error.message.includes(reason));
        assert.ok(!error.message.includes("private-report"));
        return true;
      },
    );
  }
});
test("empty optional summary fields are omitted without overwriting manual content or admitting empty batches", async () => {
  const db = database();
  const candidate = {
    ...structuredClone(batch),
    summary: { positive: "", risk: "风险待核验", rhythm: "  " },
  };
  const preview = await invoke(db, { operation: "preview-import", batch: candidate });
  assert.deepEqual(preview.batch.summary, { risk: "风险待核验" });
  assert.equal(preview.counts.summary, 1);
  assert.equal(db.writes, 0);
  assert.throws(
    () =>
      normalizeOrderImport(
        { ...candidate, summary: { positive: " " }, unmet: [] },
        period,
        identity.reportScope,
      ),
    /ORDER_IMPORT_EMPTY/,
  );
  assert.throws(
    () =>
      normalizeOrderImport({ ...candidate, summary: { risk: null } }, period, identity.reportScope),
    /summary.risk.*必须填写文本/,
  );
});
test("weekly report with four short and three long actions can recover the same batch after invalid text", async () => {
  const db = database();
  const candidate = {
    ...structuredClone(batch),
    summary: { positive: "供货持续跟进", risk: "货龄风险待核验", rhythm: "按周复核改善进度" },
    short: Array.from({ length: 4 }, (_, i) => ({
      key: `short-${i}`,
      base: "郑州",
      source: { sheet: "周报", row: i + 1 },
      direction: "缺货跟进",
      measure: "复核排产及发货进度",
      issue: "本周未达成项",
    })),
    long: Array.from({ length: 3 }, (_, i) => ({
      key: `long-${i}`,
      base: "郑州",
      source: { sheet: "周报", row: i + 1 },
      mechanism: "周度复盘",
      content: "复核原因和改善措施",
      goal: "按周跟进",
      status: "待核验",
    })),
  };
  candidate.long[2].status = "";
  await assert.rejects(
    invoke(db, { operation: "preview-import", batch: candidate }),
    /long\[2\]\.status.*不能为空/,
  );
  assert.equal(db.writes, 0);
  candidate.long[2].status = "待核验";
  const preview = await invoke(db, { operation: "preview-import", batch: candidate });
  assert.equal(preview.canCommit, true);
  assert.equal(preview.batch.batchId, candidate.batchId);
  assert.deepEqual(preview.counts, { summary: 3, unmet: 1, short: 4, long: 3 });
  assert.equal(db.writes, 0);
});
test("preview does not write; commit preserves manual edits and same-request retry is idempotent", async () => {
  const db = database();
  await invoke(db, {
    operation: "save-edits",
    expectedVersion: 0,
    requestId: "manual-request-0001",
    report: { edits: { summary: { positive: "人工结论" } } },
  });
  const p = await invoke(db, { operation: "preview-import", batch });
  assert.equal(db.writes, 1);
  assert.equal(p.canCommit, true);
  assert.equal(p.previewId.length, 43);
  assert.match(p.previewId, /^[A-Za-z0-9_-]+$/);
  const request = {
    operation: "commit-import",
    batch,
    previewId: p.previewId,
    expectedVersion: p.editVersion,
    requestId: "import-request-0001",
  };
  const saved = await invoke(db, request);
  assert.equal(saved.saved, true);
  assert.equal(saved.edits.summary.positive, "人工结论");
  assert.equal(saved.edits.imports.length, 1);
  const retry = await invoke(db, request);
  assert.equal(retry.unchanged, true);
  assert.equal(db.writes, 2);
  const loaded = await invoke(db, { operation: "load" });
  assert.equal(loaded.report.edits.imports.length, 1);
  await invoke(db, {
    operation: "save-edits",
    expectedVersion: 2,
    requestId: "manual-request-0002",
    report: { edits: { summary: { positive: "手改" }, imports: [] } },
  });
  assert.equal((await invoke(db, { operation: "load" })).report.edits.imports.length, 1);
});
test("scope, period, unauthorized fields, stale preview and examples cannot publish", async () => {
  const db = database();
  for (const bad of [
    { ...batch, period: { ...period, start: "2026-10-01" } },
    { ...batch, unmet: [{ ...batch.unmet[0], base: "华东" }] },
    { ...batch, metrics: { value: 2.3 } },
  ])
    await assert.rejects(invoke(db, { operation: "preview-import", batch: bad }), /ORDER_IMPORT/);
  const p = await invoke(db, { operation: "preview-import", batch });
  await assert.rejects(
    invoke(db, {
      operation: "commit-import",
      batch,
      previewId: "stale",
      expectedVersion: 0,
      requestId: "import-request-0002",
    }),
    /PREVIEW_STALE/,
  );
  await assert.rejects(
    invoke(db, {
      operation: "commit-import",
      batch: { ...batch, source: { kind: "example", name: "示例" } },
      previewId: p.previewId,
      expectedVersion: 0,
      requestId: "import-request-0002",
    }),
    /NOT_PUBLISHABLE/,
  );
  assert.equal(db.writes, 0);
});
test("same content deduplicates and changed logical batch retains history", async () => {
  const db = database();
  for (const [index, content] of ["原因待核验", "原因待核验", "已核实的原因"].entries()) {
    const b = { ...batch, summary: { risk: content } };
    const p = await invoke(db, { operation: "preview-import", batch: b });
    const saved = await invoke(db, {
      operation: "commit-import",
      batch: b,
      previewId: p.previewId,
      expectedVersion: p.editVersion,
      requestId: "import-request-000" + index,
    });
    assert.equal(saved.edits.imports.length, index === 2 ? 2 : 1);
  }
  assert.equal(db.writes, 2);
});
test("unconfirmed database write never yields success", async () => {
  const db = database();
  const p = await invoke(db, { operation: "preview-import", batch });
  await assert.rejects(
    orderReportWithEdits(
      {
        operation: "commit-import",
        period,
        batch,
        previewId: p.previewId,
        expectedVersion: 0,
        requestId: "import-request-failed",
      },
      identity,
      async (sql, params) =>
        sql.startsWith("SELECT") ? db.execute(sql, params) : { affectedRows: 0 },
    ),
    /ORDER_REPORT/,
  );
});
