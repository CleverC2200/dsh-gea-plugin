import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, writeFile, rm, readdir, access } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { pauseCommittedWrapper } from "./resume-fixture.mjs";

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
