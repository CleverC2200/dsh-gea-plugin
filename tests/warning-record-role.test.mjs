import assert from "node:assert/strict";
import test from "node:test";
import { brotliCompressSync, constants, gzipSync } from "node:zlib";
import { warningStorage } from "../src/host/warning-storage.ts";
import { decodeWarningRecord, encodeWarningRecord } from "../src/host/warning-record.ts";

const table = "detection_runs";
const gzip = "warningDetailsGzipV1";
const brotli = "warningRoleBrotliV1";
const owner = { id: "mock", key: "mock", name: "本地测试" };
const base = {
  id: "run-01",
  taskId: "t",
  kind: "role",
  runKey: "r1",
  status: "成功",
  at: "2026-12-31T01:18:00Z",
};
const encode = (r) => JSON.parse(encodeWarningRecord(table, r, JSON.stringify));
const decode = (r) => decodeWarningRecord(table, r);
const base64 = (value) =>
  brotliCompressSync(value, { params: { [constants.BROTLI_PARAM_QUALITY]: 1 } }).toString("base64");

function sample() {
  let seed = 20261231;
  const value = () => {
    seed = (seed * 16807) % 2147483647;
    return (seed / 2147483647) * 100;
  };
  const metrics = Array.from({ length: 38 }, (_, i) => ({
    metricId: "core-v0.6-row-" + i,
    metricName: "计划达成率" + i,
    dimensions: ["品类", "基地"],
    scope: { 品类: "全部", 基地: "全部" },
    labels: { 品类: "全部", 基地: "全部" },
    unit: "%",
    ruleVersion: "v0.6-role-20261231",
  }));
  const roleResult = {
    period: "2026-12",
    executionTime: base.at,
    metrics: metrics.map((metric, i) => ({
      ...metric,
      queryRef: String(value()),
      triggerRule: "大于 95% 健康，小于 90% 严重，其他预警",
      objects: Array.from({ length: i < 30 ? 11 : 10 }, (_, j) => {
        const category = "品类" + (j % 3),
          plant = "基地" + Math.floor(j / 3);
        return {
          objectType: "品类*基地",
          objectId: encodeURIComponent(category) + "|" + encodeURIComponent(plant),
          objectName: category + " / " + plant,
          dimensionIds: { 品类: category, 基地: plant },
          level: "严重",
          actualValue: value(),
          previousValue: value(),
          change: "持续异常",
          unit: "%",
          targetOperator: ">",
          targetValue: 95,
          dataDate: "2026-12-30",
          analysis: null,
          missingReason: null,
          firstTriggeredAt: "2026-12-29T10:30:00+08:00",
        };
      }),
    })),
  };
  return {
    ...base,
    metrics,
    roleResult,
    context: { scope: "品类*基地", description: "按指标库逐项检测" },
    delivery: { id: "delivery-1", status: "待发送" },
  };
}

test("38项410组含本期、上期、认领卡片和回执，按旧载荷比对且完整读回", async () => {
  const task = { id: "t", metric: "计划达成率", scope: "品类", kind: "role", owner, enabled: true };
  const run = sample();
  assert.equal(run.roleResult.metrics.flatMap((m) => m.objects).length, 410);
  let payload;
  const execute = async (statement, params) => {
    if (statement.startsWith("SELECT")) {
      const taskRow = { id: task.id, payload: JSON.stringify(task) };
      const records = statement.includes("FROM detection_tasks")
        ? [taskRow]
        : statement.includes("FROM detection_runs") && payload
          ? [{ id: run.id, payload }]
          : [];
      return { success: true, result: { records } };
    }
    assert.ok(Buffer.byteLength(JSON.stringify(params)) <= 65536);
    if (payload) assert.deepEqual(JSON.parse(params.gea_p199), JSON.parse(payload));
    payload = params.gea_p7;
    const row = JSON.parse(payload);
    assert.ok(row[brotli]);
    assert.equal(row[gzip], undefined);
    for (const key of ["roleResult", "metrics", "delivery", "context"])
      assert.ok(!Object.hasOwn(row, key));
    for (const key of ["kind", "id", "taskId", "status", "runKey", "at"])
      assert.equal(row[key], run[key]);
    return { success: true, result: { affectedRows: 1 } };
  };
  const load = () => warningStorage(owner, { operation: "load" }, execute);
  let { revision } = await load();
  const sent = { status: "已发送", sentAt: base.at, messageId: "om_local" };
  const card = {
    elements: Array.from({ length: 30 }, (_, i) => ({
      tag: "div",
      text: { tag: "plain_text", content: "指标 " + i + " 的预警明细及趋势变化。".repeat(4) },
    })),
  };
  for (const change of [
    {},
    { status: "发送中，待核实", attemptedAt: base.at, card },
    { ...sent, attempts: [{ ...sent, submitted: true, at: base.at }] },
  ]) {
    Object.assign(run.delivery, change);
    const state = { tasks: [task], runs: [run], events: [] };
    const saved = await warningStorage(
      owner,
      { operation: "save", state, expectedRevision: revision },
      execute,
    );
    const loaded = await load();
    assert.deepEqual(loaded, { ...state, revision: saved.revision });
    revision = loaded.revision;
  }
});

