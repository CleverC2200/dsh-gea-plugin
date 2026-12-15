import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { verifyPluginPublication } from "../plugin-publication.mjs";
import { channelUrl, digest, download, inspectChannel } from "./channel.mjs";
import { lanes, planFrom, repository, verifyProof, verifyRun, workflow } from "./plan.mjs";

const gh = (args, input) =>
  execFileSync("gh", args, { input, encoding: "utf8", maxBuffer: 8388608, timeout: 120000 });
const api = (route) => JSON.parse(gh(["api", "--hostname", "github.com", route]));
const [command, root, candidateRun, testRun] = process.argv.slice(2);
assert.ok(
  ["candidate", "test", "authorize-test", "authorize-stable", "readback"].includes(command),
);
const plan = await planFrom(root);
const { inputs, channels, binding, source } = plan;
const main = inputs.sources.find((row) => row.repository === repository).main;
const liveTest = ["test", "authorize-stable", "readback"].includes(command);

async function checkChannels() {
  for (const lane of lanes) {
    const current = await download(channelUrl(lane));
    const published = command === "readback" || (lane === "test" && liveTest);
    assert.equal(
      digest(current),
      published ? inputs[lane].sha256 : inputs[lane].before,
      "CHANNEL_MOVED " + lane,
    );
  }
}

async function checkSources() {
  const actual = await verifyPluginPublication({ channel: "stable", sources: inputs.sources });
  assert.deepEqual(actual, inputs.sources, "SOURCE_MAIN_MOVED");
  for (const { repository: repo, head, name } of actual) {
    const path = "repos/" + repo;
    const version = packages.stable.find((p) => p.name === name).version;
    assert.match(version, /^[a-zA-Z0-9.+-]+$/);
    assert.equal(api(path + "/commits/v" + version).sha, head, "TAG_MOVED " + repo);
    requireQuality(repo, head);
    if (repo === repository && main !== head) requireQuality(repo, main);
  }
}

function requireQuality(repo, head) {
  const path = "repos/" + repo;
  const runs = api(
    path + "/actions/workflows/source-quality.yml/runs?event=push&branch=main&head_sha=" + head,
  ).workflow_runs;
  const run = runs[0];
  assert.ok(
    run &&
      run.head_sha === head &&
      run.head_repository.full_name === repo &&
      run.conclusion === "success" &&
      run.status === "completed",
    "MAIN_CI_REQUIRED " + repo,
  );
  const { jobs } = api(path + "/actions/runs/" + run.id + "/jobs?per_page=100");
  assert.ok(
    jobs.some((job) => job.name === "candidate-quality" && job.conclusion === "success"),
    "QUALITY_REQUIRED " + repo,
  );
}

async function verifyNative(id, lane) {
  assert.match(id ?? "", /^[1-9][0-9]*$/);
  const run = api("repos/" + repository + "/actions/runs/" + id);
  verifyRun(run, main, lane, binding);
  const directory = await mkdtemp(join(tmpdir(), "promotion-"));
  try {
    for (const [runner, os] of [
      ["macos-15", "darwin"],
      ["windows-2025", "win32"],
    ]) {
      const dir = join(directory, os);
      gh([
        "run",
        "download",
        id,
        "-R",
        repository,
        "-n",
        "native-" + lane + "-" + run.run_attempt + "-" + runner,
        "-D",
        dir,
      ]);
      const proof = JSON.parse(await readFile(join(dir, "proof.json")));
      verifyProof(proof, run, plan, lane, os, packages[lane]);
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
  return run;
}

await checkChannels();
const packages = {};
for (const lane of lanes) packages[lane] = await inspectChannel(channels[lane].envelope, lane);
if (command === "readback") {
  console.log(JSON.stringify({ binding, packages }));
} else {
  if (command !== "candidate") {
    const first = await verifyNative(candidateRun, "stable");
    if (command === "authorize-stable") {
      const second = await verifyNative(testRun, "test");
      assert.ok(
        Date.parse(first.updated_at) <= Date.parse(second.run_started_at),
        "TEST_ORDER_INVALID",
      );
    }
  }
  await checkSources();
  await checkChannels();
  if (command.startsWith("authorize-")) {
    const lane = command.slice("authorize-".length);
    console.log(
      JSON.stringify({
        lane,
        binding,
        inputs,
        envelope: channels[lane].envelope.toString("base64"),
      }),
    );
  } else {
    const lane = command === "candidate" ? "stable" : "test";
    const envelope = channels[lane].envelope.toString("base64");
    console.log(
      gh(
        ["workflow", "run", workflow, "-R", repository, "--ref", "main", "--json"],
        JSON.stringify({ lane, binding, source, envelope }),
      ),
    );
    console.log("Promotion", lane, binding);
  }
}
