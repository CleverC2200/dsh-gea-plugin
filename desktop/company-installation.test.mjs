import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import fs, { cp, mkdtemp, mkdir, writeFile, readFile, readdir, rm, utimes } from "node:fs/promises";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { CompanyInstallation, openCompanyInstallation } from "./company-installation.mjs";
import { companyPackageNames } from "./company-archives.mjs";
import { installedRepairFiles, installCompanyRepair } from "./company-repair.mjs";
import { prepareCompanyBoot } from "./company-bootstrap.mjs";
import { readCoreLayout, readCachedCore } from "./core-layer.mjs";
import { companyUpdatePath, readCompanyUpdate, companyUpdateActive } from "./company-update.mjs";

const core = "a".repeat(40);
async function fixture(t, { prepare } = {}) {
  const home = await mkdtemp(join(tmpdir(), "gea installation "));
  const profile = join(home, "profiles/desktop");
  await mkdir(profile, { recursive: true });
  t.after(() => rm(home, { recursive: true, force: true }));
  const manifest = {
    dependencies: Object.fromEntries(companyPackageNames.map((name) => [name, "1.0.0"])),
    dsh: { profile: { bundles: companyPackageNames.slice(0, 2) } },
    customSetting: "retained",
  };
  await writeFile(join(profile, "package.json"), JSON.stringify(manifest));
  await writeFile(join(profile, "cordis.patch.yml"), "private user configuration");
  await writeFile(join(profile, "pnpm-lock.yaml"), "original lock");
  await mkdir(join(profile, "sessions"));
  await writeFile(join(profile, "sessions/old.jsonl"), "saved conversation");
  await writeFile(join(profile, "credentials.encrypted"), "encrypted credentials");
  for (const name of companyPackageNames) {
    await mkdir(join(profile, "node_modules", name), { recursive: true });
    await writeFile(
      join(profile, "node_modules", name, "package.json"),
      JSON.stringify({
        name,
        version: "1.0.0",
        exports: { ".": "./host.mjs", "./client": "./client.mjs" },
      }),
    );
  }
  for (const name of companyPackageNames) {
    await writeFile(join(profile, "node_modules", name, "host.mjs"), "export function apply() {}");
    await writeFile(
      join(profile, "node_modules", name, "client.mjs"),
      "export function apply() {}",
    );
  }
  const initialModules = await fs.stat(join(profile, "node_modules"), {
    bigint: true,
  });
  const installation = new CompanyInstallation(profile, core);
  await installation.initialize(prepare);
  const boot = await installation.beginBoot();
  const proofs = async () =>
    Promise.all(
      companyPackageNames.map(async (name) => {
        const resolvedDir = join(
          process.platform === "win32" ? profile : (await installation.store.selected()).path,
          "node_modules",
          name,
        );
        const { version } = JSON.parse(await readFile(join(resolvedDir, "package.json")));
        return {
          name,
          resolvedDir,
          host: { kind: "active", stamp: { name, version } },
          client: { kind: "observed", stamp: { name, version } },
        };
      }),
    );
  assert.equal(await installation.confirmRuntime(await proofs()), true);
  const preserved = async () => {
    assert.equal(await readFile(join(profile, "sessions/old.jsonl"), "utf8"), "saved conversation");
    assert.equal(
      await readFile(join(profile, "credentials.encrypted"), "utf8"),
      "encrypted credentials",
    );
    assert.equal(
      await readFile(join(profile, "cordis.patch.yml"), "utf8"),
      "private user configuration",
    );
    assert.deepEqual(JSON.parse(await readFile(join(profile, "package.json"))).dsh, manifest.dsh);
  };
  const update = async (stage) => {
    const next = JSON.parse(await readFile(join(stage, "package.json")));
    for (const name of companyPackageNames) {
      next.dependencies[name] = "2.0.0";
      await writeFile(
        join(stage, "node_modules", name, "package.json"),
        JSON.stringify({
          name,
          version: "2.0.0",
          exports: { ".": "./host.mjs", "./client": "./client.mjs" },
        }),
      );
    }
    await writeFile(join(stage, "package.json"), JSON.stringify(next));
    await writeFile(join(stage, "pnpm-lock.yaml"), "new lock");
  };
  return {
    home,
    profile,
    installation,
    boot,
    proofs,
    preserved,
    update,
    initialModules,
  };
}

test("first mount enables only newly bundled dependencies and preserves disabled choices", async (t) => {
  const f = await fixture(t);
  const genui = "@changfenhuang/dsh-genui";
  await f.installation.prepare("five-packages", async (stage) => {
    await f.update(stage);
    const path = join(stage, "package.json");
    const next = JSON.parse(await readFile(path));
    next.dependencies[genui] = "1.0.0";
    await writeFile(path, JSON.stringify(next));
    await mkdir(join(stage, "node_modules", genui), { recursive: true });
    await writeFile(
      join(stage, "node_modules", genui, "package.json"),
      JSON.stringify({ name: genui, version: "1.0.0" }),
    );
  });
  await f.installation.beginBoot({ activateNewBundles: [...companyPackageNames, genui] });
  const profile = JSON.parse(await readFile(join(f.profile, "package.json")));
  assert.deepEqual(profile.dsh.profile.bundles, [...companyPackageNames.slice(0, 2), genui]);
});

async function damageSelectedGraph(installation) {
  const { path } = await installation.store.selected();
  await rm(join(path, "node_modules", companyPackageNames[0], "host.mjs"));
}

function windows(t) {
  const descriptor = Object.getOwnPropertyDescriptor(process, "platform");
  Object.defineProperty(process, "platform", {
    value: "win32",
    configurable: true,
  });
  t.after(() => Object.defineProperty(process, "platform", descriptor));
}

test("Windows offline repair keeps a valid inherited baseline receipt", async (t) => {
  windows(t);
  const f = await fixture(t);
  const directory = f.installation.store.baseline;
  await writeFile(join(directory, "node_modules/.modules.yaml"), "{}");
  const receipt = await readFile(join(directory, "baseline.json"));
  await writeFile(
    join(f.installation.directory, "repair.json"),
    JSON.stringify({
      schema: 1,
      coreHead: core,
      id: "baseline",
      store: f.home,
      hashes: Array(3).fill("a".repeat(64)),
      files: [],
      versions: Object.fromEntries(companyPackageNames.map((name) => [name, "1.0.0"])),
    }),
  );
  assert.equal(
    await f.installation.repairDamaged("unused", async () => assert.fail("intact baseline")),
    false,
  );
  assert.deepEqual(await readFile(join(directory, "baseline.json")), receipt);
  await f.preserved();
});

for (const damage of ["missing", "external-link"])
  test(`Windows restores a profile dependency from the verified snapshot without reinstalling (${damage})`, async (t) => {
    windows(t);
    const f = await fixture(t);
    const directory = f.installation.store.baseline;
    for (const root of [directory, f.profile]) {
      await writeFile(join(root, "node_modules/.modules.yaml"), "{}");
      await mkdir(join(root, "node_modules/host-dependency"));
      await writeFile(join(root, "node_modules/host-dependency/index.mjs"), "export default true;");
    }
    await writeFile(
      join(f.installation.directory, "repair.json"),
      JSON.stringify({
        schema: 1,
        coreHead: core,
        id: "baseline",
        store: f.home,
        hashes: Array(3).fill("a".repeat(64)),
        files: await installedRepairFiles(directory),
        versions: Object.fromEntries(companyPackageNames.map((name) => [name, "1.0.0"])),
      }),
    );
    await rm(join(f.profile, "node_modules/host-dependency"), {
      recursive: true,
    });
    const external = join(f.home, "external");
    await mkdir(external);
    await writeFile(join(external, "index.mjs"), "private external file");
    if (damage === "external-link")
      await fs.symlink(external, join(f.profile, "node_modules/host-dependency"), "junction");
    assert.equal(
      await f.installation.repairDamaged("unused", async () => assert.fail("intact snapshot")),
      true,
    );
    assert.equal((await f.installation.beginBoot()).id, "baseline");
    assert.equal(
      await readFile(join(f.profile, "node_modules/host-dependency/index.mjs"), "utf8"),
      "export default true;",
    );
    assert.equal(await f.installation.confirmRuntime(await f.proofs()), true);
    assert.equal(await f.installation.repairDamaged("unused"), false);
    assert.equal(await readFile(join(external, "index.mjs"), "utf8"), "private external file");
    await f.preserved();
  });

test("Windows starts and reopens the inherited profile using independent ordinary directories", async (t) => {
  windows(t);
  const f = await fixture(t);
  const modules = join(f.profile, "node_modules");
  assert.equal((await fs.lstat(modules)).isSymbolicLink(), false);
  assert.equal((await fs.stat(modules, { bigint: true })).ino, f.initialModules.ino);
  assert.notEqual(
    await fs.realpath(modules),
    await fs.realpath(join(f.installation.store.baseline, "node_modules")),
  );
  assert.equal(await f.installation.ownsModules(modules), true);
  assert.equal((await f.installation.verifiedMounted()).id, "baseline");
  assert.equal((await openCompanyInstallation(f.profile)).coreHead, core);
  assert.equal((await f.installation.beginBoot()).id, "baseline");
  assert.equal(await f.installation.confirmRuntime(await f.proofs()), true);
  assert.equal((await fs.stat(modules, { bigint: true })).ino, f.initialModules.ino);
  await f.preserved();
});

test("Windows reuses explicitly inherited preparation and preserves an edited source during replacement", async (t) => {
  windows(t);
  const inherited = await fixture(t, {
    prepare: async () => ({ inherited: true }),
  });
  assert.equal(
    (await fs.stat(join(inherited.profile, "node_modules"), { bigint: true })).ino,
    inherited.initialModules.ino,
  );
  const changed = await fixture(t, {
    prepare: async (stage) => {
      await writeFile(
        join(stage, "node_modules", companyPackageNames[0], "host.mjs"),
        "export const prepared = true;",
      );
    },
  });
  assert.notEqual(
    (await fs.stat(join(changed.profile, "node_modules"), { bigint: true })).ino,
    changed.initialModules.ino,
  );
  assert.equal(
    await readFile(
      join(changed.profile, "node_modules", companyPackageNames[0], "host.mjs"),
      "utf8",
    ),
    "export const prepared = true;",
  );
  const recoveries = (await readdir(changed.installation.directory)).filter((name) =>
    name.startsWith("mount-before-"),
  );
  assert.equal(recoveries.length, 1);
  assert.equal(
    await readFile(
      join(
        changed.installation.directory,
        recoveries[0],
        "node_modules",
        companyPackageNames[0],
        "host.mjs",
      ),
      "utf8",
    ),
    "export function apply() {}",
  );
});

