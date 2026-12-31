import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync, execFileSync } from "node:child_process";
import {
  readDesktopInput,
  readDesktopPluginSource,
  desktopCoreHead,
  resolveDesktopAcceptanceSource,
  verifyDesktopPluginArchive,
} from "./input.mjs";
import { assertMacBaseline, macBaseline } from "../mac-complete-local/baseline.mjs";
import { readFile, mkdtemp, writeFile, rm, mkdir, cp, symlink } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";
import { readDesktopAcceptanceInput } from "./acceptance-input.mjs";
const cli = fileURLToPath(new URL("./input.mjs", import.meta.url));
const released = JSON.parse(
  await readFile(new URL("./released-input.fixture.json", import.meta.url)),
);
const baseline = structuredClone(released);
baseline.seed.core.head = desktopCoreHead;
const memory = "@cleverc2200/dsh-personal-memory";
baseline.seed.packages.push({
  name: memory,
  version: "0.1.0",
  sha256: "1".repeat(64),
  sourceSha: "2".repeat(40),
  url: `https://synear-gea.oss-cn-hangzhou.aliyuncs.com/plugin-release/packages/${"1".repeat(64)}/cleverc2200-dsh-personal-memory-0.1.0.tgz`,
});

test("desktop inputs require the independently pinned personal memory plugin", async (t) => {
  const input = structuredClone(baseline);
  input.seed.packages.pop();
  assert.match((await check(t, input)).stderr, /DESKTOP_PERSONAL_MEMORY_REQUIRED/);
  const dir = await mkdtemp(join(tmpdir(), "gea-memory-input-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, "input.json");
  await writeFile(path, JSON.stringify(baseline));
  assert.deepEqual(
    (await readDesktopInput(path, baseline.geaSourceSha)).seed.packages.at(-1),
    baseline.seed.packages.at(-1),
  );
  assert.deepEqual(
    await readDesktopAcceptanceInput(path, { sourceSha: baseline.geaSourceSha }),
    await readDesktopInput(path, baseline.geaSourceSha),
  );
  await writeFile(path, JSON.stringify(input));
  await assert.rejects(
    readDesktopAcceptanceInput(path, { sourceSha: baseline.geaSourceSha }),
    /DESKTOP_PERSONAL_MEMORY_REQUIRED/,
  );
});

test("build and native acceptance normalize the same package order before hashing", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "gea-desktop-input-order-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, "input.json");
  await writeFile(path, JSON.stringify(baseline));
  const ordered = await readDesktopInput(path, baseline.geaSourceSha);
  await writeFile(
    path,
    JSON.stringify({
      ...baseline,
      seed: { ...baseline.seed, packages: [...baseline.seed.packages].reverse() },
    }),
  );
  assert.deepEqual(await readDesktopInput(path, baseline.geaSourceSha), ordered);
});

test("personal memory must contain its settings client and match the installed GEA peer", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "gea-memory-archive-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const row = baseline.seed.packages.at(-1);
  const gea = baseline.seed.packages.find((item) => item.name === "@cleverc2200/gea-dsh-prototype");
  const manifest = {
    name: row.name,
    version: row.version,
    exports: { "./client": "./lib/client.js" },
    peerDependencies: { [gea.name]: gea.version },
  };
  await mkdir(join(dir, "package/lib"), { recursive: true });
  for (const file of ["index.mjs", "settings.mjs", "cordis.patch.yml"])
    await writeFile(join(dir, "package", file), "memory fixture");
  await writeFile(join(dir, "package/package.json"), JSON.stringify(manifest));
  const archive = join(dir, "memory.tgz");
  const pack = () => execFileSync("tar", ["-czf", archive, "-C", dir, "package"]);
  pack();
  assert.throws(() => verifyDesktopPluginArchive(archive, row, baseline), /MEMORY_ARCHIVE_INVALID/);
  await writeFile(join(dir, "package/lib/client.js"), "compiled settings client");
  pack();
  assert.doesNotThrow(() => verifyDesktopPluginArchive(archive, row, baseline));
  manifest.peerDependencies[gea.name] = "0.0.1";
  await writeFile(join(dir, "package/package.json"), JSON.stringify(manifest));
  pack();
  assert.throws(() => verifyDesktopPluginArchive(archive, row, baseline), /MEMORY_ARCHIVE_INVALID/);
});

