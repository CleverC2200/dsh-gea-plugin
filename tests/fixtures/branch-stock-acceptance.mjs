import assert from "node:assert/strict";

export const branchStockAcceptance = {
  fixedTime: "2026-09-29T12:00:00+08:00",
  plans: [
    { month: "2026-09-01", shipmentQty: 300, transferQty: 0 },
    { month: "2026-10-01", shipmentQty: 300, transferQty: 0 },
  ],
  shippedMonth: "2026-09-01",
};

export function branchStockExpectedText(legacyText) {
  const anchor = "大日期处理\n长沙分仓";
  assert.equal(legacyText.split(anchor).length, 2, "historical refresh anchor must be unique");
  const picker = "长沙分仓\n⌄\n补货周期";
  const pagination = "10 条/页\n20 条/页\n50 条/页\n100 条/页\n上一页\n1 / 1\n下一页";
  assert.equal(legacyText.split(picker).length, 2, "historical picker must be unique");
  assert.ok(legacyText.endsWith(pagination), "historical pagination required");
  return legacyText
    .replace(anchor, "大日期处理\n刷新\n长沙分仓")
    .replace(picker, "长沙分仓\n补货周期")
    .replace("超龄库存量", "超龄(>90天)库存量")
    .replace("滞库风险量", "滞库(≥60天)风险量")
    .replace(pagination, "每页条数\n10 条/页\n上一页\n1\n下一页\n共 1 页");
}