test("Windows does not confirm a version loaded from its snapshot instead of the running profile", async (t) => {
  windows(t);
  const f = await fixture(t);
  const proofs = await f.proofs();
  for (const proof of proofs)
    proof.resolvedDir = join(f.installation.store.baseline, "node_modules", proof.name);
  assert.equal(await f.installation.confirmRuntime(proofs), false);
  assert.equal(await f.installation.confirmRuntime(await f.proofs()), true);
});

test("Windows rejects a replaced ordinary directory and restores the selected graph on boot", async (t) => {
  windows(t);
  const f = await fixture(t);
  const modules = join(f.profile, "node_modules");
  await fs.rename(modules, join(f.home, "original-node_modules"));
  await cp(join(f.installation.store.baseline, "node_modules"), modules, {
    recursive: true,
  });
  assert.equal(await f.installation.ownsModules(modules), false);
  assert.equal(await f.installation.verifiedMounted(), null);
  assert.equal(await f.installation.confirmRuntime(await f.proofs()), false);
  await assert.rejects(openCompanyInstallation(f.profile), /GEA_INSTALLATION_GRAPH_MISMATCH/);
  assert.equal((await f.installation.beginBoot()).id, "baseline");
  assert.equal(await f.installation.confirmRuntime(await f.proofs()), true);
  assert.equal(await f.installation.ownsModules(modules), true);
  await f.preserved();
});

test("Windows remounts the verified graph when a running directory entry has been lost", async (t) => {
  windows(t);
  const f = await fixture(t);
  const entry = join(f.profile, "node_modules", companyPackageNames[0], "host.mjs");
  await rm(entry);
  assert.equal((await f.installation.beginBoot()).id, "baseline");
  assert.equal(await readFile(entry, "utf8"), "export function apply() {}");
  assert.equal(await f.installation.confirmRuntime(await f.proofs()), true);
});

test("Windows rejects an unexpected link after recording an ordinary mounted directory", async (t) => {
  windows(t);
  const f = await fixture(t);
  const modules = join(f.profile, "node_modules");
  await rm(modules, { recursive: true });
  await fs.symlink(join(f.installation.store.baseline, "node_modules"), modules, "dir");
  assert.equal(await f.installation.ownsModules(modules), false);
  assert.equal(await f.installation.verifiedMounted(), null);
  await f.installation.beginBoot();
  assert.equal((await fs.lstat(modules)).isSymbolicLink(), false);
  assert.equal(await f.installation.confirmRuntime(await f.proofs()), true);
});

test("Windows refuses a snapshot whose module directory was replaced with an external link", async (t) => {
  windows(t);
  const f = await fixture(t);
  const modules = join(f.installation.store.baseline, "node_modules");
  const external = join(f.home, "external-snapshot");
  await fs.rename(modules, external);
  await fs.symlink(external, modules, "dir");
  assert.equal(await f.installation.verifiedMounted(), null);
  await assert.rejects(f.installation.beginBoot(), /GEA_INSTALLATION_RECOVERY_UNAVAILABLE/);
  assert.equal(
    await readFile(join(external, companyPackageNames[0], "host.mjs"), "utf8"),
    "export function apply() {}",
  );
});

test("Windows retains a registered historical link and refuses a link outside the installation store", async (t) => {
  windows(t);
  const f = await fixture(t);
  const modules = join(f.profile, "node_modules");
  const original = join(f.home, "original-node_modules");
  await fs.rename(modules, original);
  await fs.symlink(join(f.installation.store.baseline, "node_modules"), modules, "dir");
  await writeFile(
    join(f.profile, "gea/installation.json"),
    JSON.stringify({ schema: 1, coreHead: core, graphId: "baseline" }),
  );
  assert.equal(await f.installation.ownsModules(modules), true);
  assert.equal((await f.installation.verifiedMounted()).id, "baseline");
  assert.equal((await f.installation.beginBoot()).id, "baseline");
  assert.equal((await fs.lstat(modules)).isSymbolicLink(), true);
  assert.equal(await f.installation.confirmRuntime(await f.proofs()), true);
  await rm(modules);
  await fs.symlink(original, modules, "dir");
  assert.equal(await f.installation.ownsModules(modules), false);
  assert.equal(await f.installation.verifiedMounted(), null);
  await assert.rejects(f.installation.beginBoot(), /GEA_INSTALLATION_LINK_UNOWNED/);
  assert.equal(
    await readFile(join(original, companyPackageNames[0], "host.mjs"), "utf8"),
    "export function apply() {}",
  );
});

test("Windows switches and rolls back independent graphs without retaining owned module copies", async (t) => {
  windows(t);
  const f = await fixture(t);
  const modules = join(f.profile, "node_modules");
  await f.installation.prepare("windows-good", f.update);
  assert.equal((await f.installation.beginBoot()).id, "windows-good");
  assert.equal((await fs.lstat(modules)).isSymbolicLink(), false);
  assert.notEqual(
    await fs.realpath(modules),
    await fs.realpath(join((await f.installation.store.selected()).path, "node_modules")),
  );
  assert.equal(
    JSON.parse(await readFile(join(modules, companyPackageNames[0], "package.json"))).version,
    "2.0.0",
  );
  assert.equal(await f.installation.confirmRuntime(await f.proofs()), true);
  await f.installation.prepare("windows-trial", f.update);
  assert.equal((await f.installation.beginBoot()).id, "windows-trial");
  assert.equal((await f.installation.rollback("TRIAL_FAILED")).fallback, "windows-good");
  assert.equal((await f.installation.beginBoot()).id, "windows-good");
  assert.equal((await fs.lstat(modules)).isSymbolicLink(), false);
  assert.equal(await f.installation.confirmRuntime(await f.proofs()), true);
  assert.equal((await f.installation.verifiedMounted()).id, "windows-good");
  assert.equal(await readFile(join(f.profile, "pnpm-lock.yaml"), "utf8"), "new lock");
  for (const name of await readdir(f.installation.directory))
    if (name.startsWith("mount-before-"))
      await assert.rejects(fs.lstat(join(f.installation.directory, name, "node_modules")), {
        code: "ENOENT",
      });
  assert.equal(
    (await readdir(f.profile)).some((name) => name.startsWith(".node_modules-")),
    false,
  );
  await f.preserved();
});

test("Windows restores the original directory when metadata relocation is denied after replacement", async (t) => {
  windows(t);
  const f = await fixture(t);
  await f.installation.prepare("relocation-denied", f.update);
  const modules = join(f.profile, "node_modules");
  const before = await fs.stat(modules, { bigint: true });
  const read = fs.readFile;
  fs.readFile = async (path, ...args) => {
    if (path === join(modules, ".modules.yaml"))
      throw Object.assign(Error("relocation denied"), { code: "EPERM" });
    return read(path, ...args);
  };
  syncBuiltinESMExports();
  try {
    await assert.rejects(f.installation.beginBoot(), /relocation denied/);
  } finally {
    fs.readFile = read;
    syncBuiltinESMExports();
  }
  assert.equal((await fs.stat(modules, { bigint: true })).ino, before.ino);
  assert.equal(
    JSON.parse(await readFile(join(modules, companyPackageNames[0], "package.json"))).version,
    "1.0.0",
  );
  assert.equal(
    (await readdir(f.profile)).some((name) => name.startsWith(".node_modules-")),
    false,
  );
  await f.installation.rollback("RELOCATION_DENIED");
  assert.equal((await f.installation.beginBoot()).id, "baseline");
  assert.equal(await f.installation.confirmRuntime(await f.proofs()), true);
  await f.preserved();
});

for (const file of ["package.json", "pnpm-lock.yaml", "gea/installation.json"])
  test(`Windows restores the verified mount after a denied ${file} replacement`, async (t) => {
    windows(t);
    const f = await fixture(t);
    await f.installation.prepare("write-denied", f.update);
    const modules = join(f.profile, "node_modules");
    const snapshot = async () => ({
      inode: (await fs.stat(modules, { bigint: true })).ino,
      version: JSON.parse(await readFile(join(modules, companyPackageNames[0], "package.json")))
        .version,
      manifest: await readFile(join(f.profile, "package.json"), "utf8"),
      lock: await readFile(join(f.profile, "pnpm-lock.yaml"), "utf8"),
      marker: await readFile(join(f.profile, "gea/installation.json"), "utf8"),
    });
    const before = await snapshot();
    const rename = fs.rename;
    fs.rename = async (from, to) => {
      if (to === join(f.profile, file))
        throw Object.assign(Error("replacement denied"), { code: "EPERM" });
      return rename(from, to);
    };
    syncBuiltinESMExports();
    try {
      await assert.rejects(f.installation.beginBoot(), /replacement denied/);
    } finally {
      fs.rename = rename;
      syncBuiltinESMExports();
    }
    assert.deepEqual(await snapshot(), before);
    const restarted = new CompanyInstallation(f.profile, core);
    assert.equal((await restarted.beginBoot()).id, "baseline");
    assert.equal(await restarted.confirmRuntime(await f.proofs()), true);
    assert.deepEqual(await snapshot(), before);
    await f.preserved();
  });

test("Windows restores the mount without fresh writes when the disk fills before registration", async (t) => {
  windows(t);
  const f = await fixture(t);
  await f.installation.prepare("disk-full", f.update);
  const lock = join(f.profile, "pnpm-lock.yaml");
  await rm(lock);
  const modules = join(f.profile, "node_modules");
  const marker = join(f.profile, "gea/installation.json");
  const before = await readFile(marker);
  const entries = new Set(await readdir(f.installation.directory));
  const { rename, writeFile: write } = fs;
  let full = false;
  fs.rename = async (from, to) => {
    if (to === marker) {
      await write(join(modules, "untracked.txt"), "unrecognized content");
      full = true;
      throw Object.assign(Error("disk full"), { code: "ENOSPC" });
    }
    return rename(from, to);
  };
  fs.writeFile = async (...args) => {
    if (full) throw Object.assign(Error("disk still full"), { code: "ENOSPC" });
    return write(...args);
  };
  syncBuiltinESMExports();
  try {
    await assert.rejects(f.installation.beginBoot(), /disk full/);
  } finally {
    fs.rename = rename;
    fs.writeFile = write;
    syncBuiltinESMExports();
  }
  assert.equal((await fs.stat(modules, { bigint: true })).ino, f.initialModules.ino);
  await assert.rejects(fs.lstat(lock), { code: "ENOENT" });
  assert.deepEqual(await readFile(marker), before);
  const recovery = (await readdir(f.installation.directory)).find(
    (name) => name.startsWith("mount-before-") && !entries.has(name),
  );
  assert.ok(recovery);
  const backup = join(f.installation.directory, recovery);
  assert.deepEqual(await readFile(join(backup, "installation.json")), before);
  assert.equal(
    await readFile(join(backup, "candidate-node_modules/untracked.txt"), "utf8"),
    "unrecognized content",
  );
  assert.equal((await f.installation.beginBoot()).id, "baseline");
  assert.equal(await f.installation.confirmRuntime(await f.proofs()), true);
  await f.preserved();
});