test("desktop packaging requires a GEA Host that owns managed installation", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "gea-managed-host-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await mkdir(join(dir, "package"));
  const row = baseline.seed.packages.find((row) => row.name === "@cleverc2200/gea-dsh-prototype");
  const archive = join(dir, "gea.tgz");
  for (const strategy of ["suite", "managed-suite"]) {
    await writeFile(
      join(dir, "package/package.json"),
      JSON.stringify({ name: row.name, version: row.version, geaPluginUpdateStrategy: strategy }),
    );
    execFileSync("tar", ["-czf", archive, "-C", dir, "package"]);
    if (strategy === "suite")
      assert.throws(
        () => verifyDesktopPluginArchive(archive, row, baseline),
        /DESKTOP_MANAGED_INSTALLATION_HOST_REQUIRED/,
      );
    else assert.doesNotThrow(() => verifyDesktopPluginArchive(archive, row, baseline));
  }
});

async function check(t, input, source = baseline.geaSourceSha) {
  const directory = await mkdtemp(join(tmpdir(), "gea-desktop-input-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, "input.json");
  await writeFile(path, JSON.stringify(input));
  return spawnSync(process.execPath, [cli, "--input", path, "--source-sha", source], {
    encoding: "utf8",
  });
}

test("complete Windows input refuses missing company archives before building", async (t) => {
  const input = structuredClone(baseline);
  input.seed.packages.splice(0, 1);
  const result = await check(t, input);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /DESKTOP_THREE_PACKAGES_REQUIRED/);
});

test("required Core and immutable package identities validate without building", async (t) => {
  const result = await check(t, baseline);
  assert.equal(result.status, 0, result.stderr);
  const receipt = JSON.parse(result.stdout);
  assert.equal(receipt.status, "input-validated");
  assert.equal(receipt.built, false);
  assert.equal(receipt.core.head, desktopCoreHead);
  assert.equal(
    receipt.packages[0].sha256,
    "d570e74a4b782394e6eaef6edefa050092a694698ef81d4c0acd92ab9d140d03",
  );
});

test("historical Core8cf input is refused even when its archives and proof are self-consistent", async (t) => {
  const result = await check(t, released);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /DESKTOP_CORE_POLICY_MISMATCH/);
  assert.ok(result.stderr.includes(desktopCoreHead));
  assert.match(result.stderr, /scripts\/ci-core-policy.json/);
});

test("macOS refuses the real old baseline before downloading or creating output", async (t) => {
  assert.throws(
    () => assertMacBaseline(desktopCoreHead, { coreHead: released.seed.core.head }),
    /DESKTOP_MAC_BASELINE_CORE_MISMATCH/,
  );
  assert.doesNotThrow(() => assertMacBaseline(desktopCoreHead, { coreHead: desktopCoreHead }));
  const directory = await mkdtemp(join(tmpdir(), "gea-mac-input-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, "input.json");
  await writeFile(path, JSON.stringify(baseline));
  const result = spawnSync(
    process.execPath,
    [cli, "--input", path, "--source-sha", baseline.geaSourceSha, "--mac-baseline"],
    { encoding: "utf8" },
  );
  if (macBaseline.coreHead !== desktopCoreHead) {
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /DESKTOP_MAC_BASELINE_CORE_MISMATCH/);
  } else {
    assert.equal(result.status, 0, result.stderr);
  }
});

test("complete Windows input refuses a different workflow source", async (t) => {
  const result = await check(t, baseline, "134309645a3bc8fe1a176a4559afbac780ce0316");
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /DESKTOP_SOURCE_MISMATCH/);
});

