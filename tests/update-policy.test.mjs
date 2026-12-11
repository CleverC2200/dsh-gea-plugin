import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, mkdir, writeFile, realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { updatePolicySchema, evaluateUpdatePolicy } from "../src/shared/update-policy.ts";
import { createUpdatePolicySource } from "../src/host/update-policy-source.ts";
import {
  publishUpdatePolicy,
  updatePolicyStore,
  verifyPolicyTargets,
} from "../scripts/update-policy.mjs";

const rule = {
  id: "desktop-defect",
  enabled: true,
  restrictedVersions: ["1.2.3"],
  minimumVersion: "1.2.4",
  reason: "修复数据读取",
};
const policy = () => ({
  schema: 1,
  channel: "stable",
  revision: 1,
  desktop: [{ ...rule, platform: "win32" }],
  plugins: [{ ...rule, id: "plugin-defect", packageName: "@company/plugin-a" }],
});
const runtime = () => ({
  processIdentity: "old-process",
  desktopVersion: "1.2.3",
  platform: "win32",
  plugins: [
    {
      packageName: "@company/plugin-a",
      installed: "1.2.3",
      host: "1.2.3",
      client: "1.2.3",
      present: true,
    },
  ],
});

test("configuration rejects duplicate ids, invalid versions and a target still restricted", () => {
  assert.equal(updatePolicySchema.parse(policy()).plugins.length, 1);
  for (const mutate of [
    (p) => (p.plugins[0].id = p.desktop[0].id),
    (p) => (p.desktop[0].restrictedVersions = ["1.2"]),
    (p) => (p.desktop[0].minimumVersion = "1.2.3"),
    (p) => (p.desktop[0].enabled = "false"),
    (p) => (p.desktop[0].unknown = true),
  ]) {
    const p = policy();
    mutate(p);
    assert.throws(() => updatePolicySchema.parse(p));
  }
});

test("desktop and plugins can independently enable, disable and target exact versions", () => {
  const p = policy();
  assert.equal(evaluateUpdatePolicy(p, runtime()).restrictions.length, 2);
  p.desktop[0].enabled = false;
  assert.deepEqual(evaluateUpdatePolicy(p, runtime()).required, ["plugin-defect"]);
  p.plugins[0].enabled = false;
  assert.deepEqual(
    evaluateUpdatePolicy(p, runtime(), ["desktop-defect", "plugin-defect"]).required,
    [],
  );
  p.desktop[0].enabled = true;
  const r = runtime();
  r.platform = "darwin";
  assert.equal(evaluateUpdatePolicy(p, r).restrictions.length, 0);
  r.platform = "win32";
  r.desktopVersion = "1.2.2";
  assert.equal(evaluateUpdatePolicy(p, r).restrictions.length, 0);
});

test("installing a new package does not release old Host or client, and every pending target is checked", () => {
  const p = policy();
  p.desktop = [];
  const r = runtime();
  const plugin = r.plugins[0];
  plugin.installed = "1.2.4";
  assert.deepEqual(evaluateUpdatePolicy(p, r).required, ["plugin-defect"]);
  plugin.host = "1.2.4";
  assert.deepEqual(evaluateUpdatePolicy(p, r).required, ["plugin-defect"]);
  plugin.client = null;
  assert.deepEqual(evaluateUpdatePolicy(p, r, ["plugin-defect"]).required, ["plugin-defect"]);
  plugin.client = "1.2.4";
  assert.equal(evaluateUpdatePolicy(p, r, ["plugin-defect"]).required.length, 0);
  assert.equal(evaluateUpdatePolicy(p, r, ["plugin-defect"], ["plugin-defect"]).required.length, 1);
});

