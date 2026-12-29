import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync, existsSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { selectCiTests } from "../../dsh-agent-workbench/scripts/ci-test-plan.mjs";

const businessCore = [
  "tests/controlled-execution.test.mjs",
  "tests/plugin-sql-cancel.test.mjs",
  "tests/business-page-grant.test.mjs",
  "tests/gateway-handshake.test.mjs",
  "scripts/runtime-environment.test.mjs",
  "tests/plugin-release-preflight.test.mjs",
  "tests/plugin-release.test.mjs",
  "tests/optional-companion-manifest.test.mjs",
].sort();

test("Windows installer and manual acceptance changes select the corresponding offline checks", (t) => {
  const fixture = resourceImpactFixture(t);
  const windows = "scripts/windows-complete-local/";
  const delivery = "scripts/delivery-events.test.mjs";
  const transfer = windows + "360-transfer.test.mjs";
  const recovery = windows + "installer-recovery.test.mjs";
  const update = windows + "windows-update.test.mjs";
  const checks = new Map([
    ["desktop/build/InstallShortcuts.cs", update],
    ["desktop/build/RollbackFiles.cs", recovery],
    [windows + "360-rollback.test.ps1", recovery],
    ["desktop/build/UpdateRecovery.cs", recovery],
    ["desktop/build/PostCommitRecovery.cs", recovery],
    ["desktop/build/UpdateInstallation.cs", recovery],
    ["desktop/build/ManagedInstallation.cs", recovery],
    ["desktop/build/WindowsCompiler.cs", update],
    ["desktop/build/msi-update.nsi", update],
    ["desktop/diagnostics/InstallerEvidence.cs", delivery],
    ["desktop/diagnostics/tests/LogRegression.cs", delivery],
    [windows + "windows-update.mjs", "scripts/desktop-release.test.mjs"],
    [windows + "resume-check.mjs", update],
    [windows + "resume-check.ps1", recovery],
    [windows + "360-matrix.test.ps1", delivery],
    [windows + "360-checkpoint.mjs", delivery],
    [".github/actions/360-checkpoint/index.mjs", delivery],
    [".github/actions/360-checkpoint/action.yml", delivery],
    [windows + "360-shortcut.test.ps1", update],
    [windows + "360-layout-changes.json", windows + "360-msi.test.mjs"],
    [windows + "360-transfer.mjs", transfer],
    [windows + "candidate-plugin.ps1", windows + "input.test.mjs"],
    [windows + "retry-smoke.nsi", recovery],
    [windows + "retry-smoke.ps1", recovery],
    [".github/workflows/verify-win11-installed.yml", transfer],
    [".github/workflows/verify-msi-recovery.yml", recovery],
    [".github/workflows/windows-360-probe.yml", delivery],
    [".github/workflows/delivery-fixtures.yml", transfer],
  ]);
  for (const file of checks.keys()) fixture.change(fixture.own, file);
  for (const sourceOnly of [true, false]) {
    const plan = fixture.plan({ sourceOnly });
    for (const [file, check] of checks) {
      assert.ok(plan.reasons[fixture.own.repo + "/" + file].includes(check), file);
      assert.equal(plan.files.filter((selected) => selected === check).length, 1, check);
    }
    assert.equal(plan.browser, false);
    assert.equal(plan.runtime, false);
  }
});

test("the native resource editor test prepares the Core desktop dependencies", (t) => {
  const file = "scripts/windows-complete-local/installer-recovery.test.mjs";
  const fixture = resourceImpactFixture(t, [file]);
  fixture.change(
    fixture.own,
    file,
    readFileSync(new URL("../" + file, import.meta.url), "utf8") + "\n",
  );
  const plan = fixture.plan({ sourceOnly: true });
  assert.ok(plan.files.includes(file));
  assert.equal(plan.sdk, true);
});

test("Win11 normal harness changes select only the corresponding offline guards", (t) => {
  const fixture = resourceImpactFixture(t);
  const regression = "scripts/windows-complete-local/win11-normal/workflow.test.mjs";
  for (const file of [
    ".github/workflows/verify-win11-normal.yml",
    ".github/workflows/observe-win11.yml",
    ".github/actions/observe-win11/action.yml",
    ".github/actions/observe-win11/index.mjs",
    "scripts/windows-complete-local/win11-normal/preflight.ps1",
    "scripts/windows-complete-local/win11-normal/host.py",
    "scripts/windows-complete-local/win11-normal/prepare.ps1",
    "scripts/windows-complete-local/win11-normal/normal-first.ps1",
    "scripts/windows-complete-local/win11-normal/first-command.runtime.mjs",
    "scripts/windows-complete-local/win11-normal/answer-bootstrap.runtime.mjs",
    "scripts/windows-complete-local/win11-normal/runtime-process.mjs",
  ])
    fixture.change(fixture.own, file);
  for (const sourceOnly of [true, false]) {
    const plan = fixture.plan({ sourceOnly });
    for (const file of [
      ".github/workflows/verify-win11-normal.yml",
      ".github/workflows/observe-win11.yml",
      ".github/actions/observe-win11/action.yml",
      ".github/actions/observe-win11/index.mjs",
      "scripts/windows-complete-local/win11-normal/preflight.ps1",
      "scripts/windows-complete-local/win11-normal/host.py",
      "scripts/windows-complete-local/win11-normal/prepare.ps1",
      "scripts/windows-complete-local/win11-normal/normal-first.ps1",
      "scripts/windows-complete-local/win11-normal/first-command.runtime.mjs",
      "scripts/windows-complete-local/win11-normal/answer-bootstrap.runtime.mjs",
      "scripts/windows-complete-local/win11-normal/runtime-process.mjs",
    ])
      assert.ok(plan.reasons[fixture.own.repo + "/" + file].includes(regression), file);
    assert.ok(
      plan.files.includes("scripts/windows-complete-local/win11-normal/first-command.test.mjs"),
    );
    assert.ok(
      !plan.files.some((file) => /win11-normal\/(?:.*\.runtime|runtime-process)\.mjs$/.test(file)),
    );
    for (const name of [
      "first-command.runtime.mjs",
      "answer-bootstrap.runtime.mjs",
      "runtime-process.mjs",
    ])
      assert.ok(
        plan.reasons[
          fixture.own.repo + "/scripts/windows-complete-local/win11-normal/" + name
        ].includes("scripts/windows-complete-local/win11-normal/first-command.test.mjs"),
      );
    assert.equal(plan.browser, false);
    assert.equal(plan.runtime, false);
  }
});

test("T4 readiness and fixture sources select their offline regressions", async (t) => {
  for (const [source, regression] of [
    [
      "scripts/windows-complete-local/360-managed-inventory.mjs",
      "scripts/windows-complete-local/resume-fixture.test.mjs",
    ],
    [
      "scripts/windows-complete-local/resume-fixture.mjs",
      "scripts/windows-complete-local/resume-fixture.test.mjs",
    ],
    [
      "scripts/windows-complete-local/resume-fixture.test.mjs",
      "scripts/windows-complete-local/resume-fixture.test.mjs",
    ],
    ["desktop/installation-readiness.cjs", "desktop/installation-readiness.test.cjs"],
    [
      "desktop/build/InstallationReadiness.cs",
      "scripts/windows-complete-local/windows-update.test.mjs",
    ],
    ["desktop/build/ReadinessChannel.cs", "scripts/windows-complete-local/windows-update.test.mjs"],
    ["desktop/build/InstallerSource.cs", "scripts/windows-complete-local/windows-update.test.mjs"],
    [
      "desktop/build/RebootContinuation.cs",
      "scripts/windows-complete-local/windows-update.test.mjs",
    ],
  ])
    await t.test(source, (t) => {
      const fixture = resourceImpactFixture(t, [regression], {
        desktop: source.startsWith("desktop/"),
      });
      fixture.change(fixture.own, source);
      for (const sourceOnly of [true, false]) {
        const plan = fixture.plan({ sourceOnly });
        assert.ok(
          plan.reasons[fixture.own.repo + "/" + source].includes(regression),
          JSON.stringify(plan),
        );
        assert.equal(plan.files.filter((file) => file === regression).length, 1);
        assert.equal(plan.browser, false);
        assert.equal(plan.runtime, false);
        assert.equal(plan.sdk, false);
      }
    });
});

