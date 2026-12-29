import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { parse } from "yaml";
import {
  windowsNativeEntrypoints,
  windowsNativeInput,
  windowsUpdateImpact,
  windowsUpdateScope,
  verifyWindowsUpdateResult,
} from "./ci-windows-update.mjs";
import { assessHostedBudget } from "./quality-hosted-budget.mjs";

test("native update impact covers implementation, fixture and gate changes without unrelated work", () => {
  for (const file of [
    "src/host/plugin-update-controller.ts",
    "src/host/plugin-update-windows.ts",
    "src/host/plugin-release-source.ts",
    "src/shared/plugin-update-state.ts",
    "src/shared/plugin-release.mjs",
    "tests/plugin-update-windows.native.mjs",
    "tests/plugin-update-install.contract.mjs",
    "tests/fixtures/plugin-updates/pnpm-profile.mjs",
    "scripts/check-windows-plugin-update.mjs",
    "scripts/ci-windows-update.mjs",
    "package.json",
    "pnpm-lock.yaml",
    ".github/workflows/quality.yml",
  ])
    assert.deepEqual(windowsUpdateImpact([file]), { applicable: true, matched: [file] });
  assert.deepEqual(windowsUpdateImpact(["README.md", "src/host/knowledge-mcp.ts"]), {
    applicable: false,
    matched: [],
  });
  for (const files of [undefined, ["../src/host/plugin-update-windows.ts"], ["a\nb"]])
    assert.throws(() => windowsUpdateImpact(files), /WINDOWS_UPDATE_DIFF_REQUIRED/);
});

test("native impact includes every local dependency of the real runner, controller and fixture", async () => {
  const result = await build({
    absWorkingDir: fileURLToPath(new URL("..", import.meta.url)),
    entryPoints: [
      "scripts/check-windows-plugin-update.mjs",
      ...Object.values(windowsNativeEntrypoints),
    ],
    outdir: ".runtime/windows-update-impact-test",
    bundle: true,
    packages: "external",
    platform: "node",
    format: "esm",
    write: false,
    metafile: true,
    logLevel: "silent",
  });
  const dependencies = Object.keys(result.metafile.inputs).map((file) =>
    file.replaceAll("\\", "/"),
  );
  assert.ok(dependencies.includes("src/host/plugin-release-source.ts"));
  for (const file of dependencies)
    assert.equal(windowsUpdateImpact([file]).applicable, true, `uncovered native input: ${file}`);
});

