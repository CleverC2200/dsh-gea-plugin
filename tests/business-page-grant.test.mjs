import { workbenchOutput } from "./fixtures/workbench-output.mjs";
import test from "node:test";
import { GeaRequestCapture } from "./helpers/feedback-capture.mjs";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, readFile, realpath, rm, cp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { registerHtmlPlugins } from "../src/html-plugins.ts";
import { allowedTools, profileFor } from "../src/host/prompt-policy.ts";
import { pageIdentityFresh } from "../src/host/page-identity.ts";
import { writeHtmlDeclarations } from "./fixtures/html-resource.mjs";
const session = "session-11111111-1111-4111-8111-111111111111";
test("registered regional, category and MPS mock resources authorize only their current page and no business query", async (t) => {
  for (const [id, pageId, consumer] of [
    ["plan-regional", "gea-regional-plan", "regional-plan-prototype"],
    ["category-plan", "plan-region-category", "category-plan-prototype"],
    ["inventory-mps", "plan-category-production", "mps"],
    ["inventory-customer", "inventory-customer", "customer_inventory"],
  ]) {
    const h = await fixture(t, {
      id,
      pageId,
      consumer,
      mock: true,
      ...(id === "plan-regional" ? { resourceRoot: "../dsh-agent-workbench/static/regional" } : {}),
    });
    assert.ok(h.resources.has(`gea-html-${id}`));
    assert.ok(h.adapters.has(pageId));
    const grant = await h.authorize();
    assert.equal(grant.allowsEffect("view"), true);
    assert.equal(grant.allowsEffect("approve"), false);
    assert.deepEqual(h.launches, []);
    await assert.rejects(
      grant.readSql({ sql: "select 1" }, new AbortController().signal),
      /MOCK_DATA_ONLY/,
    );
    assert.deepEqual(h.queries, []);
    grant.release();
    assert.equal(h.identities.size, 0);
    h.dispose();
    assert.equal(h.resources.size, 0);
    assert.equal(h.adapters.size, 0);
    assert.equal(h.surfaces.size, 0);
  }
});
async function fixture(t, options = {}) {
  const directory = await realpath(await mkdtemp(join(tmpdir(), "gea-business-grant-")));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const id = options.id ?? "inventory-grant",
    preset = "gea-html-" + id,
    consumer = options.consumer ?? id + "-consumer";
  const pageId = options.pageId ?? id;
  await writeFile(join(directory, "index.html"), "<html><body>Unchanged original</body></html>");
  await writeFile(
    join(directory, "SKILL.md"),
    `---\nname: ${id}\ndescription: original\n---\nOriginal business rule.\n`,
  );
  await writeFile(
    join(directory, "plugin.json"),
    JSON.stringify({
      schemaVersion: 1,
      id,
      name: "Original page",
      html: "index.html",
      pages: [{ id: pageId, name: "Original page", view: "" }],
      skills: ["SKILL.md"],
      mcp: "mcp.json",
      ...(options.mock ? { mode: "mock" } : {}),
      declarations: { page: "page.json", capability: "capability.json" },
      agentResources: { provider: "dsh-agent-manage", prompt: "prompt.json" },
      gea: { contract: "gea-html-v2", consumerCode: consumer, readonly: true },
    }),
  );
  await writeFile(
    join(directory, "mcp.json"),
    JSON.stringify({
      provider: "gea",
      transport: "host-provided",
      contract: "gea-html-v2",
      consumer: { consumerType: "AGENT", consumerCode: consumer },
      capabilities: options.mock ? [] : ["governed-sql-read"],
    }),
  );
  await writeHtmlDeclarations(directory, {
    page: {
      surface: `gea-html-${id}`,
      protocol: "self-report",
      pageIds: [pageId],
      consumerCode: consumer,
      maxEffect: "view",
    },
    capability: {
      id: id,
      label: "Original page",
      data: {
        consumerCode: consumer,
        tables: [],
        rules: [],
        ...(options.mock ? { mock: true } : {}),
      },
      maxEffect: "view",
      layers: ["read"],
      skills: [id],
      routing: { keywords: [id], summary: "Original page" },
    },
    prompt: {
      label: "Original page",
      consumerCode: consumer,
      persona: "只读测试页面，保留用户会话与权限边界。",
      skills: [id],
    },
  });
  if (options.resourceRoot) await cp(options.resourceRoot, directory, { recursive: true });
  if (options.configured) {
    const manifest = JSON.parse(await readFile(join(directory, "plugin.json"), "utf8"));
    manifest.sqlConfig = "sql.config.json";
    await writeFile(join(directory, "plugin.json"), JSON.stringify(manifest));
    await writeFile(
      join(directory, "sql.config.json"),
      JSON.stringify({
        schemaVersion: 1,
        agentId: id,
        queries: {
          "stock.page": {
            request: {
              sql: "SELECT t.qty AS qty FROM stock AS t ORDER BY t.qty LIMIT :gea_p1 OFFSET :gea_p2",
            },
            parameterSpec: {
              gea_p1: { name: "page_size", type: "integer", minimum: 1, maximum: 10 },
              gea_p2: { name: "offset", type: "integer", minimum: 0 },
            },
          },
        },
      }),
    );
  }
  const manifest = JSON.parse(await readFile(join(directory, "plugin.json"), "utf8"));
  const packages = [{ directory, htmlPath: join(directory, "index.html"), manifest }];
  if (options.second) {
    const second = join(directory, "second");
    await mkdir(second);
    for (const name of ["index.html", "SKILL.md", "mcp.json"])
      await writeFile(join(second, name), await readFile(join(directory, name)));
    const m = {
      ...manifest,
      id: "inventory-other",
      pages: [{ id: "inventory-other", name: "Other interpreter", view: "" }],
      name: "Other interpreter",
      gea: { ...manifest.gea, consumerCode: "other-consumer" },
    };
    await writeFile(join(second, "plugin.json"), JSON.stringify(m));
    const secondMcp = JSON.parse(await readFile(join(second, "mcp.json"), "utf8"));
    secondMcp.consumer.consumerCode = "other-consumer";
    await writeFile(join(second, "mcp.json"), JSON.stringify(secondMcp));
    await writeFile(
      join(second, "SKILL.md"),
      "---\nname: inventory-other\ndescription: Other interpreter\n---\nOther original rules.\n",
    );
    await writeHtmlDeclarations(second, {
      page: {
        surface: `gea-html-${m.id}`,
        protocol: "self-report",
        pageIds: ["inventory-other"],
        consumerCode: "other-consumer",
        maxEffect: "view",
      },
      capability: {
        id: m.id,
        label: m.name,
        data: {
          consumerCode: "other-consumer",
          tables: [],
          rules: [],
          ...(options.mock ? { mock: true } : {}),
        },
        maxEffect: "view",
        layers: ["read"],
        skills: [m.id],
        routing: { keywords: [m.id], summary: m.name },
      },
      prompt: {
        label: m.name,
        consumerCode: "other-consumer",
        persona: "只读测试页面，保留用户会话与权限边界。",
        skills: [m.id],
      },
    });
    packages.push({
      directory: second,
      htmlPath: join(second, "index.html"),
      manifest: JSON.parse(await readFile(join(second, "plugin.json"), "utf8")),
    });
  }
  const surfaces = new Map();
  const cleanups = [],
    views = new Map(),
    adapters = new Map(),
    resources = new Set(),
    routes = new Map(),
    identities = new Map(),
    queries = [],
    launches = [];
  let identity = new AbortController(),
    scope = "original-principal",
    selected = preset,
    authenticated = options.authenticated ?? !options.mock;
  const ctx = {
    agents: { get: (id) => (id === session ? { session: {} } : undefined) },
    agentPresets: { presetForSession: () => selected },
    sessionProjections: { stateOf: () => selected },
    get: () => ({ resolve: async (id) => ({ id }) }),
    effect(fn) {
      const off = fn();
      if (typeof off === "function") cleanups.push(off);
    },
    connection: {
      fetch: {
        register(route) {
          routes.set(route.path, route);
          return () => routes.delete(route.path);
        },
      },
    },
    agentResources: {
      register: async (entries) => {
        entries.forEach((e) => resources.add(e.id));
        return () => entries.forEach((e) => resources.delete(e.id));
      },
      interpreters: () => [...resources],
      list: async () =>
        [...resources].map((id) => ({
          id,
          kind: "prompt",
          installed: true,
          enabled: !options.disabled,
        })),
    },
    workbenchPages: {
      registerBusinessPage(page, authorize, view) {
        views.set(page.id, view);
        adapters.set(page.id, authorize);
        return () => adapters.delete(page.id);
      },
    },
  };
  const business = {
    checkUpdates: async () => {},
    assertExecutionAllowed: (code, effect) => {
      assert.equal(code, consumer);
      assert.equal(effect, "view");
    },
    sapFreezeStatus: async () => ({ kind: "unavailable" }),
    sapFreezeChange: () => {
      throw Error("SHOULD_NOT_WRITE");
    },
    orderReport: async (input) => ({ operation: input.operation }),
    orderSalesConfirmation: async (input) => ({ operation: input.operation }),
    branchStorage: async (input) => ({ operation: input.operation }),
    capture: new GeaRequestCapture(
      "",
      () => undefined,
      () => "https://fixture.invalid",
    ),
    config: { analysisAgentCode: "aps", runtimeDir: directory },
    status: () => ({
      environment: "test",
      authenticated,
      user: authenticated ? { id: "user", tenantId: "tenant" } : null,
    }),
    pageSessionScope: () => scope,
    identitySignal: () => identity.signal,
    htmlLaunch: async (code, signal) => {
      launches.push(code);
      if (options.launch) return options.launch(signal);
      return { sessionId: "delegation", roleProfile: { roles: ["reader"] } };
    },
    pluginSql: async (input, signal) => {
      signal.throwIfAborted();
      queries.push(input);
      if (options.queryError) throw Error(options.queryError);
      return { rows: [{ qty: 42 }] };
    },
    setSurface: (id, value) => {
      const surface = { ...value };
      surfaces.set(id, surface);
      return surface;
    },
    surfaceFor: (id) => surfaces.get(id),
    clearSurface: (id, menu) => {
      if (surfaces.get(id)?.menu === menu) surfaces.delete(id);
    },
    touchPageIdentity: (id, value) => identities.set(id, { ...value, at: Date.now() }),
    clearPageIdentity: (id, plugin) => {
      if (identities.get(id)?.pluginId === plugin) identities.delete(id);
    },
    currentPageIdentity: (id) => identities.get(id),
  };
  await registerHtmlPlugins(ctx, business, packages);
  const dispose = () => {
    cleanups
      .splice(0)
      .reverse()
      .forEach((off) => off());
  };
  t.after(dispose);
  return {
    adapters,
    view: (expected = "original-principal") =>
      views.get(pageId)(expected, new AbortController().signal),
    queries,
    launches,
    identities,
    routes,
    dispose,
    authorize: (signal = new AbortController().signal) =>
      adapters.get(pageId)(session, preset, signal),
    changeIdentity() {
      identity.abort();
      identity = new AbortController();
      scope = "replacement-principal";
    },
    select(value) {
      selected = value;
    },
    resources,
    surfaces,
    id,
    preset,
  };
}
test("actual HTML grant retains its declared Consumer and protected SQL failures without a generic GEA method route", async (t) => {
  const h = await fixture(t);
  const grant = await h.authorize();
  assert.equal(grant.access.principalId, "user");
  assert.equal(grant.access.gatewayScopeRef, "delegation");
  assert.equal(grant.allowsEffect("view"), true);
  assert.equal(grant.allowsEffect("approve"), false);
  assert.equal(grant.allowsEffect("draft"), false);
  assert.deepEqual(
    await grant.readSql({ consumerCode: "forged", sql: "select 1" }, new AbortController().signal),
    { rows: [{ qty: 42 }] },
  );
  assert.equal(h.queries[0].consumerCode, "inventory-grant-consumer");
  assert.equal(
    [...h.routes.keys()].some((path) => path.endsWith("/open") || path.endsWith("/call")),
    false,
  );
  grant.release();
  assert.equal(h.identities.size, 0);
});
test("full-chain live page grants insight and releases it with the page owner", async (t) => {
  const h = await fixture(t, {
    id: "inventory-qll",
    consumer: "full-chain-inventory",
  });
  const grant = await h.authorize();
  assert.equal(typeof grant.insight, "function");
  await assert.rejects(
    grant.insight({ prompt: "override" }, new AbortController().signal),
    /INVALID_DASHBOARD_INSIGHT_INPUT/,
  );
  grant.release();
  await assert.rejects(
    async () => grant.insight({ evidence: {} }, new AbortController().signal),
    /PAGE_OWNER_RELEASED/,
  );
  h.dispose();
  const mock = await fixture(t, {
    id: "inventory-qll",
    consumer: "full-chain-inventory",
    mock: true,
  });
  assert.equal((await mock.authorize()).insight, undefined);
});
test("real grant verifies selected official preset and installed resource before any Consumer launch", async (t) => {
  const h = await fixture(t);
  h.select("unrelated");
  await assert.rejects(h.authorize(), /PAGE_AGENT_PRESET_NOT_ALLOWED/);
  assert.equal(h.launches.length, 0);
  h.select(h.preset);
  h.resources.clear();
  await assert.rejects(h.authorize(), /PAGE_AGENT_PRESET_NOT_ALLOWED/);
  assert.equal(h.launches.length, 0);
});
test("identity revocation blocks a pending authorization and the historical Session cannot bind a different principal", async (t) => {
  const gate = Promise.withResolvers();
  const h = await fixture(t, { launch: () => gate.promise });
  const opening = h.authorize();
  await new Promise((r) => setImmediate(r));
  h.changeIdentity();
  gate.resolve({ sessionId: "obsolete" });
  await assert.rejects(opening);
  assert.equal(h.identities.size, 0);
  h.dispose();
  const other = await fixture(t);
  await other.authorize();
  other.changeIdentity();
  await assert.rejects(other.authorize(), /PAGE_SESSION_IDENTITY_MISMATCH/);
});
test("resource teardown or replacement request cannot install a late business projection", async (t) => {
  const gate = Promise.withResolvers();
  const h = await fixture(t, { launch: () => gate.promise });
  const controller = new AbortController();
  const opening = h.authorize(controller.signal);
  await new Promise((r) => setImmediate(r));
  controller.abort();
  gate.resolve({ sessionId: "late" });
  await assert.rejects(opening);
  assert.equal(h.identities.size, 0);
  h.dispose();
  const gate2 = Promise.withResolvers();
  const other = await fixture(t, { launch: () => gate2.promise });
  const pending = other.authorize();
  await new Promise((r) => setImmediate(r));
  other.dispose();
  gate2.resolve({ sessionId: "late" });
  await assert.rejects(pending);
  assert.equal(other.identities.size, 0);
});
test("explicit mock grant never launches GEA and never reads business SQL", async (t) => {
  const h = await fixture(t, { mock: true });
  const grant = await h.authorize();
  assert.equal(grant.access.mode, "mock");
  assert.equal(h.launches.length, 0);
  await assert.rejects(grant.readSql({}, new AbortController().signal), /MOCK_DATA_ONLY/);
});
test("actual SQL permission refusal stays a refusal rather than selecting another Consumer", async (t) => {
  const h = await fixture(t, { queryError: "RESOURCE_ACCESS_DENIED" });
  const grant = await h.authorize();
  await assert.rejects(
    grant.readSql({ sql: "select 1" }, new AbortController().signal),
    /RESOURCE_ACCESS_DENIED/,
  );
  assert.deepEqual(h.launches, ["inventory-grant-consumer"]);
});

