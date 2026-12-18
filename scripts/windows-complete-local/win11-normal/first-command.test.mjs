import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

const file = new URL("./normal-launch.cmd", import.meta.url);
const pwsh = process.env.GEA_TEST_PWSH ?? "pwsh";
const available = !spawnSync(pwsh, ["-NoProfile", "-Command", "exit 0"]).error;
const shim = `Add-Type 'public class GeaFirstPort:System.IDisposable { public static int Mode; public static int Attempts; public int WriteTimeout {get;set;} public GeaFirstPort BaseStream {get{return this;}} public void Open(){Attempts++;System.Console.WriteLine("TEST_OPEN");if(Mode==1 && Attempts<3 || Mode==3)throw new GeaFirstIOException(32);if(Mode==2)throw new GeaFirstIOException(5);} public void WriteLine(string line){if(Mode==4)throw new GeaFirstIOException(5);System.Console.WriteLine(line);} public void Flush(){} public void Dispose(){System.Console.WriteLine("TEST_DISPOSED");}} public class GeaFirstIOException:System.IO.IOException {public GeaFirstIOException(int code):base("PRIVATE_PATH_AND_MESSAGE"){HResult=unchecked((int)0x80070000)|code;}}';`;
async function run({
  mode = 0,
  policy = "RemoteSigned",
  missing = false,
  boundaryFailure = null,
  invalidContext = false,
} = {}) {
  const root = await mkdtemp(join(tmpdir(), "gea-first-command-"));
  try {
    if (!missing)
      await writeFile(
        join(root, "manifest.json"),
        JSON.stringify({ head: "a".repeat(40), run: "123", attempt: "1", nonce: "b".repeat(32) }),
      );
    const source = await readFile(file, "utf8");
    const line = source.split(/\r?\n/).find((value) => value.includes(" -Command "));
    let code = line.slice(line.indexOf(" -Command ") + 11, -1);
    code = code.replaceAll("%~dp0", `${root.replaceAll("\\", "/")}/`);
    code = code.replace(
      "[IO.Ports.SerialPort]::new('COM1',115200,[IO.Ports.Parity]::None,8,[IO.Ports.StopBits]::One)",
      boundaryFailure === "serial-type" ? "[GeaAbsentPort]::new()" : "[GeaFirstPort]::new()",
    );
    const mockPolicy =
      boundaryFailure === "policy"
        ? "function Get-ExecutionPolicy {throw [IO.IOException]::new('PRIVATE_PATH_AND_MESSAGE')};"
        : `function Get-ExecutionPolicy {param([switch]$List) if($List){[pscustomobject]@{Scope='LocalMachine';ExecutionPolicy='${policy}'}}else{'${policy}'}};`;
    const result = spawnSync(
      pwsh,
      [
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        `${shim}[GeaFirstPort]::Mode=${mode};${mockPolicy}${code}`,
      ],
      {
        encoding: "utf8",
        timeout: 15000,
        env: {
          ...process.env,
          GEA_BOOT_HEAD: invalidContext ? "PRIVATE_PATH_AND_MESSAGE" : "a".repeat(40),
          GEA_BOOT_RUN: "123",
          GEA_BOOT_ATTEMPT: "1",
          GEA_BOOT_NONCE: "b".repeat(32),
        },
      },
    );
    assert.ifError(result.error);
    assert.ok(!result.stdout.includes("PRIVATE_PATH_AND_MESSAGE"));
    const lines = result.stdout.trim().split(/\r?\n/);
    const receipts = lines.filter((value) => value.startsWith("GEA_WIN11_FIRST "));
    assert.equal(receipts.length, 1);
    const receipt = JSON.parse(receipts[0].slice("GEA_WIN11_FIRST ".length));
    assert.deepEqual(
      Object.keys(receipt).sort(),
      [
        "schema",
        "head",
        "run",
        "attempt",
        "nonce",
        "stage",
        "status",
        "exitCode",
        "errorType",
        "errorCode",
        "nativeErrorCode",
        "effectivePolicy",
      ].sort(),
    );
    assert.equal(receipt.schema, "gea-win11-first-command/v1");
    assert.equal(result.status, receipt.exitCode);
    assert.equal(result.stderr, "");
    assert.equal(lines.at(-1), receipts[0]);
    return { receipt, lines };
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

test(
  "first command completes serial handoff and reports after disposing the port",
  { skip: !available },
  async () => {
    const { receipt, lines } = await run();
    assert.equal(receipt.status, "passed");
    assert.equal(receipt.stage, "complete");
    assert.equal(receipt.exitCode, 0);
    assert.equal(receipt.errorType, null);
    assert.equal(receipt.head, "a".repeat(40));
    assert.equal(lines.filter((value) => value.startsWith("GEA_WIN11_POLICY ")).length, 1);
    assert.equal(lines.filter((value) => value.startsWith("GEA_WIN11_LAUNCH ")).length, 1);
    assert.equal(lines.at(-2), "TEST_DISPOSED");
  },
);

test(
  "Restricted policy blocks before serial and preserves its policy evidence",
  { skip: !available },
  async () => {
    const { receipt, lines } = await run({ policy: "Restricted" });
    assert.equal(receipt.status, "blocked");
    assert.equal(receipt.stage, "policy");
    assert.equal(receipt.exitCode, 11);
    assert.equal(receipt.effectivePolicy, "Restricted");
    assert.equal(receipt.errorType, null);
    assert.equal(lines.length, 1);
  },
);

test("missing manifest reports a bound safe manifest error", { skip: !available }, async () => {
  const { receipt, lines } = await run({ missing: true });
  assert.equal(receipt.status, "failed");
  assert.equal(receipt.stage, "manifest");
  assert.equal(receipt.exitCode, 1);
  assert.equal(receipt.head, "a".repeat(40));
  assert.equal(receipt.effectivePolicy, null);
  assert.equal(lines.length, 1);
  assert.ok(receipt.errorType);
  assert.equal(typeof receipt.errorCode, "number");
});

test(
  "invalid caller context is rejected without projecting its raw content",
  { skip: !available },
  async () => {
    const { receipt, lines } = await run({ invalidContext: true });
    assert.equal(receipt.stage, "manifest");
    assert.equal(receipt.status, "failed");
    assert.equal(receipt.head, null);
    assert.equal(receipt.errorType, "InvalidDataException");
    assert.equal(lines.length, 1);
  },
);

test(
  "policy and serial type failures are classified before any port open",
  { skip: !available },
  async () => {
    for (const boundaryFailure of ["policy", "serial-type"]) {
      const { receipt, lines } = await run({ boundaryFailure });
      assert.equal(receipt.stage, boundaryFailure);
      assert.equal(receipt.status, "failed");
      assert.equal(receipt.exitCode, 1);
      assert.ok(receipt.errorType);
      assert.equal(lines.length, 1);
    }
  },
);

test(
  "sharing conflict can settle but has a strict three-open limit",
  { skip: !available },
  async () => {
    const recovered = await run({ mode: 1 });
    assert.equal(recovered.receipt.status, "passed");
    assert.equal(recovered.lines.filter((value) => value === "TEST_OPEN").length, 3);
    const unresolved = await run({ mode: 3 });
    assert.equal(unresolved.receipt.stage, "serial-open");
    assert.equal(unresolved.receipt.status, "failed");
    assert.equal(unresolved.receipt.errorType, "OtherException");
    assert.equal(unresolved.receipt.errorCode, -2147024864);
    assert.equal(unresolved.receipt.nativeErrorCode, 32);
    assert.equal(unresolved.lines.filter((value) => value === "TEST_OPEN").length, 3);
  },
);

test(
  "access denied is not retried and write errors retain their exact stage",
  { skip: !available },
  async () => {
    for (const [mode, stage] of [
      [2, "serial-open"],
      [4, "serial-write"],
    ]) {
      const { receipt, lines } = await run({ mode });
      assert.equal(receipt.status, "failed");
      assert.equal(receipt.stage, stage);
      assert.equal(receipt.nativeErrorCode, 5);
      assert.equal(lines.filter((value) => value === "TEST_OPEN").length, 1);
      assert.equal(lines.at(-2), "TEST_DISPOSED");
    }
  },
);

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

test(
  "Windows CMD gate preserves real signed process exits",
  { skip: process.platform !== "win32" },
  async () => {
    const root = await mkdtemp(join(tmpdir(), "gea-native-exit-"));
    try {
      const source = await readFile(file, "utf8");
      const gate = source
        .split(/\r?\n/)
        .filter(
          (line) =>
            line.startsWith('set "GEA_NORMAL_FIRST_EXIT=') ||
            line.startsWith('if not "%GEA_NORMAL_FIRST_EXIT%'),
        );
      assert.equal(gate.length, 2);
      for (const code of [0, 1, 11, -1073741515]) {
        const script = join(root, "gate.cmd");
        await writeFile(
          script,
          [
            "@echo off",
            `cmd.exe /d /c exit /b ${code}`,
            ...gate,
            "echo FIRST_ZERO",
            "exit /b 0",
            "",
          ].join("\r\n"),
        );
        const result = spawnSync(process.env.ComSpec ?? "cmd.exe", ["/d", "/c", script], {
          encoding: "utf8",
        });
        assert.ifError(result.error);
        assert.equal(result.status >>> 0, code >>> 0);
        assert.equal(result.stdout.includes("FIRST_ZERO"), code === 0);
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
);
