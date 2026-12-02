import assert from "node:assert/strict";
import { lstat, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const [checkout, resources, home, evidence] = process.argv.slice(2);
assert.equal(process.platform, "win32");
assert.equal(process.env.GITHUB_ACTIONS, "true");
const { CompanyInstallation } = await import(
  pathToFileURL(join(checkout, "desktop/company-installation.mjs"))
);
const manifest = JSON.parse(await readFile(join(resources, "company-seed/manifest.json")));
const profile = join(home, "profiles", "desktop");
const installation = new CompanyInstallation(profile, manifest.core.head);
const appRoot = join(resources, "app.asar");
const ensureVersions = async (directory) => {
  for (const { name, version } of manifest.packages) {
    const value = JSON.parse(await readFile(join(directory, "node_modules", name, "package.json")));
    assert.equal(value.version, version);
  }
};
const history = join(home, "storage-draft.txt");
await writeFile(history, "keep runner draft");
const saved = await readFile(join(profile, "cordis.patch.yml"));
await ensureVersions(profile);
assert.equal(await installation.store.confirmBoot("baseline"), true);
const first = "00000000-0000-4000-8000-000000000101";
const second = "00000000-0000-4000-8000-000000000102";
await installation.prepare(first, async () => {});
await installation.beginBoot();
assert.equal(await installation.store.confirmBoot(first), true);
await installation.prepare(second, async () => {});
await installation.beginBoot();
assert.equal((await installation.collectGarbage({ repairRoot: appRoot })).skipped, "boot-not-verified");
assert.equal(await installation.rollback("RUNNER_PROBE_INTERRUPTED", second).then((r) => r.fallback), first);
await installation.beginBoot();
assert.equal(await installation.store.confirmBoot(first), true);
const last = "00000000-0000-4000-8000-000000000103";
await installation.prepare(last, async () => {});
await installation.beginBoot();
assert.equal(await installation.store.confirmBoot(last), true);
const cleanup = await installation.collectGarbage({ repairRoot: appRoot });
console.log(JSON.stringify(cleanup));
assert.ok(cleanup.removed.includes("baseline/node_modules"));
assert.ok(cleanup.removed.includes(first));
const failure = JSON.parse(await readFile(join(installation.store.root, "boot-failures", second + ".json")));
assert.equal(failure.diagnostic, "RUNNER_PROBE_INTERRUPTED");
assert.deepEqual(await readdir(join(installation.store.root, "versions")), [last]);
await assert.rejects(lstat(join(installation.store.baseline, "node_modules")), { code: "ENOENT" });
const active = await installation.store.selected();
const locked = await readFile(join(active.path, "pnpm-lock.yaml"));
const activeReceipt = JSON.parse(await readFile(join(active.path, "version.json")));
await rm(join(active.path, "node_modules"), { recursive: true, force: true });
await rm(join(active.path, "pnpm-lock.yaml"));
await rm(join(active.path, "version.json"));
assert.equal(await installation.repairDamaged(appRoot), true);
assert.equal((await installation.beginBoot()).id, last);
await ensureVersions(profile);
assert.deepEqual(await readFile(join(active.path, "pnpm-lock.yaml")), locked);
assert.deepEqual(JSON.parse(await readFile(join(active.path, "version.json"))), activeReceipt);
assert.deepEqual(await readFile(join(profile, "cordis.patch.yml")), saved);
assert.equal(await readFile(history, "utf8"), "keep runner draft");
const report = {
  status: "passed", platform: process.platform, source: process.env.GITHUB_SHA,
  candidateTrialRestored: first, expandedVersions: [last], fallbackPayloadRemoved: true,
  removed: cleanup.removed, exactOfflineRepair: true, exactMetadataRestored: true, dataPreserved: true,
  packages: manifest.packages.map(({ name, version }) => ({ name, version })),
};
await writeFile(evidence, JSON.stringify(report, null, 2));
console.log(JSON.stringify(report));
