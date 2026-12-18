import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
export function processSummary(result) {
  const signal = [null, "SIGABRT", "SIGSEGV", "SIGKILL", "SIGTERM", "SIGINT"].includes(
    result.signal ?? null,
  )
    ? (result.signal ?? null)
    : "other";
  const errorCode = ["ENOENT", "EACCES", "EAGAIN", "ENOMEM", "ETIMEDOUT"].includes(
    result.error?.code,
  )
    ? result.error.code
    : result.error
      ? "other"
      : null;
  const text = String(result.stderr ?? "");
  const stderrClass = !text
    ? "none"
    : /ICU package|globalization/i.test(text)
      ? "globalization"
      : /hostfxr|hostpolicy|coreclr|failed to load.*runtime/i.test(text)
        ? "runtime-loader"
        : /out of memory/i.test(text)
          ? "memory"
          : "other";
  return JSON.stringify({
    status: Number.isInteger(result.status) ? result.status : null,
    signal,
    errorCode,
    stderrClass,
  });
}
export function requirePowerShell(
  spawn = spawnSync,
  env = process.env,
  platform = process.platform,
) {
  assert.ok(env.GEA_TEST_PWSH_REQUIRED === "true", "PWSH_RUNTIME_REQUIRED");
  if (env.GITHUB_ACTIONS === "true")
    assert.equal(platform, "win32", "PWSH_RUNTIME_WINDOWS_REQUIRED");
  assert.ok(env.GEA_TEST_PWSH, "PWSH_RUNTIME_PATH_REQUIRED");
  const probe =
    "$tokens=$null;$errors=$null;[void][Management.Automation.Language.Parser]::ParseInput('1',[ref]$tokens,[ref]$errors);Add-Type 'public class GeaRuntimeProbe {}';if($errors.Count){exit 2};[Console]::Out.WriteLine('GEA_PWSH_RUNTIME_READY')";
  const result = spawn(env.GEA_TEST_PWSH, ["-NoProfile", "-NonInteractive", "-Command", probe], {
    encoding: "utf8",
    timeout: 15000,
  });
  assert.ok(
    !result.error &&
      result.status === 0 &&
      result.signal === null &&
      result.stdout?.trim() === "GEA_PWSH_RUNTIME_READY" &&
      !result.stderr,
    "PWSH_RUNTIME_UNAVAILABLE " + processSummary(result),
  );
  return env.GEA_TEST_PWSH;
}
