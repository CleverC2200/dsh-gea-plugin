import { readFile, mkdir, realpath, rename, writeFile, lstat, symlink } from "node:fs/promises";
import { createHash } from "node:crypto";
import { resolve, join, dirname } from "node:path";
import { spawnSync } from "node:child_process";
import { parseArgs } from "node:util";
import { pathToFileURL } from "node:url";
import { resourceDigests } from "./source-combination-integrity.mjs";
const fixed = JSON.parse(
  await readFile(new URL("./quality-upstreams.json", import.meta.url), "utf8"),
);
const hash = (bytes) => createHash("sha256").update(bytes).digest("hex");
const json = async (file) => JSON.parse(await readFile(file, "utf8"));
async function exists(path) {
  try {
    await lstat(path);
    return true;
  } catch (error) {
    if (error.code === "ENOENT") return false;
    throw error;
  }
}
function run(command, args, cwd, capture = false) {
  const result = spawnSync(command, args, {
    cwd,
    encoding: "utf8",
    stdio: capture ? "pipe" : "inherit",
  });
  if (result.error || result.status !== 0)
    throw Error(
      "QUALITY_UPSTREAM_COMMAND_FAILED: " +
        (result.error?.message ?? result.stderr ?? result.status),
    );
  return capture ? result.stdout.trim() : undefined;
}
function sourceRemote(directory, repository, prepare = false) {
  const result = spawnSync("git", ["remote", "get-url", "source"], {
    cwd: directory,
    encoding: "utf8",
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    if (!result.stderr.includes("No such remote 'source'"))
      throw Error(
        "QUALITY_UPSTREAM_COMMAND_FAILED: " + (result.stderr || result.signal || result.status),
      );
    if (!prepare) throw Error("QUALITY_UPSTREAM_SOURCE_REMOTE_REQUIRED: " + directory);
    run("git", ["remote", "add", "source", repository], directory);
  } else if (result.stdout.trim() !== repository) {
    throw Error("QUALITY_UPSTREAM_SOURCE_REMOTE_MISMATCH: " + directory);
  }
}
async function upstreamSources(root, prepare = false) {
  const genui = join(root, "upstream-reference/dsh-genui");
  if (
    !(await exists(genui)) ||
    run("git", ["rev-parse", "HEAD"], genui, true) !== fixed.genui.head ||
    run("git", ["status", "--porcelain"], genui, true)
  )
    throw Error("QUALITY_UPSTREAM_GENUI_SOURCE_REQUIRED");
  sourceRemote(genui, fixed.genui.repository, prepare);
  return {
    status: "source-only",
    root: await realpath(root),
    genui: { source: genui, head: fixed.genui.head },
    dependencies: "not-prepared",
    runtime: "not-observed",
  };
}
async function sourceLinks(root, prepare = false) {
  const genui = join(root, "upstream-reference/dsh-genui");
  if ((await realpath(genui)) !== genui) throw Error("QUALITY_UPSTREAM_GENUI_SOURCE_REQUIRED");
  const sources = await upstreamSources(root, prepare);
  if ((await json(join(genui, "package.json"))).name !== "@changfenhuang/dsh-genui")
    throw Error("QUALITY_UPSTREAM_SOURCE_PACKAGE_MISMATCH: @changfenhuang/dsh-genui");
  return sources;
}
export async function verifyQualityUpstreamSources(root) {
  if (!root) throw Error("QUALITY_UPSTREAM_REQUIRED");
  root = resolve(root);
  if (!(await exists(root))) throw Error("QUALITY_UPSTREAM_MATERIAL_REQUIRED");
  if ((await realpath(root)) !== root) throw Error("QUALITY_UPSTREAM_PRIVATE_ROOT_REQUIRED");
  return sourceLinks(root);
}
export async function verifyQualityUpstreams(root) {
  if (!root) throw Error("QUALITY_UPSTREAM_REQUIRED");
  root = resolve(root);
  const genui = join(root, "upstream-assets/genui-0.16.0-company.1");
  if (!(await exists(genui))) throw Error("QUALITY_UPSTREAM_MATERIAL_REQUIRED");
  const files = await resourceDigests(genui);
  if (
    JSON.stringify(Object.keys(files).sort()) !==
      JSON.stringify(Object.keys(fixed.genui.files).sort()) ||
    Object.entries(files).some(([file, sha]) => fixed.genui.files[file] !== sha)
  )
    throw Error("QUALITY_UPSTREAM_HASH");
  await upstreamSources(root);
  return {
    status: "prepared",
    root: await realpath(root),
    genui: {
      source: fixed.genui.url,
      repository: fixed.genui.repository,
      head: fixed.genui.head,
      archiveSha256: fixed.genui.sha256,
      files,
    },
    runtime: "not-observed",
  };
}

async function checkoutUpstream(directory, { repository, head }) {
  if (await exists(directory)) return;
  if (!/^[0-9a-f]{40}$/.test(head)) throw Error("QUALITY_UPSTREAM_HEAD");
  const start = performance.now();
  await mkdir(dirname(directory), { recursive: true });
  await mkdir(directory);
  run("git", ["init", "--quiet"], directory);
  run("git", ["remote", "add", "source", repository], directory);
  sourceRemote(directory, repository);
  run("git", ["fetch", "--no-tags", "--no-recurse-submodules", "source", head], directory);
  if (
    run("git", ["rev-parse", "FETCH_HEAD"], directory, true) !== head ||
    run("git", ["rev-parse", "--is-shallow-repository"], directory, true) !== "false"
  )
    throw Error("QUALITY_UPSTREAM_HEAD");
  run("git", ["checkout", "--detach", head], directory);
  console.error(
    JSON.stringify({
      stage: "upstream-checkout",
      head,
      durationMs: Math.round(performance.now() - start),
    }),
  );
}

export async function prepareQualityUpstreamSources(root) {
  if (!root) throw Error("QUALITY_UPSTREAM_REQUIRED");
  root = resolve(root);
  if (Number(process.versions.node.split(".")[0]) !== 24) throw Error("QUALITY_UPSTREAM_TOOLCHAIN");
  if ((await exists(root)) && (await realpath(root)) !== root)
    throw Error("QUALITY_UPSTREAM_PRIVATE_ROOT_REQUIRED");
  await mkdir(root, { recursive: true });
  const genuiSource = join(root, "upstream-reference/dsh-genui");
  await checkoutUpstream(genuiSource, fixed.genui);
  return sourceLinks(root, true);
}

export async function downloadQualityUpstreamArchive(url, fetchArchive = fetch) {
  for (let attempt = 0; attempt < 3; attempt++) {
    const request = new URL(url);
    if (attempt) request.searchParams.set("quality_retry", `${Date.now()}-${attempt}`);
    const response = await fetchArchive(request.href, { headers: { "Cache-Control": "no-cache" } });
    if (response.ok) return Buffer.from(await response.arrayBuffer());
    await response.body?.cancel();
    if (response.status !== 618 || attempt === 2)
      throw Error("QUALITY_UPSTREAM_DOWNLOAD: " + response.status);
  }
}

export async function prepareQualityUpstreams(root) {
  ({ root } = await prepareQualityUpstreamSources(root));
  const genui = join(root, "upstream-assets/genui-0.16.0-company.1");
  if (!(await exists(genui))) {
    const bytes = await downloadQualityUpstreamArchive(fixed.genui.url);
    if (hash(bytes) !== fixed.genui.sha256) throw Error("QUALITY_UPSTREAM_ARCHIVE_HASH");
    const archive = join(root, "genui-0.16.0-company.1.tgz"),
      staging = join(root, "genui-unpack");
    await writeFile(archive, bytes);
    await mkdir(staging);
    const paths = run("tar", ["-tzf", archive], root, true).split("\n");
    if (paths.some((path) => !path.startsWith("package/") || path.split("/").includes("..")))
      throw Error("QUALITY_UPSTREAM_ARCHIVE_PATH");
    run("tar", ["-xzf", archive, "-C", staging], root);
    await mkdir(dirname(genui), { recursive: true });
    await rename(join(staging, "package"), genui);
  }
  return verifyQualityUpstreams(root);
}

export async function bindQualityUpstreamInputs(
  root,
  inputs,
  { prepare = false, sourceOnly = false } = {},
) {
  const upstream = await (sourceOnly ? verifyQualityUpstreamSources : verifyQualityUpstreams)(root);
  inputs = resolve(inputs);
  if (!(await exists(inputs))) {
    if (!prepare) throw Error("QUALITY_UPSTREAM_INPUT_REQUIRED: " + inputs);
    await mkdir(inputs, { recursive: true });
  }
  if ((await realpath(inputs)) !== inputs || !(await lstat(inputs)).isDirectory())
    throw Error("QUALITY_UPSTREAM_INPUT_PRIVATE_ROOT_REQUIRED: " + inputs);
  const input = join(inputs, "genui");
  const material = sourceOnly
    ? "upstream-reference/dsh-genui"
    : "upstream-assets/genui-0.16.0-company.1";
  const target = await realpath(join(upstream.root, material));
  if (!(await exists(input))) {
    if (!prepare) throw Error("QUALITY_UPSTREAM_INPUT_REQUIRED: " + input);
    await symlink(target, input, process.platform === "win32" ? "junction" : "dir");
  }
  if (!(await lstat(input)).isSymbolicLink() || (await realpath(input)) !== target)
    throw Error("QUALITY_UPSTREAM_INPUT_MISMATCH: " + input);
  return upstream;
}
if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  try {
    const { values } = parseArgs({
      options: {
        root: { type: "string" },
        prepare: { type: "boolean" },
        "source-only": { type: "boolean" },
        receipt: { type: "string" },
      },
    });
    if (values.prepare && values["source-only"]) throw Error("QUALITY_UPSTREAM_MODE_CONFLICT");
    const execute = values["source-only"]
      ? prepareQualityUpstreamSources
      : values.prepare
        ? prepareQualityUpstreams
        : verifyQualityUpstreams;
    const result = await execute(values.root);
    if (values.receipt)
      await writeFile(resolve(values.receipt), JSON.stringify(result, null, 2) + "\n");
    console.log(JSON.stringify(result));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
