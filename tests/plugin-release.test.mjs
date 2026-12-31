import test from "node:test";
import assert from "node:assert/strict";
import semver from "semver";
import { readFile } from "node:fs/promises";
import { productionManifest } from "../scripts/production-manifest.mjs";
import { companyReleaseIndex } from "../desktop/company-archives.mjs";
import {
  validatePluginCombination,
  planPluginUpdate,
  planPluginSuiteVersions,
  planPluginSuiteUpdate,
  projectPluginRelease,
  parsePluginChannel,
} from "../src/shared/plugin-release.mjs";
const W = "@cleverc2200/dsh-agent-workbench",
  M = "dsh-agent-manage",
  G = "@cleverc2200/gea-dsh-prototype";
const core = {
  head: "a".repeat(40),
  version: "0.2.0-rc.2",
  sdk: { "@deepseek-ai/dsh-tools": "0.2.0-rc.2" },
};
const graph = [
  { name: W, version: "1.0.0" },
  { name: M, version: "2.0.0" },
  {
    name: G,
    version: "3.0.0",
    peerDependencies: { [W]: "1.0.0", [M]: "2.0.0" },
  },
];
test("the 0.2 update is accepted by the legacy desktop version reader", async () => {
  const version = "0.0.544";
  const online = [
    { name: W, version: "0.1.178" },
    { name: M, version: "0.6.3-company.92" },
    { name: G, version: "0.0.365" },
  ];
  const bundled = [
    { name: W, version: "0.1.177" },
    { name: M, version: "0.6.3-company.91" },
    { name: G, version: "0.0.365" },
  ];
  const releases = online.map((manifest) => ({
    ...manifest,
    version: manifest.name === G ? version : manifest.version,
    supportedCores: [core],
    dataCompatibility: { kind: "preserve" },
  }));
  for (const [installed, expected] of [
    [bundled, [W, M, G]],
    [online, [G]],
  ]) {
    const plan = planPluginSuiteVersions({ releases, core, installed });
    assert.equal(plan.kind, "ready");
    assert.deepEqual(
      plan.releases.map(({ name }) => name),
      expected,
    );
  }
  assert.ok(companyReleaseIndex(G, version) > companyReleaseIndex(G, "0.0.365"));
});
test("managed installation strategy survives signed release projection", () => {
  const release = projectPluginRelease({
    manifest: { name: G, version: "0.0.307", geaPluginUpdateStrategy: "managed-suite" },
    artifact: {
      url: `https://fixture.invalid/${"a".repeat(64)}/gea.tgz`,
      size: 1,
      sha256: "a".repeat(64),
    },
    supportedCores: [core],
    dataCompatibility: { kind: "preserve" },
    notes: "managed installation",
  });
  assert.equal(release.updateStrategy, "managed-suite");
});
test("personal memory is an optional update alongside the unchanged three-package suite", () => {
  const memory = projectPluginRelease({
    manifest: { name: "@cleverc2200/dsh-personal-memory", version: "0.1.2" },
    artifact: {
      url: `https://fixture.invalid/${"b".repeat(64)}/memory.tgz`,
      size: 1,
      sha256: "b".repeat(64),
    },
    supportedCores: [core],
    dataCompatibility: { kind: "preserve" },
    notes: "memory",
  });
  const releases = graph.map((manifest) =>
    projectPluginRelease({
      manifest,
      artifact: memory.artifact,
      supportedCores: [core],
      dataCompatibility: { kind: "preserve" },
      notes: "suite",
    }),
  );
  const installed = [...graph, { name: memory.name, version: "0.1.1" }];
  assert.equal(planPluginSuiteVersions({ releases, core, installed }).kind, "current");
  const plan = planPluginSuiteVersions({ releases: [...releases, memory], core, installed });
  assert.equal(plan.kind, "ready");
  assert.deepEqual(
    plan.releases.map((row) => row.name),
    [memory.name],
  );
  assert.equal(planPluginSuiteVersions({ releases: [memory], core, installed }).kind, "blocked");
  const ref = (name) => ({
    name,
    url: `https://fixture.invalid/${"b".repeat(64)}/release.json`,
    sha256: "b".repeat(64),
  });
  const old = {
    schema: 1,
    suite: true,
    channel: "test",
    revision: 1,
    issuedAt: "2026-11-11T00:00:00.000Z",
    expiresAt: "2026-11-12T00:00:00.000Z",
    releases: [ref(G)],
    companionReleases: [ref(W), ref(M)],
  };
  assert.equal(parsePluginChannel(old).optionalReleases, undefined);
  assert.deepEqual(
    parsePluginChannel({ ...old, optionalReleases: [ref(memory.name)] }).optionalReleases,
    [ref(memory.name)],
  );
  assert.throws(() => parsePluginChannel({ ...old, optionalReleases: [ref(W)] }));
  assert.throws(() =>
    parsePluginChannel({ ...old, optionalReleases: [ref(memory.name), ref(memory.name)] }),
  );
});
test("the Windows 0.4 suite updates the bundled Workbench and GEA while keeping Manage", async () => {
  const source = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8"));
  const rc = { head: "8f9cd993bccded99b4b01fe517f3823dfc61a1f5", version: "0.4.0-rc.1", sdk: {} };
  assert.equal(source.engines.dsh, rc.version);
  const installed = [
    { name: W, version: "0.1.327-r17.1" },
    { name: M, version: "0.6.3-company.120.r17.1" },
    { name: G, version: "0.0.543-r17.1" },
  ];
  const releases = installed.map(({ name, version }) => ({
    name,
    version: name === G ? source.version : name === W ? "0.1.328-r17.1" : version,
    supportedCores: [rc],
    dataCompatibility: { kind: "preserve" },
  }));
  const plan = planPluginSuiteVersions({ core: rc, releases, installed });
  assert.equal(plan.kind, "ready");
  assert.deepEqual(
    plan.releases.map(({ name }) => name),
    [W, G],
  );
  assert.throws(
    () => companyReleaseIndex(G, source.version),
    /GEA_LEGACY_ARCHIVE_VERSION_UNSUPPORTED/,
  );
});

