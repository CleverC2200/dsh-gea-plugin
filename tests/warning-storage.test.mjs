import test from "node:test";
import assert from "node:assert/strict";
import { warningStorage } from "../src/host/warning-storage.ts";
const owner = {
  key: '["production","tenant","1"]',
  environment: "production",
  tenantId: "tenant",
  id: "1",
  username: "test",
  name: "测试",
};
const task = (id, who = owner) => ({
  id,
  metric: "订单满足率",
  scope: "品类",
  enabled: false,
  owner: who,
});
function fixture(
  tasks = [task("a"), task("z"), task("other", { key: "other" }), { id: "legacy" }],
) {
  const calls = [];
  const execute = async (sql, parameters) => {
    calls.push({ sql, parameters });
    if (!sql.startsWith("SELECT")) throw Error("unexpected mutation");
    const records = sql.includes("FROM detection_tasks")
      ? tasks.map((payload) => ({ id: payload.id, payload: JSON.stringify(payload) }))
      : [];
    return { success: true, result: { records } };
  };
  return { calls, execute, call: (input) => warningStorage(owner, input, execute) };
}
test("whitelist reads retain only exact owner and never adopt legacy tasks", async () => {
  const f = fixture();
  const value = await f.call({ operation: "load" });
  assert.deepEqual(
    value.tasks.map((x) => x.id),
    ["a", "z"],
  );
  assert.equal(value.runs.length, 0);
  assert.equal(value.events.length, 0);
  assert.ok(f.calls.every((c) => c.sql.startsWith("SELECT")));
  assert.ok(f.calls.every((c) => !c.sql.includes(owner.key)));
});
test("ordering does not change the revision or repeat a completed save", async () => {
  const f = fixture();
  const value = await f.call({ operation: "load" });
  const state = { tasks: value.tasks.toReversed(), runs: value.runs, events: value.events };
  const saved = await f.call({ operation: "save", state, expectedRevision: value.revision });
  assert.equal(saved.saved, true);
  assert.equal(saved.revision, value.revision);
});
test("foreign owner, duplicate ids and omitted history are rejected before writes", async () => {
  const f = fixture();
  const value = await f.call({ operation: "load" });
  const state = { tasks: value.tasks, runs: [], events: [] };
  await assert.rejects(
    f.call({
      operation: "save",
      state: { ...state, tasks: [...state.tasks, task("new", { key: "other" })] },
      expectedRevision: value.revision,
    }),
    { code: "WARNING_OWNER_DENIED" },
  );
  await assert.rejects(
    f.call({
      operation: "save",
      state: { ...state, tasks: [...state.tasks, state.tasks[0]] },
      expectedRevision: value.revision,
    }),
    { code: "WARNING_STATE_INVALID" },
  );
  await assert.rejects(
    f.call({ operation: "save", state: { ...state, tasks: [] }, expectedRevision: value.revision }),
    { code: "WARNING_STATE_INCOMPLETE" },
  );
  await assert.rejects(
    f.call({
      operation: "save",
      state: { ...state, tasks: [...state.tasks, task("new")] },
      expectedRevision: "stale",
    }),
    { code: "WARNING_WRITE_CONFLICT" },
  );
});
test("required-column and payload identity failures never become an empty result", async () => {
  await assert.rejects(
    warningStorage(owner, { operation: "load" }, async () => ({
      success: true,
      result: { records: [{ id: "a" }] },
    })),
  );
  await assert.rejects(
    warningStorage(owner, { operation: "load" }, async () => ({
      success: true,
      result: { records: [{ id: "a", payload: JSON.stringify(task("b")) }] },
    })),
    { code: "WARNING_RECORD_INVALID" },
  );
  await assert.rejects(
    warningStorage(owner, { operation: "load" }, async () => ({
      success: false,
      message: "denied",
    })),
    { code: "WARNING_SQL_REQUEST_FAILED" },
  );
});

