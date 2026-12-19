import { DefaultArtifactClient } from "@actions/artifact";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { probeEnvironment } from "../../../scripts/windows-complete-local/360-checkpoint.mjs";

const sdk = new DefaultArtifactClient();
const child = spawn(
  "/usr/bin/python3",
  ["scripts/windows-complete-local/win11-normal/observe.py"],
  {
    env: probeEnvironment(process.env),
    stdio: ["ignore", "pipe", "inherit"],
  },
);
const terminal = once(child, "exit");
const dir = process.env.RUNNER_TEMP;
for await (const line of createInterface({ input: child.stdout })) {
  if (!/^publish ([1-9]|1[0-9]|2[0-7])$/.test(line)) continue;
  const seq = line.slice(8);
  const path = join(dir, "point-" + seq + ".json");
  let ack = "failed";
  try {
    const result = await sdk.uploadArtifact(
      "offline-point-" + process.env.GITHUB_RUN_ATTEMPT + "-" + seq,
      [path],
      dir,
      { retentionDays: 5 },
    );
    if (Number.isSafeInteger(result.id) && result.id > 0) ack = String(result.id);
  } catch {
    console.error("Offline checkpoint upload failed", seq);
  }
  writeFileSync(join(dir, "ack-" + seq), ack, { flag: "wx" });
}
const [code] = await terminal;
if (code !== 0) process.exitCode = 1;
