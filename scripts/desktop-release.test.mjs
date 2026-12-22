import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, writeFile, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash, X509Certificate } from "node:crypto";
import { execFileSync, spawnSync } from "node:child_process";
import YAML from "yaml";
import {
  prepareDesktopRelease,
  publishDesktopRelease,
  verifyDesktopUpdateRegression,
} from "./desktop-release.mjs";
import { retainNsisCandidate } from "./windows-complete-local/windows-update.mjs";
import { compareDesktopUpdateData } from "./desktop-update-data.mjs";
import {
  certumWindowsCertificate,
  certumWindowsUpdateUrl,
  companyWindowsCertificate,
  companyWindowsUpdateUrl,
} from "./windows-complete-local/signing.mjs";

const source = "1".repeat(40);
const version = "0.2.0-rc.2.20261109.2";
const hash = (bytes, algorithm = "sha256", encoding = "hex") =>
  createHash(algorithm).update(bytes).digest(encoding);

async function fixture(t, mac = true) {
  const directory = await mkdtemp(join(tmpdir(), "gea-desktop-release-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const stem = `Synear-GEA-${version}-${mac ? "mac-arm64" : "win-x64"}-signed`;
  const primary = stem + (mac ? ".zip" : ".exe");
  const installer = stem + (mac ? ".dmg" : ".exe");
  const contents = new Map(
    (mac ? [installer, primary, primary + ".blockmap"] : [installer, primary + ".blockmap"]).map(
      (name) => [name, Buffer.from("signed bytes for " + name)],
    ),
  );
  const files = [...contents]
    .filter(([name]) => !name.endsWith(".blockmap"))
    .map(([url, bytes]) => ({ url, size: bytes.length, sha512: hash(bytes, "sha512", "base64") }));
  const feedName = mac ? "nightly-mac.yml" : "nightly.yml";
  contents.set(
    feedName,
    Buffer.from(
      YAML.stringify({
        version,
        files,
        path: primary,
        sha512: files.find((file) => file.url === primary).sha512,
      }),
    ),
  );
  for (const [name, bytes] of contents) await writeFile(join(directory, name), bytes);
  const receipt = {
    status: "packaged-and-runtime-smoke-passed",
    geaSha: source,
    desktopVersion: version,
    platform: mac ? "darwin-arm64" : undefined,
    windowsHost: mac ? undefined : "win32-x64",
    artifact: installer,
    size: contents.get(installer).length,
    sha256: hash(contents.get(installer)),
    localCandidate: false,
    signing: "Developer ID; Apple notarized and stapled App and DMG",
    unsigned: false,
    windowsSigning: { publisher: "company" },
  };
  await writeFile(join(directory, "result.json"), JSON.stringify(receipt));
  const objects = new Map(),
    writes = [];
  const store = {
    read: async (key) => objects.get(key) ?? null,
    put: async (key, bytes, immutable) => {
      if (immutable) assert.equal(objects.has(key), false);
      writes.push(key);
      objects.set(key, bytes);
    },
  };
  return {
    directory,
    feedName,
    primary,
    contents,
    receipt,
    objects,
    writes,
    store,
    plan: () => prepareDesktopRelease(directory, source),
  };
}

test("a successful receipt must bind the expected installer name, size and digest", async (t) => {
  for (const mac of [true, false]) {
    for (const field of ["artifact", "size", "sha256"]) {
      const f = await fixture(t, mac);
      delete f.receipt[field];
      await writeFile(join(f.directory, "result.json"), JSON.stringify(f.receipt));
      await assert.rejects(f.plan(), /INSTALLER_IDENTITY_REQUIRED/);
    }
  }
});

test("Certum publishing preserves the old updater feed until the bridge can reach a newer build", async (t) => {
  const f = await fixture(t, false);
  const legacy = new X509Certificate(await readFile(companyWindowsCertificate));
  const trusted = new X509Certificate(await readFile(certumWindowsCertificate));
  const result = join(f.directory, "result.json");
  const signing = {
    provider: "windows-store",
    publisher: trusted.subject,
    fingerprint: trusted.fingerprint256,
    updateUrl: companyWindowsUpdateUrl,
  };
  await writeFile(result, JSON.stringify({ ...f.receipt, windowsSigning: signing }));
  await assert.rejects(f.plan(), /DESKTOP_RELEASE_WINDOWS_FEED_MISMATCH/);
  signing.updateUrl = certumWindowsUpdateUrl;
  await writeFile(result, JSON.stringify({ ...f.receipt, windowsSigning: signing }));
  const next = await f.plan();
  const certumFeed = "client-release/electron/win-x64-certum/nightly.yml";
  const legacyFeed = "client-release/electron/win-x64/nightly.yml";
  await publishSinglePlatform(next, f.store);
  assert.ok(f.objects.has(certumFeed));
  assert.ok(!f.objects.has(legacyFeed));
  signing.provider = "company-pfx";
  signing.publisher = legacy.subject;
  signing.fingerprint = legacy.fingerprint256;
  await writeFile(result, JSON.stringify({ ...f.receipt, windowsSigning: signing }));
  const bridge = await f.plan();
  assert.equal(bridge.prefix + bridge.feed, legacyFeed);
  await assert.rejects(
    publishSinglePlatform(bridge, f.store),
    /DESKTOP_RELEASE_CERTUM_FEED_NOT_READY/,
  );
  assert.ok(!f.objects.has(legacyFeed));
  const latest = YAML.parse(f.objects.get(certumFeed).toString());
  f.objects.set(
    certumFeed,
    Buffer.from(YAML.stringify({ ...latest, version: "0.2.0-rc.2.20261125.1" })),
  );
  await publishSinglePlatform(bridge, f.store);
  assert.equal(f.writes.at(-1), legacyFeed);
});

test("desktop data comparison verifies the new managed bindings and checks remaining user data", () => {
  const installedCore = { head: source };
  const home = join(tmpdir(), "Synear GEA", "DSH");
  const workspace = {
    environment: "production",
    runtimeDir: join(home, "profiles/desktop/gea"),
    geaBaseUrl: "https://gea.synear.cn/gea-boot/",
    source: { channel: "stable" },
  };
  const before = {
    version: "0.2.0-rc.2.20261104.1",
    home: join(tmpdir(), ".dsh"),
    patch: [
      {
        id: "gea-proof",
        config: {
          pageSize: 17,
          pluginUpdates: { checkTimeoutMs: 4000 },
          testPluginDistribution: {},
        },
      },
    ],
    sessions: [{ header: { id: "old-chat" }, events: [{ type: "user", text: "message" }] }],
  };
  const after = structuredClone(before);
  after.version = version;
  after.home = home;
  after.workspace = workspace;
  const { source: releaseSource, ...bindings } = workspace;
  after.patch[0].config = {
    ...bindings,
    pageSize: 17,
    pluginUpdates: {
      source: releaseSource,
      core: installedCore,
      installationProtocol: 1,
      checkTimeoutMs: 4000,
      pollIntervalMs: 2000,
    },
  };
  assert.equal(
    compareDesktopUpdateData(before, after, installedCore).configuration
      .onlyExpectedWorkspaceBindingsAndCoreProofChanged,
    true,
  );
  const wrongPath = structuredClone(after);
  wrongPath.patch[0].config.runtimeDir = before.home;
  assert.throws(
    () => compareDesktopUpdateData(before, wrongPath, installedCore),
    /WORKSPACE_BINDING_CHANGED/,
  );
  const wrongSetting = structuredClone(after);
  wrongSetting.patch[0].config.pageSize = 20;
  assert.throws(
    () => compareDesktopUpdateData(before, wrongSetting, installedCore),
    /USER_CONFIGURATION_CHANGED/,
  );
});

for (const mac of [true, false])
  test(`${mac ? "Mac missing feed" : "Windows stale feed"} publishes the complete updater and verifies anonymous bytes before the feed`, async (t) => {
    const f = await fixture(t, mac),
      plan = await f.plan();
    const key = plan.prefix + plan.feed;
    if (!mac) f.objects.set(key, Buffer.from(YAML.stringify({ version: "0.2.0-rc.2.20261104.1" })));
    const result = await publishSinglePlatform(plan, f.store);
    assert.equal(result.status, "published-and-anonymously-verified");
    assert.equal(result.updateAcceptance, "full-ui-update-regression-passed");
    assert.equal(result.acceptanceScope, "single-platform");
    assert.equal(f.writes.at(-1), key);
    assert.deepEqual(
      YAML.parse(f.objects.get(key).toString())
        .files.map((file) => file.url)
        .sort(),
      (mac ? [f.primary, f.primary.replace(".zip", ".dmg")] : [f.primary]).sort(),
    );
    assert.ok(f.objects.has(plan.prefix + f.primary + ".blockmap"));
    const count = f.writes.length;
    await publishSinglePlatform(plan, f.store);
    assert.equal(f.writes.length, count);
  });

test("a missing ZIP, changed stapled DMG or wrong primary digest stops before upload", async (t) => {
  const f = await fixture(t);
  const zip = join(f.directory, f.primary),
    original = await readFile(zip);
  await rm(zip);
  await assert.rejects(f.plan(), /FILE_REQUIRED/);
  await writeFile(zip, original);
  await writeFile(
    join(f.directory, f.primary.replace(".zip", ".dmg")),
    "changed after notarization",
  );
  await assert.rejects(f.plan(), /INSTALLER_HASH_MISMATCH/);
});

test("failed payload upload or anonymous read never promotes a new feed", async (t) => {
  for (const failure of ["upload", "public-read"]) {
    const f = await fixture(t),
      plan = await f.plan();
    const store =
      failure === "upload"
        ? {
            ...f.store,
            put: async () => {
              throw Error("upload failed");
            },
          }
        : {
            ...f.store,
            read: async (key, authenticated) => (authenticated ? f.store.read(key) : null),
          };
    await assert.rejects(
      publishSinglePlatform(plan, store),
      /upload failed|PUBLIC_READBACK_FAILED/,
    );
    assert.equal(f.objects.has(plan.prefix + plan.feed), false);
  }
});

test("downgrades, changed same-version feeds and immutable filename conflicts are refused", async (t) => {
  for (const kind of ["newer", "same-version", "payload"]) {
    const f = await fixture(t),
      plan = await f.plan();
    if (kind === "payload")
      f.objects.set(plan.prefix + f.primary, Buffer.from("different release"));
    else
      f.objects.set(
        plan.prefix + plan.feed,
        Buffer.from(
          YAML.stringify({ version: kind === "newer" ? "0.2.0-rc.2.20261110.1" : version }),
        ),
      );
    await assert.rejects(
      publishSinglePlatform(plan, f.store),
      /DOWNGRADE_REJECTED|SAME_VERSION_CHANGED|IMMUTABLE_CONFLICT/,
    );
    assert.ok(!f.writes.includes(plan.prefix + plan.feed));
  }
});

test("concurrent feed changes are preserved and unsigned builds cannot be published", async (t) => {
  const f = await fixture(t),
    plan = await f.plan();
  const store = {
    ...f.store,
    put: async (...args) => {
      await f.store.put(...args);
      f.objects.set(plan.prefix + plan.feed, Buffer.from("other release"));
    },
  };
  await assert.rejects(publishSinglePlatform(plan, store), /FEED_CHANGED/);
  f.receipt.localCandidate = true;
  await writeFile(join(f.directory, "result.json"), JSON.stringify(f.receipt));
  await assert.rejects(publishDesktopRelease(await f.plan(), f.store), /CANDIDATE_NOT_PUBLISHABLE/);
});

function updateRow(plan) {
  const fromVersion = "0.2.0-rc.2.20261104.1";
  return {
    fromVersion,
    toVersion: version,
    installerSha256: plan.files.find((file) => /\.(dmg|exe)$/.test(file.name)).sha256,
    feedSha256: plan.files.at(-1).sha256,
    signatureVerified: true,
    ui: {
      entry: plan.platform === "mac-arm64" ? "restart-ready" : "check-download",
      downloadVerified: true,
      installAndRestartInvoked: true,
      normalSuccessorWindow: true,
      accountResumed: true,
      currentVersionAndLatest: true,
    },
    relaunch: {
      method: "native-updater",
      manualSuccessorLaunch: false,
      flagsUnmodified: true,
      updaterOrCoordinatorIntercepted: false,
    },
    data: {
      status: "passed",
      fromVersion,
      toVersion: version,
      configuration: {
        status: "passed",
        allUserPatchValuesPreserved: true,
        onlyExpectedCoreProofRefreshed: true,
        coreProofMatchesVerifiedInstalledSeed: true,
      },
      history: {
        status: "passed",
        historicalSessions: 2,
        historicalEvents: 6,
        allOriginalHeadersAndEventsPreserved: true,
        readWithNewBundledCore: true,
      },
    },
  };
}

function publicationReceipt(plans, updateChainChanged = false) {
  const platforms = {};
  for (const plan of plans) {
    const row = {
      ...updateRow(plan),
      controlledSource: true,
      candidateFeedUrl: `http://127.0.0.1/${plan.platform}/${plan.feed}`,
      fileSha256: Object.fromEntries(plan.files.map((file) => [file.name, file.sha256])),
    };
    if (updateChainChanged || plan.bridge) {
      const toVersion = "0.2.0-rc.2.20261125.1";
      row.nextUpdate = {
        ...row,
        fromVersion: version,
        toVersion,
        installerSha256: hash("next installer"),
        feedSha256: hash("next manifest"),
        data: { ...row.data, fromVersion: version, toVersion },
      };
      row.recovery = {
        installerSha256: row.installerSha256,
        signatureVerified: true,
        independentDownloadVerified: true,
        coverInstallVerified: true,
        data: { ...row.data, fromVersion: version },
      };
    }
    platforms[plan.platform] = row;
  }
  return { schema: 2, status: "passed", version, sourceSha: source, updateChainChanged, platforms };
}

function publishSinglePlatform(plan, store) {
  return publishDesktopRelease(plan, store, {
    singlePlatform: true,
    receipt: publicationReceipt([plan]),
  });
}

async function updateFixture(t) {
  const fixtures = [await fixture(t), await fixture(t, false)];
  const plans = await Promise.all(fixtures.map((f) => f.plan()));
  const platforms = Object.fromEntries(plans.map((plan) => [plan.platform, updateRow(plan)]));
  const receipt = { schema: 1, status: "passed", version, sourceSha: source, platforms };
  return { fixtures, plans, receipt };
}

test("release completion requires both platforms and rejects stale artifacts or script-controlled relaunch", async (t) => {
  const { plans, receipt } = await updateFixture(t);
  assert.equal(
    verifyDesktopUpdateRegression(plans, receipt).status,
    "full-ui-update-regression-passed",
  );
  assert.throws(
    () => verifyDesktopUpdateRegression([plans[0]], receipt),
    /BOTH_PLATFORMS_REQUIRED/,
  );
  for (const platform of ["mac-arm64", "win-x64"]) {
    for (const change of [
      (r) => delete r.platforms[platform],
      (r) => (r.sourceSha = "2".repeat(40)),
      (r) => (r.platforms[platform].installerSha256 = "0".repeat(64)),
      (r) => (r.platforms[platform].feedSha256 = "0".repeat(64)),
      (r) => (r.platforms[platform].fromVersion = version),
      (r) => (r.platforms[platform].signatureVerified = false),
      (r) => (r.platforms[platform].ui.installAndRestartInvoked = false),
      (r) => (r.platforms[platform].ui.accountResumed = false),
      (r) => (r.platforms[platform].relaunch.manualSuccessorLaunch = true),
      (r) => (r.platforms[platform].relaunch.flagsUnmodified = false),
      (r) => (r.platforms[platform].relaunch.updaterOrCoordinatorIntercepted = true),
      (r) => (r.platforms[platform].data.toVersion = "0.2.0"),
      (r) => (r.platforms[platform].data.history.historicalEvents = 0),
      (r) => (r.platforms[platform].data.configuration.allUserPatchValuesPreserved = false),
    ]) {
      const changed = structuredClone(receipt);
      change(changed);
      assert.throws(() => verifyDesktopUpdateRegression(plans, changed), /DESKTOP_UPDATE_/);
    }
  }
});

test("the read-only CLI still verifies both signed artifact sets with a historical receipt", async (t) => {
  const { fixtures, receipt } = await updateFixture(t);
  const input = join(fixtures[0].directory, "update-acceptance.json");
  await writeFile(input, "\uFEFF" + JSON.stringify(receipt));
  const output = execFileSync(
    process.execPath,
    [
      "scripts/desktop-release.mjs",
      "--verify-update",
      "--source-sha",
      source,
      "--mac-artifacts",
      fixtures[0].directory,
      "--windows-artifacts",
      fixtures[1].directory,
      "--acceptance",
      input,
    ],
    { encoding: "utf8" },
  );
  assert.equal(JSON.parse(output).status, "full-ui-update-regression-passed");
});

test("dual publication checks both controlled receipts and every file before touching the public store", async (t) => {
  const { fixtures, plans, receipt: historicalReceipt } = await updateFixture(t);
  const [mac, win] = plans;
  const [macFixture, winFixture] = fixtures;
  const receipt = publicationReceipt(plans);
  const oldFeed = Buffer.from(YAML.stringify({ version: "0.2.0-rc.2.20261104.1" }));
  for (const [plan, fixture] of [
    [mac, macFixture],
    [win, winFixture],
  ]) {
    const pairedPlan = plan === mac ? win : mac;
    const feedKey = plan.prefix + plan.feed;
    fixture.objects.set(feedKey, oldFeed);
    let reads = 0;
    const store = {
      ...fixture.store,
      read: async (...args) => {
        reads++;
        return fixture.store.read(...args);
      },
    };
    await assert.rejects(publishDesktopRelease(plan, store, { pairedPlan }), /RECEIPT_REQUIRED/);
    await assert.rejects(
      publishDesktopRelease(plan, store, { pairedPlan, receipt: historicalReceipt }),
      /PREPUBLICATION_RECEIPT_REQUIRED/,
    );
    await assert.rejects(
      publishDesktopRelease(plan, store, { receipt }),
      /BOTH_PLATFORMS_REQUIRED/,
    );
    for (const change of [
      (r) => delete r.platforms[pairedPlan.platform],
      (r) => (r.platforms[pairedPlan.platform].data.status = "failed"),
      (r) =>
        (r.platforms[pairedPlan.platform].candidateFeedUrl =
          "https://synear-gea.oss-cn-hangzhou.aliyuncs.com/client-release/electron/" + plan.feed),
      (r) =>
        (r.platforms[pairedPlan.platform].fileSha256[pairedPlan.files.at(-2).name] = "0".repeat(
          64,
        )),
      (r) => delete r.updateChainChanged,
    ]) {
      const changed = structuredClone(receipt);
      change(changed);
      await assert.rejects(
        publishDesktopRelease(plan, store, { pairedPlan, receipt: changed }),
        /DESKTOP_UPDATE_/,
      );
    }
    assert.equal(reads, 0);
    assert.deepEqual(fixture.writes, []);
    assert.equal(fixture.objects.get(feedKey), oldFeed);

    const result = await publishDesktopRelease(plan, store, { pairedPlan, receipt });
    assert.equal(result.updateAcceptance, "full-ui-update-regression-passed");
    assert.equal(result.acceptanceScope, "dual-platform");
    assert.equal(fixture.writes.at(-1), feedKey);
  }
});

test("changes to the update chain require a higher-version native upgrade and independent repair on both platforms", async (t) => {
  const { fixtures, plans } = await updateFixture(t);
  const [mac, win] = plans;
  const store = fixtures[0].store;
  const receipt = publicationReceipt(plans, true);
  for (const platform of ["mac-arm64", "win-x64"]) {
    for (const change of [
      (row) => delete row.nextUpdate,
      (row) => (row.nextUpdate.fromVersion = row.fromVersion),
      (row) => (row.nextUpdate.toVersion = version),
      (row) => (row.nextUpdate.signatureVerified = false),
      (row) => (row.nextUpdate.controlledSource = false),
      (row) => (row.nextUpdate.relaunch.manualSuccessorLaunch = true),
      (row) => (row.recovery.independentDownloadVerified = false),
      (row) => (row.recovery.coverInstallVerified = false),
      (row) => (row.recovery.installerSha256 = "0".repeat(64)),
      (row) => (row.recovery.data.history.status = "failed"),
    ]) {
      const changed = structuredClone(receipt);
      change(changed.platforms[platform]);
      await assert.rejects(
        publishDesktopRelease(mac, store, { pairedPlan: win, receipt: changed }),
        /DESKTOP_UPDATE_/,
      );
      assert.deepEqual(fixtures[0].writes, []);
    }
  }
  await assert.rejects(
    publishDesktopRelease(mac, store, {
      pairedPlan: { ...win, bridge: true },
      receipt: publicationReceipt(plans),
    }),
    /NEXT_SIGNED_CANDIDATE_REQUIRED/,
  );
  const result = await publishDesktopRelease(mac, store, { pairedPlan: win, receipt });
  assert.equal(result.updateAcceptance, "full-ui-update-regression-passed");
});

test("the publication CLI rejects incomplete acceptance before it needs OSS credentials", async (t) => {
  const { fixtures, plans } = await updateFixture(t);
  const acceptance = join(fixtures[0].directory, "update-acceptance.json");
  const env = { ...process.env };
  delete env.OSS_ACCESS_KEY_ID;
  delete env.OSS_ACCESS_KEY_SECRET;
  const args = [
    "scripts/desktop-release.mjs",
    "--publish",
    "--source-sha",
    source,
    "--artifacts",
    fixtures[0].directory,
  ];
  function fails(extra, error) {
    const result = spawnSync(process.execPath, [...args, ...extra], { env, encoding: "utf8" });
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, error);
  }
  fails([], /PUBLICATION_ARGUMENTS_REQUIRED/);
  const paired = ["--paired-artifacts", fixtures[1].directory, "--acceptance", acceptance];
  const receipt = publicationReceipt(plans);
  await writeFile(acceptance, JSON.stringify({ ...receipt, platforms: {} }));
  fails(paired, /PLATFORM_RECEIPTS_MISMATCH/);
  await writeFile(acceptance, JSON.stringify(receipt));
  fails(paired, /OSS_CREDENTIALS_REQUIRED/);
  await writeFile(plans[1].files.at(-2).path, "changed Windows blockmap");
  fails(paired, /QUALIFIED_ARTIFACT_MISMATCH/);
  fails(["--single-platform", "--acceptance", acceptance], /PLATFORM_RECEIPTS_MISMATCH/);
  await writeFile(acceptance, JSON.stringify(publicationReceipt([plans[0]])));
  fails(["--single-platform", "--acceptance", acceptance], /OSS_CREDENTIALS_REQUIRED/);
});

test("data comparison preserves every original event and user setting, allowing only the installed Core proof", () => {
  const oldCore = { root: "old-app", head: "old-core" };
  const installedCore = { root: "new-app", head: "new-core" };
  const before = {
    version: "0.2.0-rc.2.20261104.1",
    patch: [
      {
        id: "gea-proof",
        config: { secret: "private-do-not-print", pluginUpdates: { core: oldCore } },
      },
    ],
    sessions: [
      {
        header: { id: "old-chat", title: "original" },
        events: [
          { type: "user", text: "original question" },
          { type: "assistant", text: "original reply" },
        ],
      },
    ],
  };
  const after = structuredClone(before);
  after.version = version;
  after.patch[0].config.pluginUpdates.core = installedCore;
  after.sessions[0].events.push({ type: "user", text: "later message" });
  const result = compareDesktopUpdateData(before, after, installedCore);
  assert.equal(result.history.historicalEvents, 2);
  assert.equal(result.configuration.allUserPatchValuesPreserved, true);
  const managed = structuredClone(after);
  managed.patch[0].config.pluginUpdates.installationProtocol = 1;
  assert.equal(
    compareDesktopUpdateData(before, managed, installedCore).configuration
      .managedInstallationProtocol,
    1,
  );
  managed.patch[0].config.pluginUpdates.installationProtocol = 2;
  assert.throws(
    () => compareDesktopUpdateData(before, managed, installedCore),
    /USER_CONFIGURATION_CHANGED/,
  );
  for (const change of [
    (r) => (r.patch[0].config.secret = "changed"),
    (r) => (r.patch[0].config.pluginUpdates.core = oldCore),
    (r) => (r.sessions = []),
    (r) => (r.sessions[0].header.title = "changed"),
    (r) => r.sessions[0].events.shift(),
    (r) => (r.sessions[0].events[1].text = "changed reply"),
  ]) {
    const changed = structuredClone(after);
    change(changed);
    assert.throws(
      () => compareDesktopUpdateData(before, changed, installedCore),
      (error) => {
        assert.match(error.message, /DESKTOP_UPDATE_/);
        assert.ok(!error.message.includes("private-do-not-print"));
        return true;
      },
    );
  }
  assert.throws(
    () => compareDesktopUpdateData({ ...before, sessions: [] }, after, installedCore),
    /EXISTING_HISTORY_REQUIRED/,
  );
});

test("an isolated NSIS package retains only the verified feed, blockmap and one installer and cannot publish", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "gea-nsis-contract-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const version = "0.2.0-rc.2.20261218.906";
  const artifact = "Synear-GEA-" + version + "-win-x64-signed.exe";
  const data = Buffer.from("offline metadata test only");
  const sha512 = createHash("sha512").update(data).digest("base64");
  const sha256 = createHash("sha256").update(data).digest("hex");
  const source = "a".repeat(40);
  const cert = new X509Certificate(await readFile(certumWindowsCertificate));
  const signer = cert.fingerprint.replaceAll(":", "");
  const proof = {
    geaSha: source,
    geaPluginSourceSha: source,
    windowsHost: "win32-x64",
    localCandidate: true,
    publish: false,
    packaged: { version, geaBrandingCommit: source },
    status: "packaged-and-runtime-smoke-passed",
    unsigned: false,
    artifact,
    size: data.length,
    sha256,
    windowsSigning: {
      provider: "windows-store",
      publisher: cert.subject,
      fingerprint: cert.fingerprint256,
      updateUrl: certumWindowsUpdateUrl,
    },
    runner: { runId: "123", runAttempt: "1" },
    inputSha256: sha256,
    executable: { sha256 },
    appAsar: { sha256 },
    stages: ["package-windows", "smoke-windows", "isolated-first-install"].map((name) => ({
      name,
      code: 0,
    })),
  };
  const output = join(dir, "out");
  await mkdir(output);
  const receipt = join(dir, "result.json");
  await writeFile(receipt, JSON.stringify(proof));
  await writeFile(join(output, artifact), data);
  await writeFile(join(output, artifact + ".blockmap"), "map");
  await writeFile(
    join(output, "nightly.yml"),
    JSON.stringify({
      version,
      path: artifact,
      sha512,
      files: [{ url: artifact, sha512, size: data.length }],
    }),
  );
  const plan = await prepareDesktopRelease(output, source, receipt);
  await assert.rejects(publishDesktopRelease(plan), /NOT_PUBLISHABLE/);
  const target = join(dir, "transfer");
  const retain = (identity = signer) => retainNsisCandidate(target, plan, receipt, identity);
  await assert.rejects(retain("0".repeat(40)));
  for (const delta of [
    { windowsInstaller: {} },
    { unsigned: true },
    { publish: true },
    { localCandidate: false },
    { stages: [] },
    { geaPluginSourceSha: "b".repeat(40) },
    { runner: { runId: "123", runAttempt: "2" } },
    { stages: [...proof.stages, { name: "package-msi-update", code: 0 }] },
  ]) {
    await writeFile(receipt, JSON.stringify({ ...proof, ...delta }));
    await assert.rejects(retain());
  }
  await writeFile(receipt, JSON.stringify(proof));
  const row = await retain();
  assert.equal(row.timestampedSigner, signer);
  assert.equal(row.sha256, sha256);
  assert.equal(row.blockmap, plan.files[1].sha256);
  assert.equal(row.feed, plan.files[2].sha256);
  assert.deepEqual(await readFile(join(target, version, "artifacts", artifact)), data);
  await assert.rejects(retain(), /EEXIST/);
  await writeFile(join(output, artifact + ".blockmap"), "changed");
  await assert.rejects(retainNsisCandidate(join(dir, "changed"), plan, receipt, signer));
});
