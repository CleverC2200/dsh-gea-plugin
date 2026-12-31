import test from "node:test";
import { GeaRequestCapture } from "./helpers/feedback-capture.mjs";
import assert from "node:assert/strict";
import { build } from "esbuild";
import { createRequire } from "node:module";
import { setImmediate } from "node:timers/promises";
import { Context } from "@deepseek-ai/cordis";
import { LlmRuntime } from "@deepseek-ai/dsh-llm";
import { AiObservation } from "../src/host/ai-observation.ts";

const compiled = await build({
  entryPoints: ["src/host/gea-model.ts"],
  bundle: true,
  write: false,
  platform: "node",
  format: "cjs",
  packages: "external",
});
const mod = { exports: {} };
new Function("require", "module", "exports", compiled.outputFiles[0].text)(
  createRequire(import.meta.url),
  mod,
  mod.exports,
);
const { GeaModelAdapter } = mod.exports;

test("GEA model recovery uses a bounded Core policy without retrying protocol or permanent failures", () => {
  const policy = new GeaModelAdapter({}).providerRetryPolicy("gea-analysis");
  assert.equal(policy.mode, "normal");
  assert.equal(policy.maxRetries, 2);
  for (const code of ["SERVER", "TIMEOUT", "TRANSPORT", "RATE_LIMIT"])
    assert.ok(policy.retryableCodes.includes(code));
  for (const code of [
    "GEA_MODEL_GATEWAY_ERROR",
    "GEA_MODEL_HTTP_403",
    "GEA_MODEL_INVALID_TOOL_CALL",
    "PROVIDER_PROTOCOL",
  ])
    assert.ok(!policy.retryableCodes.includes(code));
});

test("actual LlmRuntime receives route capacity and leaves unknown model capacity unknown", async (t) => {
  const ctx = new Context();
  t.after(() => ctx.fiber.dispose());
  const runtime = new LlmRuntime(ctx);
  runtime.registerAdapter(
    ["gea-analysis"],
    new GeaModelAdapter({
      config: { analysisAgentCode: "fixture" },
      modelRoute: async () => ({
        names: { known: "Known", unknown: "Unknown" },
        contextWindows: { known: 262144 },
      }),
    }),
  );
  assert.deepEqual((await runtime.resolveModelInfo("gea-analysis", "known")).context, {
    contextWindow: 262144,
  });
  assert.equal((await runtime.resolveModelInfo("gea-analysis", "unknown")).context, undefined);
});

test("the default catalog, model metadata and inference use workbench while scoped inference keeps its Consumer", async (t) => {
  t.mock.method(console, "info", () => {});
  const routed = [];
  const authorized = [];
  const transported = [];
  const identity = new AbortController();
  const business = {
    capture: new GeaRequestCapture(
      "",
      () => undefined,
      () => "https://fixture.invalid",
    ),
    config: {
      analysisAgentCode: "sales_forecast",
      modelRequestTimeoutMs: 1000,
    },
    identitySignal: () => identity.signal,
    assertExecutionAllowed: (consumer) => authorized.push(consumer),
    modelRoute: async (_signal, consumer) => {
      routed.push(consumer);
      return {
        agentCode: consumer,
        models: ["fixture"],
        names: { fixture: "Fixture" },
        baseUrl: "https://fixture.invalid",
        secret: "fixture-only",
      };
    },
    fetchExternal: async (_url, init) => {
      transported.push(new Headers(init.headers).get("X-GEA-Agent-Code"));
      return new Response(
        'data: {"choices":[{"index":0,"delta":{"content":"answer"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
        { headers: { "Content-Type": "text/event-stream" } },
      );
    },
  };
  const adapter = new GeaModelAdapter(business);
  assert.deepEqual(await adapter.listModels("gea-analysis"), [
    { provider: "gea-analysis", id: "gea-auto", name: "自动" },
    { provider: "gea-analysis", id: "fixture", name: "Fixture" },
  ]);
  assert.equal((await adapter.resolveModel("gea-analysis", "fixture")).name, "Fixture");
  for (const consumer of [undefined, "sales_forecast", "branch-inventory"]) {
    const scoped = consumer
      ? new GeaModelAdapter(business, async () => ({
          consumerCode: consumer,
          signal: identity.signal,
        }))
      : adapter;
    const chunks = [];
    for await (const chunk of scoped.stream({
      provider: "gea-analysis",
      model: "fixture",
      messages: [],
    }))
      chunks.push(chunk);
    assert.equal(chunks.at(-1).reason.kind, "stop");
  }
  assert.deepEqual(routed, [
    "workbench",
    "workbench",
    "workbench",
    "sales_forecast",
    "branch-inventory",
  ]);
  assert.deepEqual(authorized, ["workbench", "sales_forecast", "branch-inventory"]);
  assert.deepEqual(transported, authorized);
});

