import { workflowFiles, checkWorkflows } from "./workflow-preflight.mjs";
import { promisify } from "node:util";
import { execFile, execFileSync } from "node:child_process";
import {
  appendFileSync,
  readFileSync,
  writeFileSync,
  rmSync,
  renameSync,
  existsSync,
  realpathSync,
} from "node:fs";
import { dirname, resolve, relative, isAbsolute, basename } from "node:path";
import { createHash } from "node:crypto";
import { pathToFileURL } from "node:url";

const git = (...args) => execFileSync("git", args, { encoding: "utf8" });
const listed = (...args) =>
  git(...args)
    .split("\0")
    .filter(Boolean);
const skill = (file) => /(?:^|\/)(?:SKILL\.md|[^/]+\.skill\.md)$/.test(file);
const documentation = (file) =>
  (/^(?:docs\/|docs-site\/|\.agents\/notes\/)/.test(file) && /\.(?:md|mdx|txt)$/.test(file)) ||
  /^[^/]+\.md$/.test(file);
function resource(file) {
  if (file.split("/").includes("fixtures")) return false;
  if (
    /(?:^|\/)(?:package\.json|package-lock\.json|npm-shrinkwrap\.json|pnpm-(?:lock|workspace)\.yaml|yarn\.lock|requirements[^/]*\.txt)$/.test(
      file,
    )
  )
    return false;
  return (
    /^(?:business-resources|presets|default-presets|docs\/agent-inputs)\//.test(file) ||
    skill(file) ||
    /^business\/[^/]+\/(?:plugin\.json|page\.json|sql\.config\.json|SOURCE\.md)$/.test(file)
  );
}
const workingTree = process.argv.includes("--working-tree");
const availableFiles = () =>
  listed(
    "ls-files",
    "--cached",
    ...(workingTree ? ["--others", "--exclude-standard"] : []),
    "-z",
  ).filter((file) => existsSync(file));
const readEvent = () =>
  !workingTree && process.env.GITHUB_EVENT_PATH
    ? JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH, "utf8"))
    : {};
function eventAdmission() {
  const event = readEvent();
  const changes = event.changes;
  const metadataOnly =
    process.env.GITHUB_EVENT_NAME === "pull_request" &&
    !process.env.SOURCE_HEAD_SHA &&
    !process.env.SOURCE_BASE_SHA &&
    event.action === "edited" &&
    event.pull_request?.base?.ref === "main" &&
    /^[a-f0-9]{40}$/.test(event.pull_request?.base?.sha || "") &&
    /^[a-f0-9]{40}$/.test(event.pull_request?.head?.sha || "") &&
    changes &&
    !Array.isArray(changes) &&
    Object.keys(changes).length > 0 &&
    Object.entries(changes).every(
      ([field, change]) =>
        ["title", "body"].includes(field) &&
        change &&
        Object.keys(change).length === 1 &&
        Object.hasOwn(change, "from") &&
        (typeof change.from === "string" || (field === "body" && change.from === null)),
    );
  return metadataOnly
    ? { validate: false, reason: "metadata-only" }
    : { validate: true, reason: "source-validation-required" };
}
function plan() {
  const event = readEvent();
  if (!workingTree && event.pull_request && event.pull_request.base?.ref !== "main")
    throw Error(
      "SOURCE_PR_TARGET_MAIN_REQUIRED: retarget the PR to main; freeze build inputs by SHA",
    );
  const head =
    (!workingTree && process.env.SOURCE_HEAD_SHA) ||
    event.pull_request?.head?.sha ||
    event.after ||
    git("rev-parse", "HEAD").trim();
  if (git("rev-parse", head) !== git("rev-parse", "HEAD")) throw Error("SOURCE_HEAD_MISMATCH");
  const base =
    process.env.SOURCE_BASE_SHA ||
    event.pull_request?.base?.sha ||
    event.before ||
    (workingTree ? head : undefined);
  const hasBase = base && !/^0+$/.test(base);
  const diffBase = hasBase
    ? !workingTree && process.env.GITHUB_EVENT_NAME === "pull_request"
      ? git("merge-base", base, head).trim()
      : base
    : null;
  let files = hasBase
    ? listed("diff", "--no-renames", "--name-only", "-z", diffBase, head)
    : listed("ls-files", "-z");
  if (workingTree)
    files = [
      ...new Set([
        ...files,
        ...listed("diff", "--no-renames", "--name-only", "-z", "HEAD"),
        ...listed("ls-files", "--others", "--exclude-standard", "-z"),
      ]),
    ].sort();
  const mode =
    workingTree && !files.length
      ? "docs"
      : hasBase && files.length && files.every((file) => !resource(file) && documentation(file))
        ? "docs"
        : hasBase && files.length && files.every((file) => resource(file) || documentation(file))
          ? "resources"
          : "code";
  const changedWorkflows = workflowFiles(files);
  return {
    mode,
    ...(workingTree ? { workingTree: true, scope: "local-working-tree" } : {}),
    files,
    workflows: changedWorkflows.length > 0,
    "workflow-files": JSON.stringify(changedWorkflows),
    base: diffBase,
    head,
    engineering: mode === "code",
    "dependency-review": mode === "code" && process.env.GITHUB_EVENT_NAME === "pull_request",
    codeql: mode === "code" || files.some((file) => /\.(?:[cm]?[jt]s|[jt]sx)$/.test(file)),
  };
}

