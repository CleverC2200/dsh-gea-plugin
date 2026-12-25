import test from "node:test";
import { createHash } from "node:crypto";
import assert from "node:assert/strict";
import {
  copyFileSync,
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  readFileSync,
  utimesSync,
  rmSync,
  existsSync,
  symlinkSync,
  realpathSync,
  lstatSync,
} from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { sourcePlugins } from "./source-composition.mjs";
import { resolveSourceInputs } from "./source-profile.mjs";
import { execFileSync, spawnSync } from "node:child_process";
import {
  readPreparedWorkbench,
  verifyPreparedWorkbench,
  prepareWorkbenchGeaAuthority,
  prepareWorkbenchAssets,
} from "./quality-workbench.mjs";

function preparedFixture(t, worktree = false, ignoredOutputs = []) {
  const root = mkdtempSync(join(tmpdir(), "gea-prepared-metadata-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const source = join(root, "source"),
    prepared = join(root, "prepared"),
    receipt = join(root, "receipt.json");
  mkdirSync(join(source, "lib/types"), { recursive: true });
  mkdirSync(join(source, "src"));
  writeFileSync(
    join(source, "package.json"),
    '{"name":"@cleverc2200/dsh-agent-workbench","version":"1.0.0","exports":{"./client":"lib/client.js"}}',
  );
  writeFileSync(join(source, "package-lock.json"), "{}");
  writeFileSync(
    join(source, ".gitignore"),
    ["node_modules/", "/lib/", ...ignoredOutputs, ""].join("\n"),
  );
  writeFileSync(join(source, "cordis.patch.yml"), "- insert: []\n");
  writeFileSync(join(source, "src/input.ts"), "export const input = true;\n");
  mkdirSync(join(source, "business/inventory-apsplan"), { recursive: true });
  writeFileSync(
    join(source, "business/inventory-apsplan/sql.config.json"),
    '{"agentId":"inventory-apsplan"}\n',
  );
  writeFileSync(
    join(source, "business/inventory-apsplan/insight-prompt.md"),
    "Analyze only the displayed measures.\n",
  );
  for (const id of ["category", "mps", "regional"]) {
    mkdirSync(join(source, "static", id), { recursive: true });

    writeFileSync(join(source, "static", id, "page.json"), "{}\n");
  }
  writeFileSync(join(source, "static/mps/sql.config.json"), '{"agentId":"mps"}\n');
  mkdirSync(join(source, "business/inventory-dealer"), { recursive: true });
  writeFileSync(
    join(source, "business/inventory-dealer/sql.config.json"),
    '{"schemaVersion":1,"agentId":"inventory-dealer"}\n',
  );
  for (const file of [
    "host.js",
    "client.js",
    "types/host.d.ts",
    "types/client.d.ts",
    "types/retired.d.ts",
  ])
    writeFileSync(join(source, "lib", file), "original output\n");
  const git = (...args) =>
    execFileSync("git", args, {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" },
    }).trim();
  git("-C", source, "init", "-q");
  git("-C", source, "remote", "add", "source", "https://example.invalid/workbench");
  git("-C", source, "add", ".");
  git(
    "-C",
    source,
    "-c",
    "user.name=fixture",
    "-c",
    "user.email=fixture@invalid",
    "commit",
    "-qm",
    "prepared source",
  );
  const head = git("-C", source, "rev-parse", "HEAD");
  if (worktree) git("-C", source, "worktree", "add", "--detach", prepared, head);
  else {
    git("clone", "--no-hardlinks", source, prepared);
    git("-C", prepared, "remote", "add", "source", "https://example.invalid/workbench");
  }
  mkdirSync(join(prepared, "lib/types"), { recursive: true });
  for (const file of ["client.js", "types/host.d.ts", "types/client.d.ts", "types/retired.d.ts"])
    copyFileSync(join(source, "lib", file), join(prepared, "lib", file));
  writeFileSync(join(prepared, "lib/host.js"), "built output\n");
  return { source, prepared, head, receipt, git };
}

function copiedSqlFixture(t, resource = "business/inventory-apsplan/sql.config.json") {
  const fixture = preparedFixture(t);
  const output = "lib/" + resource;
  mkdirSync(join(fixture.prepared, output, ".."), { recursive: true });
  copyFileSync(join(fixture.source, resource), join(fixture.prepared, output));
  return { ...fixture, resource, output };
}

test("copied query scheduler must match its frozen source and remain frozen in the receipt", async (t) => {
  const fixture = preparedFixture(t);
  const resource = "business/shared/query-scheduler.js";
  mkdirSync(join(fixture.source, "business/shared"), { recursive: true });
  writeFileSync(join(fixture.source, resource), "export const scheduler = true;\n");
  fixture.git("-C", fixture.source, "add", resource);
  fixture.git(
    "-C",
    fixture.source,
    "-c",
    "user.name=fixture",
    "-c",
    "user.email=fixture@invalid",
    "commit",
    "-qm",
    "fixed query scheduler",
  );
  fixture.head = fixture.git("-C", fixture.source, "rev-parse", "HEAD");
  fixture.git("-C", fixture.prepared, "fetch", "-q", "origin");
  fixture.git("-C", fixture.prepared, "checkout", "--detach", fixture.head);
  const output = join(fixture.prepared, "lib/query-scheduler.js");
  copyFileSync(join(fixture.source, resource), output);
  const record = await readPreparedWorkbench(fixture);
  assert.ok(record.files["lib/query-scheduler.js"]);
  writeFileSync(fixture.receipt, JSON.stringify(record));
  await verifyPreparedWorkbench(fixture);
  writeFileSync(output, "export const scheduler = false;\n");
  await assert.rejects(readPreparedWorkbench(fixture), /QUALITY_WORKBENCH_PREPARED_SOURCE_CHANGED/);
  rmSync(output);
  symlinkSync(join(fixture.source, resource), output);
  await assert.rejects(readPreparedWorkbench(fixture), /QUALITY_WORKBENCH_PREPARED_SOURCE_CHANGED/);
});

function derivedSqlFixture(t) {
  const fixture = preparedFixture(t);
  const producer = "business/inventory-orderworkbench/source-config.mjs";
  const queries = "business/inventory-orderworkbench/queries.mjs";
  mkdirSync(join(fixture.source, producer, ".."), { recursive: true });
  writeFileSync(
    join(fixture.source, producer),
    "import { query } from './queries.mjs'; export function orderWorkbenchSourceConfig(source) { return { agentId: 'inventory-orderworkbench', sourceAgent: source.agentId, query }; }\n",
  );
  writeFileSync(join(fixture.source, queries), "export const query = 'SELECT fixture';\n");
  fixture.git("-C", fixture.source, "add", producer, queries);
  fixture.git(
    "-C",
    fixture.source,
    "-c",
    "user.name=fixture",
    "-c",
    "user.email=fixture@invalid",
    "commit",
    "-qm",
    "fixed generated SQL producer",
  );
  fixture.head = fixture.git("-C", fixture.source, "rev-parse", "HEAD");
  fixture.git("-C", fixture.prepared, "fetch", "-q", "origin");
  fixture.git("-C", fixture.prepared, "checkout", "--detach", fixture.head);
  const output = "lib/business/inventory-orderworkbench/sql.config.json";
  const runtime = (file) => {
    mkdirSync(join(fixture.prepared, output, ".."), { recursive: true });
    writeFileSync(join(fixture.prepared, output, "..", file), file);
    return { file, sha256: createHash("sha256").update(file).digest("hex") };
  };
  const metricRuntime = {
    schemaVersion: 1,
    version: 1,
    revision: "000000000001" + "0".repeat(52),
    ...runtime("metric-runtime.mjs"),
    cubeRuntime: runtime("cube-runtime.mjs"),
  };
  const bytes = (query = "SELECT fixture") =>
    JSON.stringify(
      {
        agentId: "inventory-orderworkbench",
        sourceAgent: "inventory-apsplan",
        query,
        metricRuntime,
      },
      null,
      2,
    ) + "\n";
  mkdirSync(join(fixture.prepared, output, ".."), { recursive: true });
  writeFileSync(join(fixture.prepared, output), bytes());
  return { ...fixture, producer, queries, output, bytes };
}

test("derived order SQL uses its frozen producer and remains frozen in the receipt", async (t) => {
  const fixture = derivedSqlFixture(t);
  const record = await readPreparedWorkbench(fixture);
  assert.ok(record.files[fixture.output]);
  writeFileSync(fixture.receipt, JSON.stringify(record));
  await verifyPreparedWorkbench(fixture);
  writeFileSync(join(fixture.prepared, fixture.output), fixture.bytes("DELETE FROM fixture"));
  await assert.rejects(
    verifyPreparedWorkbench(fixture),
    /QUALITY_WORKBENCH_PREPARED_SOURCE_CHANGED/,
  );
});

test("derived SQL rejects changed inputs, links and unknown generated configs", async (t) => {
  for (const input of ["business/inventory-apsplan/sql.config.json", "producer", "queries"]) {
    const fixture = derivedSqlFixture(t);
    const file = fixture[input] ?? input;
    fixture.git("-C", fixture.source, "update-index", "--assume-unchanged", file);
    writeFileSync(join(fixture.source, file), "changed frozen input\n");
    await assert.rejects(
      readPreparedWorkbench(fixture),
      /QUALITY_WORKBENCH_PREPARED_SOURCE_CHANGED/,
    );
  }
  const redirected = derivedSqlFixture(t);
  const external = join(redirected.source, "..", "external-sql.json");
  writeFileSync(external, redirected.bytes());
  rmSync(join(redirected.prepared, redirected.output));
  symlinkSync(external, join(redirected.prepared, redirected.output));
  await assert.rejects(
    readPreparedWorkbench(redirected),
    /QUALITY_WORKBENCH_PREPARED_SOURCE_CHANGED/,
  );
  const stale = derivedSqlFixture(t);
  writeFileSync(join(stale.prepared, stale.output, "..", "cube-runtime.mjs"), "old cube");
  await assert.rejects(readPreparedWorkbench(stale), /QUALITY_WORKBENCH_PREPARED_SOURCE_CHANGED/);
  const unknown = derivedSqlFixture(t);
  writeFileSync(
    join(unknown.prepared, "lib/business/inventory-orderworkbench/unknown.json"),
    unknown.bytes(),
  );
  await assert.rejects(readPreparedWorkbench(unknown), /QUALITY_WORKBENCH_PREPARED_SOURCE_CHANGED/);
});

test("generated MPS SQL combines the frozen MPS config and APS budget query", async (t) => {
  const fixture = preparedFixture(t);
  const source = "static/mps/sql.config.json";
  const inventory = "business/inventory-apsplan/sql.config.json";
  const output = `lib/${source}`;
  const base = { queries: { demand: { sql: "SELECT demand" } } };
  const budget = { sql: "SELECT budget" };
  const missingValuePolicy = { amount: "unknown" };
  const json = (value) => JSON.stringify(value, null, 2) + "\n";
  mkdirSync(join(fixture.source, source, ".."), { recursive: true });
  mkdirSync(join(fixture.source, inventory, ".."), { recursive: true });
  writeFileSync(join(fixture.source, source), json(base));
  writeFileSync(
    join(fixture.source, inventory),
    json({ queries: { "page.budget-performance": budget }, missingValuePolicy }),
  );
  fixture.git("-C", fixture.source, "add", source, inventory);
  fixture.git(
    "-C",
    fixture.source,
    "-c",
    "user.name=fixture",
    "-c",
    "user.email=fixture@invalid",
    "commit",
    "-qm",
    "frozen MPS and APS inputs",
  );
  fixture.head = fixture.git("-C", fixture.source, "rev-parse", "HEAD");
  fixture.git("-C", fixture.prepared, "fetch", "-q", "origin");
  fixture.git("-C", fixture.prepared, "checkout", "--detach", fixture.head);
  mkdirSync(join(fixture.prepared, output, ".."), { recursive: true });
  const generated = (query) =>
    json({
      queries: { ...base.queries, "page.budget-performance": query },
      budgetMissingValuePolicy: missingValuePolicy,
    });
  writeFileSync(join(fixture.prepared, output), generated(budget));
  assert.ok((await readPreparedWorkbench(fixture)).files[output]);
  writeFileSync(join(fixture.prepared, output), generated({ sql: "SELECT changed" }));
  await assert.rejects(readPreparedWorkbench(fixture), /QUALITY_WORKBENCH_PREPARED_SOURCE_CHANGED/);
});

test("MPS national summary must match the frozen Workbench producer and budget", async (t) => {
  const f = preparedFixture(t);
  const base = "static/mps/sql.config.json";
  const inventory = "business/inventory-apsplan/sql.config.json";
  const producer = "scripts/mps-budget-summary.mjs";
  const output = join(f.prepared, "lib", base);
  const budget = { sql: "SELECT budget" };
  const missingValuePolicy = { amount: "unknown" };
  mkdirSync(join(f.source, "scripts"), { recursive: true });
  writeFileSync(join(f.source, base), JSON.stringify({ queries: {} }));
  writeFileSync(
    join(f.source, inventory),
    JSON.stringify({
      queries: { "page.budget-performance": budget },
      missingValuePolicy,
    }),
  );
  writeFileSync(
    join(f.source, producer),
    'export const companyBudgetSummary = ({sql}) => ({sql: sql + " GROUP BY month"});',
  );
  f.git("-C", f.source, "add", base, inventory, producer);
  f.git(
    "-C",
    f.source,
    "-c",
    "user.name=fixture",
    "-c",
    "user.email=fixture@invalid",
    "commit",
    "-qm",
    "summary",
  );
  f.head = f.git("-C", f.source, "rev-parse", "HEAD");
  f.git("-C", f.prepared, "fetch", "-q", "origin");
  f.git("-C", f.prepared, "checkout", "--detach", f.head);
  mkdirSync(join(output, ".."), { recursive: true });
  const generated = (summary) =>
    JSON.stringify(
      {
        queries: {
          "page.budget-performance": budget,
          "budget-company.calculation.summary": summary,
        },
        budgetMissingValuePolicy: missingValuePolicy,
      },
      null,
      2,
    ) + "\n";
  writeFileSync(output, generated({ sql: "SELECT budget GROUP BY month" }));
  assert.ok((await readPreparedWorkbench(f)).files["lib/" + base]);
  for (const summary of [undefined, { sql: "SELECT changed" }]) {
    writeFileSync(output, generated(summary));
    await assert.rejects(readPreparedWorkbench(f), /QUALITY_WORKBENCH_PREPARED_SOURCE_CHANGED/);
  }
});

test("derived SQL rejects staged output and redirected source or output parents", async (t) => {
  for (const change of [
    (f) => f.git("-C", f.prepared, "add", "-f", f.output),
    (f) => {
      const parent = join(f.prepared, f.output, "..");
      rmSync(parent, { recursive: true });
      symlinkSync(join(f.source, "business/inventory-apsplan"), parent, "dir");
    },
    (f) => {
      f.git("-C", f.source, "update-index", "--skip-worktree", f.producer);
      rmSync(join(f.source, f.producer));
      symlinkSync(join(f.source, f.queries), join(f.source, f.producer));
    },
  ]) {
    const fixture = derivedSqlFixture(t);
    change(fixture);
    await assert.rejects(
      readPreparedWorkbench(fixture),
      /QUALITY_WORKBENCH_(?:SOURCE_DIRTY|PREPARED_SOURCE_CHANGED)/,
    );
  }
});

test("derived SQL recomputes after its frozen source head changes", async (t) => {
  const fixture = derivedSqlFixture(t);
  await readPreparedWorkbench(fixture);
  writeFileSync(join(fixture.source, fixture.queries), "export const query = 'SELECT updated';\n");
  fixture.git("-C", fixture.source, "add", fixture.queries);
  fixture.git(
    "-C",
    fixture.source,
    "-c",
    "user.name=fixture",
    "-c",
    "user.email=fixture@invalid",
    "commit",
    "-qm",
    "updated frozen producer input",
  );
  fixture.head = fixture.git("-C", fixture.source, "rev-parse", "HEAD");
  fixture.git("-C", fixture.prepared, "fetch", "-q", "origin");
  fixture.git("-C", fixture.prepared, "checkout", "--detach", fixture.head);
  await assert.rejects(readPreparedWorkbench(fixture), /QUALITY_WORKBENCH_PREPARED_SOURCE_CHANGED/);
  writeFileSync(join(fixture.prepared, fixture.output), fixture.bytes("SELECT updated"));
  await readPreparedWorkbench(fixture);
});

test("MPS named query copies require the frozen Workbench bytes", async (t) => {
  const fixture = copiedSqlFixture(t, "static/mps/sql.config.json");
  const record = await readPreparedWorkbench(fixture);
  assert.ok(record.files[fixture.output]);
  writeFileSync(join(fixture.prepared, fixture.output), '{"agentId":"forged"}\n');
  await assert.rejects(readPreparedWorkbench(fixture), /QUALITY_WORKBENCH_PREPARED_SOURCE_CHANGED/);
});

test("the APS insight prompt must match the frozen Workbench source", async (t) => {
  const fixture = copiedSqlFixture(t, "business/inventory-apsplan/insight-prompt.md");
  const record = await readPreparedWorkbench(fixture);
  assert.match(record.files[fixture.output], /^[a-f0-9]{64}$/);
  writeFileSync(fixture.receipt, JSON.stringify(record));
  await verifyPreparedWorkbench(fixture);
  writeFileSync(join(fixture.prepared, fixture.output), "changed prompt\n");
  await assert.rejects(readPreparedWorkbench(fixture), /QUALITY_WORKBENCH_PREPARED_SOURCE_CHANGED/);
});

test("the APS SQL config copy is admitted only from the frozen Workbench blob and remains frozen in assets", async (t) => {
  const fixture = copiedSqlFixture(t);
  const record = await readPreparedWorkbench(fixture);
  writeFileSync(fixture.receipt, JSON.stringify(record));
  await verifyPreparedWorkbench(fixture);
  const assets = join(fixture.source, "..", "copied-assets");
  await prepareWorkbenchAssets({ ...fixture, assets });
  assert.deepEqual(
    readFileSync(join(assets, fixture.output)),
    readFileSync(join(fixture.source, fixture.resource)),
  );
  writeFileSync(join(fixture.prepared, fixture.output), "changed SQL config\n");
  await assert.rejects(
    verifyPreparedWorkbench(fixture),
    /QUALITY_WORKBENCH_PREPARED_SOURCE_CHANGED/,
  );
});

test("the APS config exception rejects altered sources, staging, redirects and unknown generated configs", async (t) => {
  for (const change of [
    (f) => writeFileSync(join(f.source, f.resource), "changed source\n"),
    (f) => writeFileSync(join(f.prepared, f.resource), "changed prepared source\n"),
    (f) => f.git("-C", f.prepared, "add", "-f", f.output),
    (f) => {
      rmSync(join(f.prepared, f.output));
      symlinkSync(join(f.source, f.resource), join(f.prepared, f.output));
    },
    (f) => {
      const parent = join(f.prepared, f.output, "..");
      rmSync(parent, { recursive: true });
      symlinkSync(join(f.source, f.resource, ".."), parent, "dir");
    },
    (f) =>
      copyFileSync(
        join(f.source, f.resource),
        join(f.prepared, f.output.replace("sql.config.json", "unknown.config.json")),
      ),
  ]) {
    const fixture = copiedSqlFixture(t);
    change(fixture);
    await assert.rejects(
      readPreparedWorkbench(fixture),
      /QUALITY_WORKBENCH_(?:SOURCE_DIRTY|SOURCE_BLOB_MISMATCH|PREPARED_SOURCE_CHANGED)/,
    );
  }
});

test("MPS static SQL copies require the frozen Workbench blob and reject altered output", async (t) => {
  const fixture = copiedSqlFixture(t, "static/mps/sql.config.json");
  const record = await readPreparedWorkbench(fixture);
  assert.ok(record.files[fixture.output]);
  writeFileSync(join(fixture.prepared, fixture.output), "changed SQL config\n");
  await assert.rejects(readPreparedWorkbench(fixture), /QUALITY_WORKBENCH_PREPARED_SOURCE_CHANGED/);
});

function copiedSkillFixture(
  t,
  resource = "business-resources/inventory-aqkc/skills/inventory-policy/rules/data-boundary.md",
  output = resource.replace(/^business-resources\//, "lib/business/"),
) {
  const fixture = preparedFixture(t);
  const path = join(fixture.source, "..", "manage");
  mkdirSync(join(path, resource, ".."), { recursive: true });
  writeFileSync(join(path, resource), "Only admitted inventory rows may be read.\n");
  fixture.git("-C", path, "init", "-q");
  fixture.git("-C", path, "add", ".");
  fixture.git(
    "-C",
    path,
    "-c",
    "user.name=fixture",
    "-c",
    "user.email=fixture@invalid",
    "commit",
    "-qm",
    "fixed Manage Skill",
  );
  fixture.manage = { path, head: fixture.git("-C", path, "rev-parse", "HEAD") };
  mkdirSync(join(fixture.prepared, output, ".."), { recursive: true });
  copyFileSync(join(path, resource), join(fixture.prepared, output));
  return { ...fixture, resource, output };
}

test("new AQKC Skill copies from the frozen Manage source are admitted and frozen", async (t) => {
  const fixture = copiedSkillFixture(t);
  const record = await readPreparedWorkbench(fixture);
  writeFileSync(fixture.receipt, JSON.stringify(record));
  await verifyPreparedWorkbench(fixture);
  const assets = join(fixture.source, "..", "copied-assets");
  await prepareWorkbenchAssets({ ...fixture, assets });
  assert.equal(
    readFileSync(join(assets, fixture.output), "utf8"),
    "Only admitted inventory rows may be read.\n",
  );
});

test("registered business Skill copies require identical caller-frozen Manage blobs", async (t) => {
  for (const suffix of [
    "inventory-apsplan/skills/answer-visualization/SKILL.md",
    "inventory-apsplan/skills/answer-visualization/agents/openai.yaml",
    "inventory-apsplan/skills/answer-visualization/scripts/render_answer.py",
    "inventory-apsplan/skills/order-satisfaction-analysis/assets/订单满足率分析模板.html",
    "inventory-apsplan/skills/plan-operations-weekly-report/assets/weekly-report-html-template.html",
    "inventory-apsplan/skills/order-satisfaction-analysis/scripts/package.json",
    "inventory-apsplan/skills/order-satisfaction-analysis/runtime-package.json",
    "inventory-fc/skills/branch-shortage-monitoring/SKILL.md",
    "inventory-fc/skills/branch-policy/data-boundary.md",
    "inventory-orderworkbench/skills/fulfillment-query-orchestrator/SKILL.md",
    "inventory-orderworkbench/skills/fulfillment-query-orchestrator/references/订单工作台及订单履约语义.md",
    "inventory-customer/skills/customer-inventory-age-risk/SKILL.md",
    "inventory-orderworkbench/skills/fulfillment-query-orchestrator/SKILL.md",
    "inventory-orderfulfillment/skills/fulfillment-query-orchestrator/references/订单工作台及订单履约语义.md",
    "inventory-orderfulfillment/README.md",
    "inventory-orderfulfillment/SOURCE.json",
    "inventory-orderfulfillment/agent-prompt.md",
    "inventory-orderworkbench/skills/fulfillment-query-orchestrator/SKILL.md",
    "inventory-orderworkbench/skills/fulfillment-query-orchestrator/references/订单工作台及订单履约语义.md",
  ]) {
    const fixture = copiedSkillFixture(t, "business-resources/" + suffix);
    const record = await readPreparedWorkbench(fixture);
    assert.ok(record.files[fixture.output]);
    await assert.rejects(
      readPreparedWorkbench({ ...fixture, manage: undefined }),
      /QUALITY_WORKBENCH_PREPARED_SOURCE_CHANGED/,
    );
    writeFileSync(join(fixture.prepared, fixture.output), "changed copy\n");
    await assert.rejects(
      readPreparedWorkbench(fixture),
      /QUALITY_WORKBENCH_PREPARED_SOURCE_CHANGED/,
    );
  }
});

test("the public verifier uses caller-frozen Manage input for copied Skills", async (t) => {
  const fixture = copiedSkillFixture(t);
  const record = await readPreparedWorkbench(fixture);
  writeFileSync(fixture.receipt, JSON.stringify(record));
  const args = [
    "scripts/quality-workbench.mjs",
    "--source",
    fixture.source,
    "--prepared",
    fixture.prepared,
    "--head",
    fixture.head,
    "--receipt",
    fixture.receipt,
  ];
  const result = spawnSync(
    process.execPath,
    [...args, "--manage-source", fixture.manage.path, "--manage-head", fixture.manage.head],
    { encoding: "utf8" },
  );
  assert.equal(result.status, 0, result.stderr);
  writeFileSync(fixture.receipt, JSON.stringify({ ...record, manage: fixture.manage }));
  const missing = spawnSync(process.execPath, args, { encoding: "utf8" });
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /QUALITY_WORKBENCH_PREPARED_SOURCE_CHANGED/);
});

test("copied Skills reject changed frozen sources, unknown outputs, staging and redirects", async (t) => {
  for (const resource of [
    "business-resources/inventory-aqkc/skills/inventory-policy/rules/data-boundary.md",
    "business-resources/inventory-qll/skills/qll/insight-rules.md",
    "business-resources/inventory-apsplan/skills/answer-visualization/scripts/render_answer.py",
    "business-resources/inventory-fc/skills/branch-policy/data-boundary.md",
  ]) {
    const fixture = copiedSkillFixture(t, resource);
    const output = join(fixture.prepared, fixture.output),
      original = join(fixture.manage.path, fixture.resource);
    const bytes = readFileSync(original);
    await readPreparedWorkbench(fixture);
    for (const file of [output, original]) {
      writeFileSync(file, "changed resource\n");
      await assert.rejects(
        readPreparedWorkbench(fixture),
        /QUALITY_WORKBENCH_PREPARED_SOURCE_CHANGED/,
      );
      writeFileSync(file, bytes);
    }
    writeFileSync(original, "changed source and copy\n");
    writeFileSync(output, "changed source and copy\n");
    await assert.rejects(
      readPreparedWorkbench(fixture),
      /QUALITY_WORKBENCH_PREPARED_SOURCE_CHANGED/,
    );
    writeFileSync(original, bytes);
    writeFileSync(output, bytes);
    for (const file of ["lib/unexpected.js", fixture.output.replace(/[^/]+$/, "unknown.md")]) {
      writeFileSync(join(fixture.prepared, file), bytes);
      await assert.rejects(
        readPreparedWorkbench(fixture),
        /QUALITY_WORKBENCH_PREPARED_SOURCE_CHANGED/,
      );
      rmSync(join(fixture.prepared, file));
    }
    const external = join(fixture.source, "..", "external-skill.md");
    writeFileSync(external, bytes);
    for (const file of [output, original]) {
      rmSync(file);
      symlinkSync(external, file);
      await assert.rejects(
        readPreparedWorkbench(fixture),
        /QUALITY_WORKBENCH_PREPARED_SOURCE_CHANGED/,
      );
      rmSync(file);
      writeFileSync(file, bytes);
    }
    const parent = join(fixture.prepared, fixture.output, "..");
    rmSync(parent, { recursive: true });
    symlinkSync(join(fixture.manage.path, fixture.resource, ".."), parent, "dir");
    await assert.rejects(
      readPreparedWorkbench(fixture),
      /QUALITY_WORKBENCH_PREPARED_SOURCE_CHANGED/,
    );
    rmSync(parent);
    mkdirSync(parent);
    writeFileSync(output, bytes);
    fixture.git("-C", fixture.prepared, "add", "-f", fixture.output);
    await assert.rejects(
      readPreparedWorkbench(fixture),
      /QUALITY_WORKBENCH_PREPARED_SOURCE_CHANGED/,
    );
  }
});

test("committed Manage Skills outside declared build namespaces remain rejected", async (t) => {
  const fixture = copiedSkillFixture(
    t,
    "business-resources/inventory-unknown/skills/unexpected/SKILL.md",
  );
  await assert.rejects(readPreparedWorkbench(fixture), /QUALITY_WORKBENCH_PREPARED_SOURCE_CHANGED/);
});

test("copied Skills retain expected Manage head and receipt byte admission", async (t) => {
  const fixture = copiedSkillFixture(t);
  await assert.rejects(
    readPreparedWorkbench({ ...fixture, manage: { ...fixture.manage, head: "f".repeat(40) } }),
    /QUALITY_WORKBENCH_MANAGE_SOURCE_MISMATCH/,
  );
  const record = await readPreparedWorkbench(fixture);
  writeFileSync(fixture.receipt, JSON.stringify(record));
  writeFileSync(join(fixture.prepared, fixture.output), "changed after preparation\n");
  await assert.rejects(
    verifyPreparedWorkbench(fixture),
    /QUALITY_WORKBENCH_PREPARED_SOURCE_CHANGED/,
  );
  copyFileSync(join(fixture.manage.path, fixture.resource), join(fixture.prepared, fixture.output));
  writeFileSync(
    fixture.receipt,
    JSON.stringify({ ...record, files: { ...record.files, [fixture.output]: "0".repeat(64) } }),
  );
  await assert.rejects(verifyPreparedWorkbench(fixture), /QUALITY_WORKBENCH_ASSET_MISMATCH/);
});

test("the three built static HTML outputs are frozen while authored static source remains immutable", async (t) => {
  const fixture = preparedFixture(t);
  for (const id of ["category", "mps", "regional"]) {
    mkdirSync(join(fixture.prepared, "lib/static", id), { recursive: true });
    writeFileSync(join(fixture.prepared, "lib/static", id, "index.html"), "built HTML\n");
  }
  const record = await readPreparedWorkbench(fixture);
  writeFileSync(fixture.receipt, JSON.stringify(record));
  await verifyPreparedWorkbench(fixture);
  writeFileSync(join(fixture.prepared, "lib/static/category/index.html"), "changed HTML\n");
  await assert.rejects(verifyPreparedWorkbench(fixture), /QUALITY_WORKBENCH_ASSET_MISMATCH/);
  writeFileSync(join(fixture.prepared, "lib/static/category/index.html"), "built HTML\n");
  fixture.git(
    "-C",
    fixture.prepared,
    "update-index",
    "--skip-worktree",
    "static/category/page.json",
  );
  writeFileSync(join(fixture.prepared, "static/category/page.json"), '{"changed":true}\n');
  await assert.rejects(readPreparedWorkbench(fixture), /QUALITY_WORKBENCH_SOURCE_BLOB_MISMATCH/);
});

test("new build declarations are frozen while new authored or staged files remain forbidden", async (t) => {
  const fixture = preparedFixture(t);
  const declaration = join(fixture.prepared, "lib/types/page-session-core.d.ts");
  writeFileSync(declaration, "export declare class PageSessionCore {}\n");
  const record = await readPreparedWorkbench(fixture);
  writeFileSync(fixture.receipt, JSON.stringify(record));
  await verifyPreparedWorkbench(fixture);
  writeFileSync(declaration, "changed output\n");
  await assert.rejects(verifyPreparedWorkbench(fixture), /QUALITY_WORKBENCH_ASSET_MISMATCH/);
  writeFileSync(join(fixture.prepared, "src/new.ts"), "authored source\n");
  await assert.rejects(readPreparedWorkbench(fixture), /QUALITY_WORKBENCH_PREPARED_SOURCE_CHANGED/);
  rmSync(join(fixture.prepared, "src/new.ts"));
  fixture.git("-C", fixture.prepared, "add", "-f", "lib/types/page-session-core.d.ts");
  await assert.rejects(readPreparedWorkbench(fixture), /QUALITY_WORKBENCH_PREPARED_SOURCE_CHANGED/);
});

test("public verifier refuses a prior receipt for a declaration symlink and its changed external target", async (t) => {
  const fixture = preparedFixture(t);
  const file = "lib/types/page-session-core.d.ts";
  const declaration = join(fixture.prepared, file);
  const target = join(fixture.source, "..", "external.d.ts");
  writeFileSync(declaration, "export declare class PageSessionCore {}\n");
  const record = await readPreparedWorkbench(fixture);
  rmSync(declaration);
  writeFileSync(target, "export declare class External {}\n");
  symlinkSync(target, declaration);

  record.files[file] = "link:" + realpathSync(target);
  writeFileSync(fixture.receipt, JSON.stringify(record));
  const verify = () =>
    spawnSync(
      process.execPath,
      [
        "scripts/quality-workbench.mjs",
        "--source",
        fixture.source,
        "--prepared",
        fixture.prepared,
        "--head",
        fixture.head,
        "--receipt",
        fixture.receipt,
      ],
      { encoding: "utf8" },
    );
  for (const text of ["original external bytes\n", "changed external bytes\n"]) {
    writeFileSync(target, text);
    const result = verify();
    assert.equal(result.status, 1, "a symlink path cannot stand in for frozen declaration bytes");
    assert.match(result.stderr, /QUALITY_WORKBENCH_PREPARED_SOURCE_CHANGED/);
  }
  await assert.rejects(readPreparedWorkbench(fixture), /QUALITY_WORKBENCH_PREPARED_SOURCE_CHANGED/);
});

test("prepared Git metadata changes preserve resource admission while real output changes are refused", async (t) => {
  const fixture = preparedFixture(t);
  const record = await readPreparedWorkbench(fixture);
  writeFileSync(fixture.receipt, JSON.stringify(record));
  const index = join(fixture.prepared, ".git/index"),
    before = readFileSync(index);
  fixture.git("-C", fixture.prepared, "update-index", "--index-version", "4");
  assert.notDeepEqual(readFileSync(index), before, "the real Git index bytes must change");
  writeFileSync(join(fixture.prepared, ".git/agent-local-note"), "local metadata\n");
  await verifyPreparedWorkbench(fixture);
  writeFileSync(join(fixture.prepared, "lib/client.js"), "changed runtime output\n");
  await assert.rejects(verifyPreparedWorkbench(fixture), /QUALITY_WORKBENCH_ASSET_MISMATCH/);
});

test("public prepared reads leave source and prepared Git indexes unchanged without weakening origin admission", async (t) => {
  const fixture = preparedFixture(t),
    indexes = [fixture.source, fixture.prepared].map((root) => join(root, ".git/index")),
    before = indexes.map((file) => readFileSync(file)),
    touched = new Date(Date.now() + 10000);
  for (const root of [fixture.source, fixture.prepared])
    utimesSync(join(root, "src/input.ts"), touched, touched);
  await readPreparedWorkbench(fixture);
  for (const [index, file] of indexes.entries())
    assert.deepEqual(readFileSync(file), before[index], "read-only Git must not refresh " + file);
  fixture.git(
    "-C",
    fixture.prepared,
    "remote",
    "set-url",
    "source",
    "https://example.invalid/other",
  );
  await assert.rejects(readPreparedWorkbench(fixture), /QUALITY_WORKBENCH_ORIGIN_MISMATCH/);
});
test("the public prepared Workbench verifier refuses an absent frozen receipt", () => {
  const result = spawnSync(process.execPath, ["scripts/quality-workbench.mjs"], {
    encoding: "utf8",
  });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /QUALITY_WORKBENCH_RECEIPT_REQUIRED/);
});

test("prepared outputs cannot conceal a dirty source checkout or a changed non-output blob", () => {
  const root = mkdtempSync(join(tmpdir(), "gea-workbench-source-"));
  try {
    const source = join(root, "source"),
      prepared = join(root, "prepared");
    mkdirSync(source);
    writeFileSync(join(source, "package.json"), "{}");
    const git = (...args) =>
      execFileSync("git", args, {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
      }).trim();
    git("-C", source, "init", "-q");
    git("-C", source, "add", ".");
    git(
      "-C",
      source,
      "-c",
      "user.name=fixture",
      "-c",
      "user.email=fixture@invalid",
      "commit",
      "-qm",
      "source input",
    );
    const head = git("-C", source, "rev-parse", "HEAD");
    git("clone", "--no-hardlinks", source, prepared);
    const receipt = join(root, "receipt.json");
    writeFileSync(receipt, "{}");
    const run = () =>
      spawnSync(
        process.execPath,
        [
          "scripts/quality-workbench.mjs",
          "--source",
          source,
          "--prepared",
          prepared,
          "--head",
          head,
          "--receipt",
          receipt,
        ],
        { encoding: "utf8" },
      );
    writeFileSync(join(source, "package.json"), '{"changed":true}');
    assert.match(run().stderr, /QUALITY_WORKBENCH_SOURCE_DIRTY/);
    writeFileSync(join(source, "package.json"), "{}");
    writeFileSync(join(prepared, "package.json"), '{"changed":true}');
    assert.match(run().stderr, /QUALITY_WORKBENCH_PREPARED_SOURCE_CHANGED/);
    assert.equal(
      existsSync(join(prepared, "lib")),
      false,
      "rejection precedes any output requirement or build",
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

function authorityFixture(t) {
  const root = mkdtempSync(join(tmpdir(), "gea-workbench-authority-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const workbench = join(root, "source/dsh-agent-workbench"),
    gea = join(root, "candidate/dsh-gea-plugin"),
    authority = join(root, "source/dsh-gea-plugin"),
    registry = "scripts/supported-cores.json";
  mkdirSync(workbench, { recursive: true });
  mkdirSync(join(gea, "scripts"), { recursive: true });
  writeFileSync(join(gea, registry), '{"source":"registered GEA candidate"}');
  return { workbench, gea, authority, registry };
}

test("cold Workbench source layout resolves its registry to the actual admitted GEA candidate file", async (t) => {
  const fixture = authorityFixture(t);
  await prepareWorkbenchGeaAuthority(fixture);
  assert.equal(lstatSync(fixture.authority).isSymbolicLink(), true);
  assert.equal(
    realpathSync(join(fixture.authority, fixture.registry)),
    realpathSync(join(fixture.gea, fixture.registry)),
  );
  writeFileSync(join(fixture.gea, fixture.registry), '{"updated":"same authority"}');
  assert.equal(
    readFileSync(join(fixture.authority, fixture.registry), "utf8"),
    '{"updated":"same authority"}',
  );
});

test("a correct existing GEA sibling link or actual registered directory is preserved", async (t) => {
  const fixture = authorityFixture(t);
  symlinkSync(fixture.gea, fixture.authority, "dir");
  const before = lstatSync(fixture.authority).ino;
  await prepareWorkbenchGeaAuthority(fixture);
  assert.equal(lstatSync(fixture.authority).ino, before);
  rmSync(fixture.authority);
  mkdirSync(join(fixture.authority, "scripts"), { recursive: true });
  writeFileSync(join(fixture.authority, fixture.registry), "{}");
  const directoryBefore = lstatSync(fixture.authority).ino;
  await prepareWorkbenchGeaAuthority({ ...fixture, gea: fixture.authority });
  assert.equal(lstatSync(fixture.authority).isDirectory(), true);
  assert.equal(lstatSync(fixture.authority).ino, directoryBefore);
});

test("a wrong existing GEA sibling directory or link is rejected without replacement", async (t) => {
  const fixture = authorityFixture(t);
  mkdirSync(fixture.authority);
  const before = lstatSync(fixture.authority).ino;
  await assert.rejects(
    prepareWorkbenchGeaAuthority(fixture),
    /QUALITY_WORKBENCH_GEA_AUTHORITY_MISMATCH/,
  );
  assert.equal(lstatSync(fixture.authority).isDirectory(), true);
  assert.equal(lstatSync(fixture.authority).ino, before);
  rmSync(fixture.authority, { recursive: true });
  symlinkSync(fixture.workbench, fixture.authority, "dir");
  await assert.rejects(
    prepareWorkbenchGeaAuthority(fixture),
    /QUALITY_WORKBENCH_GEA_AUTHORITY_MISMATCH/,
  );
  assert.equal(realpathSync(fixture.authority), realpathSync(fixture.workbench));
});

test("a real prepared worktree asset receipt admits the same five-source caller without Git metadata", async (t) => {
  const fixture = preparedFixture(t, true);
  assert.equal(lstatSync(join(fixture.prepared, ".git")).isFile(), true);
  mkdirSync(join(fixture.prepared, "node_modules"));
  writeFileSync(join(fixture.prepared, "node_modules/cache"), "writable dependency cache");
  const record = await readPreparedWorkbench(fixture);
  writeFileSync(fixture.receipt, JSON.stringify(record));
  const records = [
    {
      repo: sourcePlugins[0].repo,
      source: fixture.source,
      commit: fixture.head,
      assets: fixture.prepared,
      files: record.files,
    },
  ];
  for (const plugin of sourcePlugins.slice(1)) {
    const source = join(fixture.source, "..", plugin.repo);
    mkdirSync(join(source, "lib"), { recursive: true });
    writeFileSync(
      join(source, "package.json"),
      JSON.stringify({
        name: plugin.name,
        version: "1.0.0",
        exports: { "./client": "lib/client.js" },
      }),
    );
    for (const file of ["lib/host.js", "lib/client.js", "cordis.patch.yml", ...plugin.digests]) {
      mkdirSync(join(source, file, ".."), { recursive: true });
      writeFileSync(join(source, file), "fixed source input\n");
    }
    fixture.git("-C", source, "init", "-q");
    fixture.git("-C", source, "add", ".");
    fixture.git(
      "-C",
      source,
      "-c",
      "user.name=fixture",
      "-c",
      "user.email=fixture@invalid",
      "commit",
      "-qm",
      "fixed peer",
    );
    records.push({
      repo: plugin.repo,
      source,
      commit: fixture.git("-C", source, "rev-parse", "HEAD"),
    });
  }
  await resolveSourceInputs(records, { requireEntries: true });
  const assets = join(fixture.source, "..", "workbench-assets");
  const frozen = await prepareWorkbenchAssets({ ...fixture, assets });
  records[0].assets = frozen.assets;
  assert.deepEqual(frozen.files, record.files);
  assert.equal(existsSync(join(assets, ".git")), false);
  assert.equal(existsSync(join(assets, "node_modules")), false);
  assert.equal(realpathSync(fixture.source) === realpathSync(fixture.prepared), false);
  await resolveSourceInputs(records, { requireEntries: true });
  writeFileSync(join(assets, "lib/client.js"), "corrupted asset output\n");
  await assert.rejects(
    resolveSourceInputs(records, { requireEntries: true }),
    /SOURCE_ASSET_DIGEST_MISMATCH: dsh-agent-workbench/,
  );
  writeFileSync(join(fixture.prepared, "lib/client.js"), "changed prepared output\n");
  const refused = join(fixture.source, "..", "refused-assets");
  await assert.rejects(
    prepareWorkbenchAssets({ ...fixture, assets: refused }),
    /QUALITY_WORKBENCH_ASSET_MISMATCH/,
  );
  assert.equal(
    existsSync(refused),
    false,
    "changed prepared bytes are refused before snapshot creation",
  );
});

test("copied Agent SQL config must equal its frozen Workbench source and cannot be redirected", async (t) => {
  const fixture = preparedFixture(t);
  const original = join(fixture.source, "business/inventory-dealer/sql.config.json");
  const output = join(fixture.prepared, "lib/business/inventory-dealer/sql.config.json");
  mkdirSync(join(output, ".."), { recursive: true });
  copyFileSync(original, output);
  const record = await readPreparedWorkbench(fixture);
  writeFileSync(fixture.receipt, JSON.stringify(record));
  await verifyPreparedWorkbench(fixture);
  writeFileSync(output, "changed SQL config");
  await assert.rejects(readPreparedWorkbench(fixture), /QUALITY_WORKBENCH_PREPARED_SOURCE_CHANGED/);
  rmSync(output);
  symlinkSync(original, output);
  await assert.rejects(readPreparedWorkbench(fixture), /QUALITY_WORKBENCH_PREPARED_SOURCE_CHANGED/);
});

test("quoted Chinese Skill paths preserve raw path and frozen byte validation", async (t) => {
  const fixture = copiedSkillFixture(
    t,
    'business-resources/inventory-orderfulfillment/skills/fulfillment-query-orchestrator/references/订单 "语义".md',
  );
  const record = await readPreparedWorkbench(fixture);
  writeFileSync(fixture.receipt, JSON.stringify(record));
  await verifyPreparedWorkbench(fixture);
  writeFileSync(join(fixture.prepared, fixture.output), "changed reference\n");
  await assert.rejects(readPreparedWorkbench(fixture), /QUALITY_WORKBENCH_PREPARED_SOURCE_CHANGED/);
});

test("retired generated declarations may disappear and their absence stays frozen", async (t) => {
  const fixture = preparedFixture(t);
  const file = "lib/types/retired.d.ts";
  const declaration = join(fixture.prepared, file);
  rmSync(declaration);
  const record = await readPreparedWorkbench(fixture);
  assert.equal(Object.hasOwn(record.files, file), false);
  writeFileSync(fixture.receipt, JSON.stringify(record));
  await verifyPreparedWorkbench(fixture);
  writeFileSync(declaration, "restored stale output\n");
  await assert.rejects(verifyPreparedWorkbench(fixture), /QUALITY_WORKBENCH_ASSET_MISMATCH/);
  fixture.git("-C", fixture.prepared, "add", "-f", file);
  await assert.rejects(readPreparedWorkbench(fixture), /QUALITY_WORKBENCH_PREPARED_SOURCE_CHANGED/);
});

test("generated declaration removal cannot admit authored source deletion", async (t) => {
  const fixture = preparedFixture(t);
  rmSync(join(fixture.prepared, "src/input.ts"));
  await assert.rejects(readPreparedWorkbench(fixture), /QUALITY_WORKBENCH_PREPARED_SOURCE_CHANGED/);
});

test("the MPS SQL config copy retains the same fixed-source byte and redirect checks", async (t) => {
  const fixture = copiedSqlFixture(t, "static/mps/sql.config.json");
  const record = await readPreparedWorkbench(fixture);
  assert.ok(record.files[fixture.output]);
  writeFileSync(join(fixture.prepared, fixture.output), "changed config\n");
  await assert.rejects(readPreparedWorkbench(fixture), /QUALITY_WORKBENCH_PREPARED_SOURCE_CHANGED/);
  rmSync(join(fixture.prepared, fixture.output));
  symlinkSync(join(fixture.source, fixture.resource), join(fixture.prepared, fixture.output));
  await assert.rejects(readPreparedWorkbench(fixture), /QUALITY_WORKBENCH_PREPARED_SOURCE_CHANGED/);
});

test("declared ignored public build outputs remain frozen by the prepared receipt", async (t) => {
  const outputs = ["lib/configured-facts.mjs", "lib/configured-facts.d.mts"];
  const fixture = preparedFixture(
    t,
    false,
    outputs.map((file) => "/" + file),
  );
  for (const file of outputs) writeFileSync(join(fixture.prepared, file), "built public output\n");
  const record = await readPreparedWorkbench(fixture);
  for (const file of outputs) assert.match(record.files[file], /^[a-f0-9]{64}$/);
  writeFileSync(fixture.receipt, JSON.stringify(record));
  await verifyPreparedWorkbench(fixture);
  writeFileSync(join(fixture.prepared, outputs[0]), "changed runtime output\n");
  await assert.rejects(verifyPreparedWorkbench(fixture), /QUALITY_WORKBENCH_ASSET_MISMATCH/);
});

test("QLL insight prompt must equal its frozen Manage rules and remain a regular file", async (t) => {
  const fixture = copiedSkillFixture(
    t,
    "business-resources/inventory-qll/skills/qll/insight-rules.md",
    "lib/business/inventory-qll/insight-prompt.md",
  );
  const record = await readPreparedWorkbench(fixture);
  writeFileSync(fixture.receipt, JSON.stringify(record));
  await verifyPreparedWorkbench(fixture);
  const output = join(fixture.prepared, fixture.output);
  const original = join(fixture.manage.path, fixture.resource);
  const bytes = readFileSync(original);
  writeFileSync(output, "changed prompt\n");
  await assert.rejects(readPreparedWorkbench(fixture), /QUALITY_WORKBENCH_PREPARED_SOURCE_CHANGED/);
  writeFileSync(output, bytes);
  writeFileSync(original, "changed source\n");
  await assert.rejects(readPreparedWorkbench(fixture), /QUALITY_WORKBENCH_PREPARED_SOURCE_CHANGED/);
  writeFileSync(original, bytes);
  rmSync(output);
  symlinkSync(original, output);
  await assert.rejects(readPreparedWorkbench(fixture), /QUALITY_WORKBENCH_PREPARED_SOURCE_CHANGED/);
});