test("the actual GEA adapter sends the execution association and streams while the receipt is stalled", async (t) => {
  t.mock.method(console, "info", () => {});
  const ctx = new Context();
  const runtime = new LlmRuntime(ctx);
  const identity = new AbortController();
  const observation = new AiObservation(() => {});
  t.after(() => {
    observation.dispose();
    ctx.fiber.dispose();
  });
  let stalledReceipt;
  observation.setScope({
    signal: identity.signal,
    redact: (value) => value,
    request: async (path, signal) => {
      if (path.endsWith("/capture-policy")) {
        return Response.json({
          success: true,
          result: {
            enabled: true,
            contentEnabled: false,
            executionReceiptsEnabled: true,
            maxTextBytes: 0,
          },
        });
      }
      stalledReceipt = signal;
      return new Promise((_, reject) => signal.addEventListener("abort", reject, { once: true }));
    },
  });
  await setImmediate();
  const dispatch = new AbortController();
  const submission = {
    id: "message-1",
    source: { kind: "user" },
    content: [{ type: "text", text: "question" }],
  };
  observation.sessionEvent("session-1", {
    type: "agent/inbox/spliced",
    time: Date.now(),
    data: { inserted: [submission] },
  });
  observation.sessionEvent("session-1", { type: "turn/start", data: { turn: 1 } });
  observation.claim("session-1", 1, submission.id);
  observation.bindRequest("session-1", 1, dispatch.signal);
  const sent = [];
  const business = {
    capture: new GeaRequestCapture(
      "",
      () => undefined,
      () => "https://fixture.invalid",
    ),
    config: { modelRequestTimeoutMs: 1000 },
    identitySignal: () => identity.signal,
    assertExecutionAllowed() {},
    modelRoute: async (_signal, agentCode) => ({
      agentCode,
      models: ["fixture"],
      names: { fixture: "Fixture" },
      baseUrl: "https://fixture.invalid",
      secret: "fixture-only",
    }),
    fetchExternal: async (_url, init) => {
      sent.push({
        agentCode: new Headers(init.headers).get("X-GEA-Agent-Code"),
        body: JSON.parse(init.body),
      });
      return new Response(
        'data: {"choices":[{"index":0,"delta":{"content":"answer"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
        { headers: { "Content-Type": "text/event-stream" } },
      );
    },
  };
  runtime.registerAdapter(
    ["gea-analysis"],
    new GeaModelAdapter(business, undefined, undefined, observation),
  );
  for (const purpose of [undefined, undefined, "session-title"]) {
    const chunks = [];
    for await (const chunk of runtime.stream({
      purpose,
      provider: "gea-analysis",
      model: "fixture",
      messages: [],
      sessionId: "session-1",
      signal: dispatch.signal,
    }))
      chunks.push(chunk);
    assert.equal(chunks.at(-1).reason.kind, "stop");
    await setImmediate();
  }
  assert.equal(stalledReceipt?.aborted, false);
  assert.deepEqual(
    sent.map(({ agentCode }) => agentCode),
    ["workbench", "workbench", "workbench"],
  );
  assert.equal(sent[0].body.gea_context.conversation_id, "session-1");
  assert.equal(sent[0].body.gea_context.turn_id, "1");
  assert.deepEqual(sent[0].body.gea_context, sent[1].body.gea_context);
  assert.equal("gea_context" in sent[2].body, false);
});