function checkResources(result) {
  const tracked = availableFiles();
  const groups = result.files
    .filter(resource)
    .map(
      (file) => /^(?:business-resources|business)\/[^/]+\//.exec(file)?.[0] || dirname(file) + "/",
    );
  const skillChanged = result.files.some(skill);
  const files = tracked.filter(
    (file) =>
      resource(file) &&
      (groups.some((group) => file.startsWith(group)) ||
        (skillChanged && /^business-resources\/[^/]+\/(?:prompt|capability)\.json$/.test(file))),
  );
  const root = realpathSync(process.cwd());
  function reference(file, target) {
    const path = resolve(dirname(file), target);
    if (
      !tracked.some(
        (entry) => entry === relative(root, path) || entry.startsWith(relative(root, path) + "/"),
      ) ||
      !existsSync(path)
    )
      throw Error(`RESOURCE_REFERENCE_MISSING: ${file}: ${target}`);
    const local = relative(root, realpathSync(path));
    if (local === ".." || local.startsWith("../") || isAbsolute(local))
      throw Error(`RESOURCE_REFERENCE_OUTSIDE: ${file}: ${target}`);
    return path;
  }
  for (const file of files) {
    if (!/\.(?:md|json|mjs|cjs|js|py)$/.test(file)) continue;
    const text = readFileSync(reference(file, basename(file)), "utf8");
    if (/\.(?:mjs|cjs|js)$/.test(file))
      execFileSync(process.execPath, ["--check", file], { stdio: "inherit" });
    if (file.endsWith(".py"))
      execFileSync(
        "python3",
        [
          "-c",
          'import ast,sys; ast.parse(open(sys.argv[1], encoding="utf-8").read(), filename=sys.argv[1])',
          file,
        ],
        { stdio: "inherit" },
      );
    if (file.endsWith(".json")) {
      const value = JSON.parse(text);
      if (file.endsWith("/SOURCE.json") && Array.isArray(value.files))
        for (const entry of value.files) {
          if (typeof entry.path !== "string" || typeof entry.packagedSha256 !== "string")
            throw Error(`RESOURCE_INTEGRITY_METADATA: ${file}`);
          const path = reference(file, entry.path);
          if (
            createHash("sha256").update(readFileSync(path)).digest("hex") !== entry.packagedSha256
          )
            throw Error(`RESOURCE_INTEGRITY_MISMATCH: ${file}: ${entry.path}`);
        }
      if (/(?:^|\/)(?:prompt|capability)\.json$/.test(file) && Array.isArray(value.skills)) {
        const names = tracked
          .filter((path) => path.startsWith("business-resources/") && skill(path))
          .map((path) =>
            readFileSync(reference(path, basename(path)), "utf8")
              .match(/^name:\s*(.+)$/m)?.[1]
              .trim()
              .replace(/^(['"])(.*)\1$/, "$2"),
          );
        for (const name of value.skills)
          if (!names.includes(name)) throw Error(`RESOURCE_SKILL_MISSING: ${file}: ${name}`);
      }
      if (/^business\/[^/]+\/plugin\.json$/.test(file)) {
        if (!value.id || value.id !== dirname(file).split("/").at(-1))
          throw Error(`RESOURCE_ID_MISMATCH: ${file}`);
        for (const target of [value.declarations?.page, value.sqlConfig].filter(Boolean))
          reference(file, target);
      }
    }
    if (file.endsWith(".md")) {
      if (skill(file) && (!/^name:\s*\S+/m.test(text) || !/^description:\s*\S+/m.test(text)))
        throw Error(`RESOURCE_SKILL_METADATA: ${file}`);
      for (const match of text.matchAll(/\[[^\]]*\]\(([^\s)]+)(?:\s+[^)]*)?\)/g)) {
        const target = match[1].replace(/^<|>$/g, "").split("#")[0];
        if (!target || /^(?:[a-z][a-z0-9+.-]*:|\/)/i.test(target)) continue;
        reference(file, decodeURIComponent(target));
      }
    }
  }
  if (
    groups.includes("business-resources/inventory-orderfulfillment/") &&
    existsSync("tests/fulfillment-resource-package.test.mjs")
  )
    execFileSync(process.execPath, ["--test", "tests/fulfillment-resource-package.test.mjs"], {
      stdio: "inherit",
    });
  console.log(JSON.stringify({ mode: result.mode, checked: files.length }));
}

