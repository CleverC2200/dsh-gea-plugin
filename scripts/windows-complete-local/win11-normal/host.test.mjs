import test from "node:test";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
test("Win11 host validates isolated admission, media integrity and bound normal receipts", () => {
  for (const name of ["host_test.py", "offline_test.py", "observe_test.py", "snapshot_test.py"])
    execFileSync(
      process.platform === "win32" ? "python" : "python3",
      ["-B", fileURLToPath(new URL("./" + name, import.meta.url))],
      { stdio: "pipe" },
    );
});
