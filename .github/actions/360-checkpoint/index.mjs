import { DefaultArtifactClient } from "@actions/artifact";
import { spawn } from "node:child_process";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import {
  observeProbe,
  probeEnvironment,
} from "../../../scripts/windows-complete-local/360-checkpoint.mjs";

const env = process.env;
const group = env.GEA_SIGNED_GROUP;
const control = env.GEA_GUARD_ONLY === "true";
const baseline = env.GEA_SIGNED_BASELINE ?? "";
const match = /^0\.2\.0-rc\.2\.(2026\d{4}\.\d{1,3})$/.exec(baseline);
const id = control
  ? "guard-" + group
  : group === "D"
    ? "D-" + match?.[1]
    : group === "E"
      ? "E-I"
      : group;
if (
  process.platform !== "win32" ||
  env.RUNNER_ENVIRONMENT !== "github-hosted" ||
  env.GITHUB_ACTIONS !== "true" ||
  !/^[a-f0-9]{40}$/.test(env.GITHUB_SHA) ||
  !/^[1-9]\d*$/.test(env.GITHUB_RUN_ID) ||
  !/^[1-9]\d*$/.test(env.GITHUB_RUN_ATTEMPT) ||
  !(control ? /^[AB]$/ : /^[A-H]$/).test(group) ||
  (["D", "E", "G"].includes(group) ? !match : !!baseline) ||
  env.GEA_CASE_ID !== id
)
  throw Error("invalid-probe-context");

const sdk = new DefaultArtifactClient();
const script = join(import.meta.dirname, "../../../scripts/windows-complete-local/360-probe.ps1");
mkdirSync(join(env.RUNNER_TEMP, "gea-checkpoints"));
mkdirSync(join(env.RUNNER_TEMP, "gea-360-evidence"));
const args = ["-NoProfile", "-NonInteractive", "-File", script, "-Checkpoints", "-Group", group];
if (control) args.push("-GuardOnly");
else args.push("-Candidate", "-Qualification", "-Baseline", baseline);
const child = spawn("pwsh", args, { env: probeEnvironment(env), stdio: "ignore" });
if (!(await observeProbe(child, env, sdk))) {
  console.error("Windows probe or checkpoint failed. Inspect the terminal receipt.");
  process.exitCode = 1;
}