test("runtime persists restrictions across offline restarts, rejects stale rules and accepts individual disable", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "gea-policy-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  let p = policy(),
    r = runtime(),
    offline = false;
  const options = {
    channel: "stable",
    cachePath: join(root, "policy.json"),
    runtime: async () => r,
    fetch: async () => {
      if (offline) throw Error("offline");
      return Response.json(p);
    },
  };
  const source = createUpdatePolicySource(options);
  assert.equal((await source.refresh()).restrictions.length, 2);
  r.desktopVersion = "1.2.4";
  r.plugins[0] = { ...r.plugins[0], installed: "1.2.4", host: "1.2.4", client: "1.2.4" };
  assert.equal(
    (await source.refresh()).restrictions.length,
    2,
    "same process cannot release a pending restart",
  );
  offline = true;
  r.processIdentity = "new-process";
  r.plugins[0].client = "1.2.3";
  const restarted = createUpdatePolicySource(options);
  assert.deepEqual((await restarted.refresh()).required, ["plugin-defect"]);
  assert.equal(restarted.snapshot().cached, true);
  offline = false;
  p.plugins[0].enabled = false;
  assert.deepEqual(
    (await restarted.refresh(true)).required,
    ["plugin-defect"],
    "same revision mutation is rejected",
  );
  p.revision++;
  assert.equal((await restarted.refresh(true)).required.length, 0);
});

test("missing first policy permits rollout, but loss of an existing policy preserves restrictions", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "gea-policy-bootstrap-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  let missing = true;
  const source = createUpdatePolicySource({
    channel: "stable",
    cachePath: join(root, "policy.json"),
    runtime: async () => runtime(),
    fetch: async () => (missing ? new Response(null, { status: 404 }) : Response.json(policy())),
  });
  assert.equal((await source.refresh()).restrictions.length, 0);
  assert.equal((await source.refresh()).restrictions.length, 0);
  missing = false;
  assert.equal((await source.refresh(true)).restrictions.length, 2);
  missing = true;
  assert.equal((await source.refresh(true)).restrictions.length, 2);
  assert.equal(source.snapshot().cached, true);
});

test("publisher previews, publishes against the observed revision, verifies and safely repeats", async () => {
  let current = null,
    writes = 0;
  const store = {
    read: async () => current,
    put: async (_key, bytes, etag) => {
      assert.equal(etag, current?.etag);
      writes++;
      current = { bytes, etag: String(writes) };
    },
  };
  assert.equal(
    (await publishUpdatePolicy(policy(), { store, verify: async () => {} })).status,
    "preview",
  );
  assert.equal(writes, 0);
  assert.equal(
    (await publishUpdatePolicy(policy(), { store, publish: true, verify: async () => {} })).status,
    "published",
  );
  assert.equal(
    (await publishUpdatePolicy(policy(), { store, publish: true, verify: async () => {} })).status,
    "unchanged",
  );
  assert.equal(writes, 1);
  const next = policy();
  next.plugins[0].enabled = false;
  await assert.rejects(
    publishUpdatePolicy(next, { store, publish: true, verify: async () => {} }),
    /REVISION/,
  );
  next.revision = 2;
  assert.equal(
    (await publishUpdatePolicy(next, { store, publish: true, verify: async () => {} })).status,
    "published",
  );
});

test("publication stops on concurrent replacement and on a failed readback", async () => {
  const previous = { bytes: Buffer.from(JSON.stringify(policy())), etag: "old" };
  const next = policy();
  next.revision++;
  await assert.rejects(
    publishUpdatePolicy(next, {
      publish: true,
      verify: async () => {},
      store: {
        read: async () => previous,
        put: async () => {
          throw Error("412");
        },
      },
    }),
    /412/,
  );
  await assert.rejects(
    publishUpdatePolicy(next, {
      publish: true,
      verify: async () => {},
      store: { read: async () => previous, put: async () => {} },
    }),
    /UNCONFIRMED/,
  );
});

test("OSS writer confines credentials and writes to the two policy paths", async () => {
  const calls = [];
  const store = updatePolicyStore(
    { OSS_ACCESS_KEY_ID: "id", OSS_ACCESS_KEY_SECRET: "secret" },
    async (url, init) => {
      calls.push({ url, init });
      return new Response("{}", { headers: { etag: "previous" } });
    },
  );
  await store.read("update-policy/test.json");
  assert.match(calls[0].init.headers.Authorization, /^OSS id:/);
  await store.put("update-policy/test.json", Buffer.from("{}"), "previous");
  assert.equal(calls[2].init.headers["If-Match"], undefined);
  assert.equal(calls[2].init.headers["Cache-Control"], "no-store");
  await assert.rejects(store.put("client-release/not-allowed", Buffer.from("{}")), /KEY_INVALID/);
});

