import { lstat, readFile, readdir, mkdir, writeFile, rename, rm, realpath } from "node:fs/promises";
import { join, resolve } from "node:path";
import { randomUUID, createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { physicalFs } from "./physical-fs.mjs";
import { companyPackageNames } from "./company-archives.mjs";
import { parseCompanyUpdate } from "./company-update.mjs";
import {
  preparationWorkerStopped,
  recoverPluginStoreLock,
  withPluginStoreLock,
} from "./plugin-store-lock.mjs";
import { writePluginStoreJson } from "./plugin-store.mjs";

const automatic = /^channel-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const companyAutomatic =
  /^(?:desktop-)?[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$|^bundled-[a-f0-9]{32}(?:-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})?$/i;
const trashName = /^gc-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const stageName = /^staging-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const baselineStageName = /^baseline-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const legacyModulesName = /^legacy-node_modules-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const mountBackupName = /^mount-before-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const managedCompanyNames = new Set([...companyPackageNames, "@cleverc2200/dsh-personal-memory"]);
const preparationEntries = new Set([
  "node_modules",
  "packages",
  "package.json",
  "pnpm-lock.yaml",
  "pnpm-workspace.yaml",
  "activation.json",
  "version.json",
  "layer.json",
  "preparation-failure.json",
  ".plugin-manager",
]);
const stagingPayloads = ["node_modules", "packages", "before-node_modules"];
export const companyModuleIdentity = async (path) => {
  const entry = await lstat(path, { bigint: true }).catch((error) => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
  return entry?.isDirectory() && !entry.isSymbolicLink()
    ? { device: String(entry.dev), inode: String(entry.ino) }
    : null;
};
export async function companyModulesMatch(profile, directory, identities) {
  const modules = join(profile, "node_modules");
  const target = join(directory, "node_modules");
  if (process.platform === "win32" && identities) {
    const profileIdentity = await companyModuleIdentity(modules);
    const snapshot = await companyModuleIdentity(target);
    return (
      profileIdentity !== null &&
      snapshot !== null &&
      isDeepStrictEqual(identities, { profile: profileIdentity, snapshot })
    );
  }
  return (await realpath(modules)) === (await realpath(target));
}
const optional = async (file) => {
  try {
    return JSON.parse((await readFile(file, "utf8")).replace(/^\uFEFF/, ""));
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
};
async function directory(path) {
  const s = await lstat(path);
  if (!s.isDirectory() || s.isSymbolicLink()) throw Error("PLUGIN_STORAGE_UNSAFE_PATH");
}
async function receiptFile(path) {
  const metadata = await lstat(path).catch((error) => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
  if (!metadata) return null;
  if (!metadata.isFile() || metadata.isSymbolicLink()) throw Error("INVALID_RECEIPT");
  return optional(path);
}
async function ownedReceipt(root, ...parts) {
  try {
    for (let index = 0; index < parts.length; index++)
      await directory(join(root, ...parts.slice(0, index)));
    return await receiptFile(join(root, ...parts));
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
}
function completedOperation(operation, id, versions) {
  if (
    operation?.schema !== 2 ||
    operation.id !== id ||
    operation.installationId !== id ||
    operation.stage !== "completed"
  )
    return false;
  const targets = operation.targets ?? [operation];
  const proofs = operation.targets ? operation.completionProofs : [operation.completionProof];
  return (
    Array.isArray(targets) &&
    targets.length > 0 &&
    Array.isArray(proofs) &&
    targets.length === proofs.length &&
    targets.every((target, index) => {
      const proof = proofs[index];
      return (
        companyPackageNames.includes(target.packageName) &&
        typeof target.targetVersion === "string" &&
        versions[target.packageName] === target.targetVersion &&
        /^[a-f0-9]{64}$/.test(target.targetSha256) &&
        typeof proof?.processIdentity === "string" &&
        proof.processIdentity !== operation.processIdentity &&
        proof.host?.kind === "active" &&
        proof.client?.kind === "observed" &&
        [proof.host, proof.client].every(
          (entry) =>
            entry.stamp?.name === target.packageName &&
            entry.stamp.version === target.targetVersion,
        ) &&
        proof.client.binding?.hostProcessIdentity === proof.processIdentity
      );
    })
  );
}
async function legacyCompanyOwned(store, path, id, receipt) {
  const activation = await receiptFile(join(path, "activation.json"));
  if (
    activation?.schema !== 1 ||
    !activation.source ||
    typeof activation.source !== "object" ||
    !companyPackageNames.every(
      (name) =>
        typeof activation.source.dependencies?.[name] === "string" &&
        typeof receipt.versions?.[name] === "string",
    )
  )
    return false;
  const lock = await readFile(join(path, "pnpm-lock.yaml")).catch((error) => {
    if (error.code === "ENOENT") return Buffer.alloc(0);
    throw error;
  });
  if (createHash("sha256").update(lock).digest("hex") !== receipt.lockSha256) return false;
  if (id.startsWith("bundled-")) {
    const attempt = await ownedReceipt(join(store.root, ".."), id.slice(0, 40) + ".json");
    return attempt?.id === id && attempt.stage === "prepared";
  }
  if (id.startsWith("desktop-")) {
    const operationId = id.slice("desktop-".length);
    for (const name of ["company-update-" + operationId + ".json", "company-update.json"]) {
      const record = await ownedReceipt(store.companyProfile, "gea", "plugin-updates", name);
      if (!record || record.id !== operationId) continue;
      const operation = parseCompanyUpdate(record);
      if (
        operation.phase === "completed" &&
        operation.targets.every(
          (target) =>
            receipt.versions[target.name] === target.version &&
            target.supportedCores.some((core) => core.head === store.companyCoreHead),
        )
      )
        return true;
    }
    return false;
  }
  return completedOperation(
    await ownedReceipt(
      store.companyProfile,
      "gea",
      "plugin-updates",
      "operations",
      id,
      "receipt.json",
    ),
    id,
    receipt.versions,
  );
}
async function failedCompanyMaterials(store, stage, attempt) {
  const baseline = baselineStageName.test(stage);
  const path = baseline ? join(store.root, "..", stage) : join(store.root, stage);
  await directory(path);
  const failurePath = join(path, "preparation-failure.json");
  const failure = await receiptFile(failurePath);
  const repairRecord = baseline ? "initialization-attempt.json" : "repair-attempt.json";
  const repairPath = join(path, repairRecord);
  const repair = await receiptFile(repairPath);
  const repairOwned = repair?.schema === 1 && repair.coreHead === store.companyCoreHead;
  const failureOwned =
    failure?.state === "failed" &&
    companyAutomatic.test(failure.id) &&
    failure.ownership?.schema === 1 &&
    failure.ownership.kind === "company-update" &&
    failure.ownership.coreHead === store.companyCoreHead;
  const writer = repairOwned ? repair.writer : failure?.writer;
  if (
    attempt &&
    (repairOwned || !failureOwned || failure.id !== attempt.id || writer?.token !== attempt.token)
  )
    return null;
  if (
    (!repairOwned && !failureOwned) ||
    writer?.stage !== stage ||
    (repairOwned &&
      writer.purpose === "maintenance" &&
      (await recoverPluginStoreLock(store.root, "repair")) === "busy") ||
    !(await preparationWorkerStopped(
      store.root,
      writer,
      (await lstat(repairOwned ? repairPath : failurePath)).mtimeMs,
    ))
  )
    return null;
  const contents = await readdir(path, { withFileTypes: true });
  if (
    contents.some(
      (item) =>
        item.isSymbolicLink() ||
        (!preparationEntries.has(item.name) &&
          !(
            repairOwned &&
            [
              repairRecord,
              "baseline.json",
              "before-node_modules",
              "restored-package.json",
              "restored-pnpm-lock.yaml",
              "restored-pnpm-workspace.yaml",
            ].includes(item.name)
          )),
    )
  )
    return null;
  return contents;
}
export async function releaseFailedManagedPayload(store, stage, attempt) {
  if (!store.companyCoreHead || !stageName.test(stage)) return;
  const contents = await failedCompanyMaterials(store, stage, attempt);
  for (const entry of contents ?? []) {
    if (entry.isDirectory() && stagingPayloads.includes(entry.name))
      await physicalFs.rm(join(store.root, stage, entry.name), { recursive: true, force: false });
  }
}
function protect(state, ids, depth = 0) {
  if (!state || typeof state !== "object" || depth > 8) return;
  for (const key of ["active", "previous", "verified", "booting", "pending"])
    if (typeof state[key] === "string") ids.add(state[key]);
  protect(state.upgradedFrom, ids, depth + 1);
}

async function mountedCompanyVersion(store, selected) {
  const marker = await ownedReceipt(store.companyProfile, "gea", "installation.json");
  return (
    marker?.schema === 1 &&
    marker.coreHead === store.companyCoreHead &&
    marker.graphId === selected.id &&
    (await companyModulesMatch(store.companyProfile, selected.path, marker.modules))
  );
}

function managedCompanyBackup(manifest) {
  return (
    companyPackageNames.every((name) => typeof manifest?.dependencies?.[name] === "string") &&
    Object.keys(manifest.dependencies).every((name) => managedCompanyNames.has(name)) &&
    [
      "devDependencies",
      "optionalDependencies",
      "peerDependencies",
      "pnpm",
      "overrides",
      "resolutions",
    ].every((key) => !Object.keys(manifest[key] ?? {}).length)
  );
}

async function companyLegacyModules(path, { dependencies }) {
  await directory(path);
  if (!(await lstat(join(path, ".modules.yaml"))).isFile()) return false;
  const installed = new Map(
    await Promise.all(
      Array.from(managedCompanyNames, async (name) => [
        name,
        await ownedReceipt(path, ...name.split("/"), "package.json"),
      ]),
    ),
  );
  return Array.from(installed).every(([name, pkg]) => {
    const spec = dependencies[name];
    if (!spec) return pkg === null;
    return (
      pkg?.name === name &&
      typeof pkg.version === "string" &&
      (spec === pkg.version ||
        (spec.startsWith("file:") && spec.endsWith("-" + pkg.version + ".tgz")))
    );
  });
}

function priorCompanyCore(marker, activeCore) {
  return (
    marker?.schema === 1 &&
    marker.coreHead !== activeCore &&
    /^[a-f0-9]{40}$/.test(marker.coreHead) &&
    (marker.graphId === "baseline" || companyAutomatic.test(marker.graphId))
  );
}

async function supersededCoreModules(installation, marker, action, dryRun) {
  const { coreHead, graphId } = marker;
  const old = join(installation, "..", coreHead);
  const plugins = join(old, "plugins");
  await directory(old);
  await directory(plugins);
  const lock = dryRun
    ? async (_path, operation) => operation()
    : (path, operation) => withPluginStoreLock(path, operation, { purpose: "maintenance" });
  return lock(plugins, () =>
    lock(join(plugins, "selection"), async () => {
      const state = await receiptFile(join(plugins, "selection.json"));
      if (
        state?.active !== graphId ||
        state.verified !== graphId ||
        state.pending ||
        state.booting ||
        state.error ||
        state.rollback ||
        state.referencesUncertain
      )
        return;
      const baseline = await ownedReceipt(old, "baseline", "baseline.json");
      if (baseline?.schema !== 1 || baseline.coreHead !== coreHead) return;
      const graphs = [["baseline", join(old, "baseline")]];
      const versions = join(plugins, "versions");
      try {
        await directory(versions);
        for (const { name } of await readdir(versions, { withFileTypes: true })) {
          if (!companyAutomatic.test(name)) continue;
          const receipt = await ownedReceipt(versions, name, "version.json").catch(() => null);
          if (
            receipt?.id === name &&
            receipt.state === "prepared" &&
            receipt.pinned !== true &&
            receipt.testPlugin !== true &&
            receipt.ownership?.schema === 1 &&
            receipt.ownership.kind === "company-update" &&
            receipt.ownership.coreHead === coreHead
          )
            graphs.push([name, join(versions, name)]);
        }
      } catch (error) {
        if (error.code !== "ENOENT") return;
      }
      if (!graphs.some(([id]) => id === graphId)) return;
      for (const [id, path] of graphs) {
        if (!managedCompanyBackup(await ownedReceipt(path, "package.json").catch(() => null)))
          continue;
        const modules = join(path, "node_modules");
        const entry = await lstat(modules).catch((error) => {
          if (error.code === "ENOENT") return null;
          throw error;
        });
        if (entry?.isDirectory() && !entry.isSymbolicLink())
          await action(modules, coreHead + "/" + id + "/node_modules", "old-core");
      }
      const predecessors = [];
      for (const { name } of await readdir(old, { withFileTypes: true })) {
        if (!mountBackupName.test(name)) continue;
        const manifest = await ownedReceipt(old, name, "package.json").catch(() => null);
        if (!managedCompanyBackup(manifest)) continue;
        const marker = await ownedReceipt(old, name, "installation.json").catch(() => null);
        if (priorCompanyCore(marker, coreHead)) predecessors.push(marker);
      }
      return predecessors;
    }),
  );
}

export async function preserveBootFailure(store, path, id) {
  const diagnostic = join(path, "boot-failure.json");
  const entry = await lstat(diagnostic).catch((error) => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
  if (!entry) return;
  if (!entry.isFile()) throw Error("PLUGIN_STORAGE_UNSAFE_PATH");
  const history = join(store.root, "boot-failures");
  await mkdir(history, { recursive: true, mode: 0o700 });
  await directory(history);
  const original = await readFile(diagnostic);
  const target = join(history, id + ".json");
  try {
    await writeFile(target, original, { flag: "wx", mode: 0o600 });
  } catch (error) {
    if (error.code !== "EEXIST" || !(await lstat(target)).isFile()) throw error;
    if (!(await readFile(target)).equals(original))
      await writeFile(join(history, id + "." + randomUUID() + ".json"), original, {
        flag: "wx",
        mode: 0o600,
      });
  }
}

export async function collectPluginStorage(
  store,
  {
    canCollect = async () => true,
    collectCores = !store.companyCoreHead,
    dryRun = false,
    repairId,
  } = {},
) {
  let plan;
  try {
    const withLock = dryRun ? async (action) => action() : store.withLock.bind(store);
    const withSelectionLock = dryRun
      ? async (action) => action()
      : (action) => store.withSelectionLock(action, { purpose: "maintenance" });
    plan = await withLock(
      async () =>
        withSelectionLock(async () => {
          await directory(store.root);
          const state = await store.status();
          if (
            state.booting ||
            state.error ||
            state.referencesUncertain ||
            state.active !== state.verified
          )
            return { skipped: "boot-not-verified" };

          const selected = await store.selected();
          let companyCoreHead;
          if (store.companyCoreHead) {
            await directory(store.baseline);
            const baseline = await ownedReceipt(
              store.companyProfile,
              "gea",
              "installations",
              store.companyCoreHead,
              "baseline",
              "baseline.json",
            );
            if (
              baseline?.schema !== 1 ||
              !/^[a-f0-9]{40}$/.test(store.companyCoreHead) ||
              baseline.coreHead !== store.companyCoreHead ||
              resolve(store.root) !==
                join(
                  store.companyProfile,
                  "gea",
                  "installations",
                  store.companyCoreHead,
                  "plugins",
                ) ||
              resolve(store.baseline) !== join(store.root, "..", "baseline")
            )
              return { skipped: "invalid-company-ownership" };
            companyCoreHead = baseline.coreHead;
          }
          const eligible = async (path, id, receipt) => {
            if (
              receipt?.id !== id ||
              receipt.state !== "prepared" ||
              receipt.pinned === true ||
              receipt.testPlugin === true
            )
              return false;
            if (companyCoreHead) {
              if (
                !managedCompanyBackup(await ownedReceipt(path, "package.json")) ||
                !companyAutomatic.test(id) ||
                (receipt.layout === "layered"
                  ? receipt.coreDataSchema !== store.dataSchema
                  : receipt.dataSchema !== store.dataSchema)
              )
                return false;
              if (receipt.ownership) {
                if (
                  receipt.ownership.schema !== 1 ||
                  receipt.ownership.kind !== "company-update" ||
                  receipt.ownership.coreHead !== companyCoreHead
                )
                  return false;
              } else if (!(await legacyCompanyOwned(store, path, id, receipt))) return false;
            } else if (!automatic.test(id)) return false;
            return canCollect(path, id, receipt);
          };
          const update = await optional(join(store.root, "update-state.json"));
          if (["downloading", "installing", "restarting"].includes(update?.phase))
            return { skipped: "update-in-progress" };
          const mounted =
            companyCoreHead &&
            !state.pending &&
            (await mountedCompanyVersion(store, selected).catch(() => false));
          const onlyCurrent =
            mounted &&
            repairId === state.active &&
            !state.rollback &&
            !selected.receipt?.testPlugin;
          const retainedState = onlyCurrent ? { ...state, previous: null } : state;
          if (!dryRun && onlyCurrent && state.previous != null)
            await writePluginStoreJson(join(store.root, "selection.json"), retainedState);
          const ids = new Set(["baseline"]);
          protect(retainedState, ids);
          if (typeof update?.pending === "string" && update.phase === "pending")
            ids.add(update.pending);
          const versions = join(store.root, "versions"),
            trash = join(store.root, "trash");
          let versionEntries;
          try {
            await directory(versions);
            versionEntries = await readdir(versions, { withFileTypes: true });
          } catch (error) {
            if (error.code !== "ENOENT") throw error;
            versionEntries = [];
          }
          if (!dryRun) {
            await mkdir(trash, { recursive: true, mode: 0o700 });
            await directory(trash);
          }
          const candidates = [];
          const retained = [];
          for (const entry of versionEntries) {
            const id = entry.name;
            if (ids.has(id) || !entry.isDirectory() || entry.isSymbolicLink()) {
              retained.push(id);
              continue;
            }
            const path = join(versions, id);
            try {
              await directory(path);
              const receiptPath = join(path, "version.json");
              const receipt = await receiptFile(receiptPath);
              if (!(await eligible(path, id, receipt))) {
                retained.push(id);
                continue;
              }
              if (dryRun) {
                candidates.push({ id });
                continue;
              }
              if (companyCoreHead) await preserveBootFailure(store, path, id);
              const token = randomUUID(),
                target = join(trash, "gc-" + token),
                marker = target + ".json";
              await writeFile(
                marker,
                JSON.stringify({
                  schema: 1,
                  id,
                  token,
                  ...(companyCoreHead
                    ? { kind: "company-version", coreHead: companyCoreHead }
                    : {}),
                }),
                {
                  flag: "wx",
                  mode: 0o600,
                },
              );
              try {
                await rename(path, target);
                candidates.push({ id, path: target, marker });
              } catch (error) {
                await rm(marker, { force: true });
                throw error;
              }
            } catch {
              retained.push(id);
            }
          }
          const retire = async (source, id, kind) => {
            if (dryRun) {
              candidates.push({ id, kind });
              return;
            }
            const token = randomUUID();
            const path = join(trash, "gc-" + token);
            const marker = path + ".json";
            await writeFile(
              marker,
              JSON.stringify({ schema: 1, kind, id, token, coreHead: companyCoreHead }),
              { flag: "wx", mode: 0o600 },
            );
            try {
              await rename(source, path);
              candidates.push({ id, kind, path, marker });
            } catch {
              await rm(marker, { force: true });
            }
          };
          if (
            onlyCurrent &&
            state.active !== "baseline" &&
            managedCompanyBackup(
              await ownedReceipt(store.baseline, "package.json").catch(() => null),
            )
          ) {
            const modules = join(store.baseline, "node_modules");
            const physical = await lstat(modules).catch((error) => {
              if (error.code === "ENOENT") return null;
              throw error;
            });
            if (physical?.isDirectory() && !physical.isSymbolicLink())
              await retire(modules, "baseline/node_modules", "baseline");
          }
          const priorCores = new Map();
          if (onlyCurrent) {
            const installation = join(store.root, "..");
            const entries = await readdir(installation, { withFileTypes: true });
            const backups = new Map();
            const legacyDirectories = entries.filter(
              (entry) =>
                legacyModulesName.test(entry.name) &&
                entry.isDirectory() &&
                !entry.isSymbolicLink(),
            );
            const legacyIds = new Set(
              legacyDirectories.map((entry) => entry.name.slice("legacy-node_modules-".length)),
            );
            const historicalBackups = [];
            for (const { name } of entries) {
              if (!mountBackupName.test(name)) continue;
              const id = name.slice("mount-before-".length);
              const manifest = await ownedReceipt(installation, name, "package.json").catch(
                () => null,
              );
              const managed = managedCompanyBackup(manifest) ? manifest : null;
              backups.set(id, managed);
              const marker = await ownedReceipt(installation, name, "installation.json").catch(
                () => false,
              );
              if (marker === null && !legacyIds.has(id)) historicalBackups.push(managed);
              if (managed && priorCompanyCore(marker, companyCoreHead))
                priorCores.set(marker.coreHead, marker);
            }
            const unpaired = [...legacyIds].filter((id) => !backups.has(id));
            if (unpaired.length === 1 && historicalBackups.length === 1)
              backups.set(unpaired[0], historicalBackups[0]);
            for (const { name } of legacyDirectories) {
              const source = join(installation, name);
              const backup = backups.get(name.slice("legacy-node_modules-".length));
              if (!backup || !(await companyLegacyModules(source, backup).catch(() => false)))
                continue;
              await retire(source, name, "legacy");
            }
            for (const marker of priorCores.values()) {
              const ancestors = await supersededCoreModules(
                installation,
                marker,
                retire,
                dryRun,
              ).catch(() => []);
              for (const ancestor of ancestors ?? [])
                if (ancestor.coreHead !== companyCoreHead && !priorCores.has(ancestor.coreHead))
                  priorCores.set(ancestor.coreHead, ancestor);
            }
          }
          if (companyCoreHead)
            for (const entry of [
              ...(await readdir(store.root, { withFileTypes: true })).filter((item) =>
                stageName.test(item.name),
              ),
              ...(await readdir(join(store.root, ".."), { withFileTypes: true })).filter((item) =>
                baselineStageName.test(item.name),
              ),
            ]) {
              if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
              const path = baselineStageName.test(entry.name)
                ? join(store.root, "..", entry.name)
                : join(store.root, entry.name);
              try {
                const contents = await failedCompanyMaterials(store, entry.name);
                if (!contents) {
                  retained.push(entry.name);
                  continue;
                }
                for (const item of contents) {
                  if (
                    !stagingPayloads.includes(item.name) ||
                    !item.isDirectory() ||
                    item.isSymbolicLink()
                  )
                    continue;
                  const id = entry.name + "/" + item.name;
                  if (dryRun) {
                    candidates.push({ id, kind: "staging" });
                    continue;
                  }
                  const token = randomUUID(),
                    target = join(trash, "gc-" + token),
                    marker = target + ".json";
                  await writeFile(
                    marker,
                    JSON.stringify({
                      schema: 1,
                      kind: "staging",
                      id,
                      token,
                      coreHead: companyCoreHead,
                    }),
                    {
                      flag: "wx",
                      mode: 0o600,
                    },
                  );
                  try {
                    await rename(join(path, item.name), target);
                    candidates.push({ id, kind: "staging", path: target, marker });
                  } catch {
                    await rm(marker, { force: true });
                  }
                }
              } catch {
                retained.push(entry.name);
              }
            }
          const coreIds = new Set();
          let coreInventoryValid = true;
          try {
            if ((await readdir(store.root)).some((name) => name.startsWith("staging-")))
              coreInventoryValid = false;
            for (const entry of await readdir(versions, { withFileTypes: true })) {
              if (!entry.isDirectory() || entry.isSymbolicLink()) {
                coreInventoryValid = false;
                continue;
              }
              const receipt = await optional(join(versions, entry.name, "version.json"));
              if (!receipt || receipt.id !== entry.name) {
                coreInventoryValid = false;
                continue;
              }
              if (receipt.coreId) coreIds.add(receipt.coreId);
            }
            const preparedCore = await store.corePromise;
            if (preparedCore) coreIds.add(preparedCore.id);
            const cores = join(store.root, "cores");
            try {
              await directory(cores);
            } catch (error) {
              if (error.code !== "ENOENT") throw error;
            }
            if (!dryRun && collectCores && coreInventoryValid)
              for (const entry of await readdir(cores).catch((error) => {
                if (error.code === "ENOENT") return [];
                throw error;
              })) {
                if (!/^[a-f0-9]{64}$/.test(entry) || coreIds.has(entry)) continue;
                const path = join(cores, entry);
                await directory(path);
                const metadata = await optional(join(path, "core.json"));
                if (
                  metadata?.schema !== 1 ||
                  metadata.id !== entry ||
                  !/^[a-f0-9]{64}$/.test(metadata.archiveSha256 ?? "")
                )
                  continue;
                const token = randomUUID(),
                  target = join(trash, "gc-" + token),
                  marker = target + ".json";
                await writeFile(
                  marker,
                  JSON.stringify({ schema: 1, kind: "core", id: entry, token }),
                  { flag: "wx", mode: 0o600 },
                );
                try {
                  await rename(path, target);
                  candidates.push({ id: entry, kind: "core", path: target, marker });
                } catch {
                  await rm(marker, { force: true });
                }
              }
          } catch {
            coreInventoryValid = false;
          }

          for (const entry of await readdir(trash, { withFileTypes: true }).catch((error) => {
            if (error.code === "ENOENT") return [];
            throw error;
          })) {
            if (!trashName.test(entry.name) || !entry.isDirectory() || entry.isSymbolicLink())
              continue;
            const path = join(trash, entry.name);
            if (candidates.some((c) => c.path === path)) continue;
            try {
              await directory(path);
              const marker = path + ".json";
              const stat = await lstat(marker);
              if (!stat.isFile() || stat.isSymbolicLink()) continue;
              const owner = await optional(marker);
              if (owner?.schema === 1 && entry.name === "gc-" + owner.token) {
                if (
                  owner.kind === "core" &&
                  collectCores &&
                  coreInventoryValid &&
                  /^[a-f0-9]{64}$/.test(owner.id) &&
                  !coreIds.has(owner.id)
                )
                  candidates.push({ id: owner.id, kind: "core", path, marker });
                else if (
                  owner.kind === "staging" &&
                  companyCoreHead &&
                  owner.coreHead === companyCoreHead &&
                  typeof owner.id === "string" &&
                  (stageName.test(owner.id.split("/")[0]) ||
                    baselineStageName.test(owner.id.split("/")[0])) &&
                  stagingPayloads.includes(owner.id.split("/")[1]) &&
                  owner.id.split("/").length === 2 &&
                  (await failedCompanyMaterials(store, owner.id.split("/")[0]))
                )
                  candidates.push({ id: owner.id, kind: "staging", path, marker });
                else if (
                  owner.kind === "baseline" &&
                  onlyCurrent &&
                  state.active !== "baseline" &&
                  owner.coreHead === companyCoreHead &&
                  owner.id === "baseline/node_modules"
                )
                  candidates.push({ id: owner.id, kind: "baseline", path, marker });
                else if (
                  owner.kind === "old-core" &&
                  onlyCurrent &&
                  owner.coreHead === companyCoreHead &&
                  typeof owner.id === "string" &&
                  /^([a-f0-9]{40})\/([\w-]+)\/node_modules$/.test(owner.id) &&
                  priorCores.has(owner.id.split("/")[0])
                )
                  candidates.push({ id: owner.id, kind: "old-core", path, marker });
                else if (
                  owner.kind === "legacy" &&
                  onlyCurrent &&
                  owner.coreHead === companyCoreHead &&
                  typeof owner.id === "string" &&
                  legacyModulesName.test(owner.id)
                )
                  candidates.push({ id: owner.id, kind: "legacy", path, marker });
                else if (
                  owner.kind === "company-version" &&
                  companyCoreHead &&
                  owner.coreHead === companyCoreHead &&
                  companyAutomatic.test(owner.id) &&
                  !ids.has(owner.id)
                )
                  candidates.push({ id: owner.id, path, marker });
                else if (
                  owner.kind === undefined &&
                  !ids.has(owner.id) &&
                  (await eligible(path, owner.id, await receiptFile(join(path, "version.json"))))
                ) {
                  if (companyCoreHead) await preserveBootFailure(store, path, owner.id);
                  candidates.push({ id: owner.id, path, marker });
                }
              }
            } catch {}
          }
          return { candidates, retained };
        }),
      { purpose: "maintenance" },
    );
  } catch (error) {
    return {
      skipped: error.message === "PLUGIN_UPDATE_BUSY" ? "store-busy" : "invalid-storage-state",
      removed: [],
      failed: [],
    };
  }
  if (plan.skipped) return { ...plan, removed: [], failed: [] };
  if (dryRun)
    return {
      removed: [],
      failed: [],
      candidates: plan.candidates.map((item) => item.id),
      retained: plan.retained,
    };

  const removed = [],
    coresRemoved = [],
    stagingRemoved = [],
    failed = [];
  for (const item of plan.candidates) {
    try {
      await physicalFs.rm(item.path, { recursive: true, force: false, maxRetries: 0 });
      await rm(item.marker, { force: true });
      (item.kind === "core"
        ? coresRemoved
        : item.kind === "staging"
          ? stagingRemoved
          : removed
      ).push(item.id);
    } catch {
      failed.push(item.id);
    }
  }
  return { removed, coresRemoved, stagingRemoved, failed, retained: plan.retained };
}

export async function pruneUnreferencedArchives(graph) {
  let declarations = "";
  for (const name of ["package.json", "pnpm-workspace.yaml", "pnpm-lock.yaml"]) {
    try {
      declarations += "\n" + (await readFile(join(graph, name), "utf8"));
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
  }
  const root = join(graph, "packages");
  let entries;
  try {
    entries = await readdir(root, { withFileTypes: true });
  } catch (error) {
    if (error.code === "ENOENT") return [];
    throw error;
  }
  await directory(root);
  const removed = [];
  for (const entry of entries) {
    if (
      entry.isFile() &&
      /^[a-f0-9]{64}\.tgz$/.test(entry.name) &&
      !declarations.includes(entry.name)
    ) {
      await rm(join(root, entry.name));
      removed.push(entry.name);
    }
  }
  return removed;
}
