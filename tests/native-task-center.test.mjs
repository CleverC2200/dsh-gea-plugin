import assert from "node:assert/strict";
import test from "node:test";
import { nativeTaskCenter } from "../src/host/native-task-center.ts";

const root = "/api/v1/task-center";
const signal = new AbortController().signal;
const taskId = "work-1";
const now = Date.parse("2026-12-10T08:00:00+08:00");
const dueAt = Date.parse("2026-12-11T23:59:59.999+08:00");
const members = [
  { id: "issuer", name: "派发人", username: "issuer" },
  { id: "worker", name: "办理人", username: "worker" },
  { id: "reviewer", name: "验收人", username: "reviewer" },
  { id: "last", name: "终审人", username: "last" },
];
const ok = (result) => Response.json({ success: true, code: 200, result });
const error = (code) => Response.json({ success: false, code, result: null });

test("uses GEA task scopes, pagination, status lanes and tenant member names", async () => {
  const value = await nativeTaskCenter(
    "tasks/list",
    {
      scope: "sent",
      page: 2,
      q: "冻结",
      status: "进行中",
      overdue: "1",
    },
    async (url, init) => {
      assert.equal(init.method, "GET");
      const parsed = new URL(url, "https://gea.example");
      if (parsed.pathname === root + "/setup") return ok({ userId: "issuer", canCreate: false });
      if (parsed.pathname === root + "/members") {
        assert.equal(parsed.searchParams.get("ids"), "reviewer,issuer");
        return ok(members);
      }
      assert.equal(parsed.pathname, root + "/tasks");
      assert.deepEqual(Object.fromEntries(parsed.searchParams), {
        view: "issued",
        page: "2",
        size: "20",
        q: "冻结",
        lane: "doing",
        late: "true",
      });
      return ok({
        total: 25,
        items: [
          {
            id: taskId,
            title: "库存复核",
            issuerType: "USER",
            issuerId: "issuer",
            assigneeId: "reviewer",
            state: "ACTIVE",
            currentStep: 2,
            version: 3,
            currentStepStarted: true,
            handlingPhase: "NORMAL",
            dueAt,
          },
        ],
      });
    },
    signal,
    now,
  );
  assert.equal(value.total_rows, 25);
  assert.equal(value.total_pages, 2);
  assert.equal(value.page, 2);
  assert.equal(value.can_create, false);
  assert.deepEqual(value.rows[0], {
    id: taskId,
    task_name: "库存复核",
    status: "进行中",
    owner: "验收人",
    dispatcher: "派发人",
    due_date: "2026-12-11",
    overdue: false,
  });
});

