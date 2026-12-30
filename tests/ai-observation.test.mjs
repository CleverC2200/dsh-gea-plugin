import assert from "node:assert/strict";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate, setTimeout } from "node:timers/promises";
import test from "node:test";
import {
  AiObservation,
  observeConversationEvents,
  redactObservationText,
} from "../src/host/ai-observation.ts";
import { AiAnswerFeedback } from "../src/host/ai-answer-feedback.ts";

const policy = {
  enabled: true,
  contentEnabled: true,
  executionReceiptsEnabled: true,
  maxTextBytes: 80,
};
const eventResponse = () => reply({ accepted: true, durability: "VOLATILE" }, 202);
const reply = (result, status = 200) => Response.json({ success: true, result }, { status });

async function eventually(condition) {
  for (let attempt = 0; attempt < 200; attempt++) {
    if (await condition()) return;
    await setTimeout(10);
  }
  assert.ok(await condition());
}

function harness(t, feedback) {
  const observation = new AiObservation(() => {}, feedback);
  t.after(() => observation.dispose());
  function scope(onRequest, options = policy, feedback) {
    const requests = [];
    const owner = new AbortController();
    observation.setScope({
      signal: owner.signal,
      feedback: feedback && { ...feedback, signal: owner.signal },
      redact: (text) => redactObservationText(text, "fixture-login-value"),
      request: async (path, signal, body) => {
        const operation = path.split("/").at(-1);
        const payload = body === undefined ? undefined : JSON.parse(body);
        requests.push({ operation, payload, signal });
        const stub = onRequest?.(operation, payload, signal);
        if (stub) return stub;
        if (operation === "capture-policy") return reply(options);
        return operation === "events" ? eventResponse() : reply({ recorded: true });
      },
    });
    return { owner, requests };
  }
  const emit = (id, type, data, extra = {}) =>
    observation.sessionEvent(id, { type, data, time: 1795600000000, ...extra });
  function question(id, turn = 1, content = "测试仓？") {
    const messageId = id + "-question-" + turn;
    const signal = new AbortController().signal;
    emit(id, "agent/inbox/spliced", {
      inserted: [
        { id: messageId, source: { kind: "user" }, content: [{ type: "text", text: content }] },
      ],
    });
    emit(id, "turn/start", { turn });
    observation.claim(id, turn, messageId);
    observation.bindRequest(id, turn, signal);
    const modelContext = () =>
      observation.modelRequest(id, signal, "registered-agent", "fixture-model-value");
    return { signal, modelContext };
  }
  function answer(id, turn, text, options = {}) {
    emit(
      id,
      "assistant/message",
      {
        turn,
        message: {
          id: id + "-answer-" + turn,
          source: { provider: "gea-analysis" },
          content: [{ type: "text", text }, ...(options.extraBlocks ?? [])],
        },
        interrupted: options.interrupted,
      },
      { surfaceOp: "append" },
    );
  }
  const end = (id, turn, kind = "completed") => emit(id, "turn/end", { turn, reason: { kind } });
  return { observation, scope, question, emit, answer, end };
}

