import test from "node:test";
import assert from "node:assert/strict";
import { selectHtmlPlugins, isHtmlPluginRetired } from "../src/html-plugin-selection.ts";

const legacy = ["inventory-apsboard", "inventory-apsdemand", "inventory-apsdelivery"].map((id) => ({
  id,
}));
const unified = { id: "inventory-apsplan", replaces: legacy.map((item) => item.id) };
test("APS upgrade registers one plugin while preserving unrelated plugins in either installation order", () => {
  const inventory = { id: "inventory-aqkc" };
  for (const plugins of [
    [unified, ...legacy, inventory],
    [...legacy, unified, inventory],
  ]) {
    assert.deepEqual(selectHtmlPlugins(plugins), [unified, inventory]);
  }
});
test("legacy installations remain available until the consolidated plugin is installed", () => {
  const plugins = [{ id: "inventory-apsplan" }, ...legacy];
  assert.deepEqual(selectHtmlPlugins(plugins), plugins);
});
test("replacement declarations cannot suppress unrelated plugins", () => {
  const inventory = { id: "inventory-aqkc" };
  assert.equal(selectHtmlPlugins([{ ...unified, replaces: [inventory.id] }, inventory]).length, 2);
});

import {
  BUSINESS_MENU_PRESET,
  GEA_SHELL_PANELS,
  businessMenuLabel,
  isGeaBusinessPanel,
  resolveBusinessMenu,
} from "../src/business-navigation.ts";

test("外壳自己接管右栏的页面都算业务页（漏一个就退回原生落地页样式）", () => {
  for (const item of BUSINESS_MENU_PRESET.flatMap((group) => group.items))
    if (!item.id.startsWith("inventory-") && !item.title.includes("待设计"))
      assert.equal(isGeaBusinessPanel(item.id, []), true, `${item.title} 要按业务页布局`);
  assert.deepEqual(GEA_SHELL_PANELS, [
    "gea-proof",
    "gea-regional-plan",
    "plan-region-category",
    "plan-category-production",
    "gea-inbox",
  ]);

  assert.equal(isGeaBusinessPanel("inventory-qll", []), false);
  assert.equal(
    isGeaBusinessPanel("inventory-qll", [
      { options: { key: "inventory-qll", label: "全链库存工作台" } },
    ]),
    true,
  );
});

test("business menu labels rename inventory pages without republishing plugin bundles", () => {
  assert.equal(businessMenuLabel("inventory-aqkc", "安全库存"), "基地库存");
  assert.equal(businessMenuLabel("inventory-qll", "全链路库存"), "全链库存");
  assert.equal(businessMenuLabel("inventory-fc", "分仓库存"), "分仓库存");
});
const menuOf = (ids) =>
  resolveBusinessMenu(BUSINESS_MENU_PRESET, new Map(ids.map((id) => [id, `${id} 名称`])));
test("MPS keeps its menu title whether or not the page is installed", () => {
  const id = "plan-category-production";
  for (const installed of [true, false]) {
    const entries = menuOf(installed ? [id] : []).flatMap((group) => group.entries);
    assert.deepEqual(
      entries.find((entry) => entry.id === id),
      {
        id,
        title: "主生产计划(MPS)",
        disabled: !installed,
      },
    );
  }
});
test("left menu follows the fixed prototype directory and disables unavailable pages", () => {
  const groups = menuOf([
    "gea-proof",
    "gea-regional-plan",
    "inventory-apsplan",
    "inventory-qll",
    "inventory-aqkc",
    "inventory-fc",
    "inventory-dealer",
    "inventory-customer",
    "inventory-personal",
  ]);
  assert.deepEqual(
    groups.map((group) => [group.key, group.title]),
    [
      ["supply", "产销协同"],
      ["plan", "计划管理"],
      ["inventory", "库存管理"],
      ["orders", "订单管理"],
      ["prototypes", "原型演示"],
    ],
  );
  assert.equal(groups[0].flat, false);
  assert.deepEqual(
    groups[0].entries.map((entry) => entry.id),
    ["inventory-apsplan"],
  );
  assert.deepEqual(
    groups[1].entries.map((entry) => entry.id),
    [
      "plan-region-category",
      "gea-proof",
      "gea-regional-plan",
      "plan-category-production",
      "plan-capacity-assessment",
    ],
  );
  assert.deepEqual(
    groups[2].entries.map((entry) => entry.id),
    ["inventory-qll", "inventory-aqkc", "inventory-fc", "inventory-customer"],
  );
  assert.equal(groups[2].entries[0].title, "全链库存工作台");
  assert.equal(groups[2].entries[0].disabled, false);
  assert.equal(groups[1].entries[0].disabled, true);
  assert.equal(groups[1].entries[1].disabled, false);
});
test("requested preview pages remain visible while retired modules stay hidden", () => {
  const groups = menuOf([
    "inventory-orderworkbench",
    "inventory-orderfulfillment",
    "inventory-customer",
    "inventory-personal",
  ]);
  assert.deepEqual(
    groups.find((group) => group.key === "orders")?.entries.map((entry) => entry.title),
    ["订单工作台", "订单履约(开发中)"],
  );
  const entries = groups.flatMap((group) => group.entries);
  assert.equal(
    entries.some((entry) => entry.id === "inventory-orderworkbench"),
    true,
  );
  for (const id of [
    "inventory-orderworkbench",
    "inventory-orderfulfillment",
    "inventory-customer",
  ]) {
    assert.equal(entries.find((entry) => entry.id === id)?.disabled, false);
  }
  assert.equal(
    entries.some((entry) => entry.id === "inventory-personal"),
    false,
  );
});

test("development pages remain registered with shipped preset configuration", async () => {
  const { readFile } = await import("node:fs/promises");
  const config = JSON.parse(
    await readFile(new URL("../presets/agent-presets.json", import.meta.url), "utf8"),
  );
  for (const id of [
    "inventory-apsplan",
    "inventory-dms",
    "inventory-customer",
    "inventory-orderworkbench",
    "inventory-orderfulfillment",
    "plan-regional",
    "category-plan",
    "inventory-mps",
    "inventory-qll",
    "inventory-dealer",
  ]) {
    assert.equal(isHtmlPluginRetired(id, true, config.hidden), false);
    assert.equal(isHtmlPluginRetired(id, true, [id]), true);
  }
  assert.equal(isHtmlPluginRetired("inventory-personal", true, config.hidden), true);
  assert.equal(isHtmlPluginRetired("inventory-personal", true, []), false);
  assert.equal(isHtmlPluginRetired("inventory-other", true, []), true);
  assert.equal(isHtmlPluginRetired("inventory-qll", false, config.hidden), false);
});

test("order workbench remains available for mock and non-mock packages", () => {
  for (const mock of [true, false])
    assert.equal(isHtmlPluginRetired("inventory-orderworkbench", mock, []), false);
});
