import test from "./fixtures/source-test.mjs";
import assert from "node:assert/strict";
import { expect } from "@playwright/test";
import { fixture, PLAN_A } from "./fixtures/returned-review.mjs";

test(
  "a returned regional plan can be rejected again to the customer",
  { timeout: 90000 },
  async (t) => {
    const { frame, rejected } = await fixture(t);
    await frame
      .locator("tbody tr")
      .filter({ hasText: "乌鲁木齐退回区域" })
      .first()
      .locator("label.arco-checkbox")
      .click();
    await frame.getByRole("button", { name: "退回", exact: true }).click();
    const dialog = frame.getByRole("dialog", { name: "退回", exact: true });
    await dialog.getByRole("textbox", { name: "退回原因（必填）" }).fill("继续退回客户核对");
    await dialog.getByRole("button", { name: "确认退回", exact: true }).click();
    await expect.poll(() => rejected.length, { timeout: 15000 }).toBe(1);
    assert.equal(rejected[0].planId, PLAN_A);
    assert.equal(rejected[0].body.expectedStatus, 7);
  },
);