test("conversation, turn, and execution group independently across windows and tool continuation", async (t) => {
  const { scope, question, emit, answer, end, observation } = harness(t);
  const { requests } = scope();
  await setImmediate();
  const first = question("session-1");
  const second = question("session-2");
  const a = first.modelContext();
  const b = second.modelContext();
  assert.ok(a);
  assert.ok(b);
  assert.notEqual(a.conversation_id, b.conversation_id);
  assert.notEqual(a.execution_id, b.execution_id);
  emit("session-1", "tool/call", { turn: 1, callId: "tool-1", arguments: "private" });
  const closeTool = observation.startTool("session-1", "tool-1", "inventory.search");
  assert.ok(closeTool);
  assert.equal(observation.startTool("session-2", "tool-1", "inventory.search"), undefined);
  closeTool("SUCCEEDED");
  emit("session-1", "step/start", { turn: 1, step: 2 });
  assert.deepEqual(first.modelContext(), a);
  answer("session-1", 1, "3 件", { extraBlocks: [{ type: "reasoning", text: "private" }] });
  answer("session-2", 1, "4 件");
  end("session-1", 1);
  end("session-2", 1);
  const follow = question("session-1", 2).modelContext();
  assert.equal(follow.conversation_id, a.conversation_id);
  assert.notEqual(follow.turn_id, a.turn_id);
  end("session-1", 2, "aborted");
  const events = () => requests.map((item) => item.payload).filter((item) => item?.eventId);
  await eventually(() => requests.some((item) => item.payload?.terminalState === "CANCELLED"));
  const firstEvents = events().filter((item) => item.context.execution_id === a.execution_id);
  assert.deepEqual(
    firstEvents.map(({ type }) => type),
    ["USER_INPUT", "TOOL_STEP", "TOOL_STEP", "SESSION_OUTPUT", "FINAL_OUTPUT", "EXECUTION_END"],
  );
  assert.deepEqual(
    firstEvents.map(({ sequence }) => sequence),
    [1, 2, 3, 4, 5, 6],
  );
  assert.equal(firstEvents[1].stepId, firstEvents[2].stepId);
  assert.equal(firstEvents[1].status, "STARTED");
  assert.equal(firstEvents[2].status, "SUCCEEDED");
  assert.ok(firstEvents[2].durationMs >= 0);
  assert.equal(firstEvents[3].text, "3 件");
  assert.equal(firstEvents[4].messageId, firstEvents[3].messageId);
  assert.equal(firstEvents[5].status, "SUCCEEDED");
  assert.doesNotMatch(JSON.stringify(firstEvents), /private/);
  const receipt = requests.find(
    (item) => item.payload?.context.execution_id === a.execution_id && item.payload.terminalState,
  );
  assert.equal(receipt.payload.expectedLastSequence, 6);
  assert.equal(receipt.payload.submittedAt, 1795600000000);
  assert.equal("firstVisibleAt" in receipt.payload, false);
});

test("native answer ratings resolve each observed version and stay scoped across restart and identity changes", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "gea-answer-feedback-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const failures = [];
  const createBridge = () => new AiAnswerFeedback(directory, (reason) => failures.push(reason));
  const remote = new Map();
  const submitted = new Map();
  const requests = [];
  const feedbackApi = {
    owner: "test-owner",
    request: async (path, method, signal, body) => {
      signal.throwIfAborted();
      const value = body === undefined ? undefined : JSON.parse(body);
      requests.push({ path, method, value });
      if (path.endsWith("/resolve")) {
        const output = submitted.get(value.eventId);
        assert.equal(value.conversation_id, "chat");
        assert.ok(output);
        if (value.answerReceipt !== undefined) assert.equal(value.answerReceipt, output.receipt);
        return reply({ state: "RESOLVED", answerEventId: output.id });
      }
      const id = path.split("/")[6];
      if (method === "GET") return reply({ rating: remote.get(id) ?? null });
      remote.set(id, method === "DELETE" ? null : value.kind);
      return reply({ id: "rating-receipt" });
    },
  };
  const first = harness(t, createBridge());
  first.scope(
    (operation, body) => {
      if (operation !== "events" || body.type !== "SESSION_OUTPUT") return;
      const index = submitted.size + 1;
      const receipt = "receipt-" + index;
      submitted.set(body.eventId, { receipt, id: String(index).repeat(64) });
      return reply({ accepted: true, durability: "VOLATILE", answerReceipt: receipt }, 202);
    },
    policy,
    feedbackApi,
  );
  await setImmediate();
  for (const turn of [1, 2]) {
    const submittedQuestion = first.question("chat", turn);
    assert.ok(submittedQuestion.modelContext());
    first.answer("chat", turn, "same text");
    first.end("chat", turn);
  }
  await eventually(() => submitted.size === 2);
  await eventually(
    async () => (await readdir(directory)).filter((name) => name.endsWith(".json")).length === 2,
  );

  function nativeHooks(observation) {
    const listeners = new Map();
    const off = observeConversationEvents(
      {
        on(name, handler) {
          listeners.set(name, handler);
          return () => listeners.delete(name);
        },
      },
      observation,
    );
    t.after(off);
    return listeners;
  }
  const session = { id: "chat", header: {} };
  const like = {
    type: "feedback/message-put",
    data: {
      sessionId: session.id,
      item: { messageId: "chat-answer-1", rating: "positive" },
    },
  };
  const dislike = {
    type: "feedback/message-put",
    data: {
      sessionId: session.id,
      item: { messageId: "chat-answer-2", rating: "negative" },
    },
  };
  const events = nativeHooks(first.observation);
  events.get("session/event")(session, like);
  events.get("session/event")(session, dislike);
  const answerIds = ["1".repeat(64), "2".repeat(64)];
  await eventually(
    () => remote.get(answerIds[0]) === "HELPFUL" && remote.get(answerIds[1]) === "UNHELPFUL",
  );
  assert.deepEqual(
    requests
      .filter((request) => request.path.endsWith("/resolve"))
      .map((request) => request.value.answerReceipt)
      .sort(),
    ["receipt-1", "receipt-2"],
  );
  first.observation.dispose();

  const reopened = harness(t, createBridge());
  reopened.scope(undefined, policy, { ...feedbackApi, owner: "other-account" });
  const reopenedEvents = nativeHooks(reopened.observation);
  const undo = {
    type: "feedback/message-delete",
    data: {
      sessionId: session.id,
      messageId: "chat-answer-1",
    },
  };
  reopenedEvents.get("feedback/committed")({ meta: { id: session.id }, events: [undo] });
  reopened.scope(undefined, policy, feedbackApi);
  reopenedEvents.get("feedback/committed")({ meta: { id: session.id }, events: [undo] });
  await eventually(() => remote.get(answerIds[0]) === null);
  assert.equal(remote.get(answerIds[1]), "UNHELPFUL");
  const resolution = requests.filter((request) => request.path.endsWith("/resolve"));
  assert.equal(resolution.length, 3);
  assert.equal(resolution.at(-1).value.answerReceipt, undefined);
  assert.deepEqual(failures, []);
});

