import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile, copyFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import assert from "node:assert/strict";

const [root, support, seed, output] = process.argv.slice(2).map((path) => resolve(path));
const { installCompanyPackages, bootstrapCompanyProfile, readCompanySeed } = await import(
  pathToFileURL(join(root, "company-bootstrap.mjs"))
);
const { refreshBundledCompanySuite } = await import(
  pathToFileURL(join(root, "company-gea-refresh.mjs"))
);
const scratch = await realpath(await mkdtemp(join(tmpdir(), "gea-legacy-")));
process.env.TEMP = scratch;
process.env.TMP = scratch;
const home = join(scratch, "home");
const profile = join(home, "profiles/desktop");
const old = join(scratch, "old-client/company-seed/archives");
const store = join(scratch, "store");
const manifest = await readCompanySeed(seed);
const fixtureRequire = createRequire(join(root, "dsh/node_modules/@deepseek-ai/dsh/package.json"));
const fixtureYaml = fixtureRequire("yaml");
const fixtureBoot = await import(
  pathToFileURL(fixtureRequire.resolve("@deepseek-ai/dsh-app-boot"))
);
const frozenLock = fixtureYaml.parse(await readFile(join(seed, "dependency-lock.yaml"), "utf8"));
const honoVersions = Object.keys(frozenLock.packages ?? {})
  .filter((key) => /^hono@\d+\.\d+\.\d+$/.test(key))
  .map((key) => key.slice("hono@".length));
