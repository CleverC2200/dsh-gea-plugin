import { applyCompanyUpdate } from "./company-update.mjs";
import { createHash, randomUUID } from "node:crypto";
import {
  cp,
  mkdir,
  readFile,
  writeFile,
  lstat,
  rm,
  mkdtemp,
  readdir,
  copyFile,
  rename,
  symlink,
  realpath,
  stat,
  link,
} from "node:fs/promises";
import { constants, existsSync } from "node:fs";
import { createRequire } from "node:module";
import { basename, delimiter, isAbsolute, join, relative } from "node:path";
import { pathToFileURL } from "node:url";
import {
  refreshBundledCompanySuite,
  assertCompletedGeaRefresh,
  assertProfileIdle,
  assertProfileWritersStopped,
  planBundledCompanyRefresh,
} from "./company-gea-refresh.mjs";
import { saveTrialFailure } from "./company-startup.mjs";
import { CompanyInstallation } from "./company-installation.mjs";
import { companyPnpmNetworkArguments } from "./company-pnpm.mjs";
import { writePluginStoreJson } from "./plugin-store.mjs";
import { companyUpdatePath, readCompanyUpdate } from "./company-update.mjs";
import {
  prepareCompanyArchives,
  repointCompanyArchives,
  companyPackageNames,
  relocateCompanyLock,
  linkCompanySeedFiles,
} from "./company-archives.mjs";
import { cleanupLegacyGea } from "./legacy-gea-cleanup.mjs";
import { migrateCompanyHome } from "./company-home-migration.mjs";
import * as companyWorkspace from "./company-workspace.mjs";
import { ciCores } from "../scripts/ci-core-policy.mjs";
import { gte, valid } from "semver";
import approvals from "./core-refresh-approvals.json" with { type: "json" };

const memory = "@cleverc2200/dsh-personal-memory";
const legacyProfileSnapshot = "before-legacy-package.json";
const genui = "@changfenhuang/dsh-genui";
const names = [...companyPackageNames, genui, memory];
const json = async (path) => JSON.parse(await readFile(path, "utf8"));
const digest = (bytes) => createHash("sha256").update(bytes).digest("hex");
const recoveringInstallation = (receipt) =>
  receipt?.status === "installing" ||
  receipt?.recovery === "offline-dependency" ||
  receipt?.recovery === "installation-timeout";
const desktopCore = ciCores("required")[0];
const registeredCores = await json(new URL("../scripts/supported-cores.json", import.meta.url));
const desktopCoreHeads = new Set(
  registeredCores.filter((core) => core.version === desktopCore.version).map((core) => core.head),
);
const desktopCoreVersion = desktopCore.version;

const { desktopRefresh } = await json(new URL("../scripts/ci-core-policy.json", import.meta.url));
const approvedRefresh = approvals.find(
  (row) =>
    row.head === desktopCore.head &&
    row.version === desktopCoreVersion &&
    row.scope === desktopRefresh?.scope,
);
const artifactsDigest = (core) =>
  digest(JSON.stringify(core.artifacts.map(({ path, sha256 }) => [path, sha256]).sort()));

function admittedRefresh(previous, core) {
  if (desktopCoreVersion.startsWith("0.2."))
    return (
      previous.version === desktopCoreVersion &&
      desktopCoreHeads.has(previous.head) &&
      desktopCoreHeads.has(core.head)
    );
  if (
    !approvedRefresh ||
    core.head !== desktopCore.head ||
    artifactsDigest(core) !== desktopRefresh.artifactsSha256 ||
    JSON.stringify(desktopRefresh.receipts) !==
      JSON.stringify(approvedRefresh.predecessors.map((row) => row.receiptSha256))
  )
    return false;
  const before = artifactsDigest(previous);
  if (previous.version !== desktopCoreVersion) {
    const signed = approvedRefresh.signedPredecessors;
    return (
      process.platform === "win32" &&
      ["windows-isolated", "windows-candidate"].includes(approvedRefresh.scope) &&
      signed?.some(
        (row) =>
          row.coreVersion === previous.version &&
          row.head === previous.head &&
          row.artifactsSha256 === before,
      ) &&
      JSON.stringify(desktopRefresh.signedInstallers) ===
        JSON.stringify(signed.map((row) => row.installerSha256))
    );
  }
  if (previous.head === core.head && before === desktopRefresh.artifactsSha256) return true;
  return approvedRefresh.predecessors.some(
    (row) => previous.head === row.head && before === row.artifactsSha256,
  );
}

function validCoreArtifacts(artifacts) {
  return (
    Array.isArray(artifacts) &&
    artifacts.length > 0 &&
    artifacts.every(
      (row) =>
        typeof row?.path === "string" &&
        !isAbsolute(row.path) &&
        row.path.split(/[\\/]/).every((part) => part && part !== "." && part !== "..") &&
        /^[a-f0-9]{64}$/.test(row.sha256),
    ) &&
    new Set(artifacts.map((row) => row.path)).size === artifacts.length
  );
}

export function planCompanyCoreRefresh(updates, core, source) {
  const crossing =
    approvedRefresh?.scope === "windows-candidate" &&
    updates?.core?.version !== undefined &&
    updates.core.version !== desktopCoreVersion;
  if (crossing && !companyWorkspace.isCompanySourceUpgrade(updates.source, source))
    throw Error("GEA_CORE_REFRESH_REJECTED");
  if (updates === undefined) {
    if (source === undefined) return undefined;
    updates = { source, core };
  } else if (updates.source === undefined && source !== undefined) {
    updates = { ...updates, source };
  }
  const previous = updates?.core;
  if (
    !previous ||
    !core ||
    [previous, core].some((proof) =>
      Object.keys(proof).some(
        (key) => !["kind", "root", "head", "version", "artifacts"].includes(key),
      ),
    ) ||
    previous.kind !== "desktop" ||
    core.kind !== "desktop" ||
    core.version !== desktopCoreVersion ||
    typeof previous.root !== "string" ||
    !isAbsolute(previous.root) ||
    typeof core.root !== "string" ||
    !isAbsolute(core.root) ||
    !validCoreArtifacts(previous.artifacts) ||
    !validCoreArtifacts(core.artifacts) ||
    !admittedRefresh(previous, core) ||
    JSON.stringify(previous.artifacts.map((row) => row.path).sort()) !==
      JSON.stringify(core.artifacts.map((row) => row.path).sort())
  )
    throw Error("GEA_CORE_REFRESH_REJECTED");
  for (const [key, maximum] of [
    ["checkTimeoutMs", 120000],
    ["pollIntervalMs", 30000],
  ])
    if (
      updates[key] !== undefined &&
      (!Number.isSafeInteger(updates[key]) || updates[key] < 1000 || updates[key] > maximum)
    )
      throw Error("GEA_CORE_REFRESH_REJECTED");
  return {
    ...updates,
    ...(crossing ? { source } : {}),
    core,
    checkTimeoutMs: updates.checkTimeoutMs ?? 60000,
    pollIntervalMs: updates.pollIntervalMs ?? 2000,
  };
}

async function verifyCompanyCore(root, core) {
  const app = await json(join(root, "package.json"));
  const runtime = await json(join(root, "dsh/package.json"));
  if (
    core?.head !== desktopCore.head ||
    core.version !== desktopCoreVersion ||
    !validCoreArtifacts(core.artifacts) ||
    app.dshBuildCommit !== core.head ||
    runtime.name !== "@deepseek-ai/dsh-desktop-runtime" ||
    runtime.version !== core.version ||
    app.dshBuildDirty !== false
  )
    throw Error("GEA_SEED_CORE_MISMATCH");
  for (const artifact of core.artifacts)
    if (digest(await readFile(join(root, artifact.path))) !== artifact.sha256)
      throw Error("GEA_SEED_CORE_CHANGED");
  return { ...core, root, kind: "desktop" };
}

function workspaceUpdates(updates, core) {
  if (desktopCoreVersion.startsWith("0.2."))
    return updates && !updates.core ? { ...updates, core } : updates;
  if (updates === undefined) return undefined;
  if (!updates || typeof updates !== "object" || Array.isArray(updates))
    throw Error("GEA_CORE_REFRESH_REJECTED");
  const keys = Object.keys(updates);
  if (keys.length && keys.every((key) => key === "checkTimeoutMs" || key === "pollIntervalMs"))
    return { ...updates, core };
  return updates;
}