test("publication refuses to activate a desktop rule without a usable platform release", async () => {
  const p = policy();
  p.plugins = [];
  const urls = [];
  const send = async (url) => {
    urls.push(url);
    return Response.json({ version: "1.2.4", files: [{ url: "GEA.exe" }] });
  };
  await verifyPolicyTargets(p, send);
  assert.deepEqual(urls, [
    "https://synear-gea.oss-cn-hangzhou.aliyuncs.com/client-release/electron/win-x64/nightly.yml",
    "https://synear-gea.oss-cn-hangzhou.aliyuncs.com/client-release/electron/win-x64-certum/nightly.yml",
  ]);
  p.desktop[0].platform = "all";
  await assert.rejects(verifyPolicyTargets(p, send), /PLATFORM_UNAVAILABLE/);
  p.desktop[0].minimumVersion = "1.2.5";
  await assert.rejects(verifyPolicyTargets(p, send), /TARGET_UNAVAILABLE/);
});

test("Windows rules require the current target while retaining an older signing bridge", async () => {
  const p = policy();
  p.plugins = [];
  await verifyPolicyTargets(p, async (url) =>
    Response.json({
      version: url.includes("win-x64-certum/") ? "1.2.4" : "1.0.0",
      files: [{ url: "GEA.exe" }],
    }),
  );
});

test("Host denies only the owning plugin and validates current-page module observations", async (t) => {
  const { mountUpdatePolicy } = await import("../src/host/update-policy.ts");
  const root = await mkdtemp(join(tmpdir(), "gea-policy-host-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const packageRoot = join(await realpath(root), "plugin-a");
  await mkdir(packageRoot);
  await writeFile(
    join(packageRoot, "package.json"),
    JSON.stringify({
      name: "@company/plugin-a",
      version: "1.2.3",
      dsh: { client: "lib/client.js" },
    }),
  );
  const p = policy();
  p.desktop = [];
  t.mock.method(globalThis, "fetch", async () => Response.json(p));
  const callback = () => {};
  let route;
  const ctx = {
    loader: {
      entries: () => [
        {
          options: { name: "@company/plugin-a" },
          fiber: { state: 2, runtime: { callback } },
          parent: {
            tree: {
              ctx: { baseUrl: "file:///fixture" },
              import: async () => ({
                pluginPackageVersion: { name: "@company/plugin-a", version: "1.2.3" },
              }),
            },
          },
        },
      ],
      unwrapExports: () => callback,
    },
    registry: { resolve: () => callback },
    get: (name) =>
      name === "pluginPackages"
        ? { packageOf: () => ({ dir: packageRoot }) }
        : { graph: () => ({ entries: [{ id: "@company/plugin-a", rev: "revision-a" }] }) },
    connection: {
      fetch: {
        register: (value) => {
          route = value.fetch;
          return () => {};
        },
      },
    },
  };
  const gate = mountUpdatePolicy(ctx, root, "stable");
  t.after(() => gate.dispose());
  await gate.check("/other/plugin/declarations.json");
  assert.throws(() => gate.assert(packageRoot + "/declarations.json"), /立即更新/);
  assert.doesNotThrow(() => gate.assert(packageRoot + "-other/declarations.json"));
  const page = crypto.randomUUID();
  const status = await route(new Request(`https://local/api/gea/update-policy?page=${page}`));
  const body = await status.json();
  assert.equal(body.restrictions[0].kind, "plugin");
  const report = {
    page,
    nonce: body.nonce,
    modules: [{ name: "@company/plugin-a", version: "1.2.4", revision: "old-revision" }],
  };
  const result = await route(
    new Request("https://local/api/gea/update-policy", {
      method: "POST",
      body: JSON.stringify(report),
    }),
  );
  assert.equal(result.status, 503);
  assert.throws(() => gate.assert(packageRoot + "/declarations.json"), /立即更新/);
});
