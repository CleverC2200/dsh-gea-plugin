import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { parse } from "yaml";
import { companyPackageNames } from "../src/shared/plugin-release.mjs";
import {
  repository,
  workflow,
  verifyBusiness,
  verifyProof,
  verifyRun,
  validatePair,
} from "../scripts/plugin-promotion/plan.mjs";

const releases = companyPackageNames.map((name) => ({ name, sha256: name }));
const managed = (sha256) => ({ releases, managedReleases: [{ name: "@future/widget", sha256 }] });
test("unchanged managed releases may differ across lanes, changed packages require identical test bytes", () => {
  validatePair(managed("stable"), managed("test"), managed("stable"));
  validatePair(managed("next"), managed("next"), managed("stable"));
  assert.throws(
    () => validatePair(managed("next"), managed("test"), managed("stable")),
    /TEST_COMBINATION/,
  );
  assert.throws(() => validatePair({ releases }, managed("test"), managed("stable")), /REMOVAL/);
  assert.throws(
    () => validatePair(managed("stable"), { releases: releases.slice(1) }, managed("stable")),
    /TEST_COMBINATION/,
  );
});
test("business checks are mandatory and bound to the stable channel", () => {
  const row = { status: "passed", name: "native update", evidenceSha256: "a".repeat(64) };
  const report = { status: "passed", channelSha256: "stable", checks: [row] };
  verifyBusiness(report, "stable");
  assert.throws(() => verifyBusiness(report, "other"));
  for (const checks of [
    [],
    [{}],
    [{ ...row, status: "skipped" }],
    [{ ...row, evidenceSha256: "" }],
  ])
    assert.throws(() => verifyBusiness({ ...report, checks }, "stable"));
});
const run = {
  id: 1,
  run_attempt: 2,
  head_repository: { full_name: repository },
  path: ".github/workflows/" + workflow,
  event: "workflow_dispatch",
  head_branch: "main",
  head_sha: "main-sha",
  display_title: "Promotion stable binding",
  status: "completed",
  conclusion: "success",
};
test("only a completed dispatch on the precise main workflow can release", () => {
  const check = (value) => verifyRun(value, "main-sha", "stable", "binding");
  check(run);
  for (const key of [
    "path",
    "head_branch",
    "head_sha",
    "event",
    "status",
    "conclusion",
    "display_title",
    "head_repository",
  ]) {
    assert.throws(() => check({ ...run, [key]: "other" }));
  }
});
test("native receipts cannot be mixed across runs, attempts, platforms or package combinations", () => {
  const plan = { binding: "binding", source: "source", inputs: { stable: { sha256: "stable" } } };
  const host = { name: companyPackageNames[0], version: "1.0.0" };
  const packages = [{ ...host, sha256: "archive" }];
  const proof = {
    binding: "binding",
    run: "1",
    attempt: "2",
    lane: "stable",
    head: "source",
    channelSha256: "stable",
    os: "darwin",
    id: "trial",
    verified: "trial",
    stage: "completed",
    screen: true,
    retained: true,
    shell: "dsh-app://app",
    packages,
    proofs: [[host, host]],
    targets: { [host.name]: host.version },
  };
  const check = (value) => verifyProof(value, run, plan, "stable", "darwin", packages);
  check(proof);
  for (const key of Object.keys(proof))
    assert.throws(() => check({ ...proof, [key]: undefined }), key);
  for (const proofs of [
    [],
    [[host, { ...host, version: "old" }]],
    [
      [host, host],
      [host, host],
    ],
  ])
    assert.throws(() => check({ ...proof, proofs }));
  assert.throws(() => check({ ...proof, packages: [{ ...host, sha256: "changed" }] }));
});
test("native runners have read-only repository access and export no desktop screenshots", () => {
  const file = readFileSync(new URL("../.github/workflows/" + workflow, import.meta.url), "utf8");
  const config = parse(file);
  assert.deepEqual(config.permissions, { contents: "read" });
  assert.equal(config.jobs.native.permissions, undefined);
  assert.deepEqual(config.jobs.native.strategy.matrix.os, ["windows-2025", "macos-15"]);
  assert.match(config.jobs.native.steps.at(-1).with.name, /matrix\.lane.*run_attempt.*matrix\.os/);
  assert.equal(config.jobs.native.steps.at(-1).with.path, "proof/proof.json");
  assert.doesNotMatch(file, /secrets\.|contents: write|OSS_ACCESS/);
});
