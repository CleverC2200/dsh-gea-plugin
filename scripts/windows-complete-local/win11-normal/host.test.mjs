import test from "node:test";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
test("Win11 host validates isolated admission, media integrity and bound normal receipts", () => {
  execFileSync(
    process.platform === "win32" ? "python" : "python3",
    [fileURLToPath(new URL("./host_test.py", import.meta.url))],
    { stdio: "pipe" },
  );
});
