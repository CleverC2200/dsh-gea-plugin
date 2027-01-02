import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  PromptEvidenceStore,
  projectEvidence,
  withoutHistoricalEvidence,
  exactResult,
} from "../src/host/prompt-evidence.ts";
import { mountBusinessPrompts } from "../src/host/prompt-runtime.ts";
test("evidence projection preserves exact numbers and scope; original reads cannot cross identities or sessions", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "gea-evidence-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = new PromptEvidenceStore(dir);
  const text =
    '{"coverage":"complete","amount":12.3400,"id":9007199254740993,"rows":' +
    JSON.stringify(Array.from({ length: 200 }, (_, i) => ({ i, name: "商品".repeat(30) }))) +
    "}";
  const id = await store.put("a", "mcp__gea-gateway__query_business_data", text);
  const result = JSON.parse(projectEvidence(text, id));
  assert.equal(result.projection, "partial");
  assert.equal(result.id, "9007199254740993");
  assert.equal(result.amount, "12.3400");
  assert.ok(JSON.stringify(result).length <= 6000);
  assert.ok(result.omittedPaths.includes("$.rows"));
  let offset = 0,
    restored = "";
  while (offset !== null) {
    const part = await store.read("a", id, offset, 1000);
    restored += part.content;
    offset = part.nextOffset;
  }
  assert.equal(restored, text);
  await assert.rejects(store.read("b", id), /UNAVAILABLE/);
  store.clear();
  await assert.rejects(store.read("a", id), /UNAVAILABLE/);
  assert.deepEqual(exactResult('{"n":0,"q":0.00001}'), { n: 0, q: "0.00001" });
});

test("protected evidence restores after restart only with current authorization", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "gea-evidence-restart-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const first = new PromptEvidenceStore(dir);
  const grant = {
    owner: "user-a",
    consumer: "stock",
    resourceTool: "query_business_data",
    resources: "v1",
  };
  const id = await first.put(
    "s",
    "mcp__gea-gateway__query_business_data",
    "original business data",
    first.epoch(),
    grant,
  );
  const restored = new PromptEvidenceStore(dir);
  let resourceVersion = "v1";
  const authorize = async (saved) => {
    assert.equal(saved.owner, "user-a");
    if (saved.resources !== resourceVersion) throw Error("AUTHORIZATION_CHANGED");
  };
  assert.equal(
    (await restored.read("s", id, 0, 4000, authorize)).content,
    "original business data",
  );
  await assert.rejects(restored.read("another-session", id, 0, 4000, authorize), /UNAVAILABLE/);
  resourceVersion = "revoked";
  await assert.rejects(restored.read("s", id, 0, 4000, authorize), /AUTHORIZATION_CHANGED/);
});

test("one evidence grant never includes another consumer historical receipt", () => {
  const previous = {
    source: "GEA_CUBE_BATCH",
    consumerCode: "B",
    results: [
      {
        result: JSON.stringify({
          source: "GEA_MODULE_MCP",
          value: 2,
          availableEvidence: [{ consumerCode: "A", secret: "A-private" }],
        }),
      },
    ],
    availableEvidence: [{ consumerCode: "A", secret: "A-private" }],
  };
  const cleaned = withoutHistoricalEvidence(JSON.stringify(previous));
  assert.doesNotMatch(cleaned, /A-private|availableEvidence/);
  assert.match(cleaned, /B/);
  const business =
    '{"source":"GEA_CUBE_BATCH","rows":[{"availableEvidence":"actual business column"}]}';
  assert.equal(withoutHistoricalEvidence(business), business);
});

test("large top-level data and reserved metadata fields remain represented in the preview", () => {
  const original = {
    data: [
      { sku: "one", qty: "12.3400" },
      { sku: "two", qty: "0" },
    ],
    meta: "x".repeat(9000),
  };
  const projected = JSON.parse(projectEvidence(JSON.stringify(original), "ev-id"));
  assert.equal(projected.projection, "partial");
  assert.deepEqual(projected.data.data, original.data);
  assert.ok(projected.omittedPaths.includes("$.meta"));
  assert.ok(!projected.omittedPaths.includes("$.data"));
});

