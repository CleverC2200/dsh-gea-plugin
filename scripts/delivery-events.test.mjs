import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync, cpSync, mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { spawn, spawnSync } from "node:child_process";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { parse } from "yaml";

const workflow = parse(readFileSync(".github/workflows/delivery-fixtures.yml", "utf8"));

test("Native artifact rechecks use a fresh runner without installing the target before its baseline", () => {
  assert.match(
    workflow.jobs["windows-complete-package"].if,
    /inputs\.windows_overwrite_artifact_run == ''/,
  );
  const steps = workflow.jobs["windows-overwrite-recheck"].steps;
  const ordinary = steps.find(
    (step) => step.name === "Recheck installed package version and preserved user files",
  );
  const native = steps.find(
    (step) => step.name === "Recheck Native recovery using the original installer artifact",
  );
  assert.equal(ordinary.if, "inputs.native_acceptance_bundle_url == ''");
  assert.equal(native.if, "inputs.native_acceptance_bundle_url != ''");
  assert.equal(native.env.GEA_QUALIFICATION_SOURCE_SHA, "${{ steps.original.outputs.source }}");
  assert.match(native.run, /fixed-input\.json/);
  assert.match(native.run, /run-bundle\.mjs/);
  assert.match(native.run, /install-certificate\.ps1.*-StoreLocation LocalMachine/);
  const dependencies = steps.find(
    (step) => step.name === "Prepare artifact acceptance dependencies",
  );
  assert.ok(dependencies);
  assert.ok(steps.indexOf(dependencies) < steps.indexOf(native));
  assert.match(dependencies.run, /semver@7\.7\.4/);
  assert.match(dependencies.run, /New-Item -ItemType Junction -Path gea\/node_modules/);
  assert.match(dependencies.run, /New-Item -ItemType Junction -Path node_modules/);
});

test("Windows installed upgrade qualification requires explicit signed packaging", () => {
  const steps = workflow.jobs["windows-complete-package"].steps;
  const qualification = steps.find(
    (step) => step.name === "Verify signed downloads and unsigned-to-signed overwrite",
  );
  assert.equal(
    qualification.if,
    "inputs.windows_update_acceptance && inputs.windows_signed && !inputs.prepare_windows_cache",
  );
  assert.match(qualification.run, /signed-upgrade\.mjs core gea/);
  assert.ok(
    steps.indexOf(qualification) >
      steps.findIndex(
        (step) => step.name === "Build full Windows package and verify isolated first installation",
      ),
  );
});

test("online qualification consumes the original target receipt and prepares its dependencies before launch", () => {
  const job = workflow.jobs["windows-overwrite-recheck"];
  const dispatch = Function("github", "inputs", `return (${job.if})`);
  assert.equal(
    dispatch(
      { event_name: "workflow_dispatch" },
      { windows_online_update: true, windows_overwrite_artifact_run: "" },
    ),
    true,
  );
  assert.equal(
    dispatch(
      { event_name: "pull_request" },
      { windows_online_update: true, windows_overwrite_artifact_run: "" },
    ),
    false,
  );
  const steps = job.steps;
  const dependencies = steps.findIndex(
    (step) => step.name === "Prepare artifact acceptance dependencies",
  );
  const launch = steps.findIndex(
    (step) => step.name === "Recheck installed package version and preserved user files",
  );
  assert.ok(dependencies >= 0 && dependencies < launch);
  assert.match(steps[dependencies].if, /inputs\.windows_online_update/);
  assert.match(steps[launch].run, /online-upgrade\.mjs',baseline\[0\],files\[0\],output/);
  const original = steps.find((step) => step.name === "Verify original main packaging source");
  const script = original.run.split("<<'NODE'\n")[1].replace(/\nNODE\s*$/, "");
  for (const [extra, code] of [
    [{ ORIGINAL_RUN: "" }, "DELIVERY_ARTIFACT_RUN_REQUIRED"],
    [
      {
        ORIGINAL_RUN: "123",
        NATIVE_BUNDLE_URL: "https://example.invalid/",
        NATIVE_BUNDLE_SHA256: "digest",
      },
      "DELIVERY_ACCEPTANCE_MODE_CONFLICT",
    ],
    [{ ORIGINAL_RUN: "123", NATIVE_BUNDLE_SHA256: "digest" }, "DESKTOP_NATIVE_BUNDLE_INVALID"],
  ]) {
    const result = spawnSync(process.execPath, ["--input-type=module"], {
      input: script,
      encoding: "utf8",
      env: {
        ...process.env,
        WINDOWS_ONLINE_UPDATE: "true",
        NATIVE_BUNDLE_URL: "",
        NATIVE_BUNDLE_SHA256: "",
        ...extra,
      },
    });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, new RegExp(code));
  }
});

function eligible(
  condition,
  steps,
  cancelled = false,
  github = { ref: "refs/heads/main", event: { repository: { default_branch: "main" } } },
) {
  return Function(
    "cancelled",
    "steps",
    "github",
    "format",
    `return (${condition.replace(/steps\.([\w-]+)(?:\.outputs\.([\w-]+))?/g, (_, id, output) => (output ? `steps["${id}"].outputs["${output}"]` : `steps["${id}"]`))})`,
  )(
    () => cancelled,
    steps,
    github,
    (template, ...values) => template.replace(/\{(\d+)\}/g, (_, index) => values[Number(index)]),
  );
}

test("collector dispatch runs only the standalone Windows diagnostic job", () => {
  const inputs = Object.fromEntries(
    Object.entries(workflow.on.workflow_dispatch.inputs).map(([key, input]) => [
      key,
      input.default ?? "",
    ]),
  );
  const github = { event_name: "workflow_dispatch", ref: "refs/heads/main" };
  const selected = (job) => Function("github", "inputs", `return (${job.if})`)(github, inputs);
  assert.equal(selected(workflow.jobs["windows-diagnostics"]), false);
  inputs.windows_diagnostics = true;
  assert.deepEqual(
    Object.keys(workflow.jobs).filter((key) => selected(workflow.jobs[key])),
    ["windows-diagnostics"],
  );
});

test("delivery retains PR and manual contexts without empty main push runs", () => {
  assert.deepEqual(Object.keys(workflow.on).sort(), ["pull_request", "workflow_dispatch"]);
  assert.equal(workflow.on.pull_request, null);
  const inputs = workflow.on.workflow_dispatch.inputs;
  assert.deepEqual(Object.keys(inputs).sort(), [
    "cache_request",
    "mac_complete_input",
    "native_acceptance_bundle_sha256",
    "native_acceptance_bundle_url",
    "prepare_windows_cache",
    "reuse_prepared_inputs",
    "source_types_input",
    "windows_candidate_acceptance",
    "windows_certificate_test",
    "windows_certum_bridge",
    "windows_complete_input",
    "windows_diagnostics",
    "windows_guard_only",
    "windows_online_update",
    "windows_overwrite_artifact_run",
    "windows_recovery_case",
    "windows_recovery_only",
    "windows_signed",
    "windows_store_probe",
    "windows_store_signing",
    "windows_update_acceptance",
    "windows_win11_evidence_run",
    "windows_win11_only",
  ]);
  assert.equal(Object.keys(inputs).length, 23);
  assert.deepEqual(inputs.windows_win11_evidence_run, {
    description: "Successful same-HEAD Win11-only run required before candidate signing",
    default: "",
    required: false,
    type: "string",
  });
  for (const [name, input] of Object.entries(inputs)) {
    if (
      [
        "windows_signed",
        "windows_win11_only",
        "windows_candidate_acceptance",
        "windows_recovery_only",
        "windows_guard_only",
        "windows_certificate_test",
        "windows_diagnostics",
        "windows_certum_bridge",
        "windows_update_acceptance",
        "windows_online_update",
        "windows_store_probe",
        "windows_store_signing",
      ].includes(name)
    ) {
      assert.equal(input.type, "boolean");
      assert.equal(input.default, name === "windows_signed");
      assert.equal(input.required, false);
      continue;
    }
    if (name === "prepare_windows_cache") {
      assert.equal(input.type, "boolean");
      assert.equal(input.default, false);
      assert.equal(input.required, false);
      continue;
    }
    if (name === "reuse_prepared_inputs") {
      assert.deepEqual(input, {
        description: "Reuse verified desktop preparation; disable for a cold benchmark or rebuild",
        default: true,
        required: false,
        type: "boolean",
      });
      continue;
    }
    if (name === "windows_recovery_case") {
      assert.equal(input.type, "choice");
      assert.equal(input.default, "all");
      assert.deepEqual(input.options, ["all", "small", "committed", "rollback", "logon"]);
      continue;
    }
    assert.equal(input.type, "string");
    assert.equal(input.required, false);
  }
});

