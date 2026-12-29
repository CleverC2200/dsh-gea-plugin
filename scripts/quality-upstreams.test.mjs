import {
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  readdirSync,
  symlinkSync,
  rmSync,
  readFileSync,
  copyFileSync,
  realpathSync,
} from "node:fs";
import { join, dirname } from "node:path";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import { downloadQualityUpstreamArchive } from "./quality-upstreams.mjs";

test("upstream archive download refreshes an expired redirect without changing the artifact path", async () => {
  const requests = [];
  let cancelled = 0;
  const bytes = await downloadQualityUpstreamArchive(
    "https://example.invalid/release/package.tgz",
    async (url, options) => {
      requests.push({ url: new URL(url), options });
      return requests.length === 1
        ? { ok: false, status: 618, body: { cancel: async () => cancelled++ } }
        : { ok: true, arrayBuffer: async () => Buffer.from("fixed archive") };
    },
  );
  assert.equal(bytes.toString(), "fixed archive");
  assert.equal(requests.length, 2);
  assert.equal(cancelled, 1);
  assert.equal(requests[0].url.search, "");
  assert.ok(requests[1].url.searchParams.get("quality_retry"));
  assert.equal(requests[1].url.origin, requests[0].url.origin);
  assert.equal(requests[1].url.pathname, requests[0].url.pathname);
  assert.equal(requests[1].options.headers["Cache-Control"], "no-cache");
});

test("upstream archive retries are bounded and other download failures remain errors", async () => {
  for (const [status, expectedRequests] of [
    [618, 3],
    [404, 1],
  ]) {
    let requests = 0;
    await assert.rejects(
      downloadQualityUpstreamArchive("https://example.invalid/package.tgz", async () => {
        requests++;
        return { ok: false, status };
      }),
      new RegExp(`QUALITY_UPSTREAM_DOWNLOAD: ${status}`),
    );
    assert.equal(requests, expectedRequests);
  }
});

test("the public upstream verifier refuses an omitted input root", () => {
  const result = spawnSync(process.execPath, ["scripts/quality-upstreams.mjs"], {
    encoding: "utf8",
  });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /QUALITY_UPSTREAM_REQUIRED/);
});

