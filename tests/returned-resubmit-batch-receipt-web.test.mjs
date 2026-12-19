import test from "./fixtures/source-test.mjs";
import assert from "node:assert/strict";
import { expect } from "@playwright/test";
import {
  fixture,
  pendingResultButton,
  PLAN_A,
  PLAN_C,
  selectPlan,
} from "./fixtures/returned-review.mjs";

test(
  "mixed batch preserves approval success when returned submission is refused",
  { timeout: 90000 },
  async (t) => {
    const { frame, submitted, approved } = await fixture(t, {
      denySubmit: true,
    });
    await selectPlan(frame);
    await selectPlan(frame, "沈阳待审批");
    await frame.getByRole("button", { name: "提交所选", exact: true }).click();
    const dialog = frame.getByRole("dialog");
    await dialog.getByRole("button", { name: "确认提交", exact: true }).click();
    await expect(dialog).toContainText("成功 1 笔", { timeout: 30000 });
    await expect(dialog).toContainText("提报窗口已关闭，请联系业务管理员");
    assert.equal(submitted.length, 1);
    assert.deepEqual(
      approved.map(({ planId }) => planId),
      [PLAN_C],
    );
  },
);

test(
  "mixed batch keeps successful receipt and refreshes without another submission",
  { timeout: 90000 },
  async (t) => {
    const { frame, submitted, approved, allowReadback } = await fixture(t, {
      readbackFailure: true,
    });
    await selectPlan(frame);
    await selectPlan(frame, "沈阳待审批");
    await frame.getByRole("button", { name: "提交所选", exact: true }).click();
    const dialog = frame.getByRole("dialog");
    await dialog.getByRole("button", { name: "确认提交", exact: true }).click();
    await expect(dialog).toContainText("尚未查到能确认本次提交结果的记录");
    await expect.poll(() => approved.length).toBe(1);
    await dialog.getByRole("button", { name: "关闭", exact: true }).click();
    await expect(dialog).not.toBeVisible();
    await pendingResultButton(frame).click();
    await expect(dialog.getByRole("button", { name: "核对提交结果", exact: true })).toBeEnabled();
    allowReadback();
    await dialog.getByRole("button", { name: "核对提交结果", exact: true }).click();
    await expect(dialog).toContainText("成功 2 笔", { timeout: 30000 });
    assert.equal(submitted.length, 1);
    assert.equal(approved.length, 1);
  },
);

test(
  "mixed batch only reads unknown results and never repeats submitted or approved items",
  { timeout: 90000 },
  async (t) => {
    const { frame, submitted, approved, state, allowReadback } = await fixture(t, {
      unknownOnce: true,
    });
    await selectPlan(frame);
    await selectPlan(frame, "沈阳待审批");
    await frame.getByRole("button", { name: "提交所选", exact: true }).click();
    const dialog = frame.getByRole("dialog");
    await dialog.getByRole("button", { name: "确认提交", exact: true }).click();
    await expect(dialog).toContainText("尚未查到能确认本次提交结果的记录");
    await expect.poll(() => approved.length).toBe(1);
    await dialog.getByRole("button", { name: "关闭", exact: true }).click();
    await expect(dialog).not.toBeVisible();
    await pendingResultButton(frame).click();
    await expect(dialog.getByRole("button", { name: "核对提交结果", exact: true })).toBeEnabled();
    allowReadback();
    await dialog.getByRole("button", { name: "核对提交结果", exact: true }).click();
    await expect(dialog).toContainText("成功 2 笔", { timeout: 30000 });
    assert.equal(approved.length, 1);
    assert.equal(submitted.length, 1);
    assert.equal(state.get(PLAN_A).seq, 2);
  },
);
