import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
test("APS trusted policy enables exactly the approved four Skills without changing Consumers", async () => {
  const policy = JSON.parse(
    await readFile(new URL("../presets/execution-policy.json", import.meta.url), "utf8"),
  );
  const aps = policy.profiles["gea-html-inventory-apsplan"];
  assert.deepEqual(aps.skills, [
    "plan-operations-weekly-report",
    "plan-operations-daily-report",
    "answer-visualization",
    "order-satisfaction-analysis",
  ]);
  assert.equal(aps.consumerCode, "aps");
  assert.deepEqual(aps.crossConsumers, ["sales_forecast"]);
});

test("only APS profiles with the daily skill can use the daily tool", async () => {
  const { allowedTools, PROFILES } = await import("../src/host/prompt-policy.ts");
  const aps = PROFILES["gea-html-inventory-apsplan"];
  const enabled = (profile) => allowedTools(profile).has("plan_daily_report");
  assert.equal(enabled(aps), true);
  assert.equal(enabled({ ...aps, skills: [] }), false);
  assert.equal(enabled({ ...aps, consumerCode: "order" }), false);
});

test("only the APS workbench preset admits the session-bound warning reader", async () => {
  const { allowedTools, PROFILES } = await import("../src/host/prompt-policy.ts");
  assert.deepEqual(
    Object.keys(PROFILES).filter((k) => allowedTools(PROFILES[k]).has("gea_warning_read")),
    ["gea-html-inventory-apsplan"],
  );
});