test("company preparation leaves the running graph untouched and activation keeps the original user profile", async (t) => {
  const f = await fixture(t);
  await f.installation.prepare("new-version", f.update);
  assert.equal(
    JSON.parse(
      await readFile(join(f.profile, "node_modules", companyPackageNames[0], "package.json")),
    ).version,
    "1.0.0",
  );
  await assert.rejects(readFile(join(f.installation.store.baseline, "sessions/old.jsonl")), {
    code: "ENOENT",
  });
  assert.equal((await f.installation.beginBoot()).id, "new-version");
  assert.equal(
    JSON.parse(
      await readFile(join(f.profile, "node_modules", companyPackageNames[0], "package.json")),
    ).version,
    "2.0.0",
  );
  assert.equal(await f.installation.confirmRuntime(await f.proofs()), true);
  assert.equal((await openCompanyInstallation(f.profile)).coreHead, core);
  assert.equal((await f.installation.beginBoot()).id, "new-version");
  await f.preserved();
});

test("failed installation and an interrupted trial both retain a complete usable verified graph", async (t) => {
  const f = await fixture(t);
  await assert.rejects(
    f.installation.prepare("broken", async (stage) => {
      await f.update(stage);
      throw Error("INSTALL_FAILED");
    }),
    /INSTALL_FAILED/,
  );
  assert.equal((await f.installation.beginBoot()).id, "baseline");
  await f.installation.confirmRuntime(await f.proofs());
  assert.ok((await readdir(f.installation.store.root)).some((name) => name.startsWith("staging-")));
  await f.installation.prepare("bad-boot", f.update);
  assert.equal((await f.installation.beginBoot()).id, "bad-boot");
  assert.equal((await f.installation.beginBoot()).id, "baseline");
  const failure = JSON.parse(
    await readFile(join(f.installation.store.root, "boot-failures", "bad-boot.json")),
  );
  assert.equal(failure.diagnostic, "PREVIOUS_BOOT_INTERRUPTED");
  assert.equal(
    JSON.parse(
      await readFile(join(f.profile, "node_modules", companyPackageNames[0], "package.json")),
    ).version,
    "1.0.0",
  );
  await f.preserved();
});

test("managed and company preparation do not overlap before activation is verified", async (t) => {
  const f = await fixture(t);
  for (const [first, second, testFirst] of [
    ["test-fixture", "company-fixture", true],
    ["company-next", "test-next", false],
  ]) {
    await f.installation.prepare(first, f.update, undefined, {
      testPlugin: testFirst,
    });
    assert.equal(await f.installation.pendingTestPluginActivation(), testFirst ? first : null);
    await assert.rejects(
      f.installation.prepare(second, f.update, undefined, {
        testPlugin: !testFirst,
      }),
      /UPDATE_OPERATION_BLOCKED/,
    );
    assert.equal(await f.installation.activationState(first), "pending");
    assert.equal(await f.installation.activationState(second), "unavailable");
    assert.equal((await f.installation.beginBoot()).id, first);
    assert.equal(await f.installation.pendingTestPluginActivation(), null);
    assert.equal(await f.installation.hasTestPluginActivation(), testFirst);
    await assert.rejects(
      f.installation.prepare(second + "-trial", f.update, undefined, {
        testPlugin: !testFirst,
      }),
      /UPDATE_OPERATION_BLOCKED/,
    );
    assert.equal(await f.installation.confirmRuntime(await f.proofs()), true);
    assert.equal(await f.installation.hasTestPluginActivation(), false);
  }
  await f.preserved();
});

test("a candidate writer cannot prevent startup of the separate verified graph", async (t) => {
  const f = await fixture(t);
  let release;
  const waiting = new Promise((resolve) => {
    release = resolve;
  });
  let started;
  const ready = new Promise((resolve) => {
    started = resolve;
  });
  const preparation = f.installation.prepare("slow", async (stage, { registerProcess }) => {
    await registerProcess(process.pid);
    started();
    await waiting;
    await f.update(stage);
  });
  try {
    await ready;
    assert.equal((await f.installation.beginBoot()).id, "baseline");
    await f.preserved();
  } finally {
    release();
    await preparation;
  }
});

test("preparation takeover retains the active owner and recovery evidence", async (t) => {
  const f = await fixture(t);
  const store = f.installation.store;
  const path = join(store.root, "prepare.lock");
  await writeFile(path, "{}");
  assert.equal(await store.recoverPreparation(), "busy");
  await assert.rejects(f.installation.prepare("opaque", f.update), /PLUGIN_UPDATE_BUSY/);
  assert.equal(await readFile(path, "utf8"), "{}");
  assert.equal((await f.installation.beginBoot()).id, "baseline");
  const pid = execFileSync(process.execPath, ["-p", "process.pid"], {
    encoding: "utf8",
  }).trim();
  const abandoned = { pid: Number(pid), token: randomUUID(), purpose: "write" };
  await writeFile(path, JSON.stringify(abandoned));
  const deletionReached = Promise.withResolvers();
  let waiting = false;
  const resume = Promise.withResolvers();
  const originalRemove = fs.rm;
  fs.rm = async (file, ...args) => {
    if (file === path && !waiting) {
      waiting = true;
      deletionReached.resolve();
      await resume.promise;
    }
    return originalRemove(file, ...args);
  };
  syncBuiltinESMExports();
  const first = store.recoverPreparation();
  try {
    await Promise.race([deletionReached.promise, first]);
    assert.ok(waiting);
    assert.equal(await store.recoverPreparation(), "busy");
    assert.deepEqual(JSON.parse(await readFile(path)), abandoned);
  } finally {
    resume.resolve();
    fs.rm = originalRemove;
    syncBuiltinESMExports();
    await first;
  }
  await assert.rejects(readFile(path), { code: "ENOENT" });
  await f.preserved();
});

test("a process assigned the old owner's PID cannot keep an abandoned legacy lock", async (t) => {
  const f = await fixture(t);
  const store = f.installation.store;
  const path = join(store.root, "prepare.lock");
  const lock = { pid: process.pid, token: randomUUID(), purpose: "write" };
  await writeFile(path, JSON.stringify(lock));
  assert.equal(await store.recoverPreparation(), "busy");
  const original = new Date(Date.now() - 24 * 60 * 60 * 1000);
  await utimes(path, original, original);
  await f.installation.prepare("recover-reused-pid", f.update);
  assert.equal((await f.installation.beginBoot()).id, "recover-reused-pid");
  await f.preserved();
});

test("activation preserves a dependency change made after preparation", async (t) => {
  const f = await fixture(t);
  await f.installation.prepare("stale", f.update);
  const current = JSON.parse(await readFile(join(f.profile, "package.json")));
  current.dependencies["user-plugin"] = "3.0.0";
  await writeFile(join(f.profile, "package.json"), JSON.stringify(current));
  assert.equal((await f.installation.beginBoot()).id, "baseline");
  assert.equal(
    JSON.parse(await readFile(join(f.profile, "package.json"))).dependencies["user-plugin"],
    "3.0.0",
  );
  await f.preserved();
});

test("rollback retains installation edits made during an unconfirmed trial in recovery materials", async (t) => {
  const f = await fixture(t);
  await f.installation.prepare("trial-with-edit", f.update);
  await f.installation.beginBoot();
  const current = JSON.parse(await readFile(join(f.profile, "package.json")));
  current.dependencies["user-plugin"] = "3.0.0";
  const bytes = JSON.stringify(current);
  await writeFile(join(f.profile, "package.json"), bytes);
  await f.installation.rollback("GEA_TRIAL_STARTUP_TIMEOUT");
  assert.equal((await f.installation.beginBoot()).id, "baseline");
  const recoveries = (await readdir(f.installation.directory)).filter((name) =>
    name.startsWith("mount-before-"),
  );
  assert(
    (
      await Promise.all(
        recoveries.map((name) =>
          readFile(join(f.installation.directory, name, "package.json"), "utf8"),
        ),
      )
    ).includes(bytes),
  );
  await f.preserved();
});

test("boot rollback also fails a combined update receipt and preserves its original bytes", async (t) => {
  const f = await fixture(t);
  const id = "12345678-1234-1234-1234-123456789abc";
  const expected = companyPackageNames.map((name, index) => ({
    name,
    version: ["0.1.2", "0.6.3-company.2", "0.0.2"][index],
  }));
  const receipt = {
    schema: 1,
    id,
    phase: "verifying",
    desktopVersion: "0.2.0-rc.2.20261117.1",
    processIdentity: "previous-host",
    targets: expected.map((row) => ({
      ...row,
      sha256: "a".repeat(64),
      supportedCores: [{ head: core, version: "0.2.0-rc.2" }],
    })),
    expected,
  };
  await mkdir(join(f.profile, "gea/plugin-updates"), { recursive: true });
  const bytes = JSON.stringify(receipt);
  await writeFile(companyUpdatePath(f.profile), bytes);
  await f.installation.prepare("desktop-" + id, f.update);
  await f.installation.beginBoot();
  assert.equal((await f.installation.rollback("GEA_TRIAL_STARTUP_TIMEOUT")).changed, true);
  assert.equal((await readCompanyUpdate(f.profile)).phase, "failed");
  const backup = (await readdir(join(f.profile, "gea/plugin-updates"))).find((file) =>
    file.startsWith("company-update.json.before-boot-failure-"),
  );
  assert.equal(await readFile(join(f.profile, "gea/plugin-updates", backup), "utf8"), bytes);
  assert.equal((await f.installation.beginBoot()).id, "baseline");
  await f.preserved();
});

