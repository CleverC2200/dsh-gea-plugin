import assert from "node:assert/strict";
import { createHash, createHmac, X509Certificate } from "node:crypto";
import { readFile, readdir, writeFile } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import YAML from "yaml";
import semver from "semver";
import {
  certumWindowsCertificate,
  certumWindowsUpdateUrl,
  companyWindowsCertificate,
  companyWindowsUpdateUrl,
} from "./windows-complete-local/signing.mjs";

const origin = "https://synear-gea.oss-cn-hangzhou.aliyuncs.com";
const certumPrefix = new URL(certumWindowsUpdateUrl).pathname.slice(1);
const digest = (bytes, algorithm = "sha256", encoding = "hex") =>
  createHash(algorithm).update(bytes).digest(encoding);
const equal = (a, b) => (a === null ? b === null : b !== null && a.equals(b));

async function paths(root) {
  const result = [];
  for (const entry of await readdir(root, { withFileTypes: true })) {
    const path = join(root, entry.name);
    if (entry.isDirectory()) result.push(...(await paths(path)));
    else if (entry.isFile()) result.push(path);
  }
  return result;
}

export async function prepareDesktopRelease(directory, sourceSha, receiptPath) {
  return prepareArtifacts(directory, sourceSha, receiptPath, false);
}