async function sourceFingerprint(result) {
  const { sourceCheckBinding } = await import("./quality-source-checks.mjs");
  const runId = process.env.GITHUB_RUN_ID;
  if (!/^[1-9]\d*$/.test(runId) || result.mode !== "code") throw Error("SOURCE_CHECK_RUN_REQUIRED");
  const inputSha256 = createHash("sha256").update(JSON.stringify({ runId, result })).digest("hex");
  const binding = sourceCheckBinding({ root: process.cwd(), inputSha256 });
  return createHash("sha256").update(JSON.stringify(binding)).digest("hex");
}

async function check(result, parallel = false) {
  const tracked = listed(
    "ls-files",
    "-z",
    "--",
    "lib",
    "desktop/download-differential.cjs",
    "desktop/core-asar-reader.cjs",
  );
  if (tracked.length) throw Error("GENERATED_OUTPUT_TRACKED: " + tracked.join(", "));
  if (workingTree) checkWorkflows(result.files);
  if (result.mode === "docs") return console.log(JSON.stringify({ mode: "docs", checked: 0 }));
  checkResources(result);
  if (result.mode !== "code") return;
  if (result.base) {
    const changedCode = result.files.filter(
      (file) => !file.endsWith(".md") && !file.endsWith(".mdx"),
    );
    if (changedCode.length)
      execFileSync(
        "git",
        [
          "diff",
          "--check",
          result.base,
          ...(workingTree ? [] : [result.head]),
          "--",
          ...changedCode,
        ],
        {
          stdio: "inherit",
        },
      );
  }
  const full =
    !result.base ||
    !result.files.length ||
    result.files.some(
      (file) =>
        (!resource(file) &&
          !documentation(file) &&
          !/\.(?:[cm]?[jt]s|[jt]sx|json|css|scss|html|svg)$/.test(file)) ||
        /^(?:scripts|\.github|\.codex)\//.test(file) ||
        /(?:^|\/)(?:package\.json|package-lock\.json|npm-shrinkwrap\.json|pnpm-(?:lock|workspace)\.yaml|yarn\.lock|requirements[^/]*\.txt|(?:ts|js)config(?:\.[^/]*)?\.json|\.nvmrc|\.node-version|\.tool-versions|\.npmrc|\.yarnrc(?:\.yml)?|\.?(?:babel|eslint|prettier|swc|biome|oxlint|oxfmt)[^/]*|[^/]+\.config\.[^/]+)$/.test(
          file,
        ),
    );
  const files = workingTree
    ? full
      ? availableFiles()
      : result.files.filter((file) => existsSync(file))
    : !full
      ? listed(
          "diff",
          "--no-renames",
          "--diff-filter=AM",
          "--name-only",
          "-z",
          result.base,
          result.head,
        )
      : availableFiles();
  const scripts = [];
  for (const file of files) {
    if (file.split("/").includes("fixtures")) continue;
    if (/\.(?:mjs|cjs|js)$/.test(file)) scripts.push(file);
    else if (file.endsWith(".json")) JSON.parse(readFileSync(file, "utf8"));
  }
  const execute = promisify(execFile);
  let index = 0;
  await Promise.all(
    Array.from({ length: parallel ? 3 : 1 }, async () => {
      while (index < scripts.length) await execute(process.execPath, ["--check", scripts[index++]]);
    }),
  );
}