for (const multiple of [false, true])
  test(`boot rollback clears completed plugin proofs and preserves every prior receipt (${multiple ? "multiple" : "single"})`, async (t) => {
    const f = await fixture(t);
    const id = "12345678-1234-1234-1234-123456789abc";
    const directory = join(f.profile, "gea/plugin-updates/operations", id);
    await mkdir(directory, { recursive: true });
    await writeFile(join(f.profile, "gea/plugin-updates/latest.json"), JSON.stringify({ id }));
    const receipt = {
      schema: 2,
      id,
      installationId: id,
      stage: "completed",
      completionProof: { processIdentity: "verified-host" },
      ...(multiple
        ? {
            completionProofs: companyPackageNames.map(() => ({
              processIdentity: "verified-host",
            })),
            targets: companyPackageNames.map((packageName) => ({
              packageName,
              targetVersion: "2.0.0",
            })),
          }
        : { packageName: companyPackageNames[0], targetVersion: "2.0.0" }),
    };
    const original = JSON.stringify(receipt);
    const path = join(directory, "receipt.json");
    await writeFile(path, original);
    await f.installation.prepare(id, f.update);
    await f.installation.beginBoot();
    assert.equal((await f.installation.rollback("GEA_TRIAL_STARTUP_TIMEOUT")).changed, true);
    const failed = await readFile(path, "utf8");
    await f.installation.failOperation(id, "REPEATED_FAILURE");
    for (const bytes of [failed, await readFile(path, "utf8")]) {
      const record = JSON.parse(bytes);
      assert.equal(record.stage, "failed");
      assert.equal(record.completionProof, null);
      assert.equal(Object.hasOwn(record, "completionProofs"), false);
      assert.deepEqual(record.targets, receipt.targets);
      assert.equal(record.installationId, id);
    }
    const backups = await Promise.all(
      (await readdir(directory))
        .filter((name) => name.startsWith("receipt.before-boot-failure-"))
        .map((name) => readFile(join(directory, name), "utf8")),
    );
    assert.deepEqual(backups.sort(), [original, failed].sort());
    assert.equal((await f.installation.beginBoot()).id, "baseline");
    await f.preserved();
  });

for (const failure of [
  false,
  true,
  "partial",
  "interrupted-initialization",
  "interrupted-preparation",
  "new-desktop",
  "new-suite",
])
  test(`the shipped bootstrap retains the previous graph across bundled preparation and trial failure (${failure})`, async (t) => {
    const home = await mkdtemp(join(tmpdir(), "gea bootstrap installation "));
    t.after(() => rm(home, { recursive: true, force: true }));
    const profile = join(home, "profiles/desktop");
    const oldVersions = ["0.1.1", "0.6.3-company.1", "0.0.1"];
    const versions = ["0.1.2", "0.6.3-company.2", "0.0.2"];
    const packages = companyPackageNames.map((name, index) => ({
      name,
      version: versions[index],
      file: `company-${index}.tgz`,
      sha256: "b".repeat(64),
    }));
    await mkdir(profile, { recursive: true });
    await writeFile(join(home, "draft.json"), "keep draft");
    const manifest = {
      dependencies: Object.fromEntries(
        companyPackageNames.map((name, index) => [name, oldVersions[index]]),
      ),
      dsh: { profile: { bundles: companyPackageNames } },
      userSetting: "keep",
    };
    await writeFile(join(profile, "package.json"), JSON.stringify(manifest));
    for (const [index, name] of companyPackageNames.entries()) {
      await mkdir(join(profile, "node_modules", name), { recursive: true });
      await writeFile(
        join(profile, "node_modules", name, "package.json"),
        JSON.stringify({
          name,
          version: oldVersions[index],
          exports: { ".": "./host.mjs", "./client": "./client.mjs" },
        }),
      );
    }
    for (const name of companyPackageNames) {
      await writeFile(
        join(profile, "node_modules", name, "host.mjs"),
        "export function apply() {}",
      );
      await writeFile(
        join(profile, "node_modules", name, "client.mjs"),
        "export function apply() {}",
      );
    }
    let calls = 0;
    let shouldFail = failure === true;
    const options = {
      home,
      root: "unused",
      support: "unused",
      seed: "unused",
      manifest: { packages, core: { head: core } },
      install: async ({ profile: candidate, beforeInstall, complete }) => {
        await beforeInstall?.();
        calls++;
        assert.notEqual(candidate, profile);
        const current = JSON.parse(await readFile(join(candidate, "package.json")));
        for (const row of packages) {
          current.dependencies[row.name] = row.version;
          await writeFile(
            join(candidate, "node_modules", row.name, "host.mjs"),
            "export function apply() {}",
          );
          await writeFile(
            join(candidate, "node_modules", row.name, "package.json"),
            JSON.stringify({
              name: row.name,
              version: row.version,
              exports: { ".": "./host.mjs", "./client": "./client.mjs" },
            }),
          );
        }
        await writeFile(join(candidate, "package.json"), JSON.stringify(current));
        if (shouldFail) throw Error("PREPARATION_INTERRUPTED");
        await complete?.({ writeFileAtomic: writeFile });
      },
    };
    if (failure === "partial")
      await rm(join(profile, "node_modules", companyPackageNames[2], "host.mjs"));
    const installation = new CompanyInstallation(profile, core);
    await mkdir(join(profile, "gea"), { recursive: true });
    await writeFile(
      join(profile, "gea/installation.json"),
      JSON.stringify({ schema: 1, coreHead: core, graphId: "baseline" }),
    );
    if (failure === "interrupted-preparation") {
      await installation.initialize();
      const id = randomUUID();
      await mkdir(join(profile, "gea/plugin-updates"), { recursive: true });
      const previous = process.env.GEA_DESKTOP_VERSION;
      process.env.GEA_DESKTOP_VERSION = "0.2.0-rc.2.20261124.1";
      t.after(() => {
        if (previous === undefined) delete process.env.GEA_DESKTOP_VERSION;
        else process.env.GEA_DESKTOP_VERSION = previous;
      });
      await writeFile(
        companyUpdatePath(profile),
        JSON.stringify({
          schema: 1,
          id,
          phase: "prepared",
          desktopVersion: process.env.GEA_DESKTOP_VERSION,
          processIdentity: "old-desktop",
          expected: null,
          targets: packages.map(({ name, version }) => ({
            name,
            version,
            sha256: "b".repeat(64),
            supportedCores: [{ head: core, version: "0.2.0-rc.2" }],
          })),
        }),
      );
    }
    if (["interrupted-initialization", "interrupted-preparation"].includes(failure)) {
      const module = new URL("./company-installation.mjs", import.meta.url).href;
      execFileSync(process.execPath, [
        "--input-type=module",
        "-e",
        `import { CompanyInstallation } from ${JSON.stringify(module)};
           const installation = new CompanyInstallation(process.argv[1], process.argv[2]);
           const interrupt = async () => process.exit(0);
           if (process.argv[3] === "interrupted-preparation")
             await installation.prepare("interrupted", interrupt);
           else await installation.initialize(interrupt);`,
        profile,
        core,
        failure,
      ]);
      const lock = join(installation.store.root, "prepare.lock");
      assert.ok(JSON.parse(await readFile(lock)).pid > 0);
      assert.equal(await readFile(join(home, "draft.json"), "utf8"), "keep draft");
    }
    const successor = failure === "new-desktop" || failure === "new-suite";
    if (successor) options.desktopVersion = "0.2.0-rc.2.20261222.1";
    const boot = await prepareCompanyBoot(options);
    if (successor) {
      assert.equal(boot.trial, true);
      assert.equal(
        (await installation.rollback("GEA_TRIAL_USER_ROLLBACK", boot.graphId)).changed,
        true,
      );
      const restored = await prepareCompanyBoot(options);
      assert.equal(restored.graphId, "baseline");
      await installation.store.confirmBoot(restored.graphId);
      assert.equal((await prepareCompanyBoot(options)).graphId, "baseline");
      assert.equal(calls, 1);
      const failures = join(profile, "gea/plugin-updates/startup-failures");
      const [file] = await readdir(failures);
      const evidence = await readFile(join(failures, file));
      if (failure === "new-desktop") options.desktopVersion = "0.2.0-rc.2.20261224.1";
      else {
        packages[2].version = "0.0.3";
        packages[2].sha256 = "c".repeat(64);
      }
      const upgraded = await prepareCompanyBoot(options);
      assert.equal(upgraded.trial, true);
      assert.notEqual(upgraded.graphId, boot.graphId);
      assert.equal(calls, 2);
      assert.equal(
        await installation.confirmRuntime(
          packages.map(({ name, version }) => ({
            name,
            resolvedDir: join(profile, "node_modules", name),
            host: { kind: "active", stamp: { name, version } },
            client: { kind: "observed", stamp: { name, version } },
          })),
        ),
        true,
      );
      const cold = await prepareCompanyBoot(options);
      assert.equal(cold.graphId, upgraded.graphId);
      assert.equal(cold.trial, false);
      assert.equal(calls, 2);
      assert.deepEqual(await readFile(join(failures, file)), evidence);
      assert.equal(await readFile(join(home, "draft.json"), "utf8"), "keep draft");
      return;
    }
    if (failure === "interrupted-preparation") {
      const receipt = await readCompanyUpdate(profile);
      assert.match(boot.graphId, /^bundled-/);
      assert.equal(receipt.phase, "cancelled");
      assert.equal(calls, 1);
      assert.equal(await readFile(join(home, "draft.json"), "utf8"), "keep draft");
      return;
    }
    assert.equal(boot.trial, true);
    assert.equal(
      JSON.parse(
        await readFile(
          join(installation.store.baseline, "node_modules", companyPackageNames[2], "package.json"),
        ),
      ).version,
      failure === "partial" ? versions[2] : oldVersions[2],
    );
    const next = await prepareCompanyBoot(options);
    assert.equal(next.graphId, "baseline");
    assert.equal(calls, 1);
    assert.equal(
      JSON.parse(
        await readFile(join(profile, "node_modules", companyPackageNames[2], "package.json")),
      ).version,
      failure === "partial" ? versions[2] : oldVersions[2],
    );
    assert.equal(JSON.parse(await readFile(join(profile, "package.json"))).userSetting, "keep");
    assert.equal(await readFile(join(home, "draft.json"), "utf8"), "keep draft");
    if (failure !== "partial") {
      shouldFail = false;
      const retried = await prepareCompanyBoot({ ...options, retry: true });
      assert.equal(retried.trial, true);
      assert.notEqual(retried.graphId, boot.graphId);
      assert.equal(calls, 2);
      assert.equal(await readFile(join(home, "draft.json"), "utf8"), "keep draft");
    }
    await assert.rejects(readFile(join(installation.store.baseline, "draft.json")), {
      code: "ENOENT",
    });
  });

