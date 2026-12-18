import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
const file = new URL("./answer-bootstrap.cmd", import.meta.url);
test("answer bootstrap has a bounded native diagnostic contract and leaves script policy and standard-user gates intact", async () => {
  const source = await readFile(file, "utf8");
  assert.ok(source.endsWith("\n"));
  assert.ok(!source.includes("\r"));
  for (const key of ["HEAD", "RUN", "ATTEMPT", "NONCE", "MEDIA_SHA256"])
    assert.equal(source.split(`@${key}@`).length, 2);
  assert.match(source, /WindowsPowerShell\\v1\.0\\powershell\.exe/);
  assert.doesNotMatch(
    source,
    /Set-ExecutionPolicy|EncodedCommand|Invoke-Expression|\bIEX\b|Set-ItemProperty|reg\.exe|shutdown|Restart-Computer|Stop-Process/i,
  );
  assert.doesNotMatch(source, /(?:^|\s)-ExecutionPolicy\b/i);
  assert.match(source, /GEA_DIAG_/);
  assert.match(source, /BOOT\.CNT/);
  assert.match(source, /RECEIPT\.JSON/);
  assert.match(source, /GEA_WIN11_BOOT /);
  assert.match(source, /gea-win11-bootstrap\/v1/);
  assert.match(source, /GeaSetup/);
  assert.match(source, /IsInRole/);
  assert.match(source, /bootCount-ne 1/);
  assert.match(source, /normal-launch\.cmd/);
  assert.ok(source.split("\n").every((line) => line.length < 8191));
});
test("native bootstrap uses real Windows account and executable path separators", async () => {
  const source = await readFile(file, "utf8");
  const suffix = source.match(/\[Environment\]::MachineName\+'([^']+)'/)?.[1];
  assert.equal(suffix, "\\GeaSetup");
  for (const [name, accepted] of [
    ["GEA-VM\\GeaSetup", true],
    ["gea-vm\\geasetup", true],
    ["GEA-VMGeaSetup", false],
    ["OTHER\\GeaSetup", false],
    ["GEA-VM\\Other", false],
  ]) {
    assert.equal(name.toLowerCase() === `GEA-VM${suffix}`.toLowerCase(), accepted);
  }
  assert.ok(source.includes("Join-Path $media 'pwsh\\pwsh.exe'"));
  assert.ok(source.includes("Join-Path $env:SystemRoot 'System32\\cmd.exe'"));
});

test("native observer streams only fixed first-command data and preserves the process exit", async (t) => {
  const { spawnSync } = await import("node:child_process");
  const { mkdtemp, rm, writeFile } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const pwsh = process.env.GEA_TEST_PWSH ?? "pwsh";
  if (spawnSync(pwsh, ["-NoProfile", "-Command", "exit 0"]).error)
    return t.skip("pwsh unavailable");
  const root = await mkdtemp(join(tmpdir(), "gea-native-observer-"));
  try {
    const source = await readFile(file, "utf8");
    const script = source
      .split("\n")
      .find((line) => line.includes(" -Command "))
      .split(' -Command "')[1]
      .slice(0, -1);
    const ast = spawnSync(
      pwsh,
      [
        "-NoProfile",
        "-Command",
        "$tokens=$null;$errors=$null;[void][Management.Automation.Language.Parser]::ParseInput([Console]::In.ReadToEnd(),[ref]$tokens,[ref]$errors);if($errors.Count){exit 1}",
      ],
      { input: script },
    );
    assert.equal(ast.status, 0);
    const start = script.indexOf("function Sig(");
    const end = script.indexOf(";if(!(Emit 'launcher-returned'", start);
    let fragment = script.slice(start, end);
    const child = join(root, "child.ps1");
    fragment = fragment
      .replace("Join-Path $env:SystemRoot 'System32\\cmd.exe'", `'${pwsh.replaceAll("'", "''")}'`)
      .replace(
        "'/d /c call '+[char]34+$file+[char]34",
        `'-NoProfile -File '+[char]34+'${child.replaceAll("'", "''")}'+[char]34`,
      );
    const context = { head: "a".repeat(40), run: "123", attempt: "1", nonce: "b".repeat(32) };
    const first = {
      schema: "gea-win11-first-command/v1",
      ...context,
      stage: "complete",
      status: "passed",
      exitCode: 0,
      errorType: null,
      errorCode: null,
      nativeErrorCode: null,
      effectivePolicy: "RemoteSigned",
    };
    const prelude = `$ErrorActionPreference='Stop';$r='${JSON.stringify({ ...context, pwshExitCode: null })}'|ConvertFrom-Json;$exe='unused';$media='${root.replaceAll("'", "''")}';function Get-ExecutionPolicy {'Restricted'};function Get-AuthenticodeSignature {[pscustomobject]@{Status='Valid'}};function Send($prefix,$json){[Console]::Out.WriteLine($prefix+$json)};`;
    for (const [childSource, count, classification] of [
      [
        `[Console]::Out.WriteLine('GEA_WIN11_FIRST ${JSON.stringify(first)}');Start-Sleep -Milliseconds 100;exit 17`,
        2,
        "none",
      ],
      ["[Console]::Error.WriteLine('hostfxr PRIVATE_PATH');exit 17", 1, "runtime-loader"],
    ]) {
      await writeFile(child, childSource);
      const result = spawnSync(
        pwsh,
        ["-NoProfile", "-NonInteractive", "-Command", prelude + fragment],
        { encoding: "utf8", timeout: 15000 },
      );
      assert.equal(result.status, 0, result.stderr);
      assert.ok(!result.stdout.includes("PRIVATE_PATH"));
      const frames = result.stdout
        .trim()
        .split(/\r?\n/)
        .map((line) => JSON.parse(line.slice("GEA_WIN11_STARTUP ".length)));
      assert.equal(frames.length, count);
      assert.equal(frames.at(-1).exitCode, 17);
      assert.equal(frames.at(-1).stderrClass, classification);
      assert.equal(frames.at(-1).observerPolicy, "Restricted");
      assert.deepEqual(frames.at(-1).moduleSignatures, {
        manifest: "Valid",
        assembly: "Valid",
        types: "Valid",
      });
      if (count === 2) {
        assert.equal(frames[0].phase, "first-command");
        assert.equal(frames[0].exitCode, null);
        assert.deepEqual(frames[0].first, first);
      }
    }
    const unavailable = fragment.replace(
      `$p.StartInfo.FileName='${pwsh.replaceAll("'", "''")}'`,
      `$p.StartInfo.FileName='${join(root, "missing-executable")}'`,
    );
    const failed = spawnSync(pwsh, ["-NoProfile", "-Command", prelude + unavailable], {
      encoding: "utf8",
      timeout: 15000,
    });
    assert.equal(failed.status, 0, failed.stderr);
    const diagnostic = JSON.parse(failed.stdout.trim().slice("GEA_WIN11_STARTUP ".length));
    assert.equal(diagnostic.phase, "invocation-failed");
    assert.equal(diagnostic.errorType, "Win32Exception");
    assert.equal(diagnostic.nativeErrorCode, 2);
    assert.equal(diagnostic.first, null);
    assert.ok(!failed.stdout.includes(root));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
