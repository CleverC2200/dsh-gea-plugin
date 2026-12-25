import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { readFile, readdir, realpath, readlink, lstat, symlink, mkdir, cp } from "node:fs/promises";
import { resolve, join, dirname, relative } from "node:path";
import { parseArgs } from "node:util";
import { pathToFileURL } from "node:url";
import { fileDigest } from "./source-combination-integrity.mjs";

async function preparedResourceDigests(directory, prefix = "") {
  const files = {};
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    if (["node_modules", ".git"].includes(entry.name)) continue;
    const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
    const file = join(directory, entry.name);
    if (entry.isDirectory()) Object.assign(files, await preparedResourceDigests(file, relative));
    else if (entry.isSymbolicLink()) files[relative] = "link:" + (await realpath(file));
    else if (entry.isFile()) files[relative] = await fileDigest(file);
  }
  return files;
}
const git = (root, ...args) =>
  execFileSync("git", ["-C", root, ...args], {
    encoding: "utf8",
    env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" },
  }).trim();
async function frozenFileBytes(root, head, file) {
  const entry = git(root, "ls-tree", head, "--", file);
  if (!/^100644 blob [a-f0-9]{40}\t/.test(entry)) return;
  const original = join(root, file);
  if (!(await lstat(original)).isFile() || (await realpath(original)) !== original) return;
  const bytes = await readFile(original);
  const blob = createHash("sha1")
    .update("blob " + bytes.length + "\0")
    .update(bytes)
    .digest("hex");
  if (entry.split("\t")[0].endsWith(" " + blob)) return bytes;
}