test("ordinary Windows delivery keeps one build and never runs 360 on the signing machine", () => {
  const job = workflow.jobs["windows-complete-package"];
  assert.doesNotMatch(JSON.stringify(job), /360-probe|GEA_GUARD|GEA_MSI_UPDATE|GEA_NEXT_VERSION/);
  const build = job.steps.findIndex((step) =>
    step.run?.includes("windows-complete-local/build.mjs"),
  );
  const [identity, ...uploads] = job.steps.filter((step) =>
    step.uses?.startsWith("actions/upload-artifact@"),
  );
  assert.equal(
    identity.if,
    "!inputs.windows_signed && !inputs.prepare_windows_cache && env.GEA_CANDIDATE_PLUGIN_SHA256 != ''",
  );
  assert.equal(
    identity.with.path,
    "core/apps/desktop/.desktop-build/targets/win-x64/gea-local/candidate-source.json",
  );
  assert.equal(identity.with.name, "gea-plugin-${{ github.sha }}");
  assert.equal(identity.with["if-no-files-found"], "error");
  assert.ok(job.steps.indexOf(identity) > build);
  assert.equal(uploads.length, 2);
  assert.equal(
    uploads[1].with.path,
    "core/apps/desktop/.desktop-build/targets/win-x64/**/cache-report.json",
  );
  assert.ok(build >= 0 && job.steps.indexOf(uploads[0]) > build);
  assert.match(uploads[0].with.path, /artifacts\/\*\.exe/);
  assert.doesNotMatch(uploads[0].with.path, /gea-360|gea-updates|next-local/);
});

test("macOS complete delivery uses the main-only signed reusable workflow", () => {
  const job = workflow.jobs["mac-complete-package"];
  assert.equal(
    job.if,
    "(!inputs.windows_recovery_case || inputs.windows_recovery_case == 'all') && (inputs.windows_win11_only != true && (github.event_name == 'workflow_dispatch' && !inputs.windows_candidate_acceptance && !inputs.windows_recovery_only && !inputs.windows_guard_only && github.ref == 'refs/heads/main' && !inputs.prepare_windows_cache && inputs.mac_complete_input != ''))",
  );
  assert.equal(job.uses, "./.github/workflows/mac-source-package.yml");
  assert.deepEqual(job.with, { desktop_input: "${{ inputs.mac_complete_input }}" });
  assert.equal(job.steps, undefined);
});

const macWorkflow = parse(readFileSync(".github/workflows/mac-source-package.yml", "utf8"));

