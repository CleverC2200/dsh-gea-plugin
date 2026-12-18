import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, writeFile, rm, readdir, access, mkdir } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { pauseCommittedWrapper, verifyCoordinatorRetryFiles } from "./resume-fixture.mjs";
import { writeApplicationManifest } from "./installer-recovery.mjs";
import { verifyInstalledFiles } from "./360-msi.mjs";

test("coordinator retry verifies the unchanged payload and its exact preserved synthetic draft", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "gea-coordinator-inventory-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const app = join(directory, "app");
  await mkdir(join(app, "resources"), { recursive: true });
  await writeFile(join(app, "GEA Desktop.exe"), "original executable");
  const archive = join(app, "resources", "app.asar");
  await writeFile(archive, "original archive");
  const manifest = join(directory, "manifest.txt");
  await writeApplicationManifest(app, manifest);
  const originalManifest = await readFile(manifest);
  const draft = join(app, "coordinator-loss-draft.txt");
  await writeFile(draft, "original coordinator draft");
  await assert.rejects(verifyInstalledFiles(app, manifest), /PAYLOAD_MISMATCH/);
  assert.equal(await verifyCoordinatorRetryFiles(app, manifest), 3);
  assert.equal(await readFile(draft, "utf8"), "original coordinator draft");
  assert.deepEqual(await readFile(manifest), originalManifest);
  await writeFile(draft, "changed draft");
  await assert.rejects(verifyCoordinatorRetryFiles(app, manifest), /PAYLOAD_MISMATCH/);
  assert.equal(await readFile(draft, "utf8"), "changed draft");
  await rm(draft);
  await assert.rejects(verifyCoordinatorRetryFiles(app, manifest), /PAYLOAD_MISMATCH/);
  await writeFile(draft, "original coordinator draft");
  const unrelated = join(app, "unrelated.txt");
  await writeFile(unrelated, "unexpected");
  await assert.rejects(verifyCoordinatorRetryFiles(app, manifest), /PAYLOAD_MISMATCH/);
  assert.equal(await readFile(unrelated, "utf8"), "unexpected");
  await rm(unrelated);
  await writeFile(archive, "changed archive");
  await assert.rejects(verifyCoordinatorRetryFiles(app, manifest), /PAYLOAD_MISMATCH/);
  await rm(archive);
  await assert.rejects(verifyCoordinatorRetryFiles(app, manifest), /PAYLOAD_MISMATCH/);
  await writeFile(archive, "original archive");
  await writeApplicationManifest(app, manifest);
  await assert.rejects(verifyCoordinatorRetryFiles(app, manifest), /FIXTURE_DRAFT_ALREADY_MANAGED/);
  assert.equal(await readFile(draft, "utf8"), "original coordinator draft");
});

const template = await readFile(
  new URL("../../desktop/build/msi-update.nsi", import.meta.url),
  "utf8",
);
for (const newline of ["\n", "\r\n"]) {
  test(`prepared ${JSON.stringify(newline)} wrapper pauses only after native install, readiness and settle`, async (t) => {
    const directory = await mkdtemp(join(tmpdir(), "gea-commit-hook-"));
    t.after(() => rm(directory, { recursive: true, force: true }));
    const file = join(directory, "update.nsi");
    await writeFile(file, "\uFEFF" + template.replaceAll("\r\n", "\n").replaceAll("\n", newline));
    await pauseCommittedWrapper(file, "0.2.0-rc.2.20261215.913");
    const prepared = (await readFile(file, "utf8")).replaceAll("\r\n", "\n");
    assert.equal(prepared[0], "\uFEFF");
    assert.equal(prepared.split("  Sleep 15000").length, 2);
    assert.match(
      prepared,
      /gate-commit[\s\S]*settle[\s\S]*FileOpen \$0 "\$TEMP\\Synear-GEA-0\.2\.0-rc\.2\.20261215\.913-committed\.ready" w\n  FileWrite \$0 "\$2"\n  FileClose \$0\n  Sleep 15000\n  SetErrorLevel 0\nSectionEnd/,
    );
  });
}

test("missing or ambiguous commit points leave the prepared wrapper unchanged", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "gea-commit-refuse-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const file = join(directory, "update.nsi");
  for (const source of [
    "SectionEnd\r\n",
    "  SetErrorLevel 0\r\nSectionEnd\r\n  SetErrorLevel 0\r\nSectionEnd",
  ]) {
    await writeFile(file, source);
    await assert.rejects(
      pauseCommittedWrapper(file, "0.2.0-rc.2.20261215.913"),
      /FIXTURE_COMMIT_HOOK_DRIFT/,
    );
    assert.equal(await readFile(file, "utf8"), source);
  }
});