export async function refreshCompanyCore({
  root,
  seed,
  home,
  apply = true,
  installationProtocol,
  workspace,
}) {
  const profile = join(home, "profiles/desktop");
  const patch = join(profile, "cordis.patch.yml");
  const require = createRequire(join(root, "dsh/package.json"));
  const YAML = require("yaml");
  const { withFileLock, writeFileAtomic } = await import(
    pathToFileURL(require.resolve("@deepseek-ai/dsh-atomic-write"))
  );
  return withFileLock(
    join(profile, "package.json"),
    async () => {
      const original = existsSync(patch) ? await readFile(patch, "utf8") : "[]\n";
      const document = YAML.parseDocument(original);
      if (document.errors.length || !Array.isArray(document.toJS()))
        throw Error("GEA_PROFILE_PATCH_INVALID");
      const rows = document.toJS();
      let index = rows.findIndex(
        (row) => row?.id === "gea-proof" || row?.name === "@cleverc2200/gea-dsh-prototype",
      );
      if (index === -1) {
        index = rows.length;
        document.add(document.createNode({ id: "gea-proof", config: {} }));
      }
      const config = rows[index]?.config;
      const updates = config?.pluginUpdates;
      const manifest = await json(join(seed, "manifest.json"));
      const core = await verifyCompanyCore(root, manifest.core);
      if (updates?.source === undefined && manifest.source === undefined)
        throw Error("GEA_SEED_UPDATE_SOURCE_MISSING");
      const bindings = workspace
        ? companyWorkspace.companyWorkspaceConfig(
            workspace,
            profile,
            manifest.source,
            (await json(join(root, "company.config.json"))).geaEnvironments,
          )
        : undefined;
      const next = {
        ...planCompanyCoreRefresh(
          workspace ? workspaceUpdates(updates, core) : updates,
          core,
          bindings?.source ?? manifest.source,
        ),
        ...(installationProtocol === undefined ? {} : { installationProtocol }),
      };
      let workspaceChanged = false;
      if (bindings) {
        const { source, ...settings } = bindings;
        next.source = source;
        for (const [key, value] of Object.entries(settings)) {
          if (config?.[key] === value) continue;
          document.setIn([index, "config", key], value);
          workspaceChanged = true;
        }
        for (const key of companyWorkspace.previousWorkspaceBindings) {
          if (document.deleteIn([index, "config", key])) workspaceChanged = true;
        }
      }
      if (!workspaceChanged && JSON.stringify(next) === JSON.stringify(updates))
        return { status: "current-core-proof", changed: false };
      if (!apply) return { status: "ready", changed: false };
      const backup = join(
        profile,
        "gea/bootstrap",
        "before-core-proof-" + digest(original) + ".yml",
      );
      if (!existsSync(backup))
        await writeFileAtomic(backup, original, {
          mode: 0o600,
          dirMode: 0o700,
        });
      if (updates === undefined)
        document.setIn([index, "config", "pluginUpdates"], document.createNode(next));
      else {
        document.setIn([index, "config", "pluginUpdates", "core"], next.core);
        for (const key of ["source", "checkTimeoutMs", "pollIntervalMs"])
          if (updates[key] === undefined || (workspace && key === "source"))
            document.setIn([index, "config", "pluginUpdates", key], next[key]);
      }
      if (installationProtocol !== undefined)
        document.setIn(
          [index, "config", "pluginUpdates", "installationProtocol"],
          installationProtocol,
        );
      await writeFileAtomic(patch, document.toString(), { mode: 0o600 });
      return {
        status: updates?.source === undefined ? "update-source-configured" : "core-proof-refreshed",
        changed: true,
        backup,
      };
    },
    { waitMs: 120000 },
  );
}

async function assertCompletedInstallation(
  record,
  profile,
  { allowInterrupted = false, allowLegacyDependencyRetry = false } = {},
) {
  let receipt;
  try {
    receipt = await json(join(record, "receipt.json"));
  } catch (error) {
    if (error.code === "ENOENT") return;
    throw Error("GEA_COMPANY_INSTALL_INCOMPLETE", { cause: error });
  }
  if (receipt?.status === "installed") return receipt;
  if (
    allowInterrupted &&
    receipt?.status === "installing" &&
    Object.keys(receipt).every((key) => ["status", "packages"].includes(key)) &&
    Array.isArray(receipt.packages) &&
    receipt.packages.length <= names.length &&
    new Set(receipt.packages).size === receipt.packages.length &&
    receipt.packages.every((name) => names.includes(name)) &&
    ((receipt.packages.length === 1 && receipt.packages[0] === memory) ||
      companyPackageNames.every(
        (name) => receipt.packages.filter((item) => item === name).length === 1,
      ))
  )
    return receipt;
  try {
    const prefix = "GEA_COMPANY_INSTALL_FAILED: ";
    if (
      receipt?.status !== "failed" ||
      typeof receipt.diagnostic !== "string" ||
      !receipt.diagnostic.startsWith(prefix)
    )
      throw Error("NOT_RECOVERABLE");
    const log = receipt.diagnostic.slice(prefix.length);
    const local = relative(join(profile, ".plugin-manager/logs"), log).split(/[\\/]/);
    if (
      !isAbsolute(log) ||
      local.length !== 2 ||
      !/^operation-[a-zA-Z0-9_-]+$/.test(local[0]) ||
      local[1] !== "pnpm.log"
    )
      throw Error("NOT_RECOVERABLE");
    for (const path of [
      join(profile, ".plugin-manager"),
      join(profile, ".plugin-manager/logs"),
      join(profile, ".plugin-manager/logs", local[0]),
      log,
    ])
      if ((await lstat(path)).isSymbolicLink()) throw Error("NOT_RECOVERABLE");
    const output = await readFile(log, "utf8");
    if (
      allowLegacyDependencyRetry &&
      /^\[ERR_PNPM_MINIMUM_RELEASE_AGE_VIOLATION\]/m.test(output) &&
      /could not be checked against minimumReleaseAge \(GET https:\/\/registry\.npmjs\.org\/[^\n]+: fetch failed\)/.test(
        output,
      )
    )
      return { ...receipt, recovery: "offline-dependency" };
    if (allowInterrupted && /^\[ERR_PNPM_NO_OFFLINE_TARBALL\](?: |$)/m.test(output))
      return { ...receipt, recovery: "offline-dependency" };
    if (
      allowInterrupted &&
      /(?:^|\n)dsh: pnpm printed nothing for 120000ms and was terminated\n?$/.test(output)
    )
      return { ...receipt, recovery: "installation-timeout" };
    if (
      !output.startsWith("[ERR_PNPM_UNEXPECTED_STORE]") ||
      existsSync(join(record, "before-store-conflict-retry.json"))
    )
      throw Error("NOT_RECOVERABLE");
    const current = await json(join(profile, "package.json"));
    if (names.filter((name) => name !== memory).every((name) => current.dependencies?.[name]))
      throw Error("NOT_RECOVERABLE");
    for (const file of [
      "package.json",
      "cordis.patch.yml",
      "pnpm-lock.yaml",
      "pnpm-workspace.yaml",
    ])
      if (
        !(await readFile(join(profile, file))).equals(
          await readFile(join(record, "before-" + file)),
        )
      )
        throw Error("PROFILE_CHANGED");
    return receipt;
  } catch (error) {
    throw Error("GEA_COMPANY_INSTALL_INCOMPLETE", { cause: error });
  }
}

export async function readCompanySeed(seed) {
  const manifest = await json(join(seed, "manifest.json"));
  if (
    manifest.schema !== 1 ||
    !Array.isArray(manifest.packages) ||
    manifest.packages.length < 3 ||
    manifest.packages.length > names.length
  )
    throw Error("GEA_SEED_INVALID");
  for (const [index, row] of manifest.packages.entries()) {
    if (
      (index < 3 ? row.name !== names[index] : !names.slice(3).includes(row.name)) ||
      manifest.packages.filter((item) => item.name === row.name).length !== 1 ||
      typeof row.version !== "string" ||
      !row.version ||
      typeof row.file !== "string" ||
      basename(row.file) !== row.file ||
      !row.file.endsWith(".tgz") ||
      !/^[a-f0-9]{64}$/.test(row.sha256)
    )
      throw Error("GEA_SEED_INVALID");
    if (digest(await readFile(join(seed, "archives", row.file))) !== row.sha256)
      throw Error("GEA_SEED_ARCHIVE_CHANGED");
  }
  if (
    manifest.dependencyLockSha256 !== undefined &&
    digest(await readFile(join(seed, "dependency-lock.yaml"))) !== manifest.dependencyLockSha256
  )
    throw Error("GEA_SEED_DEPENDENCY_LOCK_CHANGED");
  return manifest;
}