test("GEA sends image-only and mixed history as ordered image_url blocks on every attempt", async (t) => {
  t.mock.method(console, "info", () => {});
  const ctx = new Context();
  t.after(() => ctx.fiber.dispose());
  const runtime = new LlmRuntime(ctx);
  const bodies = [];
  const reads = [];
  const data = Buffer.from("UklGRgwAAABXRUJQVlA4TA==", "base64");
  const attachment = {
    attachmentId: "sha256:" + "b".repeat(64),
    mediaType: "image/webp",
    width: 1,
    height: 1,
    bytes: data.length,
  };
  const identity = new AbortController();
  const business = {
    capture: new GeaRequestCapture(
      "",
      () => undefined,
      () => "https://fixture.invalid",
    ),
    config: { analysisModelPriority: ["text", "vision"], modelRequestTimeoutMs: 1000 },
    identitySignal: () => identity.signal,
    assertExecutionAllowed() {},
    modelRoute: async (_signal, agentCode) => ({
      agentCode,
      models: ["vision", "text"],
      names: { vision: "Vision", text: "Text" },
      imageInputs: new Map([
        [
          "vision",
          { formats: ["webp"], withTools: true, count: 2, fileBytes: 100, totalBytes: 100 },
        ],
      ]),
      baseUrl: "https://fixture.invalid",
      secret: "fixture-only",
    }),
    fetchExternal: async (_url, init) => {
      bodies.push(JSON.parse(init.body));
      return new Response(
        'data: {"choices":[{"index":0,"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
        { headers: { "Content-Type": "text/event-stream" } },
      );
    },
  };
  runtime.registerAdapter(
    ["gea-analysis"],
    new GeaModelAdapter(business, undefined, async (ref) => {
      reads.push(ref);
      return { data };
    }),
  );
  const user = (content) => ({ role: "user", source: { kind: "user" }, content });
  const image = { type: "image", attachment };
  const text = (text) => ({ type: "text", text });
  const dispatch = async (model, messages) => {
    const chunks = [];
    for await (const chunk of runtime.stream({ provider: "gea-analysis", model, messages }))
      chunks.push(chunk);
    return chunks.at(-1).reason.kind;
  };

  const imageOnly = user([image]);
  const picture = {
    type: "image_url",
    image_url: { url: "data:image/webp;base64," + data.toString("base64") },
  };
  assert.equal(await dispatch("vision", [imageOnly]), "stop");
  assert.deepEqual(bodies[0].messages, [{ role: "user", content: [picture] }]);

  const history = [imageOnly, user([text("before"), image, text("after")]), user([text("next")])];
  assert.equal(await dispatch("vision", history), "stop");
  assert.equal(await dispatch("vision", history), "stop");
  assert.deepEqual(bodies[1].messages, [
    { role: "user", content: [picture] },
    { role: "user", content: [text("before"), picture, text("after")] },
    { role: "user", content: "next" },
  ]);
  assert.deepEqual(bodies[2], bodies[1]);
  assert.equal(reads.length, 3);
  assert.equal(await dispatch("text", [imageOnly]), "error");
  assert.equal(await dispatch("vision", [imageOnly, imageOnly, imageOnly]), "error");
  assert.equal(bodies.length, 3);
  assert.equal(reads.length, 3);
  assert.equal(await dispatch("gea-auto", [imageOnly]), "stop");
  assert.equal(bodies[3].model, "vision");
  assert.equal(reads.length, 4);
});