test("non-signed fixture modules declare existing registered CI regression consumers", async () => {
  const policy = JSON.parse(
    await readFile(new URL("../ci-test-policy.json", import.meta.url), "utf8"),
  );
  const files = (await readdir(new URL(".", import.meta.url))).filter((file) =>
    /-fixture(?:\.test)?\.mjs$/.test(file),
  );
  assert.ok(files.length);
  for (const file of files) {
    const source = "scripts/windows-complete-local/" + file;
    const rules = policy.rules.filter(
      (rule) =>
        (!rule.repo || rule.repo === "dsh-gea-plugin") && new RegExp(rule.pattern).test(source),
    );
    const regressions = [...new Set(rules.flatMap((rule) => rule.sourceTests ?? rule.tests))];
    assert.ok(regressions.length, "CI impact missing for " + source);
    for (const regression of regressions) {
      assert.ok(policy.tests.includes(regression), "CI test not registered: " + regression);
      await access(new URL("../../" + regression, import.meta.url));
    }
  }
});

test("controlled reboot wrapper only substitutes successful native exits and refuses template drift", async (t) => {
  const { prepareRebootWrapper, controlledBootSource } = await import("./resume-fixture.mjs");
  const folder = await mkdtemp(join(tmpdir(), "gea-reboot-wrapper-"));
  t.after(() => rm(folder, { recursive: true, force: true }));
  const path = join(folder, "update.nsi");
  for (const checkoutNewline of ["\n", "\r\n"]) {
    const checkout = template.replaceAll("\r\n", "\n").replaceAll("\n", checkoutNewline);
    for (const code of [3010, 1641])
      await t.test(`${JSON.stringify(checkoutNewline)} checkout ${code}`, async () => {
        const input =
          code === 1641 ? checkout.replaceAll("\r\n", "\n").replaceAll("\n", "\r\n") : checkout;
        assert.equal(input.includes("\r\r\n"), false);
        await writeFile(path, input);
        await prepareRebootWrapper(path, code);
        const result = await readFile(path, "utf8");
        assert.ok(result.includes(`  \${If} $1 == 0\n    StrCpy $1 ${code}\n  \${EndIf}`));
        await assert.rejects(prepareRebootWrapper(path, code), /FIXTURE_REBOOT_HOOK_DRIFT/);
      });
  }
  const source = await readFile(
    new URL("../../desktop/build/UpdateRecovery.cs", import.meta.url),
    "utf8",
  );
  const fixture = await controlledBootSource(source, "D:\\controlled-boot.txt");
  assert.ok(fixture.includes('return File.ReadAllText(@"D:\\controlled-boot.txt").Trim();'));
  await assert.rejects(controlledBootSource("drift", "ignored"), /FIXTURE_BOOT_HOOK_DRIFT/);
});

test("system compiler reboot inventory keeps every other payload file strict", async (t) => {
  const { verifyRebootSystemFiles } = await import("./resume-fixture.mjs");
  const folder = await mkdtemp(join(tmpdir(), "gea-reboot-system-check-"));
  t.after(() => rm(folder, { recursive: true, force: true }));
  const app = join(folder, "app");
  await mkdir(app);
  await writeFile(join(app, "GEA Desktop.exe"), "original");
  const manifest = join(folder, "manifest.txt");
  await writeApplicationManifest(app, manifest);
  const lines = (await readFile(manifest)).toString("utf16le").split("\r\n");
  lines.splice(
    lines.length - 2,
    0,
    "Fa05f99734f7c4822fefc12b367af21fd0976ed6608752fb1e1e80b6ece7ecbbb",
    "d3dcompiler_47.dll",
  );
  await writeFile(manifest, Buffer.from(lines.join("\r\n"), "utf16le"));
  assert.equal(await verifyRebootSystemFiles(app, manifest), 1);
  await writeFile(join(app, "d3dcompiler_47.dll"), "unexpected local compiler");
  await assert.rejects(verifyRebootSystemFiles(app, manifest), /PAYLOAD_MISMATCH/);
  await rm(join(app, "d3dcompiler_47.dll"));
  await writeFile(join(app, "GEA Desktop.exe"), "changed");
  await assert.rejects(verifyRebootSystemFiles(app, manifest), /PAYLOAD_MISMATCH/);
});