const phase = process.argv[process.argv.indexOf("--phase") + 1];
if (workingTree && !["plan", "check", "affected-plan"].includes(phase))
  throw Error("SOURCE_WORKING_TREE_PLAN_ONLY");
if (!workingTree && process.env.GITHUB_EVENT_NAME === "workflow_dispatch") {
  const base = process.env.SOURCE_BASE_SHA;
  if (!/^[a-f0-9]{40}$/.test(base || "")) throw Error("SOURCE_MANUAL_BASE_SHA_REQUIRED");
  try {
    git("merge-base", "--is-ancestor", base, "HEAD");
  } catch {
    throw Error("SOURCE_MANUAL_BASE_ANCESTOR_REQUIRED");
  }
}
const result = phase === "event" ? eventAdmission() : plan();
if (phase === "plan" || phase === "event") {
  if (
    phase === "plan" &&
    !workingTree &&
    result.mode === "code" &&
    existsSync("scripts/quality-peer-baseline.json")
  ) {
    const own = basename(process.cwd());
    const baseline = JSON.parse(readFileSync("scripts/quality-peer-baseline.json", "utf8"));
    for (const [key, repo] of [
      ["workbench-sha", "dsh-agent-workbench"],
      ["manage-sha", "dsh-agent-manage"],
      ["gea-sha", "dsh-gea-plugin"],
    ]) {
      const head =
        own === repo
          ? result.head
          : baseline.repositories?.find((entry) => entry.repo === repo)?.head;
      if (!/^[a-f0-9]{40}$/.test(head || "")) throw Error("SOURCE_PEER_REQUIRED");
      result[key] = head;
    }
  }
  if (!workingTree && process.env.GITHUB_OUTPUT)
    for (const key of Object.keys(result).filter((key) => !["files", "base", "head"].includes(key)))
      appendFileSync(process.env.GITHUB_OUTPUT, `${key}=${result[key]}\n`);
  console.log(JSON.stringify(result));
} else if (phase === "publish-check") {
  if (process.env.GITHUB_JOB !== "dependency-policy" || !process.env.GITHUB_OUTPUT)
    throw Error("SOURCE_CHECK_PRODUCER_REQUIRED");
  const before = await sourceFingerprint(result);
  await check(result, true);
  if ((await sourceFingerprint(result)) !== before) throw Error("SOURCE_CHECK_INPUT_CHANGED");
  appendFileSync(process.env.GITHUB_OUTPUT, "checked-source=" + before + "\n");
} else if (phase === "check") {
  const expected = process.env.GEA_CHECKED_SOURCE;
  if (
    !workingTree &&
    process.env.GITHUB_JOB === "source-checks" &&
    process.env.GEA_SOURCE_CHECK_SHARD &&
    expected
  ) {
    if ((await sourceFingerprint(result)) !== expected) throw Error("SOURCE_CHECK_INPUT_CHANGED");
    console.log(JSON.stringify({ sourceCheck: "verified", fingerprint: expected }));
  } else await check(result);
} else if (
  ["affected-plan", "affected-prepare", "affected-check", "affected-build"].includes(phase)
) {
  if (result.mode !== "code") throw Error("SOURCE_CODE_PHASE_REQUIRED");
  const reader = workingTree
    ? resolve(
        basename(process.cwd()) === "dsh-agent-workbench"
          ? "scripts/source-checks.mjs"
          : "../dsh-agent-workbench/scripts/source-checks.mjs",
      )
    : basename(process.cwd()) === "dsh-gea-plugin"
      ? resolve("../../source/dsh-agent-workbench/scripts/source-checks.mjs")
      : resolve(
          basename(process.cwd()) === "dsh-agent-workbench"
            ? "scripts/source-checks.mjs"
            : "../dsh-agent-workbench/scripts/source-checks.mjs",
        );
  if (phase === "affected-build") {
    if (process.env.GITHUB_JOB !== "source-build" || !process.env.GEA_SOURCE_BUILD_DIR)
      throw Error("SOURCE_BUILD_PRODUCER_REQUIRED");
    process.env.GEA_SOURCE_BUILD_EXPORT = "true";
  } else if (
    phase === "affected-check" &&
    process.env.GEA_SOURCE_CHECK_SHARD &&
    !process.env.GEA_SOURCE_BUILD_DIR
  )
    throw Error("SOURCE_BUILD_REQUIRED");
  if (phase === "affected-check" || phase === "affected-build")
    process.env.GEA_PLUGIN_UPDATE_SDK = resolve("../../official-latest-standard");
  const startedAt = new Date().toISOString();
  if (phase === "affected-check") rmSync(".runtime/source-checks-result.json", { force: true });
  const install = phase === "affected-prepare" && Boolean(process.env.GEA_SOURCE_CHECK_SHARD);
  if (install) {
    if (
      process.env.GITHUB_JOB !== "source-checks" ||
      !JSON.parse(readFileSync(".runtime/source-checks-plan.json")).joint
    )
      throw Error("SOURCE_WORKER_PREPARATION_REQUIRED");
    process.env.GEA_SOURCE_WORKER_INSTALL = "true";
  }
  await (
    await import(pathToFileURL(reader))
  ).sourceChecks(result, install ? "affected-install" : phase);
  if (install) {
    for (const file of ["candidate-input.json", "candidate-group.json"])
      renameSync(resolve("../..", file), resolve("../..", "prepared-" + file));
  }
  if (phase === "affected-check")
    writeFileSync(
      ".runtime/source-checks-result.json",
      JSON.stringify(
        {
          schemaVersion: 1,
          status: "passed",
          head: result.head,
          base: result.base,
          runId: process.env.GITHUB_RUN_ID,
          runAttempt: process.env.GITHUB_RUN_ATTEMPT,
          plan: JSON.parse(readFileSync(".runtime/source-checks-plan.json", "utf8")),
          startedAt,
          finishedAt: new Date().toISOString(),
        },
        null,
        2,
      ) + "\n",
    );
} else if (phase === "final") {
  const expected = {
    PLAN_RESULT: "success",
    CHECK_RESULT: result.mode === "docs" ? "skipped" : "success",
    DEPENDENCY_RESULT: result["dependency-review"] ? "success" : "skipped",
  };
  if (process.env.HAS_CODEQL === "true")
    expected.CODEQL_RESULT = result.codeql ? "success" : "skipped";
  for (const [key, value] of Object.entries(expected))
    if (process.env[key] !== value)
      throw Error(
        `SOURCE_RESULT_REJECTED: ${key}=${process.env[key] || "missing"}, expected ${value}`,
      );
  console.log(JSON.stringify({ mode: result.mode, status: "success" }));
} else throw Error("SOURCE_PHASE_REQUIRED");