test("releasing an obsolete business grant cannot clear the replacement projection of the same page", async (t) => {
  const h = await fixture(t);
  const old = await h.authorize();
  const current = await h.authorize();
  old.release();
  assert.equal(h.identities.size, 1);
  current.release();
  assert.equal(h.identities.size, 0);
});

test("the page grant authorizes an installed permitted interpreter using its actual Core Session projection", async (t) => {
  const h = await fixture(t, { second: true });
  h.select("gea-html-inventory-other");
  const grant = await h.authorize();
  assert.deepEqual(h.launches, ["other-consumer", "inventory-grant-consumer"]);
  assert.equal(grant.access.gatewayScopeRef, "delegation");
  assert.equal(h.identities.size, 1);
  grant.release();
  assert.equal(h.identities.size, 0);
});

test("the current HTML grant publishes only its owned menu surface and an old release cannot clear a replacement", async (t) => {
  const h = await fixture(t);
  const old = await h.authorize();
  assert.equal(h.surfaces.get(session)?.menu, h.id);
  const replacement = await h.authorize();
  old.release();
  assert.equal(h.surfaces.get(session)?.menu, h.id);
  h.identities.clear();
  replacement.release();
  assert.equal(h.surfaces.size, 0);
});

test("configured page grant only resolves installed query IDs and is revoked with its principal", async (t) => {
  const h = await fixture(t, { configured: true });
  const grant = await h.authorize();
  const result = await grant.readSql(
    { queryId: "stock.page", parameters: { page_size: 10, offset: 10 } },
    new AbortController().signal,
  );
  assert.deepEqual(result.rows, [{ qty: 42 }]);
  assert.equal(h.queries[0].consumerCode, "inventory-grant-consumer");
  assert.deepEqual(h.queries[0].parameters, { gea_p1: 10, gea_p2: 10 });
  assert.equal(h.queries[0].pageNo, undefined);
  const invalid = await grant.readSql({ sql: "SELECT 1" }, new AbortController().signal);
  assert.equal(invalid.errorCode, "INVALID_CONFIGURED_QUERY");
  assert.equal(h.queries.length, 1);
  h.changeIdentity();
  await assert.rejects(
    grant.readSql(
      { queryId: "stock.page", parameters: { page_size: 10, offset: 0 } },
      new AbortController().signal,
    ),
  );
  assert.equal(h.queries.length, 1);
});
test("received MPS package registers the live mps Consumer and permits only named read queries", async (t) => {
  const h = await fixture(t, {
    id: "inventory-mps",
    pageId: "plan-category-production",
    consumer: "mps",
    resourceRoot: workbenchOutput("static/mps"),
  });
  const grant = await h.authorize();
  assert.deepEqual(h.launches, ["mps"]);
  assert.equal(grant.allowsEffect("view"), true);
  assert.equal(grant.allowsEffect("approve"), false);
  const result = await grant.readSql(
    { queryId: "products.detail", parameters: { page_size: 25, offset: 0, month: "2026-10" } },
    new AbortController().signal,
  );
  assert.deepEqual(result.rows, [{ qty: 42 }]);
  assert.equal(h.queries[0].consumerCode, "mps");
  assert.match(h.queries[0].sql, /FROM agents_dim_product_list_mi/);
  const denied = await grant.readSql({ sql: "SELECT 1" }, new AbortController().signal);
  assert.equal(denied.success, false);
  assert.equal(h.queries.length, 1);
  grant.release();
});

