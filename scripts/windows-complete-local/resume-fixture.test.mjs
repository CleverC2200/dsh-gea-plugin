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