test("controlled recovery compilation selects exactly one Windows or POSIX source argument", async () => {
  const { recoverySourceIndex } = await import("./resume-fixture.mjs");
  assert.equal(
    recoverySourceIndex([
      "/out:C:\\build\\UpdateRecovery.cs",
      "C:\\source with spaces\\desktop\\build\\UpdateRecovery.cs",
    ]),
    1,
  );
  assert.equal(recoverySourceIndex(["/Users/source/desktop/build/UpdateRecovery.cs"]), 0);
  for (const args of [
    ["C:\\source\\OtherUpdateRecovery.cs"],
    [],
    ["C:\\one\\UpdateRecovery.cs", "/two/UpdateRecovery.cs"],
  ])
    assert.throws(() => recoverySourceIndex(args), /FIXTURE_RECOVERY_SOURCE_MISSING_OR_AMBIGUOUS/);
});

test("controlled progress interruption only instruments the artifact source once", async () => {
  const { controlledProgressSource } = await import("./resume-fixture.mjs");
  const source = await readFile(
    new URL("../../desktop/build/UpdateRecovery.cs", import.meta.url),
    "utf8",
  );
  for (const newline of ["\n", "\r\n"]) {
    const fixture = controlledProgressSource(
      source.replaceAll("\r\n", "\n").replaceAll("\n", newline),
      "C:\\temp with spaces\\progress-",
    );
    assert.ok(fixture.includes('string trigger = @"C:\\temp with spaces\\progress-" + phase;'));
  }
  assert.throws(() => controlledProgressSource("drift", "ignored"), /FIXTURE_PROGRESS_HOOK_DRIFT/);
});

test("single-byte repair accepts only its own exact preserved draft and keeps the strict payload", async (t) => {
  const { verifyDamageRetryFiles } = await import("./resume-fixture.mjs");
  const directory = await mkdtemp(join(tmpdir(), "gea-damage-inventory-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const app = join(directory, "app");
  await mkdir(app);
  await writeFile(join(app, "GEA Desktop.exe"), "original executable");
  const marker = join(app, "version");
  await writeFile(marker, "marker");
  const manifest = join(directory, "manifest.txt");
  await writeApplicationManifest(app, manifest);
  const originalManifest = await readFile(manifest);
  const draft = join(app, "t6-damage-preserved-draft.txt");
  await writeFile(draft, "preserved during single-byte interrupted repair");
  await assert.rejects(verifyInstalledFiles(app, manifest), /PAYLOAD_MISMATCH/);
  assert.equal(await verifyDamageRetryFiles(app, manifest), 3);
  await assert.rejects(verifyCoordinatorRetryFiles(app, manifest), /PAYLOAD_MISMATCH/);
  await writeFile(draft, "preserved during single-byte interrupted repaiR");
  await assert.rejects(verifyDamageRetryFiles(app, manifest), /PAYLOAD_MISMATCH/);
  await writeFile(draft, "preserved during single-byte interrupted repair");
  const other = join(app, "coordinator-loss-draft.txt");
  await writeFile(other, "original coordinator draft");
  await assert.rejects(verifyDamageRetryFiles(app, manifest), /PAYLOAD_MISMATCH/);
  await rm(other);
  await writeFile(marker, "Marker");
  await assert.rejects(verifyDamageRetryFiles(app, manifest), /PAYLOAD_MISMATCH/);
  await writeFile(marker, "marker");
  await rm(draft);
  await assert.rejects(verifyDamageRetryFiles(app, manifest), /PAYLOAD_MISMATCH/);
  assert.deepEqual(await readFile(manifest), originalManifest);
});

test("isolated native inventory fixture creates 15000 real files matching its source manifest", async (t) => {
  const { createManagedInventoryPayload } = await import("./360-managed-inventory.mjs");
  const root = await mkdtemp(join(tmpdir(), "gea-native-inventory-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const executable = join(root, "seed.exe");
  await writeFile(executable, "verified synthetic executable");
  const app = join(root, "app");
  await createManagedInventoryPayload(app, executable);
  assert.equal(await readFile(join(app, "old-managed-only.dll"), "utf8"), "managed predecessor");
  assert.equal(
    await readFile(join(app, "resources", "库存", "file-14999.dll"), "utf8"),
    "managed inventory fixture 14999\n",
  );
  const manifest = join(root, "manifest.txt");
  await writeApplicationManifest(app, manifest);
  assert.equal(await verifyInstalledFiles(app, manifest), 15000);
  await writeFile(join(app, "resources", "库存", "file-14999.dll"), "tampered inventory fixture");
  await assert.rejects(verifyInstalledFiles(app, manifest), /PAYLOAD_MISMATCH/);
});