test("complete Windows input refuses mutable archives, wrong Core and version rollback", async (t) => {
  const cases = [
    [
      "DESKTOP_ARCHIVE_BINDING_INVALID",
      (input) => {
        input.seed.packages[0].url = input.seed.packages[0].url.replace(
          input.seed.packages[0].sha256,
          "latest",
        );
      },
    ],
    [
      "DESKTOP_ARCHIVE_BINDING_INVALID",
      (input) => {
        input.seed.packages[0].url += "?token=secret";
      },
    ],
    [
      "DESKTOP_ARCHIVE_BINDING_INVALID",
      (input) => {
        input.seed.packages[0].url = input.seed.packages[0].url.replace(
          "synear-gea.oss-cn-hangzhou.aliyuncs.com",
          "example.com",
        );
      },
    ],
    [
      "DESKTOP_ARCHIVE_BINDING_INVALID",
      (input) => {
        input.seed.packages[0].version = "0.1.12";
      },
    ],
    [
      "DESKTOP_THREE_PACKAGES_REQUIRED",
      (input) => {
        input.seed.packages[2] = input.seed.packages[0];
      },
    ],
    [
      "DESKTOP_CORE_POLICY_MISMATCH",
      (input) => {
        input.seed.core.head = "a0d854bd72b1d052fe24005cf10b8e72bb8f17f8";
      },
    ],
    [
      "DESKTOP_CORE_INVALID",
      (input) => {
        input.seed.core.artifacts[0].path = "../package.json";
      },
    ],
    [
      "DESKTOP_CORE_INVALID",
      (input) => {
        input.seed.core.artifacts.pop();
      },
    ],
    [
      "DESKTOP_CORE_INVALID",
      (input) => {
        input.seed.core.artifacts[0].sha256 = "0".repeat(64);
      },
    ],
    [
      "DESKTOP_VERSION_INVALID",
      (input) => {
        input.desktopVersion = "0.2.0-rc.2.20261018.1";
      },
    ],
    [
      "DESKTOP_VERSION_INVALID",
      (input) => {
        input.desktopVersion += "+repacked";
      },
    ],
    [
      "DESKTOP_SOURCE_CONFIG_CHANGED",
      (input) => {
        input.seed.source.channelUrl = "https://other.invalid/channels/stable.json";
      },
    ],
  ];
  for (const [code, change] of cases) {
    const input = structuredClone(baseline);
    change(input);
    const result = await check(t, input);
    assert.notEqual(result.status, 0, code);
    assert.match(result.stderr, new RegExp(code));
  }
});

test("native acceptance bundle input refuses mutable, foreign or incomplete identities", () => {
  const cli = fileURLToPath(new URL("./run-bundle.mjs", import.meta.url));
  const sha = "543df429289ff66f57ba0559fcc89ab3429947a706ca1e1634d3d4689906fdf3";
  const url = `https://synear-gea.oss-cn-hangzhou.aliyuncs.com/client-release/verification/${sha}/native-acceptance.tgz`;
  for (const [value, digest] of [
    [url.replace(sha, "latest"), sha],
    [url.replace("synear-gea.oss-cn-hangzhou.aliyuncs.com", "example.com"), sha],
    [url + "?token=x", sha],
    [url, ""],
  ]) {
    const result = spawnSync(
      process.execPath,
      [cli, "--bundle-url", value, "--bundle-sha256", digest, "--validate-only"],
      { encoding: "utf8" },
    );
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /DESKTOP_NATIVE_BUNDLE_INVALID/);
  }
});

test("Native artifact validation loads from a clean checkout through the fixture dependency root", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "gea-native-dependencies-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const checkout = join(directory, "gea");
  for (const file of [
    "scripts/windows-complete-local/input.mjs",
    "scripts/windows-complete-local/desktop-core.mjs",
    "scripts/windows-complete-local/run-bundle.mjs",
    "scripts/windows-complete-local/acceptance-input.mjs",
    "scripts/mac-complete-local/baseline.mjs",
    "scripts/ci-core-policy.mjs",
    "scripts/ci-core-policy.json",
    "scripts/supported-cores.json",
    "src/shared/plugin-release.mjs",
  ]) {
    await mkdir(dirname(join(checkout, file)), { recursive: true });
    await cp(file, join(checkout, file));
  }
  const sha = "1".repeat(64);
  const args = [
    join(checkout, "scripts/windows-complete-local/run-bundle.mjs"),
    "--bundle-url",
    `https://synear-gea.oss-cn-hangzhou.aliyuncs.com/client-release/verification/${sha}/native.tgz`,
    "--bundle-sha256",
    sha,
    "--validate-only",
  ];
  const run = () =>
    spawnSync(process.execPath, args, {
      cwd: checkout,
      encoding: "utf8",
      env: { ...process.env, NODE_PATH: "" },
    });
  assert.match(run().stderr, /ERR_MODULE_NOT_FOUND/);
  const dependencies = join(checkout, ".runtime/fixture-dependencies/node_modules");
  await mkdir(dependencies, { recursive: true });
  for (const name of ["semver", "yaml"])
    await symlink(
      dirname(createRequire(import.meta.url).resolve(name + "/package.json")),
      join(dependencies, name),
      "junction",
    );
  await symlink(dependencies, join(checkout, "node_modules"), "junction");
  const result = run();
  assert.equal(result.status, 0, result.stderr);
  assert.equal(JSON.parse(result.stdout).status, "input-validated");
  const archivedCoreRequire = createRequire(
    join(directory, "core/packages/boot/plugin-manager/package.json"),
  );
  assert.throws(() => archivedCoreRequire("yaml"), { code: "MODULE_NOT_FOUND" });
  await symlink(dependencies, join(directory, "node_modules"), "junction");
  assert.equal(archivedCoreRequire("yaml").parse("driver: ready").driver, "ready");
});