test("a fresh Core baseline retains the user dependency lock before offline preparation", async (t) => {
  const f = await fixture(t);
  const lock = await readFile(join(f.profile, "pnpm-lock.yaml"));
  const manifest = await readFile(join(f.profile, "package.json"));
  const next = new CompanyInstallation(f.profile, "b".repeat(40));
  await next.initialize(
    async (stage) => {
      assert.deepEqual(await readFile(join(stage, "pnpm-lock.yaml")), lock);
      await fs.cp(join(f.profile, "node_modules"), join(stage, "node_modules"), {
        recursive: true,
        dereference: true,
      });
      await writeFile(join(stage, "package.json"), manifest);
    },
    { inherit: false },
  );
  assert.deepEqual(await readFile(join(next.store.baseline, "pnpm-lock.yaml")), lock);
  assert.deepEqual(await readFile(join(f.profile, "pnpm-lock.yaml")), lock);
  await f.preserved();
});

test("a baseline mounted across Core upgrades completes the new Core marker", async (t) => {
  const f = await fixture(t);
  const next = new CompanyInstallation(f.profile, "b".repeat(40));
  await next.initialize();
  await rm(join(f.profile, "node_modules"), { recursive: true });
  await fs.symlink(
    join(next.store.baseline, "node_modules"),
    join(f.profile, "node_modules"),
    "dir",
  );
  await next.beginBoot();
  assert.equal((await openCompanyInstallation(f.profile)).coreHead, next.coreHead);
  await f.preserved();
});

test("verified mounted graph starts without updating metadata when the disk is full", async (t) => {
  const f = await fixture(t);
  await f.installation.store.beginBoot();
  const before = await readFile(join(f.installation.store.root, "selection.json"));
  const original = fs.open;
  fs.open = async (path, ...args) => {
    if (String(path).includes("selection.json.") && args[0] === "wx")
      throw Object.assign(Error("full disk"), { code: "ENOSPC" });
    return original(path, ...args);
  };
  syncBuiltinESMExports();
  try {
    const result = await prepareCompanyBoot({
      home: f.home,
      root: "unused",
      support: "unused",
      seed: "unused",
      manifest: {
        core: { head: core },
        packages: companyPackageNames.map((name) => ({
          name,
          version: "1.0.0",
        })),
      },
    });
    assert.equal(result.graphId, "baseline");
    assert.equal(result.trial, false);
    assert.deepEqual(await readFile(join(f.installation.store.root, "selection.json")), before);
    await f.preserved();
  } finally {
    fs.open = original;
    syncBuiltinESMExports();
  }
});

for (const recover of [false, true])
  test(`a verified mounted graph still rejects an incompatible data schema (${recover})`, async (t) => {
    const f = await fixture(t);
    const path = join(f.installation.store.root, "selection.json");
    const state = JSON.parse(await readFile(path));
    await writeFile(path, JSON.stringify({ ...state, dataSchema: 2 }));
    const before = await readFile(path);
    await assert.rejects(
      prepareCompanyBoot({
        home: f.home,
        root: "unused",
        support: "unused",
        seed: "unused",
        recover,
        manifest: {
          core: { head: core },
          packages: companyPackageNames.map((name) => ({
            name,
            version: "1.0.0",
          })),
        },
      }),
      /DATA_SCHEMA_INCOMPATIBLE/,
    );
    assert.deepEqual(await readFile(path), before);
    await f.preserved();
  });

test("metadata recovery refuses a live legacy writer on the mounted graph", async (t) => {
  const f = await fixture(t);
  await mkdir(join(f.profile, ".plugin-manager"), { recursive: true });
  await writeFile(
    join(f.profile, ".plugin-manager/run.json"),
    JSON.stringify({ pid: process.pid, grouped: false }),
  );
  await assert.rejects(
    prepareCompanyBoot({
      home: f.home,
      root: "unused",
      support: "unused",
      seed: "unused",
      manifest: { core: { head: core }, packages: [] },
    }),
    /GEA_REFRESH_PROFILE_BUSY/,
  );
  await f.preserved();
});

for (const recover of [false, true])
  test(`a new Core ignores an old accepted update and builds only its bundled graph (${recover})`, async (t) => {
    const f = await fixture(t);
    const before = JSON.parse(await readFile(join(f.profile, "package.json")));
    before.dependencies["user-plugin"] = "1.0.0";
    before.optionalDependencies = { "user-optional": "2.0.0" };
    before.devDependencies = { "user-dev": "3.0.0" };
    before.pnpm = { overrides: { "user-plugin>nested": "4.0.0" } };
    before.packageManager = "pnpm@11.7.0";
    await writeFile(join(f.profile, "package.json"), JSON.stringify(before));
    const updateId = randomUUID();
    const updates = join(f.profile, "gea/plugin-updates");
    await mkdir(join(updates, "operations", updateId), { recursive: true });
    const oldReceipt = JSON.stringify({
      id: updateId,
      stage: "accepted",
      processes: [],
    });
    await writeFile(join(updates, "latest.json"), JSON.stringify({ id: updateId }));
    await writeFile(join(updates, "operations", updateId, "receipt.json"), oldReceipt);
    const packages = companyPackageNames.map((name, index) => ({
      name,
      version: "2.0.0",
      file: `bundled-${index}.tgz`,
    }));
    await mkdir(join(f.home, "bundled-seed/store"), { recursive: true });
    await mkdir(join(f.home, "bundled-seed/metadata"), { recursive: true });
    let installs = 0;
    const result = await prepareCompanyBoot({
      home: f.home,
      root: "unused",
      support: "unused",
      seed: join(f.home, "bundled-seed"),
      recover,
      manifest: { core: { head: "b".repeat(40) }, packages },
      install: async ({ profile, offline, packages: archives, strictPeers }) => {
        installs++;
        assert.equal(offline, true);
        assert.notEqual(strictPeers, true);
        assert.deepEqual(
          archives,
          packages.map((row) => join(f.home, "bundled-seed/archives", row.file)),
        );
        await assert.rejects(
          readFile(join(profile, "node_modules", companyPackageNames[0], "package.json")),
          { code: "ENOENT" },
        );
        const manifest = JSON.parse(await readFile(join(profile, "package.json")));
        assert.equal(manifest.dependencies["user-plugin"], "1.0.0");
        assert.deepEqual(manifest.optionalDependencies, before.optionalDependencies);
        assert.deepEqual(manifest.devDependencies, before.devDependencies);
        assert.deepEqual(manifest.pnpm, before.pnpm);
        assert.equal(manifest.packageManager, before.packageManager);
        manifest.dependencies = {
          ...manifest.dependencies,
          ...Object.fromEntries(packages.map((row) => [row.name, row.version])),
        };
        await writeFile(join(profile, "package.json"), JSON.stringify(manifest));
        for (const row of packages) {
          const directory = join(profile, "node_modules", row.name);
          await mkdir(directory, { recursive: true });
          await writeFile(
            join(directory, "package.json"),
            JSON.stringify({
              ...row,
              exports: { ".": "./host.mjs", "./client": "./client.mjs" },
            }),
          );
          await writeFile(join(directory, "host.mjs"), "export function apply() {}");
          await writeFile(join(directory, "client.mjs"), "export function apply() {}");
        }
      },
    });
    assert.equal(result.coreHead, "b".repeat(40));
    assert.equal(result.graphId, "baseline");
    assert.equal(installs, 1);
    assert.equal(
      await readFile(join(updates, "operations", updateId, "receipt.json"), "utf8"),
      oldReceipt,
    );
    assert.equal((await openCompanyInstallation(f.profile)).coreHead, result.coreHead);
    await f.preserved();
  });

for (const desktopVersion of [
  "0.2.0-rc.2.20261123.1",
  "0.2.0-rc.2.20261124.1",
  "0.2.0-rc.2.20261125.1",
])
  test(`starting the target desktop retires a legacy prepared update without consuming cached packages (${desktopVersion})`, async (t) => {
    const f = await fixture(t);
    await mkdir(join(f.profile, "gea/plugin-updates"), { recursive: true });
    const receipt = {
      schema: 1,
      id: randomUUID(),
      phase: "prepared",
      desktopVersion: "0.2.0-rc.2.20261124.1",
      processIdentity: "previous-desktop",
      expected: null,
      targets: companyPackageNames.map((name, index) => ({
        name,
        version: ["0.1.5", "0.6.3-company.5", "0.0.5"][index],
        sha256: "a".repeat(64),
        supportedCores: [{ head: core, version: "0.2.0-rc.2" }],
      })),
    };
    const original = JSON.stringify(receipt);
    await writeFile(companyUpdatePath(f.profile), original);
    await prepareCompanyBoot({
      home: f.home,
      root: "unused",
      support: "unused",
      seed: "unused",
      desktopVersion,
      manifest: { core: { head: core }, packages: [] },
      install: async () => assert.fail("cached legacy packages must not be consumed"),
    });
    const retired = desktopVersion !== "0.2.0-rc.2.20261123.1";
    assert.equal((await readCompanyUpdate(f.profile)).phase, retired ? "cancelled" : "prepared");
    if (retired)
      assert.equal(
        await readFile(
          join(f.profile, "gea/plugin-updates", "company-update-" + receipt.id + ".json"),
          "utf8",
        ),
        original,
      );
    await f.preserved();
  });

test("bootstrap recovery starts the verified graph without activating a queued candidate", async (t) => {
  const f = await fixture(t);
  await f.installation.prepare("waiting", f.update);
  const result = await prepareCompanyBoot({
    home: f.home,
    root: "unused",
    support: "unused",
    seed: "unused",
    recover: true,
    manifest: {
      core: { head: core },
      packages: companyPackageNames.map((name) => ({ name, version: "1.0.0" })),
    },
    install: async () => assert.fail("recovery cannot prepare a new update"),
  });
  assert.equal(result.graphId, "baseline");
  assert.equal(result.trial, false);
  await f.preserved();
});