function directoryFixture() {
  const records = new Map(),
    calls = [];
  const execute = async (sql, parameters) => {
    calls.push({ sql, parameters });
    if (sql.startsWith("SELECT")) {
      const rows = sql.includes("FROM detection_tasks")
        ? [...records.values()].filter(
            (row) => !sql.includes("WHERE t.id") || row.id === parameters.gea_p1,
          )
        : [];
      return {
        success: true,
        result: {
          records: rows
            .slice(parameters.gea_p200, parameters.gea_p200 + parameters.gea_p199)
            .map((row) => ({ id: row.id, payload: JSON.stringify(row) })),
        },
      };
    }
    assert.ok(!/CREATE|DELETE|TRUNCATE/.test(sql));
    let affectedRows = 0;
    if (sql.startsWith("INSERT INTO detection_tasks")) {
      assert.equal(parameters.gea_p3, "品类");
      const payload = JSON.parse(parameters.gea_p6);
      assert.equal(payload.kind, "warning-owner-directory");
      if (!records.has(payload.id)) {
        records.set(payload.id, payload);
        affectedRows = 1;
      }
    } else if (sql.startsWith("UPDATE detection_tasks")) {
      const prior = records.get(parameters.gea_p200);
      if (prior && JSON.parse(parameters.gea_p199).revision === prior.revision) {
        records.set(prior.id, JSON.parse(parameters.gea_p6));
        affectedRows = 1;
      }
    } else throw Error("unexpected SQL " + sql);
    return { success: true, result: { affectedRows } };
  };
  return {
    records,
    calls,
    execute,
    call: (input, who = owner) => warningStorage(who, input, execute),
  };
}
const ownerRow = { type: "品类", scope: "汤圆", name: "测试负责人", employeeNo: "10000001" };
const branchOwnerRow = {
  type: "分仓",
  scope: "重庆前置仓",
  name: "仓库负责人",
  employeeNo: "10000002",
};
test("owner directory is shared through the whitelist, can remain empty and does not become a detection task", async () => {
  const f = directoryFixture();
  const initial = await f.call({ operation: "directory-load" });
  assert.deepEqual(initial.owners, []);
  const initialState = await f.call({ operation: "load" });
  const saved = await f.call({
    operation: "directory-save",
    directoryId: initial.directoryId,
    revision: 0,
    owners: [ownerRow, branchOwnerRow],
  });
  assert.equal(saved.revision, 1);
  const legacy = f.records.get(initial.directoryId);
  assert.equal(legacy.metric, "预警负责人配置");
  assert.equal(legacy.scope, "品类");
  assert.equal(legacy.enabled, false);
  assert.ok(Number.isFinite(Date.parse(legacy.deletedAt)));
  assert.deepEqual(
    (await warningStorage(owner, { operation: "directory-load" }, f.execute)).owners,
    [ownerRow, branchOwnerRow],
  );
  const state = await f.call({ operation: "load" });
  assert.deepEqual(state, initialState);
  const empty = await f.call({
    operation: "directory-save",
    directoryId: initial.directoryId,
    revision: 1,
    owners: [],
  });
  assert.equal(empty.revision, 2);
  assert.deepEqual((await f.call({ operation: "directory-load" })).owners, []);
  await assert.rejects(
    f.call({
      operation: "directory-save",
      directoryId: initial.directoryId,
      revision: 1,
      owners: [ownerRow],
    }),
    { code: "WARNING_WRITE_CONFLICT" },
  );
});
test("directory save rejects identity switches, stale writes, foreign rows and task API bypass", async () => {
  const f = directoryFixture();
  const first = await f.call({ operation: "directory-load" });
  const other = { ...owner, id: "2", key: "other-user" };
  const second = await f.call({ operation: "directory-load" }, other);
  assert.notEqual(first.directoryId, second.directoryId);
  await assert.rejects(
    f.call(
      {
        operation: "directory-save",
        directoryId: first.directoryId,
        revision: 0,
        owners: [ownerRow],
      },
      other,
    ),
    { code: "WARNING_OWNER_DENIED" },
  );
  const writes = await Promise.allSettled(
    [1, 2].map(() =>
      f.call({
        operation: "directory-save",
        directoryId: first.directoryId,
        revision: 0,
        owners: [ownerRow],
      }),
    ),
  );
  assert.equal(writes.filter((row) => row.status === "fulfilled").length, 1);
  assert.deepEqual((await f.call({ operation: "directory-load" }, other)).owners, []);
  const state = await f.call({ operation: "load" });
  await assert.rejects(
    f.call({
      operation: "save",
      expectedRevision: state.revision,
      state: { tasks: [...f.records.values()], runs: [], events: [] },
    }),
    { code: "WARNING_STATE_INVALID" },
  );
  f.records.get(first.directoryId).owner = other;
  await assert.rejects(f.call({ operation: "directory-load" }), { code: "WARNING_OWNER_DENIED" });
});

