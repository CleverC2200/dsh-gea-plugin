import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { companyPackageNames } from "../../src/shared/plugin-release.mjs";
import { decode, digest, refs } from "./channel.mjs";

export const repository = "CleverC2200/dsh-gea-plugin";
export const workflow = "plugin-promotion.yml";
export const lanes = ["stable", "test"];

export function validatePair(stable, test, previous) {
  const staged = new Map(refs(test).map((r) => [r.name, r.sha256]));
  const prior = new Map(refs(previous).map((r) => [r.name, r.sha256]));
  const targets = refs(stable);
  for (const ref of targets) {
    if (companyPackageNames.includes(ref.name) || prior.get(ref.name) !== ref.sha256) {
      assert.equal(staged.get(ref.name), ref.sha256, "TEST_COMBINATION_MISMATCH " + ref.name);
    }
  }
  for (const name of prior.keys())
    assert.ok(
      targets.some((r) => r.name === name),
      "PLUGIN_REMOVAL_REQUIRES_REVIEW " + name,
    );
}

export function verifyBusiness(report, sha) {
  assert.equal(report.status, "passed");
  assert.equal(report.channelSha256, sha);
  assert.ok(report.checks?.length > 0);
  for (const row of report.checks) {
    assert.equal(row.status, "passed");
    assert.ok(row.name.trim());
    assert.match(row.evidenceSha256, /^[a-f0-9]{64}$/);
  }
}

export async function planFrom(root) {
  const file = (path) => readFile(join(root, path));
  const json = async (path) => JSON.parse(await file(path));
  const manifestBytes = await file("delivery/manifest.json");
  const manifest = digest(manifestBytes);
  const { packages } = JSON.parse(manifestBytes);
  const reception = await json("reception-evidence/ACCEPTANCE.json");
  assert.equal(reception.status, "installed-and-host-observed");
  assert.equal(reception.binding.manifestSha256, manifest);
  assert.equal(packages.length, companyPackageNames.length);
  const inputs = { manifest, reception: digest(JSON.stringify(reception)), sources: null };
  const channels = {};
  for (const lane of lanes) {
    const prefix = lane + "-channel/";
    const envelope = await file(prefix + "plugin-detail-" + lane + ".json");
    const previous = await file("before-" + lane + ".json");
    const next = decode(envelope, lane);
    const prior = decode(previous, lane);
    assert.equal(next.revision, prior.revision + 1, "CHANNEL_REVISION_CHANGED");
    const receipt = await json(prefix + "receipt.json");
    const check = lane === "test" ? "preflight-test" : "preflight";
    const preflight = await json(check + "-result.json");
    assert.equal(receipt.status, "plugin-channel-prepared");
    assert.equal(receipt.channel, next.channel);
    assert.equal(receipt.previousRevision, prior.revision);
    assert.equal(receipt.revision, next.revision);
    assert.equal(receipt.channelSha256, digest(envelope));
    assert.equal(preflight.status, "release-preflight-passed");
    assert.equal(preflight.channel, next.channel);
    assert.equal(preflight.inputSha256, digest(await file(check + ".json")));
    assert.equal(receipt.preflightInputSha256, preflight.inputSha256);
    assert.equal(receipt.deliveryManifestSha256, manifest);
    assert.equal(preflight.deliveryManifestSha256, manifest);
    assert.deepEqual(preflight.targetCombination, receipt.targetCombination);
    inputs.sources ??= receipt.sources;
    assert.deepEqual(inputs.sources, receipt.sources);
    for (const name of companyPackageNames) {
      const pkg = packages.find((p) => p.name === name);
      const { release } = preflight.targets.find((t) => t.release.name === name);
      const source = receipt.sources.find((s) => s.name === name);
      assert.equal(source.head, pkg.source.head);
      assert.equal(preflight.sources.find((s) => s.name === name).head, source.head);
      assert.equal(release.version, pkg.version);
      assert.equal(release.artifact.sha256, pkg.sha256);
      assert.equal(
        refs(next).find((r) => r.name === name).sha256,
        digest(JSON.stringify(release, null, 2) + "\n"),
      );
      assert.ok(
        reception.artifacts.some(
          (a) =>
            a.name === name &&
            a.version === pkg.version &&
            a.sha256 === pkg.sha256 &&
            a.byteEqual === true,
        ),
      );
    }
    inputs[lane] = {
      sha256: digest(envelope),
      before: digest(previous),
      preflight: preflight.inputSha256,
    };
    channels[lane] = { envelope, prior, next };
  }
  validatePair(channels.stable.next, channels.test.next, channels.stable.prior);
  const report = await json("business.json");
  verifyBusiness(report, inputs.stable.sha256);
  for (const { evidenceSha256 } of report.checks)
    assert.equal(digest(await file("evidence/" + evidenceSha256)), evidenceSha256);
  inputs.business = digest(JSON.stringify(report));
  const source = inputs.sources.find((s) => s.repository === repository).head;
  return { inputs, channels, source, binding: digest(JSON.stringify(inputs)) };
}

export function verifyRun(run, head, lane, binding) {
  assert.equal(run.head_repository.full_name, repository);
  assert.equal(run.path, ".github/workflows/" + workflow);
  assert.equal(run.event, "workflow_dispatch");
  assert.equal(run.head_branch, "main");
  assert.equal(run.head_sha, head);
  assert.equal(run.display_title, "Promotion " + lane + " " + binding);
  assert.equal(run.status, "completed");
  assert.equal(run.conclusion, "success");
}

export function verifyProof(proof, run, plan, lane, os, packages) {
  assert.equal(proof.run, String(run.id));
  assert.equal(proof.attempt, String(run.run_attempt));
  assert.equal(proof.binding, plan.binding);
  assert.equal(proof.head, plan.source);
  assert.equal(proof.os, os);
  assert.equal(proof.lane, lane);
  assert.equal(proof.channelSha256, plan.inputs[lane].sha256);
  assert.deepEqual(proof.packages, packages);
  assert.ok(proof.id && proof.id === proof.verified);
  assert.equal(proof.stage, "completed");
  assert.equal(proof.screen, true);
  assert.equal(proof.retained, true);
  assert.equal(proof.shell, "dsh-app://app");
  assert.equal(proof.proofs.length, new Set(proof.proofs.map(([host]) => host.name)).size);
  for (const [host, client] of proof.proofs) {
    assert.deepEqual(host, client);
    assert.equal(host.version, packages.find((p) => p.name === host.name).version);
  }
  for (const { name, version } of packages) {
    assert.equal(
      proof.targets[name] ?? proof.before.find((row) => row.name === name)?.version,
      version,
    );
    if (companyPackageNames.includes(name) && proof.targets[name])
      assert.ok(proof.proofs.some(([host]) => host.name === name));
  }
}