test("R9 maintained helpers select offline behavior tests without a runtime SDK", async (t) => {
  const tests = [
    "scripts/windows-complete-local/r9/runtime.test.mjs",
    "scripts/windows-complete-local/r9/evidence.test.mjs",
  ];
  for (const source of [
    "scripts/windows-complete-local/r9.mjs",
    ...[
      "case.json",
      "runtime.mjs",
      "evidence.mjs",
      "windows-run.mjs",
      "seed-history.mjs",
      "install-old.mjs",
      "install.ps1",
    ].map((file) => "scripts/windows-complete-local/r9/" + file),
  ])
    await t.test(source, (t) => {
      const fixture = resourceImpactFixture(t, tests);
      fixture.change(fixture.own, source);
      const plan = fixture.plan({ sourceOnly: true });
      for (const file of tests)
        assert.equal(plan.files.filter((entry) => entry === file).length, 1, JSON.stringify(plan));
      assert.equal(plan.sdk, false);
    });
});

test("real package consumers declare their frozen candidate inputs before source-only execution", async (t) => {
  for (const file of [
    "scripts/package-smoke.test.mjs",
    "scripts/page-interaction-package.test.mjs",
  ])
    await t.test(file, (t) => {
      const fixture = resourceImpactFixture(t, [file, "tests/fixtures/source-window-inputs.mjs"]);
      fixture.change(
        fixture.own,
        file,
        readFileSync(new URL("../" + file, import.meta.url), "utf8") + "\n",
      );
      const plan = fixture.plan({ sourceOnly: true });
      assert.ok(plan.files.includes(file));
      assert.ok(plan.sourceWindowFiles.includes(file), JSON.stringify(plan));
      assert.equal(plan.sourceWindow, true);
      assert.equal(plan.sdk, true);
    });
});

test("desktop unit changes select their real CJS or MJS behavior without enabling Electron acceptance", async (t) => {
  for (const [source, regression] of [
    ["desktop/runtime-cookies.cjs", "desktop/runtime-cookies.test.cjs"],
    ["desktop/navigation.cjs", "desktop/navigation.test.cjs"],
    ["desktop/permissions.cjs", "desktop/permissions.test.mjs"],
    ["desktop/updates.mjs", "desktop/updates.test.mjs"],
    ["desktop/runtime-start.mjs", "desktop/runtime-start.test.mjs"],
    ["desktop/optimize-client-artifacts.mjs", "desktop/optimize-client-artifacts.test.mjs"],
  ])
    await t.test(source, (t) => {
      const fixture = resourceImpactFixture(t, ["scripts/desktop-gea-upgrade.test.mjs"], {
        desktop: true,
      });
      fixture.change(
        fixture.own,
        source,
        readFileSync(new URL("../" + source, import.meta.url), "utf8") + "\n",
      );
      const plan = fixture.plan();
      assert.equal(
        plan.files.filter((file) => file === regression).length,
        1,
        JSON.stringify(plan),
      );
      assert.ok(plan.reasons[`${fixture.own.repo}/${source}`].includes(regression));
      assert.ok(!plan.files.includes("desktop/startup-state.test.mjs"));
      assert.ok(!plan.files.includes("desktop/business-ready.test.mjs"));
      assert.ok(!plan.files.includes("desktop/update-speed-smoke.mjs"));
    });
});

test("desktop wrapper children have one execution owner instead of a second independent run", (t) => {
  const child = "desktop/company-bootstrap.test.mjs",
    owner = "scripts/desktop-gea-upgrade.test.mjs";
  const fixture = resourceImpactFixture(t, [owner], { desktop: true });
  fixture.change(
    fixture.own,
    child,
    readFileSync(new URL("../" + child, import.meta.url), "utf8") + "\n",
  );
  const plan = fixture.plan();
  assert.equal(plan.files.filter((file) => file === owner).length, 1);
  assert.ok(!plan.files.includes(child));
  assert.equal(plan.executedBy[child], owner);
});

test("desktop development launch changes select the existing runtime parity regression", (t) => {
  const regression = "scripts/desktop-dev.test.mjs";
  const fixture = resourceImpactFixture(t, [regression]);
  fixture.change(
    fixture.own,
    "scripts/desktop-dev.mjs",
    readFileSync(new URL("./desktop-dev.mjs", import.meta.url), "utf8"),
  );
  assert.deepEqual(fixture.plan({ sourceOnly: true }).files, [regression]);
});

test("bundled suite source changes select their complete upgrade owner once and keep full window admission in integration checks", (t) => {
  const owner = "scripts/desktop-gea-upgrade.test.mjs";
  const fixture = resourceImpactFixture(t, [owner], { desktop: true });
  for (const file of [
    "desktop/company-archives.mjs",
    "desktop/company-bootstrap.mjs",
    "desktop/company-gea-refresh.mjs",
  ])
    fixture.change(
      fixture.own,
      file,
      readFileSync(new URL("../" + file, import.meta.url), "utf8") + "\n",
    );
  const source = fixture.plan({ sourceOnly: true });
  assert.deepEqual(source.files, [owner]);
  for (const change of source.changes)
    assert.deepEqual(source.reasons[`${change.repo}/${change.file}`], [owner]);
  assert.ok(fixture.plan().files.includes("tests/window-launch-admission.test.mjs"));
});

test("environment transport changes select credential and DMS isolation behavior in source-only CI", (t) => {
  const fixture = resourceImpactFixture(t, [
    "tests/deployment-transport.test.mjs",
    "tests/fc-dms-default.test.mjs",
  ]);
  fixture.change(fixture.own, "src/host/deployment-transport.ts", "export const changed = true;\n");
  const plan = fixture.plan({ sourceOnly: true });
  assert.ok(plan.files.includes("tests/deployment-transport.test.mjs"));
  assert.ok(plan.files.includes("tests/fc-dms-default.test.mjs"));
  assert.ok(!plan.files.includes("tests/unrelated.test.mjs"));
});

test("a docs-only change declares no source, browser or runtime obligation", (t) => {
  const fixture = resourceImpactFixture(t);
  fixture.change(fixture.own, "README.md", "Changed documentation\n");
  const plan = fixture.plan();
  assert.equal(plan.applicability, "docs");
  assert.deepEqual(plan.required, businessCore);
  assert.deepEqual(plan.files, []);
  assert.equal(plan.browser, false);
  assert.equal(plan.runtime, false);
});

