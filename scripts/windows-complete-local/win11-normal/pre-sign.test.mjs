import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { candidateRequest, validateCandidateSource, validateWin11Metadata } from "./pre-sign.mjs";
const head = "b".repeat(40);
const run = {
  id: 123,
  head_sha: head,
  event: "workflow_dispatch",
  path: ".github/workflows/delivery-fixtures.yml",
  head_branch: "codex/gea-360-signed-1215",
  run_attempt: 1,
  status: "completed",
  conclusion: "success",
  actor: { login: "CleverC2200" },
  triggering_actor: { login: "CleverC2200" },
  repository: { full_name: "CleverC2200/dsh-gea-plugin" },
};
const jobs = {
  jobs: [
    {
      name: "windows-win11-only / receiver",
      conclusion: "success",
      status: "completed",
      run_attempt: 1,
    },
    {
      name: "windows-win11-only / prepare",
      conclusion: "success",
      status: "completed",
      run_attempt: 1,
    },
    { name: "windows-candidate", conclusion: "skipped", status: "completed", run_attempt: 1 },
  ],
};
const artifacts = {
  artifacts: [
    {
      id: 456,
      name: "win11-normal-1",
      expired: false,
      size_in_bytes: 13000,
      digest: "sha256:" + "c".repeat(64),
      workflow_run: { id: 123, head_sha: head },
    },
  ],
};
test("signing requires exact same source owner ref completed Win11 receipt metadata", () => {
  assert.equal(validateWin11Metadata({ id: "123", head, run, jobs, artifacts }).artifactId, 456);
  for (const field of [
    { head_sha: "a".repeat(40) },
    { run_attempt: 2 },
    { path: ".github/workflows/other.yml" },
    { event: "push" },
    { head_branch: "main" },
    { actor: { login: "other" } },
    { triggering_actor: { login: "other" } },
    { conclusion: "failure" },
  ])
    assert.throws(() =>
      validateWin11Metadata({ id: "123", head, run: { ...run, ...field }, jobs, artifacts }),
    );
  for (const bad of [
    { jobs: [] },
    {
      jobs: [
        ...jobs.jobs,
        { name: "unapproved", status: "completed", conclusion: "success", run_attempt: 1 },
      ],
    },
    { jobs: jobs.jobs.map((row) => ({ ...row, conclusion: "skipped" })) },
  ])
    assert.throws(() => validateWin11Metadata({ id: "123", head, run, jobs: bad, artifacts }));
  for (const bad of [
    { artifacts: [] },
    { artifacts: [...artifacts.artifacts, ...artifacts.artifacts] },
    { artifacts: [{ ...artifacts.artifacts[0], expired: true }] },
    { artifacts: [{ ...artifacts.artifacts[0], digest: null }] },
  ])
    assert.throws(() => validateWin11Metadata({ id: "123", head, run, jobs, artifacts: bad }));
});

test("signing rejects a stale plugin, a different checkout or missing live complete package", () => {
  const { name, version } = JSON.parse(
    readFileSync(new URL("../../../package.json", import.meta.url)),
  );
  const rows = ["gea-plugin-" + head, "Synear-GEA-0.2.0-rc.2.20261218.906-win-x64-complete"].map(
    (name) => ({ ...artifacts.artifacts[0], name }),
  );
  const receipt = {
    head,
    run: "123",
    unsigned: true,
    version: "0.2.0-rc.2.20261218.906",
    installer: "Synear-GEA-0.2.0-rc.2.20261218.906-win-x64-complete-local-unsigned.exe",
    installerSha256: "a".repeat(64),
    loaded: { name, version },
    plugin: { name, version, sha256: "d".repeat(64) },
  };
  const sample = { head, run, artifacts: rows, receipt };
  assert.equal(validateCandidateSource(sample), receipt.plugin.sha256);
  for (const fields of [
    { head: "e".repeat(40) },
    { run: "124" },
    { loaded: { name, version: "0.0.464" } },
    { plugin: { ...receipt.plugin, version: "0.0.464" } },
    { unsigned: false },
  ])
    assert.throws(() => validateCandidateSource({ ...sample, receipt: { ...receipt, ...fields } }));
  for (const invalid of [
    rows.slice(0, 1),
    [rows[0], { ...rows[1], expired: true }],
    [...rows, rows[0]],
  ])
    assert.throws(() => validateCandidateSource({ ...sample, artifacts: invalid }));
});

test("candidate signing requires an explicit format and one numeric verification run", () => {
  for (const format of ["nsis-b", "msi-pair"])
    assert.deepEqual(candidateRequest(format + ":123"), { format, id: "123" });
  for (const value of [
    undefined,
    "",
    "123",
    "nsis-b",
    "nsis-b:0",
    "nsis-b:123:456",
    "nsis-b:123\n",
    "trust-only",
    "other:12",
  ])
    assert.throws(() => candidateRequest(value), /EXPLICIT_CANDIDATE_FORMAT_REQUIRED/);
});