async function prepareArtifacts(directory, sourceSha, receiptPath, local) {
  assert.match(sourceSha, /^[a-f0-9]{40}$/, "DESKTOP_RELEASE_SOURCE_REQUIRED");
  const entries = await paths(resolve(directory));
  const receipts = [];
  const status = local ? "packaged-windows-candidate" : "packaged-and-runtime-smoke-passed";
  for (const path of receiptPath
    ? [receiptPath]
    : entries.filter((path) => basename(path) === "result.json")) {
    const receipt = JSON.parse(await readFile(path, "utf8"));
    if (receipt.status === status) receipts.push(receipt);
  }
  assert.equal(receipts.length, 1, "DESKTOP_RELEASE_BUILD_RECEIPT_REQUIRED");
  const receipt = receipts[0];
  assert.equal(receipt.geaSha, sourceSha, "DESKTOP_RELEASE_SOURCE_MISMATCH");
  const mac = receipt.platform === "darwin-arm64";
  assert.ok(mac || receipt.windowsHost === "win32-x64", "DESKTOP_RELEASE_PLATFORM_INVALID");
  if (local) {
    assert.ok(
      !mac &&
        receipt.localCandidate === true &&
        receipt.unsigned === true &&
        receipt.publish === false &&
        receipt.release === false &&
        receipt.desktopVersion?.startsWith("0.4."),
      "DESKTOP_RELEASE_LOCAL_CANDIDATE_REQUIRED",
    );
  } else
    assert.ok(
      mac
        ? typeof receipt.localCandidate === "boolean" &&
            receipt.signing?.includes("notarized and stapled")
        : receipt.unsigned === false && receipt.windowsSigning?.publisher,
      "DESKTOP_RELEASE_SIGNED_BUILD_REQUIRED",
    );
  const version = receipt.desktopVersion ?? receipt.packaged?.version;
  assert.ok(semver.valid(version), "DESKTOP_RELEASE_VERSION_INVALID");
  const platform = mac ? "mac-arm64" : "win-x64";
  const { provider, fingerprint, updateUrl } = mac || local ? {} : receipt.windowsSigning;
  const certum = provider === "windows-store";
  const bridge = provider === "company-pfx" && updateUrl === certumWindowsUpdateUrl;
  if (certum || bridge) {
    assert.equal(updateUrl, certumWindowsUpdateUrl, "DESKTOP_RELEASE_WINDOWS_FEED_MISMATCH");
    const certificate = certum ? certumWindowsCertificate : companyWindowsCertificate;
    assert.equal(
      fingerprint,
      new X509Certificate(await readFile(certificate)).fingerprint256,
      "DESKTOP_RELEASE_WINDOWS_CERTIFICATE_MISMATCH",
    );
  } else if (!mac && updateUrl !== undefined) {
    assert.equal(updateUrl, companyWindowsUpdateUrl, "DESKTOP_RELEASE_WINDOWS_FEED_MISMATCH");
  }
  const stem =
    `Synear-GEA-${version}-${platform}-` + (local ? "complete-local-unsigned" : "signed");
  const windows04 = !mac && version.startsWith("0.4.");
  if (windows04 && !local) assert.ok(certum, "DESKTOP_RELEASE_WINDOWS_FEED_MISMATCH");
  const fromNightly = windows04 && receipt.fromNightly === true;
  const feeds = mac
    ? ["nightly-mac.yml"]
    : !windows04
      ? ["nightly.yml"]
      : fromNightly
        ? ["stable.yml", "nightly.yml"]
        : ["stable.yml"];
  const feed = feeds.at(-1);
  const names = mac
    ? [stem + ".dmg", stem + ".zip", stem + ".zip.blockmap", feed]
    : [stem + ".exe", stem + ".exe.blockmap", ...feeds];
  assert.ok(
    receipt.artifact === names[0] &&
      Number.isSafeInteger(receipt.size) &&
      receipt.size > 0 &&
      typeof receipt.sha256 === "string" &&
      /^[a-f0-9]{64}$/.test(receipt.sha256),
    "DESKTOP_RELEASE_INSTALLER_IDENTITY_REQUIRED",
  );
  const files = [];
  for (const name of names) {
    const candidates = entries.filter((path) => basename(path) === name);
    assert.equal(candidates.length, 1, "DESKTOP_RELEASE_FILE_REQUIRED: " + name);
    const bytes = await readFile(candidates[0]);
    assert.ok(bytes.length > 0, "DESKTOP_RELEASE_EMPTY_FILE");
    const file = {
      name,
      path: candidates[0],
      size: bytes.length,
      sha256: digest(bytes),
      sha512: digest(bytes, "sha512", "base64"),
    };
    const recorded = receipt.files?.find((row) => row.name === name);
    if (local || recorded)
      assert.ok(
        file.size === recorded?.size && file.sha256 === recorded.sha256,
        "DESKTOP_RELEASE_BUILD_HASH_MISMATCH",
      );
    if (name === receipt.artifact)
      assert.ok(
        file.size === receipt.size && file.sha256 === receipt.sha256,
        "DESKTOP_RELEASE_INSTALLER_HASH_MISMATCH",
      );
    files.push(file);
  }
  if (fromNightly)
    assert.equal(
      files.at(-2).sha256,
      files.at(-1).sha256,
      "DESKTOP_RELEASE_TRANSITION_FEED_MISMATCH",
    );
  const manifest = YAML.parse(await readFile(files.at(-1).path, "utf8"));
  const payloads = files.filter((file) => /\.(zip|dmg|exe)$/.test(file.name));
  const primary = files.find((file) => file.name.endsWith(mac ? ".zip" : ".exe"));
  assert.equal(manifest.version, version, "DESKTOP_RELEASE_FEED_VERSION_MISMATCH");
  assert.deepEqual(
    manifest.files?.map((file) => file.url).sort(),
    payloads.map((file) => file.name).sort(),
    "DESKTOP_RELEASE_FEED_FILES_MISMATCH",
  );
  for (const file of payloads) {
    const row = manifest.files.find((row) => row.url === file.name);
    assert.ok(
      row.size === file.size && row.sha512 === file.sha512,
      "DESKTOP_RELEASE_FEED_HASH_MISMATCH",
    );
  }
  assert.ok(
    manifest.path === primary.name && manifest.sha512 === primary.sha512,
    "DESKTOP_RELEASE_FEED_PRIMARY_MISMATCH",
  );
  return {
    version,
    sourceSha,
    platform,
    feed,
    localCandidate: receipt.localCandidate === true,
    prefix: certum || local ? certumPrefix : `client-release/electron/${platform}/`,
    ...(bridge ? { bridge } : {}),
    ...(fromNightly ? { fromNightly } : {}),
    files,
  };
}

