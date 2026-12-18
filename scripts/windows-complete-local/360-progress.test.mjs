import assert from "node:assert/strict";
import test from "node:test";
import { progressEvidence } from "./360-progress.mjs";
const helper = {
  pid: 12,
  startedUtc: "2026-12-18T00:00:00.000Z",
  version: "B",
  sourceDigest: "a".repeat(64),
};
const painted = {
  ...helper,
  kind: "painted",
  utc: "2026-12-18T00:00:01.000Z",
  ticks: 100,
  frequency: 1000,
};
test("handoff requires a painted frame belonging to the exact helper and package", () => {
  assert.equal(progressEvidence([painted], helper).visible, true);
  for (const change of [
    { pid: 13 },
    { startedUtc: "other" },
    { version: "A" },
    { sourceDigest: "b".repeat(64) },
    { kind: "shown" },
  ])
    assert.equal(
      progressEvidence([{ ...painted, ...change }], helper).visible,
      false,
    );
});
test("renderer and helper clocks are reported as separate segments", () => {
  const result = progressEvidence([painted], helper);
  assert.equal(result.clickToInstallerMs, null);
  assert.equal(result.installationSucceeded, null);
});
test("invalid or missing first-frame evidence never passes", () => {
  assert.equal(progressEvidence([], helper).visible, false);
  for (const change of [{ ticks: -1 }, { frequency: 0 }, { utc: "bad" }])
    assert.equal(
      progressEvidence([{ ...painted, ...change }], helper).visible,
      false,
    );
});
