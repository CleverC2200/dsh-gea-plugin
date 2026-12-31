import {
  appendFileSync,
  constants,
  createReadStream,
  createWriteStream,
  existsSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { createHash } from "node:crypto";
import { pipeline } from "node:stream/promises";
import { setTimeout as wait } from "node:timers/promises";
import { copyFile, mkdir } from "node:fs/promises";
import { execFileSync, spawn } from "node:child_process";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";

export const windowsNativeInput = Object.freeze({
  coreHead: "639ed015397290b3745d163aafe02ffee4aa3f84",
  installerSha256: "9ab0cbdfdeb57d4227671a2b4f25f4b2793f9d3f7f5894fc6bf7cfbf39f93ba9",
  installerUrl:
    "https://synear-gea.oss-cn-hangzhou.aliyuncs.com/client-release/raw/556e9381b39cf271b5227fdbfacbaa3584cf9cc7/desktop/GEA-Desktop-0.2.0-rc.2-win-x64-gea157-local-unsigned.exe",
  acceptance:
    "native-windows-installer-regression; not current-Core joint or desktop UI acceptance",
});

export const windowsNativeEntrypoints = Object.freeze({
  controller: "src/host/plugin-update-controller.ts",
  fixture: "tests/plugin-update-windows.native.mjs",
});

export const windowsCompanyInput = Object.freeze({
  desktopVersion: "0.2.0-rc.2.20261123.1",
  coreHead: "17746ac35c8fa08e2da98f2127b05f421132cb16",
  installerSha256: "9b91e1151bcddec81855da93605ba4ee358a1c22243bda2201c962cdf2ee0006",
  installerUrl:
    "https://synear-gea.oss-cn-hangzhou.aliyuncs.com/client-release/raw/cd4234bf8563db2fe24c80079907a8251bdf7d73/desktop/Synear-GEA-0.2.0-rc.2.20261123.1-win-x64-signed.exe",
  acceptance:
    "released Windows runtime with candidate company entry; isolated data; no publication or installer qualification",
});

const affected = [
  /^desktop\/(?:core-refresh-approvals\.json|prepare-core-refresh\.mjs)$/,
  /^scripts\/(?:supported-cores\.json|windows-complete-local\/desktop-core\.mjs)$/,
  /^src\/host\/genui-live\.ts$/,
  /^tests\/fixtures\/windows-02-startup\.mjs$/,
  /^desktop\/(?:company-trial-preload|company-restart|official-main)\.cjs$/,
  /^desktop\/(?:company-[^/]+|windows-job|plugin-store(?:-lock)?|plugin-storage|copy-graph|core-layer|core-file-mode|physical-fs|official-branding)\.(?:mjs|d\.mts)$/,
  /^src\/host\/plugin-(?:update[^/]*|release-source)\.ts$/,
  /^src\/shared\/plugin-(?:update[^/]*\.ts|release\.(?:mjs|d\.mts))$/,
  /^tests\/(?:plugin-update[^/]*\.(?:contract|native)\.mjs|fixtures\/plugin-updates\/)/,
  /^scripts\/(?:check-windows-plugin-update|check-windows-update-policy|ci-windows-update|ci-core-policy)(?:\.test)?\.mjs$/,
  /^scripts\/(?:mac-complete-local\/baseline|windows-complete-local\/input)\.mjs$/,
  /^tests\/fixtures\/update-policy\//,
  /^src\/(?:host\/update-policy(?:-source)?\.ts|shared\/update-policy\.ts|update-policy-client\.tsx)$/,
  /^(?:package\.json|pnpm-lock\.yaml|\.github\/workflows\/(?:quality|delivery-fixtures)\.yml)$/,
];

export const installerFile = resolve(".runtime/windows-update-native/gea157.exe");

export async function downloadWindowsInstaller(input) {
  await mkdir(dirname(installerFile), { recursive: true });
  const response = await fetch(input.installerUrl, { redirect: "error" });
  if (!response.ok || !response.body) throw Error("WINDOWS_FIXED_RUNTIME_DOWNLOAD_FAILED");
  await pipeline(response.body, createWriteStream(installerFile, { flags: "wx" }));
}

export async function verifyWindowsInstaller(file, expected) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  if (hash.digest("hex") !== expected) throw Error("WINDOWS_FIXED_RUNTIME_HASH_MISMATCH");
}

export async function legacyExecutable(desktop) {
  const legacy = join(dirname(desktop), "GEA Legacy Bootstrap.exe");
  await copyFile(desktop, legacy, constants.COPYFILE_EXCL);
  return legacy;
}

export async function runWindowsChecks(checks, controller, readyFile) {
  const tasks = controller ? [...checks, controller] : checks;
  if (
    checks.length !== 2 ||
    new Set(tasks.map((check) => check.name)).size !== tasks.length ||
    tasks.some((check) => !check.name || !Number.isSafeInteger(check.timeout) || check.timeout <= 0)
  )
    throw Error("WINDOWS_CHECK_PAIR_REQUIRED");
  const run = async ({ name, executable, args, env, timeout }) => {
    const start = performance.now();
    try {
      await new Promise((resolve, reject) => {
        const child = spawn(executable, args, { stdio: "inherit", env, timeout });
        child.once("error", reject);
        child.once("close", (code, signal) => {
          if (code === 0 && !signal && !child.killed) resolve();
          else reject(new Error(name + ": " + (child.killed ? "timeout" : (signal ?? code))));
        });
      });
    } finally {
      console.log(
        JSON.stringify({ check: name, elapsedMs: Math.round(performance.now() - start) }),
      );
    }
  };
  const [desktop, legacy] = checks;
  let finished = false;
  const results = await Promise.allSettled([
    run(desktop).finally(() => {
      finished = true;
    }),
    (async () => {
      while (readyFile && !finished && !existsSync(readyFile)) await wait(200);
      if (controller) await run(controller);
      await run(legacy);
    })(),
  ]);
  const failures = results.filter((result) => result.status === "rejected");
  if (failures.length)
    throw new AggregateError(
      failures.map((result) => result.reason),
      "WINDOWS_CHECK_FAILED",
    );
}