test("the production declaration accepts published Workbench versions and retains explicit boundaries", async () => {
  const source = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8"));
  const manifest = productionManifest(source, {
    [W]: "0.1.73",
    [M]: "0.6.3-company.54",
    "@changfenhuang/dsh-genui": "0.11.3",
  });
  const issues = (version) =>
    validatePluginCombination({
      core,
      manifests: [
        { name: W, version },
        {
          name: G,
          version: manifest.version,
          peerDependencies: { [W]: manifest.peerDependencies[W] },
        },
      ],
    });
  if (source.engines?.dsh === "0.4.0-rc.1") {
    for (const valid of ["0.1.327-r17.1", "0.1.328-r17.1"]) assert.deepEqual(issues(valid), []);
    for (const invalid of ["0.1.72", "0.1.327", "0.1.328", "0.1.329-r17.1", "0.999.0"])
      assert.ok(issues(invalid).some((issue) => issue.code === "PEER_INCOMPATIBLE"));
    return;
  }
  assert.deepEqual(issues("0.1.72"), []);
  assert.deepEqual(issues("0.1.73"), []);
  assert.deepEqual(issues("0.1.76"), []);
  assert.deepEqual(issues("0.1.77"), []);
  assert.deepEqual(issues("0.1.78"), []);
  assert.deepEqual(issues("0.1.79"), []);
  assert.deepEqual(issues("0.1.80"), []);
  assert.deepEqual(issues("0.1.81"), []);
  assert.deepEqual(issues("0.1.82"), []);
  assert.deepEqual(issues("0.1.83"), []);
  assert.deepEqual(issues("0.1.84"), []);
  assert.deepEqual(issues("0.1.85"), []);
  assert.deepEqual(issues("0.1.86"), []);
  assert.deepEqual(issues("0.1.87"), []);
  assert.deepEqual(issues("0.1.88"), []);
  assert.deepEqual(issues("0.1.89"), []);
  assert.deepEqual(issues("0.1.91"), []);
  assert.deepEqual(issues("0.1.92"), []);
  const accepted = manifest.peerDependencies[W].split(" || ");
  assert.ok(accepted.every((version) => semver.valid(version)));
  const latest = semver.rsort(accepted)[0];
  assert.deepEqual(issues(latest), []);
  assert.ok(
    issues(semver.inc(latest, "patch")).some((issue) => issue.code === "PEER_INCOMPATIBLE"),
  );
  assert.ok(issues("0.999.0").some((issue) => issue.code === "PEER_INCOMPATIBLE"));
});
test("single-package update validates existing consumers and permits independently compatible versions", () => {
  assert.deepEqual(validatePluginCombination({ core, manifests: graph }), []);
  assert.equal(
    validatePluginCombination({
      core,
      manifests: graph.map((m) => (m.name === W ? { ...m, version: "1.1.0" } : m)),
    })[0].code,
    "PEER_INCOMPATIBLE",
  );
  assert.deepEqual(
    validatePluginCombination({
      core,
      manifests: graph.map((m) => (m.name === G ? { ...m, version: "3.1.0" } : m)),
    }),
    [],
  );
});
const artifact = {
  url: `https://fixture.invalid/releases/${"b".repeat(64)}/gea.tgz`,
  size: 100,
  sha256: "b".repeat(64),
};
const release = () =>
  projectPluginRelease({
    manifest: { ...graph[2], version: "3.1.0" },
    artifact,
    supportedCores: [core],
    dataCompatibility: { kind: "preserve" },
    notes: "Fix",
  });