test("repeated catalog, query and evidence calls retain business and standard tools", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "gea-catalog-generation-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const handlers = new Map(),
    masks = new Set();
  const names = [
    "gea_capabilities",
    "skill",
    "gea_evidence_read",
    "mcp__gea-gateway__inspect_cube_model",
    "mcp__gea-gateway__query_business_data",
    "gea_sales_plan_read",
    "gea_current_shortage",
    "read_file",
    "run_code",
    "run_agent",
  ];
  let preset = "gea-readonly",
    revision = 1,
    identityChanged,
    guard,
    resourceEnabled = true;
  const toolService = {
    register: () => () => {},
    guard: (fn) => {
      guard = fn;
      return () => {};
    },
    restrict({ deny }) {
      const mask = new Set(names.filter((name) => !deny.includes(name)));
      masks.add(mask);
      return () => masks.delete(mask);
    },
    getAll: (scope) =>
      names
        .filter((n) => scope === undefined || [...masks].every((m) => m.has(n)))
        .map((name) => ({ name })),
    getRegistration: (name, scope) =>
      (scope === undefined || [...masks].every((m) => m.has(name))) && names.includes(name)
        ? { name }
        : undefined,
  };
  const agent = {
    id: "fixture",
    status: "running",
    ctx: { tools: toolService, effect: (fn) => fn() },
    session: {
      header: { cwd: dir },
      snapshotEvents: () => [],
      deriveMessages: () => [],
    },
  };
  const identity = new AbortController().signal;
  const ctx = {
    tools: toolService,
    agents: { get: () => agent, list: () => [agent] },
    agentPresets: { presetForSession: () => preset },
    sessionProjections: { stateOf: () => preset },
    agentResources: {
      cubeSource: (id) =>
        resourceEnabled && ["gea-readonly", "gea-html-inventory-aqkc"].includes(id)
          ? {
              sourceRef: id,
              consumerCode: id === "gea-readonly" ? "sales_forecast" : "base-safety-stock",
              signal: identity,
            }
          : undefined,
      list: async () => [{ id: preset, kind: "prompt", installed: true, enabled: resourceEnabled }],
    },
    skills: { list: async () => [] },
    on: (event, fn) => {
      handlers.set(event, fn);
      return () => {};
    },
    inject: (_services, mount) => mount(ctx),
  };
  const business = {
    checkUpdates: async () => {},
    config: { runtimeDir: dir, analysisAgentCode: "sales_forecast" },
    assertExecutionAllowed: () => {},
    status: () => ({ authenticated: true, source: "fixture", user: { id: "one" } }),
    identitySignal: () => identity,
    turnStopKind: () => undefined,
    watchIdentity: (fn) => {
      identityChanged = fn;
      return () => {};
    },
    readTurnRevision: () => revision,
    surfaceFor: () => undefined,
  };
  t.after(mountBusinessPrompts(ctx, business, { readModules: () => [] }, new Map()));
  const pageGuard = (action) => guard({ name: "gea_page", agent, arguments: { action } });
  assert.match(pageGuard("snapshot"), /PAGE_NOT_BOUND/);
  business.surfaceFor = () => ({ menu: "sales-plan" });
  business.currentPageIdentity = () => ({ pageTool: "gea_workbench_apply" });
  assert.equal(pageGuard("snapshot"), undefined);
  for (const action of ["refresh", "draft", "context", "filter"])
    assert.match(pageGuard(action), /只允许/);
  business.surfaceFor = () => undefined;
  delete business.currentPageIdentity;
  const start = async (name = "mcp__gea-gateway__inspect_cube_model") => {
    const exec = {
      name,
      token: Symbol(),
      agent,
      arguments: {},
      signal: new AbortController().signal,
    };
    await handlers.get("tools/execute")(exec, async () => {});
    return exec;
  };
  const finish = (exec) =>
    handlers.get("tools/post-execute")(
      exec,
      { content: [{ type: "text", text: '{"source":"GEA_CATALOG_REUSED"}' }] },
      async () => ({ kind: "accept" }),
    );
  const visible = async () => {
    await handlers.get("agent/pre-step")({ agent }, async () => ({
      kind: "accept",
      messages: [],
    }));
    return toolService.getAll(agent).map((x) => x.name);
  };
  const assembly = {
    sections: [{ name: "native", text: "native policy survives" }],
    tools: names.map((name) => ({ name, description: name, parameters: {} })),
  };
  const assemble = (currentAgent = agent) =>
    handlers.get("system-prompt/assemble")(assembly, { agent: currentAgent }, async () => assembly);
  const question = {
    role: "user",
    source: { kind: "user" },
    content: [{ type: "text", text: "上周改单率是多少" }],
  };
  const scope = async (messages) =>
    handlers.get("agent/pre-step")({ agent, messages }, async () => ({ kind: "accept", messages }));
  const firstScope = await scope([question]);
  assert.equal(firstScope.messages[0], question);
  assert.equal(firstScope.messages.at(-1).source.kind, "gea-query-scope");
  assert.match(firstScope.messages.at(-1).content[0].text, /仅发起一条/);
  assert.match(firstScope.messages.at(-1).content[0].text, /不附加周趋势/);
  const repeatedScope = await scope(firstScope.messages);
  assert.equal(
    repeatedScope.messages.filter((message) => message.source.kind === "gea-query-scope").length,
    1,
  );
  const skillQuestion = {
    ...question,
    content: [{ type: "text", text: "按原Skill展示改单率基地明细、环比、同比" }],
  };
  const skillScope = await scope([skillQuestion]);
  assert.equal(skillScope.messages[0], skillQuestion);
  assert.equal(skillScope.messages.length, 2);
  const evidencePolicy = skillScope.messages.at(-1).content[0].text;
  assert.match(evidencePolicy, /只能称样本率/);
  assert.match(evidencePolicy, /pending为空只写未提供/);
  assert.doesNotMatch(evidencePolicy, /仅发起一条|不附加周趋势|不附加.*维度分组/);
  const checkUpdates = business.checkUpdates;
  business.updatePolicy = {};
  business.checkUpdates = async () => {
    throw Error("GEA_UPDATE_REQUIRED");
  };
  await assert.rejects(start(), /GEA_UPDATE_REQUIRED/);
  business.checkUpdates = checkUpdates;
  delete business.updatePolicy;
  for (const transition of ["query", "turn", "preset", "identity"]) {
    const old1 = await start(),
      old2 = await start();
    if (transition === "query") await start("mcp__gea-gateway__query_business_data");
    if (transition === "turn") {
      revision++;
      handlers.get("session/event")({ id: agent.id }, { type: "turn/start" });
    }
    if (transition === "preset") preset = "gea-html-inventory-aqkc";
    if (transition === "identity") identityChanged();
    await finish(old1);
    await finish(old2);
    assert.ok((await visible()).includes("mcp__gea-gateway__inspect_cube_model"), transition);
    assert.equal(
      guard({ name: "mcp__gea-gateway__inspect_cube_model", agent, arguments: {} }),
      undefined,
      transition + " ignores stale replies",
    );
    await finish(await start());
    await finish(await start());
    const paused = await visible();
    assert.equal(
      guard({ name: "mcp__gea-gateway__inspect_cube_model", agent, arguments: {} }),
      undefined,
      transition + " repeated catalog replies do not block later calls",
    );
    assert.ok(
      paused.includes("mcp__gea-gateway__query_business_data"),
      "actual query remains callable",
    );
    await start("mcp__gea-gateway__query_business_data");
    assert.ok((await visible()).includes("mcp__gea-gateway__inspect_cube_model"));
    assert.equal(
      guard({ name: "mcp__gea-gateway__inspect_cube_model", agent, arguments: {} }),
      undefined,
    );
  }
  handlers.get("session/event")({ id: agent.id }, { type: "turn/start" });
  const acquired = await start("gea_page");
  await handlers.get("tools/post-execute")(
    acquired,
    { content: [{ type: "text", text: '{"amount":"12.3400","coverage":"partial"}' }] },
    async () => ({ kind: "accept" }),
  );
  const before = (await assemble()).tools.map((tool) => tool.name);
  for (let i = 0; i < 64; i++)
    assert.equal(
      guard({ name: "mcp__gea-gateway__query_business_data", agent, arguments: {} }),
      undefined,
      "business calls remain available beyond both former limits",
    );
  for (let i = 0; i < 32; i++)
    assert.equal(guard({ name: "gea_evidence_read", agent, arguments: {} }), undefined);
  for (const status of ["running", "idle"]) {
    agent.status = status;
    const assembled = await assemble();
    assert.deepEqual(
      assembled.tools.map((tool) => tool.name),
      before,
    );
    assert.deepEqual(assembled.sections.slice(0, assembly.sections.length), assembly.sections);
    assert.equal(assembled.sections.at(-1).name, "gea-current-shortage");
    assert.match(assembled.sections.at(-1).text, /gea_current_shortage/);
    for (const name of ["read_file", "run_code", "run_agent"])
      assert.equal(guard({ name, agent, arguments: {} }), undefined);
  }
  resourceEnabled = false;
  await assert.rejects(start("read_file"), /GEA_AGENT_RESOURCE_DISABLED/);
  resourceEnabled = true;
  handlers.get("session/event")({ id: agent.id }, { type: "turn/start" });
  assert.deepEqual(
    (await assemble()).tools.map((tool) => tool.name),
    before,
  );
});
