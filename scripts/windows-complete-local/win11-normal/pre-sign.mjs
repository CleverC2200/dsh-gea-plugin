import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

export function candidateRequest(value) {
  const match = /^(nsis-b|msi-pair):([1-9][0-9]*)$/.exec(value);
  assert.ok(match, "EXPLICIT_CANDIDATE_FORMAT_REQUIRED");
  return { format: match[1], id: match[2] };
}

function validateOwner(id, head, run) {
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
}

export function validateCandidateSource({ head, run, artifacts, receipt }) {
  validateOwner(String(run.id), head, run);
  const bound = artifacts.filter((item) => item.name === "gea-plugin-" + head);
  const version = "0.2.0-rc.2.20261218.906";
  const installer = "Synear-GEA-" + version + "-win-x64-complete-local-unsigned.exe";
  const full = artifacts.filter(
    (item) => item.name === "Synear-GEA-" + version + "-win-x64-complete",
  );
  assert.equal(bound.length, 1);
  assert.equal(full.length, 1);
  for (const item of [bound[0], full[0]]) {
    assert.equal(item.expired, false);
    assert.equal(item.workflow_run.id, run.id);
    assert.equal(item.workflow_run.head_sha, head);
    assert.match(item.digest, /^sha256:[a-f0-9]{64}$/);
    assert.ok(item.size_in_bytes > 0);
  }
  assert.equal(receipt.head, head);
  assert.equal(receipt.run, String(run.id));
  assert.equal(receipt.unsigned, true);
  assert.equal(receipt.version, version);
  assert.equal(receipt.installer, installer);
  assert.match(receipt.installerSha256, /^[a-f0-9]{64}$/);
  const { name, version: pluginVersion } = JSON.parse(
    readFileSync(new URL("../../../package.json", import.meta.url)),
  );
  assert.deepEqual(receipt.loaded, { name, version: pluginVersion });
  assert.equal(receipt.plugin.name, name);
  assert.equal(receipt.plugin.version, pluginVersion);
  assert.match(receipt.plugin.sha256, /^[a-f0-9]{64}$/);
  return receipt.plugin.sha256;
}

export function validateWin11Metadata({ id, head, run, jobs, artifacts }) {
  validateOwner(id, head, run);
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
  assert.equal(env.GITHUB_RUN_ATTEMPT, "1");
  const { format, id } = candidateRequest(env.GEA_WIN11_EVIDENCE_RUN);
  assert.notEqual(id, env.GITHUB_RUN_ID);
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
  const api = `repos/${env.GITHUB_REPOSITORY}/actions`;
  const list = query(`${api}/artifacts?name=gea-plugin-${env.GITHUB_SHA}`);
  assert.equal(list.total_count, 1);
  const [item] = list.artifacts;
  assert.equal(item.expired, false);
  assert.equal(item.workflow_run.head_sha, env.GITHUB_SHA);
  assert.ok(item.size_in_bytes > 0 && item.size_in_bytes < 65536);
  const sourceRun = `${api}/runs/${item.workflow_run.id}`;
  const run = query(sourceRun);
  validateOwner(String(item.workflow_run.id), env.GITHUB_SHA, run);
  const archive = execFileSync("gh", ["api", `${api}/artifacts/${item.id}/zip`], {
    maxBuffer: 65536,
  });
  assert.equal("sha256:" + createHash("sha256").update(archive).digest("hex"), item.digest);
  const receipt = JSON.parse(
    execFileSync(
      "python3",
      [
        "-c",
        "import io,sys,zipfile;z=zipfile.ZipFile(io.BytesIO(sys.stdin.buffer.read()));assert z.namelist()==['candidate-source.json'] and z.infolist()[0].file_size<16384;sys.stdout.buffer.write(z.read('candidate-source.json'))",
      ],
      { input: archive, maxBuffer: 16384 },
    ),
  );
  const { artifacts } = query(sourceRun + "/artifacts?per_page=100");
  assert.ok(artifacts.some((row) => row.id === item.id && row.digest === item.digest));
  const plugin = validateCandidateSource({ head: env.GITHUB_SHA, run, artifacts, receipt });
  appendFileSync(env.GITHUB_OUTPUT, `plugin=${plugin}\nformat=${format}\n`);
  writeFileSync(`${env.RUNNER_TEMP}/win11-signing-metadata.json`, JSON.stringify(proof));
  console.log("WIN11_SIGNING_METADATA_PASSED");
}
