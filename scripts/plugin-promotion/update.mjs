import { readFileSync } from "node:fs";
import assert from "node:assert/strict";
import { join, delimiter } from "node:path";
import { readFile, realpath, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { parse } from "yaml";
import { channelReferences } from "./channel.mjs";
import { installationTargets } from "./evidence.mjs";
import { pathToFileURL } from "node:url";
import {
  createPluginUpdateController,
  createPluginReleaseSource,
  createPluginUpdatePriority,
  prepareWindowsFileCommit,
  mountManagedPluginDistribution,
  pendingTestPluginRestart,
  readPluginUpdateCore,
  openCompanyInstallation,
} from "./subject.mjs";
const json = async (p) => JSON.parse(await readFile(p, "utf8"));
const home = process.env.DSH_HOME,
  res = process.env.RES,
  support = join(res, "runtime"),
  dir = join(home, "profiles/desktop"),
  runtime = join(dir, "gea/plugin-updates");
const { core: proof, source: config } = parse(
  await readFile(join(dir, "cordis.patch.yml"), "utf8"),
).find((x) => x.id === "gea-proof").config.pluginUpdates;
const root = join(res, "app.asar"),
  sdk = join(root, "dsh/node_modules");
const anchor = join(sdk, "@deepseek-ai/dsh/package.json");
const profile = {
  name: "desktop",
  dir,
  installAnchor: anchor,
  cwd: home,
  home,
  packageManager: {
    command: process.execPath,
    args: ["--expose-internals", join(support, "pnpm/bin/pnpm.mjs")],
    env: {
      ELECTRON_RUN_AS_NODE: "1",
      DSH_DESKTOP_NODE_EXECUTABLE: process.execPath,
      DSH_HOME: home,
      PATH: join(support, "bin") + delimiter + process.env.PATH,
    },
  },
};
const manifests = async () =>
  Promise.all(
    Object.keys((await json(join(dir, "package.json"))).dependencies)
      .filter((name) => name.startsWith("@") || name === "dsh-agent-manage")
      .map(async (name) => {
        const meta = await json(join(dir, "node_modules", name, "package.json"));
        return { name, version: meta.version, enabled: false };
      }),
  );
const ctx = {
  profileContext: profile,
  pluginManager: {
    listBundles: manifests,
    registries: async () => ({
      registry: null,
      resolved: "https://registry.npmjs.org/",
      fallbackRegistries: [],
    }),
  },
  logger: { info: console.log, warn: (s, e) => console.log(s, e?.message ?? e) },
  fiber: { entry: { parent: { tree: { ctx: { baseUrl: pathToFileURL(anchor) } } } } },
  get: (name) =>
    name === "pluginPackages"
      ? {
          packageOf: (name) => ({
            dir: join(sdk, name),
            manifest: JSON.parse(readFileSync(join(sdk, name, "package.json"))),
          }),
        }
      : undefined,
};
const core = await readPluginUpdateCore(ctx, proof);
const installation = await openCompanyInstallation(dir);
const identity = new AbortController();
const proofs = async (hostProcessIdentity) =>
  Promise.all(
    (await manifests()).map(async ({ name, version }) => ({
      name,
      resolvedDir: await realpath(join(dir, "node_modules", name)),
      host: { kind: "active", stamp: { name, version }, identity: "seed-" + name },
      client: {
        kind: "observed",
        stamp: { name, version },
        identity: "seed-client-" + name,
        binding: { hostProcessIdentity, pageIdentity: "fixture", nonce: "isolated" },
      },
    })),
  );
const before = await manifests();
console.log(
  "baseline",
  before.map((x) => x.version),
);
const input = process.env.INPUT;
const envelope = await readFile(join(input, "channel.json"));
const payload = JSON.parse(Buffer.from(JSON.parse(envelope).payloadBase64, "base64"));
const environment = process.env.LANE === "test" ? "test" : "production";
if (environment === "test") {
  config.channel = payload.channel;
  config.channelUrl = config.channelUrl.replace(
    "plugin-detail-stable.json",
    "plugin-detail-test.json",
  );
}
const snapshots = new Map([[config.channelUrl, envelope]]);
for (const ref of channelReferences(payload)) {
  const bytes = await readFile(join(input, ref.sha256 + ".release.json"));
  const release = JSON.parse(bytes);
  snapshots.set(ref.url, bytes);
  snapshots.set(
    release.artifact.url,
    await readFile(join(input, release.artifact.sha256 + ".tgz")),
  );
}
globalThis.fetch = async (url) => {
  assert.ok(snapshots.has(String(url)), String(url));
  return new Response(snapshots.get(String(url)));
};
const priority = createPluginUpdatePriority();
const fileCommit =
  process.platform === "win32"
    ? await prepareWindowsFileCommit(join(runtime, "win"), anchor, core.version)
    : undefined;
const source = createPluginReleaseSource(config, {
  trustDirectory: join(runtime, "source-trust"),
  resolveAuthentication: async () => ({}),
  fileCommit,
});
const business = {
  status: () => ({ environment, authenticated: true }),
  identitySignal: () => identity.signal,
  watchIdentity: () => () => {},
  assertManagedPluginIdentity: async (env) => assert.equal(env, environment),
};
const managedDirectory = join(dir, "gea/test-plugin-distribution");
const distribution = mountManagedPluginDistribution(
  ctx,
  business,
  { [environment]: config },
  { core: proof },
  managedDirectory,
  priority,
);
const controller = createPluginUpdateController({
  profile,
  core,
  runtimeDirectory: runtime,
  source,
  priority,
  fileCommit,
  managedPlan: distribution.plan,
  identitySignal: business.identitySignal,
  testRestart: () => pendingTestPluginRestart(dir, managedDirectory),
  readRuntimeProofs: proofs,
});
try {
  await controller.initialize();
  const attempt = await controller.prepareAll();
  console.log("accepted", attempt);
  assert.ok(attempt.id, "No upgrade is available from this desktop baseline");
  const managedOnly =
    attempt.ready === true &&
    (await pendingTestPluginRestart(dir, managedDirectory)) === attempt.id;
  const deadline = Date.now() + 200000;
  while (!managedOnly && !controller.restartReady() && Date.now() < deadline) {
    const op = controller.snapshot().operation;
    if (["failed", "unknown", "restored"].includes(op?.stage)) throw Error(op.diagnostic);
    await new Promise((r) => setTimeout(r, 250));
  }
  const op = controller.snapshot().operation;

  assert.equal((await installation.store.status()).pending, attempt.id);
  assert.deepEqual(await manifests(), before);
  const targets = installationTargets(
    attempt.id,
    op,
    managedOnly ? await json(join(managedDirectory, "pending-restart.json")) : null,
  );
  console.log("pending", targets);
  const packages = await json(join(input, "packages.json"));
  for (const { name, version } of packages)
    assert.equal(targets[name] ?? before.find((b) => b.name === name)?.version, version, name);
  await writeFile(
    join(home, "acceptance.json"),
    JSON.stringify({
      before,
      managedOnly,
      packages,
      core: core.head,
      targets,
      id: attempt.id,
      channelSha256: createHash("sha256").update(envelope).digest("hex"),
    }),
  );
} finally {
  distribution.dispose();
  await controller.dispose();
}
