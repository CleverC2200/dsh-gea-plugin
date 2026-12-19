import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { parse } from "yaml";
const workflow = parse(
  readFileSync(
    new URL("../../../.github/workflows/delivery-fixtures.yml", import.meta.url),
    "utf8",
  ),
);
const defaults = Object.fromEntries(
  Object.entries(workflow.on.workflow_dispatch.inputs).map(([key, value]) => [
    key,
    value.default ?? "",
  ]),
);
const github = {
  event_name: "workflow_dispatch",
  ref: "refs/heads/codex/gea-360-signed-1215",
  repository: "CleverC2200/dsh-gea-plugin",
  actor: "CleverC2200",
  triggering_actor: "CleverC2200",
  event: { pull_request: { head: { repo: { full_name: "CleverC2200/dsh-gea-plugin" } } } },
};
const enabled = (inputs, context = github) =>
  Object.entries(workflow.jobs)
    .filter(
      ([, job]) =>
        !job.if ||
        Function("inputs", "github", `return (${job.if})`)({ ...defaults, ...inputs }, context),
    )
    .map(([name]) => name);
test("Win11 opt-in maps exclusively to unsigned normal verification", () => {
  assert.equal(workflow.on.workflow_dispatch.inputs.windows_win11_only.default, false);
  assert.deepEqual(enabled({ windows_win11_only: true, windows_signed: false }), [
    "windows-win11-only",
  ]);
  assert.equal(
    workflow.jobs["windows-win11-only"].uses,
    "./.github/workflows/verify-win11-normal.yml",
  );
  assert.equal(workflow.jobs["windows-win11-only"].secrets, undefined);
  for (const field of [
    "windows_candidate_acceptance",
    "windows_guard_only",
    "windows_recovery_only",
    "windows_diagnostics",
    "prepare_windows_cache",
    "windows_store_signing",
    "windows_store_probe",
    "windows_certum_bridge",
    "windows_certificate_test",
    "windows_update_acceptance",
    "windows_online_update",
    "windows_signed",
  ]) {
    assert.deepEqual(
      enabled({ windows_win11_only: true, windows_signed: false, [field]: true }),
      [],
      field,
    );
  }
  for (const field of [
    "windows_complete_input",
    "mac_complete_input",
    "windows_overwrite_artifact_run",
    "native_acceptance_bundle_url",
    "native_acceptance_bundle_sha256",
    "source_types_input",
    "cache_request",
    "windows_win11_evidence_run",
  ])
    assert.deepEqual(
      enabled({ windows_win11_only: true, windows_signed: false, [field]: "other" }),
      [],
      field,
    );
});
test("Win11 dispatch retains repository actor branch and event guards", () => {
  for (const [key, value] of Object.entries({
    event_name: "pull_request",
    ref: "refs/heads/main",
    repository: "other/repo",
    actor: "other",
    triggering_actor: "other",
  }))
    assert.ok(
      !enabled(
        { windows_win11_only: true, windows_signed: false },
        { ...github, [key]: value },
      ).includes("windows-win11-only"),
      key,
    );
  assert.ok(
    !enabled({ windows_win11_only: false, windows_signed: false }).includes("windows-win11-only"),
  );
});

test("candidate signing waits for metadata admission and does not rerun Server groups", () => {
  assert.equal(workflow.jobs["windows-candidate"].needs, "windows-candidate-preflight");
  assert.equal(workflow.jobs["windows-candidate-preflight"].environment, undefined);
  assert.deepEqual(workflow.jobs["windows-candidate-preflight"].permissions, {
    contents: "read",
    actions: "read",
  });
  assert.equal(workflow.jobs["recovery-fixtures"], undefined);
  assert.equal(
    workflow.jobs["windows-recovery-only"].uses,
    "./.github/workflows/verify-msi-recovery.yml",
  );
  const child = parse(
    readFileSync(
      new URL("../../../.github/workflows/verify-win11-normal.yml", import.meta.url),
      "utf8",
    ),
  );
  assert.deepEqual(Object.keys(child.on), ["workflow_call"]);
  assert.deepEqual(Object.keys(child.jobs), ["receiver", "prepare"]);
  for (const job of Object.values(child.jobs)) {
    assert.equal(job.environment, undefined);
    assert.equal(job.strategy, undefined);
  }
  const source = JSON.stringify(child);
  assert.ok(!/secrets|windows-certum|resume-check.ps1|exercise|self-hosted/.test(source));
  assert.ok(source.includes("GEA_WINDOWS_SIGNED") && source.includes("win11-normal/prepare.ps1"));
});

test("real PowerShell contracts are a mandatory Windows preparation prerequisite", () => {
  const child = parse(
    readFileSync(
      new URL("../../../.github/workflows/verify-win11-normal.yml", import.meta.url),
      "utf8",
    ),
  );
  const job = child.jobs.prepare;
  assert.equal(job["runs-on"], "windows-2025");
  const index = job.steps.findIndex(
    (step) => step.name === "Verify owned PowerShell runtime contracts",
  );
  assert.ok(index >= 0);
  const step = job.steps[index];
  assert.equal(step.shell, "powershell");
  assert.equal(step.if, undefined);
  assert.equal(step["continue-on-error"], undefined);
  assert.match(step.run, /PSVersionTable\.PSEdition -ne 'Desktop'/);
  assert.match(step.run, /PSVersionTable\.PSVersion\.Major -ne 5/);
  assert.match(step.run, /GEA_TEST_PWSH_REQUIRED='true'/);
  assert.match(step.run, /Get-Command pwsh -CommandType Application/);
  assert.match(step.run, /node --test --test-concurrency=1/);
  for (const name of ["first-command.runtime.mjs", "answer-bootstrap.runtime.mjs"])
    assert.ok(step.run.includes(name));
  assert.match(step.run, /if \(\$LASTEXITCODE\)/);
  assert.ok(index < job.steps.findIndex((step) => step.run?.includes("win11-normal/prepare.ps1")));
  assert.ok(
    index < job.steps.findIndex((step) => step.name === "Prepare only small fixture MSI tools"),
  );
});

test("cold offline observation cannot select signing or Server cases", () => {
  const selection = {
    windows_win11_only: true,
    windows_signed: false,
    windows_guard_only: true,
    reuse_prepared_inputs: false,
  };
  assert.deepEqual(enabled(selection), ["windows-win11-observation"]);
  for (const key of [
    "windows_signed",
    "windows_candidate_acceptance",
    "windows_diagnostics",
    "reuse_prepared_inputs",
  ])
    assert.deepEqual(enabled({ ...selection, [key]: true }), []);
  for (const key of [
    "actor",
    "triggering_actor",
    "event_name",
    "ref",
    "repository",
  ])
    assert.deepEqual(enabled(selection, { ...github, [key]: "other" }), []);
});