test("the recovery release replaces both desktop 216 variants after the KPI companion update", async () => {
  const manifest = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8"));
  const releases = [
    { name: W, version: "0.1.51" },
    { name: M, version: "0.6.3-company.47" },
    { name: manifest.name, version: manifest.version },
  ].map((manifest) =>
    projectPluginRelease({
      manifest,
      artifact,
      supportedCores: [core],
      dataCompatibility: { kind: "preserve" },
      notes: "KPI startup recovery",
    }),
  );
  for (const gea of [
    { name: G, version: "0.0.216" },
    {
      name: G,
      version: "0.0.216",
      artifactSha256: "05aebeb4843ca295249583fa220f579eb0eade3b7f88258657c3d1f95a78d3f9",
    },
    {
      name: G,
      version: "0.0.216",
      artifactSha256: "27ba6ae8b27f9d8e2941cb8223120bfc515368c953d38a0059bf69b69c2a1915",
    },
  ]) {
    const installed = [
      { name: W, version: "0.1.51" },
      { name: M, version: "0.6.3-company.47" },
      gea,
    ];
    const plan = planPluginSuiteVersions({ releases, core, installed });
    assert.equal(plan.kind, "ready");
    assert.deepEqual(
      plan.releases.map(({ name }) => name),
      [G],
    );
  }
});
test("suite planning upgrades mutually dependent old versions without intermediate mixtures", () => {
  const releases = graph.map((manifest, index) =>
    projectPluginRelease({
      manifest: {
        ...manifest,
        version: ["1.1.0", "2.1.0", "3.1.0"][index],
        peerDependencies: { [W]: "1.1.0", [M]: "2.1.0", [G]: "3.1.0" },
      },
      artifact,
      supportedCores: [core],
      dataCompatibility: { kind: "preserve" },
      notes: "suite",
    }),
  );
  assert.ok(
    releases.every(
      (release) => planPluginUpdate({ release, core, installed: graph }).kind === "blocked",
    ),
  );
  const plan = planPluginSuiteUpdate({ releases, core, installed: graph });
  assert.equal(plan.kind, "ready");
  assert.deepEqual(plan.releases, releases);
  const installed = releases.map((r) => ({
    ...r,
    artifactSha256: r.artifact.sha256,
  }));
  assert.equal(planPluginSuiteUpdate({ releases, core, installed }).kind, "current");
  assert.equal(
    planPluginSuiteUpdate({
      releases: releases.slice(1),
      core,
      installed: graph,
    }).code,
    "RELEASE_NOT_PUBLISHED",
  );
  assert.equal(
    planPluginSuiteUpdate({
      releases: [releases[0], releases[0], releases[2]],
      core,
      installed: graph,
    }).code,
    "RELEASE_NOT_PUBLISHED",
  );
  assert.equal(
    planPluginSuiteUpdate({
      releases,
      core,
      installed: [
        ...graph,
        {
          name: "consumer",
          version: "1.0.0",
          peerDependencies: { [W]: "1.0.0" },
        },
      ],
    }).code,
    "COMBINATION_INCOMPATIBLE",
  );
  for (const [change, code] of [
    [{ version: "2.9.0" }, "DOWNGRADE_FORBIDDEN"],
    [{ supportedCores: [] }, "CORE_UNSUPPORTED"],
    [
      {
        dataCompatibility: {
          kind: "migration-required",
          note: "manual migration",
        },
      },
      "DATA_MIGRATION_REQUIRED",
    ],
  ]) {
    assert.equal(
      planPluginSuiteUpdate({
        releases: releases.map((r) => (r.name === G ? { ...r, ...change } : r)),
        core,
        installed: graph,
      }).code,
      code,
    );
  }
});
test("release projection keeps final manifest peers and fixed Core identity; plan prevents downgrade and replacement", () => {
  const r = release();
  assert.deepEqual(r.requires, { [W]: "1.0.0", [M]: "2.0.0" });
  assert.deepEqual(r.supportedCores, [{ head: core.head, version: core.version }]);
  assert.equal(planPluginUpdate({ release: r, core, installed: graph }).kind, "ready");
  assert.equal(
    planPluginUpdate({
      release: r,
      core: { ...core, head: "c".repeat(40) },
      installed: graph,
    }).code,
    "CORE_UNSUPPORTED",
  );
  assert.equal(
    planPluginUpdate({
      release: { ...r, version: "2.9.0" },
      core,
      installed: graph,
    }).code,
    "DOWNGRADE_FORBIDDEN",
  );
  assert.equal(
    planPluginUpdate({
      release: { ...r, version: "3.0.0" },
      core,
      installed: graph.map((m) => ({ ...m, artifactSha256: "c".repeat(64) })),
    }).code,
    "SAME_VERSION_CONTENT_MISMATCH",
  );
  assert.equal(
    planPluginUpdate({
      release: {
        ...r,
        dataCompatibility: {
          kind: "migration-required",
          note: "one-time migration",
        },
      },
      core,
      installed: graph,
    }).code,
    "DATA_MIGRATION_REQUIRED",
  );
});
test("optional installed peers are checked and unrelated installed consumers block breaking updates", () => {
  const releaseCandidate = release();
  const consumer = {
    name: "customer-dashboard",
    version: "1.0.0",
    peerDependencies: { [G]: "3.0.0" },
  };
  assert.equal(
    planPluginUpdate({
      release: releaseCandidate,
      core,
      installed: [...graph, consumer],
    }).code,
    "COMBINATION_INCOMPATIBLE",
  );
  assert.equal(
    validatePluginCombination({
      core,
      manifests: [
        {
          name: G,
          version: "3.0.0",
          peerDependencies: { "optional-renderer": "^2" },
          peerDependenciesMeta: { "optional-renderer": { optional: true } },
        },
      ],
    }).length,
    0,
  );
  assert.equal(
    validatePluginCombination({
      core,
      manifests: [
        {
          name: G,
          version: "3.0.0",
          peerDependencies: { "optional-renderer": "^2" },
          peerDependenciesMeta: { "optional-renderer": { optional: true } },
        },
        { name: "optional-renderer", version: "1.0.0" },
      ],
    })[0].code,
    "PEER_INCOMPATIBLE",
  );
});
test("independent channel projection retains the other two references and advances revision", async () => {
  const { mergePluginChannelRelease } = await import("../src/shared/plugin-release.mjs");
  const previous = {
    schema: 1,
    channel: "test",
    revision: 1,
    issuedAt: "2026-10-14T01:00:00.000Z",
    expiresAt: "2026-10-15T01:00:00.000Z",
    releases: [W, M, G].map((name, index) => ({
      name,
      url: `https://fixture.invalid/${String(index).repeat(64)}/release.json`,
      sha256: String(index).repeat(64),
    })),
  };
  const selected = {
    ...previous.releases[1],
    sha256: "d".repeat(64),
    url: `https://fixture.invalid/${"d".repeat(64)}/release.json`,
  };
  const next = mergePluginChannelRelease({
    previous,
    release: selected,
    revision: 2,
    issuedAt: previous.issuedAt,
    expiresAt: previous.expiresAt,
  });
  assert.deepEqual(next.releases, [previous.releases[0], selected, previous.releases[2]]);
  assert.throws(
    () =>
      mergePluginChannelRelease({
        previous,
        release: selected,
        revision: 1,
        issuedAt: previous.issuedAt,
        expiresAt: previous.expiresAt,
      }),
    /CHANNEL_REVISION_REQUIRED/,
  );
});

