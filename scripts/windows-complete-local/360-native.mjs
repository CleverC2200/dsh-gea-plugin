import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { stat } from "node:fs/promises";
import { pipeline } from "node:stream/promises";

export function verifyStageData(captured, data, fromVersion, toVersion) {
  assert.ok(
    captured.status === "captured" &&
      captured.version === fromVersion &&
      captured.sessions > 0 &&
      captured.events > 0 &&
      data.status === "passed" &&
      data.fromVersion === fromVersion &&
      data.toVersion === toVersion &&
      data.configuration?.status === "passed" &&
      data.history?.status === "passed" &&
      data.configuration.allUserPatchValuesPreserved === true &&
      data.configuration.onlyExpectedCoreProofRefreshed === true &&
      data.configuration.coreProofMatchesVerifiedInstalledSeed === true &&
      data.history.allOriginalHeadersAndEventsPreserved === true &&
      data.history.readWithNewBundledCore === true &&
      data.history.historicalSessions === captured.sessions &&
      data.history.historicalEvents === captured.events,
    "WINDOWS_STAGE_BASELINE_MISMATCH",
  );
}

export async function digest(path) {
  const hash = createHash("sha256");
  for await (const part of createReadStream(path)) hash.update(part);
  return hash.digest("hex");
}

export async function downloadRepair(url, path, artifact) {
  const address = new URL(url);
  assert.equal(address.origin, "http://127.0.0.1:" + address.port);
  const response = await fetch(address, { redirect: "error", signal: AbortSignal.timeout(180000) });
  assert.equal(response.status, 200);
  await pipeline(response.body, createWriteStream(path, { flags: "wx" }));
  assert.equal((await stat(path)).size, artifact.size, "REPAIR_SIZE_MISMATCH");
  assert.equal(await digest(path), artifact.sha256, "REPAIR_DIGEST_MISMATCH");
}

export function nativeEvidence({
  events,
  requests,
  pid,
  nativeFlags,
  entryPhase,
  fromVersion,
  stagedUrl,
  plan,
}) {
  const installer = plan.files.find((file) => file.name.endsWith(".exe"));
  const feed = new URL(plan.feed, stagedUrl);
  assert.equal(feed.origin, "http://127.0.0.1:" + feed.port);
  assert.equal(nativeFlags, true, "WINDOWS_NATIVE_RELAUNCH_FLAGS_CHANGED");
  assert.ok(
    requests.includes(feed.pathname) &&
      requests.includes(new URL(installer.name, stagedUrl).pathname),
    "WINDOWS_NATIVE_DOWNLOAD_REQUIRED",
  );
  const rows = events.filter((row) => row.pid === pid && row.version === fromVersion);
  const phase = (name) =>
    rows.find((row) => row.phase === name && row.targetVersion === plan.version)?.sequence;
  const download = phase("downloading"),
    ready = phase("ready"),
    install = phase("installing");
  const confirmed = rows.find((row) => row.event === "install-confirmed")?.sequence;
  assert.ok(
    download < ready && ready < install && install < confirmed,
    "WINDOWS_NATIVE_INSTALL_NOT_CONFIRMED",
  );
  const fileSha256 = Object.fromEntries(plan.files.map((file) => [file.name, file.sha256]));
  return {
    fromVersion,
    toVersion: plan.version,
    fileSha256,
    feedSha256: fileSha256[plan.feed],
    candidateFeedUrl: feed.href,
    controlledSource: true,
    sourcePid: pid,
    journalSequence: { download, ready, install, confirmed },
    ui: {
      entry: entryPhase === "ready" ? "restart-ready" : "check-download",
      downloadVerified: true,
      installAndRestartInvoked: true,
      normalSuccessorWindow: false,
      accountResumed: false,
      currentVersionAndLatest: false,
    },
  };
}

export function latestVersionShown(state, version) {
  return (
    (state?.message === "已是最新版本" && state.detail === "当前版本：" + version) ||
    (state?.message === "You’re up to date!" && state.detail === "Current version: " + version)
  );
}
