import test from "node:test";
import assert from "node:assert/strict";
import { validateWin11Metadata } from "./pre-sign.mjs";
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
