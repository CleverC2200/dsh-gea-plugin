import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

test("only the signing run can restore the complete authenticated installer archive", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "gea-transfer-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const env = {
    RUNNER_TEMP: dir,
    GITHUB_SHA: "a".repeat(40),
    GITHUB_RUN_ID: "31",
    GEA_TRANSFER_KEY: randomBytes(32).toString("hex"),
  };
  const archive = join(dir, "gea-updates.tar");
  const encrypted = join(dir, "gea-updates.enc");
  const original = randomBytes(262144);
  const invoke = (mode, overrides = {}) => {
    const run = spawnSync(process.execPath, [join(import.meta.dirname, "360-transfer.mjs"), mode], {
      env: { ...env, ...overrides },
      encoding: "utf8",
    });
    assert.ok(!(run.stdout + run.stderr).includes(env.GEA_TRANSFER_KEY));
    return run.status;
  };
  writeFileSync(archive, original);
  assert.notEqual(invoke("seal", { GITHUB_SHA: "main" }), 0);
  assert.equal(invoke("seal"), 0);
  assert.ok(!existsSync(archive));
  const bytes = readFileSync(encrypted);
  assert.ok(!bytes.includes(original.subarray(0, 32)));
  for (const mismatch of [
    { GITHUB_RUN_ID: "32" },
    { GITHUB_SHA: "b".repeat(40) },
    { GEA_TRANSFER_KEY: randomBytes(32).toString("hex") },
  ]) {
    assert.notEqual(invoke("open", mismatch), 0);
    assert.ok(!existsSync(archive));
  }
  const corrupt = Buffer.from(bytes);
  corrupt[100] ^= 1;
  for (const invalid of [corrupt, bytes.subarray(0, 20)]) {
    writeFileSync(encrypted, invalid);
    assert.notEqual(invoke("open"), 0);
    assert.ok(!existsSync(archive));
  }
  writeFileSync(encrypted, bytes);
  assert.equal(invoke("open"), 0);
  assert.deepEqual(readFileSync(archive), original);
});
