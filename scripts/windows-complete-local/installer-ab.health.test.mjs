import assert from "node:assert/strict";
import test from "node:test";
import { ready } from "./installer-ab.health.mjs";

const checked = Array.from({ length: 12 }, (_, i) => ({
  run: "99",
  sha: "abc",
  index: i,
  boot: 12,
  worker: 24,
  defense: i > 0,
  guardVersion: i > 0 ? "14.0.1.1410" : "",
  probes: 3,
  storage: true,
  https: true,
  uptime: 200000 + 30000 * i,
  drivers: i > 0 ? ["360FsFlt", "360AntiHacker", "360Sensor"] : [],
  resets: 0,
}));
test("a single ready signal and a missing minute never qualify a runner", () => {
  assert.equal(ready(checked.slice(0, 2), "99", "abc"), false);
  assert.equal(
    ready(
      checked.filter((_, i) => i !== 4),
      "99",
      "abc",
    ),
    false,
  );
});
test("stable active defense with verified local IO and connectivity can qualify only its own boot", () => {
  assert.equal(ready(checked, "99", "abc"), true);
  for (const edit of [
    { defense: false },
    { storage: false },
    { resets: 1 },
    { https: false },
    { worker: 25 },
    { boot: 44 },
    { sha: "old" },
    { run: "98" },
    { drivers: [] },
    { uptime: 0 },
  ]) {
    const samples = structuredClone(checked);
    Object.assign(samples[10], edit);
    assert.equal(ready(samples, "99", "abc"), false);
  }
});
