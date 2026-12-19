import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

const file = new URL("./normal-launch.cmd", import.meta.url);
import {
  requirePowerShell,
  processSummary,
  extractPowerShellCommand,
  parserCommand,
  parserSummary,
  deploymentSummary,
} from "./runtime-process.mjs";
const pwsh = requirePowerShell();
const shim = `Add-Type 'public class GeaFirstPort:System.IDisposable { public static int Mode; public static int Attempts; public int WriteTimeout {get;set;} public GeaFirstPort BaseStream {get{return this;}} public void Open(){Attempts++;System.Console.WriteLine("TEST_OPEN");if(Mode==1 && Attempts<3 || Mode==3)throw new GeaFirstIOException(32);if(Mode==2)throw new GeaFirstIOException(5);} public void WriteLine(string line){if(Mode==4)throw new GeaFirstIOException(5);System.Console.WriteLine(line);} public void Flush(){} public void Dispose(){System.Console.WriteLine("TEST_DISPOSED");}} public class GeaFirstIOException:System.IO.IOException {public GeaFirstIOException(int code):base("PRIVATE_PATH_AND_MESSAGE"){HResult=unchecked((int)0x80070000)|code;}}';`;
async function run({
  mode = 0,
  policy = "RemoteSigned",
  missing = false,
  boundaryFailure = null,
  invalidContext = false,
  listFailure = false,
  policyFailureId = null,
  realPolicy = false,
  moduleFailure = false,
  policyMapInvalid = false,
} = {}) {
  const root = await mkdtemp(join(tmpdir(), "gea-first-command-"));
  try {
    if (!missing)
      await writeFile(
        join(root, "manifest.json"),
        JSON.stringify({ head: "a".repeat(40), run: "123", attempt: "1", nonce: "b".repeat(32) }),
      );
    const source = await readFile(file, "utf8");
    let code = extractPowerShellCommand(source, "gea-win11-first-command/v1");
    code = code.replaceAll("%~dp0", `${root.replaceAll("\\", "/")}/`);
    assert.equal(
      code.split(
        "[IO.Ports.SerialPort]::new('COM1',115200,[IO.Ports.Parity]::None,8,[IO.Ports.StopBits]::One)",
      ).length,
      2,
      "SERIAL_STUB_BOUNDARY_REQUIRED",
    );
    code = code.replace(
      "[IO.Ports.SerialPort]::new('COM1',115200,[IO.Ports.Parity]::None,8,[IO.Ports.StopBits]::One)",
      boundaryFailure === "serial-type" ? "[GeaAbsentPort]::new()" : "[GeaFirstPort]::new()",
    );
    assert.ok(!code.includes("[IO.Ports.SerialPort]::new"), "SERIAL_STUB_BOUNDARY_REQUIRED");
    const mockPolicy =
      boundaryFailure === "policy-effective"
        ? "function Get-ExecutionPolicy {throw [IO.IOException]::new('PRIVATE_PATH_AND_MESSAGE')};"
        : `function Get-ExecutionPolicy {param([switch]$List) if($List){if(${listFailure ? "$true" : "$false"}){throw [IO.IOException]::new('PRIVATE_PATH_AND_MESSAGE')};[pscustomobject]@{Scope='${policyMapInvalid ? "PRIVATE_PATH_AND_MESSAGE" : "LocalMachine"}';ExecutionPolicy='${policy}'}}else{'${policy}'}};`;
    const policyPrefix = realPolicy
      ? ""
      : policyFailureId
        ? `function Get-ExecutionPolicy {throw [Management.Automation.ErrorRecord]::new([InvalidOperationException]::new('PRIVATE_PATH_AND_MESSAGE'),'${policyFailureId}',[Management.Automation.ErrorCategory]::${policyFailureId === "PSSecurityException" ? "SecurityError" : "ResourceUnavailable"},$null)};`
        : mockPolicy;
    const modulePrefix = moduleFailure
      ? "function Get-Module {throw [IO.IOException]::new('PRIVATE_PATH_AND_MESSAGE')};"
      : "";
    const result = spawnSync(
      pwsh,
      [
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        `${shim}[GeaFirstPort]::Mode=${mode};${policyPrefix}${modulePrefix}${code}`,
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
    assert.equal(result.error?.code, undefined, processSummary(result));
    assert.equal(result.signal, null, processSummary(result));
    assert.ok(Number.isInteger(result.status), processSummary(result));
    assert.ok(!result.stdout.includes("PRIVATE_PATH_AND_MESSAGE"));
    const lines = result.stdout.trim().split(/\r?\n/);
    const receipts = lines.filter((value) => value.startsWith("GEA_WIN11_FIRST "));
    assert.equal(receipts.length, 1, processSummary(result));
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
        "errorId",
        "errorCategory",
        "module",
      ].sort(),
    );
    assert.equal(receipt.schema, "gea-win11-first-command/v1");
    assert.deepEqual(
      Object.keys(receipt.module).sort(),
      ["status", "count", "firstFromHome", "loadedFromHome"].sort(),
    );
    assert.ok(["found", "not-found", "failed"].includes(receipt.module.status));
    for (const key of ["firstFromHome", "loadedFromHome"])
      assert.ok(receipt.module[key] === null || typeof receipt.module[key] === "boolean");
    assert.equal(result.status, receipt.exitCode, processSummary(result));
    assert.ok(result.stderr === "", processSummary(result));
    assert.equal(lines.at(-1), receipts[0]);
    return { receipt, lines };
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

test("first command completes serial handoff and reports after disposing the port", async () => {
  const { receipt, lines } = await run();
  assert.equal(receipt.status, "passed");
  assert.equal(receipt.stage, "complete");
  assert.equal(receipt.exitCode, 0);
  assert.equal(receipt.errorType, null);
  assert.equal(receipt.head, "a".repeat(40));
  assert.equal(lines.filter((value) => value.startsWith("GEA_WIN11_POLICY ")).length, 1);
  assert.equal(lines.filter((value) => value.startsWith("GEA_WIN11_LAUNCH ")).length, 1);
  assert.equal(lines.at(-2), "TEST_DISPOSED");
});

test("Restricted policy blocks before serial and preserves its policy evidence", async () => {
  const { receipt, lines } = await run({ policy: "Restricted", listFailure: true });
  assert.equal(receipt.status, "blocked");
  assert.equal(receipt.stage, "policy-validate");
  assert.equal(receipt.exitCode, 11);
  assert.equal(receipt.effectivePolicy, "Restricted");
  assert.equal(receipt.errorType, null);
  assert.equal(lines.length, 1);
});

test("missing manifest reports a bound safe manifest error", async () => {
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

test("effective policy remains observed when the later list fails", async () => {
  const { receipt, lines } = await run({ listFailure: true });
  assert.equal(receipt.status, "failed");
  assert.equal(receipt.stage, "policy-list");
  assert.equal(receipt.effectivePolicy, "RemoteSigned");
  assert.equal(receipt.errorId, "other");
  assert.equal(receipt.errorType, "IOException");
  assert.equal(lines.length, 1);
});

test("an invalid effective policy is rejected without raw projection", async () => {
  const { receipt } = await run({ policy: "PRIVATE_PATH_AND_MESSAGE" });
  assert.equal(receipt.stage, "policy-validate");
  assert.equal(receipt.status, "failed");
  assert.equal(receipt.effectivePolicy, null);
});

test("invalid scope records report policy-map without hiding effective policy", async () => {
  const { receipt } = await run({ policyMapInvalid: true });
  assert.equal(receipt.stage, "policy-map");
  assert.equal(receipt.status, "failed");
  assert.equal(receipt.effectivePolicy, "RemoteSigned");
  assert.equal(receipt.errorType, "InvalidDataException");
});

test("module observation failure does not replace a Restricted policy decision", async () => {
  const { receipt } = await run({ policy: "Restricted", moduleFailure: true, listFailure: true });
  assert.equal(receipt.status, "blocked");
  assert.equal(receipt.exitCode, 11);
  assert.deepEqual(receipt.module, {
    status: "failed",
    count: null,
    firstFromHome: null,
    loadedFromHome: null,
  });
  assert.equal(receipt.errorType, null);
});

test("real unmocked policy cmdlet completes effective policy observation", async () => {
  const { receipt } = await run({ realPolicy: true });
  assert.ok(
    [
      "Restricted",
      "AllSigned",
      "RemoteSigned",
      "Unrestricted",
      "Bypass",
      "Undefined",
      "Default",
    ].includes(receipt.effectivePolicy),
  );
  assert.equal(receipt.status, receipt.effectivePolicy === "Restricted" ? "blocked" : "passed");
  assert.equal(receipt.module.status, "found");
  assert.equal(receipt.module.firstFromHome, true);
  assert.equal(receipt.module.loadedFromHome, true);
});

test("policy ErrorRecord identifiers are classified without exposing their raw values", async () => {
  for (const [policyFailureId, expected] of [
    ["CouldNotAutoloadMatchingModule", "module-autoload"],
    ["Modules_ModuleNotFound", "module-not-found"],
    ["ErrorsUpdatingTypes", "module-types"],
    ["PSSecurityException", "execution-policy"],
    ["UnauthorizedAccess", "permission-denied"],
    ["CommandNotFoundException", "command-not-found"],
    ["UnknownPrivateIdentifier", "other"],
  ]) {
    const { receipt } = await run({ policyFailureId });
    assert.equal(receipt.stage, "policy-effective");
    assert.equal(receipt.errorId, expected);
    assert.equal(
      receipt.errorCategory,
      policyFailureId === "PSSecurityException" ? "SecurityError" : "ResourceUnavailable",
    );
    assert.equal(receipt.errorType, "InvalidOperationException");
    assert.ok(!JSON.stringify(receipt).includes(policyFailureId));
  }
});

test("invalid caller context is rejected without projecting its raw content", async () => {
  const { receipt, lines } = await run({ invalidContext: true });
  assert.equal(receipt.stage, "manifest");
  assert.equal(receipt.status, "failed");
  assert.equal(receipt.head, null);
  assert.equal(receipt.errorType, "InvalidDataException");
  assert.equal(lines.length, 1);
});

test("policy and serial type failures are classified before any port open", async () => {
  for (const boundaryFailure of ["policy-effective", "serial-type"]) {
    const { receipt, lines } = await run({ boundaryFailure });
    assert.equal(receipt.stage, boundaryFailure);
    assert.equal(receipt.status, "failed");
    assert.equal(receipt.exitCode, 1);
    assert.ok(receipt.errorType);
    assert.equal(lines.length, 1);
  }
});

test("sharing conflict can settle but has a strict three-open limit", async () => {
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
});

test("access denied is not retried and write errors retain their exact stage", async () => {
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
        assert.equal(result.error?.code, undefined, processSummary(result));
        assert.equal(result.signal, null, processSummary(result));
        assert.ok(Number.isInteger(result.status), processSummary(result));
        assert.equal(result.status >>> 0, code >>> 0);
        assert.equal(result.stdout.includes("FIRST_ZERO"), code === 0);
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
);

test("normal ZIP deployment verifies identical files and refuses existing, altered or untrusted targets", async () => {
  const { createHash } = await import("node:crypto");
  const { mkdir, chmod } = await import("node:fs/promises");
  for (const mode of [
    "passed",
    "readonly",
    "unicode",
    "existing",
    "tampered",
    "signature",
    "denied",
    "marker",
  ]) {
    const root = await mkdtemp(
      join(tmpdir(), mode === "unicode" ? "gea-runtime-deploy-中文-" : "gea-runtime-deploy-"),
    );
    try {
      const media = join(root, "media"),
        target = join(root, "installed");
      const paths = [
        "Microsoft.PowerShell.Security.dll",
        "Modules/Microsoft.PowerShell.Security/Microsoft.PowerShell.Security.psd1",
        "Modules/Microsoft.PowerShell.Security/Security.types.ps1xml",
        "pwsh.exe",
      ];
      const rows = [];
      for (const path of paths) {
        const full = join(media, "pwsh", path);
        await mkdir(join(full, ".."), { recursive: true });
        await writeFile(full, "same-bytes");
        rows.push({
          role: path === "pwsh.exe" ? "pwsh" : "pwsh-resource",
          path: "pwsh/" + path,
          bytes: 10,
          sha256: createHash("sha256").update("same-bytes").digest("hex"),
        });
      }
      const context = { head: "a".repeat(40), run: "123", attempt: "1", nonce: "b".repeat(32) };
      await writeFile(
        join(media, "manifest.json"),
        JSON.stringify({
          schema: "gea-win11-normal/v1",
          ...context,
          files: rows,
          label: mode === "unicode" ? "中文" : "fixture",
        }).replace(
          /[\u0080-\uffff]/g,
          (char) => "\\u" + char.charCodeAt(0).toString(16).padStart(4, "0"),
        ),
      );
      if (mode === "readonly")
        for (const path of paths) await chmod(join(media, "pwsh", path), 0o444);
      if (mode === "existing") await mkdir(target);
      if (mode === "tampered") await writeFile(join(media, "pwsh", "pwsh.exe"), "bad-bytes!");
      if (mode === "marker" && process.platform === "win32")
        await writeFile(
          join(media, "pwsh", "pwsh.exe") + ":Zone.Identifier",
          "[ZoneTransfer]\r\nZoneId=3\r\n",
        );
      const source = await readFile(file, "utf8");
      let code = extractPowerShellCommand(source, "GEA_WIN11_DEPLOY ");
      const deployShell =
        process.platform === "win32"
          ? join(process.env.SystemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe")
          : pwsh;
      if (mode === "passed") {
        const ast = spawnSync(
          deployShell,
          ["-NoProfile", "-NonInteractive", "-Command", parserCommand()],
          { input: code, encoding: "utf8", timeout: 15000 },
        );
        assert.equal(ast.status, 0, parserSummary(ast));
      }

      const a = code.indexOf("$id=[Security.Principal.WindowsIdentity]"),
        b = code.indexOf("$m=Get-Content");
      assert.ok(a >= 0 && b > a, "DEPLOYMENT_FIXTURE_BOUNDARY_REQUIRED");
      code = code.slice(0, a) + `$root='${media.replaceAll("'", "''")}';` + code.slice(b);
      code = code.replace(
        "Join-Path ([Environment]::GetFolderPath('ProgramFiles')) 'PowerShell\\7'",
        `'${target.replaceAll("'", "''")}'`,
      );
      assert.ok(
        !code.includes("GetFolderPath('ProgramFiles')"),
        "DEPLOYMENT_FIXTURE_BOUNDARY_REQUIRED",
      );
      const hardwareStart = code.indexOf("$system=Get-CimInstance"),
        hardwareEnd = code.indexOf("$source=Join-Path", hardwareStart);
      assert.ok(
        hardwareStart >= 0 && hardwareEnd > hardwareStart,
        "DEPLOYMENT_FIXTURE_BOUNDARY_REQUIRED",
      );
      code = code.slice(0, hardwareStart) + code.slice(hardwareEnd);

      if (process.platform !== "win32")
        code = code.replace(
          "Get-Item -LiteralPath $to -Stream * -ErrorAction Stop",
          `@([pscustomobject]@{Stream='${mode === "marker" ? "Zone.Identifier" : ":$DATA"}'})`,
        );
      if (mode === "denied")
        code = code.replace(
          "[IO.File]::Copy($from,$to,$false)",
          "throw [UnauthorizedAccessException]::new('PRIVATE_PATH_AND_MESSAGE')",
        );
      const result = spawnSync(
        deployShell,
        [
          "-NoProfile",
          "-NonInteractive",
          "-Command",
          `function Get-AuthenticodeSignature {[pscustomobject]@{Status='${mode === "signature" ? "NotTrusted" : "Valid"}'}};${code}`,
        ],
        {
          encoding: "utf8",
          timeout: 15000,
          env: {
            ...process.env,
            GEA_BOOT_HEAD: context.head,
            GEA_BOOT_RUN: context.run,
            GEA_BOOT_ATTEMPT: context.attempt,
            GEA_BOOT_NONCE: context.nonce,
            GEA_WIN11_RUNTIME_EXE: join(target, "pwsh.exe"),
          },
        },
      );
      assert.equal(result.error?.code, undefined, processSummary(result));
      assert.equal(result.signal, null, processSummary(result));
      assert.ok(!result.stdout.includes(root) && !result.stdout.includes("PRIVATE_PATH"));
      const lines = result.stdout.trim().split(/\r?\n/);
      assert.equal(lines.length, 1, processSummary(result));
      assert.ok(lines[0].startsWith("GEA_WIN11_DEPLOY "), processSummary(result));
      const receipt = JSON.parse(lines[0].slice(17));
      const summary = deploymentSummary(mode, receipt, result);
      assert.equal(
        receipt.status,
        ["passed", "readonly", "unicode"].includes(mode) ? "passed" : "blocked",
        summary,
      );
      assert.equal(
        result.status,
        ["passed", "readonly", "unicode"].includes(mode) ? 0 : 12,
        processSummary(result),
      );
      assert.equal(receipt.policyChanged, false);
      assert.equal(receipt.modulePathChanged, false);
      assert.equal(receipt.permissionsChanged, false);
      if (["passed", "readonly", "unicode"].includes(mode)) {
        const canonical = rows.map((row) => ({
          path: row.path.slice(5),
          sha256: row.sha256,
          bytes: row.bytes,
        }));
        assert.equal(
          receipt.treeSha256,
          createHash("sha256").update(JSON.stringify(canonical)).digest("hex"),
        );
        assert.equal(receipt.filesCount, rows.length);
        for (const key of [
          "sourceVerified",
          "destinationVerified",
          "readOnlyPreserved",
          "sourceMarkersPreserved",
        ])
          assert.equal(receipt[key], true);
        for (const path of paths)
          assert.equal(await readFile(join(target, path), "utf8"), "same-bytes");
      } else
        assert.equal(
          receipt.reason,
          {
            existing: "target-exists",
            tampered: "source-invalid",
            signature: "signature-unconfirmed",
            denied: "copy-blocked",
            marker: "metadata-mismatch",
          }[mode],
        );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }
});

test("ordinary File entry preserves CMD exits and reports early and terminal serial failure without a real port", async () => {
  const source = await readFile(new URL("./normal-first.ps1", import.meta.url), "utf8");
  const caller = await readFile(file, "utf8");
  const call = caller
    .split(/\r?\n/)
    .find((line) =>
      line.includes(' -File "%GEA_WIN11_SCRIPTS%\\normal-first.ps1" -MediaRoot %~d0\\'),
    );
  assert.ok(call && !call.includes(">nul"));
  const constructor =
    "[IO.Ports.SerialPort]::new('COM1',115200,[IO.Ports.Parity]::None,8,[IO.Ports.StopBits]::One)";
  assert.equal(source.split(constructor).length, 2, "SERIAL_STUB_BOUNDARY_REQUIRED");
  const shim =
    'Add-Type \'public class GeaFilePort:System.IDisposable {public int WriteTimeout {get;set;} public GeaFilePort BaseStream {get{return this;}} public void Open(){if(System.Environment.GetEnvironmentVariable("GEA_TEST_FILE_SERIAL_FAIL")=="true")throw new System.InvalidOperationException("PRIVATE_FILE_MESSAGE");}public void Write(string value){if(value.Length>256)throw new System.InvalidOperationException();System.Console.WriteLine("TEST_RECEIPT_SAFE");}public void Flush(){}public void Dispose(){}}\';';
  const safe = source
    .replace(constructor, "[GeaFilePort]::new()")
    .replace(/^(param\([^\n]+\))\r?\n/, `$1\n${shim}\n`);
  assert.ok(!safe.includes("[IO.Ports.SerialPort]::new"), "SERIAL_STUB_BOUNDARY_REQUIRED");
  for (const end of ["\n", "\r\n"]) {
    const root = await mkdtemp(join(tmpdir(), "gea-ordinary-file-"));
    try {
      const guest = join(root, "normal-first.ps1"),
        cmd = join(root, "file.cmd");
      await writeFile(guest, safe.replace(/\r?\n/g, end));
      for (const failing of [false, true]) {
        const env = {
          ...process.env,
          GEA_BOOT_HEAD: "a".repeat(40),
          GEA_BOOT_RUN: "123",
          GEA_BOOT_ATTEMPT: "1",
          GEA_BOOT_NONCE: "b".repeat(32),
          GEA_TEST_FILE_SERIAL_FAIL: String(failing),
        };
        let result;
        if (process.platform === "win32") {
          await writeFile(
            cmd,
            [
              "@echo off",
              "setlocal DisableDelayedExpansion",
              `set "GEA_WIN11_RUNTIME_EXE=${pwsh}"`,
              `set "GEA_WIN11_SCRIPTS=${root}"`,
              call,
              'set "GEA_NORMAL_FILE_EXIT=%ERRORLEVEL%"',
              "echo GEA_FILE_EXIT=%GEA_NORMAL_FILE_EXIT%",
              "exit /b %GEA_NORMAL_FILE_EXIT%",
              "",
            ].join("\r\n"),
          );
          result = spawnSync(process.env.ComSpec ?? "cmd.exe", ["/d", "/c", cmd], {
            encoding: "utf8",
            timeout: 15000,
            env,
          });
        } else
          result = spawnSync(
            pwsh,
            ["-NoProfile", "-NonInteractive", "-File", guest, "-MediaRoot", root],
            { encoding: "utf8", timeout: 15000, env },
          );
        assert.equal(result.status, failing ? 1 : 0, processSummary(result));
        assert.ok(!result.stdout.includes(root) && !result.stdout.includes("PRIVATE_FILE_MESSAGE"));
        const stages = result.stdout
          .trim()
          .split(/\r?\n/)
          .filter((line) => line.startsWith("GEA_WIN11_FILE "))
          .map((line) => JSON.parse(line.slice(15)));
        assert.equal(stages[0].phase, "entry");
        assert.equal(stages[0].status, "running");
        assert.ok(stages.some((row) => row.status === "failed"));
        assert.equal(stages.at(-1).phase, failing ? "serial-open" : "serial-sent");
        assert.equal(stages.at(-1).status, failing ? "failed" : "passed");
        if (failing) {
          assert.equal(stages.at(-1).errorType, "InvalidOperationException");
          assert.ok(Number.isInteger(stages.at(-1).errorCode));
          assert.ok(stages.at(-1).errorLine > 0);
        }
        if (process.platform === "win32")
          assert.ok(result.stdout.includes(`GEA_FILE_EXIT=${failing ? 1 : 0}`));
      }
      for (const code of [0, 17]) {
        await writeFile(
          guest,
          `param([string]$MediaRoot)\n[Console]::Out.WriteLine('FILE_PROBE_ENTERED');exit ${code}`,
        );
        const result =
          process.platform === "win32"
            ? spawnSync(process.env.ComSpec ?? "cmd.exe", ["/d", "/c", cmd], {
                encoding: "utf8",
                timeout: 15000,
                env: { ...process.env },
              })
            : spawnSync(
                pwsh,
                ["-NoProfile", "-NonInteractive", "-File", guest, "-MediaRoot", root],
                { encoding: "utf8", timeout: 15000 },
              );
        assert.equal(result.status, code, processSummary(result));
        assert.ok(result.stdout.includes("FILE_PROBE_ENTERED"));
        if (process.platform === "win32")
          assert.ok(result.stdout.includes(`GEA_FILE_EXIT=${code}`));
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }
});

test("bound script deployment installs only the two manifest roles and stops before File on invalid inputs", async () => {
  const { createHash } = await import("node:crypto");
  const { mkdir, chmod } = await import("node:fs/promises");
  const hash = (value) => createHash("sha256").update(value).digest("hex");
  const source = await readFile(file, "utf8");
  const command = extractPowerShellCommand(source, "function Install-GeaScriptPair");
  const context = { head: "a".repeat(40), run: "123", attempt: "1", nonce: "b".repeat(32) };
  for (const [mode, expected] of Object.entries({
    valid: 0,
    binding: 40,
    hardware: 41,
    restricted: 42,
    occupied: 43,
    role: 50,
    length: 61,
    tampered: 51,
    signature: 63,
    marker: 52,
    replaced: 55,
  })) {
    const root = await mkdtemp(join(tmpdir(), "gea-script-deploy-"));
    try {
      const target = join(root, "GEA Win11-" + context.nonce);
      if (mode === "occupied") await mkdir(target);
      const files = [];
      for (const [role, path] of [
        ["guest", "normal-first.ps1"],
        ["standard", "360-standard-user.ps1"],
      ]) {
        const content = "TEST_" + role;
        const pathOnMedia = join(root, path);
        await writeFile(
          pathOnMedia,
          mode === "tampered" && role === "guest" ? "TEST_WRONG" : content,
        );
        if (mode === "marker" && role === "guest" && process.platform === "win32")
          await writeFile(pathOnMedia + ":Zone.Identifier", "[ZoneTransfer]\r\nZoneId=3\r\n");
        await chmod(pathOnMedia, 0o444);
        files.push({ role, path, sha256: hash(content), bytes: content.length });
      }
      if (mode === "role") files.push({ ...files[0] });
      if (mode === "length") files[1].bytes++;
      const manifest = JSON.stringify({
        schema: "gea-win11-normal/v1",
        ...context,
        vmId: "51c460cc-4be6-4548-9f68-cad35cd897ec",
        files,
      });
      await writeFile(join(root, "manifest.json"), manifest);
      const a = command.indexOf("$drive=[IO.DriveInfo]"),
        b = command.indexOf("$manifest=Join-Path");
      assert.ok(a > 0 && b > a);
      const code = (command.slice(0, a) + command.slice(b))
        .replace("%~dp0", root.replaceAll("'", "''"))
        .replace("[Environment]::GetFolderPath('ProgramFiles')", "$env:GEA_TEST_ROOT")
        .replace("[IO.DriveInfo]::new($parent).DriveFormat", "'NTFS'")
        .replace("Assert-GeaProtected $target", "")
        .replace("Assert-GeaProtected $to", "")
        .replace(
          "[IO.File]::Exists($from+':Zone.Identifier')",
          process.platform === "win32"
            ? "@(Get-Item -LiteralPath $from -Stream * -ErrorAction Stop | Where-Object {$_.Stream -ne ':$DATA'}).Count"
            : mode === "marker"
              ? "$true"
              : "[IO.File]::Exists($from+':Zone.Identifier')",
        )
        .replace(
          "Get-Item -LiteralPath $to -Stream * -ErrorAction Stop",
          process.platform === "win32"
            ? "Get-Item -LiteralPath $to -Stream * -ErrorAction Stop"
            : "[pscustomobject]@{Stream=':$DATA'}",
        )
        .replace(
          "[IO.File]::Copy($from,$to,$false)",
          mode === "replaced"
            ? "[IO.File]::WriteAllText($to,'TEST_CHANGED')"
            : "[IO.File]::Copy($from,$to,$false)",
        );
      assert.ok(!code.includes("GetFolderPath('ProgramFiles')"));
      const probes = `function Get-CimInstance {[pscustomobject]@{Name='GEA-VM';Manufacturer='QEMU';Model='GEA-WIN11-NORMAL';UUID='${mode === "hardware" ? "wrong" : "51c460cc-4be6-4548-9f68-cad35cd897ec"}';IdentifyingNumber='GEA-WIN11-'+$env:GEA_BOOT_NONCE;ProductType=1;BuildNumber='22631';Caption='Windows 11'}};function Get-ExecutionPolicy {param($Scope)if($Scope){'Undefined'}else{'${mode === "restricted" ? "AllSigned" : "RemoteSigned"}'}};function Get-AuthenticodeSignature {param($LiteralPath)[pscustomobject]@{Status=if('${mode}'-eq 'signature' -and $LiteralPath-like '*360-standard*'){'NotTrusted'}else{'NotSigned'}}};`;
      const result = spawnSync(pwsh, ["-NoProfile", "-NonInteractive", "-Command", probes + code], {
        encoding: "utf8",
        timeout: 15000,
        env: {
          ...process.env,
          GEA_BOOT_HEAD: context.head,
          GEA_BOOT_RUN: context.run,
          GEA_BOOT_ATTEMPT: context.attempt,
          GEA_BOOT_NONCE: context.nonce,
          GEA_BOOT_MEDIA: mode === "binding" ? "c".repeat(64) : hash(manifest),
          GEA_WIN11_SCRIPTS: target,
          GEA_TEST_ROOT: root,
        },
      });
      assert.equal(result.status, expected, mode + processSummary(result));
      assert.equal(result.stdout + result.stderr, "");
      if (!expected)
        for (const row of files)
          assert.equal(hash(await readFile(join(target, row.path))), row.sha256);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }
});