test("普通记录、原五项小型角色任务及历史 gzip 完整兼容，超大卡片才启用新格式", () => {
  const legacy = {
    ...base,
    metrics: [{ metricId: "m" }],
    roleResult: { description: "详情".repeat(9000) },
    delivery: { id: "legacy", status: "待发送" },
  };
  const row = encode(legacy);
  assert.ok(row[gzip]);
  assert.deepEqual(row.metrics, legacy.metrics);
  assert.deepEqual(decode(row), legacy);
  const oversized = {
    ...legacy,
    delivery: { ...legacy.delivery, card: { text: "详情".repeat(5000) } },
  };
  assert.ok(encode(oversized)[brotli]);
  assert.deepEqual(decode(encode(oversized)), oversized);
  const metric = { ...base, kind: "metric", response: { text: "说明".repeat(6000) } };
  assert.ok(encode(metric)[gzip]);
  assert.deepEqual(decode(encode(metric)), metric);
  assert.deepEqual(encode(base), base);
  assert.equal(decode(base), base);
});

test("拒绝跨表、混合格式、伪造归属状态及头部同名字段", () => {
  const row = { ...base, [brotli]: base64('{"delivery":{"id":"d"}}') };
  assert.throws(() => decodeWarningRecord("warning_events", row), /INVALID/);
  assert.throws(() => decode({ ...row, kind: "metric" }), /INVALID/);
  assert.throws(() => decode({ ...row, delivery: null }), /INVALID/);
  assert.throws(() => decode({ ...row, [gzip]: gzipSync("{}").toString("base64") }), /INVALID/);
  for (const key of [brotli, gzip]) {
    assert.throws(() => encode({ ...base, [key]: null }), /RESERVED/);
  }
  for (const key of [
    "id",
    "taskId",
    "kind",
    "owner",
    "recipient",
    "status",
    "runKey",
    "__proto__",
    gzip,
    brotli,
  ]) {
    assert.throws(
      () => decode({ ...base, [brotli]: base64(JSON.stringify({ [key]: "fake" })) }),
      /INVALID/,
    );
  }
  assert.throws(
    () => decode({ ...base, [gzip]: gzipSync('{"delivery":{}}').toString("base64") }),
    /INVALID/,
  );
});

test("拒绝损坏的编码、尾随字节、非法正文和超过4MiB的角色明细", () => {
  const tooLarge = JSON.stringify({ context: "x".repeat(4 * 1024 * 1024) });
  const trailing = Buffer.concat([
    brotliCompressSync('{"context":1}'),
    Buffer.from("extra"),
  ]).toString("base64");
  for (const packed of [
    null,
    "",
    base64("{}") + "!",
    trailing,
    base64("null"),
    base64("[]"),
    base64("{"),
    base64(tooLarge),
  ]) {
    assert.throws(() => decode({ ...base, [brotli]: packed }), /INVALID/);
  }
  assert.throws(
    () => encode({ ...base, metrics: Array(38).fill("m"), context: tooLarge }),
    /超出单条记录容量/,
  );
});