export { relocateCompanyLock };

export async function writeCompanySeedLock({ root, seed, profile }) {
  const require = createRequire(join(root, "dsh/package.json"));
  const YAML = require("yaml");
  const manifest = await readCompanySeed(seed);
  const lock = YAML.parse(await readFile(join(profile, "pnpm-lock.yaml"), "utf8"));
  const replacements = [];
  for (const row of manifest.packages) {
    const dependency = lock.importers?.["."]?.dependencies?.[row.name];
    if (!dependency?.specifier?.startsWith("file:") || !dependency.version?.startsWith("file:"))
      throw Error("GEA_SEED_DEPENDENCY_LOCK_INVALID");
    const portable = "file:company-seed/archives/" + row.file;
    replacements.push(
      [dependency.specifier, portable],
      [
        dependency.version.slice(0, dependency.version.indexOf(row.file) + row.file.length),
        portable,
      ],
    );
  }
  const bytes = YAML.stringify(relocateCompanyLock(lock, replacements));
  await writeFile(join(seed, "dependency-lock.yaml"), bytes, { flag: "wx" });
  manifest.dependencyLockSha256 = digest(bytes);
  await writeFile(join(seed, "manifest.json"), JSON.stringify(manifest, null, 2) + "\n");
}

async function mergeCompanySeed(source, target, replace = false) {
  await mkdir(target, { recursive: true, mode: 0o700 });
  if (!(await lstat(target)).isDirectory()) throw Error("GEA_SEED_STORE_UNSAFE_PATH");
  for (const entry of await readdir(source, { withFileTypes: true })) {
    const from = join(source, entry.name);
    const to = join(target, entry.name);
    if (entry.isDirectory()) await mergeCompanySeed(from, to, replace);
    else if (entry.isFile()) {
      if (replace) {
        const temporary = to + "." + randomUUID() + ".tmp";
        await copyFile(from, temporary, constants.COPYFILE_EXCL);
        await rename(temporary, to);
      } else
        await copyFile(from, to, constants.COPYFILE_EXCL).catch((error) => {
          if (error.code !== "EEXIST") throw error;
        });
    } else throw Error("GEA_SEED_ENTRY_INVALID");
  }
}