test("a submitted dislike suggestion is reconciled once and survives undoing the rating", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "gea-answer-suggestion-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const feedback = new AiAnswerFeedback(directory, () => {});
  const { observation, scope } = harness(t, feedback);
  const answerEventId = "c".repeat(64);
  const url = "/ai/ops/self/feedback/answers/" + answerEventId;
  const note = "合成建议：请补充库存单位。";
  const records = [{ id: "earlier-issue", kind: "ISSUE", note }];
  let rating = null;
  let hideNewIssue = false;
  let issueWrites = 0;
  let ratingWrites = 0;
  scope(undefined, policy, {
    owner: "test-user",
    async request(path, method, signal, body) {
      signal.throwIfAborted();
      if (path.endsWith("/resolve")) return reply({ state: "RESOLVED", answerEventId });
      if (method === "DELETE") {
        assert.equal(path, url + "/rating");
        rating = null;
        return reply({});
      }
      if (method === "GET") {
        if (path === url + "/rating") return reply({ rating });
        assert.equal(path, url + "?pageSize=10");
        return reply({ records: hideNewIssue ? records.slice(1) : records });
      }
      assert.equal(path, url);
      const input = JSON.parse(body);
      if (input.kind === "UNHELPFUL") {
        ratingWrites++;
        rating = input.kind;
        return reply({ id: "rating" });
      }
      assert.deepEqual(input, { kind: "ISSUE", note });
      issueWrites++;
      records.unshift({ id: "new-issue", ...input });
      hideNewIssue = true;
      throw Error("ISSUE_RESPONSE_LOST");
    },
  });
  feedback.track({ conversation_id: "chat", eventId: "execution.2" }, "answer");
  const dislike = {
    type: "feedback/message-put",
    data: {
      sessionId: "chat",
      item: { messageId: "answer", rating: "negative", note, version: "native-revision-1" },
    },
  };
  const status = () => feedback.status(-1, AbortSignal.timeout(3000));
  observation.nativeFeedback("chat", dislike);
  observation.nativeFeedback("chat", dislike);
  await eventually(async () => (await status()).entries[0]?.status === "failed");
  assert.equal(rating, "UNHELPFUL");
  assert.equal(issueWrites, 1);
  assert.equal(ratingWrites, 1);

  hideNewIssue = false;
  assert.equal(observation.retryFeedback("chat", "answer"), true);
  await eventually(async () => (await status()).entries.length === 0);
  assert.equal(issueWrites, 1);
  assert.equal(ratingWrites, 1);

  observation.nativeFeedback("chat", {
    type: "feedback/message-delete",
    data: { sessionId: "chat", messageId: "answer" },
  });
  await eventually(async () => rating === null && (await status()).entries.length === 0);
  assert.equal(records[0].id, "new-issue");
  assert.equal(records[0].note, note);
});