test("offline repair verification leaves online preparation free to queue an update", async (t) => {
  const f = await fixture(t);
  const { installation, profile, home } = f;
  const selected = await installation.store.selected();
  const archives = join(home, "desktop-company-cache", "archives");
  await mkdir(archives, { recursive: true });
  const dependencies = {};
  for (const [index, name] of companyPackageNames.entries()) {
    const archive = join(archives, `${index}.tgz`);
    await writeFile(archive, "");
    dependencies[name] = "file:" + archive;
  }
  for (const dir of [profile, selected.path]) {
    const path = join(dir, "package.json");
    const pkg = JSON.parse(await readFile(path));
    await writeFile(path, JSON.stringify({ ...pkg, dependencies }));
  }
  await writeFile(join(selected.path, "pnpm-workspace.yaml"), "{}");
  await writeFile(
    join(selected.path, "node_modules/.modules.yaml"),
    "storeDir: " + JSON.stringify(join(home, "v11")),
  );
  const started = Promise.withResolvers();
  const release = Promise.withResolvers();
  const verification = installation.verifyOfflineRepair(
    join(import.meta.dirname, ".."),
    async ({ stage, directory, expected }) => {
      await cp(join(directory, "package.json"), join(stage, "package.json"));
      await cp(join(directory, "node_modules"), join(stage, "node_modules"), {
        recursive: true,
      });
      started.resolve();
      await release.promise;
      return {
        hashes: expected,
        versions: Object.fromEntries(companyPackageNames.map((name) => [name, "1.0.0"])),
      };
    },
  );
  const candidate = randomUUID();
  try {
    await Promise.race([started.promise, verification]);
    assert.deepEqual((await installation.store.collectGarbage()).stagingRemoved, []);
    await installation.prepare(candidate, f.update);
  } finally {
    release.resolve();
    await verification;
  }
  assert.equal(await verification, null);
  assert.equal((await installation.store.status()).pending, candidate);
  await f.preserved();
});

for (const damage of [
  "selection",
  "pending",
  "lock-and-receipt",
  "transitive-file",
  "baseline-receipt",
  "windows-transitive-file",
])
  test(`offline repair preserves the verified fallback (${damage})`, async (t) => {
    if (damage.startsWith("windows-")) windows(t);
    const kind = damage.replace(/^windows-/, "");
    const f = await fixture(t);
    const { installation } = f;
    const { store } = installation;
    const baseline = kind === "baseline-receipt";
    const current = baseline ? "baseline" : randomUUID();
    if (!baseline) {
      await installation.prepare(current, f.update);
      assert.equal((await installation.beginBoot()).id, current);
      assert.ok(await installation.confirmRuntime(await f.proofs()));
      assert.ok((await store.collectGarbage(current)).removed.includes("baseline/node_modules"));
    }
    const selected = await store.selected();
    const modules = join(selected.path, "node_modules");
    const saved = join(f.home, "saved-modules");
    await writeFile(join(modules, ".modules.yaml"), "{}");
    await writeFile(join(modules, "host-dependency.mjs"), "export default true;");
    await cp(modules, saved, { recursive: true });
    const versions = Object.fromEntries(
      companyPackageNames.map((name) => [name, baseline ? "1.0.0" : "2.0.0"]),
    );
    const lockPath = join(selected.path, "pnpm-lock.yaml");
    const versionPath = join(selected.path, "version.json");
    await writeFile(join(selected.path, "pnpm-workspace.yaml"), "{}");
    const inputs = await Promise.all(
      ["package.json", "pnpm-lock.yaml", "pnpm-workspace.yaml"].map((name) =>
        readFile(join(selected.path, name)),
      ),
    );
    await writeFile(
      join(installation.directory, "repair.json"),
      JSON.stringify({
        schema: 1,
        coreHead: core,
        id: current,
        store: f.home,
        hashes: inputs.map((value) => createHash("sha256").update(value).digest("hex")),
        inputs: inputs.map((value) => value.toString("base64")),
        files: ["host-dependency.mjs"],
        versionReceipt: selected.receipt,
        versions,
      }),
    );
    const selection = join(store.root, "selection.json");
    const candidate = randomUUID();
    const pending = kind === "pending";
    if (pending) await installation.prepare(candidate, f.update);
    if (kind === "selection") await writeFile(selection, "{interrupted-selection");
    if (kind === "lock-and-receipt") {
      await rm(lockPath);
      await writeFile(versionPath, "{interrupted-version");
    }
    if (baseline) await rm(join(selected.path, "baseline.json"));
    if (kind === "transitive-file") await rm(join(modules, "host-dependency.mjs"));
    else if (["selection", "pending"].includes(kind)) await rm(modules, { recursive: true });

    assert.equal(
      await installation.repairDamaged("unused", async ({ directory, stage }) => {
        if (baseline) assert.fail("intact modules do not need to be rebuilt");
        await cp(join(directory, "package.json"), join(stage, "package.json"));
        await cp(saved, join(stage, "node_modules"), { recursive: true });
        return { versions };
      }),
      true,
    );
    assert.equal((await store.status()).pending ?? null, pending ? candidate : null);
    assert.equal((await store.status()).verified, current);
    if (damage.startsWith("windows-")) assert.equal(await installation.verifiedMounted(), null);
    assert.equal((await installation.beginBoot()).id, pending ? candidate : current);
    assert.equal((await installation.beginBoot()).id, current);
    if (baseline)
      assert.deepEqual(JSON.parse(await readFile(join(selected.path, "baseline.json"))), {
        schema: 1,
        coreHead: core,
      });
    assert.deepEqual(await readFile(lockPath), inputs[1]);
    assert.equal(
      await readFile(join(modules, "host-dependency.mjs"), "utf8"),
      "export default true;",
    );
    if (damage.startsWith("windows-")) {
      assert.equal(
        await readFile(join(f.profile, "node_modules/host-dependency.mjs"), "utf8"),
        "export default true;",
      );
      assert.equal(await installation.confirmRuntime(await f.proofs()), true);
    }
    if (kind === "selection") {
      const backup = (await readdir(store.root)).find((name) =>
        name.startsWith("selection.json.before-recovery-"),
      );
      assert.equal(await readFile(join(store.root, backup), "utf8"), "{interrupted-selection");
    }
    if (kind === "lock-and-receipt") {
      const backup = (await readdir(selected.path)).find((name) =>
        name.startsWith("version.json.before-recovery-"),
      );
      assert.equal(await readFile(join(selected.path, backup), "utf8"), "{interrupted-version");
    }
    await f.preserved();
  });

for (const broken of ["{interrupted-selection", "{}"])
  test(`a damaged selection recovers the current Core baseline and preserves the original record (${broken})`, async (t) => {
    const f = await fixture(t);
    const selection = join(f.installation.store.root, "selection.json");
    await writeFile(selection, broken);
    const result = await prepareCompanyBoot({
      home: f.home,
      root: "unused",
      support: "unused",
      seed: "unused",
      manifest: { core: { head: core }, packages: [] },
      install: async () => assert.fail("a usable baseline does not need installation"),
    });
    assert.equal(result.graphId, "baseline");
    const backups = (await readdir(f.installation.store.root)).filter((name) =>
      name.startsWith("selection.json.before-recovery-"),
    );
    assert.equal(backups.length, 1);
    assert.equal(await readFile(join(f.installation.store.root, backups[0]), "utf8"), broken);
    assert.equal((await openCompanyInstallation(f.profile)).coreHead, core);
    await f.preserved();
  });

for (const damage of ["corrupt", "missing"])
  test(`selection recovery preserves unindexed company graphs after the baseline is confirmed (${damage})`, async (t) => {
    const f = await fixture(t);
    const ids = [randomUUID(), randomUUID()];
    for (const id of ids) {
      await f.installation.prepare(id, f.update);
      await f.installation.beginBoot();
      await f.installation.confirmRuntime(await f.proofs());
    }
    const selection = join(f.installation.store.root, "selection.json");
    if (damage === "missing") await rm(selection);
    else await writeFile(selection, "{interrupted-selection");
    await prepareCompanyBoot({
      home: f.home,
      root: "unused",
      support: "unused",
      seed: "unused",
      manifest: {
        core: { head: core },
        packages: companyPackageNames.map((name) => ({
          name,
          version: "1.0.0",
        })),
      },
    });
    await f.installation.confirmRuntime(await f.proofs());
    const reopened = await openCompanyInstallation(f.profile);
    await reopened.collectGarbage();
    for (const id of ids)
      assert.equal(
        JSON.parse(await readFile(join(reopened.store.root, "versions", id, "version.json"))).id,
        id,
      );
    await f.preserved();
  });

test("a corrupt old update receipt does not hide a usable verified graph", async (t) => {
  const f = await fixture(t);
  const receipt = companyUpdatePath(f.profile);
  await mkdir(join(f.profile, "gea/plugin-updates"), { recursive: true });
  const damaged = "{old-receipt-write-interrupted";
  await writeFile(receipt, damaged);
  const result = await prepareCompanyBoot({
    home: f.home,
    root: "unused",
    support: "unused",
    seed: "unused",
    manifest: {
      core: { head: core },
      packages: companyPackageNames.map((name) => ({ name, version: "1.0.0" })),
    },
    install: async () => assert.fail("verified graph must remain usable"),
  });
  assert.equal(result.graphId, "baseline");
  assert.equal(result.trial, false);
  assert.equal(await readFile(receipt, "utf8"), damaged);
  await f.preserved();
});

test("an internal bootstrap fallback identifies a recovered launch", async (t) => {
  const f = await fixture(t);
  const record = join(f.profile, "gea/bootstrap");
  await mkdir(record, { recursive: true });
  const damaged = "{interrupted-bootstrap";
  await writeFile(join(record, "receipt.json"), damaged);
  const result = await prepareCompanyBoot({
    home: f.home,
    root: "unused",
    support: "unused",
    seed: "unused",
    manifest: { core: { head: core }, packages: [] },
  });
  assert.equal(result.graphId, "baseline");
  assert.equal(result.trial, false);
  assert.equal(result.recovered, true);
  assert.equal(await readFile(join(record, "receipt.json"), "utf8"), damaged);
  await f.preserved();
});