test("engineering source, dynamic commands and configuration reselect the original contracts", async (t) => {
  const { repositories, put, commit } = temporaryGitRepositories(t);
  for (const entry of repositories) {
    const source = new URL(
      entry.repo === "dsh-gea-plugin" ? "../" : "../../" + entry.repo + "/",
      import.meta.url,
    );
    const files = execFileSync(
      "git",
      [
        "ls-files",
        "scripts",
        ...(entry.repo === "dsh-gea-plugin"
          ? [
              "tests",
              "desktop",
              ".github",
              "package.json",
              "pnpm-lock.yaml",
              "tsconfig.json",
              "tsconfig.official.json",
              ".oxlintrc.json",
              ".oxfmtrc.json",
              ".qualityignore",
              "quality-baseline.json",
            ]
          : []),
      ],
      { cwd: source, encoding: "utf8" },
    )
      .trim()
      .split("\n");
    for (const file of files)
      if (existsSync(new URL(file, source)))
        put(entry.path, file, readFileSync(new URL(file, source)));
    entry.head = commit(entry.path);
  }
  const own = repositories[2];
  put(own.path, "scripts/quality-peer-baseline.json", JSON.stringify({ repositories }));
  own.head = commit(own.path);
  const base = own.head;
  const delivery = ["check", "integrity", "readiness", "runtime", "continuation"].map(
    (name) => "scripts/delivery-" + name + ".test.mjs",
  );
  const cases = [
    [
      2,
      "scripts/quality-peer-baseline.json",
      ["scripts/run-quality-ci.test.mjs", "scripts/run-quality-ci-stages.test.mjs"],
    ],
    [
      0,
      "scripts/quality-peer-baseline.json",
      ["scripts/run-quality-ci.test.mjs", "scripts/run-quality-ci-stages.test.mjs"],
    ],
    [
      1,
      "scripts/quality-peer-baseline.json",
      ["scripts/run-quality-ci.test.mjs", "scripts/run-quality-ci-stages.test.mjs"],
    ],
    [2, "scripts/run-quality-checks.mjs", ["scripts/run-quality-checks.test.mjs"]],
    [2, "scripts/hosted-sdk-capacity.mjs", ["scripts/hosted-sdk-capacity.test.mjs"]],
    [2, "scripts/quality.mjs", ["scripts/quality.test.mjs", "scripts/quality-policy.test.mjs"]],
    [
      2,
      "scripts/run-quality-ci.mjs",
      ["scripts/run-quality-ci.test.mjs", "scripts/run-quality-ci-stages.test.mjs"],
    ],
    [2, "scripts/quality-upstreams.mjs", ["scripts/quality-upstreams.test.mjs"]],
    [
      2,
      "scripts/quality-runner-environment.mjs",
      [
        "scripts/quality-runner-environment.test.mjs",
        "scripts/quality-worker-early.test.mjs",
        "scripts/quality-worker-inputs.test.mjs",
        "scripts/quality-worker-install.test.mjs",
        "scripts/quality-prepared-inputs.test.mjs",
      ],
    ],
    [2, "scripts/quality-test-reporter.mjs", ["scripts/quality-test-reporter.test.mjs"]],
    [2, "scripts/quality-workbench.mjs", ["scripts/quality-workbench.test.mjs"]],
    [2, "scripts/run-quality-full.mjs", ["scripts/run-quality-full.test.mjs"]],
    [
      2,
      "scripts/start-isolated-validation.mjs",
      ["tests/window-launch-admission.test.mjs", "tests/source-selection-start.test.mjs"],
    ],
    [2, "scripts/source-combination-integrity.mjs", ["tests/source-integrity.test.mjs"]],
    [2, "scripts/delivery-check.mjs", delivery],
    [2, "scripts/run-quality-fast.mjs", ["scripts/run-quality-checks.test.mjs"]],
    [
      2,
      "scripts/quality-ci-stages.mjs",
      ["scripts/run-quality-ci.test.mjs", "scripts/run-quality-ci-stages.test.mjs"],
    ],
    [
      2,
      "tests/fixtures/source-window.mjs",
      ["tests/window-launch-admission.test.mjs", "tests/source-selection-start.test.mjs"],
    ],
    [2, ".oxlintrc.json", ["scripts/quality.test.mjs", "scripts/quality-policy.test.mjs"]],
    [2, ".oxfmtrc.json", ["scripts/quality.test.mjs", "scripts/quality-policy.test.mjs"]],
    [2, ".qualityignore", ["scripts/quality.test.mjs", "scripts/quality-policy.test.mjs"]],
    [2, "quality-baseline.json", ["scripts/quality.test.mjs", "scripts/quality-policy.test.mjs"]],
    [
      2,
      "scripts/quality-upstreams.json",
      ["scripts/quality-upstreams.test.mjs", "scripts/run-quality-ci-stages.test.mjs"],
    ],
    [
      2,
      "scripts/supported-cores.json",
      ["scripts/quality-workbench.test.mjs", "tests/window-launch-admission.test.mjs"],
    ],
    [2, "scripts/fixtures/quality-ci-commands.mjs", ["scripts/run-quality-ci-stages.test.mjs"]],
    [
      2,
      "scripts/fixtures/quality-browser-install.cjs",
      [
        "scripts/quality-worker-early.test.mjs",
        "scripts/quality-worker-inputs.test.mjs",
        "scripts/quality-worker-install.test.mjs",
        "scripts/run-quality-ci-stages.test.mjs",
      ],
    ],
    [
      2,
      "package.json",
      [
        "scripts/quality-policy.test.mjs",
        "scripts/quality.test.mjs",
        "scripts/run-quality-ci.test.mjs",
        "scripts/run-quality-full.test.mjs",
        "tests/window-launch-admission.test.mjs",
      ],
    ],
    [
      2,
      "pnpm-lock.yaml",
      [
        "scripts/quality-policy.test.mjs",
        "scripts/run-quality-ci.test.mjs",
        "tests/window-launch-admission.test.mjs",
      ],
    ],
    [
      2,
      "tsconfig.official.json",
      ["scripts/run-quality-ci.test.mjs", "tests/window-launch-admission.test.mjs"],
    ],
    [
      2,
      ".github/workflows/quality.yml",
      ["scripts/run-quality-ci.test.mjs", "scripts/run-quality-ci-stages.test.mjs"],
    ],
    [
      2,
      ".github/workflows/compatibility.yml",
      ["scripts/run-quality-ci.test.mjs", "scripts/run-quality-ci-stages.test.mjs"],
    ],
    [2, ".github/workflows/delivery-fixtures.yml", ["scripts/delivery-events.test.mjs"]],
    [
      0,
      "scripts/ci-test-plan.mjs",
      ["scripts/run-quality-ci.test.mjs", "scripts/run-quality-ci-stages.test.mjs"],
    ],
    [
      0,
      "scripts/candidate-input.mjs",
      [
        "scripts/run-quality-ci.test.mjs",
        "scripts/run-quality-ci-stages.test.mjs",
        "tests/window-launch-admission.test.mjs",
        "tests/source-selection-start.test.mjs",
      ],
    ],
    [0, "scripts/check-agent-knowledge.mjs", ["scripts/run-quality-ci-stages.test.mjs"]],
    [0, "scripts/inventory_warehouse_scope.py", []],
    [0, "scripts/test_fc_plan_template_snapshot.py", []],
    [0, "scripts/test_fc_summary.py", []],
    [0, "scripts/test_inventory_warehouse_scope.py", []],
    [0, "scripts/update-fc-warehouse-exceptions.py", []],

    [1, "scripts/prepare-official-sdk.mjs", ["scripts/run-quality-ci-stages.test.mjs"]],
    [1, "scripts/sdk-artifact-cache.mjs", ["scripts/run-quality-ci-stages.test.mjs"]],
  ];
  for (const [index, file, expected] of cases)
    await t.test(repositories[index].repo + "/" + file, () => {
      const entry = repositories[index];
      put(entry.path, file, readFileSync(join(entry.path, file), "utf8") + "\n");
      entry.head = commit(entry.path);
      const plan = selectCiTests({ repositories, repo: own.repo, base });
      const selected = plan.reasons[entry.repo + "/" + file];
      for (const regression of expected)
        assert.ok(selected.includes(regression), JSON.stringify({ file, regression, selected }));
      assert.deepEqual(plan.required, businessCore);
    });
});