test("a failed sync can retry its latest rating and clears the bubble status on success", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "gea-answer-feedback-status-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const feedback = new AiAnswerFeedback(directory, () => {});
  const owner = new AbortController();
  const address = { sessionId: "chat", messageId: "answer" };
  const params = ["chat", "answer", "chat", "answer"];
  let recovered = false;
  const writes = [];
  const scope = {
    owner: "test-user",
    signal: owner.signal,
    async request(path, method, _signal, body) {
      if (path.endsWith("/resolve"))
        return reply({ state: "RESOLVED", answerEventId: "c".repeat(64) });
      if (method === "GET") return new Response(null, { status: 503 });
      writes.push(JSON.parse(body).kind);
      return recovered ? reply({ id: "feedback-receipt" }) : new Response(null, { status: 503 });
    },
  };
  feedback.setScope(scope);
  feedback.track({ conversation_id: "chat", eventId: "execution.2" }, "answer");
  const status = () => feedback.status(-1, owner.signal);
  const before = await status();
  const observed = feedback.status(before.revision, AbortSignal.timeout(3000));
  feedback.rate("chat", "answer", "HELPFUL", address);
  assert.deepEqual((await observed).entries, [{ ...address, status: "pending" }]);
  await eventually(async () => (await status()).entries[0]?.status === "failed");
  assert.deepEqual(writes, ["HELPFUL"]);

  recovered = true;
  assert.equal(feedback.retry(...params), true);
  assert.equal(feedback.retry(...params), false);
  await eventually(async () => (await status()).entries.length === 0);
  assert.deepEqual(writes, ["HELPFUL", "HELPFUL"]);

  recovered = false;
  feedback.rate("chat", "answer", "UNHELPFUL", address);
  await eventually(async () => (await status()).entries[0]?.status === "failed");
  owner.abort();
  feedback.setScope({ ...scope, owner: "other-user", signal: new AbortController().signal });
  assert.deepEqual((await status()).entries, []);
  assert.equal(feedback.retry(...params), false);
});

test("a slow login capture policy can recover the first answer and its early rating", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "gea-cold-answer-feedback-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const feedback = new AiAnswerFeedback(directory, () => {});
  const { observation, scope, question, answer, end } = harness(t, feedback);
  let allowPolicy;
  let submittedAnswer;
  const writes = [];
  const answerId = "1".repeat(64);
  const { requests } = scope(
    (operation, payload) => {
      if (operation === "capture-policy") return new Promise((resolve) => (allowPolicy = resolve));
      if (operation === "events" && payload.type === "SESSION_OUTPUT") {
        submittedAnswer = payload;
        return reply(
          { accepted: true, durability: "VOLATILE", answerReceipt: "cold-receipt" },
          202,
        );
      }
    },
    policy,
    {
      owner: "test-owner",
      request: async (path, method, signal, body) => {
        signal.throwIfAborted();
        const value = body === undefined ? undefined : JSON.parse(body);
        if (path.endsWith("/resolve")) {
          assert.equal(value.eventId, submittedAnswer?.eventId);
          return reply({ state: "RESOLVED", answerEventId: answerId });
        }
        assert.ok(path.includes(answerId));
        writes.push(method === "DELETE" ? null : value.kind);
        return reply({ id: "rating-receipt" });
      },
    },
  );
  await setImmediate();
  const first = question("first-reply");
  assert.equal(first.modelContext(), undefined);
  answer("first-reply", 1, "首条答复");
  end("first-reply", 1);
  const rating = (value) => ({
    type: "feedback/message-put",
    data: { sessionId: "first-reply", item: { messageId: "first-reply-answer-1", rating: value } },
  });
  observation.nativeFeedback("first-reply", rating("positive"));
  assert.equal(requests.length, 1);
  assert.deepEqual(writes, []);

  allowPolicy(reply(policy));
  await eventually(() => writes.length === 1);
  assert.equal(submittedAnswer.text, "首条答复");
  assert.equal(submittedAnswer.context.turn_id, "1");
  await eventually(
    async () => (await feedback.status(-1, AbortSignal.timeout(3000))).entries.length === 0,
  );
  observation.nativeFeedback("first-reply", rating("negative"));
  await eventually(() => writes.length === 2);
  await eventually(
    async () => (await feedback.status(-1, AbortSignal.timeout(3000))).entries.length === 0,
  );
  observation.nativeFeedback("first-reply", {
    type: "feedback/message-delete",
    data: { sessionId: "first-reply", messageId: "first-reply-answer-1" },
  });
  await eventually(() => writes.length === 3);
  assert.deepEqual(writes, ["HELPFUL", "UNHELPFUL", null]);
});