test("creates a fixed three-step task and routes versioned return, resubmit and final acceptance", async () => {
  let user = "issuer";
  let task;
  const events = [];
  const calls = [];
  const nodes = [
    { step: 1, plannedId: "worker", allowSelection: false },
    { step: 2, plannedId: "reviewer", allowSelection: false },
    { step: 3, plannedId: "last", allowSelection: false },
  ];
  const transport = async (url, init) => {
    calls.push([url, init.method]);
    if (url === root + "/setup") return ok({ userId: user, canCreate: user === "issuer" });
    if (url.startsWith(root + "/members?")) return ok(members);
    if (url === root + "/tasks") {
      assert.equal(init.method, "POST");
      const body = JSON.parse(init.body);
      assert.deepEqual(body, {
        title: "冻结复核",
        instructions: "复核完成后验收",
        dueAt,
        nodes: [
          { name: "办理", assigneeUsername: "worker", allowSelection: false },
          { name: "验收", assigneeUsername: "reviewer", allowSelection: false },
          { name: "终审", assigneeUsername: "last", allowSelection: false },
        ],
      });
      task = {
        id: taskId,
        title: body.title,
        instructions: body.instructions,
        dueAt,
        issuerType: "USER",
        issuerId: "issuer",
        assigneeId: "worker",
        state: "ACTIVE",
        currentStep: 1,
        currentStepStarted: false,
        handlingPhase: "NORMAL",
        version: 1,
        source: { type: "GEA", code: "GEA", name: "GEA 任务管理" },
      };
      return ok(task);
    }
    if (url === root + "/tasks/" + taskId)
      return ok({
        task,
        nodes,
        events,
        rework:
          task.handlingPhase === "REWORK" ? { reason: "需补证据", reviewerId: "reviewer" } : null,
      });
    assert.equal(url, root + "/tasks/" + taskId + "/actions");
    const body = JSON.parse(init.body);
    if (body.version !== task.version) return error(409);
    if (user !== task.assigneeId) return error(403);
    assert.equal(body.assigneeId, undefined);
    let event;
    if (body.kind === "return") {
      assert.equal(body.note, "需补证据");
      task.currentStep--;
      task.handlingPhase = "REWORK";
      event = "RETURNED";
    } else {
      assert.equal(body.kind, "advance");
      if (task.handlingPhase === "REWORK") {
        assert.equal(body.note, "已补齐证据");
        task.currentStep++;
        task.handlingPhase = "REVIEW";
        event = "RESUBMITTED";
      } else if (task.currentStep === nodes.length) {
        task.state = "DONE";
        task.progress = 100;
        event = "DONE";
      } else {
        task.currentStep++;
        task.handlingPhase = "NORMAL";
        event = "STEP_DONE";
      }
    }
    task.assigneeId = nodes[task.currentStep - 1].plannedId;
    task.version++;
    events.unshift({
      kind: event,
      actorId: user,
      actorType: "USER",
      note: body.note,
      createdAt: now,
    });
    return ok(task);
  };
  const call = (operation, input) =>
    nativeTaskCenter("tasks/" + operation, input, transport, signal, now);
  const detail = () => call("detail", { id: taskId });
  const act = (action, note = "", version = task.version) =>
    call("action", { id: taskId, action, note, version });

  assert.deepEqual(
    await call("dispatch", {
      title: "冻结复核",
      instruction: "复核完成后验收",
      due_date: "2026-12-11",
      request_key: "attempt",
      nodes: [
        { name: "办理", owner_username: "worker" },
        { name: "验收", owner_username: "reviewer" },
        { name: "终审", owner_username: "last" },
      ],
    }),
    { id: taskId },
  );
  assert.deepEqual((await detail()).actions, ["cancel"]);
  user = "worker";
  assert.ok((await detail()).actions.includes("advance"));
  await act("advance");
  user = "reviewer";
  assert.ok((await detail()).actions.includes("return"));
  await act("return", "需补证据");
  user = "worker";
  const returned = await detail();
  assert.equal(returned.rework_reason, "需补证据");
  assert.equal(returned.reviewer, "验收人");
  assert.ok(returned.actions.includes("restore_review"));
  await act("restore_review", "已补齐证据");
  user = "reviewer";
  assert.equal((await detail()).has_next_reviewer, true);
  await assert.rejects(act("accept", "", 1), /AGED_TASK_HTTP_409/);
  await act("accept");
  user = "last";
  assert.equal((await detail()).has_next_reviewer, false);
  await act("accept");
  const finished = await detail();
  assert.equal(finished.status, "已完成");
  assert.deepEqual(finished.actions, []);
  assert.deepEqual(
    finished.timeline.map(({ action }) => action),
    ["办结任务", "完成当前环节", "重新提交", "退回重办", "完成当前环节"],
  );
  assert.equal(
    calls.filter(([path, method]) => path === root + "/tasks" && method === "POST").length,
    1,
  );
});

test("rejects malformed dates and distinguishes an unregistered GEA module from an empty list", async () => {
  await assert.rejects(
    nativeTaskCenter(
      "tasks/dispatch",
      {
        title: "测试",
        instruction: "核对",
        owner_username: "worker",
        due_date: "2026-02-30",
      },
      () => assert.fail("invalid date must not reach GEA"),
      signal,
    ),
    /AGED_TASK_HTTP_400/,
  );
  await assert.rejects(
    nativeTaskCenter(
      "tasks/pending-count",
      {},
      async (route) => {
        assert.equal(route, root + "/setup");
        return error(404);
      },
      signal,
    ),
    /AGED_TASK_NOT_CONFIGURED/,
  );
});

