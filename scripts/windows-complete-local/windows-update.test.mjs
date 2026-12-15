import assert from "node:assert/strict";
import test from "node:test";
import { candidateSequence, verifyCandidatePair } from "./windows-update.mjs";

const initial = "0.2.0-rc.2.20261215.901";
const next = "0.2.0-rc.2.20261215.902";
test("a production build emits only its requested version, qualification adds one later version", () => {
  assert.deepEqual(candidateSequence(initial), [initial]);
  assert.deepEqual(candidateSequence(initial, next), [initial, next]);
  for (const invalid of [initial, "0.2.0-rc.2.20261214.999", "invalid"])
    assert.throws(() => candidateSequence(initial, invalid));
});

test("require each candidate to have its own verified inputs and first install", () => {
  const build = (version) => ({
    version,
    source: "a".repeat(40),
    run: "71",
    signed: true,
    inputSha256: version === initial ? "7".repeat(64) : "8".repeat(64),
    phases: ["package-windows", "smoke-windows", "isolated-first-install", "package-msi-update"],
    sha256: version === initial ? "b".repeat(64) : "c".repeat(64),
  });
  const pair = [build(initial), build(next)];
  verifyCandidatePair(pair);
  for (const change of [
    { inputSha256: pair[0].inputSha256 },
    { phases: ["package-windows"] },
    { source: "d".repeat(40) },
    { signed: false },
    { sha256: pair[0].sha256 },
  ])
    assert.throws(() => verifyCandidatePair([pair[0], { ...pair[1], ...change }]));
});