test("historical companion upgrades require an explicit declaration and preserve its boundary", async () => {
  const source = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8"));
  for (const [name, previous, added, undeclared] of [
    [W, ["0.1.9", "0.1.10"], "0.1.11", "0.1.12"],
    [
      M,
      ["0.6.3-company.16", "0.6.3-company.17", "0.6.3-company.18", "0.6.3-company.19"],
      "0.6.3-company.20",
      "0.6.3-company.21",
    ],
  ]) {
    const issues = (declared, version) => {
      const range = declared.join(" || ");
      const manifest = productionManifest(
        {
          ...source,
          peerDependencies: { ...source.peerDependencies, [name]: range },
        },
        {
          [W]: "0.1.10",
          [M]: "0.6.3-company.19",
          "@changfenhuang/dsh-genui": "0.11.3",
        },
      );
      assert.equal(manifest.peerDependencies[name], range);
      return validatePluginCombination({
        core,
        manifests: [
          { name, version },
          {
            name: G,
            version: manifest.version,
            peerDependencies: { [name]: manifest.peerDependencies[name] },
          },
        ],
      });
    };
    assert.ok(issues(previous, added).some((issue) => issue.code === "PEER_INCOMPATIBLE"));
    for (const version of [...previous, added])
      assert.deepEqual(issues([...previous, added], version), []);
    assert.ok(
      issues([...previous, added], undeclared).some((issue) => issue.code === "PEER_INCOMPATIBLE"),
    );
  }
});