export async function publishDesktopRelease(
  plan,
  store,
  { pairedPlan, receipt, singlePlatform = false } = {},
) {
  assert.equal(plan.localCandidate, false, "DESKTOP_RELEASE_CANDIDATE_NOT_PUBLISHABLE");
  const acceptance = verifyDesktopUpdateRegression(
    pairedPlan ? [plan, pairedPlan] : [plan],
    receipt,
    { forPublication: true, singlePlatform },
  );
  store ??= createDesktopOssStore();
  if (plan.bridge) {
    const next = await store.read(certumPrefix + plan.feed, false);
    const version = next && YAML.parse(next.toString("utf8"))?.version;
    assert.ok(
      semver.valid(version) && semver.gt(version, plan.version),
      "DESKTOP_RELEASE_CERTUM_FEED_NOT_READY",
    );
  }
  const feeds = [];
  for (const feed of plan.files.filter((file) => file.name.endsWith(".yml"))) {
    const feedKey = plan.prefix + feed.name;
    const previous = await store.read(feedKey, true);
    const feedBytes = await readFile(feed.path);
    assert.equal(digest(feedBytes), feed.sha256, "DESKTOP_RELEASE_LOCAL_FILE_CHANGED");
    if (previous !== null) {
      const current = YAML.parse(previous.toString("utf8"));
      assert.ok(
        semver.valid(current.version) && semver.lte(current.version, plan.version),
        "DESKTOP_RELEASE_DOWNGRADE_REJECTED",
      );
      if (current.version === plan.version)
        assert.ok(previous.equals(feedBytes), "DESKTOP_RELEASE_SAME_VERSION_CHANGED");
    }
    feeds.push({ feedKey, feedBytes, previous });
  }
  const uploaded = [];
  for (const file of plan.files.slice(0, -feeds.length)) {
    const bytes = await readFile(file.path);
    assert.equal(digest(bytes), file.sha256, "DESKTOP_RELEASE_LOCAL_FILE_CHANGED");
    const keys = [plan.prefix + file.name];
    if (/\.(dmg|exe)$/.test(file.name))
      keys.unshift(`client-release/raw/${plan.sourceSha}/desktop/${file.name}`);
    for (const key of keys) {
      const existing = await store.read(key, true);
      assert.ok(
        existing === null || existing.equals(bytes),
        "DESKTOP_RELEASE_IMMUTABLE_CONFLICT: " + key,
      );
      if (existing === null) await store.put(key, bytes, true);
      const actual = await store.read(key, false);
      assert.ok(
        actual !== null && digest(actual) === file.sha256,
        "DESKTOP_RELEASE_PUBLIC_READBACK_FAILED: " + key,
      );
      uploaded.push({ url: origin + "/" + key, sha256: file.sha256, size: file.size });
    }
  }
  for (const { feedKey, feedBytes, previous } of feeds) {
    assert.ok(equal(previous, await store.read(feedKey, true)), "DESKTOP_RELEASE_FEED_CHANGED");
    if (!equal(previous, feedBytes)) await store.put(feedKey, feedBytes, previous === null);
    assert.ok(
      equal(feedBytes, await store.read(feedKey, false)),
      "DESKTOP_RELEASE_PUBLIC_FEED_FAILED",
    );
  }
  return {
    status: "published-and-anonymously-verified",
    version: plan.version,
    platform: plan.platform,
    sourceSha: plan.sourceSha,
    updateAcceptance: acceptance.status,
    acceptanceScope: singlePlatform ? "single-platform" : "dual-platform",
    feed: origin + "/" + plan.prefix + plan.feed,
    ...(plan.fromNightly ? { stableFeed: origin + "/" + plan.prefix + "stable.yml" } : {}),
    files: uploaded,
  };
}