async function orderSqlBytes(source, head, aps = false) {
  const producer = "business/inventory-orderworkbench/source-config.mjs";
  const files = [
    "business/inventory-apsplan/sql.config.json",
    producer,
    "business/inventory-orderworkbench/queries.mjs",
  ];
  const inputs = await Promise.all(files.map((file) => frozenFileBytes(source, head, file)));
  if (inputs.some((bytes) => !bytes)) return;
  return execFileSync(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
const { orderWorkbenchSourceConfig, withOrderStockQueries } = await import(pathToFileURL(process.argv[1]).href);
process.stdout.write(JSON.stringify((process.argv[2] === "aps" ? withOrderStockQueries : orderWorkbenchSourceConfig)(JSON.parse(readFileSync(0, 'utf8'))), null, 2) + '\\n');`,
      join(source, producer),
      aps ? "aps" : "order",
    ],
    { input: inputs[0], timeout: 10000, maxBuffer: 5 * 1024 * 1024 },
  );
}

async function mpsSqlBytes(source, head) {
  const [base, inventory] = await Promise.all([
    frozenFileBytes(source, head, "static/mps/sql.config.json"),
    frozenFileBytes(source, head, "business/inventory-apsplan/sql.config.json"),
  ]);
  if (!base || !inventory) return;
  const mps = JSON.parse(base);
  const aps = JSON.parse(inventory);
  if (!aps.queries?.["page.budget-performance"] || !aps.missingValuePolicy) return;
  mps.queries["page.budget-performance"] = aps.queries["page.budget-performance"];
  const producer = "scripts/mps-budget-summary.mjs";
  if (git(source, "ls-tree", head, "--", producer)) {
    const bytes = await frozenFileBytes(source, head, producer);
    if (!bytes) throw Error("QUALITY_WORKBENCH_PREPARED_SOURCE_CHANGED: " + producer);
    const summary = execFileSync(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `import { readFileSync } from "node:fs";
const { companyBudgetSummary } = await import(process.argv[1]);
process.stdout.write(JSON.stringify(companyBudgetSummary(JSON.parse(readFileSync(0, "utf8")))));`,
        "data:text/javascript;base64," + bytes.toString("base64"),
      ],
      {
        input: JSON.stringify(aps.queries["page.budget-performance"]),
        timeout: 10000,
      },
    );
    mps.queries["budget-company.calculation.summary"] = JSON.parse(summary);
  }
  mps.budgetMissingValuePolicy = aps.missingValuePolicy;
  return Buffer.from(JSON.stringify(mps, null, 2) + "\n");
}

export async function prepareWorkbenchGeaAuthority({ workbench, gea }) {
  const target = await realpath(gea),
    sibling = resolve(dirname(workbench), "dsh-gea-plugin");
  let existing;
  try {
    existing = await lstat(sibling);
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  if (existing) {
    let actual;
    try {
      actual = await realpath(sibling);
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
    if (actual !== target) throw Error("QUALITY_WORKBENCH_GEA_AUTHORITY_MISMATCH: " + sibling);
    return;
  }
  await symlink(target, sibling, "dir");
}
export async function readPreparedWorkbench({ source, prepared, head, manage }) {
  if (!source || !prepared || !head) throw Error("QUALITY_WORKBENCH_INPUT_REQUIRED");
  source = await realpath(source);
  prepared = await realpath(prepared);
  if (
    source === prepared ||
    git(source, "rev-parse", "HEAD") !== head ||
    git(prepared, "rev-parse", "HEAD") !== head
  )
    throw Error("QUALITY_WORKBENCH_SOURCE_MISMATCH");
  if (git(source, "status", "--porcelain", "--untracked-files=all"))
    throw Error("QUALITY_WORKBENCH_SOURCE_DIRTY");
  const status = execFileSync(
    "git",
    ["-C", prepared, "status", "--porcelain", "--untracked-files=all", "-z"],
    { encoding: "utf8", env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" } },
  );
  if (status) throw Error("QUALITY_WORKBENCH_PREPARED_SOURCE_CHANGED: " + status);
  const files = await preparedResourceDigests(prepared);
  const invalid = (file) => {
    throw Error("QUALITY_WORKBENCH_PREPARED_SOURCE_CHANGED: " + file);
  };
  let manageRoot;
  async function checkCopy(file, owner, ref, resource) {
    const bytes = await frozenFileBytes(owner, ref, resource);
    if (!bytes || createHash("sha256").update(bytes).digest("hex") !== files[file]) invalid(file);
  }
  for (const [file, hash] of Object.entries(files)) {
    if (file !== "lib" && !file.startsWith("lib/")) continue;
    if (hash.startsWith("link:")) invalid(file);
    const resource = file.slice(4);
    if (
      resource === "query-scheduler.js" ||
      /^configured-query-client\.(?:mjs|d\.mts)$/.test(resource)
    ) {
      await checkCopy(file, source, head, "business/shared/" + resource);
    } else if (resource === "business/inventory-orderworkbench/sql.config.json") {
      const sql = await orderSqlBytes(source, head);
      if (!sql) invalid(file);
      const actual = await readFile(join(prepared, file));
      const directory = "lib/business/inventory-orderworkbench/";
      const metric = files[directory + "metric-runtime.mjs"];
      const cube = files[directory + "cube-runtime.mjs"];
      let revision;
      try {
        revision = JSON.parse(actual).metricRuntime?.revision;
      } catch {
        invalid(file);
      }
      if (!metric || !cube || !/^[a-f0-9]{64}$/.test(revision)) invalid(file);
      const expected = JSON.parse(sql);
      expected.metricRuntime = {
        schemaVersion: 1,
        version: Number.parseInt(revision.slice(0, 12), 16),
        revision,
        file: "metric-runtime.mjs",
        sha256: metric,
        cubeRuntime: { file: "cube-runtime.mjs", sha256: cube },
      };
      if (actual.toString() !== JSON.stringify(expected, null, 2) + "\n") invalid(file);
    } else if (resource === "static/mps/sql.config.json") {
      const expected =
        (await mpsSqlBytes(source, head)) ?? (await frozenFileBytes(source, head, resource));
      if (!expected?.equals(await readFile(join(prepared, file)))) invalid(file);
    } else if (
      /^business\/inventory-(?:aqkc|fc|apsplan)\/insight-prompt\.md$|^business\/inventory-(?:aqkc|fc|qll|dealer)\/sql\.config\.json$/.test(
        resource,
      )
    ) {
      await checkCopy(file, source, head, resource);
    } else if (/^business\/inventory-apsplan\/sql\.config\.json$/.test(resource)) {
      const raw = await frozenFileBytes(source, head, resource);
      if (!raw) invalid(file);
      if (!raw.equals(await readFile(join(prepared, file)))) {
        const expected = await orderSqlBytes(source, head, true);
        if (!expected?.equals(await readFile(join(prepared, file)))) invalid(file);
      }
    } else if (
      /^business\/(?:inventory-(?:aqkc|apsplan|fc|qll|customer|orderfulfillment|orderworkbench|dealer|personal)\/skills\/|inventory-qll\/insight-prompt\.md$|inventory-orderfulfillment\/(?:agent-prompt\.md|SOURCE\.json|README\.md)$)/.test(
        resource,
      )
    ) {
      if (!manage) invalid(file);
      if (!manageRoot) {
        if (
          !/^[a-f0-9]{40}$/.test(manage.head) ||
          git(manage.path, "rev-parse", "HEAD") !== manage.head
        )
          throw Error("QUALITY_WORKBENCH_MANAGE_SOURCE_MISMATCH");
        manageRoot = await realpath(manage.path);
      }
      await checkCopy(
        file,
        manageRoot,
        manage.head,
        resource === "business/inventory-qll/insight-prompt.md"
          ? "business-resources/inventory-qll/skills/qll/insight-rules.md"
          : resource.replace(/^business\//, "business-resources/"),
      );
    } else if (
      !/^(?:types\/.+\.d\.ts|(?:host|client|native|page-picker|sales-plan)\.js|native\.css|configured-facts\.(?:d\.mts|mjs)|(?:theme|page-interaction|shared|samples|prototypes|static)\/.+|business\/inventory-[\w-]+\/(?:index\.html|(?:mcp|capability|page|plugin|prompt|build-inputs|SOURCE)\.json|(?:metric|cube)-runtime\.mjs|sales-window\/.+|sql\.config\.json))$/.test(
        resource,
      )
    )
      invalid(file);
  }
  const sourceFiles = git(source, "ls-tree", "-r", "-z", head)
    .split("\0")
    .filter(Boolean)
    .map((entry) => {
      const at = entry.indexOf("\t");
      const [mode, , expected] = entry.slice(0, at).split(" ");
      return { file: entry.slice(at + 1), mode, expected };
    });
  for (const { file, mode, expected } of sourceFiles) {
    if (file.startsWith("lib/")) invalid(file);
    const bytes =
      mode === "120000"
        ? Buffer.from(await readlink(join(prepared, file)))
        : await readFile(join(prepared, file));
    const actual = createHash("sha1")
      .update("blob " + bytes.length + "\0")
      .update(bytes)
      .digest("hex");
    if (actual !== expected) throw Error("QUALITY_WORKBENCH_SOURCE_BLOB_MISMATCH: " + file);
  }
  if (git(source, "remote", "get-url", "source") !== git(prepared, "remote", "get-url", "source"))
    throw Error("QUALITY_WORKBENCH_ORIGIN_MISMATCH");
  for (const file of [
    "lib/host.js",
    "lib/client.js",
    "lib/types/host.d.ts",
    "lib/types/client.d.ts",
  ])
    await readFile(join(prepared, file));
  return {
    source,
    prepared,
    head,
    status: "prepared",
    sourceFiles: sourceFiles.length,
    files,
  };
}
export async function verifyPreparedWorkbench({ source, prepared, head, manage, receipt }) {
  if (!receipt) throw Error("QUALITY_WORKBENCH_RECEIPT_REQUIRED");
  const record = JSON.parse(await readFile(receipt, "utf8"));
  const current = await readPreparedWorkbench({ source, prepared, head, manage });
  if (JSON.stringify(record) !== JSON.stringify(current))
    throw Error("QUALITY_WORKBENCH_ASSET_MISMATCH");
  return current;
}

export async function prepareWorkbenchAssets({ source, prepared, head, manage, receipt, assets }) {
  const record = await verifyPreparedWorkbench({
    source,
    prepared,
    head,
    manage,
    receipt,
  });
  await mkdir(assets);
  await cp(record.prepared, assets, {
    recursive: true,
    verbatimSymlinks: true,
    filter: (file) =>
      !relative(record.prepared, file)
        .split(/[\\/]/)
        .some((part) => [".git", "node_modules"].includes(part)),
  });
  const files = await preparedResourceDigests(assets);
  if (
    JSON.stringify(Object.entries(files).sort()) !==
    JSON.stringify(Object.entries(record.files).sort())
  )
    throw Error("QUALITY_WORKBENCH_ASSET_MISMATCH");
  return { assets: await realpath(assets), files };
}
if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  try {
    const { values } = parseArgs({
      options: {
        source: { type: "string" },
        prepared: { type: "string" },
        head: { type: "string" },
        receipt: { type: "string" },
        "manage-source": { type: "string" },
        "manage-head": { type: "string" },
      },
    });
    if (Boolean(values["manage-source"]) !== Boolean(values["manage-head"]))
      throw Error("QUALITY_WORKBENCH_MANAGE_INPUT_REQUIRED");
    const result = await verifyPreparedWorkbench({
      ...values,
      manage: values["manage-source"]
        ? { path: values["manage-source"], head: values["manage-head"] }
        : undefined,
    });
    console.log(
      JSON.stringify({
        status: result.status,
        source: result.source,
        prepared: result.prepared,
        head: result.head,
        assets: Object.keys(result.files).length,
      }),
    );
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