function autoFixture(t, respond, priority = ["removed", "b", "b", "c", "a"]) {
  t.mock.method(console, "info", () => {});
  let identity = new AbortController();
  const owner = new AbortController();
  const calls = [];
  const allowed = [];
  const route = {
    agentCode: "sales_forecast",
    models: ["a", "b", "c"],
    names: { a: "A", b: "B", c: "C" },
    contextWindows: { a: 65536, b: 131072, c: 32768 },
    baseUrl: "https://fixture.invalid",
    secret: "fixture-only",
  };
  const business = {
    config: {
      analysisModel: "c",
      ...(priority === null ? {} : { analysisModelPriority: priority }),
      modelRequestTimeoutMs: 1000,
    },
    capture: new GeaRequestCapture(
      "",
      () => undefined,
      () => "https://fixture.invalid",
    ),
    identitySignal: () => identity.signal,
    assertExecutionAllowed: (consumer) => allowed.push(consumer),
    modelRoute: async () => route,
    expireModelLogin: () => identity.abort(),
    fetchExternal: async (_url, init) => {
      const body = JSON.parse(init.body);
      assert.equal(new Headers(init.headers).get("X-GEA-Agent-Code"), route.agentCode);
      calls.push(body.model);
      return respond(body, { identity, owner, route });
    },
  };
  const adapter = new GeaModelAdapter(business, async () => ({
    consumerCode: route.agentCode,
    signal: owner.signal,
  }));
  const run = (model = "gea-auto", extra = {}) =>
    Array.fromAsync(
      adapter.stream({
        provider: "gea-analysis",
        model,
        messages: [],
        reasoningEffort: "max",
        ...extra,
      }),
    );
  return {
    calls,
    allowed,
    run,
    adapter,
    route,
    switchIdentity() {
      identity.abort();
      identity = new AbortController();
    },
  };
}

function unavailable(status) {
  return Response.json({ error: { code: "unavailable" } }, { status });
}

function streamReply(data) {
  return new Response(data, { headers: { "Content-Type": "text/event-stream" } });
}

function success() {
  return streamReply(
    'data: {"choices":[{"index":0,"delta":{"content":"answer"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
  );
}

test("auto orders authorized models once per request and sends only real IDs with the selected effort", async (t) => {
  const f = autoFixture(t, (body) => {
    assert.equal(body.extra_params.reasoning_effort, "max");
    return body.model === "b"
      ? unavailable(429)
      : body.model === "c"
        ? unavailable(503)
        : success();
  });
  const auto = await f.adapter.resolveModel("gea-analysis", "gea-auto");
  assert.equal(auto.name, "自动");
  assert.equal(auto.context.contextWindow, 32768);
  delete f.route.contextWindows.c;
  assert.equal((await f.adapter.resolveModel("gea-analysis", "gea-auto")).context, undefined);
  for (let i = 0; i < 2; i++) {
    const chunks = await f.run();
    assert.deepEqual(
      chunks.filter((c) => c.type === "text-delta").map((c) => c.text),
      ["answer"],
    );
  }
  assert.deepEqual(f.calls, ["b", "c", "a", "b", "c", "a"]);
  assert.deepEqual(f.allowed, Array(6).fill("sales_forecast"));
});

test("explicit selection never falls through, including a model outside the consumer list", async (t) => {
  const f = autoFixture(t, () => unavailable(503));
  await assert.rejects(f.run("a"), { code: "SERVER" });
  await assert.rejects(f.run("removed"), { code: "MODEL_NOT_FOUND" });
  assert.deepEqual(f.calls, ["a"]);
});

test("auto stops after its configured candidates and keeps other models available manually", async (t) => {
  const f = autoFixture(t, (body) => (body.model === "a" ? success() : unavailable(502)), [
    "b",
    "c",
  ]);
  f.route.contextWindows.a = 1024;
  const listed = await f.adapter.listModels("gea-analysis");
  assert.deepEqual(
    listed.map((row) => row.id),
    ["gea-auto", "a", "b", "c"],
  );
  assert.equal(
    (await f.adapter.resolveModel("gea-analysis", "gea-auto")).context.contextWindow,
    32768,
  );
  await assert.rejects(f.run(), { code: "GEA_AUTO_MODELS_EXHAUSTED" });
  assert.deepEqual(f.calls, ["b", "c"]);
  await f.run("a");
  assert.deepEqual(f.calls, ["b", "c", "a"]);
});