function verifyUpgradeData(data, fromVersion, toVersion) {
  assert.ok(
    data?.status === "passed" &&
      data.fromVersion === fromVersion &&
      data.toVersion === toVersion &&
      data.configuration?.status === "passed" &&
      data.configuration.allUserPatchValuesPreserved === true &&
      (data.configuration.onlyExpectedCoreProofRefreshed === true ||
        data.configuration.onlyExpectedWorkspaceBindingsAndCoreProofChanged === true) &&
      data.configuration.coreProofMatchesVerifiedInstalledSeed === true &&
      data.history?.status === "passed" &&
      Number.isSafeInteger(data.history.historicalSessions) &&
      data.history.historicalSessions > 0 &&
      Number.isSafeInteger(data.history.historicalEvents) &&
      data.history.historicalEvents > 0 &&
      data.history.allOriginalHeadersAndEventsPreserved === true &&
      data.history.readWithNewBundledCore === true,
    "DESKTOP_UPDATE_CONFIGURATION_AND_HISTORY_REQUIRED",
  );
}

function verifyNativeUpgrade(row, version) {
  assert.ok(
    semver.valid(row.fromVersion) &&
      semver.lt(row.fromVersion, version) &&
      row.toVersion === version &&
      row.signatureVerified === true,
    "DESKTOP_UPDATE_SIGNED_UPGRADE_REQUIRED",
  );
  assert.ok(
    ["check-download", "restart-ready"].includes(row.ui?.entry) &&
      [
        "downloadVerified",
        "installAndRestartInvoked",
        "normalSuccessorWindow",
        "accountResumed",
        "currentVersionAndLatest",
      ].every((key) => row.ui[key] === true),
    "DESKTOP_UPDATE_COMPLETE_UI_REQUIRED",
  );
  assert.ok(
    row.relaunch?.method === "native-updater" &&
      row.relaunch.manualSuccessorLaunch === false &&
      row.relaunch.flagsUnmodified === true &&
      row.relaunch.updaterOrCoordinatorIntercepted === false,
    "DESKTOP_UPDATE_NATIVE_AUTOMATIC_RELAUNCH_REQUIRED",
  );
  verifyUpgradeData(row.data, row.fromVersion, version);
}

function verifyControlledFeed(row, expectedFile) {
  const feed = typeof row.candidateFeedUrl === "string" && URL.parse(row.candidateFeedUrl);
  assert.ok(
    row.controlledSource === true &&
      feed &&
      ["http:", "https:"].includes(feed.protocol) &&
      feed.hostname.replace(/\.$/, "") !== new URL(origin).hostname &&
      (!expectedFile || feed.pathname.endsWith("/" + expectedFile)) &&
      !feed.username &&
      !feed.password,
    "DESKTOP_UPDATE_CONTROLLED_SOURCE_REQUIRED",
  );
}

function verifyUpdateContinuity(plan, row, installer) {
  const next = row.nextUpdate;
  assert.ok(
    next?.fromVersion === plan.version &&
      semver.valid(next.toVersion) &&
      semver.gt(next.toVersion, plan.version) &&
      [next.installerSha256, next.feedSha256].every(
        (hash) => typeof hash === "string" && /^[a-f0-9]{64}$/.test(hash),
      ),
    "DESKTOP_UPDATE_NEXT_SIGNED_CANDIDATE_REQUIRED",
  );
  verifyControlledFeed(next, plan.fromNightly ? "stable.yml" : undefined);
  verifyNativeUpgrade(next, next.toVersion);
  const recovery = row.recovery;
  assert.ok(
    recovery?.installerSha256 === installer.sha256 &&
      recovery.signatureVerified === true &&
      recovery.independentDownloadVerified === true &&
      recovery.coverInstallVerified === true,
    "DESKTOP_UPDATE_INDEPENDENT_REPAIR_REQUIRED",
  );
  verifyUpgradeData(recovery.data, plan.version, plan.version);
}

