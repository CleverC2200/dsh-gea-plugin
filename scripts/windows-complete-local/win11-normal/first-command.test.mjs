import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { requirePowerShell, processSummary } from "./runtime-process.mjs";
const file = new URL("./normal-launch.cmd", import.meta.url);
test("native launcher captures zero and signed failure codes without normalizing", async () => {
  const source = await readFile(file, "utf8");
  assert.match(
    source,
    /set "GEA_NORMAL_FIRST_EXIT=%ERRORLEVEL%"\r?\nif not "%GEA_NORMAL_FIRST_EXIT%"=="0" exit \/b %GEA_NORMAL_FIRST_EXIT%/,
  );
  assert.doesNotMatch(source, /if errorlevel 1 exit \/b 1/);
  assert.doesNotMatch(
    source,
    /(?:^|\s)-ExecutionPolicy\b|EncodedCommand|Invoke-Expression|Set-ExecutionPolicy|\bIEX\b/i,
  );
  assert.ok(source.split(/\r?\n/).every((line) => line.length < 8191));
});

test("PowerShell runtime admission rejects absent, failed and signalled processes without exposing stderr", () => {
  const env = { GEA_TEST_PWSH_REQUIRED: "true", GEA_TEST_PWSH: "controlled-pwsh" };
  for (const result of [
    { status: null, signal: null, error: { code: "ENOENT" }, stderr: "PRIVATE_PATH" },
    { status: null, signal: "SIGABRT", stderr: "PRIVATE_PATH" },
    { status: 1, signal: null, stderr: "PRIVATE_PATH" },
    { status: 0, signal: null, stdout: "wrong-marker", stderr: "" },
  ]) {
    assert.throws(() => requirePowerShell(() => result, env, "win32"), /PWSH_RUNTIME_/);
    assert.ok(!processSummary(result).includes("PRIVATE_PATH"));
  }
  const result = { status: 0, signal: null, stdout: "GEA_PWSH_RUNTIME_READY\n", stderr: "" };
  assert.equal(
    requirePowerShell(() => result, env, "win32"),
    "controlled-pwsh",
  );
  assert.throws(() => requirePowerShell(() => result, {}, "win32"), /PWSH_RUNTIME_REQUIRED/);
  assert.throws(
    () => requirePowerShell(() => result, { ...env, GITHUB_ACTIONS: "true" }, "linux"),
    /PWSH_RUNTIME_WINDOWS_REQUIRED/,
  );
});

test("PowerShell behavior checks have one mandatory Windows owner and no source-runtime dependency", async () => {
  const runtime = await readFile(new URL("./first-command.runtime.mjs", import.meta.url), "utf8");
  assert.ok(runtime.includes("const pwsh = requirePowerShell()"));
  assert.ok(!runtime.includes("skip: !available"));
  assert.equal((runtime.match(/\bskip:/g) ?? []).length, 1);
  assert.ok(runtime.includes('skip: process.platform !== "win32"'));
  const observer = await readFile(
    new URL("./answer-bootstrap.runtime.mjs", import.meta.url),
    "utf8",
  );
  assert.ok(!observer.includes("skip:"));
  assert.ok(observer.includes("SERIAL_STUB_BOUNDARY_REQUIRED"));
  assert.ok(runtime.includes("SERIAL_STUB_BOUNDARY_REQUIRED"));
  const policy = JSON.parse(
    await readFile(new URL("../../ci-test-policy.json", import.meta.url), "utf8"),
  );
  for (const file of ["first-command.runtime.mjs", "answer-bootstrap.runtime.mjs"])
    assert.ok(
      !Object.hasOwn(
        policy.sourceFixtures,
        "scripts/windows-complete-local/win11-normal/" + file,
      ) && !policy.required.includes("scripts/windows-complete-local/win11-normal/" + file),
    );
});

test("normal ZIP deployment uses one verified protected-directory runtime without policy or permission overrides", async () => {
  const source = await readFile(file, "utf8");
  assert.equal(source.split('"%GEA_WIN11_RUNTIME_EXE%"').length - 1, 3);
  assert.ok(source.includes("GEA_NORMAL_DEPLOY_EXIT=%ERRORLEVEL%"));
  assert.ok(
    source.includes('if not "%GEA_NORMAL_DEPLOY_EXIT%"=="0" exit /b %GEA_NORMAL_DEPLOY_EXIT%'),
  );
  assert.doesNotMatch(
    source,
    /Unblock-File|Set-Acl|icacls|takeown|SetAttributes|PSModulePath\s*=|RunAs|Set-ExecutionPolicy|(?:^|\s)-ExecutionPolicy\b/i,
  );
  assert.ok(source.includes("[IO.File]::Copy($from,$to,$false)"));
  assert.ok(source.includes("-Stream * -ErrorAction Stop"));
  assert.ok(source.includes("[IO.FileAttributes]::ReadOnly"));
  assert.ok(source.includes("[IO.Directory]::Exists($target)"));
  assert.ok(source.includes("GEA_WIN11_DEPLOY "));
  for (const line of source.split(/\r?\n/)) assert.ok(line.length + 520 < 8191);
});
