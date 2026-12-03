import assert from "node:assert/strict";
import { setImmediate, setTimeout } from "node:timers/promises";
import test from "node:test";
import { AiObservation, redactObservationText } from "../src/host/ai-observation.ts";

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
    if (condition()) return;
    await setTimeout(10);
  }
  assert.ok(condition());
}

function harness(t) {
  const observation = new AiObservation(() => {});
  t.after(() => observation.dispose());
  function scope(onRequest, options = policy) {
    const requests = [];
    const owner = new AbortController();
    observation.setScope({
      signal: owner.signal,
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
  await eventually(() => requests.some((item) => item.payload?.terminalState === "SUCCEEDED"));
  assert.ok(requests.every(({ payload }) => payload?.context.conversation_id !== "before-policy"));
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
