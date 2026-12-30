import { answerVisibilityPath } from "../src/shared/ai-answer-visibility.ts";
import { stockMcpRoute, stockState } from "./fixtures/branch-stock.mjs";
import test from "./fixtures/source-test.mjs";
import assert from "node:assert/strict";
import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { readProfileSources } from "./fixtures/profile-inputs.mjs";
import { resolve } from "node:path";
import { profile, readSession, until } from "./profile.mjs";
import { fixtureWorkbench } from "./fixtures/workbench-profile.mjs";

test(
  "GEA personal model preserves text and terminal states through the real profile",
  { timeout: 90000 },
  async (t) => {
    const workbench = (await readProfileSources(process.env.GEA_TEST_SOURCE_INPUTS)).find(
      (source) => source.repo === "dsh-agent-workbench",
    );
    const apsFixture = await mkdtemp(resolve(tmpdir(), "gea-model-aps-mock-"));
    t.after(() => rm(apsFixture, { recursive: true, force: true }));
    await cp(resolve(workbench.assetRoot, "lib/business/inventory-apsplan"), apsFixture, {
      recursive: true,
    });
    for (const [file, update] of [
      [
        "plugin.json",
        (value) => {
          value.mode = "mock";
        },
      ],
      [
        "capability.json",
        (value) => {
          value.data.mock = true;
        },
      ],
      [
        "mcp.json",
        (value) => {
          value.capabilities = [];
        },
      ],
    ]) {
      const path = resolve(apsFixture, file);
      const value = JSON.parse(await readFile(path, "utf8"));
      update(value);
      await writeFile(path, JSON.stringify(value));
    }
    const qwen = "2117565766976290817";
    const glm = "2120482523584040961";
    const app = await profile(t, {
      beforeStart: fixtureWorkbench([apsFixture]),
      config: () => ({
        cubeMcpCodes: { production: "cube" },
        modelRequestTimeoutMs: 1000,
        analysis: {
          mode: "model",
          source: "gea",
          agentCode: "sales_forecast",
          model: "obsolete-configured-model",
          contextWindow: 32768,
          maxTokens: 2048,
        },
      }),
    });
    let mode = "stop";
    let held;
    let heldClosed = false;
    const modelRequests = [];
    const capture = [];
    const mcpState = stockState();
    const parts = ["源数据：", "数量差额 1.11。", "仅依据当前计划。"];
    const event = (value) => "data: " + JSON.stringify(value) + "\r\n\r\n";
    app.route((request, response, reply) => {
      const path = request.url.pathname;
      if (path.startsWith("/gea/ai/ops/self/conversations/")) {
        capture.push(request);
        if (path.endsWith("/capture-policy"))
          reply({
            success: true,
            result: {
              enabled: true,
              contentEnabled: false,
              maxTextBytes: 0,
              executionReceiptsEnabled: true,
            },
          });
        else if (path.endsWith("/events"))
          reply({ success: true, result: { accepted: true, durability: "VOLATILE" } }, 202);
        else if (path.endsWith("/execution-receipts"))
          reply({ success: true, result: { recorded: true } });
        else reply({ success: false }, 400);
        return true;
      }
      if (stockMcpRoute(request, response, reply, mcpState)) return true;
      if (path === "/gea/aidata/user-agent-credential/my/list") {
        reply({
          success: true,
          result: {
            records: [{ id: "credential-1", status: "ACTIVE" }],
            total: 1,
          },
        });
        return true;
      }
      if (path === "/gea/aidata/user-agent-credential/my/claim") {
        reply({
          success: true,
          result: {
            credentialId: "credential-1",
            status: "ACTIVE",
            baseUrl: app.base + "/personal",
            secret: "fixture-personal-model-secret",
          },
        });
        return true;
      }
      if (path === "/gea/airag/airagModel/queryById") {
        reply({
          success: true,
          result: {
            id: "fixture-gea-model",
            name: "GEA 测试模型",
            apiKey: "metadata-secret",
          },
        });
        return true;
      }
      if (path === "/personal/models") {
        reply({
          data: [
            { id: "fixture-gea-model" },
            { id: glm, name: "glm-5.3-flash", contextWindow: 32768 },
            { id: qwen, name: "qwen3.8-flash", contextWindow: 32768 },
          ],
        });
        return true;
      }
      if (path !== "/personal/chat/completions") return false;
      modelRequests.push(request);
      if (mode === "failover" && JSON.parse(request.body).model === qwen) {
        reply({ error: { code: "MODEL_UPSTREAM_UNAVAILABLE" } }, 503);
        return true;
      }
      response.setHeader("Content-Type", "text/event-stream; charset=utf-8");
      response.write(": heartbeat\r\n\r\n");
      for (const content of mode === "dsml"
        ? [
            '<｜｜DSML｜｜tool_calls><｜｜DSML｜｜invoke name="mcp__gea-gateway__query_business_data">',
          ]
        : parts)
        response.write(
          event({
            choices: [{ index: 0, delta: { content }, finish_reason: null }],
          }),
        );
      if (mode === "hold") {
        held = response;
        response.once("close", () => {
          heldClosed = true;
        });
      } else if (mode === "truncated") response.end();
      else if (mode === "done-only") response.end("data: [DONE]\r\n\r\n");
      else
        response.end(
          event({
            choices: [
              {
                index: 0,
                delta: {},
                finish_reason: mode === "dsml" || mode === "failover" ? "stop" : mode,
              },
            ],
          }) + "data: [DONE]\r\n\r\n",
        );
      return true;
    });
    await app.login();
    const discovered = await app.rpc("model/discover");
    assert.equal(discovered.ok, true, JSON.stringify(discovered));
    assert.deepEqual(discovered.value, {
      models: ["gea-auto", "fixture-gea-model", glm, qwen],
      selected: "fixture-gea-model",
      names: {
        "gea-auto": "自动",
        "fixture-gea-model": "GEA 测试模型",
        [glm]: "glm-5.3-flash",
        [qwen]: "qwen3.8-flash",
      },
      selectedName: "GEA 测试模型",
    });
    assert.ok(!JSON.stringify(discovered).includes("fixture-personal-model-secret"));
    const page = (await app.rpc("plans")).value;
    const select = { queryId: page.queryId, planId: page.records[0].planId };
    const submit = async () => {
      const prepared = await app.rpc("prepare", select);
      assert.equal(prepared.ok, true, JSON.stringify(prepared));
      const sent = await app.rpc("submit", {
        previewId: prepared.value.previewId,
      });
      assert.equal(sent.ok, true, JSON.stringify(sent));
      return sent.value.sessionId;
    };
    const ended = (id) =>
      until(
        () => readSession(app.runtime, id),
        (rows) => rows.some((row) => row.type === "turn/end"),
      );
    await t.test(
      "the authoritative assistant message retains every streamed text fragment",
      async () => {
        const rows = await ended(await submit());
        const message = rows.find((row) => row.type === "assistant/message");
        assert.ok(message, JSON.stringify(rows));
        assert.deepEqual(message.data.message.source.replayState.response.geaModel, {
          id: "fixture-gea-model",
          name: "GEA 测试模型",
        });
        assert.ok(JSON.stringify(message).includes(parts.join("")), JSON.stringify(message));
        assert.equal(rows.find((row) => row.type === "turn/end").data.reason.kind, "completed");
        assert.equal(modelRequests.length, 1);
        assert.equal(
          modelRequests[0].headers.authorization,
          "Bearer fixture-personal-model-secret",
        );
        assert.equal(modelRequests[0].headers["x-gea-agent-code"], "sales_forecast");
        assert.equal(JSON.parse(modelRequests[0].body).model, "fixture-gea-model");
        const request = JSON.parse(modelRequests[0].body);
        assert.match(
          JSON.stringify(request.messages),
          /你负责销售计划的提报情况、版本明细、需求预测和审批依据分析/,
        );
        assert.ok(
          request.tools.some((tool) => tool.function.name === "skill"),
          "the managed preset must mount the official Skill tool",
        );
        assert.equal(JSON.stringify(rows).includes("fixture-personal-model-secret"), false);
        assert.equal(request.gea_context, undefined);
      },
    );
    await t.test(
      "a direct user prompt correlates model, terminal event and late visible receipt",
      async () => {
        const created = await app.remote("session/create", {
          cwd: app.runtime + "/workspace",
          agentPreset: "gea-readonly",
        });
        const sessionId = created.value.sessionId;
        const selection = await app.remote("session/selectModel", {
          sessionId,
          provider: "gea-analysis",
          model: "fixture-gea-model",
        });
        assert.ok(selection.ok);
        const submitted = await app.remote("session/prompt", {
          sessionId,
          requestId: crypto.randomUUID(),
          mode: "queue",
          content: [{ type: "text", text: "fixture" }],
        });
        assert.ok(submitted.ok);
        const rows = await ended(sessionId);
        const message = rows.find((row) => row.type === "assistant/message");
        const request = JSON.parse(modelRequests.at(-1).body);
        assert.ok(
          request.gea_context,
          JSON.stringify({
            capture: capture.map((r) => r.url.pathname),
            events: rows.map((row) => row.type),
          }),
        );
        const start = rows.find((row) => row.type === "turn/start");
        const end = rows.find((row) => row.type === "turn/end");
        const sent = () =>
          capture.filter((r) => r.method === "POST").map((r) => JSON.parse(r.body));
        await until(() => sent().some((p) => p.terminalState === "SUCCEEDED"), Boolean);
        const context = request.gea_context;
        assert.equal(context.source, "GEA_DSH");
        assert.equal(context.conversation_id, sessionId);
        const [terminal] = sent().filter((p) => p.type === "EXECUTION_END");
        assert.equal(terminal.durationMs, end.time - start.time);
        assert.deepEqual(terminal.context, context);
        const identity = await fetch(app.origin + "/api/gea-html/identity", {
          headers: { Cookie: app.cookie },
        });
        const { scope } = await identity.json();
        const visibleAt = Date.now();
        const report = (owner) =>
          fetch(app.origin + answerVisibilityPath, {
            method: "POST",
            headers: { Cookie: app.cookie, Origin: app.origin, "Content-Type": "application/json" },
            body: JSON.stringify({
              scope: owner,
              sessionId,
              turn: start.data.turn,
              startSeq: start.seq,
              startedAt: start.time,
              firstVisibleAt: visibleAt,
              messageId: message.data.message.id,
              finalVisibleAt: visibleAt,
            }),
          });
        assert.equal((await report("stale")).status, 409);
        assert.equal((await report(scope)).status, 204);
        await until(() => sent().some((p) => p.finalVisibleAt === visibleAt), Boolean);
        assert.equal(sent().filter((p) => p.type === "EXECUTION_END").length, 1);
        const [initial, closed, supplement] = sent().filter((p) => p.submittedAt);
        assert.deepEqual(supplement, {
          ...closed,
          firstVisibleAt: visibleAt,
          finalVisibleAt: visibleAt,
        });
        assert.deepEqual(supplement.context, context);
        assert.equal(supplement.submittedAt, initial.submittedAt);
        assert.equal(supplement.expectedLastSequence, terminal.sequence);
        assert.equal(supplement.agentCode, "sales_forecast");
        assert.equal(capture[0].url.search, "");
        for (const r of capture) {
          assert.equal(r.headers["x-tenant-id"], "0");
          assert.equal(r.headers["x-access-token"], "fixture-gea-token");
        }
      },
    );
    await t.test(
      "automatic selection survives discovery, skips ungranted DeepSeek and routes Qwen before GLM",
      async () => {
        const created = await app.remote("session/create", {
          cwd: app.runtime + "/workspace",
          agentPreset: "gea-readonly",
        });
        const sessionId = created.value.sessionId;
        const select = async (model) => {
          const choice = await app.remote("session/selectModel", {
            sessionId,
            provider: "gea-analysis",
            model,
          });
          assert.equal(choice.ok, true, JSON.stringify(choice));
          assert.equal(choice.value.selected.model, model);
          await until(
            () => app.remote("session/modelCatalog"),
            (catalog) => catalog.value?.default.model === model,
          );
        };
        const before = modelRequests.length;
        mode = "failover";
        try {
          await select("gea-auto");
          const refreshed = await app.rpc("model/discover");
          assert.equal(refreshed.value.selected, "gea-auto");
          const prompt = await app.remote("session/prompt", {
            sessionId,
            requestId: crypto.randomUUID(),
            mode: "queue",
            content: [{ type: "text", text: "fixture" }],
          });
          assert.ok(prompt.ok);
          const rows = await ended(sessionId);
          assert.equal(rows.find((row) => row.type === "turn/end").data.reason.kind, "completed");
          assert.deepEqual(
            modelRequests.slice(before).map((request) => JSON.parse(request.body).model),
            [qwen, glm],
          );
          const response = rows.find((row) => row.type === "assistant/message").data.message;
          assert.equal(response.source.model, "gea-auto");
          assert.deepEqual(response.source.replayState.response.geaModel, {
            id: glm,
            name: "glm-5.3-flash",
          });
          assert.equal((await app.rpc("model/discover")).value.selected, "gea-auto");
        } finally {
          mode = "stop";
          await select("fixture-gea-model");
        }
      },
    );
    await t.test(
      "transport EOF and DONE without finish_reason cannot become completed answers",
      async () => {
        for (const failure of ["truncated", "done-only"]) {
          mode = failure;
          const rows = await ended(await submit());
          assert.equal(
            rows.filter((row) => row.type === "assistant/message" && !row.data.interrupted).length,
            0,
            failure,
          );
          assert.notEqual(
            rows.find((row) => row.type === "turn/end").data.reason.kind,
            "completed",
            failure,
          );
          assert.ok(
            rows.some((row) => row.type === "assistant/attempt"),
            failure,
          );
        }
      },
    );
    await t.test(
      "tool syntax in plain text is rejected rather than completed or executed",
      async () => {
        mode = "dsml";
        const rows = await ended(await submit());
        assert.notEqual(rows.find((row) => row.type === "turn/end").data.reason.kind, "completed");
        assert.equal(rows.filter((row) => row.type === "tool/call").length, 0);
        assert.match(JSON.stringify(rows), /GEA_MODEL_TOOL_TEXT/);
        assert.match(JSON.stringify(rows), /PROVIDER_PROTOCOL/);
      },
    );
    await t.test("scoped discovery reports its consumer and rejects unknown presets", async () => {
      const count = modelRequests.length;
      const found = await app.rpc("model/discover", {
        agentPreset: "gea-readonly",
      });
      assert.equal(found.ok, true, JSON.stringify(found));
      assert.equal(found.value.consumerCode, "sales_forecast");
      const capability = JSON.parse(await readFile(resolve(apsFixture, "capability.json"), "utf8"));
      assert.equal(
        capability.data.mock,
        true,
        "this model-admission fixture is explicitly mock-only",
      );
      const discoveryRequests = () =>
        app.requests.filter((request) =>
          /\/user-agent-credential\/my\/(?:list|claim)$|\/personal\/(?:models|chat\/completions)$/.test(
            request.url.pathname,
          ),
        ).length;
      const discoveryCount = discoveryRequests();
      const mock = await app.rpc("model/discover", {
        agentPreset: "gea-html-inventory-apsplan",
      });
      assert.equal(mock.ok, false);
      assert.equal(mock.error.code, "GEA_CAPABILITY_MOCK_ONLY");
      assert.equal(
        discoveryRequests(),
        discoveryCount,
        "mock discovery stops before model and credential transport",
      );
      const unknown = await app.rpc("model/discover", {
        agentPreset: "made-up",
      });
      assert.equal(unknown.ok, false);
      assert.match(JSON.stringify(unknown), /GEA_AGENT_PRESET_UNSUPPORTED/);
      assert.equal(
        discoveryRequests(),
        discoveryCount,
        "unknown presets stop before model and credential transport",
      );
      assert.equal(modelRequests.length, count, "discovery refusals cannot invoke the model");
    });
    await t.test(
      "unsupported model fails with a specific code before a completion request",
      async () => {
        const created = await app.remote("session/create", {
          cwd: app.runtime + "/workspace",
          agentPreset: "gea-readonly",
        });
        const sessionId = created.value.sessionId;
        const count = modelRequests.length;
        const selection = await app.remote("session/selectModel", {
          sessionId,
          provider: "gea-analysis",
          model: "not-allowed",
        });
        if (!selection.ok) {
          assert.equal(selection.error.code, "session/model-unavailable");
          assert.equal(selection.error.details.model, "not-allowed");
          assert.equal(modelRequests.length, count);
          return;
        }
        await app.remote("session/prompt", {
          sessionId,
          requestId: crypto.randomUUID(),
          mode: "queue",
          content: [{ type: "text", text: "fixture" }],
        });
        const rows = await ended(sessionId);
        assert.equal(modelRequests.length, count);
        assert.match(JSON.stringify(rows), /MODEL_NOT_FOUND/);
        assert.notEqual(rows.find((row) => row.type === "turn/end").data.reason.kind, "completed");
      },
    );
    await t.test("length is persisted as max-tokens and retains the partial answer", async () => {
      mode = "length";
      const rows = await ended(await submit());
      assert.equal(rows.find((row) => row.type === "turn/end").data.reason.kind, "max-tokens");
      assert.ok(
        JSON.stringify(rows.find((row) => row.type === "assistant/message")).includes(
          parts.join(""),
        ),
      );
    });
    await t.test(
      "cancelling closes the upstream response and records an aborted turn",
      async () => {
        mode = "hold";
        const id = await submit();
        await until(async () => Boolean(held), Boolean);
        assert.equal((await app.remote("session/cancel", { sessionId: id })).ok, true);
        const rows = await ended(id);
        assert.equal(rows.find((row) => row.type === "turn/end").data.reason.kind, "aborted");
        await until(async () => heldClosed, Boolean);
        assert.ok(
          rows
            .filter((row) => row.type === "assistant/message")
            .every((row) => row.data.interrupted === true),
        );
      },
    );
    await t.test(
      "stream idle timeout preserves partial output and writes bounded diagnostics",
      async () => {
        mode = "hold";
        held = undefined;
        heldClosed = false;
        const id = await submit();
        const rows = await ended(id);
        assert.notEqual(rows.find((row) => row.type === "turn/end").data.reason.kind, "completed");
        assert.match(JSON.stringify(rows), /GEA_NETWORK_TIMEOUT/);
        assert.match(JSON.stringify(rows), /空闲超时/);
        assert.match(JSON.stringify(rows), /心跳/);
        assert.doesNotMatch(JSON.stringify(rows), /这不是参数问题/);
        await until(async () => heldClosed, Boolean);
        const log = await readFile(app.runtime + "/server.log", "utf8");
        const failure = log
          .split("\n")
          .filter((line) => line.includes("GEA_MODEL_FAILURE"))
          .map((line) => {
            try {
              return JSON.parse(line.slice(line.indexOf("{")));
            } catch {
              return null;
            }
          })
          .find((row) => row?.sessionId === id);
        assert.ok(failure, log.slice(-3000));
        assert.equal(failure.code, "TIMEOUT");
        assert.equal(failure.geaCode, "GEA_NETWORK_TIMEOUT");
        assert.equal(failure.stage, "流式读取");
        assert.ok(failure.responseReceivedMs >= 0);
        assert.ok(failure.elapsedMs >= 900);
        assert.equal(failure.textChars, parts.join("").length);
        assert.equal(failure.timeoutMs, 1000);
        assert.doesNotMatch(JSON.stringify(failure), /fixture-personal-model-secret|源数据/);
        const request = log
          .split("\n")
          .find((line) => line.includes("GEA_MODEL_REQUEST") && line.includes(failure.requestId));
        assert.ok(request, "failure must correlate with its request");
      },
    );
    await t.test(
      "changing environment closes an active model stream and clears authentication",
      async () => {
        mode = "hold";
        held = undefined;
        heldClosed = false;
        const id = await submit();
        await until(async () => Boolean(held), Boolean);
        const changed = await app.rpc("environment/select", {
          environment: "production",
        });
        assert.equal(changed.value.authenticated, false);
        await until(async () => heldClosed, Boolean);
        const rows = await ended(id);
        assert.notEqual(rows.find((row) => row.type === "turn/end").data.reason.kind, "completed");
        assert.ok(
          rows
            .filter((row) => row.type === "assistant/message")
            .every((row) => row.data.interrupted === true),
        );
      },
    );
  },
);