export function windowsUpdateImpact(files) {
  if (
    !Array.isArray(files) ||
    files.some(
      (file) =>
        typeof file !== "string" ||
        !file ||
        file.startsWith("/") ||
        file.split("/").includes("..") ||
        /[\0\r\n\\]/.test(file),
    )
  )
    throw Error("WINDOWS_UPDATE_DIFF_REQUIRED");
  const matched = [
    ...new Set(files.filter((file) => affected.some((pattern) => pattern.test(file)))),
  ].sort();
  return { applicable: matched.length > 0, matched };
}

export function windowsUpdateScope({ root, head, base }) {
  const git = (...args) => execFileSync("git", ["-C", root, ...args], { encoding: "utf8" }).trim();
  if (![head, base].every((value) => /^[a-f0-9]{40}$/.test(value ?? "")))
    throw Error("WINDOWS_UPDATE_COMMITS_REQUIRED");
  if (git("rev-parse", "HEAD") !== head) throw Error("WINDOWS_UPDATE_EVENT_MISMATCH");
  const diffBase = git("merge-base", base, head);
  const files = git("diff", "--name-only", "--no-renames", "-z", diffBase, head)
    .split("\0")
    .filter(Boolean);
  return {
    schemaVersion: 1,
    sourceHead: head,
    base,
    diffBase,
    ...windowsUpdateImpact(files),
    runtime: windowsNativeInput,
  };
}

export function verifyWindowsUpdateResult({ directory, expected }) {
  const scope = JSON.parse(readFileSync(resolve(directory, "windows-update-scope.json")));
  const sources = (entries) =>
    entries.map(({ repo, head }) => ({ repo, head })).sort((a, b) => a.repo.localeCompare(b.repo));
  if (
    scope.schemaVersion !== 1 ||
    typeof scope.applicable !== "boolean" ||
    scope.sourceHead !== expected.sources.find((entry) => entry.repo === "dsh-gea-plugin")?.head ||
    scope.group?.groupId !== expected.groupId ||
    !isDeepStrictEqual(sources(scope.group?.repositories ?? []), sources(expected.sources)) ||
    !isDeepStrictEqual(scope.runtime, windowsNativeInput)
  )
    throw Error("WINDOWS_UPDATE_RECEIPT_REJECTED");
  if (scope.applicable) {
    const result = JSON.parse(readFileSync(resolve(directory, "result.json")));
    if (
      result.sourceHead !== scope.sourceHead ||
      result.platform !== "win32" ||
      result.exitCode !== 0 ||
      result.coreHead !== windowsNativeInput.coreHead ||
      result.runtimeInstallerSha256 !== windowsNativeInput.installerSha256
    )
      throw Error("WINDOWS_UPDATE_RECEIPT_REJECTED");
  }
  return { status: scope.applicable ? "passed" : "not-applicable", group: scope.group };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const root = process.cwd();
  const base =
    process.env.QUALITY_BASE_SHA ||
    JSON.parse(readFileSync(resolve(root, "scripts/quality-peer-baseline.json"))).repositories.find(
      (entry) => entry.repo === "dsh-gea-plugin",
    )?.head;
  const scope = windowsUpdateScope({ root, head: process.env.QUALITY_EXPECTED_SHA, base });
  if (
    process.env.QUALITY_WINDOWS_APPLICABLE !== undefined &&
    process.env.QUALITY_WINDOWS_APPLICABLE !== String(scope.applicable)
  )
    throw Error("WINDOWS_UPDATE_SCOPE_CHANGED");
  const group = {
    groupId: process.env.QUALITY_GROUP_ID,
    repositories: ["gea", "manage", "workbench"].map((name) => ({
      repo: { gea: "dsh-gea-plugin", manage: "dsh-agent-manage", workbench: "dsh-agent-workbench" }[
        name
      ],
      head: process.env["QUALITY_GROUP_" + name.toUpperCase()],
    })),
  };
  if (
    process.env.GITHUB_ACTIONS === "true" &&
    (!group.groupId ||
      group.repositories.some((entry) => !/^[a-f0-9]{40}$/.test(entry.head ?? "")) ||
      group.repositories[0].head !== scope.sourceHead)
  )
    throw Error("WINDOWS_UPDATE_GROUP_REQUIRED");
  scope.group = group;
  writeFileSync("windows-update-scope.json", JSON.stringify(scope, null, 2) + "\n");
  if (process.env.GITHUB_OUTPUT)
    appendFileSync(process.env.GITHUB_OUTPUT, `applicable=${scope.applicable}\n`);
  console.log(
    JSON.stringify({ ...scope, status: scope.applicable ? "required" : "not-applicable" }),
  );
}