test("an empty or entirely unauthorized automatic list never falls back to a manual model", async (t) => {
  for (const priority of [[], ["not-granted", "gea-auto"]]) {
    const f = autoFixture(t, success, priority);
    assert.equal((await f.adapter.resolveModel("gea-analysis", "gea-auto")).context, undefined);
    await assert.rejects(f.run(), { code: "MODEL_NOT_FOUND", message: /手动/ });
    assert.deepEqual(f.calls, []);
    await f.run("c");
    assert.deepEqual(f.calls, ["c"]);
  }
});

test("auto follows the company list across every authorization subset and skips an unavailable model", async (t) => {
  const order = ["2102773062849409026", "2117565766976290817", "2120482523584040961"];
  const manual = "2085162185715609601";
  for (let mask = 0; mask < 8; mask++) {
    const eligible = order.filter((_, index) => mask & (1 << index));
    const f = autoFixture(t, () => unavailable(404), null);
    f.route.models = [manual, ...eligible.toReversed(), "2108520072118464514"];
    await assert.rejects(f.run(), {
      code: eligible.length ? "GEA_AUTO_MODELS_EXHAUSTED" : "MODEL_NOT_FOUND",
    });
    assert.deepEqual(f.calls, eligible);
  }
});

test("automatic requests never continue under a different identity or after cancellation", async (t) => {
  for (const kind of ["identity", "owner", "caller"]) {
    const caller = new AbortController();
    const f = autoFixture(t, (_, sources) => {
      ({ ...sources, caller })[kind].abort();
      return unavailable(503);
    });
    await assert.rejects(f.run("gea-auto", { signal: caller.signal }), { name: "AbortError" });
    assert.deepEqual(f.calls, ["b"]);
  }
});

test("permanent failures stop automatic routing", async (t) => {
  for (const status of [400, 401, 403, 422]) {
    const f = autoFixture(t, () => unavailable(status));
    await assert.rejects(f.run());
    assert.deepEqual(f.calls, ["b"]);
  }
});

test("auto does not splice another model into a partial response", async (t) => {
  const f = autoFixture(t, () =>
    streamReply(
      'data: {"choices":[{"index":0,"delta":{"content":"first"}}]}\n\ndata: {"error":{"code":"MODEL_UPSTREAM_UNAVAILABLE"}}\n\n',
    ),
  );
  await assert.rejects(f.run(), { code: "GEA_AUTO_MODEL_INTERRUPTED" });
  assert.deepEqual(f.calls, ["b"]);
});

test("auto skips a candidate withdrawn during a failed request and ignores new additions until the next request", async (t) => {
  const f = autoFixture(
    t,
    (body, { route }) => {
      if (body.model !== "b") return success();
      route.models = ["new", "a"];
      return unavailable(503);
    },
    ["b", "c", "new", "a"],
  );
  await f.run();
  assert.deepEqual(f.calls, ["b", "a"]);
  await f.run();
  assert.deepEqual(f.calls, ["b", "a", "new"]);
});

test("a missing response body or an empty event stream advances to the next candidate", async (t) => {
  const f = autoFixture(t, (body) => {
    if (body.model === "b") return new Response(null, { status: 204 });
    if (body.model === "c") return streamReply("");
    return success();
  });
  await f.run();
  assert.deepEqual(f.calls, ["b", "c", "a"]);
});

test("automatic compaction discards a partial summary before switching", async (t) => {
  const f = autoFixture(t, (body) =>
    body.model === "b"
      ? streamReply('data: {"choices":[{"index":0,"delta":{"content":"discard"}}]}\n\n')
      : success(),
  );
  const chunks = await f.run("gea-auto", { purpose: "compaction" });
  assert.deepEqual(
    chunks.filter((chunk) => chunk.type === "text-delta").map((chunk) => chunk.text),
    ["answer"],
  );
  assert.deepEqual(f.calls, ["b", "c"]);
});