async function prepareCompanySeedFiles(target, shared) {
  const entry = await lstat(target).catch((error) => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
  if (entry) {
    if (entry.isSymbolicLink()) {
      const valid = await Promise.all([realpath(target), realpath(shared)])
        .then(([actual, expected]) => actual === expected)
        .catch(() => false);
      if (!valid) throw Error("GEA_SEED_STORE_UNSAFE_PATH");
      return shared;
    }
    if (process.platform !== "win32" || !entry.isDirectory())
      throw Error("GEA_SEED_STORE_UNSAFE_PATH");
  } else if (process.platform === "win32") {
    await mkdir(target, { recursive: true, mode: 0o700 });
  } else {
    await mkdir(shared, { recursive: true, mode: 0o700 });
    await symlink(shared, target, "dir");
    return shared;
  }
  return target;
}

async function prepareCompanySeedStore(seed, home, manifest, profile) {
  const cache = join(home, "desktop-company-cache");
  const identity = digest(
    Buffer.from(JSON.stringify([manifest.packages, manifest.dependencyLockSha256 ?? null])),
  );
  const store =
    process.platform === "win32" && profile
      ? join(profile, "gea/seed-stores", identity)
      : join(cache, "seed-stores", identity);
  if (process.platform === "win32" && profile) {
    let directory = profile;
    for (const part of ["gea", "seed-stores", identity, "v11"]) {
      directory = join(directory, part);
      await mkdir(directory, { mode: 0o700 }).catch((error) => {
        if (error.code !== "EEXIST") throw error;
      });
      if (!(await lstat(directory)).isDirectory()) throw Error("GEA_SEED_STORE_UNSAFE_PATH");
    }
  } else await mkdir(join(store, "v11"), { recursive: true, mode: 0o700 });
  const files = await prepareCompanySeedFiles(
    join(store, "v11/files"),
    join(cache, "installation/content-files"),
  );
  const source = join(seed, "store/v11/files");
  if (existsSync(source)) await mergeCompanySeed(source, files);
  else await mkdir(files, { recursive: true, mode: 0o700 });
  const seedIndex = join(seed, "store/v11/index.db");
  if (process.platform === "win32" && existsSync(seedIndex)) {
    if (!(await lstat(seedIndex)).isFile()) throw Error("GEA_SEED_ENTRY_INVALID");
    await writeFile(join(store, "v11/index.db"), await readFile(seedIndex), {
      flag: "wx",
      mode: 0o600,
    }).catch((error) => {
      if (error.code !== "EEXIST") throw error;
    });
  }
  await cp(join(seed, "store"), store, {
    recursive: true,
    force: false,
    errorOnExist: false,
    filter: (path) => path !== source && (process.platform !== "win32" || path !== seedIndex),
  });
  await mergeCompanySeed(join(seed, "metadata"), join(cache, "metadata"), true);
  return store;
}

async function recoverCompanySeedStore(store, previousStore, home) {
  if (basename(previousStore) !== "v11") throw Error("GEA_PREVIOUS_STORE_UNSUPPORTED");
  const priorIndex = join(previousStore, "index.db");
  if (existsSync(priorIndex + "-wal")) throw Error("GEA_PREVIOUS_STORE_ACTIVE");
  if (!existsSync(priorIndex) || !(await lstat(priorIndex)).isFile())
    throw Error("GEA_PREVIOUS_STORE_UNSUPPORTED");
  const source = await realpath(join(previousStore, "files"));
  const files = await realpath(join(store, "v11/files"));
  if ((await stat(source)).dev !== (await stat(files)).dev)
    throw Error("GEA_PREVIOUS_STORE_CROSS_VOLUME");
  const recovered = join(home, "desktop-company-cache/seed-recovery", basename(store));
  const recoveredDirectory = await realpath(join(recovered, "v11")).catch((error) => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
  if ((await realpath(previousStore)) === recoveredDirectory) return recovered;
  const before = await stat(priorIndex);
  const { DatabaseSync } = await import("node:sqlite");
  const uri = pathToFileURL(priorIndex);
  uri.searchParams.set("immutable", "1");
  let prior, target;
  try {
    prior = new DatabaseSync(uri.href, { readOnly: true });
    const columns = prior.prepare("PRAGMA table_info(package_index)").all();
    if (
      columns.length !== 2 ||
      columns[0].name !== "key" ||
      columns[0].type !== "TEXT" ||
      columns[0].pk !== 1 ||
      columns[1].name !== "data" ||
      columns[1].type !== "BLOB" ||
      columns[1].notnull !== 1
    )
      throw Error("GEA_PREVIOUS_STORE_UNSUPPORTED");
    await mkdir(join(recovered, "v11"), { recursive: true, mode: 0o700 });
    const content = await prepareCompanySeedFiles(join(recovered, "v11/files"), files);
    await linkCompanySeedFiles(source, files);
    if (content !== files) await linkCompanySeedFiles(files, content);
    const index = join(recovered, "v11/index.db");
    await copyFile(join(store, "v11/index.db"), index, constants.COPYFILE_EXCL).catch((error) => {
      if (error.code !== "EEXIST") throw error;
    });
    target = new DatabaseSync(index);
    target.exec("PRAGMA busy_timeout=5000; BEGIN IMMEDIATE");
    const insert = target.prepare("INSERT OR IGNORE INTO package_index (key, data) VALUES (?, ?)");
    for (const row of prior.prepare("SELECT key, data FROM package_index").iterate())
      insert.run(row.key, row.data);
    const after = await stat(priorIndex);
    if (
      existsSync(priorIndex + "-wal") ||
      before.mtimeMs !== after.mtimeMs ||
      before.size !== after.size
    )
      throw Error("GEA_PREVIOUS_STORE_ACTIVE");
    target.exec("COMMIT");
    return recovered;
  } catch (error) {
    if (error.message.startsWith("GEA_PREVIOUS_STORE_")) throw error;
    throw Error("GEA_PREVIOUS_STORE_UNSUPPORTED", { cause: error });
  } finally {
    target?.close();
    prior?.close();
  }
}

export async function installCompanyPackages({
  root,
  support,
  home,
  profile,
  packages,
  store,
  offline,
  beforeInstall,
  complete,
  strictPeers = false,
  activateNewBundles = true,
  seed,
  requireOffline = false,
  coreVersion = desktopCoreVersion,
}) {
  const anchor = join(root, "dsh/node_modules/@deepseek-ai/dsh/package.json");
  const require = createRequire(anchor);
  const boot = await import(pathToFileURL(require.resolve("@deepseek-ai/dsh-app-boot")));
  const { runProfilePnpm } = await import(
    pathToFileURL(require.resolve("@deepseek-ai/dsh-plugin-manager/operations"))
  );
  const { withFileLock, writeFileAtomic } = await import(
    pathToFileURL(require.resolve("@deepseek-ai/dsh-atomic-write"))
  );
  await mkdir(profile, { recursive: true, mode: 0o700 });
  return withFileLock(
    join(profile, "package.json"),
    async () => {
      await beforeInstall?.();
      const modulesPath = join(profile, "node_modules/.modules.yaml");
      let selectedStore = store;
      let modules;
      let offlineArguments = offline ? ["--offline"] : [];
      if (existsSync(modulesPath)) {
        modules = require("yaml").parse(await readFile(modulesPath, "utf8"));
        if (typeof modules?.storeDir !== "string" || !isAbsolute(modules.storeDir))
          throw Error("GEA_COMPANY_STORE_INVALID");
        selectedStore = modules.storeDir;
        if (offline && !requireOffline && selectedStore !== join(store, "v11"))
          offlineArguments = ["--prefer-offline"];
      }
      const archives = seed
        ? await prepareCompanyArchives({ root, seed, home, profile, packages })
        : { packages, replacements: [] };
      await repointCompanyArchives({
        root,
        profile,
        replacements: archives.replacements,
        writeFileAtomic,
      });
      boot.initProfile(
        profile,
        require("@deepseek-ai/dsh-official-bundles").PROFILE_TEMPLATES.web.bundles,
      );
      const current = await json(join(profile, "package.json"));
      const manifest = offline && seed ? await readCompanySeed(seed) : undefined;
      const fullSeed =
        manifest?.packages.length === packages.length &&
        manifest.packages.every((row, index) => basename(packages[index]) === row.file);
      const bundledNames = fullSeed
        ? manifest.packages.map((row) => row.name)
        : companyPackageNames;
      const hasUserDependencies = ["dependencies", "devDependencies", "optionalDependencies"].some(
        (field) => Object.keys(current[field] ?? {}).some((name) => !bundledNames.includes(name)),
      );
      if (offline && hasUserDependencies && !requireOffline)
        offlineArguments = ["--prefer-offline", "--offline=false"];
      const lockPath = join(profile, "pnpm-lock.yaml");
      const previousLock = existsSync(lockPath) ? await readFile(lockPath) : undefined;
      let seededLock = false;
      if (fullSeed && manifest.dependencyLockSha256 && !hasUserDependencies) {
        const YAML = require("yaml");
        const lock = YAML.parse(await readFile(join(seed, "dependency-lock.yaml"), "utf8"));
        const replacements = manifest.packages.map((row, index) => [
          "file:company-seed/archives/" + row.file,
          "file:" + relative(profile, archives.packages[index]).replaceAll("\\", "/"),
        ]);
        const relocated = relocateCompanyLock(lock, replacements);
        for (const [index, row] of manifest.packages.entries())
          relocated.importers["."].dependencies[row.name].specifier =
            "file:" + archives.packages[index].replaceAll("\\", "/");
        await writeFileAtomic(lockPath, YAML.stringify(relocated), {
          mode: 0o600,
        });
        seededLock = true;
      }
      const relativeStore = relative(profile, selectedStore);
      const hoisted =
        process.platform === "win32" &&
        (modules
          ? modules.nodeLinker === "hoisted"
          : seededLock &&
            relativeStore !== "" &&
            !isAbsolute(relativeStore) &&
            relativeStore.split(/[\\/]/)[0] !== "..");
      let result;
      try {
        result = await runProfilePnpm(
          {
            profile: "desktop",
            dir: profile,
            home,
            cwd: profile,
            installAnchor: anchor,
          },
          [
            "add",
            ...archives.packages,
            ...offlineArguments,
            ...(seededLock ? ["--config.frozen-lockfile=true", "--trust-lockfile"] : []),
            ...(hoisted ? ["--config.node-linker=hoisted"] : []),
            ...(strictPeers
              ? ["--strict-peer-dependencies", "--config.auto-install-peers=false"]
              : []),
            "--config.update-notifier=false",
            ...companyPnpmNetworkArguments,
            "--registry=https://registry.npmjs.org",
            "--store-dir=" + selectedStore,
            "--config.cache-dir=" + join(home, "desktop-company-cache", "metadata"),
          ],
          {
            execution: "service",
            activateNewBundles,
            command: process.execPath,
            args: [
              "--expose-internals",
              coreVersion.startsWith("0.4.")
                ? join(support, "primary-runtime/dependencies/pnpm/bin/pnpm.mjs")
                : join(support, "pnpm/bin/pnpm.mjs"),
            ],
            env: {
              ELECTRON_RUN_AS_NODE: "1",
              DSH_DESKTOP_NODE_EXECUTABLE: process.execPath,
              DSH_HOME: home,
              PATH: join(support, "bin") + delimiter + (process.env.PATH ?? ""),
            },
            outputBytes: 16000,
            idleTimeoutMs: 120000,
            lookupTimeoutMs: 30000,
          },
        );
        if (result.exitCode !== 0 || result.timedOut)
          throw Error("GEA_COMPANY_INSTALL_FAILED: " + result.logPath, {
            cause: {
              profilePnpmExitCode: Number.isSafeInteger(result.exitCode) ? result.exitCode : null,
              timedOut: result.timedOut === true,
              node: process.versions.node,
              electron: process.versions.electron ?? null,
              uv: process.versions.uv,
            },
          });
      } catch (error) {
        if (seededLock) {
          if (previousLock === undefined) await rm(lockPath, { force: true });
          else await writeFileAtomic(lockPath, previousLock, { mode: 0o600 });
        }
        throw error;
      }
      await complete?.({
        writeFileAtomic,
        result,
        archiveReplacements: archives.replacements,
      });
      return result;
    },
    { waitMs: 120000 },
  );
}

async function normalizeProfileEncoding(root, home, allowInterrupted = false) {
  const profile = join(home, "profiles/desktop");
  const path = join(profile, "package.json");
  const original = await readFile(path).catch((error) => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
  if (!original || !original.subarray(0, 3).equals(Buffer.from([0xef, 0xbb, 0xbf])))
    return { changed: false };
  const normalized = original.subarray(3);
  const parsed = JSON.parse(normalized.toString("utf8"));
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
    throw Error("GEA_PROFILE_MANIFEST_INVALID");
  const require = createRequire(join(root, "dsh/package.json"));
  const { withFileLock, writeFileAtomic } = await import(
    pathToFileURL(require.resolve("@deepseek-ai/dsh-atomic-write"))
  );
  const directory = join(profile, "gea/bootstrap/profile-encoding");
  for (const candidate of [
    home,
    join(home, "profiles"),
    profile,
    join(profile, "gea"),
    join(profile, "gea/bootstrap"),
    directory,
    path,
  ]) {
    const entry = await lstat(candidate).catch((error) => {
      if (error.code === "ENOENT") return null;
      throw error;
    });
    if (
      entry &&
      (entry.isSymbolicLink() || (candidate === path ? !entry.isFile() : !entry.isDirectory()))
    )
      throw Error("GEA_PROFILE_ENCODING_UNSAFE_PATH");
  }
  return withFileLock(
    path,
    async () => {
      await assertCompletedInstallation(join(profile, "gea/bootstrap"), profile, {
        allowInterrupted,
      });
      await assertCompletedGeaRefresh(profile);
      await assertProfileIdle(profile, {
        allowExitedPackageRun: allowInterrupted,
      });
      if (!(await readFile(path)).equals(original)) throw Error("GEA_REFRESH_PROFILE_CHANGED");
      const entry = await lstat(path);
      if (!entry.isFile() || entry.isSymbolicLink())
        throw Error("GEA_PROFILE_ENCODING_UNSAFE_PATH");
      const backup = join(directory, "before-" + digest(original) + ".json");
      await mkdir(directory, { recursive: true, mode: 0o700 });
      const saved = await lstat(backup).catch((error) => {
        if (error.code === "ENOENT") return null;
        throw error;
      });
      if (
        saved &&
        (!saved.isFile() || saved.isSymbolicLink() || !(await readFile(backup)).equals(original))
      )
        throw Error("GEA_PROFILE_ENCODING_BACKUP_CHANGED");
      if (!saved) await writeFile(backup, original, { flag: "wx", mode: 0o600 });
      await writeFileAtomic(path, normalized, { mode: entry.mode & 0o777 });
      return { changed: true, backup };
    },
    { waitMs: 120000 },
  );
}

export async function bootstrapCompanyProfile({
  root,
  support,
  seed,
  home,
  install = installCompanyPackages,
  includePersonalMemory = true,
}) {
  const profile = join(home, "profiles/desktop");
  const record = join(profile, "gea/bootstrap");
  const receipt = await assertCompletedInstallation(record, profile, {
    allowInterrupted: true,
  });
  const recovering = recoveringInstallation(receipt);
  const encoding = await normalizeProfileEncoding(root, home, recovering);
  const current = existsSync(join(profile, "package.json"))
    ? await json(join(profile, "package.json"))
    : undefined;
  const hasBundledMemory =
    includePersonalMemory &&
    existsSync(join(seed, "manifest.json")) &&
    (await readCompanySeed(seed)).packages.some((row) => row.name === memory);
  const preserveRemoval = (name, record) =>
    name === "@changfenhuang/dsh-genui"
      ? record?.status === "installed"
      : name === memory &&
        record?.status === "installed" &&
        record.packages?.some((row) => row.name === memory);
  let missing = [...companyPackageNames, ...(hasBundledMemory ? [memory] : [])].filter(
    (name) => !current?.dependencies?.[name] && !preserveRemoval(name, receipt),
  );
  if (!missing.length && receipt?.status !== "failed" && !recovering)
    return { status: "existing-profile-preserved", ...encoding };
  const manifest = await readCompanySeed(seed);
  const core = await verifyCompanyCore(root, manifest.core);
  await mkdir(record, { recursive: true, mode: 0o700 });
  const requireLock = createRequire(join(root, "dsh/package.json"));
  const { withFileLock, writeFileAtomic } = await import(
    pathToFileURL(requireLock.resolve("@deepseek-ai/dsh-atomic-write"))
  );
  return withFileLock(
    join(record, "installation"),
    async () => {
      const latestReceipt = await assertCompletedInstallation(record, profile, {
        allowInterrupted: true,
      });
      const latest = existsSync(join(profile, "package.json"))
        ? await json(join(profile, "package.json"))
        : undefined;
      missing = manifest.packages
        .map((row) => row.name)
        .filter((name) => !latest?.dependencies?.[name] && !preserveRemoval(name, latestReceipt));
      if (recoveringInstallation(latestReceipt))
        missing =
          latestReceipt.packages?.length === 1 && latestReceipt.packages[0] === memory
            ? [memory]
            : manifest.packages.map((row) => row.name);
      if (!missing.length) {
        if (latestReceipt?.status === "failed") throw Error("GEA_COMPANY_INSTALL_INCOMPLETE");
        return { status: "existing-profile-preserved", changed: false };
      }
      for (const file of recoveringInstallation(latestReceipt)
        ? []
        : ["package.json", "cordis.patch.yml", "pnpm-lock.yaml", "pnpm-workspace.yaml"]) {
        if (existsSync(join(profile, file)) && !existsSync(join(record, "before-" + file)))
          await cp(join(profile, file), join(record, "before-" + file), {
            errorOnExist: true,
            force: false,
          });
      }
      const selected = manifest.packages.filter((row) => missing.includes(row.name));
      const store = await prepareCompanySeedStore(
        seed,
        home,
        manifest,
        selected.length === manifest.packages.length &&
          !existsSync(join(profile, "node_modules/.modules.yaml"))
          ? profile
          : undefined,
      );
      let operationStarted = false;
      let disabled = [];
      try {
        await install({
          root,
          support,
          seed,
          home,
          profile,
          packages: selected.map((row) => join(seed, "archives", row.file)),
          store,
          offline: true,
          beforeInstall: async () => {
            const rejected = await assertCompletedInstallation(record, profile, {
              allowInterrupted: true,
            });
            if (recoveringInstallation(rejected)) {
              await assertCompletedGeaRefresh(profile);
              await assertProfileIdle(profile, { allowExitedPackageRun: true });
              for (const path of [
                profile,
                join(profile, "gea"),
                record,
                ...[
                  "package.json",
                  "cordis.patch.yml",
                  "pnpm-lock.yaml",
                  "pnpm-workspace.yaml",
                  "gea/bootstrap/receipt.json",
                  "gea/bootstrap/before-package.json",
                ].map((file) => join(profile, file)),
              ]) {
                const entry = await lstat(path).catch((error) => {
                  if (error.code === "ENOENT") return null;
                  throw error;
                });
                if (entry?.isSymbolicLink()) throw Error("GEA_COMPANY_INSTALL_UNSAFE_PATH");
              }
              const before = existsSync(join(record, "before-package.json"))
                ? await json(join(record, "before-package.json"))
                : { dependencies: {} };
              const current = existsSync(join(profile, "package.json"))
                ? await json(join(profile, "package.json"))
                : { dependencies: {} };
              disabled = selected
                .filter(
                  ({ name }) =>
                    before.dependencies?.[name] &&
                    current.dependencies?.[name] &&
                    !current.dsh?.profile?.bundles?.includes(name),
                )
                .map(({ name }) => name);
              const backup = await mkdtemp(join(record, "interrupted-"));
              for (const file of [
                "package.json",
                "cordis.patch.yml",
                "pnpm-lock.yaml",
                "pnpm-workspace.yaml",
              ])
                if (existsSync(join(profile, file)))
                  await cp(join(profile, file), join(backup, file), {
                    force: false,
                    errorOnExist: true,
                  });
              await cp(join(record, "receipt.json"), join(backup, "receipt.json"), {
                force: false,
                errorOnExist: true,
              });
            } else if (rejected)
              await cp(
                join(record, "receipt.json"),
                join(record, "before-store-conflict-retry.json"),
                { force: false, errorOnExist: true },
              );
            await writeFileAtomic(
              join(record, "receipt.json"),
              JSON.stringify({ status: "installing", packages: missing }) + "\n",
              { mode: 0o600 },
            );
            operationStarted = true;
          },
          complete: async ({ writeFileAtomic }) => {
            const installed = await json(join(profile, "package.json"));
            for (const row of selected) {
              const actual = await json(join(profile, "node_modules", row.name, "package.json"));
              if (actual.version !== row.version) throw Error("GEA_COMPANY_ACTIVATION_INCOMPLETE");
            }
            if (recoveringInstallation(latestReceipt)) {
              installed.dsh ??= {};
              installed.dsh.profile ??= {};
              installed.dsh.profile.bundles = [
                ...new Set([
                  ...(installed.dsh.profile.bundles ?? []),
                  ...selected
                    .filter(({ name }) => !disabled.includes(name))
                    .map(({ name }) => name),
                ]),
              ];
              await writeFileAtomic(
                join(profile, "package.json"),
                JSON.stringify(installed, null, 2) + "\n",
                { mode: 0o600 },
              );
            }
            for (const row of selected) {
              if (
                !installed.dsh?.profile?.bundles?.includes(row.name) &&
                !disabled.includes(row.name)
              )
                throw Error("GEA_COMPANY_ACTIVATION_INCOMPLETE");
            }
            if (missing.includes("@cleverc2200/gea-dsh-prototype")) {
              const require = createRequire(join(root, "dsh/package.json"));
              const YAML = require("yaml");
              const patch = join(profile, "cordis.patch.yml");
              const document = YAML.parseDocument(await readFile(patch, "utf8"));
              if (document.errors.length || !Array.isArray(document.toJS()))
                throw Error("GEA_PROFILE_PATCH_INVALID");
              const rows = document.toJS();
              const index = rows.findIndex(
                (row) => row?.id === "gea-proof" || row?.name === "@cleverc2200/gea-dsh-prototype",
              );
              if (index === -1)
                document.add({
                  id: "gea-proof",
                  config: {
                    pluginUpdates: {
                      source: manifest.source,
                      checkTimeoutMs: 60000,
                      pollIntervalMs: 2000,
                      core,
                    },
                  },
                });
              else if (!rows[index].config?.pluginUpdates)
                document.setIn([index, "config", "pluginUpdates"], {
                  source: manifest.source,
                  checkTimeoutMs: 60000,
                  pollIntervalMs: 2000,
                  core,
                });
              await writeFileAtomic(patch, document.toString(), {
                mode: 0o600,
              });
            }
          },
        });
        const result = {
          status: "installed",
          changed: true,
          packages: selected.map(({ name, version }) => ({ name, version })),
        };
        await writeFileAtomic(
          join(record, "receipt.json"),
          JSON.stringify(result, null, 2) + "\n",
          {
            mode: 0o600,
          },
        );
        return result;
      } catch (error) {
        if (operationStarted)
          await writeFileAtomic(
            join(record, "receipt.json"),
            JSON.stringify({ status: "failed", diagnostic: error.message }) + "\n",
            { mode: 0o600 },
          );
        throw error;
      }
    },
    { waitMs: 120000 },
  );
}

export async function refreshCompanyStartup({ legacyData, ...options }) {
  const refresh =
    (await applyCompanyUpdate({
      ...options,
      install: options.install ?? installCompanyPackages,
    })) ??
    (await refreshBundledCompanySuite({
      ...options,
      install: options.install ?? installCompanyPackages,
    }));
  const cleanup =
    legacyData &&
    !["pending-restart-preserved", "company-update-verifying"].includes(refresh.status)
      ? await cleanupLegacyGea({
          data: legacyData,
          home: options.home,
          apply: true,
        })
      : null;
  return { refresh, cleanup };
}

async function recoverBootstrapReceipt({ root, seed, profile }) {
  const record = join(profile, "gea/bootstrap");
  const path = join(record, "receipt.json");
  let original;
  try {
    original = await readFile(path);
    JSON.parse(original.toString("utf8"));
    return;
  } catch (error) {
    if (error.code === "ENOENT") return;
    if (!(error instanceof SyntaxError)) throw error;
  }
  const beforePath = join(record, "before-package.json");
  if (!existsSync(beforePath)) return;
  for (const file of [profile, join(profile, "gea"), record, path, beforePath])
    if ((await lstat(file)).isSymbolicLink()) throw Error("GEA_COMPANY_INSTALL_UNSAFE_PATH");
  const before = await json(beforePath);
  if (!before || typeof before !== "object" || Array.isArray(before))
    throw Error("GEA_COMPANY_INSTALL_INCOMPLETE");
  const manifest = await readCompanySeed(seed);
  await verifyCompanyCore(root, manifest.core);
  const require = createRequire(join(root, "dsh/package.json"));
  const { withFileLock } = await import(
    pathToFileURL(require.resolve("@deepseek-ai/dsh-atomic-write"))
  );
  await withFileLock(
    join(record, "installation"),
    async () => {
      if (!(await readFile(path)).equals(original)) throw Error("GEA_COMPANY_INSTALL_INCOMPLETE");
      await cp(path, join(record, "receipt.before-recovery-" + randomUUID() + ".json"), {
        errorOnExist: true,
        force: false,
      });
      await writePluginStoreJson(path, {
        status: "installing",
        packages: manifest.packages.map(({ name }) => name),
      });
    },
    { waitMs: 120000 },
  );
}

async function completeMountedBootstrap({ root, profile, installation, manifest }) {
  const record = join(profile, "gea/bootstrap");
  const receipt = await assertCompletedInstallation(record, profile, {
    allowInterrupted: true,
  });
  const snapshot = join(record, legacyProfileSnapshot);
  const legacy = existsSync(snapshot);
  if (!recoveringInstallation(receipt) && !legacy) return;
  if (legacy && !(await lstat(snapshot)).isFile()) throw Error("GEA_COMPANY_INSTALL_UNSAFE_PATH");
  const selected = await installation.store.selected();
  await installation.validate(selected.path);
  const saved = join(record, legacy ? legacyProfileSnapshot : "before-package.json");
  const before = existsSync(saved)
    ? JSON.parse((await readFile(saved, "utf8")).replace(/^\uFEFF/, ""))
    : { dependencies: {} };
  const require = createRequire(join(root, "dsh/package.json"));
  const { withFileLock, writeFileAtomic } = await import(
    pathToFileURL(require.resolve("@deepseek-ai/dsh-atomic-write"))
  );
  await withFileLock(
    join(profile, "package.json"),
    async () => {
      const current = await json(join(profile, "package.json"));
      if (legacy && selected.id === "baseline" && !current.dependencies?.[memory]) {
        if (
          !before.dsh?.profile?.bundles?.includes(memory) &&
          current.dsh?.profile?.bundles?.includes(memory)
        ) {
          current.dsh.profile.bundles = current.dsh.profile.bundles.filter(
            (name) => name !== memory,
          );
          await writeFileAtomic(
            join(profile, "package.json"),
            JSON.stringify(current, null, 2) + "\n",
            {
              mode: 0o600,
            },
          );
        }
        return;
      }
      if (!recoveringInstallation(receipt)) return;
      const packages = [];
      for (const name of receipt.packages ?? manifest.packages.map(({ name }) => name)) {
        if (!current.dependencies?.[name]) continue;
        const actual = await json(join(selected.path, "node_modules", name, "package.json"));
        if (actual.name !== name || typeof actual.version !== "string")
          throw Error("GEA_COMPANY_ACTIVATION_INCOMPLETE");
        packages.push({ name, version: actual.version });
        if (!before.dependencies?.[name]) {
          current.dsh ??= {};
          current.dsh.profile ??= {};
          current.dsh.profile.bundles = [
            ...new Set([...(current.dsh.profile.bundles ?? []), name]),
          ];
        }
      }
      const backup = await mkdtemp(join(record, "interrupted-mounted-"));
      await cp(join(record, "receipt.json"), join(backup, "receipt.json"), {
        errorOnExist: true,
        force: false,
      });
      await cp(join(profile, "package.json"), join(backup, "package.json"), {
        errorOnExist: true,
        force: false,
      });
      await writeFileAtomic(
        join(profile, "package.json"),
        JSON.stringify(current, null, 2) + "\n",
        { mode: 0o600 },
      );
      await writeFileAtomic(
        join(record, "receipt.json"),
        JSON.stringify({ status: "installed", changed: true, packages }, null, 2) + "\n",
        { mode: 0o600 },
      );
    },
    { waitMs: 120000 },
  );
}

async function companyBootTrial(installation, selected) {
  const state = await installation.store.status();
  if (selected.id === state.verified) return false;
  if (selected.id === "baseline" && !state.pending) {
    const receipt = await json(join(installation.profile, "gea/bootstrap/receipt.json")).catch(
      () => null,
    );
    const profile = await json(join(installation.profile, "package.json"));
    if (
      receipt?.status === "installed" &&
      Array.isArray(profile.dsh?.profile?.bundles) &&
      companyPackageNames.some((name) => !profile.dsh.profile.bundles.includes(name))
    )
      return false;
  }
  return true;
}

async function prepareLegacyCompanyMigration({
  root,
  profile,
  manifest,
  installation,
  plan,
  retained,
}) {
  if (
    !manifest.dependencyLockSha256 ||
    manifest.packages.length !== companyPackageNames.length + 1 ||
    !manifest.packages.some((row) => row.name === memory)
  )
    return false;
  const current = await readFile(join(profile, "package.json"), "utf8");
  const { dependencies, ...packageJson } = JSON.parse(current.replace(/^\uFEFF/, ""));
  if (
    !companyPackageNames.every((name) => dependencies?.[name]) ||
    Object.keys(dependencies).some((name) => ![...companyPackageNames, memory].includes(name)) ||
    [
      "devDependencies",
      "optionalDependencies",
      "peerDependencies",
      "overrides",
      "resolutions",
      "pnpm",
    ].some((key) => Object.keys(packageJson[key] ?? {}).length)
  )
    return false;
  const record = join(profile, "gea/bootstrap");
  const snapshot = join(record, legacyProfileSnapshot);
  const path = join(record, "receipt.json");
  const readReceipt = () =>
    readFile(path, "utf8").catch((error) => {
      if (error.code === "ENOENT") return null;
      throw error;
    });
  const original = await readReceipt();
  const saved = JSON.parse(original);
  const memoryOnly =
    saved?.status === "installing" && saved.packages?.length === 1 && saved.packages[0] === memory;
  const staged = memoryOnly && existsSync(join(installation.directory, "baseline/baseline.json"));
  if (
    (dependencies[memory] && !staged) ||
    (saved?.status === "installing" && !memoryOnly) ||
    (!retained &&
      saved?.status === "installed" &&
      saved.packages?.some((row) => row.name === memory))
  )
    return false;
  if (!staged) {
    const { status, targets } = await plan(profile);
    if (!targets && status !== "current-company-suite-preserved") return false;
  }
  for (const file of [
    profile,
    join(profile, "package.json"),
    join(profile, "gea"),
    record,
    path,
    snapshot,
  ]) {
    const entry = await lstat(file).catch((error) => {
      if (error.code === "ENOENT") return null;
      throw error;
    });
    if (entry?.isSymbolicLink()) throw Error("GEA_COMPANY_INSTALL_UNSAFE_PATH");
  }
  const require = createRequire(join(root, "dsh/package.json"));
  const { withFileLock } = await import(
    pathToFileURL(require.resolve("@deepseek-ai/dsh-atomic-write"))
  );
  await mkdir(record, { recursive: true, mode: 0o700 });
  return withFileLock(join(record, "installation"), async () => {
    const receipt = await assertCompletedInstallation(record, profile, {
      allowInterrupted: true,
      allowLegacyDependencyRetry: true,
    });
    if (
      original !== (await readReceipt()) ||
      current !== (await readFile(join(profile, "package.json"), "utf8"))
    )
      throw Error("GEA_COMPANY_INSTALL_INCOMPLETE");
    if (!existsSync(snapshot)) await writeFile(snapshot, current, { flag: "wx", mode: 0o600 });
    if (memoryOnly) return true;
    if (saved?.status === "failed" && !recoveringInstallation(receipt)) return false;
    if (saved)
      await copyFile(
        path,
        join(record, "receipt.before-recovery-" + randomUUID() + ".json"),
        constants.COPYFILE_EXCL,
      );
    await writePluginStoreJson(path, {
      status: "installing",
      packages: [memory],
    });
    return true;
  });
}

async function matchesManagedPredecessor(profile, directory, home, manifest) {
  const upgrade = approvedRefresh?.upgrade;
  if (!upgrade || JSON.stringify(upgrade.to) !== JSON.stringify(manifest.packages)) return false;
  const current = await json(join(profile, "package.json"));
  const source = upgrade.from.find(
    (packages) =>
      Object.keys(current.dependencies ?? {}).length === packages.length &&
      packages.every(({ name, file, sha256 }) => {
        const path = join(home, "desktop-company-cache/archives", sha256, file);
        return (
          current.dependencies[name] === "file:" + path.replaceAll("\\", "/") &&
          current.dsh?.profile?.bundles?.includes(name)
        );
      }),
  );
  if (
    !source ||
    [
      "devDependencies",
      "optionalDependencies",
      "peerDependencies",
      "overrides",
      "resolutions",
      "pnpm",
    ].some((key) => Object.keys(current[key] ?? {}).length)
  )
    return false;
  for (const { name, version } of source) {
    const installed = await json(join(directory, "node_modules", name, "package.json")).catch(
      () => null,
    );
    if (installed?.name !== name || installed.version !== version) return false;
  }
  return true;
}

async function prepareCompanyBootUpdate({
  root,
  support,
  seed,
  home,
  workspace,
  manifest,
  install = installCompanyPackages,
  retry = false,
  desktopVersion = process.env.GEA_DESKTOP_VERSION,
  recover = false,
}) {
  const profile = join(home, "profiles/desktop");
  const legacySnapshot = join(profile, "gea/bootstrap", legacyProfileSnapshot);
  await recoverBootstrapReceipt({ root, seed, profile });
  const created = !existsSync(join(profile, "package.json"));
  const marker = await json(join(profile, "gea/installation.json")).catch(() => null);
  const installation = new CompanyInstallation(profile, manifest.core.head);
  if (marker?.coreHead === manifest.core.head)
    await installation.repairDamaged(root).catch((error) => {
      console.error("GEA_BOOT_REPAIR_DEFERRED", error.code ?? error.message);
    });
  const bundled = manifest.packages.filter((row) => companyPackageNames.includes(row.name));
  const plan = async (directory) => {
    const current = JSON.parse(
      (await readFile(join(directory, "package.json"), "utf8")).replace(/^\uFEFF/, ""),
    );
    const installed = [];
    for (const name of companyPackageNames) {
      try {
        installed.push(await json(join(directory, "node_modules", name, "package.json")));
      } catch (error) {
        if (error.code !== "ENOENT") throw error;
      }
    }
    return installed.length === companyPackageNames.length
      ? planBundledCompanyRefresh(current, installed, bundled)
      : { status: "ready" };
  };
  const retainedLegacy =
    marker?.coreHead === manifest.core.head &&
    marker.graphId === "baseline" &&
    existsSync(legacySnapshot);
  const migrateLegacy =
    (!marker || retainedLegacy) &&
    !created &&
    (await prepareLegacyCompanyMigration({
      root,
      profile,
      manifest,
      installation,
      plan,
      retained: retainedLegacy,
    }));
  const bootstrap =
    !marker && !migrateLegacy
      ? await bootstrapCompanyProfile({ root, support, seed, home, install })
      : null;
  let legacyFallback =
    migrateLegacy &&
    (retainedLegacy ||
      (await installation.validate(profile).then(
        () => true,
        (error) => {
          if (error.code === "ENOENT" || error.message === "GEA_INSTALLATION_INCOMPLETE")
            return false;
          throw error;
        },
      )));
  const inherit = migrateLegacy
    ? legacyFallback
    : created || bootstrap?.changed || marker?.coreHead === manifest.core.head;
  const installBundled = async (directory) =>
    install({
      root,
      support,
      seed,
      home,
      profile: directory,
      packages: bundled.map((row) => join(seed, "archives", row.file)),
      store: join(home, "desktop-company-cache/installation/store"),
      offline: true,
      strictPeers: true,
      activateNewBundles: false,
    });
  const installOfflineSuite = async (directory) => {
    const store = await prepareCompanySeedStore(seed, home, manifest);
    const options = {
      root,
      support,
      seed,
      home,
      profile: directory,
      packages: manifest.packages.map((row) => join(seed, "archives", row.file)),
      store,
      offline: true,
      requireOffline: true,
      activateNewBundles: false,
    };
    try {
      await install(options);
    } catch (error) {
      const prefix = "GEA_COMPANY_INSTALL_FAILED: ";
      if (
        !error.message.startsWith(prefix) ||
        !/\bERR_PNPM_NO_OFFLINE_(?:TARBALL|META)\b/.test(
          await readFile(error.message.slice(prefix.length), "utf8"),
        )
      )
        throw error;
      const require = createRequire(join(root, "dsh/package.json"));
      const modules = require("yaml").parse(
        await readFile(join(profile, "node_modules/.modules.yaml"), "utf8"),
      );
      if (typeof modules?.storeDir !== "string" || !isAbsolute(modules.storeDir)) throw error;
      const recovered = await recoverCompanySeedStore(store, modules.storeDir, home);
      await rm(join(directory, "node_modules"), {
        recursive: true,
        force: true,
      });
      await install({ ...options, store: recovered });
    }
  };
  await installation.initialize(
    async (directory) => {
      if (!inherit) return installOfflineSuite(directory);
      try {
        await installation.validate(directory);
        return { inherited: true };
      } catch (error) {
        if (error.code !== "ENOENT" && error.message !== "GEA_INSTALLATION_INCOMPLETE") throw error;
        await installBundled(directory);
      }
    },
    { inherit },
  );
  await installation.recoverSelection();
  if (marker) await completeMountedBootstrap({ root, profile, installation, manifest });
  const finishBoot = async (selected) => {
    if (migrateLegacy || existsSync(legacySnapshot))
      await completeMountedBootstrap({ root, profile, installation, manifest });
    const legacyFallbackBoot =
      selected.id === "baseline" &&
      (legacyFallback || existsSync(legacySnapshot)) &&
      !(await json(join(profile, "package.json"))).dependencies?.[memory];
    if (!workspace && (!recover || migrateLegacy))
      await refreshCompanyCore({
        root,
        seed,
        home,
        installationProtocol: 1,
      }).catch((error) => {
        console.error("GEA_BOOT_CORE_PROOF_DEFERRED", error.message);
      });
    return {
      schema: 1,
      profile,
      coreHead: installation.coreHead,
      graphId: selected.id,
      trial: !legacyFallbackBoot && (await companyBootTrial(installation, selected)),
      ...(legacyFallbackBoot ? { recovered: true } : {}),
    };
  };
  if (recover) {
    const state = await installation.store.status();
    if (state.booting && state.active !== state.verified)
      await installation.rollback("BOOTSTRAP_FAILED");
    return finishBoot(await installation.beginBoot({ activatePending: false }));
  }
  const previousBoot = await installation.store.status();
  if (
    previousBoot.retrySelection === previousBoot.active &&
    !previousBoot.booting &&
    !previousBoot.pending &&
    previousBoot.active !== previousBoot.verified
  ) {
    await assertProfileWritersStopped(profile);
    return finishBoot(await installation.beginBoot({ activatePending: false }));
  }
  if (previousBoot.booting && previousBoot.active !== previousBoot.verified) {
    const fallback = await installation.beginBoot({ activatePending: false });
    if (
      fallback.id === "baseline" &&
      fallback.id !== previousBoot.active &&
      existsSync(legacySnapshot)
    ) {
      if (!retry) return finishBoot(fallback);
      legacyFallback = await prepareLegacyCompanyMigration({
        root,
        profile,
        manifest,
        installation,
        plan,
        retained: true,
      });
    }
  }
  const company = await readCompanyUpdate(profile).catch(() => null);
  const selection = await installation.store.status();
  if (
    company?.phase === "verifying" &&
    ![selection.active, selection.pending].includes("desktop-" + company.id)
  )
    await installation.failOperation("desktop-" + company.id, "PREVIOUS_PREPARATION_INTERRUPTED");
  const selected = await installation.store.selected();
  const prepareLegacy = legacyFallback && selected.id === "baseline";
  const pending = (await installation.store.status()).pending;
  const managed =
    !pending &&
    !prepareLegacy &&
    (await matchesManagedPredecessor(profile, selected.path, home, manifest));
  const fullSuite = prepareLegacy || managed;
  if (!pending && (fullSuite || (await plan(selected.path)).status === "ready")) {
    const targets = fullSuite ? manifest.packages : bundled;
    const identity = valid(desktopVersion) ? { desktopVersion, targets } : targets;
    const bundle = "bundled-" + digest(Buffer.from(JSON.stringify(identity))).slice(0, 32);
    const id = retry ? bundle + "-" + randomUUID() : bundle;
    const attempt = join(installation.directory, bundle + ".json");
    if (retry || !existsSync(attempt)) {
      try {
        await installation.prepare(id, async (directory) => {
          if (existsSync(attempt))
            await cp(attempt, attempt + ".before-retry-" + randomUUID(), {
              force: false,
              errorOnExist: true,
            });
          await writePluginStoreJson(attempt, { id, stage: "preparing" });
          if (fullSuite) {
            const manifestPath = join(directory, "package.json");
            const stagedManifest = await json(manifestPath);
            for (const { name } of targets) delete stagedManifest.dependencies[name];
            await writePluginStoreJson(manifestPath, stagedManifest);
            await rm(join(directory, "node_modules"), {
              recursive: true,
              force: true,
            });
            await installOfflineSuite(directory);
          } else await installBundled(directory);
        });
        await writePluginStoreJson(attempt, { id, stage: "prepared" });
      } catch (error) {
        if (error.message !== "PLUGIN_UPDATE_BUSY") {
          const diagnostic = /^[A-Z][A-Z0-9_]+$/.test(error.message)
            ? error.message
            : "GEA_BUNDLED_PREPARATION_FAILED";
          await writePluginStoreJson(attempt, { id, stage: "failed", diagnostic });
          await saveTrialFailure(profile, id, diagnostic, "preparation", targets).catch(() =>
            console.error("GEA_TRIAL_ARCHIVE_FAILED"),
          );
        }
      }
    }
  }
  await assertProfileWritersStopped(profile);
  const mounted =
    !(await installation.store.status()).pending && (await installation.verifiedMounted());
  const activateNewBundles =
    approvedRefresh?.scope === "windows-candidate" &&
    approvedRefresh.signedPredecessors.some((row) => row.head === marker?.coreHead)
      ? [genui]
      : [];
  return finishBoot(mounted || (await installation.beginBoot({ activateNewBundles })));
}

async function archiveBootCompanyUpdate(archive, original) {
  const temporary = archive + "." + randomUUID() + ".tmp";
  try {
    await writeFile(temporary, original, { flag: "wx", mode: 0o600 });
    try {
      await link(temporary, archive);
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
      const entry = await lstat(archive);
      if (entry.isFile() && !entry.isSymbolicLink() && (await readFile(archive)).equals(original))
        return;
      await link(temporary, archive + ".before-recovery-" + randomUUID());
    }
  } finally {
    await rm(temporary, { force: true });
  }
}

export async function prepareCompanyBoot(options) {
  const finish = async (result) => {
    if (options.workspace) await refreshCompanyCore({ ...options, installationProtocol: 1 });
    try {
      const desktopVersion = options.desktopVersion ?? process.env.GEA_DESKTOP_VERSION;
      const receipt = await readCompanyUpdate(result.profile);
      if (
        ["prepared", "installing"].includes(receipt?.phase) &&
        valid(desktopVersion) &&
        gte(desktopVersion, receipt.desktopVersion)
      ) {
        await assertProfileWritersStopped(result.profile);
        const path = companyUpdatePath(result.profile);
        const original = await readFile(path);
        if (JSON.stringify(JSON.parse(original)) !== JSON.stringify(receipt))
          throw Error("GEA_COMPANY_UPDATE_PLAN_CHANGED");
        const archive = join(
          result.profile,
          "gea/plugin-updates",
          "company-update-" + receipt.id + ".json",
        );
        await archiveBootCompanyUpdate(archive, original);
        if (!(await readFile(path)).equals(original))
          throw Error("GEA_COMPANY_UPDATE_PLAN_CHANGED");
        await writePluginStoreJson(path, {
          ...receipt,
          phase: "cancelled",
          diagnostic:
            receipt.phase === "installing"
              ? "PREVIOUS_INSTALLATION_INTERRUPTED"
              : "DESKTOP_SUCCESSOR_STARTED",
        });
      }
    } catch (error) {
      console.error("GEA_BOOT_COMPANY_UPDATE_DEFERRED", error.code ?? error.name);
    }
    return result;
  };
  await assertProfileWritersStopped(join(options.home, "profiles/desktop"));
  if (
    options.workspace &&
    !desktopCoreVersion.startsWith("0.2.") &&
    existsSync(join(options.home, "profiles/desktop/cordis.patch.yml"))
  )
    await refreshCompanyCore({ ...options, installationProtocol: 1, apply: false });
  if (options.recover) {
    const installation = new CompanyInstallation(
      join(options.home, "profiles/desktop"),
      options.manifest.core.head,
    );
    const selected = await installation.verifiedMounted().catch((error) => {
      if (error.message === "DATA_SCHEMA_INCOMPATIBLE") throw error;
      return null;
    });
    if (selected)
      return finish({
        schema: 1,
        profile: installation.profile,
        coreHead: installation.coreHead,
        graphId: selected.id,
        trial: false,
      });
  }
  try {
    return await finish(await prepareCompanyBootUpdate(options));
  } catch (error) {
    await assertProfileWritersStopped(join(options.home, "profiles/desktop"));
    const installation = new CompanyInstallation(
      join(options.home, "profiles/desktop"),
      options.manifest.core.head,
    );
    const selected = await installation.verifiedMounted().catch(() => null);
    if (!selected && error.message !== "PLUGIN_SELECTION_INVALID") throw error;
    const fallback = selected ?? (await installation.restoreBaselineSelection());
    return finish({
      schema: 1,
      profile: installation.profile,
      coreHead: installation.coreHead,
      graphId: fallback.id,
      trial: await companyBootTrial(installation, fallback),
      recovered: true,
    });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [root, support, seed] = process.argv.slice(2);
  const require = createRequire(join(root, "dsh/package.json"));
  const { resolveDshHome } = await import(
    pathToFileURL(require.resolve("@deepseek-ai/dsh-home-paths"))
  );
  const home = resolveDshHome();
  const workspace = process.argv
    .slice(5)
    .find((arg) => arg.startsWith("--workspace="))
    ?.slice(12);
  const manifest = await readCompanySeed(seed);
  await verifyCompanyCore(root, manifest.core);
  const legacyHomeIndex = process.argv.indexOf("--legacy-home", 5);
  if (legacyHomeIndex !== -1) {
    const migration = await migrateCompanyHome({
      legacyHome: resolveDshHome(process.argv[legacyHomeIndex + 1]),
      home,
      YAML: require("yaml"),
    });
    console.log("GEA_HOME_MIGRATION", migration);
  }
  const boot = await prepareCompanyBoot({
    root,
    support,
    seed,
    home,
    manifest,
    workspace,
    recover: process.argv.includes("--recover-installation"),
    retry: process.argv.includes("--retry-installation"),
  });
  console.log("GEA_INSTALLATION_BOOT", JSON.stringify(boot));
}