test("received order workbench requires login, keeps its Consumer and rejects arbitrary SQL", async (t) => {
  const options = {
    id: "inventory-orderworkbench",
    pageId: "inventory-orderworkbench",
    consumer: "order",
    resourceRoot: workbenchOutput("business/inventory-orderworkbench"),
  };
  const guest = await fixture(t, { ...options, authenticated: false });
  await assert.rejects(guest.authorize(), /PAGE_REFERENCE_LOGIN_REQUIRED/);
  assert.deepEqual(guest.launches, []);
  assert.deepEqual(guest.queries, []);
  guest.dispose();
  const h = await fixture(t, options);
  const grant = await h.authorize();
  assert.equal(grant.allowsEffect("view"), true);
  assert.equal(grant.allowsEffect("draft"), true);
  assert.equal(grant.allowsEffect("submit"), true);
  assert.equal(grant.allowsEffect("approve"), false);
  assert.equal(typeof grant.workspace, "function");
  const denied = await grant.readSql({ sql: "SELECT 1" }, new AbortController().signal);
  assert.equal(denied.success, false);
  assert.deepEqual(h.launches, ["order"]);
  assert.deepEqual(h.queries, []);
  grant.release();
});

test("HTML heartbeat keeps the current page identity fresh without replacing its observation", async (t) => {
  const h = await fixture(t, { id: "inventory-mps", consumer: "mps" });
  const grant = await h.authorize();
  const originalNow = Date.now;
  let now = originalNow();
  Date.now = () => now;
  t.after(() => {
    Date.now = originalNow;
  });
  const offered = () => {
    const page = h.identities.get(session);
    return allowedTools(
      profileFor(h.preset),
      page && pageIdentityFresh(page) ? page.pageTool : undefined,
    );
  };
  const answer = Promise.withResolvers();
  const afterAnswer = answer.promise.then(() => offered().has("gea_page"));
  assert.equal(offered().has("gea_page"), true);
  const original = h.identities.get(session);
  now += 90001;
  assert.equal(pageIdentityFresh(original), false);
  assert.equal(offered().has("gea_page"), false);
  for (let minute = 0; minute < 15; minute++) {
    grant.heartbeat();
    now += 60000;
    assert.equal(offered().has("gea_page"), true);
  }
  answer.resolve();
  assert.equal(await afterAnswer, true);
  assert.equal(pageIdentityFresh(h.identities.get(session)), true);
  assert.equal(h.identities.get(session).pluginId, "inventory-mps");
  assert.deepEqual(h.queries, []);
  grant.release();
  assert.equal(h.identities.size, 0);
  assert.throws(() => grant.heartbeat(), /PAGE_OWNER_RELEASED|abort/i);
  assert.equal(h.identities.size, 0);
});