test("gateway-capped pages retain scheduled and manual receipts and their observations", async () => {
  const rows = (size, make) =>
    Array.from({ length: size }, (_, i) => {
      const item = make(i);
      return { id: item.id, payload: JSON.stringify(item) };
    });
  const tables = {
    detection_tasks: rows(51, (i) => task("t" + i)),
    detection_runs: rows(98, (i) => ({
      id: "r" + i,
      taskId: "t50",
      status: "执行中",
      runKey: (i % 2 ? "manual-" : "xxl-") + i,
      at: "2026-12-18T01:17:00Z",
    })),
    warning_events: rows(51, (i) => ({
      id: "e" + i,
      monitorId: "t50",
      monitorKey: "m",
      objectKey: "o" + i,
      level: "预警",
      eventStatus: "活跃",
      first: "2026-12-18T01:17:00Z",
      history: i === 50 ? Array.from({ length: 98 }, (_, j) => ({ runId: "r" + j })) : [],
    })),
    warning_observations: Array.from({ length: 98 }, (_, i) => ({
      event_id: "e50",
      run_id: "r" + i,
      payload: JSON.stringify({ runId: "r" + i }),
    })),
  };
  const writes = [];
  const execute = async (sql, params) => {
    if (sql.startsWith("SELECT")) {
      const name = sql.match(/FROM (\w+)/)[1];
      const table = tables[name];
      if (name === "warning_events" || name === "detection_runs") {
        assert.ok(params.gea_p199 > 0 && params.gea_p199 <= 16);
      }
      const offset = params.gea_p200;
      const records = table.slice(offset, offset + Math.min(params.gea_p199, 50));
      return {
        success: true,
        result: { records, hasMore: offset + records.length < table.length },
      };
    }
    writes.push([sql.split(" ").slice(0, 2).join(" "), params.gea_p200]);
    return { success: true, result: { affectedRows: 1 } };
  };
  const { tasks, runs, events, revision } = await warningStorage(
    owner,
    { operation: "load" },
    execute,
  );
  assert.deepEqual([tasks.length, runs.length, events.length], [51, 98, 51]);
  for (const run of runs.slice(-2)) run.status = "成功";
  await warningStorage(
    owner,
    { operation: "save", expectedRevision: revision, state: { tasks, runs, events } },
    execute,
  );
  assert.deepEqual(writes, [
    ["UPDATE detection_runs", "r96"],
    ["UPDATE detection_runs", "r97"],
  ]);
});
test("empty continuation cannot silently produce an incomplete warning state", async () => {
  await assert.rejects(
    warningStorage(owner, { operation: "load" }, async () => ({
      success: true,
      result: { records: [], hasMore: true },
    })),
    { code: "WARNING_PAGE_INVALID" },
  );
});

test("partial or rejected fields never replace task state with an empty list", async () => {
  for (const flags of [
    { dataStatus: "partial" },
    { failure: { code: "SCOPE" } },
    { rejectedColumns: ["payload"] },
    { truncated: true },
  ]) {
    await assert.rejects(
      warningStorage(owner, { operation: "load" }, async () => ({
        success: true,
        result: { records: [], ...flags },
      })),
      /预警请求失败|预警分页响应异常/,
    );
  }
});

function storedWarning() {
  const tables = new Map([["detection_tasks", JSON.stringify(task("a"))]]);
  const call = (input) =>
    warningStorage(owner, input, async (sql, parameters) => {
      const table = sql.match(/(?:FROM|INTO|UPDATE) (\w+)/)[1];
      const original = tables.get(table);
      if (sql.startsWith("SELECT")) {
        const records = original ? [{ id: JSON.parse(original).id, payload: original }] : [];
        return { success: true, result: { records } };
      }
      if (sql.startsWith("UPDATE"))
        assert.deepEqual(JSON.parse(parameters.gea_p199), JSON.parse(original));
      assert.ok(Buffer.byteLength(JSON.stringify(parameters)) < 65536);
      const data = Object.entries(parameters).find(
        ([k, v]) => k !== "gea_p199" && String(v).startsWith("{"),
      )[1];
      tables.set(table, data);
      return { success: true, result: { affectedRows: 1 } };
    });
  return call;
}

test("角色预警四项122个对象，保存、认领和回执均在参数预算内且完整回读", async () => {
  const call = storedWarning();
  const { revision, ...state } = await call({ operation: "load" });
  const metrics = [37, 40, 40, 5].map((count, index) => ({
    metricName: "指标" + index,
    objects: Array.from({ length: count }, (_, i) => ({
      objectKey: "对象" + i,
      value: i / count,
      evidence: "实际发货与计划".repeat(18),
    })),
  }));
  const run = {
    id: "role",
    kind: "role",
    taskId: "a",
    runKey: "xxl-role",
    status: "成功",
    at: "2026-12-30T01:18:07Z",
    roleResult: { metrics },
    response: { metrics },
    delivery: { id: "card", status: "待发送" },
  };
  state.runs.push(run);
  let expectedRevision = revision;
  for (const change of [
    {},
    { status: "发送中，待核实", card: { body: "异常".repeat(180) } },
    { status: "已发送", messageId: "om_test" },
  ]) {
    Object.assign(run.delivery, change);
    const saved = await call({ operation: "save", expectedRevision, state });
    expectedRevision = saved.revision;
    assert.deepEqual(await call({ operation: "load" }), { ...state, revision: expectedRevision });
  }
});

