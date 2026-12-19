import test from "./fixtures/source-test.mjs";
import { verifyBranchStockState } from "./fixtures/branch-stock-state.mjs";

for (const mode of ["empty", "empty-error", "missing"]) {
  test(
    "branch page distinguishes " + mode + " data",
    { skip: process.env.GEA_TEST_SOURCE_CORE !== "1", timeout: 90000 },
    (t) => verifyBranchStockState(t, mode),
  );
}
