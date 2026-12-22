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
  const finish = String.raw`& ([Environment]::SystemDirectory+'\shutdown.exe') /s /t 0;exit $LASTEXITCODE`;
  assert.equal(source.split(finish).length, 2);
  const tail = source.slice(source.indexOf("if(!(Emit 'launcher-returned'"));
  assert.ok(
    tail.startsWith(
      "if(!(Emit 'launcher-returned' 0)){exit 1};if($r.pwshExitCode){exit $r.pwshExitCode};if(!$script:ok){exit 1};",
    ),
  );
  assert.ok(tail.indexOf(finish) > tail.indexOf("Get-CimInstance Win32_ComputerSystemProduct"));
  assert.ok(source.includes("$port.DiscardInBuffer()"));
  assert.ok(source.includes("$r.phase-ceq 'launcher-returned' -and $r.pwshExitCode-eq 0"));
  assert.doesNotMatch(
    source.replace(finish, ""),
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