function temporaryGitRepositories(t) {
  const directory = mkdtempSync(join(tmpdir(), "gea-ci-impact-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const git = (path, ...args) =>
    execFileSync("git", ["-C", path, ...args], { encoding: "utf8" }).trim();
  const put = (root, file, content) => {
    mkdirSync(dirname(join(root, file)), { recursive: true });
    writeFileSync(join(root, file), content);
  };
  const commit = (path) => {
    git(path, "add", ".");
    git(
      path,
      "-c",
      "user.name=Fixture",
      "-c",
      "user.email=fixture@invalid",
      "commit",
      "-qm",
      "Input",
    );
    return git(path, "rev-parse", "HEAD");
  };
  const repositories = ["dsh-agent-workbench", "dsh-agent-manage", "dsh-gea-plugin"].map((repo) => {
    const path = join(directory, repo);
    mkdirSync(path);
    git(path, "init", "-q");
    return { repo, path };
  });
  return { repositories, put, commit };
}

function resourceImpactFixture(
  t,
  authoredFiles = [],
  { desktop = false, realSources = false } = {},
) {
  const { repositories, put, commit } = temporaryGitRepositories(t);
  for (const entry of repositories) {
    put(entry.path, "README.md", "Fixture source\n");
    entry.head = commit(entry.path);
  }
  const own = repositories[2];
  const policy = JSON.parse(readFileSync(new URL("./ci-test-policy.json", import.meta.url)));
  if (!desktop) {
    policy.tests = policy.tests.filter((pattern) => !pattern.startsWith("desktop/"));
    delete policy.testOwners;
  }
  put(own.path, "scripts/ci-test-policy.json", JSON.stringify(policy));
  put(own.path, "scripts/quality-peer-baseline.json", JSON.stringify({ repositories }));
  for (const file of new Set([
    ...policy.required,
    ...Object.keys(policy.sourceFixtures ?? {}),
    ...(policy.versionTests ?? []),
    ...(policy.companionPeerTests ?? []),
    ...policy.tests.filter((file) => !file.includes("*")),
    ...policy.rules.flatMap((rule) => rule.tests),
    ...policy.browserFixtures,
    "scripts/ci-policy-impact.test.mjs",
    "scripts/quality-prepared-inputs.test.mjs",
    "tests/sales-plan-action.test.mjs",
    "tests/branch-stock-ability-web.test.mjs",
    "tests/page-interaction-workbenches.test.mjs",
    "tests/unrelated.test.mjs",
    "tests/unrelated.contract.mjs",
    "tests/plugin-update-detail.browser.mjs",
    ...authoredFiles,
  ]))
    put(
      own.path,
      file,
      authoredFiles.includes(file) || (desktop && file.startsWith("desktop/"))
        ? readFileSync(new URL("../" + file, import.meta.url))
        : "export const fixture = true;\n",
    );
  if (realSources)
    for (const entry of repositories) {
      const source = new URL(
        entry.repo === "dsh-gea-plugin" ? "../" : "../../" + entry.repo + "/",
        import.meta.url,
      );
      const files = execFileSync("git", ["ls-files"], { cwd: source, encoding: "utf8" })
        .trim()
        .split("\n");
      for (const file of files)
        if (
          /\.(?:[cm]?[jt]sx?|json|ya?ml|css|html)$/.test(file) &&
          !/\.(?:test\.[cm]?[jt]sx?|(?:contract|browser)\.mjs)$/.test(file) &&
          existsSync(new URL(file, source))
        )
          put(entry.path, file, readFileSync(new URL(file, source)));
      entry.head = commit(entry.path);
    }
  put(own.path, "scripts/ci-test-policy.json", JSON.stringify(policy));
  put(own.path, "scripts/quality-peer-baseline.json", JSON.stringify({ repositories }));
  own.head = commit(own.path);
  const base = own.head;
  return {
    own,
    repositories,
    peer: repositories[0],
    policy,
    change(entry, file, value = "Changed resource\n") {
      put(entry.path, file, value);
      entry.head = commit(entry.path);
    },
    plan: (options = {}) =>
      selectCiTests({
        repositories,
        repo: own.repo,
        base,
        testOwners: policy.testOwners,
        ...options,
      }),
  };
}

const workbenchBuildContracts = [
  "scripts/quality-prepared-inputs.test.mjs",
  "scripts/quality-workbench.test.mjs",
  "scripts/run-quality-ci-stages.test.mjs",
];

test("official input changes select the real consumer for peer plans and local source plans", (t) => {
  for (const repo of ["dsh-agent-workbench", "dsh-gea-plugin"]) {
    const fixture = resourceImpactFixture(t);
    const entry = fixture.repositories.find((entry) => entry.repo === repo);
    const file =
      repo === "dsh-agent-workbench"
        ? "scripts/verify-official-input.mjs"
        : "scripts/check-workbench.mjs";
    fixture.change(entry, file, "export const changed = true;\n");
    for (const sourceOnly of repo === "dsh-gea-plugin" ? [false, true] : [false]) {
      const plan = fixture.plan({ sourceOnly });
      assert.ok(plan.files.includes("scripts/check-workbench.test.mjs"), JSON.stringify(plan));
    }
  }
});

test("Workbench compiled version changes select loaded Host and client identity contracts", (t) => {
  const fixture = resourceImpactFixture(t);
  const file = "src/plugin-package-version.ts";
  fixture.change(
    fixture.peer,
    file,
    'export const pluginPackageVersion = Object.freeze({ name: "@cleverc2200/dsh-agent-workbench", version: "0.1.13" });\n',
  );
  const plan = fixture.plan();
  const contract = "tests/plugin-update-integration.contract.mjs";
  assert.deepEqual(plan.changes, [{ repo: fixture.peer.repo, file }]);
  assert.deepEqual(plan.reasons[fixture.peer.repo + "/" + file], [contract]);
  assert.deepEqual(plan.files, [...businessCore, contract].sort());
  fixture.change(fixture.peer, "src/plugin-package-version-extra.ts");
  assert.throws(() => fixture.plan(), /CI_TEST_IMPACT_UNMAPPED/);
});

test("Workbench build commands select prepared assets, frozen transport and build failure contracts", async (t) => {
  for (const name of [
    "build",
    "build-aps-metrics",
    "build-customer-prototype",
    "build-dms-prototype",
    "build-inventory",
    "build-order-fulfillment",
    "build-output",
    "build-static-authors",
    "static-author-provenance",
  ]) {
    await t.test(name, (t) => {
      const fixture = resourceImpactFixture(t);
      const file = `scripts/${name}.mjs`;
      assert.equal(existsSync(join(fixture.peer.path, file)), false);
      fixture.change(fixture.peer, file, "export const fixture = true;\n");
      const plan = fixture.plan();
      assert.deepEqual(plan.changes, [{ repo: fixture.peer.repo, file }]);
      assert.deepEqual(plan.reasons[fixture.peer.repo + "/" + file], workbenchBuildContracts);
      assert.deepEqual(plan.required, businessCore);
      assert.deepEqual(plan.files, [...businessCore, ...workbenchBuildContracts].sort());
    });
  }
});

test("named peer-private CI inputs select no GEA execution without an actual consumer", async (t) => {
  for (const [repo, files] of [
    [
      "dsh-agent-workbench",
      ["quality.mjs", "run-quality-ci.mjs", "run-quality-fast.mjs", "ci-test-policy.json"],
    ],
    [
      "dsh-agent-manage",
      [
        "check-preset-capabilities.mjs",
        "download-cache.mjs",
        "preset-test-lanes.mjs",
        "run-quality-ci.mjs",
        "write-ci-input.mjs",
        "ci-test-policy.json",
      ],
    ],
  ])
    for (const name of files) {
      await t.test(repo + "/" + name, (t) => {
        const fixture = resourceImpactFixture(t);
        const peer = fixture.repositories.find((entry) => entry.repo === repo);
        const file = `scripts/${name}`;
        fixture.change(
          peer,
          file,
          name.endsWith(".json") ? "{}\n" : "export const fixture = true;\n",
        );
        const plan = fixture.plan();
        assert.deepEqual(plan.changes, [{ repo, file }]);
        assert.deepEqual(plan.reasons[repo + "/" + file], []);
        assert.deepEqual(plan.required, businessCore);
        assert.deepEqual(plan.files, businessCore);
      });
    }
});

test("explicit peer CI mappings preserve additional executable GEA import consumers", async (t) => {
  for (const [repo, file, contracts] of [
    ["dsh-agent-workbench", "scripts/build-output.mjs", workbenchBuildContracts],
    ["dsh-agent-manage", "scripts/download-cache.mjs", []],
    ["dsh-agent-workbench", "scripts/run-quality-fast.mjs", []],
    [
      "dsh-agent-workbench",
      "scripts/check-agent-knowledge.mjs",
      ["scripts/run-quality-ci-stages.test.mjs"],
    ],
  ]) {
    await t.test(repo + "/" + file, (t) => {
      const fixture = resourceImpactFixture(t);
      const peer = fixture.repositories.find((entry) => entry.repo === repo);
      const consumer = "tests/additional-peer-consumer.test.mjs";
      fixture.change(peer, file, "export const fixture = true;\n");
      fixture.change(fixture.own, consumer, `import "../../${repo}/${file}";\n`);
      const plan = fixture.plan();
      assert.deepEqual(plan.reasons[repo + "/" + file], [...contracts, consumer].sort());
      assert.deepEqual(plan.required, businessCore);
      assert.deepEqual(plan.files, [...businessCore, ...contracts, consumer].sort());
    });
  }
});

test("peer CI mappings reject unowned adjacent command names", (t) => {
  for (const [repo, file] of [
    ["dsh-agent-workbench", "scripts/build-unowned.mjs"],
    ["dsh-agent-manage", "scripts/download-cache-unowned.mjs"],
    ["dsh-agent-manage", "scripts/run-quality-ci-unowned.mjs"],
    ["dsh-agent-workbench", "scripts/check-agent-knowledge-unowned.mjs"],
    ["dsh-agent-workbench", "scripts/run-quality-fast-unowned.mjs"],
    ["dsh-agent-manage", "scripts/write-ci-input-unowned.mjs"],
  ]) {
    const fixture = resourceImpactFixture(t);
    const peer = fixture.repositories.find((entry) => entry.repo === repo);
    fixture.change(peer, file, "export const fixture = true;\n");
    assert.throws(() => fixture.plan(), {
      message: "CI_TEST_IMPACT_UNMAPPED: " + repo + "/" + file,
    });
  }
});

test("Workbench page resources select GEA page grants and admitted asset integrity without unrelated tests", async (t) => {
  for (const [file, extra] of [
    [
      "business/inventory-aqkc/source/inventory-light-plugins/src/dsh-ui/DshButton.tsx",
      ["tests/source-integrity.test.mjs", "tests/branch-stock-ability-web.test.mjs"],
    ],
    [
      "business/inventory-dealer/source/inventory-light-plugins/src/dsh-ui/controls.module.css",
      ["tests/source-integrity.test.mjs", "tests/branch-stock-ability-web.test.mjs"],
    ],
    ["business/shared/author-questions.css", []],
    ["static/regional/source/index.html", ["tests/page-interaction-workbenches.test.mjs"]],
    ["static/category/plugin.json", []],
    ["theme/tokens.css", []],
    ["theme/html-defaults.css", []],
  ]) {
    await t.test(file, (t) => {
      const fixture = resourceImpactFixture(t);
      fixture.change(fixture.peer, file);
      const plan = fixture.plan();
      assert.deepEqual(plan.changes, [{ repo: fixture.peer.repo, file }]);
      assert.deepEqual(
        plan.reasons[fixture.peer.repo + "/" + file],
        [
          "scripts/quality-workbench.test.mjs",
          "tests/business-page-grant.test.mjs",
          ...extra,
        ].sort(),
      );
      assert.deepEqual(plan.required, [...fixture.policy.required].sort());
      assert.deepEqual(
        plan.files,
        [
          ...new Set([...fixture.policy.required, "scripts/quality-workbench.test.mjs", ...extra]),
        ].sort(),
      );
      assert.ok(!plan.files.includes("tests/unrelated.test.mjs"));
      assert.ok(!plan.files.includes("tests/unrelated.contract.mjs"));
    });
  }
});

test("a policy-only source change selects this impact regression despite its exclusive rule", (t) => {
  const fixture = resourceImpactFixture(t);
  fixture.change(
    fixture.own,
    "scripts/ci-test-policy.json",
    JSON.stringify(fixture.policy, null, 2),
  );
  const plan = fixture.plan();
  assert.deepEqual(plan.reasons[fixture.own.repo + "/scripts/ci-test-policy.json"], [
    "scripts/ci-policy-impact.test.mjs",
    "scripts/run-quality-ci.test.mjs",
    "tests/sales-plan-action.test.mjs",
    "tests/window-launch-admission.test.mjs",
  ]);
  assert.deepEqual(
    plan.files,
    [
      ...fixture.policy.required,
      "scripts/ci-policy-impact.test.mjs",
      "scripts/run-quality-ci.test.mjs",
      "tests/window-launch-admission.test.mjs",
      "tests/sales-plan-action.test.mjs",
    ].sort(),
  );
});

test("unmapped Workbench source still rejects selection", (t) => {
  const fixture = resourceImpactFixture(t);
  fixture.change(fixture.peer, "src/unowned-source.ts");
  assert.throws(
    () => fixture.plan(),
    /CI_TEST_IMPACT_UNMAPPED: dsh-agent-workbench\/src\/unowned-source\.ts/,
  );
});

test("Workbench inventory SQL scripts select source assembly contracts while unknown Python still rejects", async (t) => {
  const contracts = ["scripts/quality-workbench.test.mjs", "tests/source-assembly.test.mjs"];
  for (const name of [
    "test_batch_age_lists",
    "test_qll_structure",
    "update-batch-age-lists",
    "update-fc-list-completion",
    "update-qll-list-completion",
  ])
    await t.test(name, (t) => {
      const fixture = resourceImpactFixture(t);
      const file = `scripts/${name}.py`;
      fixture.change(fixture.peer, file);
      const plan = fixture.plan();
      assert.deepEqual(plan.changes, [{ repo: fixture.peer.repo, file }]);
      assert.deepEqual(plan.reasons[fixture.peer.repo + "/" + file], contracts);
      assert.deepEqual(plan.required, businessCore);
      assert.deepEqual(plan.files, [...businessCore, ...contracts].sort());
    });
  const fixture = resourceImpactFixture(t);
  const file = "scripts/update-batch-age-lists-unowned.py";
  fixture.change(fixture.peer, file);
  assert.throws(() => fixture.plan(), {
    message: "CI_TEST_IMPACT_UNMAPPED: " + fixture.peer.repo + "/" + file,
  });
});

test("unknown own and peer commands cannot fall back to configuration tests", (t) => {
  for (const repo of ["dsh-gea-plugin", "dsh-agent-workbench", "dsh-agent-manage"]) {
    const fixture = resourceImpactFixture(t);
    const entry = fixture.repositories.find((entry) => entry.repo === repo);
    fixture.change(entry, "scripts/unowned-command.mjs", "export const value = 1;\n");
    assert.throws(() => fixture.plan(), /CI_TEST_IMPACT_UNMAPPED/);
  }
});

test("the prepared tar helper selects its CLI regression while an unknown Python source still rejects", (t) => {
  const fixture = resourceImpactFixture(t);
  fixture.change(
    fixture.own,
    "scripts/quality-prepared-inputs.test.mjs",
    'import {spawnSync} from "node:child_process"; spawnSync("python3", ["scripts/quality-prepared-tar.py"]);\n',
  );
  fixture.change(fixture.own, "scripts/quality-prepared-tar.py", "# changed tar implementation\n");
  const plan = fixture.plan();
  assert.deepEqual(plan.reasons[fixture.own.repo + "/scripts/quality-prepared-tar.py"], [
    "scripts/quality-prepared-inputs.test.mjs",
  ]);
  assert.ok(plan.files.includes("scripts/quality-prepared-inputs.test.mjs"));
  assert.ok(!plan.files.includes("tests/unrelated.test.mjs"));
  fixture.change(fixture.own, "scripts/unknown-transport.py", "# unmapped implementation\n");
  assert.throws(
    () => fixture.plan(),
    /CI_TEST_IMPACT_UNMAPPED: dsh-gea-plugin\/scripts\/unknown-transport\.py/,
  );
});

test("a missing mapped policy regression target still rejects selection", (t) => {
  const fixture = resourceImpactFixture(t);
  fixture.change(
    fixture.own,
    "scripts/ci-test-policy.json",
    JSON.stringify(fixture.policy, null, 2),
  );
  rmSync(join(fixture.own.path, "scripts/ci-policy-impact.test.mjs"));
  assert.throws(
    () => fixture.plan(),
    /CI_TEST_FILE_REQUIRED: scripts\/ci-policy-impact\.test\.mjs/,
  );
});

test("the dynamically loaded test reporter selects its real consumers while an unknown reporter rejects", (t) => {
  const fixture = resourceImpactFixture(t);
  writeFileSync(
    join(fixture.own.path, "scripts/quality-test-execution.test.mjs"),
    "export const fixture = true;\n",
  );
  fixture.change(
    fixture.own,
    "scripts/quality-test-reporter.mjs",
    "export default async function* reporter() {}\n",
  );
  const plan = fixture.plan();
  assert.deepEqual(plan.reasons[fixture.own.repo + "/scripts/quality-test-reporter.mjs"], [
    "scripts/quality-test-execution.test.mjs",
    "scripts/quality-test-reporter.test.mjs",
    "scripts/run-quality-ci-stages.test.mjs",
  ]);
  assert.ok(!plan.files.includes("tests/unrelated.test.mjs"));
  fixture.change(
    fixture.own,
    "scripts/unknown-reporter.mjs",
    "export default async function* reporter() {}\n",
  );
  assert.throws(
    () => fixture.plan(),
    /CI_TEST_IMPACT_UNMAPPED: dsh-gea-plugin\/scripts\/unknown-reporter\.mjs/,
  );
});

test("the Workbench sales-plan export selects GEA's actual approval transaction contract", (t) => {
  const fixture = resourceImpactFixture(t);
  fixture.change(fixture.peer, "src/sales-plan.ts", "export const fixture = true;\n");
  const plan = fixture.plan();
  assert.deepEqual(plan.reasons[fixture.peer.repo + "/src/sales-plan.ts"], [
    "tests/sales-plan-action.test.mjs",
  ]);
  assert.deepEqual(plan.required, [...fixture.policy.required].sort());
  assert.deepEqual(
    plan.files,
    [...fixture.policy.required, "tests/sales-plan-action.test.mjs"].sort(),
  );
});

test("company companion peer extensions select the real release and loading contracts", (t) => {
  const contracts = [
    "tests/optional-companion-manifest.test.mjs",
    "tests/plugin-release.test.mjs",
    "tests/plugin-release-preflight.test.mjs",
    "tests/published-runtime.test.mjs",
  ];
  const fixture = resourceImpactFixture(
    t,
    [...contracts, "tests/action-error-copy-web.test.mjs", "tests/gateway-handshake.test.mjs"],
    {
      realSources: true,
    },
  );
  const manifest = JSON.parse(readFileSync(join(fixture.own.path, "package.json")));
  for (const peer of fixture.repositories.slice(0, 2)) {
    const { name } = JSON.parse(readFileSync(join(peer.path, "package.json")));
    manifest.peerDependencies[name] += " || 99.0.0";
  }
  fixture.change(fixture.own, "package.json", JSON.stringify(manifest));
  const source = fixture.plan({ sourceOnly: true });
  assert.deepEqual(source.files, contracts.sort());
  assert.equal(source.changes[0].companionPeerOnly, true);
  assert.ok(fixture.plan().files.includes("tests/action-error-copy-web.test.mjs"));
  const original = JSON.parse(readFileSync(new URL("../package.json", import.meta.url)));
  const known = Object.keys(original.peerDependencies)[0];
  for (const [name, change] of [
    ["unknown peer", (value) => (value.peerDependencies["@unknown/peer"] = "1.0.0")],
    ["narrowed peer", (value) => (value.peerDependencies[known] = "99.0.0")],
    ["deleted peer", (value) => delete value.peerDependencies[known]],
    ["new dependency", (value) => (value.dependencies["new-package"] = "1.0.0")],
    ["unknown field", (value) => (value.futureField = true)],
  ]) {
    const value = structuredClone(manifest);
    change(value);
    fixture.change(fixture.own, "package.json", JSON.stringify(value));
    const conservative = fixture.plan({ sourceOnly: true });
    assert.ok(conservative.files.includes("tests/action-error-copy-web.test.mjs"), name);
    assert.ok(!conservative.changes[0].companionPeerOnly, name);
  }
  fixture.change(fixture.own, "package.json", JSON.stringify(manifest));
  fixture.change(
    fixture.own,
    "src/host/gateway-session.ts",
    readFileSync(new URL("../src/host/gateway-session.ts", import.meta.url), "utf8") + "\n",
  );
  const mixed = fixture.plan({ sourceOnly: true });
  assert.ok(mixed.files.includes("tests/gateway-handshake.test.mjs"));
  assert.ok(mixed.files.includes("tests/published-runtime.test.mjs"));
  fixture.change(
    fixture.own,
    "pnpm-lock.yaml",
    readFileSync(new URL("../pnpm-lock.yaml", import.meta.url), "utf8") + "\n",
  );
  const locked = fixture.plan({ sourceOnly: true });
  assert.ok(locked.files.includes("tests/action-error-copy-web.test.mjs"));
  assert.ok(!locked.changes.find((change) => change.file === "package.json").companionPeerOnly);
});

test("a package-only change retains affected tool and configuration contracts", (t) => {
  const fixture = resourceImpactFixture(t);
  fixture.change(fixture.own, "package.json", JSON.stringify({ name: "fixture-package" }));
  const plan = fixture.plan();
  const expected = [
    "scripts/quality-policy.test.mjs",
    "scripts/quality.test.mjs",
    "scripts/run-quality-ci.test.mjs",
    "scripts/run-quality-full.test.mjs",
    "tests/window-launch-admission.test.mjs",
  ];
  assert.deepEqual(plan.reasons[fixture.own.repo + "/package.json"], expected);
  assert.deepEqual(plan.files, [...fixture.policy.required, ...expected].sort());
});

for (const changed of [
  "src/plugin-detail-updates.tsx",
  "src/desktop-updates-client.ts",
  "src/host/plugin-update-desktop.ts",
])
  test(`${changed} selects the built browser and actual installer contracts`, (t) => {
    const fixture = resourceImpactFixture(t);
    for (const file of [
      "tests/plugin-update-controller.contract.mjs",
      "tests/plugin-update-integration.contract.mjs",
      "tests/plugin-update-install.contract.mjs",
      "tests/plugin-update-detail.browser.mjs",
      "tests/plugin-release-source.test.mjs",
      "tests/plugin-release.test.mjs",
    ])
      writeFileSync(
        join(fixture.own.path, file),
        file.endsWith(".browser.mjs")
          ? "import { chromium } from '@playwright/test'; await chromium.launch();"
          : "export const fixture = true;\n",
      );
    fixture.change(fixture.own, changed, "export const changed = true;\n");
    const plan = fixture.plan();
    assert.ok(
      plan.files.includes("tests/plugin-update-install.contract.mjs"),
      JSON.stringify(plan),
    );
    assert.ok(plan.files.includes("tests/plugin-update-detail.browser.mjs"), JSON.stringify(plan));
    assert.equal(plan.browser, true);
  });

test("the package-manager subprocess fixture selects its update controller consumer", (t) => {
  const fixture = resourceImpactFixture(t);
  fixture.change(
    fixture.own,
    "tests/fixtures/plugin-updates/package-manager.cjs",
    "process.exit(1);\n",
  );
  const plan = fixture.plan();
  assert.ok(plan.files.includes("tests/plugin-update-controller.contract.mjs"));
  assert.ok(
    plan.reasons[fixture.own.repo + "/tests/fixtures/plugin-updates/package-manager.cjs"].includes(
      "tests/plugin-update-controller.contract.mjs",
    ),
  );
});

test("browser-only changes and their dedicated fixtures select their browser consumer", async (t) => {
  for (const changed of [
    "tests/plugin-update-list.browser.mjs",
    "tests/fixtures/plugin-updates/list-browser.tsx",
  ]) {
    await t.test(changed, (t) => {
      const file = "tests/plugin-update-list.browser.mjs";
      const fixture = resourceImpactFixture(t, [
        file,
        "tests/fixtures/plugin-updates/list-browser.tsx",
      ]);
      fixture.change(
        fixture.own,
        changed,
        readFileSync(new URL("../" + changed, import.meta.url), "utf8") + "\n",
      );
      const plan = fixture.plan();
      assert.ok(plan.files.includes(file), JSON.stringify(plan));
      assert.ok(plan.reasons[fixture.own.repo + "/" + changed].includes(file));
      assert.equal(plan.browser, true);
      assert.deepEqual(plan.required, businessCore);
      assert.ok(!plan.files.includes("tests/unrelated.test.mjs"));
    });
  }
});

test("the shared returned-review fixture selects every isolated browser scenario", (t) => {
  const consumers = [
    "tests/returned-resubmit-web.test.mjs",
    "tests/returned-resubmit-batch-web.test.mjs",
    "tests/returned-resubmit-recovery-web.test.mjs",
    "tests/returned-resubmit-access-web.test.mjs",
    "tests/returned-review-roles-web.test.mjs",
    "tests/returned-review-province-web.test.mjs",
    "tests/returned-review-area-web.test.mjs",
    "tests/returned-review-category-web.test.mjs",
    "tests/returned-review-reject-web.test.mjs",
  ];
  const shared = "tests/fixtures/returned-review.mjs";
  const fixture = resourceImpactFixture(t, [
    ...consumers,
    shared,
    "tests/fixtures/returned-review-role.mjs",
    "tests/profile.mjs",
  ]);
  fixture.change(
    fixture.own,
    shared,
    readFileSync(new URL("../" + shared, import.meta.url), "utf8") + "\n",
  );
  const plan = fixture.plan();
  assert.ok(
    consumers.every((file) => plan.files.includes(file)),
    JSON.stringify(plan),
  );
  assert.equal(plan.browser, true);
  assert.ok(
    consumers.every((file) => plan.runtimeFiles.includes(file)),
    JSON.stringify(plan),
  );
});

test("column snapshot fixture changes select every isolated column scenario", (t) => {
  const consumers = [
    "tests/page-reference-columns-web.test.mjs",
    "tests/page-reference-reordered-web.test.mjs",
    "tests/page-reference-quantity-web.test.mjs",
    "tests/page-reference-reason-web.test.mjs",
  ];
  const helper = "tests/fixtures/page-reference-column.mjs";
  const shared = "tests/fixtures/stock-reference-page.mjs";
  for (const changed of [helper, shared]) {
    const fixture = resourceImpactFixture(t, [...consumers, helper, shared, "tests/profile.mjs"]);
    fixture.change(
      fixture.own,
      changed,
      readFileSync(new URL("../" + changed, import.meta.url), "utf8") + "\n",
    );
    const plan = fixture.plan();
    assert.ok(
      consumers.every((file) => plan.files.includes(file)),
      JSON.stringify(plan),
    );
    assert.ok(
      consumers.every((file) => plan.runtimeFiles.includes(file)),
      JSON.stringify(plan),
    );
    assert.equal(plan.browser, true);
  }
});

test("stock lifecycle and native identity fixtures keep every split scenario selected", (t) => {
  const branch = [
    "tests/branch-stock-lifecycle-web.test.mjs",
    "tests/branch-stock-logout-web.test.mjs",
    "tests/branch-stock-revocation-web.test.mjs",
  ];
  const native = [
    "tests/native-page-identity-web.test.mjs",
    "tests/native-page-logout-web.test.mjs",
    "tests/native-page-identity-recovery-web.test.mjs",
  ];
  const shared = "tests/fixtures/stock-reference-page.mjs";
  const helper = "tests/fixtures/branch-stock-lifecycle.mjs";
  for (const [changed, expected] of [
    [shared, [...branch, ...native]],
    [helper, branch],
  ]) {
    const fixture = resourceImpactFixture(t, [
      ...branch,
      ...native,
      shared,
      helper,
      "tests/profile.mjs",
    ]);
    fixture.change(
      fixture.own,
      changed,
      readFileSync(new URL("../" + changed, import.meta.url), "utf8") + "\n",
    );
    const plan = fixture.plan();
    assert.ok(
      expected.every((file) => plan.files.includes(file)),
      JSON.stringify(plan),
    );
    assert.ok(
      expected.every((file) => plan.runtimeFiles.includes(file)),
      JSON.stringify(plan),
    );
    assert.equal(plan.browser, true);
  }
});

test("the presentation fixture selects every isolated page consumer", (t) => {
  const consumers = [
    "tests/progress-column-web.test.mjs",
    "tests/variance-color-web.test.mjs",
    "tests/approval-queue-layout-web.test.mjs",
    "tests/presentation-isolation.test.mjs",
  ];
  const shared = "tests/fixtures/sales-plan-presentation.mjs";
  const fixture = resourceImpactFixture(t, [...consumers, shared]);
  fixture.change(
    fixture.own,
    shared,
    readFileSync(new URL("../" + shared, import.meta.url), "utf8") + "\n",
  );
  const plan = fixture.plan();
  assert.ok(
    consumers.every((file) => plan.files.includes(file)),
    JSON.stringify(plan),
  );
  assert.equal(plan.browser, true);
  assert.ok(
    consumers.every((file) => !plan.runtimeFiles.includes(file)),
    JSON.stringify(plan),
  );
});

test("sales-plan page and style changes retain detail presentation and real owner wiring", (t) => {
  const presentation = "tests/progress-column-web.test.mjs";
  const integration = "tests/detail-summary-web.test.mjs";
  for (const source of [
    "src/workbench/original/workbenches/regionalApproval/RegionalApprovalWorkbench.tsx",
    "src/workbench/workbench.css",
  ]) {
    const fixture = resourceImpactFixture(t, [
      presentation,
      integration,
      "tests/fixtures/sales-plan-presentation.mjs",
      "tests/fixtures/model-profile.mjs",
      "tests/profile.mjs",
    ]);
    fixture.change(fixture.peer, source, "export const changed = true;\n");
    const plan = fixture.plan();
    assert.ok(plan.files.includes(presentation), JSON.stringify(plan));
    assert.ok(plan.files.includes(integration), JSON.stringify(plan));
    assert.ok(!plan.runtimeFiles.includes(presentation), JSON.stringify(plan));
    assert.ok(plan.runtimeFiles.includes(integration), JSON.stringify(plan));
    assert.equal(plan.browser, true);
  }
});

test("retiring the Cube-only MCP module selects the knowledge and Cube bridge regressions", (t) => {
  const { repositories, put, commit } = temporaryGitRepositories(t);
  for (const entry of repositories) {
    put(entry.path, "input.txt", "baseline");
    entry.head = commit(entry.path);
  }
  const own = repositories[2];
  const policy = JSON.parse(readFileSync(new URL("./ci-test-policy.json", import.meta.url)));
  policy.tests = policy.tests.filter((pattern) => !pattern.startsWith("desktop/"));
  delete policy.testOwners;
  policy.required = ["tests/required.test.mjs"];
  policy.rules = policy.rules.filter((rule) => rule.tests.includes("tests/knowledge-mcp.test.mjs"));
  put(own.path, "scripts/ci-test-policy.json", JSON.stringify(policy));
  put(own.path, "scripts/quality-peer-baseline.json", JSON.stringify({ repositories }));
  const expected = [
    ...new Set(
      policy.rules
        .filter((rule) =>
          [
            "src/host/cube-mcp-client.ts",
            "src/host/gateway-mcp-client.ts",
            "src/host/knowledge-mcp.ts",
          ].some((file) => new RegExp(rule.pattern).test(file)),
        )
        .flatMap((rule) => rule.tests),
    ),
  ];
  for (const file of [
    "tests/required.test.mjs",
    ...Object.keys(policy.sourceFixtures ?? {}),
    ...(policy.versionTests ?? []),
    ...(policy.companionPeerTests ?? []),
    ...policy.tests.filter((file) => !file.includes("*")),
    ...policy.browserFixtures,
    "tests/unrelated.test.mjs",
    "scripts/unrelated.test.mjs",
    "tests/unrelated.contract.mjs",
    "tests/unrelated.browser.mjs",
    ...expected,
  ])
    put(own.path, file, "export const fixture = true;");
  put(own.path, "src/host/cube-mcp-client.ts", "export const previous = true;");
  own.head = commit(own.path);
  const base = own.head;
  rmSync(join(own.path, "src/host/cube-mcp-client.ts"));
  put(own.path, "src/host/gateway-mcp-client.ts", "export const current = true;");
  put(own.path, "src/host/knowledge-mcp.ts", "export const knowledge = true;");
  own.head = commit(own.path);
  const plan = selectCiTests({ repositories, repo: own.repo, base });
  for (const file of expected) assert.ok(plan.files.includes(file), file);
  assert.ok(
    plan.reasons[own.repo + "/src/host/cube-mcp-client.ts"].includes(
      "tests/knowledge-mcp.test.mjs",
    ),
  );
  assert.ok(!plan.files.includes("tests/unrelated.test.mjs"));
});

test("complete package inputs select existing release and platform contracts", async (t) => {
  const regressions = [
    "scripts/windows-complete-local/input.test.mjs",
    "scripts/delivery-events.test.mjs",
    "scripts/package-desktop.test.mjs",
    "tests/plugin-release-source.test.mjs",
  ];
  for (const source of [
    "scripts/mac-complete-local/build.mjs",
    "scripts/mac-complete-local/full-source.mjs",
    "scripts/mac-complete-local/ad-hoc.mjs",
    "scripts/mac-complete-local/ad-hoc.test.mjs",
    "scripts/windows-complete-local/build.mjs",
    "scripts/windows-complete-local/compile.mjs",
    "scripts/windows-complete-local/prepare.mjs",
    "scripts/windows-complete-local/shared-cache.mjs",
    "scripts/windows-complete-local/cache-report.mjs",
    "scripts/windows-complete-local/input.mjs",
    "scripts/windows-complete-local/input.test.mjs",
    "scripts/windows-complete-local/released-input.fixture.json",
    "scripts/windows-complete-local/run-bundle.mjs",
    "scripts/windows-complete-local/legacy-bootstrap.mjs",
  ])
    await t.test(source, (t) => {
      const fixture = resourceImpactFixture(t);
      fixture.change(fixture.own, source);
      const plan = fixture.plan();
      for (const file of regressions)
        assert.ok(
          plan.reasons[fixture.own.repo + "/" + source].includes(file),
          JSON.stringify(plan),
        );
      assert.deepEqual(plan.required, businessCore);
    });
});

test("desktop update data helper changes select the release regression without live device acceptance", (t) => {
  const fixture = resourceImpactFixture(t);
  const source = "scripts/desktop-update-data.mjs";
  fixture.change(fixture.own, source);
  const plan = fixture.plan();
  assert.ok(
    plan.reasons[fixture.own.repo + "/" + source].includes("scripts/desktop-release.test.mjs"),
  );
  assert.ok(!plan.files.includes("desktop/startup-state.test.mjs"));
});

test("gateway transport and session changes retain real consumers while unrelated Profile work stays in integration", async (t) => {
  const consumers = [
    "tests/knowledge-mcp.test.mjs",
    "tests/current-mcp-tools.test.mjs",
    "tests/cube-direct-mcp.test.mjs",
    "tests/cube-new.test.mjs",
    "tests/gateway-mcp.test.mjs",
    "tests/prompt-execution-policy.test.mjs",
    "tests/authorized-cube-loop.test.mjs",
    "tests/authorized-cube-query.test.mjs",
    "tests/business-profile-recovery.test.mjs",
    "tests/controlled-execution.test.mjs",
    "tests/business-page-grant.test.mjs",
    "tests/gateway-handshake.test.mjs",
    "tests/inventory-role.test.mjs",
    "tests/html-gateway.test.mjs",
    "tests/order-sales-confirmation.test.mjs",
  ];
  const unrelated = "tests/action-error-copy-web.test.mjs";
  for (const source of ["src/host/gateway-mcp.ts", "src/host/gateway-session.ts"])
    await t.test(source, (t) => {
      const fixture = resourceImpactFixture(t, [...consumers, unrelated], { realSources: true });
      fixture.change(
        fixture.own,
        source,
        readFileSync(new URL("../" + source, import.meta.url), "utf8") + "\n",
      );
      const plan = fixture.plan({ sourceOnly: true });
      assert.deepEqual(
        plan.reasons[fixture.own.repo + "/" + source],
        consumers
          .filter(
            (file) =>
              source.endsWith("gateway-session.ts") ||
              !["tests/html-gateway.test.mjs", "tests/order-sales-confirmation.test.mjs"].includes(
                file,
              ),
          )
          .sort(),
      );
      assert.ok(!plan.files.includes(unrelated));
      assert.ok(fixture.plan().files.includes(unrelated));
      fixture.change(fixture.own, "src/host/unknown-gateway.ts", "export const unknown = true;\n");
      assert.throws(() => fixture.plan({ sourceOnly: true }), /CI_TEST_IMPACT_UNMAPPED/);
    });
});

test("gateway service changes select authorization and recovery contracts without every Profile consumer", (t) => {
  const fixture = resourceImpactFixture(t);
  fixture.change(fixture.own, "src/host.ts", "import './host/gateway-mcp-service.ts';");
  fixture.change(fixture.own, "tests/profile.mjs", "import '../src/host.ts';");
  fixture.change(fixture.own, "tests/unrelated.test.mjs", "import './profile.mjs';");
  fixture.change(fixture.own, "src/host/gateway-mcp-service.ts", "export const changed = true;");
  const source = fixture.plan({ sourceOnly: true });
  for (const file of [
    "tests/current-mcp-tools.test.mjs",
    "tests/knowledge-mcp.test.mjs",
    "tests/cube-direct-mcp.test.mjs",
    "tests/cube-new.test.mjs",
    "tests/gateway-mcp.test.mjs",
    "tests/prompt-execution-policy.test.mjs",
    "tests/authorized-cube-loop.test.mjs",
    "tests/business-profile-recovery.test.mjs",
    "tests/controlled-execution.test.mjs",
    "tests/business-page-grant.test.mjs",
    "tests/gateway-handshake.test.mjs",
  ])
    assert.ok(
      source.reasons[fixture.own.repo + "/src/host/gateway-mcp-service.ts"].includes(file),
      file,
    );
  assert.ok(
    !source.reasons[fixture.own.repo + "/src/host/gateway-mcp-service.ts"].includes(
      "tests/unrelated.test.mjs",
    ),
  );
  const integration = fixture.plan();
  assert.deepEqual(integration.required, businessCore);
  assert.ok(integration.files.includes("tests/unrelated.test.mjs"));
});

test("personal memory gateway changes run the public HTTP Python suite through the current CI selector", (t) => {
  const fixture = resourceImpactFixture(t);
  fixture.change(fixture.own, "gateway/personal_memory.py", "gateway source changed\n");
  const plan = fixture.plan();
  assert.deepEqual(plan.reasons["dsh-gea-plugin/gateway/personal_memory.py"], [
    "tests/memory-gateway.test.mjs",
  ]);
  assert.ok(plan.files.includes("tests/memory-gateway.test.mjs"));
});

test("forced update policy configuration selects rule and browser checks", (t) => {
  for (const file of [
    "config/update-policy/stable.json",
    "config/update-policy/test.json",
    "src/host/update-policy.ts",
    "scripts/update-policy.mjs",
  ]) {
    const fixture = resourceImpactFixture(t, ["tests/update-policy.browser.mjs"]);
    fixture.change(fixture.own, file);
    const plan = fixture.plan({ sourceOnly: true });
    assert.ok(plan.files.includes("tests/update-policy.test.mjs"), file);
    assert.ok(plan.files.includes("tests/update-policy.browser.mjs"), file);
    assert.equal(plan.browser, true);
  }
});