for (const pointer of ["valid", "corrupt", "missing", "missing-receipt"])
  test(`a live legacy worker remains blocked without a usable package run record (${pointer})`, async (t) => {
    const f = await fixture(t);
    const id = randomUUID();
    const updates = join(f.profile, "gea/plugin-updates");
    await mkdir(join(updates, "operations", id), { recursive: true });
    if (pointer !== "missing")
      await writeFile(
        join(updates, "latest.json"),
        pointer === "corrupt"
          ? "{"
          : JSON.stringify({
              id: pointer === "missing-receipt" ? randomUUID() : id,
            }),
      );
    await writeFile(
      join(updates, "operations", id, "receipt.json"),
      JSON.stringify({
        id,
        stage: "accepted",
        processes: [
          {
            pid: process.pid,
            grouped: process.platform !== "win32",
            sawAlive: true,
            startIdentity: "live-legacy-worker",
          },
        ],
      }),
    );
    const company = JSON.stringify({
      schema: 1,
      id: randomUUID(),
      phase: "installing",
      desktopVersion: "0.2.0-rc.2.20261124.1",
      processIdentity: "previous-desktop",
      expected: null,
      targets: companyPackageNames.map((name, index) => ({
        name,
        version: ["0.1.5", "0.6.3-company.5", "0.0.5"][index],
        sha256: "a".repeat(64),
        supportedCores: [{ head: core, version: "0.2.0-rc.2" }],
      })),
    });
    await writeFile(companyUpdatePath(f.profile), company);
    await assert.rejects(
      prepareCompanyBoot({
        home: f.home,
        root: "unused",
        support: "unused",
        seed: "unused",
        desktopVersion: "0.2.0-rc.2.20261125.1",
        manifest: { core: { head: core }, packages: [] },
      }),
      /GEA_REFRESH_PROFILE_BUSY/,
    );
    assert.equal(await readFile(companyUpdatePath(f.profile), "utf8"), company);
    await f.preserved();
  });

test("an interrupted mount marker is preserved and completed on the next boot", async (t) => {
  const f = await fixture(t);
  const marker = "{interrupted-mount";
  await writeFile(join(f.profile, "gea/installation.json"), marker);
  assert.equal((await f.installation.beginBoot()).id, "baseline");
  assert.equal((await openCompanyInstallation(f.profile)).coreHead, core);
  const backups = (await readdir(f.installation.directory)).filter((name) =>
    name.startsWith("mount-before-"),
  );
  assert.ok(
    (
      await Promise.all(
        backups.map((name) =>
          readFile(join(f.installation.directory, name, "installation.json"), "utf8").catch(
            () => null,
          ),
        ),
      )
    ).includes(marker),
  );
  await f.preserved();
});

test("company selection accepts legacy records and rejects malformed rollback provenance", async (t) => {
  const f = await fixture(t);
  const path = join(f.installation.store.root, "selection.json");
  const legacy = JSON.parse(await readFile(path, "utf8"));
  delete legacy.rollback;
  await writeFile(path, JSON.stringify(legacy));
  assert.deepEqual(await f.installation.store.status(), legacy);
  for (const rollback of [
    { operationId: "../other", diagnostic: "FAILED" },
    { operationId: "candidate", diagnostic: false },
    { operationId: "candidate", diagnostic: "" },
  ]) {
    await writeFile(path, JSON.stringify({ ...legacy, rollback }));
    await assert.rejects(f.installation.store.status(), /PLUGIN_SELECTION_INVALID/);
  }
  await writeFile(path, JSON.stringify(legacy));
});

for (const [damaged, contents] of [
  ["activation.json"],
  ["version.json"],
  ["node_modules/" + companyPackageNames[0] + "/host.mjs"],
  ["activation.json", "null"],
  ["version.json", "null"],
  ["package.json", "null"],
  ["node_modules/" + companyPackageNames[0] + "/package.json", "null"],
])
  test(`startup rejects a damaged queued candidate and ends its update (${damaged}, ${contents ?? "missing"})`, async (t) => {
    const f = await fixture(t);
    const id = randomUUID();
    await f.installation.prepare(id, f.update);
    const directory = join(f.profile, "gea/plugin-updates/operations", id);
    await mkdir(directory, { recursive: true });
    await writeFile(join(f.profile, "gea/plugin-updates/latest.json"), JSON.stringify({ id }));
    const receipt = {
      schema: 2,
      id,
      installationId: id,
      stage: "pending-restart",
    };
    await writeFile(join(directory, "receipt.json"), JSON.stringify(receipt));
    const damagedPath = join(f.installation.store.root, "versions", id, damaged);
    if (contents === undefined) await rm(damagedPath);
    else await writeFile(damagedPath, contents);
    const options = {
      home: f.home,
      root: "unused",
      support: "unused",
      seed: "unused",
      manifest: {
        core: { head: core },
        packages: companyPackageNames.map((name) => ({
          name,
          version: "1.0.0",
        })),
      },
      install: async () => assert.fail("the verified graph must remain usable"),
    };
    for (let attempt = 0; attempt < 2; attempt++) {
      assert.equal((await prepareCompanyBoot(options)).graphId, "baseline");
      assert.equal((await f.installation.store.status()).pending, null);
      assert.equal(await f.installation.activationState(id), "rolled-back");
      assert.equal(JSON.parse(await readFile(join(directory, "receipt.json"))).stage, "failed");
    }
    await f.installation.prepare("next-update", f.update);
    assert.equal(await f.installation.activationState("next-update"), "pending");
    await f.preserved();
  });

for (const previousUsable of [true, false])
  test(`startup recovers a damaged verified graph through a compatible ${previousUsable ? "previous version" : "baseline"} without confirming it`, async (t) => {
    const f = await fixture(t);
    await f.installation.prepare("older", f.update);
    await f.installation.beginBoot();
    await f.installation.confirmRuntime(await f.proofs());
    await f.installation.prepare("damaged-active", f.update);
    await f.installation.beginBoot();
    await f.installation.confirmRuntime(await f.proofs());
    if (!previousUsable) {
      const path = join(f.installation.store.root, "versions/older/version.json");
      const receipt = JSON.parse(await readFile(path));
      await writeFile(path, JSON.stringify({ ...receipt, dataSchema: 999 }));
    }
    await damageSelectedGraph(f.installation);
    const before = await readFile(join(f.installation.store.root, "selection.json"), "utf8");
    const boot = await prepareCompanyBoot({
      home: f.home,
      root: "unused",
      support: "unused",
      seed: "unused",
      manifest: {
        core: { head: core },
        packages: companyPackageNames.map((name) => ({
          name,
          version: "1.0.0",
        })),
      },
      install: async () => assert.fail("recovery must reuse an existing compatible graph"),
    });
    assert.equal(boot.graphId, previousUsable ? "older" : "baseline");
    assert.equal(boot.trial, true);
    assert.notEqual((await f.installation.store.status()).verified, boot.graphId);
    const archives = (await readdir(f.installation.store.root)).filter((name) =>
      name.includes("before-recovery-"),
    );
    assert.ok(
      (
        await Promise.all(
          archives.map((name) => readFile(join(f.installation.store.root, name), "utf8")),
        )
      ).includes(before),
    );
    assert.equal(await f.installation.confirmRuntime(await f.proofs()), true);
    assert.equal((await f.installation.store.status()).verified, boot.graphId);
    await f.preserved();
  });

test("recovery does not resurrect a rejected trial after the fallback was confirmed", async (t) => {
  const f = await fixture(t);
  await f.installation.prepare("rejected-trial", f.update);
  await f.installation.beginBoot();
  await f.installation.rollback("GEA_TRIAL_PAGE_FAILED");
  await f.installation.beginBoot();
  await f.installation.confirmRuntime(await f.proofs());
  await damageSelectedGraph(f.installation);
  await assert.rejects(
    prepareCompanyBoot({
      home: f.home,
      root: "unused",
      support: "unused",
      seed: "unused",
      manifest: {
        core: { head: core },
        packages: companyPackageNames.map((name) => ({
          name,
          version: "1.0.0",
        })),
      },
      install: async () => assert.fail("a rejected graph must stay rejected"),
    }),
    /GEA_INSTALLATION_RECOVERY_UNAVAILABLE/,
  );
});

for (const desktopVersion of [
  "0.2.0-rc.2.20261123.1",
  "0.2.0-rc.2.20261124.1",
  "0.2.0-rc.2.20261125.1",
])
  test(`a mounted target or successor releases an interrupted legacy install while an older desktop retains it (${desktopVersion})`, async (t) => {
    const f = await fixture(t);
    await mkdir(join(f.profile, "gea/plugin-updates"), { recursive: true });
    const receipt = {
      schema: 1,
      id: randomUUID(),
      phase: "installing",
      desktopVersion: "0.2.0-rc.2.20261124.1",
      processIdentity: "exited-desktop",
      expected: null,
      targets: companyPackageNames.map((name, index) => ({
        name,
        version: ["0.1.5", "0.6.3-company.5", "0.0.5"][index],
        sha256: "a".repeat(64),
        supportedCores: [{ head: core, version: "0.2.0-rc.2" }],
      })),
    };
    const original = JSON.stringify(receipt);
    await writeFile(companyUpdatePath(f.profile), original);
    const archive = join(f.profile, "gea/plugin-updates", "company-update-" + receipt.id + ".json");
    const interruptedArchive = desktopVersion === receipt.desktopVersion;
    if (interruptedArchive) await writeFile(archive, "{interrupted archive");
    const trial = desktopVersion === "0.2.0-rc.2.20261125.1";
    if (trial) await f.installation.prepare("company-successor-trial", f.update);
    const options = {
      home: f.home,
      root: "unused",
      support: "unused",
      seed: "unused",
      desktopVersion,
      manifest: { core: { head: core }, packages: [] },
      install: async () => assert.fail("interrupted cached packages must not be consumed"),
    };
    for (let attempt = 0; attempt < 2; attempt++) {
      const boot = await prepareCompanyBoot(options);
      assert.equal(boot.graphId, trial && attempt === 0 ? "company-successor-trial" : "baseline");
      assert.equal(boot.trial, trial && attempt === 0);
      const current = await readCompanyUpdate(f.profile);
      const retired = desktopVersion !== "0.2.0-rc.2.20261123.1";
      assert.equal(current.phase, retired ? "cancelled" : "installing");
      assert.equal(companyUpdateActive(current), !retired);
      if (retired) {
        assert.equal(current.diagnostic, "PREVIOUS_INSTALLATION_INTERRUPTED");
        if (interruptedArchive) {
          assert.equal(await readFile(archive, "utf8"), "{interrupted archive");
          const retained = await Promise.all(
            (await readdir(join(f.profile, "gea/plugin-updates")))
              .filter((file) =>
                file.startsWith("company-update-" + receipt.id + ".json.before-recovery-"),
              )
              .map((file) => readFile(join(f.profile, "gea/plugin-updates", file), "utf8")),
          );
          assert.ok(retained.includes(original));
        } else assert.equal(await readFile(archive, "utf8"), original);
      } else assert.equal(await readFile(companyUpdatePath(f.profile), "utf8"), original);
    }
    await f.preserved();
  });