test("the public verifier rejects missing material and a changed original asset", () => {
  const directory = mkdtempSync(join(tmpdir(), "gea-upstream-input-"));
  try {
    const run = () =>
      spawnSync(process.execPath, ["scripts/quality-upstreams.mjs", "--root", directory], {
        encoding: "utf8",
      });
    assert.match(run().stderr, /QUALITY_UPSTREAM_MATERIAL_REQUIRED/);
    mkdirSync(join(directory, "upstream-assets/genui-0.16.0-company.1"), { recursive: true });
    mkdirSync(join(directory, "upstream-reference/dsh-better-sidebar"), { recursive: true });
    writeFileSync(join(directory, "upstream-assets/genui-0.16.0-company.1/package.json"), "{}");
    assert.match(run().stderr, /QUALITY_UPSTREAM_HASH/);
    assert.deepEqual(readdirSync(join(directory, "upstream-reference/dsh-better-sidebar")), []);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
test("explicit preparation refuses a borrowed root before download or install", () => {
  const directory = mkdtempSync(join(tmpdir(), "gea-upstream-owned-"));
  try {
    mkdirSync(join(directory, "real"));
    symlinkSync(join(directory, "real"), join(directory, "borrowed"), "dir");
    const result = spawnSync(
      process.execPath,
      ["scripts/quality-upstreams.mjs", "--prepare", "--root", join(directory, "borrowed")],
      { encoding: "utf8" },
    );
    assert.match(result.stderr, /QUALITY_UPSTREAM_PRIVATE_ROOT_REQUIRED/);
    assert.deepEqual(readdirSync(join(directory, "real")), []);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("the public verifier rejects substituted sources and binds only fixed upstream inputs", async () => {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), "gea-upstream-source-")));
  const hash = (bytes) => createHash("sha256").update(bytes).digest("hex");
  const git = (cwd, ...args) => {
    const result = spawnSync("git", args, { cwd, encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  };
  const fixed = JSON.parse(readFileSync("scripts/quality-upstreams.json", "utf8"));
  try {
    const reference = join(directory, "upstream-reference");
    mkdirSync(reference);
    for (const [name, declaration] of [
      ["dsh-genui", fixed.genui],
      ["dsh-better-sidebar", fixed.sidebar],
    ]) {
      const source = join(reference, name);
      mkdirSync(source);
      writeFileSync(
        join(source, "package.json"),
        JSON.stringify({
          main: "lib/host.js",
          types: "lib/types/host.d.ts",
          packageManager: declaration.packageManager,
        }),
      );
      writeFileSync(join(source, "pnpm-lock.yaml"), "frozen fixture lock\n");
      git(source, "init", "-q");
      git(source, "add", ".");
      git(
        source,
        "-c",
        "user.name=fixture",
        "-c",
        "user.email=fixture@invalid",
        "commit",
        "-qm",
        "fixed upstream fixture",
      );
      declaration.head = git(source, "rev-parse", "HEAD");
      if (name === "dsh-better-sidebar")
        declaration.lockSha256 = hash(readFileSync(join(source, "pnpm-lock.yaml")));
    }
    const asset = join(directory, "upstream-assets/genui-0.16.0-company.1/package.json");
    mkdirSync(dirname(asset), { recursive: true });
    writeFileSync(asset, "{}\n");
    fixed.genui.files = { "package.json": hash(readFileSync(asset)) };
    const scripts = join(directory, "scripts");
    mkdirSync(scripts);
    for (const name of ["quality-upstreams.mjs", "source-combination-integrity.mjs"])
      copyFileSync("scripts/" + name, join(scripts, name));
    writeFileSync(join(scripts, "quality-upstreams.json"), JSON.stringify(fixed));
    const verify = () =>
      spawnSync(process.execPath, [join(scripts, "quality-upstreams.mjs"), "--root", directory], {
        encoding: "utf8",
      });
    assert.match(verify().stderr, /QUALITY_UPSTREAM_SOURCE_REMOTE_REQUIRED/);
    const genui = join(reference, "dsh-genui");
    const add = spawnSync(
      "git",
      ["remote", "add", "source", "https://example.invalid/substituted.git"],
      { cwd: genui, encoding: "utf8" },
    );
    assert.equal(add.status, 0, add.stderr);
    assert.match(verify().stderr, /QUALITY_UPSTREAM_SOURCE_REMOTE_MISMATCH/);
    const source = spawnSync("git", ["remote", "get-url", "source"], {
      cwd: genui,
      encoding: "utf8",
    });
    assert.equal(source.stdout.trim(), "https://example.invalid/substituted.git");
    git(genui, "remote", "set-url", "source", fixed.genui.repository);
    const sidebar = join(reference, "dsh-better-sidebar");
    git(sidebar, "remote", "add", "source", fixed.sidebar.repository);
    for (const file of [
      "lib/host.js",
      "lib/types/host.d.ts",
      "lib/client.js",
      "lib/invariant.js",
      "lib/client-registry.js",
      "lib/client-editor.js",
      "lib/client-locale.js",
      "lib/client-mermaid.js",
      "lib/types/client/service.d.ts",
    ]) {
      mkdirSync(dirname(join(sidebar, file)), { recursive: true });
      writeFileSync(join(sidebar, file), "fixed built fixture\n");
    }
    writeFileSync(join(sidebar, ".gitignore"), "lib/\n");
    git(sidebar, "add", ".gitignore");
    git(
      sidebar,
      "-c",
      "user.name=fixture",
      "-c",
      "user.email=fixture@invalid",
      "commit",
      "-qm",
      "ignore prepared fixture output",
    );
    fixed.sidebar.head = git(sidebar, "rev-parse", "HEAD");
    writeFileSync(join(scripts, "quality-upstreams.json"), JSON.stringify(fixed));
    const { bindQualityUpstreamInputs } = await import(
      pathToFileURL(join(scripts, "quality-upstreams.mjs"))
    );
    const inputs = join(directory, "job/upstream-inputs");
    await assert.rejects(
      bindQualityUpstreamInputs(directory, inputs),
      /QUALITY_UPSTREAM_INPUT_REQUIRED/,
    );
    await bindQualityUpstreamInputs(directory, inputs, { prepare: true });
    assert.equal(realpathSync(join(inputs, "genui")), realpathSync(dirname(asset)));
    assert.equal(realpathSync(join(inputs, "sidebar")), realpathSync(sidebar));
    await bindQualityUpstreamInputs(directory, inputs);
    const borrowed = join(directory, "borrowed-inputs");
    symlinkSync(inputs, borrowed, "dir");
    await assert.rejects(
      bindQualityUpstreamInputs(directory, borrowed, { prepare: true }),
      /QUALITY_UPSTREAM_INPUT_PRIVATE_ROOT_REQUIRED/,
    );
    rmSync(join(inputs, "sidebar"));
    symlinkSync(genui, join(inputs, "sidebar"), "dir");
    await assert.rejects(
      bindQualityUpstreamInputs(directory, inputs, { prepare: true }),
      /QUALITY_UPSTREAM_INPUT_MISMATCH/,
    );
    assert.equal(realpathSync(join(inputs, "sidebar")), genui);
    writeFileSync(asset, "changed original asset\n");
    await assert.rejects(
      bindQualityUpstreamInputs(directory, inputs, { prepare: true }),
      /QUALITY_UPSTREAM_HASH/,
    );
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("cold upstream preparation fetches exactly the pinned trees, not branch tips or history", async (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "fixed-upstreams-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const git = (cwd, ...args) => {
    const result = spawnSync(
      "git",
      ["-c", "user.name=fixture", "-c", "user.email=fixture@invalid", ...args],
      { cwd, encoding: "utf8" },
    );
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  };
  const fixed = JSON.parse(readFileSync("scripts/quality-upstreams.json", "utf8"));
  const repos = [
    ["dsh-genui", fixed.genui, "@changfenhuang/dsh-genui"],
    ["dsh-better-sidebar", fixed.sidebar, "dsh-better-sidebar"],
  ];
  for (const [name, definition, pkg] of repos) {
    const directory = join(root, name);
    mkdirSync(directory);
    git(directory, "init", "-q");
    git(directory, "commit", "--allow-empty", "-qm", "ancestor");
    writeFileSync(
      join(directory, "package.json"),
      JSON.stringify({ name: pkg, packageManager: definition.packageManager }),
    );
    writeFileSync(join(directory, "pnpm-lock.yaml"), "input");
    git(directory, "add", ".");
    git(directory, "commit", "-qm", "fixed");
    definition.head = git(directory, "rev-parse", "HEAD");
    definition.repository = pathToFileURL(directory).href;
    definition.lockSha256 = createHash("sha256").update("input").digest("hex");
    writeFileSync(join(directory, "pnpm-lock.yaml"), "moved");
    git(directory, "commit", "-am", "newer");
  }
  for (const name of ["quality-upstreams.mjs", "source-combination-integrity.mjs"])
    copyFileSync(join("scripts", name), join(root, name));
  writeFileSync(join(root, "quality-upstreams.json"), JSON.stringify(fixed));
  const api = await import(pathToFileURL(join(root, "quality-upstreams.mjs")));
  const output = join(root, "job");
  await api.prepareQualityUpstreamSources(output);
  for (const [name, definition] of repos) {
    const dir = join(output, "upstream-reference", name);
    assert.equal(git(dir, "rev-parse", "HEAD"), definition.head);
    assert.equal(git(dir, "rev-list", "--count", "HEAD"), "1");
    assert.equal(
      git(dir, "rev-parse", "HEAD^{tree}"),
      git(join(root, name), "rev-parse", definition.head + "^{tree}"),
    );
    assert.equal(git(dir, "remote", "get-url", "source"), definition.repository);
  }
  await api.verifyQualityUpstreamSources(output);
  const lock = join(output, "upstream-reference", "dsh-better-sidebar", "pnpm-lock.yaml");
  writeFileSync(lock, "dirty");
  await assert.rejects(api.prepareQualityUpstreamSources(output), /QUALITY_UPSTREAM_DIRTY/);
  assert.equal(readFileSync(lock, "utf8"), "dirty");
});
