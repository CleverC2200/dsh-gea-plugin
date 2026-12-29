import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { reviewPlan } from "./review-check.mjs";
const fixtures = {
  "scripts/long.test.mjs": { dependencies: false },
  "scripts/review-check.test.mjs": { dependencies: false },
  "tests/integration.test.mjs": { dependencies: true },
};
const plan = (...files) =>
  reviewPlan(files, Object.keys(fixtures).concat("tests/unknown.browser.mjs"), fixtures);
test("review only runs selected, explicitly standalone tests and preserves deferred work", () => {
  const result = plan("docs/intro.md");
  assert.deepEqual(result.fast, ["scripts/review-check.test.mjs"]);
  assert.deepEqual(result.deferred, [
    "scripts/long.test.mjs",
    "tests/integration.test.mjs",
    "tests/unknown.browser.mjs",
  ]);
  assert.deepEqual(reviewPlan([], [], fixtures).fast, []);
});
test("review checks cannot replace the main candidate", () => {
  const source = readFileSync(
    new URL("../.github/workflows/source-quality.yml", import.meta.url),
    "utf8",
  );
  assert.match(source, /branches-ignore: \[review\]/);
  assert.match(source, /^  candidate-quality:/m);
});

test("only isolated review changes may skip company runners", () => {
  assert.equal(plan("docs/setup.md", "src/business-navigation.ts").company, false);
  for (const path of [
    "desktop/company-update.mjs",
    "scripts/windows-complete-local/x.ps1",
    "src/plugin-updates-client.ts",
    "pnpm-lock.yaml",
    ".github/workflows/company-update.yml",
    "src/host.ts",
    "unknown",
    "tests/plugin-update-list.browser.mjs",
  ]) {
    assert.equal(plan("docs/x.md", path).company, true, path);
  }
  assert.equal(plan().company, true);
  const source = readFileSync(
    new URL("../.github/workflows/company-update.yml", import.meta.url),
    "utf8",
  );
  for (const job of ["windows-company-entry", "startup", "legacy-client"]) {
    const condition = source.split("  " + job + ":\n")[1].split("    runs-on:")[0];
    assert.match(condition, /needs: review-fast/);
    assert.match(
      condition,
      /!cancelled\(\).*github.event_name != 'pull_request' .*github.base_ref != 'review' .*needs.review-fast.result != 'success' .*needs.review-fast.outputs.company != 'false'/,
    );
  }
});
