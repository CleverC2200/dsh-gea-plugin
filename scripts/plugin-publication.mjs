import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { isManagedPluginChannel } from "../src/shared/plugin-release.mjs";
import policy from "./serial-merge-policy.json" with { type: "json" };
import {
  createGitHubReader,
  readSerialMergeChecks,
} from "./serial-merge-controller.mjs";

const repositories = new Map([
  ["@cleverc2200/dsh-agent-workbench", "CleverC2200/dsh-agent-workbench"],
  ["dsh-agent-manage", "CleverC2200/dsh-agent-manage"],
  ["@cleverc2200/gea-dsh-prototype", policy.repository],
]);
const sha = (value) =>
  typeof value === "string" && /^[a-f0-9]{40}$/.test(value);
const run = promisify(execFile);

async function readGitHub(path) {
  try {
    const { stdout } = await run(
      "gh",
      ["api", "--hostname", "github.com", "--method", "GET", path],
      {
        timeout: 30000,
        maxBuffer: 8 * 1024 * 1024,
      },
    );
    return JSON.parse(stdout);
  } catch {
    throw Error(`PLUGIN_PUBLICATION_GITHUB_READ_FAILED: ${path}`);
  }
}

function candidatePull(pull, repository, head) {
  if (
    pull?.state !== "open" ||
    pull.draft !== false ||
    pull.head?.sha !== head ||
    pull.head?.repo?.full_name !== repository ||
    typeof pull.head.ref !== "string" ||
    !pull.head.ref ||
    pull.base?.ref !== "main" ||
    pull.base?.repo?.full_name !== repository ||
    !Number.isSafeInteger(pull.base.repo.id)
  )
    throw Error(`PLUGIN_PUBLICATION_PR_HEAD_MISMATCH: ${repository}@${head}`);
  return pull.head.ref;
}

export async function verifyPluginPublication(
  { channel, sources, pullRequests = {} },
  github = readGitHub,
) {
  if (
    !isManagedPluginChannel(channel) ||
    !pullRequests ||
    typeof pullRequests !== "object" ||
    Array.isArray(pullRequests) ||
    Object.entries(pullRequests).some(
      ([name, pr]) =>
        !repositories.has(name) || !Number.isSafeInteger(pr) || pr < 1,
    ) ||
    (channel === "stable" && Object.keys(pullRequests).length)
  )
    throw Error("PLUGIN_PUBLICATION_TARGET_INVALID");
  if (
    !Array.isArray(sources) ||
    sources.length !== repositories.size ||
    new Set(sources.map((source) => source.name)).size !== repositories.size ||
    sources.some(({ name, head }) => !repositories.has(name) || !sha(head))
  )
    throw Error("PLUGIN_PUBLICATION_SOURCE_INVALID");

  const api = createGitHubReader(github);
  return Promise.all(
    sources.map(async ({ name, head }) => {
      const repository = repositories.get(name);
      const path = `repos/${repository}`;
      const pr = pullRequests[name];
      if (pr === undefined) {
        const main = (await github(`${path}/git/ref/heads/main`))?.object?.sha;
        if (!sha(main))
          throw Error(`PLUGIN_PUBLICATION_MAIN_UNVERIFIED: ${repository}`);
        if (head !== main) {
          const comparison = await github(
            `${path}/compare/${head}...${main}?per_page=1`,
          );
          if (
            comparison?.status !== "ahead" ||
            comparison.merge_base_commit?.sha !== head
          )
            throw Error(
              `PLUGIN_PUBLICATION_NOT_ON_MAIN: ${repository}@${head}`,
            );
        }
        return { name, repository, head, main };
      }

      const request = { repository, pr, base: "main" };
      const pull = await api.readPullRequest(request);
      request.sourceBranch = candidatePull(pull, repository, head);
      const workflow = await github(
        `${path}/actions/workflows/source-quality.yml`,
      );
      if (
        workflow?.path !== policy.sourceWorkflowPath ||
        !Number.isSafeInteger(workflow.id)
      )
        throw Error(`PLUGIN_PUBLICATION_WORKFLOW_UNVERIFIED: ${repository}`);
      const checked = await readSerialMergeChecks(request, api, head, {
        repositoryId: pull.base.repo.id,
        sourceWorkflowId: workflow.id,
        sourceWorkflowPath: workflow.path,
        requiredCheck: policy.requiredCheck,
        requiredCheckAppId: policy.requiredCheckAppId,
      });
      if (checked.status !== "passed")
        throw Error(
          `PLUGIN_PUBLICATION_CI_REQUIRED: ${repository}#${pr} ${checked.status}`,
        );
      const latestBranch = candidatePull(
        await api.readPullRequest(request),
        repository,
        head,
      );
      if (latestBranch !== request.sourceBranch)
        throw Error(
          `PLUGIN_PUBLICATION_PR_HEAD_MISMATCH: ${repository}@${head}`,
        );
      return {
        name,
        repository,
        head,
        pr,
        workflow: workflow.id,
        checks: checked.receipts.map(({ id, name, html_url }) => ({
          id,
          name,
          url: html_url,
        })),
      };
    }),
  );
}