test("an installed profile's explicit disabled company bundle preserves its baseline startup mode", async (t) => {
  const f = await fixture(t);
  const head = "b".repeat(40);
  const installation = new CompanyInstallation(f.profile, head);
  await installation.initialize();
  await installation.beginBoot();
  await mkdir(join(f.profile, "gea/bootstrap"), { recursive: true });
  await writeFile(
    join(f.profile, "gea/bootstrap/receipt.json"),
    JSON.stringify({ status: "installed" }),
  );
  const boot = await prepareCompanyBoot({
    home: f.home,
    root: "unused",
    support: "unused",
    seed: "unused",
    manifest: {
      core: { head },
      packages: companyPackageNames.map((name) => ({ name, version: "1.0.0" })),
    },
    install: async () => assert.fail("the disabled bundle is intentional"),
  });
  assert.equal(boot.graphId, "baseline");
  assert.equal(boot.trial, false);
  assert.notEqual((await installation.store.status()).verified, "baseline");
  await f.preserved();
});

test("a transient candidate read failure preserves the queued update and starts the verified graph", async (t) => {
  const f = await fixture(t);
  await f.installation.prepare("temporarily-busy", f.update);
  const activation = join(
    f.installation.store.root,
    "versions",
    "temporarily-busy",
    "activation.json",
  );
  const originalRead = fs.readFile;
  fs.readFile = async (path, ...args) => {
    if (path === activation)
      throw Object.assign(Error("access temporarily blocked"), {
        code: "EACCES",
      });
    return originalRead(path, ...args);
  };
  syncBuiltinESMExports();
  try {
    const boot = await prepareCompanyBoot({
      home: f.home,
      root: "unused",
      support: "unused",
      seed: "unused",
      manifest: {
        core: { head: core },
        packages: companyPackageNames.map((name) => ({
          name,
          version: "1.0.0",
        })),
      },
      install: async () => assert.fail("a read failure must not run installation"),
    });
    assert.equal(boot.graphId, "baseline");
    assert.equal(await f.installation.activationState("temporarily-busy"), "pending");
  } finally {
    fs.readFile = originalRead;
    syncBuiltinESMExports();
  }
});

test("recovering a damaged active version closes its receipt without replacing a newer operation", async (t) => {
  const f = await fixture(t);
  const id = randomUUID(),
    latestId = randomUUID();
  await f.installation.prepare(id, f.update);
  await f.installation.beginBoot();
  await f.installation.confirmRuntime(await f.proofs());
  const directory = join(f.profile, "gea/plugin-updates/operations", id);
  await mkdir(directory, { recursive: true });
  const receipt = {
    schema: 2,
    id,
    installationId: id,
    stage: "completed",
    completionProof: {},
  };
  await writeFile(join(directory, "receipt.json"), JSON.stringify(receipt));
  const latest = JSON.stringify({ id: latestId });
  await writeFile(join(f.profile, "gea/plugin-updates/latest.json"), latest);
  await damageSelectedGraph(f.installation);
  const boot = await prepareCompanyBoot({
    home: f.home,
    root: "unused",
    support: "unused",
    seed: "unused",
    manifest: {
      core: { head: core },
      packages: companyPackageNames.map((name) => ({ name, version: "1.0.0" })),
    },
    install: async () => assert.fail("fallback uses the existing baseline"),
  });
  assert.equal(boot.graphId, "baseline");
  assert.equal(JSON.parse(await readFile(join(directory, "receipt.json"))).stage, "failed");
  assert.equal(await readFile(join(f.profile, "gea/plugin-updates/latest.json"), "utf8"), latest);
});

test("null Core records fail with recognized damage diagnostics", async (t) => {
  const f = await fixture(t);
  await writeFile(join(f.installation.store.baseline, "core-layout.json"), "null");
  await assert.rejects(readCoreLayout(f.installation.store.baseline), /CORE_LAYOUT_INVALID/);
  const id = "a".repeat(64);
  const directory = join(f.installation.store.root, "cores", id);
  await mkdir(directory, { recursive: true });
  await writeFile(join(directory, "core.json"), "null");
  await assert.rejects(readCachedCore(f.installation.store.root, id), /CORE_CACHE_INVALID/);
});

test("Windows offline repair keeps ordinary modules and reads the populated store without changing it", async (t) => {
  const require = createRequire(import.meta.url);
  const home = await fs.realpath(await mkdtemp(join(tmpdir(), "gea-repair-")));
  t.after(() => rm(home, { recursive: true, force: true }));
  const profile = join(home, "profiles/desktop");
  const root = join(home, "app/core");
  const modules = join(root, "dsh/node_modules");
  const archives = join(home, "desktop-company-cache/archives");
  const stage = join(home, "repair-stage");
  const store = join(profile, ".pnpm-store");
  const pnpm = join(dirname(require.resolve("pnpm")), "bin/pnpm.mjs");
  for (const path of [
    profile,
    modules,
    archives,
    stage,
    join(home, "app/runtime/primary-runtime/dependencies"),
  ])
    await mkdir(path, { recursive: true });
  await fs.symlink(dirname(require.resolve("yaml/package.json")), join(modules, "yaml"), "dir");
  await fs.symlink(
    dirname(dirname(pnpm)),
    join(home, "app/runtime/primary-runtime/dependencies/pnpm"),
    "dir",
  );
  const operations = join(modules, "@deepseek-ai/dsh-plugin-manager");
  await mkdir(operations, { recursive: true });
  await writeFile(
    join(operations, "package.json"),
    JSON.stringify({
      type: "module",
      exports: { "./operations": "./operations.mjs" },
    }),
  );
  await writeFile(
    join(operations, "operations.mjs"),
    `import {spawnSync} from "node:child_process";
export async function runProfilePnpm(context,args,options) {
  const child = spawnSync(options.command,[...options.args,...args],{
    cwd:context.cwd,env:{...process.env,...options.env},encoding:"utf8",timeout:30000
  });
  if(child.status !== 0) throw Error(child.stdout + child.stderr);
  return {exitCode:child.status,timedOut:false};
}
`,
  );
  const dependencies = {};
  for (const [index, name] of companyPackageNames.entries()) {
    const source = join(home, "source-" + index);
    await mkdir(join(source, "package"), { recursive: true });
    await writeFile(
      join(source, "package/package.json"),
      JSON.stringify({
        name,
        version: "1.0.0",
        exports: { ".": "./host.mjs", "./client": "./client.mjs" },
      }),
    );
    await writeFile(join(source, "package/host.mjs"), "export function apply() {}");
    await writeFile(join(source, "package/client.mjs"), "export function apply() {}");
    const archive = join(archives, "company-" + index + ".tgz");
    execFileSync("tar", ["-czf", archive, "-C", source, "package"]);
    dependencies[name] = "file:" + archive.replaceAll("\\", "/");
  }
  await writeFile(join(profile, "package.json"), JSON.stringify({ dependencies }));
  await writeFile(join(profile, "pnpm-workspace.yaml"), "packages: []\n");
  execFileSync(
    process.execPath,
    [
      pnpm,
      "install",
      "--offline",
      "--ignore-scripts",
      "--config.node-linker=hoisted",
      "--store-dir=" + store,
    ],
    { cwd: profile, stdio: "pipe", timeout: 30000 },
  );
  const cache = join(store, "v11");
  const index = await readFile(join(cache, "index.db"));
  const platform = Object.getOwnPropertyDescriptor(process, "platform");
  Object.defineProperty(process, "platform", {
    value: "win32",
    configurable: true,
  });
  t.after(() => Object.defineProperty(process, "platform", platform));
  const result = await installCompanyRepair({
    root,
    profile,
    directory: profile,
    stage,
    store: cache,
    nodeLinker: "hoisted",
  });
  const YAML = require("yaml");
  const metadata = YAML.parse(await readFile(join(stage, "node_modules/.modules.yaml"), "utf8"));
  assert.equal(metadata.nodeLinker, "hoisted");
  assert.equal(metadata.storeDir, await fs.realpath(cache));
  await assert.rejects(fs.lstat(join(stage, "repair-store")), {
    code: "ENOENT",
  });
  assert.deepEqual(await readFile(join(cache, "index.db")), index);
  assert.equal(
    (
      await readdir(join(stage, "node_modules"), {
        recursive: true,
        withFileTypes: true,
      })
    ).some((entry) => entry.isSymbolicLink()),
    false,
  );
  assert.deepEqual(
    result.versions,
    Object.fromEntries(companyPackageNames.map((name) => [name, "1.0.0"])),
  );
  const installation = new CompanyInstallation(profile, core);
  await installation.initialize();
  await installation.beginBoot();
  const proofs = companyPackageNames.map((name) => ({
    name,
    resolvedDir: join(profile, "node_modules", name),
    host: { kind: "active", stamp: { name, version: "1.0.0" } },
    client: { kind: "observed", stamp: { name, version: "1.0.0" } },
  }));
  assert.equal(await installation.confirmRuntime(proofs), true);
  assert.equal((await installation.verifyOfflineRepair(root)).nodeLinker, "hoisted");
  await rm(join(installation.store.baseline, "node_modules/.modules.yaml"));
  assert.equal(await installation.repairDamaged(root), true);
  await installation.beginBoot();
  assert.equal(await installation.confirmRuntime(proofs), true);
  assert.equal(
    YAML.parse(await readFile(join(profile, "node_modules/.modules.yaml"), "utf8")).nodeLinker,
    "hoisted",
  );
  assert.deepEqual(await readFile(join(cache, "index.db")), index);
  const redirected = join(home, "redirected-files");
  await fs.rename(join(cache, "files"), redirected);
  await fs.symlink(redirected, join(cache, "files"), "junction");
  const rejected = join(home, "rejected-stage");
  await mkdir(rejected);
  await assert.rejects(
    installCompanyRepair({
      root,
      profile,
      directory: profile,
      stage: rejected,
      store: cache,
      nodeLinker: "hoisted",
    }),
    /GEA_SEED_STORE_UNSAFE_PATH/,
  );
  await assert.rejects(fs.lstat(join(rejected, "repair-store")), { code: "ENOENT" });
});