test("Native artifact rechecks bind an ancestor build to the actual qualification checkout", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "gea-native-source-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const git = (...args) => execFileSync("git", args, { cwd: directory, encoding: "utf8" }).trim();
  git("init", "-q");
  git("config", "user.name", "fixture");
  git("config", "user.email", "fixture@invalid");
  await writeFile(join(directory, "input"), "build");
  git("add", ".");
  git("commit", "-qm", "build");
  const built = git("rev-parse", "HEAD");
  await writeFile(join(directory, "input"), "qualification");
  git("add", ".");
  git("commit", "-qm", "qualification");
  const current = git("rev-parse", "HEAD");
  assert.equal(resolveDesktopAcceptanceSource(current, undefined, directory), current);
  assert.equal(resolveDesktopAcceptanceSource(current, built, directory), built);
  assert.throws(
    () => resolveDesktopAcceptanceSource(built, built, directory),
    /DESKTOP_NATIVE_SOURCE_INVALID/,
  );
  assert.throws(
    () => resolveDesktopAcceptanceSource(current, "a".repeat(40), directory),
    /DESKTOP_NATIVE_SOURCE_INVALID/,
  );
  assert.throws(
    () => resolveDesktopAcceptanceSource(current, "", directory),
    /DESKTOP_NATIVE_SOURCE_INVALID/,
  );
  await assert.rejects(
    readDesktopAcceptanceInput(join(directory, "input"), {
      sourceSha: current,
      qualifiedSourceSha: built,
      checkout: directory,
    }),
    /DESKTOP_ARCHIVE_CONTRACT_REQUIRED/,
  );
});