test("company-peer update plans allow GEA first to bridge Workbench .9 to .10 and Manage .18 to .19", async () => {
  const source = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8"));
  const manifest = productionManifest(
    {
      ...source,
      peerDependencies: {
        ...source.peerDependencies,
        [W]: "0.1.9 || 0.1.10",
        [M]: "0.6.3-company.16 || 0.6.3-company.17 || 0.6.3-company.18 || 0.6.3-company.19",
      },
    },
    {
      [W]: "0.1.10",
      [M]: "0.6.3-company.19",
      "@changfenhuang/dsh-genui": "0.11.3",
    },
  );
  const nextGea = {
    name: G,
    version: manifest.version,
    peerDependencies: Object.fromEntries(
      Object.entries(manifest.peerDependencies).filter(([name]) => [W, M, G].includes(name)),
    ),
  };
  const installed = [
    { name: W, version: "0.1.9" },
    { name: M, version: "0.6.3-company.18" },
    {
      name: G,
      version: "0.0.162",
      peerDependencies: {
        [W]: "0.1.9",
        [M]: "0.6.3-company.16 || 0.6.3-company.17 || 0.6.3-company.18",
      },
    },
  ];
  const project = (manifest) =>
    projectPluginRelease({
      manifest,
      artifact,
      supportedCores: [core],
      dataCompatibility: { kind: "preserve" },
      notes: "Company-peer-only upgrade fixture",
    });
  const nextWorkbench = { name: W, version: "0.1.10" };
  const nextManage = { name: M, version: "0.6.3-company.19" };
  assert.equal(
    planPluginUpdate({ release: project(nextWorkbench), core, installed }).code,
    "COMBINATION_INCOMPATIBLE",
  );
  assert.equal(planPluginUpdate({ release: project(nextGea), core, installed }).kind, "ready");
  const afterGea = installed.map((entry) => (entry.name === G ? nextGea : entry));
  assert.equal(
    planPluginUpdate({
      release: project(nextWorkbench),
      core,
      installed: afterGea,
    }).kind,
    "ready",
  );
  const afterWorkbench = afterGea.map((entry) => (entry.name === W ? nextWorkbench : entry));
  assert.equal(
    planPluginUpdate({
      release: project(nextManage),
      core,
      installed: afterWorkbench,
    }).kind,
    "ready",
  );
});

