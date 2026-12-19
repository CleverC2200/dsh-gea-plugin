import assert from "node:assert/strict";
import { expect } from "@playwright/test";
import {
  fixture,
  PLAN_A,
  captureEvidence,
  selectPlan,
  editReturnedQuantity,
} from "./returned-review.mjs";

export async function returnedResubmitRole(t, role, returnedStatus) {
  const { frame, page, app, submitted, approved, state } = await fixture(t, {
    role,
    returnedStatus,
    customerCanEdit: role === "customer",
    shortened: returnedStatus === 7,
    sameIdPeriod: returnedStatus === 7,
  });
  if (returnedStatus === 7) {
    const periods = await app.rpc("workbench/query", {
      kind: "periods",
      query: {},
    });
    assert.deepEqual(
      periods.value.records.map((period) => period.planTypeCode),
      ["DC", "Y"],
    );
  }
  await selectPlan(frame);
  const edit = frame.getByRole("button", {
    name: "修改后提交",
    exact: true,
  });
  await expect(edit).toBeEnabled();
  if (returnedStatus === 7) await captureEvidence(page, app, "returned-entry");
  await editReturnedQuantity(frame, "3.000");
  await edit.click();
  const dialog = frame.getByRole("dialog", {
    name: "确认修改并重提",
    exact: true,
  });
  await expect(dialog.getByRole("spinbutton")).toHaveCount(0);
  await expect(dialog).toContainText("37.02");
  if (returnedStatus === 7) await captureEvidence(page, app, "inheritance-confirmation");
  await expect(dialog.locator("label.arco-checkbox")).toHaveCount(0);
  await expect(dialog.getByRole("button", { name: "确认重提", exact: true })).toBeEnabled();
  await dialog.getByRole("button", { name: "确认重提", exact: true }).evaluate((button) => {
    button.click();
    button.click();
  });
  await expect(dialog).toContainText("提交成功");
  assert.equal(submitted.length, 1);
  assert.equal(submitted[0].body.status, returnedStatus - 5);
  assert.equal(submitted[0].body.items[0].qty, "3.000");
  assert.equal(state.get(PLAN_A).seq, 2);
  assert.equal(
    state.get(PLAN_A).nextActor,
    { 6: "region", 7: "area", 8: "area", 9: "category" }[returnedStatus],
  );
  assert.deepEqual(approved, []);
}
