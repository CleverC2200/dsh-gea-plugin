import test from "./fixtures/source-test.mjs";
import assert from "node:assert/strict";
import { expect } from "@playwright/test";
import { fixture, PLAN_A, PLAN_C } from "./fixtures/returned-review.mjs";

test(
  "returned and pending plans can be rejected together, each from its own status",
  { timeout: 90000 },
  async (t) => {
    const { frame, rejected } = await fixture(t);
    const rowBox = (name) =>
      frame.locator("tbody tr").filter({ hasText: name }).first().locator("label.arco-checkbox");
    await rowBox("乌鲁木齐退回区域").click();
    await rowBox("沈阳待审批").click();
    await frame.getByRole("button", { name: "退回", exact: true }).click();
    const dialog = frame.getByTestId("regional-approval-batch-action-dialog");
    await expect(dialog).toBeVisible();
    await expect(dialog).toContainText("退回版本继续逐级退回");
    await expect(dialog).toContainText("正常审批退回");
    await dialog.getByRole("textbox", { name: "批量审批备注" }).fill("继续退回客户核对");
    await expect(dialog.locator("label.arco-checkbox")).toHaveCount(0);
    await frame.getByRole("button", { name: "确认批量退回", exact: true }).click();
    const result = frame.getByTestId("regional-approval-batch-result");
    await expect(result).toContainText("成功 2 笔", { timeout: 30000 });
    await expect(result.getByRole("listitem")).toHaveCount(2);
    assert.deepEqual(rejected.map(({ planId }) => planId).sort(), [PLAN_A, PLAN_C]);
    assert.deepEqual(rejected.map(({ body }) => body.expectedStatus).sort(), [1, 7]);
    assert.ok(
      rejected.every(({ body }) => body.action === "REJECT" && body.remark === "继续退回客户核对"),
    );
  },
);
