import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

export function validateWin11Metadata({ id, head, run, jobs, artifacts }) {
  assert.match(id, /^[1-9][0-9]*$/);
  assert.match(head, /^[a-f0-9]{40}$/);
  assert.equal(String(run.id), id);
  assert.equal(run.head_sha, head);
  assert.equal(run.event, "workflow_dispatch");
  assert.equal(run.path, ".github/workflows/delivery-fixtures.yml");
  assert.equal(run.head_branch, "codex/gea-360-signed-1215");
  assert.equal(run.repository.full_name, "CleverC2200/dsh-gea-plugin");
  assert.equal(run.actor.login, "CleverC2200");
  assert.equal(run.triggering_actor.login, "CleverC2200");
  assert.equal(run.run_attempt, 1);
  assert.equal(run.status, "completed");
  assert.equal(run.conclusion, "success");
  const expected = ["windows-win11-only / receiver", "windows-win11-only / prepare"];
  assert.deepEqual(
    jobs.jobs
      .filter((job) => job.conclusion !== "skipped")
      .map((job) => job.name)
      .sort(),
    expected.toSorted(),
  );
  for (const name of expected) {
    const matching = jobs.jobs.filter((job) => job.name === name);
    assert.equal(matching.length, 1);
    assert.equal(matching[0].status, "completed");
    assert.equal(matching[0].conclusion, "success");
    assert.equal(matching[0].run_attempt, 1);
  }
  const matches = artifacts.artifacts.filter((row) => row.name === "win11-normal-1");
  assert.equal(matches.length, 1);
  const artifact = matches[0];
  assert.equal(artifact.expired, false);
  assert.ok(Number.isSafeInteger(artifact.id) && artifact.id > 0);
  assert.ok(artifact.size_in_bytes > 0 && artifact.size_in_bytes <= 1048576);
  assert.match(artifact.digest, /^sha256:[a-f0-9]{64}$/);
  assert.equal(artifact.workflow_run.id, Number(id));
  assert.equal(artifact.workflow_run.head_sha, head);
  return {
    schema: "gea-win11-signing-metadata/v1",
    head,
    run: id,
    attempt: 1,
    artifactId: artifact.id,
    artifactDigest: artifact.digest,
    receipt: "receipt.json",
    status: "passed-metadata-only",
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const env = process.env;
  assert.equal(env.GITHUB_REPOSITORY, "CleverC2200/dsh-gea-plugin");
  assert.equal(env.GITHUB_REF_NAME, "codex/gea-360-signed-1215");
  assert.equal(env.GITHUB_EVENT_NAME, "workflow_dispatch");
  assert.equal(env.GITHUB_ACTOR, "CleverC2200");
  assert.equal(env.GITHUB_TRIGGERING_ACTOR, "CleverC2200");
  assert.notEqual(env.GEA_WIN11_EVIDENCE_RUN, env.GITHUB_RUN_ID);
  const id = env.GEA_WIN11_EVIDENCE_RUN;
  assert.match(id ?? "", /^[1-9][0-9]*$/);
  const base = `repos/${env.GITHUB_REPOSITORY}/actions/runs/${id}`;
  const query = (path) =>
    JSON.parse(
      execFileSync("gh", ["api", path], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }),
    );
  const proof = validateWin11Metadata({
    id,
    head: env.GITHUB_SHA,
    run: query(base),
    jobs: query(`${base}/attempts/1/jobs?per_page=100`),
    artifacts: query(`${base}/artifacts?per_page=100`),
  });
  writeFileSync(`${env.RUNNER_TEMP}/win11-signing-metadata.json`, JSON.stringify(proof));
  console.log("WIN11_SIGNING_METADATA_PASSED");
}