test("unavailable policy and stalled uploads do not delay model dispatch", async (t) => {
  const { scope, question, answer, end } = harness(t);
  let resolvePolicy;
  let releaseUpload;
  const { requests } = scope((operation) => {
    if (operation === "capture-policy")
      return new Promise((resolve) => {
        resolvePolicy = resolve;
      });
    if (!releaseUpload)
      return new Promise((resolve) => {
        releaseUpload = resolve;
      });
  });
  await setImmediate();
  assert.equal(question("before-policy").modelContext(), undefined);
  end("before-policy", 1);
  resolvePolicy(reply(policy));
  await setImmediate();
  assert.ok(question("after-policy").modelContext());
  answer("after-policy", 1, "正常答复");
  end("after-policy", 1);
  assert.equal(requests.length, 1);
  await setImmediate();
  assert.ok(releaseUpload);
  releaseUpload(reply({ recorded: true }));
  await eventually(() =>
    requests.some(
      ({ payload }) =>
        payload?.context.conversation_id === "after-policy" &&
        payload.terminalState === "SUCCEEDED",
    ),
  );
});

test("turns waiting for their first policy are discarded on denial or identity change", async (t) => {
  const { scope, question, answer, end } = harness(t);
  const finishPolicy = [];
  const coldScope = () =>
    scope((operation) => {
      if (operation === "capture-policy")
        return new Promise((resolve) => finishPolicy.push(resolve));
    });
  const denied = coldScope();
  await setImmediate();
  assert.equal(question("denied").modelContext(), undefined);
  answer("denied", 1, "未授权的答复");
  end("denied", 1);
  finishPolicy.shift()(reply({ ...policy, enabled: false }));
  await setImmediate();
  assert.equal(denied.requests.length, 1);

  const old = coldScope();
  await setImmediate();
  assert.equal(question("old-pending").modelContext(), undefined);
  answer("old-pending", 1, "上个账号的答复");
  end("old-pending", 1);
  const next = scope();
  finishPolicy.shift()(reply(policy));
  await setImmediate();
  assert.equal(old.requests[0].signal.aborted, true);
  assert.equal(old.requests.length, 1);
  assert.equal(next.requests.length, 1);
});

test("identity changes abort old requests and prevent late output or steering from crossing scopes", async (t) => {
  const { scope, question, observation, emit, answer, end } = harness(t);
  const old = scope((operation, payload, signal) => {
    if (operation !== "capture-policy")
      return new Promise((_, reject) => signal.addEventListener("abort", reject, { once: true }));
  });
  await setImmediate();
  const previous = question("old-session");
  assert.ok(previous.modelContext());
  await setImmediate();
  const next = scope();
  assert.equal(old.requests[1].signal.aborted, true);
  await setImmediate();
  emit("old-session", "agent/inbox/spliced", {
    inserted: [{ id: "steering", source: { kind: "user" }, content: [] }],
  });
  observation.claim("old-session", 1, "steering");
  assert.equal(previous.modelContext(), undefined);
  answer("old-session", 1, "旧答复");
  end("old-session", 1);
  assert.ok(question("fresh-session").modelContext());
  end("fresh-session", 1, "aborted");
  await eventually(() => next.requests.some((item) => item.payload?.terminalState === "CANCELLED"));
  assert.ok(
    next.requests.every(({ payload }) => payload?.context.conversation_id !== "old-session"),
  );
  assert.equal(old.requests.length, 2);
});

test("retries reuse the original event and omit credentials and oversized visible text", async (t) => {
  const { scope, question, answer, end } = harness(t);
  let attempts = 0;
  const { requests } = scope((operation, payload) => {
    if (operation === "events" && payload.type === "USER_INPUT" && attempts++ === 0)
      return reply({ accepted: false, durability: "VOLATILE" }, 202);
  });
  await setImmediate();
  const first = question(
    "session",
    1,
    "fixture-login-value fixture-model-value password=test-secret",
  );
  assert.ok(first.modelContext());
  answer("session", 1, "答案".repeat(50));
  end("session", 1);
  await eventually(() => requests.some((item) => item.payload?.terminalState === "SUCCEEDED"));
  const sent = requests.flatMap(({ payload }) => (payload ? [payload] : []));
  const inputs = sent.filter(({ type }) => type === "USER_INPUT");
  assert.equal(inputs.length, 2);
  assert.deepEqual(inputs[0], inputs[1]);
  assert.equal(inputs[0].text, "[已脱敏] [已脱敏] password=[已脱敏]");
  assert.equal("text" in sent.find(({ type }) => type === "SESSION_OUTPUT"), false);
  assert.doesNotMatch(JSON.stringify(sent), /fixture-login-value|fixture-model-value|test-secret/);
});