assert.equal(honoVersions.length, 1, "Legacy fixture requires the published Hono lock identity");
fixtureBoot.initProfile(profile, fixtureBoot.PROFILE_TEMPLATES.web.bundles);
const fixtureWorkspace = fixtureYaml.parse(
  await readFile(join(profile, "pnpm-workspace.yaml"), "utf8"),
);
await writeFile(
  join(profile, "pnpm-workspace.yaml"),
  fixtureYaml.stringify({
    ...fixtureWorkspace,
    overrides: { ...fixtureWorkspace.overrides, hono: honoVersions[0] },
  }),
);
console.log("LEGACY_FIXTURE_FIXED_HONO_VERSION", honoVersions[0]);
await mkdir(output, { recursive: true });
await mkdir(old, { recursive: true });
const identities = [
  [
    "cleverc2200-dsh-agent-workbench-0.1.9.tgz",
    "4d195000e1d92db5db4c439e4fd5c16a55da424c18f47452d6c371c9b2c567ff",
  ],
  [
    "dsh-agent-manage-0.6.3-company.16.tgz",
    "2c8c6719f708da7f4b27c6cb59843029b22356a0bdf3210a0f38dc49e16db23d",
  ],
  [
    "cleverc2200-gea-dsh-prototype-0.0.159.tgz",
    "56b4940291e08ca092fe0a7c397ebb4cb25ec9e3711cd4ea7d1aa0b785cfbf89",
  ],
  ["dsh-genui-0.11.3.tgz", "6f7de08dc584a5097e4064296dd23bbfa79a7b1af705f6b497bd99906ab1030a"],
];
const packages = [];
for (const [file, sha256] of identities) {
  const url = file.startsWith("dsh-genui")
    ? "https://registry.npmjs.org/@changfenhuang/dsh-genui/-/" + file
    : "https://synear-gea.oss-cn-hangzhou.aliyuncs.com/plugin-release/packages/" +
      sha256 +
      "/" +
      file;
  const response = await fetch(url, { signal: AbortSignal.timeout(60000), redirect: "error" });
  assert.equal(response.ok, true, file);
  const bytes = Buffer.from(await response.arrayBuffer());
  assert.equal(createHash("sha256").update(bytes).digest("hex"), sha256, file);
  const path = join(old, file);
  await writeFile(path, bytes);
  packages.push(path);
}
try {
  await installCompanyPackages({
    root,
    support,
    home,
    profile,
    packages,
    store,
    offline: false,
  });
} catch (error) {
  const logPath = String(error).match(
    /GEA_COMPANY_INSTALL_FAILED: ([A-Za-z]:[\\/][^"\r\n]+\.log)/,
  )?.[1];
  if (logPath) {
    const local = relative(scratch, logPath);
    assert.ok(local && !isAbsolute(local) && !local.startsWith(".."));
    const diagnostic = await readFile(logPath, "utf8");
    await writeFile(join(output, "initial-pnpm.log"), diagnostic);
    console.error(diagnostic.slice(-12000));
  }
  throw error;
}
const before = JSON.parse(await readFile(join(profile, "package.json"), "utf8"));
const restorePackages = [];
const restoreArchives = join(scratch, "restore-archives");
await mkdir(restoreArchives);
for (const [file] of identities) {
  const target = join(restoreArchives, file);
  await copyFile(join(old, file), target);
  restorePackages.push(target);
}
assert.ok(before.dsh.profile.bundles.includes("@cleverc2200/gea-dsh-prototype"));
const patch = await readFile(join(profile, "cordis.patch.yml"));
await mkdir(join(profile, "sessions"), { recursive: true });
await writeFile(join(profile, "sessions/user-data.json"), '{"keep":"user draft"}');
await rm(join(scratch, "old-client"), { recursive: true });
const options = { root, support, seed, home, manifest, install: installCompanyPackages };
await assert.rejects(
  refreshBundledCompanySuite({
    ...options,
    install: (args) => installCompanyPackages({ ...args, seed: undefined }),
  }),
  /GEA_COMPANY_INSTALL_FAILED/,
);
const journal = join(profile, "gea/bootstrap/gea-refresh/receipt.json");
const failed = JSON.parse(await readFile(journal, "utf8"));
assert.equal(failed.status, "failed");
const log = await readFile(failed.diagnostic.slice("GEA_COMPANY_INSTALL_FAILED: ".length), "utf8");
const missingArchive = log.match(/\[ENOENT\][^\r\n]*open '([^']+)'/);
assert.ok(missingArchive, log);
assert.ok(packages.includes(missingArchive[1]), missingArchive[1]);
await writeFile(join(output, "failure-pnpm.log"), log);
await writeFile(join(output, "failed-receipt.json"), JSON.stringify(failed, null, 2));
const recovered = await refreshBundledCompanySuite(options).catch(async (error) => {
  if (error.message === "GEA_LEGACY_ARCHIVE_LOCK_MISMATCH") {
    const name = "@changfenhuang/dsh-genui";
    const current = JSON.parse(await readFile(join(profile, "package.json"), "utf8"));
    const yaml = createRequire(join(root, "dsh/package.json"))("yaml");
    const lock = yaml.parse(await readFile(join(profile, "pnpm-lock.yaml"), "utf8"));
    console.error(
      JSON.stringify({
        dependency: current.dependencies?.[name],
        importers: Object.keys(lock.importers ?? {}),
        importer: lock.importers?.["."]?.dependencies?.[name],
        tarballs: Object.entries(lock.packages ?? {})
          .filter(([key]) => key.startsWith(name + "@file:"))
          .map(([key, value]) => [key, value.resolution?.tarball ?? null]),
      }),
    );
  }
  throw error;
});
assert.equal(recovered.status, "completed");
assert.deepEqual(
  JSON.parse(await readFile(join(failed.backup, "failed-receipt.json"), "utf8")),
  failed,
);
for (const row of manifest.packages.filter(
  (row) => row.name !== "@cleverc2200/dsh-personal-memory",
)) {
  const actual = JSON.parse(
    await readFile(join(profile, "node_modules", row.name, "package.json"), "utf8"),
  );
  assert.equal(actual.version, row.version, row.name);
}
const current = JSON.parse(await readFile(join(profile, "package.json"), "utf8"));
assert.deepEqual(current.dsh.profile.bundles, before.dsh.profile.bundles);
assert.equal(
  JSON.parse(
    await readFile(join(profile, "node_modules/@changfenhuang/dsh-genui/package.json"), "utf8"),
  ).version,
  "0.11.3",
);
for (const spec of Object.values(current.dependencies))
  assert.ok(spec.includes("desktop-company-cache/archives/"), spec);
assert.deepEqual(await readFile(join(profile, "cordis.patch.yml")), patch);
assert.equal(
  await readFile(join(profile, "sessions/user-data.json"), "utf8"),
  '{"keep":"user draft"}',
);

const moved = join(scratch, "same-version-client/company-seed/archives");
await mkdir(moved, { recursive: true });
const sameVersionPackages = [];
for (const spec of Object.values(current.dependencies)) {
  const source = spec.slice(5);
  const target = join(moved, source.replaceAll("\\", "/").split("/").at(-1));
  await copyFile(source, target);
  sameVersionPackages.push(target);
}
await installCompanyPackages({
  root,
  support,
  home,
  profile,
  packages: sameVersionPackages,
  store,
  offline: false,
});
await rm(join(scratch, "same-version-client"), { recursive: true });
const sameVersion = await refreshBundledCompanySuite(options);
assert.equal(sameVersion.status, "completed");
assert.equal(sameVersion.from, sameVersion.to);
const completed = JSON.parse(await readFile(journal, "utf8"));
const originalBackup = await readFile(join(completed.backup, "package.json"));
await installCompanyPackages({
  root,
  support,
  home,
  profile,
  packages: restorePackages,
  store,
  offline: false,
});
const restoredPatch = Buffer.concat([patch, Buffer.from("\n# restored client configuration\n")]);
await writeFile(join(profile, "cordis.patch.yml"), restoredPatch);
const repeatedUpgrade = await refreshBundledCompanySuite(options);
assert.equal(repeatedUpgrade.status, "completed");
assert.equal(repeatedUpgrade.from, recovered.from);
assert.equal(repeatedUpgrade.to, recovered.to);
assert.notEqual(JSON.parse(await readFile(journal, "utf8")).backup, completed.backup);
assert.deepEqual(await readFile(join(completed.backup, "package.json")), originalBackup);
assert.deepEqual(await readFile(join(profile, "cordis.patch.yml")), restoredPatch);
const plain = await readFile(join(profile, "package.json"));
const bom = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), plain]);
await writeFile(join(profile, "package.json"), bom);
const normalized = await bootstrapCompanyProfile({
  root,
  support,
  seed,
  home,
  includePersonalMemory: false,
});
assert.equal(normalized.changed, true);
assert.deepEqual(await readFile(normalized.backup), bom);
assert.deepEqual(await readFile(join(profile, "package.json")), plain);
const completedReceipt = await readFile(journal);
let configuredPatch;
for (let attempt = 1; attempt <= 3; attempt++) {
  const restarted = spawnSync(
    process.execPath,
    ["--expose-internals", join(root, "company-bootstrap.mjs"), root, support, seed],
    {
      env: { ...process.env, ELECTRON_RUN_AS_NODE: "1", DSH_HOME: home },
      encoding: "utf8",
    },
  );
  await writeFile(join(output, `restart-${attempt}.log`), restarted.stdout + restarted.stderr);
  if (restarted.status !== 0) {
    const logs = new Set(
      [
        ...(restarted.stdout + restarted.stderr).matchAll(
          /GEA_COMPANY_INSTALL_FAILED: ([A-Za-z]:[\\/][^"\r\n]+\.log)/g,
        ),
      ].map((match) => match[1]),
    );
    for (const logPath of logs) {
      const local = relative(scratch, logPath);
      assert.ok(local && !isAbsolute(local) && !local.startsWith(".."));
      const diagnostic = await readFile(logPath, "utf8");
      await writeFile(join(output, `restart-${attempt}-pnpm.log`), diagnostic);
      console.error(diagnostic.slice(-12000));
    }
  }
  assert.equal(restarted.status, 0, restarted.stdout + restarted.stderr);
  assert.deepEqual(await readFile(journal), completedReceipt);
  const currentPatch = await readFile(join(profile, "cordis.patch.yml"));
  if (configuredPatch) assert.deepEqual(currentPatch, configuredPatch);
  else {
    const rows = fixtureYaml.parse(currentPatch.toString("utf8"));
    const proof = rows.find((row) => row.id === "gea-proof");
    assert.deepEqual(
      rows.filter((row) => row !== proof),
      fixtureYaml.parse(restoredPatch.toString("utf8")),
    );
    assert.deepEqual(proof?.config.pluginUpdates, {
      source: manifest.source,
      core: { ...manifest.core, root, kind: "desktop" },
      checkTimeoutMs: 60000,
      pollIntervalMs: 2000,
      installationProtocol: 1,
    });
    const backup = "before-core-proof-" + createHash("sha256").update(restoredPatch).digest("hex");
    assert.deepEqual(
      await readFile(join(profile, "gea/bootstrap", backup + ".yml")),
      restoredPatch,
    );
    assert.ok(currentPatch.includes("# restored client configuration"));
    configuredPatch = currentPatch;
  }
  assert.equal(
    await readFile(join(profile, "sessions/user-data.json"), "utf8"),
    '{"keep":"user draft"}',
  );
}
await writeFile(
  join(output, "result.json"),
  JSON.stringify(
    {
      status: "passed",
      platform: process.platform,
      arch: process.arch,
      scenario:
        "real published GEA159/W9/M16/GenUI0.11.3, removed old client, actual failure then recovery and actual packaged bootstrap restart after BOM conversion",
      recovered,
      normalized,
      repeatedUpgrade,
      repeatedBootstrapStarts: 3,
      preservedBundles: current.dsh.profile.bundles,
    },
    null,
    2,
  ),
);
console.log("Legacy company archive recovery and BOM startup passed.");