test("a previous page heartbeat cannot replace the current page or survive identity withdrawal", async (t) => {
  const h = await fixture(t);
  const previous = await h.authorize();
  const current = await h.authorize();
  assert.throws(() => previous.heartbeat(), /PAGE_OWNER_RELEASED|abort/i);
  assert.equal(h.identities.get(session).pluginId, h.id);
  h.changeIdentity();
  assert.throws(() => current.heartbeat(), /abort/i);
});

for (const [id, consumer, queryId, parameters = {}] of [
  ["inventory-apsplan", "aps", "overview.inventory-batch"],
  ["inventory-aqkc", "base-safety-stock", "calendar.target_versions.count"],
  [
    "inventory-dealer",
    "dealer-inventory-replenishment",
    "dealer.materials.count",
    { search_pattern: null },
  ],
  ["inventory-fc", "branch-inventory", "calendar.health_dates.count"],
  ["inventory-qll", "full-chain-inventory", "calendar.target_versions.count"],
  ["inventory-mps", "mps", "tunnels.count"],
  ["inventory-orderfulfillment", "order01", "operations.supply.pickup.count"],
  [
    "inventory-orderworkbench",
    "order",
    "source.stock-date",
    { month: "2026-12-01", as_of: "2026-12-19" },
  ],
  ["inventory-customer", "customer_inventory"],
]) {
  test(id + " opens only declared data reads without creating an Agent identity", async (t) => {
    const mps = id === "inventory-mps";
    const h = await fixture(t, {
      id,
      consumer,
      pageId: mps ? "plan-category-production" : id,
      resourceRoot: workbenchOutput(mps ? "static/mps" : "business/" + id),
    });
    const signal = new AbortController().signal;
    await assert.rejects(h.view("old"), /PAGE_IDENTITY_CHANGED/);
    const view = await h.view();
    assert.equal(h.identities.size, 0);
    assert.equal(h.surfaces.size, 0);
    if (
      id === "inventory-apsplan" &&
      JSON.parse(await readFile(workbenchOutput("business", id, "plugin.json"), "utf8")).mode ===
        "mock"
    ) {
      assert.equal((await view.read("access", {}, signal)).mode, "mock");
      await assert.rejects(view.read("sql", { queryId, parameters }, signal), /MOCK_DATA_ONLY/);
      assert.deepEqual(h.launches, []);
      assert.deepEqual(h.queries, []);
      return;
    }
    assert.deepEqual(h.launches, [consumer]);
    const access = await view.read("access", {}, signal);
    assert.equal(access.principalId, "user");
    assert.equal(access.gatewayScopeRef, "delegation");
    assert.deepEqual(access.roles, ["reader"]);
    const result = await view.read(
      "sql",
      queryId ? { queryId, parameters } : { sql: "SELECT 1", consumerCode: "other" },
      signal,
    );
    assert.deepEqual(result.rows, [{ qty: 42 }]);
    assert.equal(h.queries[0].consumerCode, consumer);
    if (id === "inventory-fc")
      assert.deepEqual(await view.read("branch-storage", { operation: "load" }, signal), {
        operation: "load",
      });
    if (id === "inventory-orderworkbench")
      assert.deepEqual(await view.read("workspace", { operation: "load" }, signal), {
        operation: "load",
      });
    if (id === "inventory-orderfulfillment")
      assert.deepEqual(await view.read("workspace", { operation: "lookup_batch" }, signal), {
        operation: "lookup_batch",
      });
    for (const [method, operation] of [
      ["insight"],
      ["branch-dms", "submit"],
      ["branch-storage", "save"],
      ["workspace", "create"],
      ["workspace", "settings_save"],
      ["workspace", "save"],
      ["sap-freeze-change"],
      ["context"],
      ["prompt"],
    ]) {
      await assert.rejects(view.read(method, { operation }, signal), /PAGE_VIEW_READ_ONLY/);
    }
    h.changeIdentity();
    assert.equal(view.signal.aborted, true);
    await assert.rejects(view.read("sql", { queryId, parameters }, signal));
    assert.equal(h.queries.length, 1);
  });
}
test("view access refuses disabled resources or a signed out user before delegation", async (t) => {
  for (const options of [{ disabled: true }, { authenticated: false }]) {
    const h = await fixture(t, options);
    await assert.rejects(h.view(), /GEA_AGENT_RESOURCE_DISABLED|PAGE_IDENTITY_CHANGED/);
    assert.deepEqual(h.launches, []);
    h.dispose();
  }
});

test("an open page stops reading as soon as its resource is disabled or removed", async (t) => {
  const options = { disabled: false };
  const h = await fixture(t, options);
  const view = await h.view();
  const signal = new AbortController().signal;
  options.disabled = true;
  await assert.rejects(
    view.read("sql", { sql: "SELECT 1" }, signal),
    /GEA_AGENT_RESOURCE_DISABLED/,
  );
  options.disabled = false;
  h.resources.clear();
  await assert.rejects(view.read("access", {}, signal), /GEA_AGENT_RESOURCE_MISSING/);
  assert.deepEqual(h.queries, []);
});
