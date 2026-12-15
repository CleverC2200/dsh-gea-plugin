import assert from "node:assert/strict";
import test from "node:test";
import {
  nativeDiagnosticFailure,
  verifyStageData,
  downloadRepair,
  nativeEvidence,
  latestVersionShown,
} from "./360-native.mjs";
import { createServer } from "node:http";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const old = "0.2.0-rc.2.20261214.1";
const first = "0.2.0-rc.2.20261215.1";
const next = "0.2.0-rc.2.20261215.2";

test("each upgrade or repair requires its own installed version and full history baseline", () => {
  const captured = { status: "captured", version: first, sessions: 2, events: 6 };
  const data = {
    status: "passed",
    fromVersion: first,
    toVersion: next,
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
  };
  verifyStageData(captured, data, first, next);
  verifyStageData(captured, { ...data, toVersion: first }, first, first);
  assert.throws(() => verifyStageData({ ...captured, version: old }, data, first, next));
  assert.throws(() => verifyStageData(captured, data, first, first));
  assert.throws(() => verifyStageData(captured, { ...data, fromVersion: old }, first, next));
  assert.throws(() => verifyStageData({ ...captured, events: 7 }, data, first, next));
  assert.throws(() =>
    verifyStageData(
      captured,
      {
        ...data,
        configuration: { ...data.configuration, coreProofMatchesVerifiedInstalledSeed: false },
      },
      first,
      next,
    ),
  );
  assert.throws(() =>
    verifyStageData(
      captured,
      { ...data, history: { ...data.history, allOriginalHeadersAndEventsPreserved: false } },
      first,
      next,
    ),
  );
});

test("same-version repair downloads separate bytes and rejects a mismatched installer", async (t) => {
  const folder = await mkdtemp(join(tmpdir(), "gea-repair-"));
  t.after(() => rm(folder, { recursive: true, force: true }));
  const requests = [];
  const server = createServer((req, res) => {
    requests.push(req.url);
    res.end(requests.length === 1 ? "abc" : "def");
  });
  await new Promise((ready) => server.listen(0, "127.0.0.1", ready));
  t.after(() => server.close());
  const url = "http://127.0.0.1:" + server.address().port + "/legacy/signed.exe";
  const artifact = {
    size: 3,
    sha256: "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
  };
  const copy = join(folder, "repair.exe");
  await downloadRepair(url, copy, artifact);
  assert.equal(await readFile(copy, "utf8"), "abc");
  await assert.rejects(downloadRepair(url, join(folder, "bad.exe"), artifact), /REPAIR_DIGEST/);
  assert.deepEqual(requests, ["/legacy/signed.exe", "/legacy/signed.exe"]);
});

test("native restart requires the actual download and confirmation from the source process", () => {
  const feed = "http://127.0.0.1:8123/legacy/";
  const plan = {
    version: first,
    feed: "nightly.yml",
    files: [
      { name: "first.exe", sha256: "exe" },
      { name: "nightly.yml", sha256: "feed" },
    ],
  };
  const events = [
    { event: "state", phase: "downloading", targetVersion: first },
    { event: "state", phase: "ready", targetVersion: first },
    { event: "state", phase: "installing", targetVersion: first },
    { event: "install-confirmed" },
  ].map((row, i) => ({ ...row, pid: 32, version: old, sequence: i }));
  const observed = {
    events,
    nativeFlags: true,
    entryPhase: "idle",
    requests: ["/legacy/nightly.yml", "/legacy/first.exe"],
    pid: 32,
    fromVersion: old,
    stagedUrl: feed,
    plan,
  };
  const evidence = nativeEvidence(observed);
  assert.equal(evidence.ui.accountResumed, false);
  assert.equal(evidence.ui.entry, "check-download");
  assert.equal(nativeEvidence({ ...observed, entryPhase: "ready" }).ui.entry, "restart-ready");
  assert.equal(evidence.ui.currentVersionAndLatest, false);
  assert.equal(evidence.ui.installAndRestartInvoked, true);
  assert.equal(evidence.candidateFeedUrl, feed + "nightly.yml");
  assert.equal(evidence.feedSha256, "feed");
  assert.throws(() => nativeEvidence({ ...observed, pid: 42 }));
  assert.throws(() =>
    nativeEvidence({ ...observed, stagedUrl: "https://external.invalid/legacy/" }),
  );
  assert.throws(() => nativeEvidence({ ...observed, nativeFlags: false }));
  assert.throws(() => nativeEvidence({ ...observed, requests: ["/legacy/nightly.yml"] }));
  assert.throws(() => nativeEvidence({ ...observed, events: events.slice(0, -1) }));
});

test("the latest version message must identify the exact installed version", () => {
  const chinese = { message: "已是最新版本", detail: "当前版本：" + first };
  assert.ok(latestVersionShown(chinese, first));
  assert.ok(
    latestVersionShown(
      { message: "You’re up to date!", detail: "Current version: " + first },
      first,
    ),
  );
  assert.ok(!latestVersionShown(chinese, next));
  assert.ok(!latestVersionShown({ ...chinese, detail: chinese.detail + "0" }, first));
  assert.ok(!latestVersionShown({ ...chinese, message: "检查失败" }, first));
});

test("native diagnostic failures expose only bounded process and parsing reasons", () => {
  for (const [error, kind] of [
    [{ code: "ETIMEDOUT", status: null }, "timeout"],
    [{ code: "ENOENT", path: "private" }, "shell-not-found"],
    [{ code: "EACCES", message: "private" }, "access-denied"],
    [{ status: 1, stderr: Buffer.from("ParserError: private") }, "powershell-parse"],
    [{ status: 7, stderr: "private" }, "powershell-exit"],
    [new SyntaxError("private"), "invalid-json"],
    [{ code: "private", status: "private" }, "unknown"],
  ]) {
    const actual = nativeDiagnosticFailure(error);
    assert.equal(actual.kind, kind);
    assert.equal(actual.timedOut, kind === "timeout");
    assert.equal(actual.exitCode, Number.isInteger(error.status) ? error.status : null);
    assert.doesNotMatch(JSON.stringify(actual), /private/);
  }
});