test("metadata-only capture keeps a bounded queue without blocking later conversations", async (t) => {
  const { scope, question, answer, end } = harness(t);
  let release;
  const { requests } = scope(
    (operation) => {
      if (operation === "events" && !release) {
        return new Promise((resolve) => {
          release = resolve;
        });
      }
    },
    { ...policy, contentEnabled: false, executionReceiptsEnabled: false },
  );
  await setImmediate();
  assert.ok(question("first").modelContext());
  end("first", 1, "aborted");
  await setImmediate();
  assert.ok(release);
  for (let turn = 1; turn <= 200; turn++) {
    assert.ok(question("concurrent", turn).modelContext());
    answer("concurrent", turn, "never transmitted");
    end("concurrent", turn);
  }
  assert.equal(requests.length, 2);
  release(eventResponse());
  await eventually(() => requests.length === 130);
  await setImmediate();
  assert.equal(requests.length, 130);
  assert.ok(
    requests
      .slice(1)
      .every(({ operation, payload }) => operation === "events" && !("text" in payload)),
  );
});

const submittedAt = 1798596000000;
const sessionId = "sample-session-01";

function timing(h, turn = 7, start = submittedAt + 200, submission = submittedAt) {
  const startSeq = turn * 10;
  const id = "question-" + turn;
  const signal = new AbortController().signal;
  const emit = (type, data, time, extra) =>
    h.emit(sessionId, type, { turn, ...data }, { time, ...extra });
  emit(
    "agent/inbox/spliced",
    { inserted: [{ id, source: { kind: "user" }, content: [] }] },
    submission,
  );
  emit("turn/start", {}, start, { seq: startSeq });
  h.observation.claim(sessionId, turn, id);
  h.observation.bindRequest(sessionId, turn, signal);
  const dispatch = () => h.observation.modelRequest(sessionId, signal, "example-agent", "secret");
  const context = dispatch();
  const messageId = sessionId + "-answer-" + turn;
  const visible = (fields) =>
    h.observation.visible({ sessionId, turn, startSeq, startedAt: start, ...fields });
  const finish = (kind = "completed", time = submittedAt + 8200) =>
    emit("turn/end", { reason: { kind } }, time);
  return {
    context,
    dispatch,
    emit,
    visible,
    messageId,
    finish,
    answer: () => h.answer(sessionId, turn, "公开答复"),
  };
}

const payloads = (requests, execution) =>
  requests.flatMap(({ payload }) =>
    payload?.context?.execution_id === execution?.execution_id && payload ? [payload] : [],
  );
const ended = (requests, execution) =>
  payloads(requests, execution).filter((x) => x.type === "EXECUTION_END");
const receipts = (requests, execution) =>
  payloads(requests, execution).filter((x) => x.terminalState);