test("archive acceptance preserves the original three-package Core contract and input projection", async (t) => {
  const source = "de47eeee858ed7de4f1dbd18a0f9e15dc72efeaf";
  const checkout = fileURLToPath(new URL("../../", import.meta.url));
  const git = (...args) => execFileSync("git", args, { cwd: checkout, encoding: "utf8" }).trim();
  const input = JSON.parse(
    git("show", source + ":scripts/windows-complete-local/released-input.fixture.json"),
  );
  const policy = JSON.parse(git("show", source + ":scripts/ci-core-policy.json"));
  input.geaSourceSha = source;
  input.seed.core.head = policy.required[0].head;
  const directory = await mkdtemp(join(tmpdir(), "gea-original-input-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, "input.json");
  const bytes = JSON.stringify(input);
  await writeFile(path, bytes);
  await assert.rejects(readDesktopInput(path, source), /DESKTOP_CORE_POLICY_MISMATCH/);
  const fixed = await readDesktopAcceptanceInput(path, {
    sourceSha: git("rev-parse", "HEAD"),
    qualifiedSourceSha: source,
    checkout,
  });
  const expected = {
    ...input,
    seed: {
      ...input.seed,
      packages: input.seed.packages.map(({ name, version, url, sha256 }) => ({
        name,
        version,
        url,
        sha256,
      })),
      source: {
        channel: input.seed.source.channel,
        channelUrl: input.seed.source.channelUrl,
        authenticationRef: input.seed.source.authenticationRef,
        allowed: input.seed.source.allowed,
      },
    },
  };
  assert.equal(fixed.seed.packages.length, 3);
  assert.equal(fixed.seed.core.head, policy.required[0].head);
  const sha = (value) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
  assert.equal(sha(fixed), sha(expected));
  assert.equal(await readFile(path, "utf8"), bytes);
});

test("a wrapper-only build binds the fixed plugin commit and rejects unrelated or wrong-version sources", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "gea-desktop-plugin-source-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const git = (...args) => execFileSync("git", args, { cwd: directory, encoding: "utf8" }).trim();
  git("init", "-q");
  git("config", "user.name", "fixture");
  git("config", "user.email", "fixture@invalid");
  const name = "@cleverc2200/gea-dsh-prototype";
  const commit = async (version) => {
    await writeFile(join(directory, "package.json"), JSON.stringify({ name, version }));
    git("add", "package.json");
    git("commit", "-qm", version);
    return git("rev-parse", "HEAD");
  };
  const plugin = await commit("0.0.177"),
    wrapper = await commit("0.0.178");
  const input = {
    ...structuredClone(baseline),
    geaSourceSha: wrapper,
    pluginSourceSha: plugin,
  };
  input.seed.packages.find((row) => row.name === name).version = "0.0.177";
  assert.deepEqual(readDesktopPluginSource(input, directory), {
    head: plugin,
    name,
    version: "0.0.177",
  });
  delete input.pluginSourceSha;
  assert.throws(
    () => readDesktopPluginSource(input, directory),
    /DESKTOP_GEA_PACKAGE_SOURCE_MISMATCH/,
  );
  input.seed.packages.find((row) => row.name === name).version = "0.0.178";
  assert.equal(readDesktopPluginSource(input, directory).head, wrapper);
  input.pluginSourceSha = git("commit-tree", git("rev-parse", "HEAD^{tree}"), "-m", "unrelated");
  assert.throws(
    () => readDesktopPluginSource(input, directory),
    /DESKTOP_GEA_PACKAGE_SOURCE_MISMATCH/,
  );
});

test("explicit immutable plugin source survives normalization while mutable input is refused", async (t) => {
  const input = {
    ...structuredClone(baseline),
    pluginSourceSha: "1".repeat(40),
  };
  const directory = await mkdtemp(join(tmpdir(), "gea-desktop-plugin-input-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, "input.json");
  await writeFile(path, JSON.stringify(input));
  assert.equal(
    (await readDesktopInput(path, baseline.geaSourceSha)).pluginSourceSha,
    input.pluginSourceSha,
  );
  for (const pluginSourceSha of ["main", "f".repeat(39), null]) {
    const result = await check(t, { ...input, pluginSourceSha });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /DESKTOP_PLUGIN_SOURCE_INVALID/);
  }
});

test("desktop source input needs no signing key and drops old signing settings", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "gea-unsigned-desktop-input-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, "input.json");
  const input = structuredClone(baseline);
  delete input.seed.source.trustedKeys;
  await writeFile(path, JSON.stringify(input));
  const result = await readDesktopInput(path, baseline.geaSourceSha);
  assert.equal(result.seed.source.trustedKeys, undefined);
  await writeFile(path, JSON.stringify(baseline));
  const previous = await readDesktopInput(path, baseline.geaSourceSha);
  assert.deepEqual(previous.seed.source, result.seed.source);
});

test("Windows 0.4 uses its registered Core, five immutable archives and its own stable feed", async (t) => {
  const input = structuredClone(baseline);
  const root = "https://synear-gea.oss-cn-hangzhou.aliyuncs.com/plugin-release/0.4/";
  input.desktopVersion = "0.4.0-rc.1.20261231.949";
  input.fromNightly = true;
  input.seed.core.head = "8f9cd993bccded99b4b01fe517f3823dfc61a1f5";
  input.seed.core.version = "0.4.0-rc.1";
  input.seed.source.channelUrl = root + "channels/plugin-detail-stable.json";
  input.seed.source.allowed[0].pathPrefix = "/plugin-release/0.4/";
  input.seed.packages.push({
    name: "@changfenhuang/dsh-genui",
    version: "0.18.0-company.2.r17.1",
    sha256: "c".repeat(64),
  });
  for (const row of input.seed.packages) {
    const name = row.name.replace(/^@/, "").replace("/", "-");
    row.url = root + "packages/" + row.sha256 + "/" + name + "-" + row.version + ".tgz";
  }
  const result = await check(t, input);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(JSON.parse(result.stdout).packages.length, 5);
  assert.equal(JSON.parse(result.stdout).fromNightly, true);
  for (const [code, mutate] of [
    [/DESKTOP_SOURCE_CONFIG_CHANGED/, (x) => (x.seed.source = baseline.seed.source)],
    [/DESKTOP_FIVE_PACKAGES_REQUIRED/, (x) => x.seed.packages.pop()],
    [/DESKTOP_CORE_POLICY_MISMATCH/, (x) => (x.seed.core.head = desktopCoreHead)],
    [
      /DESKTOP_ARCHIVE_BINDING_INVALID/,
      (x) => (x.seed.packages[0].url = baseline.seed.packages[0].url),
    ],
    [/DESKTOP_VERSION_INVALID/, (x) => (x.desktopVersion = "0.4.0-rc.1.20261231.949+dirty")],
  ]) {
    const changed = structuredClone(input);
    mutate(changed);
    assert.match((await check(t, changed)).stderr, code);
  }
});