test("an upstream failure before the first delta leaves only the successful model's blocks", async (t) => {
  const f = autoFixture(t, (body) =>
    body.model === "b"
      ? streamReply('data: {"error":{"code":"MODEL_UPSTREAM_UNAVAILABLE"}}\n\n')
      : success(),
  );
  const chunks = await f.run();
  assert.deepEqual(f.calls, ["b", "c"]);
  assert.deepEqual(
    chunks.map((chunk) => chunk.type),
    ["block-start", "text-delta", "block-end", "finish"],
  );
});

test("automatic failover cannot switch to a different business consumer", async (t) => {
  const f = autoFixture(t, (_, { route }) => {
    route.agentCode = "other";
    return unavailable(503);
  });
  await assert.rejects(f.run(), { code: "GEA_MODEL_CONSUMER_CHANGED" });
  assert.deepEqual(f.calls, ["b"]);
});

test("auto cools after two consecutive transient failures, manual requests bypass the five minute wait", async (t) => {
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  const f = autoFixture(t, (body) => (body.model === "b" ? unavailable(503) : success()));
  for (let i = 0; i < 2; i++) {
    const result = await f.run();
    assert.deepEqual(result.at(-1).replayState.response.geaModel, { id: "c", name: "C" });
  }
  await assert.rejects(f.run("b"), { code: "SERVER" });
  now += 299999;
  await f.run();
  assert.deepEqual(f.calls, ["b", "c", "b", "c", "b", "c"]);
  now++;
  await f.run();
  await f.run();
  assert.deepEqual(f.calls.slice(6), ["b", "c", "b", "c"]);
});

test("successful auto responses reset consecutive failures and identify the real model", async (t) => {
  let count = 0;
  const f = autoFixture(t, (body) =>
    body.model === "b" && ++count % 2 === 1 ? unavailable(429) : success(),
  );
  for (const expected of ["c", "b", "c", "b"]) {
    const chunks = await f.run();
    assert.equal(chunks.at(-1).replayState.response.geaModel.id, expected);
  }
  const direct = await f.run("a");
  assert.deepEqual(direct.at(-1).replayState.response.geaModel, { id: "a", name: "A" });
  assert.equal((await f.run("a", { purpose: "session-title" })).at(-1).replayState, undefined);
});

test("cooldown is isolated by consumer and identity, and never admits unlisted models", async (t) => {
  const f = autoFixture(t, (body) => (body.model === "a" ? success() : unavailable(503)), ["b"]);
  for (let i = 0; i < 2; i++) await assert.rejects(f.run(), { code: "GEA_AUTO_MODELS_EXHAUSTED" });
  await assert.rejects(f.run(), { code: "GEA_AUTO_MODELS_COOLING" });
  assert.deepEqual(f.calls, ["b", "b"]);
  await f.run("a");
  f.route.agentCode = "workbench";
  await assert.rejects(f.run(), { code: "GEA_AUTO_MODELS_EXHAUSTED" });
  f.route.agentCode = "sales_forecast";
  await assert.rejects(f.run(), { code: "GEA_AUTO_MODELS_COOLING" });
  f.switchIdentity();
  await assert.rejects(f.run(), { code: "GEA_AUTO_MODELS_EXHAUSTED" });
  assert.deepEqual(f.calls, ["b", "b", "a", "b", "b"]);
});

test("denials cannot start a cooldown or switch automatic candidates", async (t) => {
  const f = autoFixture(t, () => unavailable(403));
  for (let i = 0; i < 3; i++) await assert.rejects(f.run(), { code: "GEA_MODEL_HTTP_403" });
  assert.deepEqual(f.calls, ["b", "b", "b"]);
});