test("A01 streaming paint, execution end and late final receipt have independent clocks", async (t) => {
  const h = harness(t);
  const { requests } = h.scope(undefined, { enabled: true, executionReceiptsEnabled: true });
  await setImmediate();
  const run = timing(h);
  assert.ok(run.context);
  run.emit(
    "assistant/live-chunk",
    { chunk: { type: "text-delta", text: "片段" } },
    submittedAt + 600,
  );
  await setImmediate();
  assert.equal(requests.length, 3);
  assert.deepEqual(requests[1].payload, {
    context: run.context,
    agentCode: "example-agent",
    submittedAt,
  });
  run.visible({ firstVisibleAt: submittedAt + 1400 });
  run.emit(
    "assistant/message",
    {
      message: {
        id: "intermediate",
        source: { provider: "gea-analysis" },
        content: [{ type: "text", text: "进度" }, { type: "tool-call" }],
      },
    },
    submittedAt + 3000,
    { surfaceOp: "append" },
  );
  run.answer();
  run.finish();
  await setImmediate();
  const base = { context: run.context, agentCode: "example-agent" };
  const receipt = {
    ...base,
    submittedAt,
    firstVisibleAt: submittedAt + 1400,
    expectedLastSequence: 5,
    terminalState: "SUCCEEDED",
  };
  assert.deepEqual(receipts(requests, run.context), [receipt]);
  run.visible({ messageId: run.messageId, finalVisibleAt: submittedAt + 8350 });
  run.finish();
  await setImmediate();
  assert.deepEqual(receipts(requests, run.context), [
    receipt,
    { ...receipt, finalVisibleAt: submittedAt + 8350 },
  ]);
  assert.deepEqual(ended(requests, run.context), [
    {
      ...base,
      eventId: run.context.execution_id + ".5",
      sequence: 5,
      revision: 0,
      type: "EXECUTION_END",
      status: "SUCCEEDED",
      durationMs: 8000,
    },
  ]);
  assert.equal(requests.length, 9);
  assert.doesNotMatch(JSON.stringify(requests), /进度|公开答复|片段/);
});

test("A02 single presentation and replay, A06 late delivery and identity isolation", async (t) => {
  const h = harness(t);
  const { requests } = h.scope();
  await setImmediate();
  const one = timing(h);
  one.answer();
  one.finish();
  const two = timing(h, 8);
  two.answer();
  const once = {
    firstVisibleAt: submittedAt + 4100,
    finalVisibleAt: submittedAt + 4100,
    messageId: two.messageId,
  };
  two.visible(once);
  two.finish();
  one.visible({ ...once, messageId: one.messageId, startSeq: 80 });
  one.visible({ ...once, messageId: one.messageId });
  one.visible({ ...once, messageId: one.messageId, finalVisibleAt: submittedAt + 4300 });
  two.visible({ ...once, firstVisibleAt: submittedAt + 5000 });
  const three = timing(h, 9);
  three.answer();
  three.finish();
  await setImmediate();
  assert.notEqual(one.context.execution_id, two.context.execution_id);
  assert.equal(receipts(requests, one.context).length, 2);
  assert.equal(receipts(requests, two.context).length, 1);
  for (const run of [one, two]) {
    const last = receipts(requests, run.context).at(-1);
    assert.equal(last.finalVisibleAt, once.firstVisibleAt);
    assert.equal(last.firstVisibleAt, once.firstVisibleAt);
  }
  const next = h.scope();
  three.visible({ ...once, messageId: three.messageId });
  await setImmediate();
  assert.equal(next.requests.length, 1);
  assert.equal(receipts(requests, three.context).length, 1);
});

test("A03 failures before output, A04 interrupted visible output, A05 parallel tools and retry", async (t) => {
  const h = harness(t);
  const { requests } = h.scope();
  await setImmediate();
  let turn = 1;
  for (const [kind, state] of [
    ["aborted", "CANCELLED"],
    ["blocked", "REJECTED"],
    ["error", "FAILED"],
  ]) {
    const run = timing(h, turn++);
    run.finish(kind);
    await setImmediate();
    assert.equal(ended(requests, run.context)[0].durationMs, 8000);
    assert.equal(ended(requests, run.context)[0].status, state);
    const [receipt] = receipts(requests, run.context);
    assert.equal(receipt.terminalState, state);
    assert.ok(!("firstVisibleAt" in receipt || "finalVisibleAt" in receipt));
  }
  const run = timing(h);
  const tools = ["a", "b"].map((callId) => {
    run.emit("tool/call", { callId }, submittedAt + 400);
    return h.observation.startTool(sessionId, callId, "example");
  });
  tools.forEach((done) => done("SUCCEEDED"));
  run.emit("step/start", { step: 2 }, submittedAt + 1000);
  assert.deepEqual(run.dispatch(), run.context);
  run.visible({ firstVisibleAt: submittedAt + 1300 });
  run.answer();
  run.finish("aborted");
  run.visible({ messageId: run.messageId, finalVisibleAt: submittedAt + 8350 });
  await setImmediate();
  assert.equal(ended(requests, run.context)[0].durationMs, 8000);
  assert.equal(receipts(requests, run.context)[0].firstVisibleAt, submittedAt + 1300);
  assert.ok(receipts(requests, run.context).every((r) => !("finalVisibleAt" in r)));
});