export function verifyDesktopUpdateRegression(
  plans,
  receipt,
  { forPublication = false, singlePlatform = false } = {},
) {
  const platformNames = plans.map((plan) => plan.platform).sort();
  if (singlePlatform) {
    assert.equal(platformNames.length, 1, "DESKTOP_UPDATE_ONE_PLATFORM_REQUIRED");
    assert.ok(
      ["mac-arm64", "win-x64"].includes(platformNames[0]),
      "DESKTOP_RELEASE_PLATFORM_INVALID",
    );
  } else {
    assert.deepEqual(
      platformNames,
      ["mac-arm64", "win-x64"],
      "DESKTOP_UPDATE_BOTH_PLATFORMS_REQUIRED",
    );
  }
  assert.ok(
    receipt?.status === "passed" && (receipt.schema === 1 || receipt.schema === 2),
    "DESKTOP_UPDATE_RECEIPT_REQUIRED",
  );
  if (forPublication || singlePlatform)
    assert.equal(receipt.schema, 2, "DESKTOP_UPDATE_PREPUBLICATION_RECEIPT_REQUIRED");
  if (receipt.schema === 2) {
    assert.deepEqual(
      Object.keys(receipt.platforms ?? {}).sort(),
      platformNames,
      "DESKTOP_UPDATE_PLATFORM_RECEIPTS_MISMATCH",
    );
    assert.equal(
      typeof receipt.updateChainChanged,
      "boolean",
      "DESKTOP_UPDATE_CHAIN_CLASSIFICATION_REQUIRED",
    );
  }
  const verifyContinuity =
    receipt.updateChainChanged || plans.some((plan) => plan.bridge || plan.fromNightly);
  const platforms = {};
  for (const plan of plans) {
    assert.ok(
      plan.localCandidate === false &&
        receipt.sourceSha === plan.sourceSha &&
        receipt.version === plan.version,
      "DESKTOP_UPDATE_RELEASE_IDENTITY_MISMATCH",
    );
    const row = receipt.platforms?.[plan.platform];
    assert.ok(row, "DESKTOP_UPDATE_PLATFORM_RECEIPT_REQUIRED: " + plan.platform);
    const installer = plan.files.find((file) => /\.(dmg|exe)$/.test(file.name));
    if (receipt.schema === 2) {
      verifyControlledFeed(
        row,
        plan.fromNightly || plan.feed === "stable.yml" ? plan.feed : undefined,
      );
      assert.deepEqual(
        row.fileSha256,
        Object.fromEntries(plan.files.map((file) => [file.name, file.sha256])),
        "DESKTOP_UPDATE_QUALIFIED_ARTIFACT_MISMATCH",
      );
      if (verifyContinuity) verifyUpdateContinuity(plan, row, installer);
    } else {
      assert.ok(
        row.installerSha256 === installer.sha256 && row.feedSha256 === plan.files.at(-1).sha256,
        "DESKTOP_UPDATE_QUALIFIED_ARTIFACT_MISMATCH",
      );
    }
    verifyNativeUpgrade(row, plan.version);
    platforms[plan.platform] = {
      fromVersion: row.fromVersion,
      toVersion: plan.version,
      historicalSessions: row.data.history.historicalSessions,
      historicalEvents: row.data.history.historicalEvents,
    };
  }
  return {
    status: "full-ui-update-regression-passed",
    version: receipt.version,
    sourceSha: receipt.sourceSha,
    platforms,
  };
}

