import { windowsUpdateImpact } from "./ci-windows-update.mjs";
import { execFileSync } from "node:child_process";
import { readFileSync, appendFileSync, existsSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { resolve } from "node:path";
import { createRequire } from "node:module";

export function reviewPlan(changed, selected, fixtures) {
  const standalone = new Set([
    "scripts/review-check.test.mjs",
    "scripts/workflow-preflight.test.mjs",
    "scripts/source-formal-receipt.test.mjs",
  ]);
  const fast = selected.filter(
    (file) =>
      standalone.has(file) && file.endsWith(".test.mjs") && fixtures[file]?.dependencies === false,
  );
  const deferred = selected.filter((file) => !fast.includes(file));
  const isolated =
    /^(?:docs\/(?!agent-inputs\/).+\.mdx?|[^/]+\.md|src\/(?:business-navigation|business-identity-client|html-query(?:-batch)?|html-sql)\.ts|src\/mocks\/.+\.tsx?|tests\/(?:business-|html-query|html-sql)[^/]+\.test\.mjs)$/;
  const company =
    windowsUpdateImpact(changed).applicable ||
    !changed.length ||
    changed.some((file) => !isolated.test(file));
  return { fast, deferred, company };
}

function checkCode(changed) {
  const scripts = changed.filter((file) => existsSync(file) && /\.[cm]?[jt]sx?$/.test(file));
  for (const file of scripts.filter((file) => /\.[cm]?js$/.test(file)))
    execFileSync(process.execPath, ["--check", resolve(file)], { stdio: "inherit" });
  const typed = scripts.filter((file) => /\.[cm]?tsx?$/.test(file));
  if (!typed.length) return;
  const ts = createRequire(resolve(process.env.REVIEW_TOOLS, "package.json"))("typescript");
  const program = ts.createProgram(typed, {
    target: ts.ScriptTarget.ESNext,
    jsx: ts.JsxEmit.Preserve,
    noEmit: true,
    strict: true,
    skipLibCheck: true,
    noResolve: true,
    types: [],
  });
  const errors = typed.flatMap((file) => {
    const source = program.getSourceFile(file);
    if (!source) throw Error("REVIEW_SOURCE_MISSING " + file);
    const isolated =
      !source.isDeclarationFile &&
      ts.isExternalModule(source) &&
      !source.imports?.length &&
      !source.referencedFiles.length;
    return [
      ...program.getSyntacticDiagnostics(source),
      ...(isolated ? program.getSemanticDiagnostics(source) : []),
    ];
  });
  if (errors.length)
    throw Error(
      ts.formatDiagnostics(errors, {
        getCanonicalFileName: (f) => f,
        getCurrentDirectory: process.cwd,
        getNewLine: () => "\n",
      }),
    );
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const { pull_request: pr } = JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH, "utf8"));
  const git = (...args) => execFileSync("git", args, { encoding: "utf8" }).trim();
  const head = git("rev-parse", "HEAD");
  if (pr.base.ref !== "review" || head !== pr.head.sha || !/^[a-f0-9]{40}$/.test(pr.base.sha))
    throw Error("REVIEW_INPUT_MISMATCH");
  const base = git("merge-base", pr.base.sha, head);
  const repo = "dsh-gea-plugin";
  const policy = JSON.parse(readFileSync("scripts/ci-test-policy.json", "utf8"));
  const { selectCiTests } =
    await import("../../source/dsh-agent-workbench/scripts/ci-test-plan.mjs");
  const selection = selectCiTests({
    repositories: [{ repo, path: process.cwd(), head }],
    repo,
    base,
    sourceOnly: true,
    testOwners: policy.testOwners,
  });
  const changed = selection.changes.map((change) => change.file);
  const plan = reviewPlan(changed, selection.files, policy.sourceFixtures);
  console.log(JSON.stringify({ base, head, ...plan }));
  execFileSync(
    "git",
    ["diff", "--check", base, head, "--", ".", ":(exclude)*.md", ":(exclude)*.mdx"],
    { stdio: "inherit" },
  );
  checkCode(changed);
  const env = { ...process.env };
  for (const key of ["GITHUB_OUTPUT", "GITHUB_ENV", "GITHUB_PATH", "GITHUB_STEP_SUMMARY"])
    delete env[key];
  if (plan.fast.length)
    execFileSync(process.execPath, ["--test", "--test-concurrency=3", ...plan.fast], {
      stdio: "inherit",
      env,
    });
  appendFileSync(process.env.GITHUB_OUTPUT, "company=" + plan.company + "\n");
}