test("A07 zero, invalid clocks and uncorrelated render observations", async (t) => {
  const h = harness(t);
  const { requests } = h.scope();
  await setImmediate();
  for (const [turn, elapsed] of [0, -1, 86400000, 86400001, 0.5].entries()) {
    const start = submittedAt + 200;
    const run = timing(h, turn + 1, start);
    run.visible({ startSeq: 777, firstVisibleAt: start });
    run.visible({ firstVisibleAt: submittedAt - 1 });
    run.visible({ firstVisibleAt: Date.now() + 360000 });
    run.answer();
    run.finish("completed", start + elapsed);
    run.visible({ messageId: "wrong", finalVisibleAt: start + 500 });
    await setImmediate();
    const event = ended(requests, run.context)[0];
    if (elapsed === 0 || elapsed === 86400000) assert.equal(event.durationMs, elapsed);
    else assert.ok(!("durationMs" in event));
    assert.equal(receipts(requests, run.context).length, 1);
    assert.ok(!("firstVisibleAt" in receipts(requests, run.context)[0]));
    assert.ok(!("finalVisibleAt" in receipts(requests, run.context)[0]));
  }
  const invalid = timing(h, 8, submittedAt, 1798596000);
  invalid.finish();
  await setImmediate();
  assert.equal(receipts(requests, invalid.context).length, 0);
  assert.equal(ended(requests, invalid.context)[0].durationMs, 8200);
});

test("A08 disabled capture, no receipts, forbidden, offline and 503 retry preserve one logical end", async (t) => {
  const h = harness(t);
  const denied = h.scope(undefined, { ...policy, enabled: false });
  await setImmediate();
  timing(h).finish();
  await setImmediate();
  assert.equal(denied.requests.length, 1);
  let tries = 0;
  const { requests } = h.scope(
    (operation, payload) => {
      if (payload?.type === "USER_INPUT") return new Response(null, { status: 403 });
      if (payload?.type === "EXECUTION_END") {
        tries++;
        if (tries === 1) return Promise.reject(Error("offline"));
        if (tries === 2) return new Response(null, { status: 503 });
      }
    },
    { ...policy, executionReceiptsEnabled: false },
  );
  await setImmediate();
  const run = timing(h);
  run.finish();
  await eventually(() => tries === 3);
  const events = ended(requests, run.context);
  assert.equal(requests.length, 5);
  assert.equal(events[0].durationMs, 8000);
  assert.deepEqual(events, [events[0], events[0], events[0]]);
});

test("A08 switching receipts off while a turn runs preserves its execution duration", async (t) => {
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  const h = harness(t);
  let enabled = true;
  const { requests } = h.scope((operation) =>
    operation === "capture-policy"
      ? reply({ ...policy, executionReceiptsEnabled: enabled })
      : undefined,
  );
  await setImmediate();
  const run = timing(h);
  await setImmediate();
  enabled = false;
  now += 300001;
  h.emit("other", "agent/inbox/spliced", {
    inserted: [{ source: { kind: "user" }, id: "refresh", content: [] }],
  });
  await setImmediate();
  run.finish();
  await setImmediate();
  assert.equal(ended(requests, run.context)[0]?.durationMs, 8000);
  assert.equal(receipts(requests, run.context).length, 0);
});

test("A07 deferring until policy resolution keeps source timings and valid final-only paint", async (t) => {
  const h = harness(t);
  const gate = Promise.withResolvers();
  const { requests } = h.scope((operation) =>
    operation === "capture-policy" ? gate.promise : undefined,
  );
  await setImmediate();
  const run = timing(h);
  run.answer();
  run.finish();
  run.visible({
    firstVisibleAt: submittedAt - 10,
    messageId: run.messageId,
    finalVisibleAt: submittedAt + 8350,
  });
  gate.resolve(reply(policy));
  await eventually(() => requests.some((x) => x.payload?.finalVisibleAt));
  const bodies = requests.map((r) => r.payload).filter(Boolean);
  const [end] = bodies.filter((x) => x.type === "EXECUTION_END");
  const last = bodies.at(-1);
  assert.equal(end.durationMs, 8000);
  assert.equal(last.finalVisibleAt, submittedAt + 8350);
  assert.ok(!("firstVisibleAt" in last));
  assert.equal(last.expectedLastSequence, end.sequence);
  assert.deepEqual(last.context, end.context);
});