test("多接收人大回执完整回读，状态回写按原始载荷核对版本", async () => {
  const call = storedWarning();
  const initial = await call({ operation: "load" });
  const messages = Array.from({ length: 12 }, (_, i) => ({
    id: "j" + i,
    receiveId: String(i),
    status: "待发送",
    uuid: "uniq" + i,
    card: { body: "真实取数依据".repeat(400) },
  }));
  const state = {
    tasks: initial.tasks,
    runs: [
      {
        id: "r",
        taskId: "a",
        runKey: "xxl-2",
        at: "2026-12-24",
        status: "部分成功",
        response: { results: messages.map((m) => ({ objectKey: m.id, evidence: m.card.body })) },
      },
    ],
    events: [
      {
        id: "e",
        monitorId: "a",
        monitorKey: "k",
        objectKey: "华东",
        level: "预警",
        eventStatus: "活跃",
        first: "2026-12-24",
        history: [],
        notifications: messages,
      },
    ],
  };
  const saved = await call({ operation: "save", expectedRevision: initial.revision, state });
  const loaded = await call({ operation: "load" });
  assert.deepEqual(loaded, { ...state, revision: saved.revision });
  state.events[0].notifications[0].status = "已发送";
  state.events[0].notifications[0].messageId = "om_ack";
  const next = await call({ operation: "save", expectedRevision: loaded.revision, state });
  assert.deepEqual(await call({ operation: "load" }), { ...state, revision: next.revision });
});

test("历史普通载荷无需转换，压缩明细不能覆盖任务归属和回执状态", async () => {
  const { encodeWarningRecord, decodeWarningRecord } =
    await import("../src/host/warning-record.ts");
  const { gzipSync } = await import("node:zlib");
  const old = { id: "r", status: "完成", response: { results: [] } };
  assert.equal(decodeWarningRecord("detection_runs", old), old);
  assert.equal(encodeWarningRecord("detection_runs", old, JSON.stringify), JSON.stringify(old));
  const conflict = {
    warningDetailsGzipV1: gzipSync(JSON.stringify({ taskId: "other", status: "失败" })).toString(
      "base64",
    ),
  };
  assert.throws(() => decodeWarningRecord("detection_runs", conflict), /INVALID/);
  assert.throws(() => encodeWarningRecord("warning_events", conflict, JSON.stringify), /RESERVED/);
});

test("旧版未压缩的超大角色记录拒绝超限回写，不放宽版本校验", async () => {
  const legacy = {
    id: "large",
    taskId: "a",
    runKey: "scheduled",
    kind: "role",
    at: "2026-12-30T01:18:07Z",
    status: "成功",
    roleResult: { metrics: [{ objectName: "对象".repeat(12000) }] },
    delivery: { status: "待发送" },
  };
  const { execute, calls } = fixture([task("a")]);
  const read = async (sql, p) =>
    sql.includes("FROM detection_runs")
      ? { success: true, result: { records: [{ id: legacy.id, payload: JSON.stringify(legacy) }] } }
      : execute(sql, p);
  const { revision, ...state } = await warningStorage(owner, { operation: "load" }, read);
  state.runs[0].delivery.status = "未发送";
  await assert.rejects(
    warningStorage(owner, { operation: "save", expectedRevision: revision, state }, read),
    { code: "WARNING_RECORD_TOO_LARGE" },
  );
  assert.ok(calls.every((c) => c.sql.startsWith("SELECT")));
});

test("即使本次认领能写入，也要为下一次完整回执与原记录预留空间", async () => {
  const call = storedWarning();
  let { revision, ...state } = await call({ operation: "load" });
  const row = {
    id: "role",
    kind: "role",
    taskId: "a",
    runKey: "role-many",
    status: "成功",
    at: "2026-12-30T01:18:07Z",
    delivery: { id: "card", status: "待发送" },
  };
  state.runs.push(row);
  revision = (await call({ operation: "save", expectedRevision: revision, state })).revision;
  row.delivery.status = "发送中，待核实";
  const { randomBytes } = await import("node:crypto");
  row.delivery.card = { body: randomBytes(23800).toString("base64") };
  await assert.rejects(call({ operation: "save", expectedRevision: revision, state }), {
    code: "WARNING_RECORD_TOO_LARGE",
  });
  const prior = await call({ operation: "load" });
  assert.equal(prior.runs[0].delivery.status, "待发送");
  assert.equal(prior.revision, revision);
});
