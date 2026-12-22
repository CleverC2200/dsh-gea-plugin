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

export function extractPowerShellCommand(source, marker) {
  const lines = source.split(/\r?\n/).filter((line) => line.includes(marker));
  assert.equal(lines.length, 1, "PWSH_COMMAND_BOUNDARY_REQUIRED");
  const line = lines[0],
    start = line.indexOf(' -Command "');
  assert.ok(start >= 0 && line.endsWith('"'), "PWSH_COMMAND_BOUNDARY_REQUIRED");
  return line.slice(start + 11, -1);
}
export function parserCommand() {
  return "$tokens=$null;$errors=$null;[void][Management.Automation.Language.Parser]::ParseInput([Console]::In.ReadToEnd(),[ref]$tokens,[ref]$errors);$r=[ordered]@{count=[int]$errors.Count;kind='none';startLine=0;startColumn=0;endLine=0;endColumn=0};if($errors.Count){$e=$errors[0];$r.kind='other';if($e.ErrorId-in @('TerminatorExpectedAtEndOfString','UnexpectedToken','MissingEndCurlyBrace','MissingEndParenthesisInExpression','MissingEndSquareBracket','InvalidVariableReferenceWithDrive')){$r.kind=$e.ErrorId};$r.startLine=[int]$e.Extent.StartLineNumber;$r.startColumn=[int]$e.Extent.StartColumnNumber;$r.endLine=[int]$e.Extent.EndLineNumber;$r.endColumn=[int]$e.Extent.EndColumnNumber};[Console]::Out.WriteLine('GEA_PARSER '+($r|ConvertTo-Json -Compress));if($errors.Count){exit 1}";
}
export function parserSummary(result) {
  let parser = null;
  try {
    const line = String(result.stdout ?? "").trim();
    if (line.startsWith("GEA_PARSER ")) {
      const value = JSON.parse(line.slice(11));
      if (
        Object.keys(value).sort().join(",") ===
          "count,endColumn,endLine,kind,startColumn,startLine" &&
        [
          "none",
          "other",
          "TerminatorExpectedAtEndOfString",
          "UnexpectedToken",
          "MissingEndCurlyBrace",
          "MissingEndParenthesisInExpression",
          "MissingEndSquareBracket",
          "InvalidVariableReferenceWithDrive",
        ].includes(value.kind) &&
        ["count", "startLine", "startColumn", "endLine", "endColumn"].every(
          (k) =>
            Number.isInteger(value[k]) &&
            value[k] >= 0 &&
            value[k] <= (k === "count" ? 128 : 32768),
        )
      )
        parser = value;
    }
  } catch {}
  return JSON.stringify({ process: JSON.parse(processSummary(result)), parser });
}
export function deploymentSummary(mode, receipt, result) {
  const reasons = [
    "context-invalid",
    "target-exists",
    "source-invalid",
    "copy-blocked",
    "integrity-mismatch",
    "metadata-mismatch",
    "signature-unconfirmed",
    "deployed",
  ];
  const signatures = [
    "Valid",
    "UnknownError",
    "NotSigned",
    "HashMismatch",
    "NotTrusted",
    "NotSupportedFileFormat",
    "Incompatible",
  ];
  const summary = {
    case: [
      "passed",
      "readonly",
      "unicode",
      "existing",
      "tampered",
      "signature",
      "denied",
      "marker",
    ].includes(mode)
      ? mode
      : "other",
    status: ["passed", "blocked"].includes(receipt.status) ? receipt.status : "other",
    reason: reasons.includes(receipt.reason) ? receipt.reason : "other",
    stage:
      {
        "context-invalid": "preflight",
        "target-exists": "target",
        "source-invalid": "source",
        "copy-blocked": "copy",
        "integrity-mismatch": "integrity",
        "metadata-mismatch": "metadata",
        "signature-unconfirmed": "signature",
        deployed: "complete",
      }[receipt.reason] ?? "other",
    filesCount:
      Number.isInteger(receipt.filesCount) &&
      receipt.filesCount >= 0 &&
      receipt.filesCount <= 100000
        ? receipt.filesCount
        : null,
    process: JSON.parse(processSummary(result)),
  };
  for (const key of [
    "sourceVerified",
    "destinationVerified",
    "readOnlyPreserved",
    "sourceMarkersPreserved",
  ])
    summary[key] = typeof receipt[key] === "boolean" ? receipt[key] : null;
  summary.signatures = Object.fromEntries(
    ["exe", "manifest", "assembly", "types"].map((key) => [
      key,
      signatures.includes(receipt.signatures?.[key]) ? receipt.signatures[key] : "other",
    ]),
  );
  return JSON.stringify(summary);
}
