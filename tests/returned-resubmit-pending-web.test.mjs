import test from "./fixtures/source-test.mjs";
import assert from "node:assert/strict";
import { expect } from "@playwright/test";
import { fixture, selectPlan } from "./fixtures/returned-review.mjs";

test(
  "normal pending records retain batch approval without submission",
  { timeout: 90000 },
  async (t) => {
    const { frame, approved, submitted } = await fixture(t, {
      normalBatch: true,
    });
    await selectPlan(frame, "济南退回区域");
    await selectPlan(frame, "沈阳待审批");
    await frame.getByRole("button", { name: "通过", exact: true }).click();
    const dialog = frame.getByRole("dialog");
    await expect(dialog.locator("label.arco-checkbox")).toHaveCount(0);
    await dialog.getByRole("button", { name: "确认提交", exact: true }).click();
    await expect(dialog).toContainText("成功 2 笔", {
      timeout: 30000,
    });
    assert.equal(approved.length, 2);
    assert.equal(submitted.length, 0);
  },
);