test("a partial channel adds an independently published package without replacing existing references", async () => {
  const { mergePluginChannelRelease } = await import("../src/shared/plugin-release.mjs");
  const reference = (name) => ({
    name,
    sha256: "a".repeat(64),
    url: `https://fixture.invalid/${"a".repeat(64)}/release.json`,
  });
  const previous = {
    schema: 1,
    channel: "test",
    revision: 1,
    issuedAt: "2026-10-15T01:00:00.000Z",
    expiresAt: "2026-10-16T01:00:00.000Z",
    releases: [reference(G)],
  };
  const next = mergePluginChannelRelease({
    previous,
    release: reference(W),
    revision: 2,
    issuedAt: previous.issuedAt,
    expiresAt: previous.expiresAt,
  });
  assert.deepEqual(next.releases, [reference(G), reference(W)]);
});

test("schema1 bridge keeps GEA visible to legacy readers and companion references through merge and encoding", async () => {
  const { parsePluginChannel, mergePluginChannelRelease } =
    await import("../src/shared/plugin-release.mjs");
  const { encodePluginChannel } = await import("../scripts/plugin-channel.mjs");
  const reference = (name, sha256) => ({
    name,
    sha256,
    url: `https://fixture.invalid/${sha256}/release.json`,
  });
  const previous = {
    schema: 1,
    channel: "test",
    revision: 1,
    issuedAt: "2026-10-20T01:00:00.000Z",
    expiresAt: "2026-10-21T01:00:00.000Z",
    releases: [reference(G, "a".repeat(64))],
    companionReleases: [reference(W, "b".repeat(64)), reference(M, "c".repeat(64))],
  };
  assert.deepEqual(parsePluginChannel(previous), previous);
  const selected = reference(W, "d".repeat(64));
  const next = mergePluginChannelRelease({
    previous,
    release: selected,
    revision: 2,
    issuedAt: previous.issuedAt,
    expiresAt: previous.expiresAt,
  });
  assert.deepEqual(next.releases, previous.releases);
  assert.deepEqual(next.companionReleases, [selected, previous.companionReleases[1]]);
  const envelope = encodePluginChannel({
    payload: next,
  });
  const raw = Buffer.from(envelope.payloadBase64, "base64");
  assert.deepEqual(Object.keys(envelope), ["payloadBase64"]);
  assert.deepEqual(JSON.parse(raw), next);
  for (const change of [
    (p) => {
      p.companionReleases.push(p.releases[0]);
    },
    (p) => {
      p.companionReleases = [p.companionReleases[0], p.companionReleases[0]];
    },
    (p) => {
      p.companionReleases[0].url = "https://external.invalid/releases.json";
    },
    (p) => {
      p.releases.push(p.companionReleases.pop());
    },
  ]) {
    const invalid = structuredClone(previous);
    change(invalid);
    assert.throws(() => parsePluginChannel(invalid));
  }
});

