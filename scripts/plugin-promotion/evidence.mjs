import assert from "node:assert/strict";

export function installationTargets(id, operation, managed) {
  if (managed) {
    assert.equal(managed.id, id);
    assert.ok(managed.bundles.length);
    return Object.fromEntries(managed.bundles.map(({ name, version }) => [name, version]));
  }
  assert.equal(operation.id, id);
  assert.equal(operation.stage, "pending-restart");
  return Object.fromEntries([
    ...(operation.targets ?? [operation]).map((t) => [t.packageName, t.targetVersion]),
    ...(operation.managedTargets ?? []).map((t) => [t.name, t.version]),
  ]);
}

export function loadedProofs(operation) {
  assert.equal(operation.stage, "completed");
  const targets = operation.targets ?? [operation];
  const proofs = operation.completionProofs ?? [operation.completionProof];
  assert.equal(proofs.length, targets.length);
  return proofs.map(({ host, client }, index) => {
    const { packageName, targetVersion } = targets[index];
    for (const { stamp } of [host, client]) {
      assert.equal(stamp.name, packageName);
      assert.equal(stamp.version, targetVersion);
    }
    return [host.stamp, client.stamp];
  });
}