test("scope binds the real head and full diff including removal, without a branch-name exception", (t) => {
  const root = mkdtempSync(join(tmpdir(), "gea-windows-scope-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const git = (...args) => execFileSync("git", ["-C", root, ...args], { encoding: "utf8" }).trim();
  const commit = () => {
    git("add", "-A");
    git(
      "-c",
      "user.name=fixture",
      "-c",
      "user.email=fixture@example.invalid",
      "commit",
      "-qm",
      "fixture",
    );
    return git("rev-parse", "HEAD");
  };
  git("init", "-q");
  mkdirSync(join(root, "src/host"), { recursive: true });
  writeFileSync(join(root, "src/host/plugin-update-windows.ts"), "export {};\n");
  const base = commit();
  writeFileSync(join(root, "README.md"), "Documentation\n");
  const documentation = commit();
  assert.equal(windowsUpdateScope({ root, head: documentation, base }).applicable, false);
  rmSync(join(root, "src/host/plugin-update-windows.ts"));
  const head = commit();
  const scope = windowsUpdateScope({ root, head, base: documentation });
  assert.deepEqual(scope.matched, ["src/host/plugin-update-windows.ts"]);
  assert.equal(scope.sourceHead, head);
  assert.equal(scope.runtime.coreHead, windowsNativeInput.coreHead);
  assert.throws(() => windowsUpdateScope({ root, head: documentation, base }), /EVENT_MISMATCH/);
  assert.throws(() => windowsUpdateScope({ root, head, base: "main" }), /COMMITS_REQUIRED/);
});

test("quality awaits the native or explicit not-applicable job and records its fixed runtime scope", () => {
  const workflow = parse(
    readFileSync(new URL("../.github/workflows/quality.yml", import.meta.url), "utf8"),
  );
  const native = workflow.jobs["windows-plugin-update"];
  assert.equal(native.needs, "candidate-scope");
  assert.match(native["runs-on"], /windows-applicable.*windows-2025.*ubuntu-latest/);
  assert.equal(native.if, undefined);
  assert.ok(workflow.jobs["candidate-quality"].needs.includes("windows-plugin-update"));
  assert.equal(
    native.env.QUALITY_WINDOWS_APPLICABLE,
    "${{ needs.candidate-scope.outputs.windows-applicable }}",
  );
  assert.ok(native.steps.some((step) => step.run === "node scripts/ci-windows-update.mjs"));
  const execute = native.steps.find((step) =>
    step.run?.includes("node scripts/check-windows-plugin-update.mjs"),
  );
  assert.equal(execute.if, "needs.candidate-scope.outputs.windows-applicable == 'true'");
  const preserve = native.steps.find(
    (step) => step.name === "Preserve Windows scope and native outcome",
  );
  assert.equal(preserve.shell, "bash");
  assert.match(preserve.run, /windows-update-scope\.json/);
  assert.match(windowsNativeInput.coreHead, /^[a-f0-9]{40}$/);
  assert.match(windowsNativeInput.installerSha256, /^[a-f0-9]{64}$/);
  assert.equal(new URL(windowsNativeInput.installerUrl).protocol, "https:");
  assert.match(windowsNativeInput.acceptance, /not current-Core joint/);
});

test("native failure, cancellation, omission and skipped jobs cannot satisfy the final functional gate", () => {
  const expected = {
    repository: "CleverC2200/dsh-gea-plugin",
    runId: 1,
    runAttempt: 1,
    headSha: "a".repeat(40),
  };
  const at = "2026-10-18T00:00:00Z";
  const finished = "2026-10-18T00:00:01Z";
  const job = (name, id, conclusion) => ({
    id,
    name,
    run_id: 1,
    run_attempt: 1,
    head_sha: expected.headSha,
    status: "completed",
    conclusion,
    started_at: at,
    completed_at: finished,
  });
  for (const conclusion of ["success", "failure", "cancelled", "skipped", null]) {
    const jobs = [
      job("candidate-quality", 1, "success"),
      ...(conclusion ? [job("windows-plugin-update", 2, conclusion)] : []),
    ];
    const result = assessHostedBudget({
      requiredJobs: ["windows-plugin-update"],
      finalJobName: "candidate-quality",
      mode: "completed",
      now: finished,
      snapshot: {
        schemaVersion: 1,
        expected,
        observedAt: finished,
        pagination: { complete: true, totalCount: jobs.length, pageCount: 1, perPage: 100 },
        run: {
          id: 1,
          run_attempt: 1,
          head_sha: expected.headSha,
          status: "completed",
          conclusion: "success",
          created_at: at,
          run_started_at: at,
          updated_at: finished,
        },
        jobs,
      },
    });
    assert.equal(result.functional.status === "passed", conclusion === "success");
  }
});

test("Windows applicability and native receipts cannot borrow a different frozen tuple or old runtime", (t) => {
  const directory = mkdtempSync(join(tmpdir(), "gea-windows-receipt-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const sources = ["dsh-gea-plugin", "dsh-agent-manage", "dsh-agent-workbench"].map((repo, i) => ({
    repo,
    head: String(i + 1).repeat(40),
  }));
  const expected = { sources, groupId: "group" };
  const scope = {
    schemaVersion: 1,
    applicable: false,
    sourceHead: sources[0].head,
    runtime: windowsNativeInput,
    group: { groupId: "group", repositories: sources },
  };
  const write = () =>
    writeFileSync(join(directory, "windows-update-scope.json"), JSON.stringify(scope));
  write();
  assert.equal(verifyWindowsUpdateResult({ directory, expected }).status, "not-applicable");
  scope.group.groupId = "old";
  write();
  assert.throws(
    () => verifyWindowsUpdateResult({ directory, expected }),
    /WINDOWS_UPDATE_RECEIPT_REJECTED/,
  );
  scope.group.groupId = "group";
  scope.applicable = true;
  write();
  assert.throws(() => verifyWindowsUpdateResult({ directory, expected }), /ENOENT/);
  const native = {
    sourceHead: sources[0].head,
    platform: "win32",
    exitCode: 0,
    coreHead: windowsNativeInput.coreHead,
    runtimeInstallerSha256: windowsNativeInput.installerSha256,
  };
  for (const exitCode of [0, 1]) {
    native.exitCode = exitCode;
    writeFileSync(join(directory, "result.json"), JSON.stringify(native));
    if (exitCode === 0)
      assert.equal(verifyWindowsUpdateResult({ directory, expected }).status, "passed");
    else
      assert.throws(
        () => verifyWindowsUpdateResult({ directory, expected }),
        /WINDOWS_UPDATE_RECEIPT_REJECTED/,
      );
  }
});

test("isolated Windows checks overlap and both must finish successfully", async () => {
  const { runWindowsChecks } = await import("./ci-windows-update.mjs");
  const root = mkdtempSync(join(tmpdir(), "win-checks-"));
  try {
    const worker = (name, peer, code) => ({
      name,
      executable: process.execPath,
      args: [
        "-e",
        `
        const fs = require('node:fs');
        const path = require('node:path');
        const signal = name => path.join(process.env.TEST_ROOT, name);
        fs.writeFileSync(signal('${name}'), 'started');
        const timer = setInterval(() => {
          if (!fs.existsSync(signal('${peer}'))) return;
          clearInterval(timer);
          setTimeout(() => {
            fs.writeFileSync(signal('${name}.done'), 'ok');
            process.exitCode = ${code};
          }, ${code ? 0 : 100});
        }, 10);
      `,
      ],
      env: { ...process.env, TEST_ROOT: root },
      timeout: 5000,
    });
    await assert.rejects(runWindowsChecks([]), /WINDOWS_CHECK_PAIR_REQUIRED/);
    await assert.rejects(
      runWindowsChecks([worker("a", "a", 0), worker("a", "a", 0)]),
      /WINDOWS_CHECK_PAIR_REQUIRED/,
    );
    await runWindowsChecks([worker("a", "b", 0), worker("b", "a", 0)]);
    await runWindowsChecks(
      [worker("desktop", "controller", 0), worker("legacy", "controller.done", 0)],
      worker("controller", "desktop", 0),
    );
    assert.ok(existsSync(join(root, "legacy.done")));
    await assert.rejects(
      runWindowsChecks(
        [worker("other", "bad", 0), worker("skip", "bad", 0)],
        worker("bad", "other", 1),
      ),
      /WINDOWS_CHECK_FAILED/,
    );
    assert.ok(existsSync(join(root, "other.done")));
    assert.ok(!existsSync(join(root, "skip")));
    const marker = join(root, "phase.done");
    const phase = worker("phase", "phase", 0);
    const dependent = worker("deferred", "phase.done", 0);
    dependent.args[1] = dependent.args[1].replace(
      "const timer",
      "if (!fs.existsSync(signal('phase.done'))) process.exit(17); const timer",
    );
    await runWindowsChecks([phase, worker("restored", "deferred.done", 0)], dependent, marker);
    await assert.rejects(
      runWindowsChecks(
        [worker("early-failure", "a", 1), worker("still-runs", "a", 0)],
        worker("diagnostics", "a", 0),
        join(root, "missing"),
      ),
      /WINDOWS_CHECK_FAILED/,
    );
    assert.ok(existsSync(join(root, "still-runs.done")));
    for (const code of [1, 2]) {
      const a = "a" + code;
      const b = "b" + code;
      await assert.rejects(
        runWindowsChecks([worker(a, b, code === 1 ? 1 : 0), worker(b, a, code === 2 ? 2 : 0)]),
        /WINDOWS_CHECK_FAILED/,
      );
      for (const name of [a, b])
        assert.equal(readFileSync(join(root, name + ".done"), "utf8"), "ok");
    }
    await assert.rejects(
      runWindowsChecks(
        [worker("slow", "absent", 0), worker("ok", "a", 0)].map((check) => ({
          ...check,
          timeout: check.name === "slow" ? 150 : 5000,
        })),
      ),
      /WINDOWS_CHECK_FAILED/,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("desktop cleanup by executable path cannot target the parallel legacy restarts", async (t) => {
  const { legacyExecutable } = await import("./ci-windows-update.mjs");
  const app = mkdtempSync(join(tmpdir(), "win-legacy-"));
  t.after(() => rmSync(app, { recursive: true, force: true }));
  const desktop = join(app, "GEA Desktop.exe");
  writeFileSync(desktop, "fixed executable");
  const legacy = await legacyExecutable(desktop);
  assert.notEqual(legacy.toLowerCase(), desktop.toLowerCase());
  assert.deepEqual(readFileSync(legacy), readFileSync(desktop));
  await assert.rejects(legacyExecutable(desktop), { code: "EEXIST" });
  writeFileSync(legacy, "independent");
  assert.equal(readFileSync(desktop, "utf8"), "fixed executable");
});

test("prefetched Windows runtime must exist and match its frozen digest before extraction", async (t) => {
  const { verifyWindowsInstaller } = await import("./ci-windows-update.mjs");
  const { createHash } = await import("node:crypto");
  const root = mkdtempSync(join(tmpdir(), "win-hash-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const installer = join(root, "installer.exe");
  const digest = createHash("sha256").update("pinned").digest("hex");
  await assert.rejects(verifyWindowsInstaller(installer, digest), { code: "ENOENT" });
  writeFileSync(installer, "pinned");
  await verifyWindowsInstaller(installer, digest);
  writeFileSync(installer, "different");
  await assert.rejects(verifyWindowsInstaller(installer, digest), /HASH_MISMATCH/);
  const workflow = parse(
    readFileSync(new URL("../.github/workflows/company-update.yml", import.meta.url), "utf8"),
  );
  const commands = workflow.jobs["windows-company-entry"].steps.map((s) => s.run).join("\n");
  assert.match(
    commands,
    /Start-ThreadJob[\s\S]+downloadWindowsInstaller\(windowsCompanyInput\)[\s\S]+npm install[\s\S]+Receive-Job[\s\S]+--company-desktop --prefetched/,
  );
});