test("单人派发自动绑定当前租户派发人，办理后仅派发人验收，可退回重提", async () => {
  let user = "issuer";
  let task;
  const events = [];
  const nodes = [
    { step: 1, plannedId: "worker", allowSelection: false },
    { step: 2, plannedId: "issuer", allowSelection: false },
  ];
  const transport = async (url, init) => {
    if (url === root + "/setup") return ok({ userId: user, canCreate: user === "issuer" });
    if (url.startsWith(root + "/members?"))
      return ok(members.map((m) => ({ ...m, username: "acct-" + m.id })));
    if (url === root + "/tasks/" + taskId)
      return ok({
        task,
        nodes,
        events,
        rework: task.handlingPhase === "REWORK" ? { reason: "请补充", reviewerId: "issuer" } : null,
      });
    const body = JSON.parse(init.body);
    if (url === root + "/tasks") {
      assert.equal(body.assigneeUsername, undefined);
      assert.deepEqual(body.nodes, [
        { name: "负责人办理", assigneeUsername: "acct-worker", allowSelection: false },
        { name: "派发人验收", assigneeUsername: "acct-issuer", allowSelection: false },
      ]);
      task = {
        id: taskId,
        title: body.title,
        issuerId: "issuer",
        issuerType: "USER",
        assigneeId: "worker",
        state: "ACTIVE",
        handlingPhase: "NORMAL",
        version: 1,
        currentStep: 1,
        currentStepStarted: false,
        currentStepName: "负责人办理",
      };
      return ok(task);
    }
    assert.equal(url, root + "/tasks/" + taskId + "/actions");
    assert.equal(body.version, task.version);
    assert.equal(user, task.assigneeId);
    assert.equal(body.assigneeId, undefined);
    const sentBack = body.kind === "return";
    assert.equal(body.kind, sentBack ? "return" : "advance");
    const done = !sentBack && task.currentStep === 2;
    const rework = task.handlingPhase === "REWORK";
    events.unshift({
      actorId: user,
      actorType: "USER",
      kind: done ? "DONE" : sentBack ? "RETURNED" : rework ? "RESUBMITTED" : "STEP_DONE",
      note: body.note,
      createdAt: now,
    });
    Object.assign(task, {
      state: done ? "DONE" : "ACTIVE",
      currentStep: sentBack ? 1 : 2,
      currentStepName: sentBack ? "负责人办理" : "派发人验收",
      assigneeId: sentBack ? "worker" : "issuer",
      version: task.version + 1,
      handlingPhase: sentBack ? "REWORK" : rework ? "REVIEW" : "NORMAL",
    });
    return ok(task);
  };
  const call = (op, input) => nativeTaskCenter("tasks/" + op, input, transport, signal, now);
  const detail = () => call("detail", { id: taskId });
  const act = (action, note) => call("action", { id: taskId, version: task.version, action, note });
  await call("dispatch", {
    title: "核查",
    instruction: "验证",
    due_date: "2026-12-11",
    owner_username: "acct-worker",
    issuer_review: true,
  });
  user = "worker";
  assert.deepEqual((await detail()).actions, ["start", "progress", "submit"]);
  await assert.rejects(act("submit", " "), /400/);
  await act("submit", "办理结果");
  assert.deepEqual((await detail()).actions, []);
  user = "issuer";
  const pending = await detail();
  assert.equal(pending.status, "待验收");
  assert.equal(pending.timeline[0].action, "提交验收");
  assert.ok(pending.actions.includes("return") && pending.actions.includes("accept"));
  await act("return", "请补充");
  user = "worker";
  assert.ok((await detail()).actions.includes("restore_review"));
  await act("restore_review", "已补充");
  user = "issuer";
  assert.equal((await detail()).timeline[0].note, "已补充");
  await act("accept", "验收完成");
  assert.equal((await detail()).status, "已完成");
  assert.deepEqual((await detail()).actions, []);
});

test("派发人身份不匹配时禁止降级为普通任务", async () => {
  await assert.rejects(
    nativeTaskCenter(
      "tasks/dispatch",
      { title: "核查", instruction: "验证", due_date: "2026-12-11", owner_username: "worker" },
      async (url, init) => {
        assert.equal(init.method, "GET");
        return url.endsWith("/setup") ? ok({ userId: "not-found", canCreate: true }) : ok(members);
      },
      signal,
      now,
    ),
    /422/,
  );
});
