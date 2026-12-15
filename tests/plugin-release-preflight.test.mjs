import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { writeFile, readFile, rm, mkdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import { createHash } from "node:crypto";
import { companyPackageNames, testPluginChannel } from "../src/shared/plugin-release.mjs";

const [W, M, G] = companyPackageNames;
import { createReleasePreflightFixture as fixture } from "./fixtures/plugin-release-preflight.mjs";

const repositories = ["dsh-agent-workbench", "dsh-agent-manage", "dsh-gea-plugin"].map(
  (name) => "CleverC2200/" + name,
);

function githubFixture(
  sources,
  { conclusion = "success", checkedHead, workflowEvent = "pull_request" } = {},
) {
  const responses = {};
  for (const [index, source] of sources.entries()) {
    const repository = repositories[index];
    responses[`repos/${repository}/git/ref/heads/main`] = {
      object: { sha: index === 2 ? "d".repeat(40) : source.head },
    };
  }
  const repository = repositories[2];
  const path = `repos/${repository}`;
  const head = sources.find((item) => item.name === G).head;
  const repo = { full_name: repository, id: 42 };
  responses[`${path}/compare/${head}...${"d".repeat(40)}?per_page=1`] = {
    status: "diverged",
    merge_base_commit: { sha: "e".repeat(40) },
  };
  responses[`${path}/pulls/7`] = {
    state: "open",
    draft: false,
    head: { sha: head, ref: "feature", repo },
    base: { ref: "main", repo },
  };
  responses[`${path}/branches/main/protection`] = {
    required_status_checks: {
      strict: true,
      checks: [{ context: "candidate-quality", app_id: 15368 }],
    },
    enforce_admins: { enabled: true },
  };
  const check = {
    id: 13,
    head_sha: checkedHead ?? head,
    name: "candidate-quality",
    app: { id: 15368 },
    status: "completed",
    conclusion,
    check_suite: { id: 12 },
  };
  responses[`${path}/commits/${head}/check-runs?per_page=100&filter=all&page=1`] = {
    total_count: 1,
    check_runs: [check],
  };
  const workflow = { id: 9, path: ".github/workflows/source-quality.yml" };
  responses[`${path}/actions/workflows/source-quality.yml`] = workflow;
  responses[`${path}/actions/runs?check_suite_id=12&per_page=100`] = {
    workflow_runs: [
      {
        workflow_id: workflow.id,
        path: workflow.path,
        event: workflowEvent,
        head_sha: head,
        head_branch: "feature",
        repository: repo,
        head_repository: repo,
        pull_requests: [
          {
            number: 7,
            head: { ref: "feature", repo },
            base: { ref: "main", repo },
          },
        ],
      },
    ],
  };
  return responses;
}

const readGitHubFixture = (responses) => async (path) => {
  assert.ok(Object.hasOwn(responses, path), path);
  return responses[path];
};

test("unchanged published companions require both deployed archive identity and the exact source tag", async (t) => {
  const f = await fixture(t);
  const row = f.delivery.packages[0];
  const target = f.input.targets[0];
  const manifest = JSON.parse(
    execFileSync("tar", ["-xOf", target.archive, "package/package.json"], { encoding: "utf8" }),
  );
  const git = (...args) => execFileSync("git", ["-C", row.source.path, ...args]);
  git("tag", `v${row.version}`, row.source.head);
  row.source.kind = "immutable-published-archive";
  delete row.source.buildReceipt;
  delete row.source.buildReceiptSha256;
  const save = () => writeFile(f.input.deliveryManifest, JSON.stringify(f.delivery));
  await save();
  assert.match((await f.run()).stderr, /RELEASE_PUBLISHED_ARCHIVE_PROOF_REQUIRED/);
  const deployed = f.input.deployed[0].installed;
  const previous = deployed.findIndex((installed) => installed.name === manifest.name);
  deployed[previous] = { ...manifest, artifactSha256: row.sha256 };
  assert.equal((await f.run()).status, 0);
  git("tag", "-d", `v${row.version}`);
  assert.match((await f.run()).stderr, /RELEASE_PUBLISHED_ARCHIVE_PROOF_REQUIRED/);
  git("tag", `v${row.version}`, row.source.head);
  const gea = f.delivery.packages.find((row) => row.name === G);
  gea.source.kind = "immutable-published-archive";
  await save();
  assert.match((await f.run()).stderr, /RELEASE_PUBLISHED_ARCHIVE_PROOF_REQUIRED/);
});

test("release preflight respects hash-bound provenance curation but never skips runtime outputs", async (t) => {
  const f = await fixture(t);
  const row = f.delivery.packages[0];
  const receipt = JSON.parse(await readFile(row.source.buildReceipt, "utf8"));
  const provenance = "lib/business/inventory-fixture/build-inputs.json";
  const body = '{"fixture":true}\n';
  await mkdir(join(row.source.path, "lib/business/inventory-fixture"), { recursive: true });
  await writeFile(join(row.source.path, provenance), body);
  const output = {
    path: provenance,
    sha256: createHash("sha256").update(body).digest("hex"),
  };
  receipt.outputs.push(output);
  const saveReceipt = async () => {
    await writeFile(row.source.buildReceipt, JSON.stringify(receipt));
    row.source.buildReceiptSha256 = createHash("sha256")
      .update(await readFile(row.source.buildReceipt))
      .digest("hex");
  };
  const saveDelivery = () => writeFile(f.input.deliveryManifest, JSON.stringify(f.delivery));
  await saveReceipt();
  row.excludedProvenanceFiles = [{ ...output }];
  await saveDelivery();
  const accepted = await f.run();
  assert.equal(accepted.status, 0, accepted.stderr);

  row.excludedProvenanceFiles[0].sha256 = "f".repeat(64);
  await saveDelivery();
  assert.match((await f.run()).stderr, /DELIVERY_BUILD_OUTPUT_MISSING_IN_ARCHIVE/);
  delete row.excludedProvenanceFiles;
  await saveDelivery();
  assert.match((await f.run()).stderr, /DELIVERY_BUILD_OUTPUT_MISSING_IN_ARCHIVE/);

  const missingRuntime = { path: "lib/missing-runtime.js", sha256: output.sha256 };
  await writeFile(join(row.source.path, missingRuntime.path), body);
  receipt.outputs.push(missingRuntime);
  await saveReceipt();
  row.excludedProvenanceFiles = [{ ...output }, missingRuntime];
  await saveDelivery();
  assert.match((await f.run()).stderr, /DELIVERY_BUILD_OUTPUT_MISSING_IN_ARCHIVE/);
});
test("old updaters bootstrap GEA then atomically install mutually dependent companions; suite-capable starts update directly", async (t) => {
  const f = await fixture(t, { mutualPeers: true });
  const result = await f.run();
  assert.equal(result.status, 0, result.stderr);
  const receipt = JSON.parse(result.stdout);
  assert.equal(receipt.targetCombination.strategy, "legacy-bootstrap");
  assert.equal(receipt.targetCombination.bootstrap, G);
  f.input.environment.installed.find((manifest) => manifest.name === G).geaPluginUpdateStrategy =
    "suite";
  const modern = await f.run();
  assert.equal(modern.status, 0, modern.stderr);
  assert.equal(JSON.parse(modern.stdout).targetCombination.strategy, "suite");
  const target = receipt.targets.find(({ release }) => release.name === G).release;
  const missingBootstrap = structuredClone(f.input);
  const start = missingBootstrap.environment;
  start.installed = start.installed.map((manifest) =>
    manifest.name === G ? { ...target, artifactSha256: target.artifact.sha256 } : manifest,
  );
  assert.match((await f.run(missingBootstrap)).stderr, /RELEASE_LEGACY_BRIDGE_REQUIRED/);
});
test("suite channel replaces all references only after validating the bound archives and the current environment", async (t) => {
  const { createPluginSuiteChannel, encodePluginChannel, mergePluginChannelRelease } =
    await import("../scripts/plugin-channel.mjs");
  const { parsePluginChannel } = await import("../src/shared/plugin-release.mjs");
  const f = await fixture(t, { workbenchVersion: "0.1.218" });
  const [deployed] = f.input.deployed;
  f.input.channel = testPluginChannel;
  f.input.deployed = [
    { ...structuredClone(deployed), id: "test", channel: testPluginChannel },
    { ...deployed, id: "stable", channel: "stable" },
  ];
  const result = await f.run();
  assert.equal(result.status, 0, result.stderr);
  const preflight = JSON.parse(result.stdout);
  const references = preflight.targets.map(({ release }) => {
    const sha256 = createHash("sha256")
      .update(JSON.stringify(release, null, 2) + "\n")
      .digest("hex");
    return {
      name: release.name,
      sha256,
      url: `https://fixture.invalid/${sha256}/release.json`,
    };
  });
  const previous = {
    schema: 1,
    channel: testPluginChannel,
    revision: 1,
    issuedAt: "2026-10-21T00:00:00.000Z",
    expiresAt: "2026-10-22T00:00:00.000Z",
    releases: references,
    optionalReleases: [{ ...references[0], name: "@cleverc2200/dsh-personal-memory" }],
  };
  const input = {
    previous,
    channel: testPluginChannel,
    pullRequests: { [G]: 7 },
    preflightInput: f.file,
    references,
    revision: 2,
    issuedAt: "2026-10-22T00:00:00.000Z",
    expiresAt: "2026-10-23T00:00:00.000Z",
  };
  const github = readGitHubFixture(githubFixture(preflight.sources));
  const channel = await createPluginSuiteChannel(input, github);
  assert.equal(channel.suite, true);
  assert.deepEqual(
    channel.releases.map((row) => row.name),
    [G],
  );
  assert.equal(channel.companionReleases.length, 2);
  assert.deepEqual(channel.optionalReleases, previous.optionalReleases);
  const future = { ...references[0], name: "@future/widget" };
  const existing = { ...references[1], name: "@future/other" };
  const memory = { ...references[2], name: previous.optionalReleases[0].name };
  const expanded = await createPluginSuiteChannel(
    {
      ...input,
      previous: { ...previous, managedReleases: [existing] },
      additionalReferences: [future, memory],
    },
    github,
  );
  assert.deepEqual(expanded.managedReleases, [existing, future]);
  assert.deepEqual(expanded.optionalReleases, [memory]);
  assert.deepEqual(expanded.companionReleases, channel.companionReleases);
  for (const additionalReferences of [[future, future], [references[0]]])
    await assert.rejects(
      createPluginSuiteChannel({ ...input, additionalReferences }, github),
      /CHANNEL_ADDITIONAL_REFERENCE_INVALID/,
    );
  const memoryChannel = mergePluginChannelRelease({
    previous: channel,
    release: previous.optionalReleases[0],
    revision: 3,
    issuedAt: "2026-10-23T00:00:00.000Z",
    expiresAt: "2026-10-24T00:00:00.000Z",
  });
  assert.deepEqual(memoryChannel.releases, channel.releases);
  assert.deepEqual(memoryChannel.companionReleases, channel.companionReleases);
  const envelope = encodePluginChannel({
    payload: channel,
  });
  assert.deepEqual(
    parsePluginChannel(JSON.parse(Buffer.from(envelope.payloadBase64, "base64"))),
    channel,
  );
  assert.throws(
    () =>
      mergePluginChannelRelease({
        previous: channel,
        release: references[0],
        revision: 3,
      }),
    /CHANNEL_SUITE_REPLACEMENT_REQUIRED/,
  );
  await assert.rejects(
    createPluginSuiteChannel({ ...input, references: references.slice(1) }, github),
    /CHANNEL_SUITE_TARGET_MISMATCH/,
  );
  await assert.rejects(
    createPluginSuiteChannel(
      {
        ...input,
        references: references.map((row, i) => (i ? row : { ...row, sha256: "f".repeat(64) })),
      },
      github,
    ),
    /CHANNEL_SUITE_TARGET_MISMATCH/,
  );
  const stablePreflight = join(f.root, "stable-preflight.json");
  const stableInput = structuredClone(f.input);
  stableInput.channel = "stable";
  stableInput.deployed[0].installed.find(({ name }) => name === W).version = "0.1.219";
  stableInput.deployed[1].installed.find(({ name }) => name === W).version = "0.1.217";
  await writeFile(stablePreflight, JSON.stringify(stableInput));
  const stable = {
    ...input,
    channel: "stable",
    previous: { ...previous, channel: "stable" },
    preflightInput: stablePreflight,
  };
  await assert.rejects(
    createPluginSuiteChannel({ ...stable, preflightInput: f.file }, github),
    /RELEASE_PREFLIGHT_CHANNEL_MISMATCH/,
  );
  await assert.rejects(
    createPluginSuiteChannel(stable, github),
    /PLUGIN_PUBLICATION_TARGET_INVALID/,
  );
  await assert.rejects(
    createPluginSuiteChannel({ ...stable, pullRequests: {} }, github),
    /PLUGIN_PUBLICATION_NOT_ON_MAIN/,
  );
  await assert.rejects(
    createPluginSuiteChannel({ ...input, previous: stable.previous }, github),
    /PLUGIN_PUBLICATION_CHANNEL_MISMATCH/,
  );
  for (const checks of [
    { conclusion: "failure" },
    { conclusion: "skipped" },
    { checkedHead: "f".repeat(40) },
    { workflowEvent: "workflow_dispatch" },
  ])
    await assert.rejects(
      createPluginSuiteChannel(input, readGitHubFixture(githubFixture(preflight.sources, checks))),
      /PLUGIN_PUBLICATION_CI_REQUIRED/,
    );
  let pullReads = 0;
  await assert.rejects(
    createPluginSuiteChannel(input, async (path) => {
      const value = await github(path);
      if (path.endsWith("/pulls/7") && ++pullReads === 2)
        return { ...value, head: { ...value.head, sha: "f".repeat(40) } };
      return value;
    }),
    /PLUGIN_PUBLICATION_PR_HEAD_MISMATCH/,
  );
  await assert.rejects(
    createPluginSuiteChannel(input, async (path) => {
      const value = await github(path);
      return path.endsWith("/pulls/7") ? { ...value, draft: true } : value;
    }),
    /PLUGIN_PUBLICATION_PR_HEAD_MISMATCH/,
  );

  const gh = join(f.root, "fixture-gh.cjs");
  await writeFile(
    gh,
    `
const { readFileSync } = require("node:fs");
const assert = require("node:assert/strict");
const child = require("node:child_process");
const execute = child.execFile;
const responses = JSON.parse(readFileSync(process.env.RELEASE_GH_FIXTURE, "utf8"));
child.execFile = function (program, args, options, callback) {
  if (program !== "gh") return execute.apply(this, arguments);
  assert.deepEqual(args.slice(0, -1), ["api", "--hostname", "github.com", "--method", "GET"]);
  const path = args.at(-1);
  assert(Object.hasOwn(responses, path), path);
  queueMicrotask(() => callback(null, JSON.stringify(responses[path]), ""));
};
child.execFile[require("node:util").promisify.custom] = (...args) => new Promise((resolve, reject) => {
  child.execFile(...args, (error, stdout, stderr) => {
    if (error) reject(error);
    else resolve({ stdout, stderr });
  });
});
require("node:module").syncBuiltinESMExports();
`,
  );
  const responseFile = join(f.root, "github.json");
  const previousChannel = join(f.root, "previous.json");
  const request = join(f.root, "publication.json");
  const destination = join(f.root, "prepared");
  await writeFile(previousChannel, JSON.stringify(encodePluginChannel({ payload: previous })));
  await writeFile(request, JSON.stringify({ ...input, previousChannel }));
  const runChannel = (output = destination) =>
    spawnSync(
      process.execPath,
      [
        "--require",
        gh,
        resolve("scripts/plugin-channel.mjs"),
        "--input",
        request,
        "--destination",
        output,
      ],
      {
        encoding: "utf8",
        env: { ...process.env, RELEASE_GH_FIXTURE: responseFile },
      },
    );
  await writeFile(
    responseFile,
    JSON.stringify(githubFixture(preflight.sources, { conclusion: "failure" })),
  );
  assert.match(runChannel().stderr, /PLUGIN_PUBLICATION_CI_REQUIRED/);
  for (const file of ["receipt.json", "plugin-detail-test.json"])
    await assert.rejects(readFile(join(destination, file)), { code: "ENOENT" });
  await writeFile(responseFile, JSON.stringify(githubFixture(preflight.sources)));
  const prepared = runChannel();
  assert.equal(prepared.status, 0, prepared.stderr);
  const receipt = JSON.parse(await readFile(join(destination, "receipt.json"), "utf8"));
  assert.equal(receipt.filename, "plugin-detail-test.json");
  assert.equal(receipt.published, false);
  assert.deepEqual(receipt.deliveryCore, f.delivery.core);
  assert.deepEqual(receipt.targetCombination.core, preflight.targetCombination.core);
  assert.deepEqual(
    receipt.sources.map(({ head }) => head),
    preflight.sources.map(({ head }) => head),
  );
  assert.equal(receipt.sources.find(({ name }) => name === G).checks[0].id, 13);
  const preparedChannel = await readFile(join(destination, receipt.filename), "utf8");
  assert.equal(receipt.channelSha256, createHash("sha256").update(preparedChannel).digest("hex"));
  assert.deepEqual(JSON.parse(preparedChannel), envelope);

  const ancestors = githubFixture(preflight.sources);
  const source = preflight.sources.find(({ name }) => name === G);
  ancestors[`repos/${repositories[2]}/compare/${source.head}...${"d".repeat(40)}?per_page=1`] = {
    status: "ahead",
    merge_base_commit: { sha: source.head },
  };
  const formalOutput = join(f.root, "prepared-stable");
  await writeFile(
    previousChannel,
    JSON.stringify(encodePluginChannel({ payload: stable.previous })),
  );
  await writeFile(request, JSON.stringify({ ...stable, pullRequests: {}, previousChannel }));
  await writeFile(responseFile, JSON.stringify(ancestors));
  const formal = runChannel(formalOutput);
  assert.equal(formal.status, 0, formal.stderr);
  const formalReceipt = JSON.parse(await readFile(join(formalOutput, "receipt.json"), "utf8"));
  assert.equal(formalReceipt.filename, "plugin-detail-stable.json");
  assert.equal(formalReceipt.published, false);
  assert.equal(
    formalReceipt.targetCombination.packages.find(({ name }) => name === W).version,
    "0.1.218",
  );
  const formalEnvelope = JSON.parse(
    await readFile(join(formalOutput, formalReceipt.filename), "utf8"),
  );
  assert.equal(
    parsePluginChannel(JSON.parse(Buffer.from(formalEnvelope.payloadBase64, "base64"))).channel,
    "stable",
  );
  await writeFile(join(f.input.sources[0].path, "uncommitted.mjs"), "changed");
  await assert.rejects(createPluginSuiteChannel(input, github), /RELEASE_SOURCE_DIRTY/);
});

test("public preflight validates only the complete target combination without historical paths", async (t) => {
  const f = await fixture(t),
    result = await f.run();
  assert.equal(result.status, 0, result.stderr);
  const receipt = JSON.parse(result.stdout);
  assert.equal(receipt.status, "release-preflight-passed");
  assert.equal(receipt.targetCombination.packages.length, 3);
  assert.equal(receipt.paths, undefined);
  assert.equal(f.input.supportedStarts, undefined);
  assert.equal(f.input.upgradeVerification, undefined);
});

test("public preflight requires clean fixed sources containing every required commit or merge", async (t) => {
  const f = await fixture(t);
  const missing = structuredClone(f.input);
  delete missing.sources;
  assert.match((await f.run(missing)).stderr, /RELEASE_SOURCE_COVERAGE_REQUIRED/);
  const source = f.input.sources[0];
  const git = (...args) =>
    execFileSync("git", ["-C", source.path, ...args], {
      encoding: "utf8",
    }).trim();
  git(
    "-c",
    "user.name=fixture",
    "-c",
    "user.email=fixture@example.invalid",
    "commit",
    "--allow-empty",
    "-qm",
    "unmerged change",
  );
  const unmerged = git("rev-parse", "HEAD");
  git("reset", "--hard", source.head);
  source.requiredCommits.push(unmerged);
  assert.match((await f.run()).stderr, /RELEASE_REQUIRED_COMMIT_MISSING/);
  source.requiredCommits.pop();
  await writeFile(join(source.path, "uncommitted.mjs"), "export {};\n");
  assert.match((await f.run()).stderr, /RELEASE_SOURCE_DIRTY/);
  await rm(join(source.path, "uncommitted.mjs"));
  source.head = unmerged;
  assert.match((await f.run()).stderr, /RELEASE_SOURCE_HEAD_MISMATCH/);
});

test("public preflight refuses missing deployment identity, any deployed high water and same-version byte replacement", async (t) => {
  const f = await fixture(t),
    missing = structuredClone(f.input);
  delete missing.deployed;
  assert.match((await f.run(missing)).stderr, /RELEASE_DEPLOYED_INPUT_REQUIRED/);
  const gea = f.input.deployed[0].installed.find((row) => row.name === G);
  gea.version = "0.0.173-sales.1";
  assert.match((await f.run()).stderr, /RELEASE_VERSION_BELOW_DEPLOYED_HIGH_WATER/);
  gea.version = "0.0.172";
  assert.match((await f.run()).stderr, /RELEASE_SAME_VERSION_CONTENT_MISMATCH/);
  delete gea.artifactSha256;
  assert.match((await f.run()).stderr, /RELEASE_ARTIFACT_IDENTITY_REQUIRED/);
});

test("channel preflight admits stable Workbench 0.1.218 after test 0.1.219 and keeps archive identity global", async (t) => {
  const f = await fixture(t, { workbenchVersion: "0.1.218" });
  const installed = (version) =>
    f.input.environment.installed.map((row) =>
      row.name === W
        ? { ...row, version }
        : row.name === G
          ? {
              ...row,
              geaPluginUpdateStrategy: "suite",
              peerDependencies: { ...row.peerDependencies, [W]: version },
            }
          : row,
    );
  const stable = { id: "stable-230", channel: "stable", installed: installed("0.1.217") };
  const testDeployment = {
    id: "test-220",
    channel: testPluginChannel,
    installed: installed("0.1.219"),
  };
  const input = {
    ...f.input,
    channel: "stable",
    deployed: [stable, testDeployment],
    environment: { ...f.input.environment, installed: stable.installed },
  };
  const passed = await f.run(input);
  assert.equal(passed.status, 0, passed.stderr);
  const receipt = JSON.parse(passed.stdout);
  assert.equal(receipt.channel, "stable");
  assert.equal(
    receipt.targetCombination.packages.find(({ name }) => name === W).version,
    "0.1.218",
  );

  assert.match(
    (await f.run({ ...input, channel: testPluginChannel })).stderr,
    /RELEASE_VERSION_BELOW_DEPLOYED_HIGH_WATER: test-220/,
  );
  const testHistory = {
    id: "test-previous",
    channel: testPluginChannel,
    installed: installed("0.1.218"),
  };
  const withHistory = { ...input, deployed: [...input.deployed, testHistory] };
  assert.match(
    (await f.run(withHistory)).stderr,
    /RELEASE_SAME_VERSION_CONTENT_MISMATCH: test-previous/,
  );
  const testWorkbench = testHistory.installed.find(({ name }) => name === W);
  testWorkbench.artifactSha256 = f.delivery.packages.find(({ name }) => name === W).sha256;
  const reused = await f.run(withHistory);
  assert.equal(reused.status, 0, reused.stderr);

  const stableWorkbench = stable.installed.find(({ name }) => name === W);
  stableWorkbench.version = "0.1.219";
  assert.match(
    (await f.run(input)).stderr,
    /RELEASE_VERSION_BELOW_DEPLOYED_HIGH_WATER: stable-230/,
  );
  testDeployment.installed = installed("0.1.217");
  const reverse = await f.run({
    ...input,
    channel: testPluginChannel,
    environment: { ...f.input.environment, installed: testDeployment.installed },
  });
  assert.equal(reverse.status, 0, reverse.stderr);
  assert.match(
    (await f.run({ ...input, deployed: [stable] })).stderr,
    /RELEASE_DEPLOYED_CHANNELS_REQUIRED/,
  );
  assert.match((await f.run({ ...input, channel: undefined })).stderr, /RELEASE_CHANNEL_REQUIRED/);
});

test("public projection requires the gate and refuses an archive outside its approved three-package inputs", async (t) => {
  const f = await fixture(t),
    target = f.input.targets[0],
    destination = join(f.root, "release");
  const args = [
    resolve("scripts/create-plugin-release.mjs"),
    "--archive",
    target.archive,
    "--metadata",
    target.metadata,
    "--destination",
    destination,
  ];
  const missing = spawnSync(process.execPath, args, { encoding: "utf8" });
  assert.notEqual(missing.status, 0);
  assert.match(missing.stderr, /RELEASE_PREFLIGHT_INPUT_REQUIRED/);
  await writeFile(f.file, JSON.stringify(f.input));
  const accepted = spawnSync(process.execPath, [...args, "--preflight", f.file], {
    encoding: "utf8",
  });
  assert.equal(accepted.status, 0, accepted.stderr);
  const receipt = JSON.parse(accepted.stdout);
  assert.equal(receipt.preflight.status, "release-preflight-passed");
  assert.equal(receipt.published, false);
  const copy = join(f.root, "unbound.tgz");
  await writeFile(copy, await readFile(target.archive));
  const unbound = spawnSync(
    process.execPath,
    [...args.map((arg) => (arg === target.archive ? copy : arg)), "--preflight", f.file],
    { encoding: "utf8" },
  );
  assert.notEqual(unbound.status, 0);
  assert.match(unbound.stderr, /RELEASE_PREFLIGHT_TARGET_MISMATCH/);
});

test("release gate binds archive bytes to the existing delivery manifest and actual source build receipt", async (t) => {
  const f = await fixture(t),
    missing = structuredClone(f.input);
  delete missing.deliveryManifest;
  assert.match((await f.run(missing)).stderr, /RELEASE_DELIVERY_MANIFEST_REQUIRED/);
  const core = f.delivery.core;
  await writeFile(f.input.deliveryManifest, JSON.stringify({ ...f.delivery, core: undefined }));
  assert.match((await f.run()).stderr, /RELEASE_DELIVERY_CORE_UNVERIFIED/);
  await writeFile(
    f.input.deliveryManifest,
    JSON.stringify({ ...f.delivery, core: { ...core, head: "f".repeat(40) } }),
  );
  assert.match((await f.run()).stderr, /RELEASE_DELIVERY_CORE_UNVERIFIED/);
  f.delivery.packages[0].source.head = "b".repeat(40);
  await writeFile(f.input.deliveryManifest, JSON.stringify(f.delivery));
  assert.match((await f.run()).stderr, /RELEASE_DELIVERY_SOURCE_MISMATCH/);
  f.delivery.packages[0].source.head = f.input.sources[0].head;
  await writeFile(f.input.deliveryManifest, JSON.stringify(f.delivery));
  await writeFile(join(f.input.sources[0].path, "lib", "host.js"), "stale build\n");
  assert.match((await f.run()).stderr, /DELIVERY_BUILD_OUTPUT_MISMATCH/);
});

test("gate validates current consumers and Core SDK against the complete target combination", async (t) => {
  const f = await fixture(t),
    consumerBlocked = structuredClone(f.input);
  consumerBlocked.environment.installed.find(
    (row) => row.name === "customer-dashboard",
  ).peerDependencies[G] = "0.0.167";
  assert.match((await f.run(consumerBlocked)).stderr, /RELEASE_TARGET_COMBINATION_INCOMPATIBLE/);
  const sdkBlocked = structuredClone(f.input);
  sdkBlocked.environment.core.sdk["@deepseek-ai/dsh-tools"] = "0.2.1-alpha.1";
  assert.match((await f.run(sdkBlocked)).stderr, /RELEASE_TARGET_COMBINATION_INCOMPATIBLE/);
  const missing = structuredClone(f.input);
  missing.environment.installed = missing.environment.installed.filter((row) => row.name !== M);
  assert.match((await f.run(missing)).stderr, /RELEASE_INSTALLED_GRAPH_INCOMPLETE/);
  delete missing.environment.core.sdk;
  missing.environment.installed = f.input.environment.installed;
  assert.match((await f.run(missing)).stderr, /RELEASE_CORE_SDK_REQUIRED/);
});

test("same-version three-package promotion accepts identical deployed bytes", async (t) => {
  const f = await fixture(t),
    installed = [];
  for (const [index, target] of f.input.targets.entries()) {
    const manifest = JSON.parse(
      execFileSync("tar", ["-xOf", target.archive, "package/package.json"], {
        encoding: "utf8",
      }),
    );
    installed.push({
      ...manifest,
      artifactSha256: f.delivery.packages[index].sha256,
    });
  }
  f.input.deployed = [{ id: "test-channel", installed }];
  f.input.environment = { ...f.input.environment, installed };
  const result = await f.run();
  assert.equal(result.status, 0, result.stderr);
  assert.equal(JSON.parse(result.stdout).targetCombination.packages.length, 3);
});

test("generated output renames into source remain uncommitted source edits", async (t) => {
  const f = await fixture(t),
    source = f.input.sources[0];
  await writeFile(join(source.path, "lib/compiler.txt"), "original build output\n");
  execFileSync("git", ["-C", source.path, "add", "-f", "lib/compiler.txt"]);
  execFileSync("git", ["-C", source.path, "mv", "lib/compiler.txt", "source.txt"]);
  assert.match((await f.run()).stderr, /RELEASE_SOURCE_DIRTY/);
});

test("the actual debug 4.4.3 npm shape permits orphan optional metadata and retains declared consumer peers", async (t) => {
  const f = await fixture(t);
  const debug = {
    name: "debug",
    version: "4.4.3",
    peerDependencies: {},
    peerDependenciesMeta: { "supports-color": { optional: true } },
    dependencies: { ms: "^2.1.3" },
  };
  for (const snapshot of [...f.input.deployed, f.input.environment])
    snapshot.installed.push(structuredClone(debug));
  const accepted = await f.run();
  assert.equal(accepted.status, 0, accepted.stderr);
  f.input.environment.installed.find((manifest) => manifest.name === "debug").peerDependencies[G] =
    "0.0.167";
  const blocked = await f.run();
  assert.notEqual(blocked.status, 0);
  assert.match(blocked.stderr, /RELEASE_TARGET_COMBINATION_INCOMPATIBLE/);
  const consumer = f.input.environment.installed.find((manifest) => manifest.name === "debug");
  delete consumer.peerDependencies[G];
  consumer.dependencies = { ms: "npm:ms@^2.1.3", [G]: "0.0.167" };
  assert.match((await f.run()).stderr, /RELEASE_TARGET_COMBINATION_INCOMPATIBLE/);
  consumer.version = "invalid-version";
  assert.match((await f.run()).stderr, /RELEASE_INVALID/);
});
