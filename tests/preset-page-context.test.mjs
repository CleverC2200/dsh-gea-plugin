import test from "node:test";
import assert from "node:assert/strict";
import { surfacePromptLine } from "../src/host/workbench-surface.ts";
import { profileFor, allowedTools, TOOL_DESCRIPTIONS } from "../src/host/prompt-policy.ts";

test("scope queries do not require a bound page; page references cannot fabricate a page", () => {
  const main = surfacePromptLine(undefined);
  assert.match(main, /未绑定/);
  assert.match(main, /不空读页面/);
  assert.match(main, /query_business_data/);
  const profile = profileFor("gea-readonly");
  assert.ok(allowedTools(profile).has("gea_sales_plan_read"));
  assert.ok(allowedTools(profile).has("gea_visible_workbench_context"));
  assert.ok(!allowedTools(profile).has("gea_page"));
  const html = allowedTools(profile, "gea_page");
  assert.ok(html.has("gea_page"));
  assert.ok(html.has("gea_plugin_page_apply"));
  assert.ok(!html.has("gea_workbench_apply"));
});
test("page context keeps a narrow focus and does not claim complete scope", async () => {
  assert.match(TOOL_DESCRIPTIONS.gea_visible_workbench_context, /focus/);
  assert.match(TOOL_DESCRIPTIONS.gea_visible_workbench_context, /不是全量/);
});
test("ordinary statistics do not mandate a Skill and generic sessions have no business profile", async () => {
  const core = allowedTools(profileFor("gea-readonly"));
  assert.ok(core.has("skill"));
  assert.ok(core.has("gea_capabilities"));
  assert.ok(!core.has("subagents_run"));
  assert.equal(profileFor("auto-negotiation"), undefined);
});

test("a Native page shares the snapshot reader but not the HTML action bridge", () => {
  const native = allowedTools(profileFor("gea-readonly"), "gea_workbench_apply");
  assert.ok(native.has("gea_workbench_apply"));
  assert.ok(native.has("gea_visible_workbench_context"));
  assert.ok(native.has("gea_page"));
  assert.match(TOOL_DESCRIPTIONS.gea_page, /action=snapshot/);
  assert.match(TOOL_DESCRIPTIONS.gea_page, /当前行数和分页总数.*按名称选表号/);
  assert.ok(!native.has("gea_plugin_page_apply"));
});