test("Mac installers are exposed only after the signed notarized build succeeds", () => {
  const job = macWorkflow.jobs["mac-source-package"];
  assert.equal(
    job.if,
    "github.event_name == 'workflow_dispatch' && github.ref == 'refs/heads/main'",
  );
  assert.equal(job.environment, "macos-release");
  assert.equal(job.env.DSH_DESKTOP_UNSIGNED, "0");
  assert.doesNotMatch(JSON.stringify(job.env), /\$\{\{\s*runner\./);
  const prepare = job.steps.findIndex(
    (step) => step.name === "Prepare private signing configuration",
  );
  const build = job.steps.findIndex(
    (step) => step.name === "Build sign notarize and verify the complete macOS client",
  );
  const upload = job.steps.findIndex(
    (step) => step.name === "Keep verified installers and updater files",
  );
  assert.ok(prepare >= 0 && build > prepare && upload > build);
  assert.equal(
    job.steps[build].run,
    'node tools/scripts/mac-complete-local/signing.mjs core gea "$DESKTOP_INPUT_PATH"',
  );
  assert.equal(job.steps[build]["continue-on-error"], undefined);
  assert.equal(job.steps[upload].if, "success() && !inputs.signing_check_only");
  assert.equal(job.steps[upload].with["if-no-files-found"], "error");
  assert.match(job.steps[upload].with.path, /\*\.dmg/);
  assert.match(job.steps[upload].with.path, /\*\.zip/);
  const diagnostics = job.steps.find((step) => step.name === "Keep build diagnostics");
  assert.equal(diagnostics.if, "always()");
  assert.doesNotMatch(diagnostics.with.path, /\.dmg|\.zip|\.p12|\.p8|\.env/);
  const cleanup = job.steps.find((step) => step.name === "Remove private signing configuration");
  assert.equal(cleanup.if, "always()");
  assert.match(cleanup.run, /ci-signing\.mjs cleanup/);
  assert.ok(job.steps.indexOf(cleanup) > build && job.steps.indexOf(cleanup) < upload);
  assert.doesNotMatch(JSON.stringify(job), /mac-baseline|ad-hoc/);
});

test("credential-only checks never package or upload an installer", () => {
  const job = macWorkflow.jobs["mac-source-package"];
  assert.equal(macWorkflow.on.workflow_dispatch.inputs.signing_check_only.default, false);
  assert.equal(macWorkflow.on.workflow_call.inputs.signing_check_only.default, false);
  const probe = job.steps.find((step) => step.name === "Verify the retained signing identity");
  assert.equal(probe.if, "inputs.signing_check_only");
  assert.match(probe.run, /signing\.mjs core --check$/);
  assert.equal(
    job.steps.find((step) => step.name === "Validate the reserved product input").if,
    "${{ !inputs.signing_check_only }}",
  );
  const auth = job.steps.find((step) => step.name === "Verify notarization credentials");
  assert.match(auth.run, /'notarytool', 'history'/);
  assert.doesNotMatch(auth.run, /'submit'/);
});

test("Windows delivery selects checkout and build metadata from the required Core policy", (t) => {
  const root = mkdtempSync(join(tmpdir(), "desktop-core-policy-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const scripts = join(root, "gea/scripts");
  mkdirSync(scripts, { recursive: true });
  for (const file of ["ci-core-policy.mjs", "ci-core-policy.json", "supported-cores.json"])
    cpSync(join("scripts", file), join(scripts, file));
  const policy = JSON.parse(readFileSync(join(scripts, "ci-core-policy.json"), "utf8"));
  const registered = JSON.parse(readFileSync(join(scripts, "supported-cores.json"), "utf8"));
  const alternate = registered.find(
    (core) =>
      !core.id &&
      core.head !== policy.required[0].head &&
      core.version === policy.required[0].version,
  );
  assert.ok(alternate);
  for (const name of ["windows-complete-package"]) {
    const job = workflow.jobs[name];
    const selection = job.steps.findIndex((step) => step.id === "desktop-core");
    const checkout = job.steps.findIndex(
      (step) => step.with?.repository === "CleverC2200/deepseek-harness",
    );
    assert.ok(selection >= 0 && checkout > selection, name);
    assert.equal(job.steps[checkout].with.ref, "${{ steps.desktop-core.outputs.head }}");
    assert.equal(job.env.DSH_DESKTOP_BUILD_COMMIT, undefined);
    assert.equal(job.steps[selection].shell, "bash");
    for (const core of [policy.required[0], alternate]) {
      writeFileSync(
        join(scripts, "ci-core-policy.json"),
        JSON.stringify({ ...policy, required: [{ head: core.head, version: core.version }] }),
      );
      const output = join(root, "output"),
        env = join(root, "env");
      writeFileSync(output, "");
      writeFileSync(env, "");
      const result = spawnSync("bash", ["-e", "-c", job.steps[selection].run], {
        cwd: root,
        env: { ...process.env, GITHUB_OUTPUT: output, GITHUB_ENV: env },
        encoding: "utf8",
      });
      assert.equal(result.status, 0, result.stderr);
      assert.equal(readFileSync(output, "utf8"), `head=${core.head}\n`);
      assert.equal(readFileSync(env, "utf8"), `DSH_DESKTOP_BUILD_COMMIT=${core.head}\n`);
    }
  }
});

test("Windows complete packaging uses its own input or Native bundle without selecting macOS", () => {
  assert.equal(
    workflow.jobs["windows-complete-package"].if,
    "(!inputs.windows_recovery_case || inputs.windows_recovery_case == 'all') && (inputs.windows_win11_only != true && (github.event_name == 'workflow_dispatch' && !inputs.windows_candidate_acceptance && !inputs.windows_recovery_only && !inputs.windows_guard_only && inputs.windows_overwrite_artifact_run == '' && (inputs.prepare_windows_cache || inputs.windows_complete_input != '' || inputs.native_acceptance_bundle_url != '' || inputs.native_acceptance_bundle_sha256 != '')))",
  );
});

test("standalone delivery retains package Prompt and source checks while candidate quality owns same-repository events", () => {
  const job = workflow.jobs["delivery-fixtures"];
  const steps = job.steps;
  assert.equal(
    job.if,
    "(!inputs.windows_recovery_case || inputs.windows_recovery_case == 'all') && (inputs.windows_win11_only != true && ((github.event_name == 'workflow_dispatch' && !inputs.windows_candidate_acceptance && !inputs.windows_recovery_only && !inputs.windows_guard_only && !inputs.windows_diagnostics && !inputs.prepare_windows_cache && !inputs.windows_certificate_test && inputs.windows_overwrite_artifact_run == '') || (github.event_name == 'pull_request' && github.event.pull_request.head.repo.full_name != github.repository)))",
  );
  assert.deepEqual(
    steps
      .filter((step) => /^(?:node --(?:run|test)|npm run) /.test(step.run ?? ""))
      .map((step) => step.run),
    [
      "node --run test:release-source",
      "npm run test:delivery:packages",
      "node --run test:delivery",
      "node --run test:fixture-inputs",
      "node --run test:prompt-execution",
      "node --test tests/explicit-source-contract.test.mjs tests/source-composition.test.mjs",
    ],
  );
  const manifest = JSON.parse(readFileSync("package.json", "utf8"));
  const preparation = steps.findIndex((step) =>
    step.run?.startsWith("npm install --prefix .runtime/fixture-dependencies "),
  );
  assert.ok(
    preparation >= 0 &&
      preparation < steps.findIndex((step) => step.run === "node --run test:release-source"),
  );
  const preparationArguments = steps[preparation].run.split(/\s+/);
  for (const name of ["semver", "tar", "yaml"])
    assert.ok(
      preparationArguments.includes(`${name}@${manifest.dependencies[name]}`),
      `missing declared fixture dependency: ${name}`,
    );
  const packageScripts = manifest.scripts;
  for (const name of [
    "test:release-source",
    "test:delivery:packages",
    "test:delivery",
    "test:fixture-inputs",
    "test:prompt-execution",
  ])
    assert.equal(typeof packageScripts[name], "string", name);
});

test("complete delivery verifies exact Core outputs and cold tools before compiling", () => {
  for (const [name, profile] of [["windows-complete-package", "official"]]) {
    const job = workflow.jobs[name];
    const steps = job.steps;
    const restore = steps.findIndex((step) => step.id === "delivery-core-restore");
    const preflight = steps.findIndex((step) => step.name === "Preflight cold packaging tools");
    const install = steps.findIndex((step) => step.name === "Prepare declared Core toolchain");
    assert.ok(install >= 0 && preflight > install && restore > preflight, name);
    assert.match(steps[preflight].run, new RegExp(`core-cache\\.mjs preflight core ${profile}`));
    assert.equal(steps[restore].uses, "actions/cache/restore@v4");
    assert.equal(steps[restore].with.key, "${{ steps.delivery-core-plan.outputs.key }}");
    assert.equal(steps[restore].with["restore-keys"], undefined);
    assert.equal(steps[restore].with.path, "${{ steps.delivery-core-plan.outputs.paths }}");
    const downloads = steps.find((step) => step.id === "delivery-downloads");
    assert.equal(
      downloads.uses,
      name === "windows-complete-package" ? "actions/cache/restore@v4" : "actions/cache@v4",
    );
    assert.doesNotMatch(downloads.with.path, /node_modules|profile|seed|install/);
    const afterPackaging = steps.findIndex(
      (step) => step.name === "Verify Core output after packaging",
    );
    const packaging = steps.findIndex((step) => step.name?.startsWith("Build full "));
    const saveIndex = steps.findIndex((step) => step.uses === "actions/cache/save@v4");
    assert.ok(afterPackaging > packaging && saveIndex > afterPackaging, name);
    assert.match(steps[afterPackaging].run, new RegExp(`core-cache\\.mjs verify core ${profile}`));
    const save = steps[saveIndex];
    assert.equal(save.with.key, "${{ steps.delivery-core-plan.outputs.key }}");
    assert.equal(save.with.path, "${{ steps.delivery-core-plan.outputs.paths }}");
  }
});

test("Windows packaging selects GNU tar with literal names and local drive paths", () => {
  const steps = workflow.jobs["windows-complete-package"].steps;
  const index = steps.findIndex(
    (step) => step.name === "Select GNU tar for Unicode published archives",
  );
  assert.ok(index >= 0 && index < steps.findIndex((step) => step.name?.startsWith("Build full ")));
  const step = steps[index];
  assert.equal(step.shell, "pwsh");
  assert.match(step.run, /Git\\usr\\bin/);
  assert.match(step.run, /TAR_OPTIONS=--force-local --quoting-style=literal/);
  assert.match(step.run, /DELIVERY_GNU_TAR_REQUIRED/);
});

test("verified Core can be saved after wrapper failure without hiding the failed delivery", () => {
  for (const name of ["windows-complete-package"]) {
    const steps = workflow.jobs[name].steps;
    const verify = steps.find((step) => step.name === "Verify Core output after packaging");
    const save = steps.find((step) => step.name === "Save verified compiled Core");
    const packaging = steps.find((step) => step.name?.startsWith("Build full "));
    assert.equal(verify.id, "delivery-core-after-package");
    assert.equal(packaging["continue-on-error"], undefined);
    const context = {
      "delivery-core-plan": { outcome: "success" },
      "delivery-core-after-package": { outputs: { hit: "true", integrity: "verified" } },
      "delivery-core-restore": { outputs: { "cache-hit": "false" } },
      wrapper: { outcome: "failure" },
    };
    assert.equal(eligible(verify.if, context), true);
    assert.equal(eligible(save.if, context), true);
    assert.equal(eligible(verify.if, context, true), false);
    assert.equal(eligible(save.if, context, true), false);
    context["delivery-core-plan"].outcome = "failure";
    assert.equal(eligible(verify.if, context), false);
    context["delivery-core-plan"].outcome = "success";
    for (const hit of ["false", "", undefined]) {
      context["delivery-core-after-package"].outputs.hit = hit;
      assert.equal(eligible(save.if, context), name === "windows-complete-package");
    }
    context["delivery-core-after-package"].outputs.hit = "true";
    if (name === "windows-complete-package") {
      for (const integrity of ["rejected", "not-restored", "", undefined]) {
        context["delivery-core-after-package"].outputs.integrity = integrity;
        assert.equal(eligible(save.if, context), false);
      }
      context["delivery-core-after-package"].outputs.integrity = "verified";
      for (const ref of ["refs/heads/feature", "refs/tags/release"])
        assert.equal(
          eligible(save.if, context, false, {
            ref,
            event: { repository: { default_branch: "main" } },
          }),
          false,
        );
      assert.equal(
        eligible(save.if, context, false, {
          ref: "refs/heads/release-main",
          event: { repository: { default_branch: "release-main" } },
        }),
        true,
      );
    }
    context["delivery-core-restore"].outputs["cache-hit"] = "true";
    assert.equal(eligible(save.if, context), false);
  }
});

test("manual delivery runs dependency-free Core cache fixtures on Windows and macOS", () => {
  const job = workflow.jobs["core-cache-fixtures"];
  assert.ok(job);
  assert.equal(
    job.if,
    "(!inputs.windows_recovery_case || inputs.windows_recovery_case == 'all') && (inputs.windows_win11_only != true && (github.event_name == 'workflow_dispatch' && !inputs.windows_candidate_acceptance && !inputs.windows_recovery_only && !inputs.windows_guard_only && !inputs.windows_diagnostics && !inputs.prepare_windows_cache && !inputs.windows_certificate_test && inputs.windows_overwrite_artifact_run == ''))",
  );
  assert.deepEqual(job.strategy.matrix.os, ["windows-2025", "macos-15"]);
  assert.equal(job.strategy["fail-fast"], false);
  assert.equal(job["runs-on"], "${{ matrix.os }}");
  assert.equal(job["continue-on-error"], undefined);
  assert.equal(job.needs, undefined);
  assert.deepEqual(job.steps, [
    { uses: "actions/checkout@v4", with: { "persist-credentials": false } },
    { uses: "actions/setup-node@v4", with: { "node-version": "24.14.1" } },
    { run: "node --test scripts/windows-complete-local/core-cache.test.mjs" },
  ]);
});

test("desktop jobs restore exact prepared inputs and save only after verifying unchanged bytes", () => {
  for (const [name, id, profile] of [["windows-complete-package", "runtime", "windows-runtime"]]) {
    const job = workflow.jobs[name];
    assert.equal(job.needs, undefined, name);
    const steps = job.steps;
    const plan = steps.findIndex((step) => step.id === `delivery-${id}-plan`);
    const restore = steps.findIndex((step) => step.id === `delivery-${id}-restore`);
    const packaging = steps.findIndex((step) => step.name?.startsWith("Build full "));
    const verify = steps.findIndex((step) => step.id === `delivery-${id}-after-package`);
    const save = steps.findIndex(
      (step) =>
        step.name === `Save verified ${id === "runtime" ? "Windows runtime" : "macOS baseline"}`,
    );
    assert.ok(
      plan >= 0 && restore > plan && packaging > restore && verify > packaging && save > verify,
      name,
    );
    assert.match(steps[plan].run, new RegExp(`core-cache\\.mjs plan core ${profile}`));
    assert.match(steps[verify].run, new RegExp(`core-cache\\.mjs verify core ${profile}`));
    assert.equal(steps[restore].if, "inputs.reuse_prepared_inputs");
    assert.equal(steps[restore].with["restore-keys"], undefined);
    assert.equal(steps[restore].with.key, `\u0024{{ steps.delivery-${id}-plan.outputs.key }}`);
    assert.equal(steps[save].with.path, steps[restore].with.path);
    assert.equal(steps[save].with.key, steps[restore].with.key);
    const context = {
      [`delivery-${id}-after-package`]: { outputs: { hit: "true", integrity: "verified" } },
      [`delivery-${id}-restore`]: { outputs: { "cache-hit": "false" } },
    };
    assert.equal(eligible(steps[save].if, context), true);
    assert.equal(eligible(steps[save].if, context, true), false);
    context[`delivery-${id}-after-package`].outputs.hit = "false";
    assert.equal(eligible(steps[save].if, context), id === "runtime");
    if (id === "runtime") {
      assert.equal(
        eligible(steps[save].if, context, false, {
          ref: "refs/tags/release",
          event: { repository: { default_branch: "main" } },
        }),
        false,
      );
      context[`delivery-${id}-after-package`].outputs.integrity = "rejected";
      assert.equal(eligible(steps[save].if, context), false);
      context[`delivery-${id}-after-package`].outputs.integrity = "verified";
    }
    context[`delivery-${id}-restore`].outputs["cache-hit"] = "true";
    assert.equal(eligible(steps[save].if, context), false);
    assert.equal(steps[save]["continue-on-error"], true);
    assert.equal(steps[save]["timeout-minutes"], 2);
  }
});

test("real source types prepare only for an explicit manual tuple and preserve existing admission", () => {
  const input = workflow.on.workflow_dispatch.inputs.source_types_input;
  assert.equal(input.default, "");
  const steps = workflow.jobs["delivery-fixtures"].steps.filter((step) =>
    step.name?.startsWith("Source types:"),
  );
  assert.ok(steps.length > 0);
  for (const step of steps) {
    assert.ok(
      step.if.includes(
        "github.event_name == 'workflow_dispatch' && inputs.source_types_input != ''",
      ),
    );
    assert.equal(
      step["continue-on-error"],
      step.uses === "actions/cache/save@v4" ? true : undefined,
    );
  }
  const code = steps.map((step) => step.run ?? "").join("\n");
  for (const contract of [
    "read-hosted-peer-input.mjs",
    "write-hosted-group.mjs",
    "readFinalGroup",
    "prepareQualityUpstreams",
    "bindQualityUpstreamInputs",
    "acquireBuild",
    "verifyOfficialSDK",
    "checkTypes(",
  ])
    assert.ok(code.includes(contract), contract);
  assert.match(code, /--prepare --reuse-prepared --with-flock/);
  assert.match(code, /ciCores\('required'\)/);
  assert.doesNotMatch(code, /current-core|adaptation/);
  assert.doesNotMatch(code, /affected-check|run-quality-ci|SOURCE_BASE_SHA|plan\.typecheck/);
});

test("manual source type input binds exactly three commits to the actual GEA dispatch", (t) => {
  const step = workflow.jobs["delivery-fixtures"].steps.find(
    (step) => step.id === "source-types-input",
  );
  const script = step.run.match(/<<'NODE'[^\n]*\n([\s\S]*?)\nNODE/)[1];
  const directory = mkdtempSync(join(tmpdir(), "source-types-event-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const tuple = {
    workbench: "1".repeat(40),
    manage: "2".repeat(40),
    gea: "3".repeat(40),
  };
  const output = join(directory, "output");
  const env = {
    ...process.env,
    SOURCE_TYPES_INPUT: JSON.stringify(tuple),
    GITHUB_EVENT_NAME: "workflow_dispatch",
    GITHUB_REPOSITORY: "CleverC2200/dsh-gea-plugin",
    GITHUB_SHA: tuple.gea,
    GITHUB_OUTPUT: output,
  };
  const run = (extra) =>
    spawnSync(process.execPath, ["--input-type=module", "-e", script], {
      encoding: "utf8",
      env: { ...env, ...extra },
    });
  assert.equal(run({}).status, 0);
  assert.equal(
    readFileSync(output, "utf8"),
    `workbench=${tuple.workbench}\nmanage=${tuple.manage}\ngea=${tuple.gea}\n`,
  );
  for (const extra of [
    { GITHUB_EVENT_NAME: "pull_request" },
    { GITHUB_REPOSITORY: "other/repository" },
    { GITHUB_SHA: "4".repeat(40) },
    { SOURCE_TYPES_INPUT: JSON.stringify({ ...tuple, manage: "short" }) },
    { SOURCE_TYPES_INPUT: JSON.stringify({ ...tuple, extra: "4".repeat(40) }) },
    {
      SOURCE_TYPES_INPUT: JSON.stringify({
        workbench: tuple.workbench,
        manage: tuple.manage,
      }),
    },
  ])
    assert.notEqual(run(extra).status, 0, JSON.stringify(extra));
});

test("manual source type inline Node programs are valid without preparing dependencies", () => {
  for (const step of workflow.jobs["delivery-fixtures"].steps.filter(
    (step) => step.name?.startsWith("Source types:") && step.run?.includes("<<'NODE'"),
  )) {
    const script = step.run.match(/<<'NODE'[^\n]*\n([\s\S]*?)\nNODE/)[1];
    const checked = spawnSync(process.execPath, ["--input-type=module", "--check"], {
      input: script,
      encoding: "utf8",
    });
    assert.equal(checked.status, 0, `${step.name}: ${checked.stderr}`);
  }
});

test("manual type diagnostics retain the prepared SDK and attempt every owner before failing", () => {
  const job = workflow.jobs["delivery-fixtures"],
    steps = job.steps;
  assert.equal(job["timeout-minutes"], 60);
  const index = (name) => steps.findIndex((step) => step.name === "Source types: " + name);
  const prepared = index("prepare or verify the SDK once"),
    saved = index("save only the verified SDK cache");
  assert.ok(
    prepared >= 0 &&
      saved > prepared &&
      saved < index("prepare locked owner dependencies and existing upstreams"),
  );
  const smoke = steps[index("run the four real configurations and retain source identity")].run;
  assert.match(
    smoke,
    /for \(const entry of manifest\.repositories\) \{\s*process\.chdir\(entry\.path\);\s*let sdk;\s*try \{/,
  );
  assert.match(
    smoke,
    /completed\.push\(\{ repo: entry\.repo, head: entry\.head, sdk, status: 'failed'/,
  );
  assert.match(smoke, /failure \?\?= error/);
  assert.ok(smoke.indexOf("await readFinalGroup") > smoke.indexOf("status: 'failed'"));
  assert.ok(smoke.includes("if (failure) throw failure"));
});

test("delivery job environment excludes contexts unavailable at job initialization", () => {
  for (const [name, job] of Object.entries(workflow.jobs))
    assert.doesNotMatch(JSON.stringify(job.env ?? {}), /\$\{\{\s*(?:runner|env|steps|job)\./, name);
});

test("delivery initializes isolated download paths after Node setup through the runtime environment", (t) => {
  const directory = mkdtempSync(join(tmpdir(), "delivery-runtime-env-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  for (const name of ["windows-complete-package"]) {
    const steps = workflow.jobs[name].steps;
    const initialized = steps.findIndex(
      (step) => step.name === "Initialize isolated delivery download paths",
    );
    assert.ok(initialized > steps.findIndex((step) => step.uses === "actions/setup-node@v4"));
    assert.ok(initialized < steps.findIndex((step) => step.id === "delivery-tool-path"));
    const output = join(directory, name + "-env");
    const result = spawnSync("sh", ["-c", steps[initialized].run], {
      encoding: "utf8",
      env: { ...process.env, RUNNER_TEMP: directory, GITHUB_ENV: output },
    });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(
      readFileSync(output, "utf8"),
      `COREPACK_HOME=${join(directory, "delivery-downloads/corepack")}\nELECTRON_CACHE=${join(directory, "delivery-downloads/electron")}\nELECTRON_BUILDER_CACHE=${join(directory, "delivery-downloads/electron-builder")}\n`,
    );
  }
});

test("manual type step preserves a failing process status and its tee diagnostics", (t) => {
  const directory = mkdtempSync(join(tmpdir(), "delivery-type-failure-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  mkdirSync(join(directory, ".runtime/source-types"), { recursive: true });
  const step = workflow.jobs["delivery-fixtures"].steps.find(
    (step) =>
      step.name === "Source types: run the four real configurations and retain source identity",
  );
  const result = spawnSync(
    "bash",
    [
      "-e",
      "-c",
      `node() { printf 'SOURCE_TYPES_FAILED: real configuration\\n' >&2; return 37; }\n${step.run}`,
    ],
    {
      cwd: directory,
      encoding: "utf8",
    },
  );
  assert.equal(result.status, 37, result.stdout + result.stderr);
  assert.equal(step["continue-on-error"], undefined);
  assert.match(
    readFileSync(join(directory, ".runtime/source-types/checks.log"), "utf8"),
    /SOURCE_TYPES_FAILED: real configuration/,
  );
});

test("signed and recovery-only dispatch isolate the protected branch from delivery jobs", () => {
  const inputs = {
    windows_candidate_acceptance: true,
    windows_complete_input: "unrelated",
    windows_certificate_test: true,
    windows_overwrite_artifact_run: "123",
    windows_store_probe: true,
    windows_diagnostics: true,
  };
  const event = {
    event_name: "workflow_dispatch",
    ref: "refs/heads/codex/gea-360-signed-1215",
    actor: "CleverC2200",
    triggering_actor: "CleverC2200",
    repository: "CleverC2200/dsh-gea-plugin",
  };
  const selected = (github, format = "msi-pair") =>
    Object.keys(workflow.jobs).filter((id) =>
      Function(
        "github",
        "inputs",
        "needs",
        `return (${workflow.jobs[id].if})`,
      )(github, inputs, {
        "windows-candidate-preflight": { outputs: { format } },
      }),
    );
  const candidateJobs = ["windows-candidate-preflight", "windows-candidate", "signed-acceptance"];
  assert.deepEqual(selected(event), candidateJobs);
  assert.deepEqual(selected(event, "nsis-b"), candidateJobs.slice(0, 2));
  const env = workflow.jobs["windows-candidate"].env;
  for (const [mode, msi, next] of [
    ["msi-pair", "true", "0.2.0-rc.2.20261218.906"],
    ["nsis-b", "false", ""],
  ]) {
    const evaluate = (key) =>
      Function(
        "format",
        "return (" +
          env[key]
            .slice(3, -2)
            .replace("needs.windows-candidate-preflight.outputs.format", "format") +
          ")",
      )(mode);
    assert.equal(evaluate("GEA_CANDIDATE_FORMAT"), mode);
    assert.equal(evaluate("GEA_MSI_UPDATE"), msi);
    assert.equal(evaluate("GEA_NEXT_VERSION"), next);
  }
  for (const key of ["actor", "triggering_actor", "repository", "ref", "event_name"]) {
    assert.deepEqual(selected({ ...event, [key]: "other" }), []);
  }
  inputs.windows_recovery_only = true;
  assert.deepEqual(selected(event), []);
  inputs.windows_candidate_acceptance = false;
  assert.deepEqual(selected(event), ["windows-recovery-only"]);
  for (const key of ["actor", "triggering_actor", "repository", "ref", "event_name"]) {
    assert.deepEqual(selected({ ...event, [key]: "other" }), []);
  }
  inputs.windows_overwrite_artifact_run = "";
  inputs.prepare_windows_cache = true;
  inputs.windows_store_signing = true;
  inputs.windows_signed = true;
  inputs.mac_complete_input = "unrelated";
  assert.deepEqual(selected(event), ["windows-recovery-only"]);
  assert.deepEqual(selected({ ...event, ref: "refs/heads/main" }), []);
  for (const [key, input] of Object.entries(workflow.on.workflow_dispatch.inputs)) {
    inputs[key] = input.default ?? "";
  }
  inputs.windows_recovery_only = true;
  assert.deepEqual(selected(event), ["windows-recovery-only"]);
  inputs.windows_guard_only = true;
  assert.deepEqual(selected(event), []);
  inputs.windows_recovery_only = false;
  assert.deepEqual(selected(event), ["windows-guard-only"]);
  for (const key of ["actor", "triggering_actor", "repository", "ref", "event_name"]) {
    assert.deepEqual(selected({ ...event, [key]: "other" }), []);
  }
  inputs.windows_candidate_acceptance = true;
  assert.deepEqual(selected(event), []);
  inputs.windows_candidate_acceptance = false;
  inputs.windows_guard_only = false;
  assert.deepEqual(
    selected(event).filter((id) => candidateJobs.includes(id) || id === "windows-recovery-only"),
    [],
  );
});

test("Win11 normal dispatch isolates one unsigned case and its sealed inputs without repeating Server", () => {
  const defaults = Object.fromEntries(
    Object.entries(workflow.on.workflow_dispatch.inputs).map(([name, input]) => [
      name,
      input.default ?? "",
    ]),
  );
  const event = {
    event_name: "workflow_dispatch",
    ref: "refs/heads/codex/gea-360-signed-1215",
    actor: "CleverC2200",
    triggering_actor: "CleverC2200",
    repository: "CleverC2200/dsh-gea-plugin",
  };
  const selected = (inputs, github = event) =>
    Object.keys(workflow.jobs).filter((id) =>
      Function(
        "github",
        "inputs",
        `return (${workflow.jobs[id].if})`,
      )(github, { ...defaults, ...inputs }),
    );
  const inputs = { windows_win11_only: true, windows_signed: false };
  assert.deepEqual(selected(inputs), ["windows-win11-only"]);
  const trial = { ...inputs, windows_win11_evidence_run: "install-check" };
  assert.deepEqual(selected(trial), ["windows-installed-rehearsal"]);
  assert.deepEqual(selected({ ...trial, windows_signed: true }), []);
  assert.deepEqual(selected({ ...trial, windows_candidate_acceptance: true }), []);
  const rehearsal = workflow.jobs["windows-installed-rehearsal"];
  assert.deepEqual(rehearsal.with, { rehearsal: true });
  assert.equal(rehearsal.secrets, undefined);
  assert.equal(rehearsal.uses, workflow.jobs["signed-acceptance"].uses);
  assert.deepEqual(selected({ ...inputs, windows_signed: true }), []);
  for (const key of ["actor", "triggering_actor", "repository", "ref", "event_name"])
    assert.deepEqual(selected(inputs, { ...event, [key]: "other" }), []);
  for (const [name, value] of Object.entries(defaults)) {
    if (
      name === "windows_win11_only" ||
      name === "windows_signed" ||
      name === "reuse_prepared_inputs"
    )
      continue;
    assert.deepEqual(
      selected({ ...inputs, [name]: typeof value === "boolean" ? true : "other" }),
      [],
      name,
    );
  }
  const caller = workflow.jobs["windows-win11-only"];
  assert.deepEqual(Object.keys(caller).sort(), ["if", "permissions", "uses"]);
  assert.deepEqual(caller.permissions, { contents: "read", actions: "read" });
  assert.equal(caller.uses, "./.github/workflows/verify-win11-normal.yml");
  const child = parse(readFileSync(caller.uses, "utf8"));
  assert.deepEqual(Object.keys(child.on), ["workflow_call"]);
  assert.deepEqual(child.permissions, { contents: "read", actions: "read" });
  assert.deepEqual(Object.keys(child.jobs), ["receiver", "prepare"]);
  assert.equal(child.jobs.receiver["runs-on"], "ubuntu-24.04");
  assert.equal(child.jobs.prepare["runs-on"], "windows-2025");
  assert.equal(child.jobs.prepare.env.GEA_WINDOWS_SIGNED, "0");
  assert.doesNotMatch(
    JSON.stringify(child),
    /"environment"|"secrets"|secrets\s*(?:\.|\[)|windows-certum|resume-check\.ps1|exercise|self-hosted/,
  );
  for (const job of Object.values(child.jobs)) {
    assert.equal(job.strategy, undefined);
    assert.equal(job.needs, undefined);
  }
  assert.deepEqual(
    Object.values(child.jobs)
      .flatMap((job) => job.steps)
      .filter((step) => step.uses?.startsWith("actions/upload-artifact@"))
      .map((step) => step.with.path),
    [
      "${{ runner.temp }}/public.pem",
      "${{ runner.temp }}/receipt.json",
      "${{ runner.temp }}/gea-updates.enc\n${{ runner.temp }}/key.bin\n",
    ],
  );
  const normal = child.jobs.receiver.steps.find(
    (step) => step.name === "Verify one first-desktop standard-user normal session",
  );
  assert.equal(normal.run, "python3 scripts/windows-complete-local/win11-normal/host.py run");
  const prepare = child.jobs.prepare.steps.find(
    (step) =>
      step.name === "Build one unsigned comparable candidate without exercising Server cases",
  );
  assert.equal(prepare.run, "./gea/scripts/windows-complete-local/win11-normal/prepare.ps1");
});

test("recovery-only dispatch requires Windows preflight and separates diagnostic evidence", (t) => {
  const job = workflow.jobs["windows-recovery-only"];
  assert.deepEqual(Object.keys(job).sort(), ["if", "uses", "with"]);
  assert.deepEqual(job.with, { selection: "${{ inputs.windows_recovery_case }}" });
  assert.equal(job.uses, "./.github/workflows/verify-msi-recovery.yml");
  const recovery = parse(readFileSync(job.uses, "utf8"));
  assert.doesNotMatch(
    JSON.stringify(recovery),
    /"environment"|"secrets"|secrets\s*(?:\.|\[)|windows-certum/,
  );
  assert.deepEqual(Object.keys(recovery.jobs).sort(), ["msi", "preflight"]);
  assert.equal(recovery.jobs.msi.env.GEA_WINDOWS_SIGNED, "0");
  assert.equal(recovery.jobs.msi.needs, "preflight");
  assert.equal(
    recovery.jobs.msi.strategy.matrix.case,
    "${{ fromJSON(needs.preflight.outputs.cases) }}",
  );
  const evidence = recovery.jobs.msi.steps.at(-1).with;
  assert.equal(evidence.name, "${{ needs.preflight.outputs.prefix }}-${{ matrix.case }}");
  assert.equal(evidence.path, "resume.jsonl");
  assert.equal(evidence["if-no-files-found"], "error");
  const step = recovery.jobs.preflight.steps.find((item) => item.id === "select");
  assert.equal(step.env.SELECTION, "${{ inputs.selection }}");
  const dir = mkdtempSync(join(tmpdir(), "recovery-selection-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const cases = ["small", "committed", "rollback", "logon"];
  for (const [i, value] of [
    "all",
    ...cases,
    "",
    "ALL",
    "full",
    "small,logon",
    "a\nprefix=x",
  ].entries()) {
    const output = join(dir, String(i));
    const result = spawnSync(process.execPath, ["-e", step.run], {
      env: { ...process.env, SELECTION: value, GITHUB_OUTPUT: output },
    });
    if (i > cases.length) {
      assert.notEqual(result.status, 0);
      assert.throws(() => readFileSync(output), { code: "ENOENT" });
      continue;
    }
    assert.equal(result.status, 0);
    const selected = i ? [value] : cases;
    const prefix = i ? "msi-diagnostic" : "msi-evidence";
    assert.equal(
      readFileSync(output, "utf8"),
      `cases=${JSON.stringify(selected)}\nprefix=${prefix}\n`,
    );
  }
  assert.ok(recovery.jobs.preflight.steps.some((step) => step.run?.includes("360-*.test.ps1")));
});

test("only the direct candidate job signs and only the isolated probe receives the transfer key", () => {
  const signer = workflow.jobs["windows-candidate"];
  assert.equal(signer.environment, "windows-certum");
  assert.equal(signer.uses, undefined);
  assert.equal(signer.secrets, undefined);
  assert.equal(signer.outputs, undefined);
  const auth = signer.steps.filter((step) => step.uses === "./gea/.github/actions/windows-certum");
  assert.equal(auth.length, 1);
  assert.deepEqual(auth[0].with, {
    account: "${{ secrets.GEA_CERTUM_ACCOUNT }}",
    seed: "${{ secrets.GEA_CERTUM_TOTP_SECRET }}",
  });
  const transfer = "${{ secrets[format('GEA_QA_TRANSFER_{0}', github.sha)] }}";
  const seal = signer.steps.find((step) => step.run?.endsWith("360-transfer.mjs seal"));
  assert.deepEqual(seal.env, { GEA_TRANSFER_KEY: transfer });
  const others = signer.steps.filter((step) => step !== auth[0] && step !== seal);
  assert.doesNotMatch(JSON.stringify({ ...signer, steps: others }), /\bsecrets\s*(?:\.|\[)/i);
  const probe = workflow.jobs["signed-acceptance"];
  assert.deepEqual(probe.needs, ["windows-candidate-preflight", "windows-candidate"]);
  assert.equal(probe.uses, "./.github/workflows/verify-win11-installed.yml");
  assert.deepEqual(probe.with, {
    plugin: "${{ needs.windows-candidate-preflight.outputs.plugin }}",
  });
  const receiver = parse(readFileSync(probe.uses, "utf8"));
  assert.deepEqual(receiver.permissions, { contents: "read" });
  assert.deepEqual(Object.keys(receiver.jobs), ["receiver"]);
  assert.equal(receiver.on.workflow_call.inputs.rehearsal.default, false);
  const job = receiver.jobs.receiver;
  assert.equal(job["runs-on"], "ubuntu-24.04");
  assert.doesNotMatch(
    JSON.stringify(job),
    /windows-certum|GEA_CERTUM|self-hosted|matrix|360-probe/,
  );
  assert.equal(JSON.stringify(job).split("secrets.").length, 2);
  const open = job.steps.find((s) => s.run?.endsWith("360-transfer.mjs open"));
  assert.equal(open.if, "!inputs.rehearsal");
  assert.deepEqual(open.env, {
    GEA_TRANSFER_KEY: "${{ secrets.transfer_key }}",
  });
  assert.deepEqual(
    job.steps.filter((s) => s.uses?.startsWith("actions/upload-artifact@")).map((s) => s.with.path),
    ["${{ runner.temp }}/installed.json"],
  );
  assert.deepEqual(probe.secrets, { transfer_key: transfer });
  assert.equal(workflow.jobs["recovery-fixtures"], undefined);
  assert.equal(signer.needs, "windows-candidate-preflight");
  const preflight = workflow.jobs["windows-candidate-preflight"];
  assert.equal(preflight.environment, undefined);
  assert.equal(preflight.secrets, undefined);
  assert.deepEqual(preflight.permissions, { contents: "read", actions: "read" });
  assert.doesNotMatch(
    JSON.stringify(preflight),
    /secrets\s*(?:\.|\[)|windows-certum|upload-artifact|download-artifact/,
  );
  const bind = preflight.steps.find(
    (step) => step.name === "Bind candidate signing to successful same-source Win11 verification",
  );
  assert.deepEqual(bind.env, {
    GH_TOKEN: "${{ github.token }}",
    GEA_WIN11_EVIDENCE_RUN: "${{ inputs.windows_win11_evidence_run }}",
  });
  assert.equal(bind.run, "node scripts/windows-complete-local/win11-normal/pre-sign.mjs");
});

test("qualification bounds Windows concurrency and saves input evidence before running the case", () => {
  const probe = parse(readFileSync(".github/workflows/windows-360-probe.yml", "utf8")).jobs.probe;
  assert.equal(probe.strategy["max-parallel"], 4);
  assert.equal(probe.strategy["fail-fast"], false);
  const check = probe.steps.findIndex((s) => s.id === "preflight");
  const save = probe.steps.findIndex((s) => s.with?.name?.startsWith("gea-input-"));
  const run = probe.steps.findIndex((s) => s.id === "desktop");
  assert.ok(check >= 0 && save > check && run > save);
  assert.match(probe.steps[check].run, /-Qualification -Preflight/);
  assert.equal(probe.steps[run].uses, "./gea/.github/actions/360-checkpoint");
  assert.equal(probe.steps[save].if, "always() && steps.preflight.outcome != 'skipped'");
  assert.equal(probe.steps[save].with["if-no-files-found"], "error");
  assert.equal(probe.steps[run].if, undefined);
});

test("candidate workflows retain only the encrypted input and sanitized evidence", () => {
  const files = ["windows-360-probe", "verify-msi-recovery"];
  const jobs = files.flatMap((name) => {
    const config = parse(readFileSync(`.github/workflows/${name}.yml`, "utf8"));
    assert.deepEqual(Object.keys(config.on), ["workflow_call"]);
    assert.deepEqual(config.permissions, { contents: "read" });
    assert.doesNotMatch(JSON.stringify(config), /GEA_CERTUM|windows-certum/);
    assert.deepEqual(
      config.on.workflow_call?.secrets,
      name === "windows-360-probe" ? { transfer_key: { required: true } } : undefined,
    );
    return Object.values(config.jobs);
  });
  jobs.unshift(workflow.jobs["windows-candidate"]);
  assert.doesNotMatch(JSON.stringify(jobs), /gea-application-manifest\.txt/);
  assert.deepEqual(
    jobs.flatMap((job) => job.environment ?? []),
    ["windows-certum"],
  );
  const steps = jobs.flatMap((job) => job.steps ?? []);
  assert.deepEqual(
    steps
      .filter((step) => step.uses?.startsWith("actions/upload-artifact@"))
      .map((s) => s.with.path),
    [
      "${{ runner.temp }}/gea-updates/packages.json",
      "${{ runner.temp }}/gea-updates.enc",
      "${{ runner.temp }}/gea-360-input/result.json",
      "${{ runner.temp }}/gea-360-evidence/result.json",
      "resume.jsonl",
    ],
  );
  assert.deepEqual(
    steps.filter((step) => step.env?.GEA_TRANSFER_KEY).map((step) => step.run.split(" ").at(-1)),
    ["seal", "open"],
  );
  assert.ok(steps.some((step) => step.run?.includes("360-*.test.ps1")));
});

test("the control pair uploads observations without access to packages, signing or transfer keys", () => {
  const control = workflow.jobs["windows-guard-only"];
  assert.deepEqual(control.strategy.matrix.group, ["A", "B"]);
  assert.equal(control.strategy["max-parallel"], 1);
  assert.equal(control.strategy["fail-fast"], false);
  assert.deepEqual(control.permissions, { contents: "read" });
  assert.doesNotMatch(
    JSON.stringify(control),
    /secrets|environment|signing|download-artifact|gea-updates/i,
  );
  const probe = parse(readFileSync(".github/workflows/windows-360-probe.yml", "utf8")).jobs.probe;
  for (const job of [control, probe]) {
    const desktop = job.steps.findIndex((step) => step.id === "desktop");
    const setup = job.steps.findIndex((step) =>
      step.run?.includes("--modules-dir ../360-checkpoint/node_modules"),
    );
    assert.ok(setup >= 0 && desktop > setup);
    assert.equal(job.steps[setup]["working-directory"], "gea/.github/actions/serial-merge");
    assert.match(
      job.steps[setup].run,
      /--ignore-workspace install --frozen-lockfile --ignore-scripts/,
    );
    assert.equal(job.steps[desktop].uses, "./gea/.github/actions/360-checkpoint");
    assert.doesNotMatch(JSON.stringify(job.steps), /360-checkpoint\.ps1|uses":"[^"]*serial-merge/);
  }
  const action = parse(readFileSync(".github/actions/360-checkpoint/action.yml", "utf8"));
  assert.deepEqual(action.runs, { using: "node24", main: "index.mjs" });
  assert.equal(action.inputs, undefined);
});

function foregroundFixture(t, exitCode = 0) {
  const root = mkdtempSync(join(tmpdir(), "gea-observe-"));
  t.after(() => rmSync(root, { force: true, recursive: true }));
  const stages = join(root, "gea-checkpoints");
  const terminal = join(root, "gea-360-evidence", "result.json");
  mkdirSync(stages);
  mkdirSync(join(root, "gea-360-evidence"));
  const child = spawn(process.execPath, ["-e", `process.exit(${exitCode})`], { stdio: "ignore" });
  const env = {
    RUNNER_TEMP: root,
    GITHUB_SHA: "a".repeat(40),
    GITHUB_RUN_ID: "49516563617",
    GITHUB_RUN_ATTEMPT: "1",
    GITHUB_JOB: "windows-guard-only",
    GEA_SIGNED_GROUP: "A",
    GEA_GUARD_ONLY: "true",
    GEA_CASE_ID: "guard-A",
  };
  const write = (stage, extra = {}) =>
    writeFileSync(
      join(stages, stage + ".json"),
      JSON.stringify({
        source: env.GITHUB_SHA,
        run: env.GITHUB_RUN_ID,
        attempt: "1",
        job: env.GITHUB_JOB,
        case: "guard-A",
        scope: "guard-only",
        probePid: child.pid,
        stage,
        status: "incomplete",
        candidates: [],
        ...extra,
      }),
    );
  const finish = (extra = {}) =>
    writeFileSync(
      terminal,
      JSON.stringify({
        group: "A",
        scope: "guard-only",
        status: "observed",
        completedUtc: "2026-12-15T10:31:00Z",
        ...extra,
      }),
    );
  const result = () => JSON.parse(readFileSync(terminal, "utf8"));
  return { child, env, write, finish, result };
}

test("the foreground probe keeps its actual exit and original failure after an incomplete checkpoint sequence", async (t) => {
  const { observeProbe } = await import("./windows-complete-local/360-checkpoint.mjs");
  const fixture = foregroundFixture(t, 9);
  fixture.write("prepared");
  const failure = { stage: "download-360", reason: "installer-verification-failed" };
  fixture.finish({ status: "failed", failure });
  const saved = [];
  const ok = await observeProbe(fixture.child, fixture.env, {
    async uploadArtifact(name, files) {
      saved.push(name);
      assert.equal(JSON.parse(readFileSync(files[0], "utf8")).stage, "prepared");
      return { id: 1 };
    },
  });
  assert.equal(ok, false);
  assert.deepEqual(saved, ["gea-stage-guard-A-prepared-1"]);
  const result = fixture.result();
  assert.deepEqual(result.failure, failure);
  assert.equal(result.observer.pid, fixture.child.pid);
  assert.equal(result.observer.exitCode, 9);
  assert.equal(result.observer.missing, "verified");
});

test("reject foreign or private phase data before publication and retain the original installer error on upload failure", async (t) => {
  const { observeProbe } = await import("./windows-complete-local/360-checkpoint.mjs");
  for (const extra of [
    { source: "b".repeat(40) },
    { run: "32" },
    { probePid: -1 },
    { command: "private" },
    { previous: { url: "private" } },
    { image: "https://private" },
    { msiControl: { package: "private" } },
    { candidates: ["private"] },
    { job: "z".repeat(9000) },
    {},
  ]) {
    const fixture = foregroundFixture(t);
    fixture.write("prepared", extra);
    const failure = { stage: "install-360", reason: "installer-nonzero-exit" };
    fixture.finish({ status: "failed", failure });
    let calls = 0;
    const ok = await observeProbe(fixture.child, fixture.env, {
      async uploadArtifact() {
        calls++;
        throw Error("private");
      },
    });
    assert.equal(ok, false);
    assert.equal(calls, Object.keys(extra).length ? 0 : 1);
    assert.equal(fixture.result().observer.unconfirmed, "prepared");
    assert.equal(fixture.result().observer.problem, calls ? "upload" : "validation");
    assert.deepEqual(fixture.result().failure, failure);
    assert.doesNotMatch(JSON.stringify(fixture.result()), /private/);
  }
});

test("the guard control completes only after each required receipt is acknowledged", async (t) => {
  const { observeProbe, probeStages } = await import("./windows-complete-local/360-checkpoint.mjs");
  const stages = [
    "prepared",
    "verified",
    "ready",
    "minute1",
    "minute2",
    "minute3",
    "minute4",
    "minute5",
    "msi-before",
    "msi-returned",
    "msi-verified",
    "msi-removed",
  ];
  assert.deepEqual(probeStages("A", true), stages);
  assert.deepEqual(probeStages("B", true), [...stages.slice(0, 2), "returned", ...stages.slice(2)]);
  assert.deepEqual(probeStages("D", false), [
    "prepared",
    "verified",
    "returned",
    "ready",
    "launched",
    "installed",
    "reopened",
  ]);
  const fixture = foregroundFixture(t);
  const sample = {
    status: "incomplete",
    definition: "b".repeat(64),
    payload: "c".repeat(64),
    package: "d".repeat(64),
  };
  for (const stage of stages) {
    if (stage === "msi-returned") Object.assign(sample, { pid: 43, installCode: 0 });
    if (stage === "msi-verified") Object.assign(sample, { content: true, perUser: true });
    if (stage === "msi-removed")
      Object.assign(sample, { removeCode: 0, removed: true, status: "passed" });
    fixture.write(stage, stage.startsWith("msi-") ? { msiControl: sample } : {});
  }
  fixture.finish({ msiControl: sample });
  const ok = await observeProbe(fixture.child, fixture.env, {
    async uploadArtifact() {
      return { id: 74 };
    },
  });
  assert.equal(ok, true);
  assert.deepEqual(fixture.result().observer.confirmed, stages);
});

test("the child receives the probe identity and no Action upload credentials", async () => {
  const { probeEnvironment } = await import("./windows-complete-local/360-checkpoint.mjs");
  const identity = {
    GITHUB_RUN_ID: "49516563617",
    GEA_SIGNED_GROUP: "B",
    RUNNER_TEMP: "test",
    RUNNER_TRACKING_ID: "unchanged",
    GEA_WINDOWS_STORE_CERT_SHA1: "public",
  };
  assert.deepEqual(
    probeEnvironment({
      ...identity,
      ACTIONS_RUNTIME_TOKEN: "private",
      INPUT_TOKEN: "private",
      GEA_TRANSFER_KEY: "private",
      ACTIONS_RESULTS_URL: "private",
      GITHUB_TOKEN: "private",
    }),
    identity,
  );
});
