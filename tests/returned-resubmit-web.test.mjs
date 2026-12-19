import test from "./fixtures/source-test.mjs";
import { returnedResubmitRole } from "./fixtures/returned-resubmit-role.mjs";

for (const [role, returnedStatus] of [
  ["region", 7],
  ["province", 8],
])
  test(
    `returned ${returnedStatus} edits and submits one successor with fixed status`,
    { timeout: 90000 },
    (t) => returnedResubmitRole(t, role, returnedStatus),
  );