export function createDesktopOssStore(environment = process.env) {
  const id = environment.OSS_ACCESS_KEY_ID,
    secret = environment.OSS_ACCESS_KEY_SECRET;
  assert.ok(id && secret, "DESKTOP_RELEASE_OSS_CREDENTIALS_REQUIRED");
  async function request(method, key, bytes, immutable, authenticated) {
    assert.ok(
      /^client-release\/(electron\/(mac-arm64|win-x64|win-x64-certum)\/|raw\/[a-f0-9]{40}\/desktop\/)[A-Za-z0-9._-]+$/.test(
        key,
      ),
      "DESKTOP_RELEASE_KEY_INVALID",
    );
    const headers = {};
    const contentType = bytes ? "application/octet-stream" : "";
    if (bytes) {
      headers["Content-Type"] = contentType;
      headers["Cache-Control"] = key.endsWith(".yml")
        ? "no-cache"
        : "public, max-age=31536000, immutable";
      headers["x-oss-object-acl"] = "public-read";
      if (immutable) headers["x-oss-forbid-overwrite"] = "true";
    }
    if (authenticated) {
      headers.Date = new Date().toUTCString();
      const ossHeaders = bytes
        ? (immutable ? "x-oss-forbid-overwrite:true\n" : "") + "x-oss-object-acl:public-read\n"
        : "";
      const signature = createHmac("sha1", secret)
        .update(`${method}\n\n${contentType}\n${headers.Date}\n${ossHeaders}/synear-gea/${key}`)
        .digest("base64");
      headers.Authorization = `OSS ${id}:${signature}`;
    }
    const options = {
      method,
      headers,
      redirect: "error",
      signal: AbortSignal.timeout(180000),
    };
    if (bytes) options.body = bytes;
    const response = await fetch(origin + "/" + key, options);
    if (method === "GET" && response.status === 404) return null;
    assert.equal(response.status, 200, `DESKTOP_RELEASE_OSS_HTTP_${response.status}: ${key}`);
    return Buffer.from(await response.arrayBuffer());
  }
  return {
    read: (key, authenticated) => request("GET", key, undefined, false, authenticated),
    put: (key, bytes, immutable) => request("PUT", key, bytes, immutable, true),
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const { values } = parseArgs({
    options: {
      artifacts: { type: "string" },
      "source-sha": { type: "string" },
      "local-candidate": { type: "boolean", default: false },
      publish: { type: "boolean", default: false },
      "verify-update": { type: "boolean", default: false },
      "mac-artifacts": { type: "string" },
      "windows-artifacts": { type: "string" },
      "paired-artifacts": { type: "string" },
      "single-platform": { type: "boolean", default: false },
      acceptance: { type: "string" },
      output: { type: "string" },
    },
  });
  let result;
  const singlePlatform = values["single-platform"];
  const readAcceptance = async () =>
    JSON.parse((await readFile(values.acceptance, "utf8")).replace(/^\uFEFF/, ""));
  const local = values["local-candidate"];
  if (local)
    assert.ok(!values.publish && !values["verify-update"], "DESKTOP_RELEASE_READ_ONLY_REQUIRED");
  if (values.publish) {
    assert.ok(
      !values["verify-update"] &&
        !values["mac-artifacts"] &&
        !values["windows-artifacts"] &&
        values.artifacts &&
        values.acceptance &&
        Boolean(values["paired-artifacts"]) !== singlePlatform,
      "DESKTOP_UPDATE_PUBLICATION_ARGUMENTS_REQUIRED",
    );
    const plan = await prepareDesktopRelease(values.artifacts, values["source-sha"]);
    const pairedPlan = singlePlatform
      ? undefined
      : await prepareDesktopRelease(values["paired-artifacts"], values["source-sha"]);
    result = await publishDesktopRelease(plan, undefined, {
      pairedPlan,
      receipt: await readAcceptance(),
      singlePlatform,
    });
  } else if (values["verify-update"]) {
    assert.ok(
      !values["paired-artifacts"] &&
        values.acceptance &&
        (singlePlatform
          ? values.artifacts && !values["mac-artifacts"] && !values["windows-artifacts"]
          : !values.artifacts && values["mac-artifacts"] && values["windows-artifacts"]),
      "DESKTOP_UPDATE_ACCEPTANCE_ARGUMENTS_REQUIRED",
    );
    const plans = [];
    const directories = singlePlatform
      ? [values.artifacts]
      : [values["mac-artifacts"], values["windows-artifacts"]];
    for (const directory of directories)
      plans.push(await prepareDesktopRelease(directory, values["source-sha"]));
    result = verifyDesktopUpdateRegression(plans, await readAcceptance(), { singlePlatform });
  } else {
    assert.ok(
      !values.acceptance &&
        !values["mac-artifacts"] &&
        !values["windows-artifacts"] &&
        !values["paired-artifacts"] &&
        !singlePlatform,
      "DESKTOP_UPDATE_VERIFY_MODE_REQUIRED",
    );
    const plan = await prepareArtifacts(values.artifacts, values["source-sha"], undefined, local);
    result = { status: local ? "validated-unsigned-candidate" : "validated-only", ...plan };
  }
  if (values.output)
    await writeFile(values.output, JSON.stringify(result, null, 2) + "\n", {
      flag: "wx",
      mode: 0o600,
    });
  console.log(JSON.stringify(result));
}
