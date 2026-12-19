import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import {
  requirePowerShell,
  processSummary,
  extractPowerShellCommand,
  parserCommand,
  parserSummary,
} from "./runtime-process.mjs";
const file = new URL("./answer-bootstrap.cmd", import.meta.url);

test("native observer streams only fixed first-command data and preserves the process exit", async () => {
  const { spawnSync } = await import("node:child_process");
  const { mkdtemp, rm, writeFile } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const pwsh = requirePowerShell();
  const root = await mkdtemp(join(tmpdir(), "gea-native-observer-"));
  try {
    const source = await readFile(file, "utf8");
    const script = extractPowerShellCommand(source, "function Sig(");
    for (const sample of [source.replace(/\r\n/g, "\n"), source.replace(/\r?\n/g, "\r\n")]) {
      const extracted = extractPowerShellCommand(sample, "function Sig(");
      assert.equal(extracted, script);
      const ast = spawnSync(pwsh, ["-NoProfile", "-NonInteractive", "-Command", parserCommand()], {
        input: extracted,
        encoding: "utf8",
        timeout: 15000,
      });
      assert.equal(ast.status, 0, parserSummary(ast));
    }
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
    assert.ok(!fragment.includes("[IO.Ports.SerialPort]"), "SERIAL_STUB_BOUNDARY_REQUIRED");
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
    const deployment = {
      schema: "gea-win11-runtime-deployment/v1",
      ...context,
      status: "passed",
      reason: "deployed",
      placement: "program-files",
      filesCount: 1,
      treeSha256: "c".repeat(64),
      sourceVerified: true,
      destinationVerified: true,
      readOnlyPreserved: true,
      sourceMarkersPreserved: true,
      policyChanged: false,
      modulePathChanged: false,
      permissionsChanged: false,
      signatures: { exe: "Valid", manifest: "Valid", assembly: "Valid", types: "Valid" },
    };
    const fileStage = {
      schema: "gea-win11-file-stage/v1",
      ...context,
      phase: "entry",
      status: "running",
      errorType: null,
      errorCode: null,
      errorLine: 0,
      errorScript: "none",
    };
    for (const [childSource, count, classification, exitCode = 17] of [
      [
        `[Console]::Out.WriteLine('GEA_WIN11_DEPLOY ${JSON.stringify(deployment)}');[Console]::Out.WriteLine('GEA_WIN11_FIRST ${JSON.stringify(first)}');[Console]::Out.WriteLine('GEA_WIN11_FILE ${JSON.stringify(fileStage)}');Start-Sleep -Milliseconds 100;exit 17`,
        2,
        "none",
      ],
      [
        "[Console]::Error.WriteLine('normal-first.ps1 is not digitally signed PRIVATE_PATH');exit 1",
        1,
        "script-unsigned-guest",
        1,
      ],
      [
        "[Console]::Error.WriteLine('360-standard-user.ps1 running scripts is disabled PRIVATE_PATH');exit 1",
        1,
        "script-disabled-standard",
        1,
      ],
      [
        "[Console]::Error.WriteLine('PSSecurityException PRIVATE_PATH');exit 1",
        1,
        "script-security-unknown",
        1,
      ],
      ["[Console]::Error.WriteLine('hostfxr PRIVATE_PATH');exit 17", 1, "runtime-loader"],
      [
        "[Console]::Error.WriteLine('ParserError: X:\\normal-first.ps1:17 PRIVATE_PATH');exit 1",
        1,
        "script-parser",
        1,
      ],
    ]) {
      await writeFile(child, childSource);
      const result = spawnSync(
        pwsh,
        ["-NoProfile", "-NonInteractive", "-Command", prelude + fragment],
        { encoding: "utf8", timeout: 15000 },
      );
      assert.equal(result.status, 0, processSummary(result));
      assert.ok(!result.stdout.includes("PRIVATE_PATH"));
      const wire = result.stdout.trim().split(/\r?\n/);
      const deployments = wire.filter((line) => line.startsWith("GEA_WIN11_DEPLOY "));
      assert.equal(deployments.length, count === 2 ? 1 : 0);
      if (deployments.length) {
        assert.deepEqual(JSON.parse(deployments[0].slice(17)), deployment);
        assert.equal(wire[0], deployments[0]);
      }
      const frames = wire
        .filter((line) => line.startsWith("GEA_WIN11_STARTUP "))
        .map((line) => JSON.parse(line.slice("GEA_WIN11_STARTUP ".length)));
      assert.equal(frames.length, count);
      assert.equal(frames.at(-1).exitCode, exitCode);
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
        assert.deepEqual(frames[0].fileStages, []);
        assert.deepEqual(frames.at(-1).fileStages, [fileStage]);
      }
      if (classification === "script-parser") assert.equal(frames.at(-1).fileErrorLine, 17);
    }
    const unavailable = fragment.replace(
      `$p.StartInfo.FileName='${pwsh.replaceAll("'", "''")}'`,
      `$p.StartInfo.FileName='${join(root, "missing-executable")}'`,
    );
    const failed = spawnSync(pwsh, ["-NoProfile", "-Command", prelude + unavailable], {
      encoding: "utf8",
      timeout: 15000,
    });
    assert.equal(failed.status, 0, processSummary(failed));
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

test("the observer drains each bounded write before sending the next part of a terminal frame", async () => {
  const { spawnSync } = await import("node:child_process");
  const pwsh = requirePowerShell();
  const source = extractPowerShellCommand(await readFile(file, "utf8"), "function Sig(");
  const send = source.slice(source.indexOf("function Send("), source.indexOf(";function Emit("));
  const safe = send.replace("[IO.Ports.SerialPort]::new('COM1',115200)", "[GeaFramePort]::new()");
  assert.ok(safe.startsWith("function Send(") && !safe.includes("SerialPort"));
  const shim = `Add-Type 'public class GeaFramePort:System.IDisposable { public int WriteTimeout {get;set;} public GeaFramePort BaseStream {get{return this;}} string pending; public void Open(){} public void Write(string value){if(pending!=null||value.Length>256)throw new System.InvalidOperationException();pending=value;} public void Flush(){System.Console.Write(pending); pending=null;} public void Dispose(){} }';`;
  const result = spawnSync(
    pwsh,
    [
      "-NoProfile",
      "-NonInteractive",
      "-Command",
      shim +
        safe +
        ";$script:separated=$true;Send 'GEA_WIN11_STARTUP ' ('a'*4133);Send 'GEA_WIN11_BOOT ' ('b'*230)",
    ],
    { encoding: "utf8", timeout: 15000 },
  );
  assert.equal(result.status, 0, processSummary(result));
  assert.equal(result.stderr, "");
  assert.equal(
    result.stdout,
    `GEA_WIN11_STARTUP ${"a".repeat(4133)}\nGEA_WIN11_BOOT ${"b".repeat(230)}\n`,
  );
});

test("the guest can finish only on the matching host confirmation after the final flushed frame", async () => {
  const { spawnSync } = await import("node:child_process");
  const pwsh = requirePowerShell();
  const source = extractPowerShellCommand(await readFile(file, "utf8"), "function Sig(");
  const send = source.slice(source.indexOf("function Send("), source.indexOf(";function Emit("));
  const tail = source.slice(
    source.indexOf("if(!(Emit 'launcher-returned'"),
    source.lastIndexOf("}catch{"),
  );
  const invoke = String.raw`& ([Environment]::SystemDirectory+'\shutdown.exe') /s /t 0`;
  assert.equal(tail.split(invoke).length, 2);
  const safe =
    send.replace("[IO.Ports.SerialPort]::new('COM1',115200)", "[GeaAckPort]::new()") +
    ";function Emit($phase,$code){$r.phase=$phase;Send 'GEA_WIN11_BOOT ' 'final';return $true};" +
    tail.replace(invoke, "[Console]::WriteLine('TEST_APPROVED');$LASTEXITCODE=0");
  assert.ok(!/shutdown|SerialPort|Stop-Process|Restart-Computer/i.test(safe));
  const shim = `Add-Type 'public class GeaAckPort:System.IDisposable {public int WriteTimeout {get;set;} public int ReadTimeout {get;set;} public GeaAckPort BaseStream {get{return this;}} bool flushed; public void Open(){} public void DiscardInBuffer(){} public void Write(string value){flushed=false;} public void Flush(){flushed=true;} public string ReadLine(){if(!flushed || ReadTimeout<=0 || ReadTimeout>30000) throw new System.InvalidOperationException(); string ack=System.Environment.GetEnvironmentVariable("TEST_ACK"); if(ack=="timeout")throw new System.TimeoutException();return ack;}public void Dispose(){}}';`;
  const nonce = "a".repeat(32);
  const token = "GEA_OK_" + nonce;
  for (const [ack, native, vm, approved] of [
    [token, 0, "bound", true],
    [token, 0, "other", false],
    [token, 1, "bound", false],
    [token + "extra", 0, "bound", false],
    ["GEA_OK_" + "b".repeat(32), 0, "bound", false],
    ["timeout", 0, "bound", false],
  ]) {
    const bindings = `$ErrorActionPreference='Stop';$script:separated=$true;$script:ok=$false;$r=@{nonce='${nonce}';pwshExitCode=${native}};$m=@{vmId='bound'};function Get-CimInstance {[pscustomobject]@{UUID='${vm}';IdentifyingNumber='GEA-WIN11-${nonce}'}};`;
    const result = spawnSync(
      pwsh,
      ["-NoProfile", "-NonInteractive", "-Command", shim + bindings + safe],
      {
        encoding: "utf8",
        timeout: 15000,
        env: { ...process.env, TEST_ACK: ack },
      },
    );
    assert.equal(result.status, approved ? 0 : 1, processSummary(result));
    assert.equal(result.stdout.trim(), approved ? "TEST_APPROVED" : "");
    assert.equal(result.stderr, "");
  }
});