test("incompatible installed consumer retains its real long semver diagnostic and remains blocked", async () => {
  const { planUpdateProblem, parseUpdateProblem } =
    await import("../src/shared/plugin-update-diagnostics.ts");
  const required =
    "0.1.9 || 0.1.10 || 0.1.11 || 0.1.12 || 0.1.13-sales.1 || 0.1.14-sales.1 || 0.1.15-sales.1 || 0.1.16-sales.1 || 0.1.16-resubmit.1 || 0.1.16-resubmit.2 || 0.1.16-resubmit.3";
  const installed = [
    { name: W, version: "0.1.16-resubmit.3" },
    {
      name: G,
      version: "0.0.171-resubmit.4",
      peerDependencies: { [W]: required },
    },
  ];
  const next = projectPluginRelease({
    manifest: { name: W, version: "0.1.17" },
    artifact,
    supportedCores: [core],
    dataCompatibility: { kind: "preserve" },
    notes: "Bridge diagnostic",
  });
  const plan = planPluginUpdate({ release: next, core, installed });
  assert.equal(plan.kind, "blocked");
  assert.equal(plan.code, "COMBINATION_INCOMPATIBLE");
  const problem = planUpdateProblem(plan, next, core, installed);
  assert.equal(problem.requirements[0].required, required);
  assert.equal(problem.requirements[0].current, "0.1.16-resubmit.3");
  assert.equal(problem.requirements[0].candidate, "0.1.17");
  assert.deepEqual(parseUpdateProblem(problem), problem);
  for (const mutate of [
    (p) => {
      p.requirements[0].required = "not a semver range";
    },
    (p) => {
      p.requirements[0].required = "1.0.0 || ".repeat(600) + "1.0.0";
    },
    (p) => {
      p.requirements[0].consumer = "a".repeat(161);
    },
    (p) => {
      p.requirements[0].installed = "1.0.0+" + "a".repeat(160);
    },
  ]) {
    const invalid = structuredClone(problem);
    mutate(invalid);
    assert.throws(() => parseUpdateProblem(invalid), /UPDATE_STATUS_INVALID/);
  }
});

test("stable and test channels enroll future managed plugins without replacing the suite or other managed references", async () => {
  const { mergePluginChannelRelease, parsePluginChannel } =
    await import("../src/shared/plugin-release.mjs");
  const reference = (name, digit) => ({
    name,
    sha256: digit.repeat(64),
    url: "https://fixture.invalid/" + digit.repeat(64) + "/release.json",
  });
  for (const channel of ["stable", "plugin-detail-test"]) {
    const initial = {
      schema: 1,
      channel,
      revision: 1,
      suite: true,
      issuedAt: "2026-12-14T00:00:00.000Z",
      expiresAt: "2027-01-01T00:00:00.000Z",
      releases: [reference(G, "1"), reference(W, "2"), reference(M, "3")],
      optionalReleases: [reference("@cleverc2200/dsh-personal-memory", "4")],
    };
    const merge = (previous, release) =>
      mergePluginChannelRelease({ ...initial, previous, release, revision: previous.revision + 1 });
    const one = reference("@fixture/first", "5"),
      two = reference("@another/second", "6"),
      next = reference(one.name, "7");
    const result = merge(merge(merge(initial, one), two), next);
    assert.deepEqual(result, { ...initial, revision: 4, managedReleases: [next, two] });
    assert.deepEqual(parsePluginChannel(result, { readManagedReleases: false }), {
      ...initial,
      revision: 4,
    });
    assert.throws(() => merge(result, reference("@deepseek-ai/private", "8")));
  }
});
