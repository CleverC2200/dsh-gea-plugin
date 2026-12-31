import { mkdir, readFile, writeFile, rename, lstat, realpath, symlink, rm } from "node:fs/promises";
import { join, relative, isAbsolute, resolve } from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { createRequire } from "node:module";
import { PluginStore, writePluginStoreJson } from "./plugin-store.mjs";
import { materializeGraph } from "./core-layer.mjs";
import { copyGraphEntry, relocateVirtualStore } from "./copy-graph.mjs";
import { saveTrialFailure } from "./company-startup.mjs";
import { companyPackageNames } from "./company-archives.mjs";
import { companyUpdatePath, readCompanyUpdate } from "./company-update.mjs";
import {
  companyRepairFiles,
  repairablePackage,
  companyRepairInputs,
  installCompanyRepair,
  installedRepairFiles,
} from "./company-repair.mjs";
import {
  collectPluginStorage,
  preserveBootFailure,
  companyModuleIdentity,
  companyModulesMatch,
} from "./plugin-storage.mjs";

const graphFields = [
  "dependencies",
  "devDependencies",
  "optionalDependencies",
  "peerDependencies",
  "peerDependenciesMeta",
  "overrides",
  "resolutions",
  "pnpm",
  "packageManager",
];
const graphValues = (manifest) =>
  Object.fromEntries(
    graphFields.filter((key) => Object.hasOwn(manifest, key)).map((key) => [key, manifest[key]]),
  );
const rolledBackSelection = (selection, id) =>
  selection.rollback?.operationId === id &&
  selection.active !== id &&
  selection.pending === null &&
  (selection.booting === null || selection.booting === selection.active);
const json = async (path) => {
  const value = JSON.parse((await readFile(path, "utf8")).replace(/^\uFEFF/, ""));
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw Error("GEA_INSTALLATION_RECORD_INVALID");
  return value;
};
const optional = async (path) =>
  readFile(path).catch((error) => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
const damagedSelection = (error) =>
  error instanceof SyntaxError ||
  ["ENOENT", "ENOTDIR", "ELOOP"].includes(error.code) ||
  [
    "GEA_INSTALLATION_INCOMPLETE",
    "GEA_INSTALLATION_RECORD_INVALID",
    "PLUGIN_RECORD_INVALID",
    "GEA_INSTALLATION_ACTIVATION_INVALID",
    "GEA_INSTALLATION_BASE_CHANGED",
    "GEA_INSTALLATION_CORE_MISMATCH",
    "GEA_INSTALLATION_VERSION_REJECTED",
    "PLUGIN_VERSION_NOT_PREPARED",
    "DATA_SCHEMA_INCOMPATIBLE",
    "PLUGIN_LAYER_INVALID",
    "CORE_LAYOUT_INVALID",
    "CORE_ID_INVALID",
    "CORE_CACHE_INVALID",
    "CORE_CACHE_UNSAFE",
  ].includes(error.message);
const restorableReceipt = (receipt, id, coreHead, dataSchema) =>
  receipt?.id === id &&
  receipt.state === "prepared" &&
  receipt.dataSchema === dataSchema &&
  !receipt.testPlugin &&
  !receipt.pinned &&
  receipt.ownership?.schema === 1 &&
  receipt.ownership.kind === "company-update" &&
  receipt.ownership.coreHead === coreHead;
const toRepairHash = (bytes) => createHash("sha256").update(bytes).digest("hex");
const inside = (root, path) => {
  const value = relative(root, path);
  return (
    value === "" ||
    (!isAbsolute(value) && value !== ".." && !value.startsWith("../") && !value.startsWith("..\\"))
  );
};

let lastTrialStatus;
const genuiActivationFailures = new Set([
  "GENUI_ACTIVATION_FAILED",
  "GENUI_RUNTIME_TIMEOUT",
  "GENUI_RESTART_REQUIRED",
]);

export class CompanyInstallation {
  constructor(profile, coreHead) {
    if (!isAbsolute(profile) || !/^[a-f0-9]{40}$/.test(coreHead))
      throw Error("GEA_INSTALLATION_INPUT_REQUIRED");
    this.profile = profile;
    this.coreHead = coreHead;
    this.directory = join(profile, "gea/installations", coreHead);
    this.store = new PluginStore({
      data: this.directory,
      baseline: join(this.directory, "baseline"),
      companyCoreHead: coreHead,
      companyProfile: profile,
    });
  }
  async initialize(prepare, { inherit = true } = {}) {
    if (await optional(join(this.directory, "baseline/baseline.json"))) return;
    await mkdir(this.directory, { recursive: true, mode: 0o700 });
    await this.store.withLock(async (owner, lockPath) => {
      if (await optional(join(this.directory, "baseline/baseline.json"))) return;
      const stageName = "baseline-" + randomUUID();
      const stage = join(this.directory, stageName);
      const writer = { ...owner, stage: stageName };
      await writePluginStoreJson(lockPath, writer);
      await mkdir(stage, { mode: 0o700 });
      await writePluginStoreJson(join(stage, "initialization-attempt.json"), {
        schema: 1,
        coreHead: this.coreHead,
        writer,
      });
      const inheritedModules =
        inherit && process.platform === "win32"
          ? await companyModuleIdentity(join(this.profile, "node_modules"))
          : null;
      if (inherit) {
        await materializeGraph({ path: this.profile }, stage);
        await relocateVirtualStore(stage, { sourceDirectory: this.profile });
      } else {
        const manifest = await json(join(this.profile, "package.json"));
        for (const field of ["dependencies", "devDependencies", "optionalDependencies"])
          for (const [name, spec] of Object.entries(manifest[field] ?? {})) {
            if (companyPackageNames.includes(name)) delete manifest[field][name];
            else if (typeof spec === "string" && /^(file|link):/.test(spec)) {
              const separator = spec.indexOf(":") + 1;
              manifest[field][name] =
                spec.slice(0, separator) + resolve(this.profile, spec.slice(separator));
            }
          }
        await writePluginStoreJson(join(stage, "package.json"), manifest);
        const workspace = await optional(join(this.profile, "pnpm-workspace.yaml"));
        if (workspace) await writeFile(join(stage, "pnpm-workspace.yaml"), workspace);
        const lock = await optional(join(this.profile, "pnpm-lock.yaml"));
        if (lock) await writeFile(join(stage, "pnpm-lock.yaml"), lock);
      }
      const preparation = await prepare?.(stage);
      await relocateVirtualStore(stage);
      await this.validate(stage);
      await writePluginStoreJson(join(stage, "baseline.json"), {
        schema: 1,
        coreHead: this.coreHead,
        ...(inheritedModules && (!prepare || preparation?.inherited === true)
          ? { inheritedModules }
          : {}),
      });
      await rename(stage, this.store.baseline);
      await rm(join(this.store.baseline, "initialization-attempt.json"), {
        force: true,
      });
    });
  }
  async validate(directory) {
    if (
      process.platform === "win32" &&
      resolve(directory) !== resolve(this.profile) &&
      !(await companyModuleIdentity(join(directory, "node_modules")))
    )
      throw Error("GEA_INSTALLATION_INCOMPLETE");
    const manifest = await json(join(directory, "package.json"));
    const load = createRequire(join(directory, "package.json"));
    const modulesRoot = await realpath(join(directory, "node_modules"));
    for (const name of companyPackageNames) {
      const pkg = await json(join(directory, "node_modules", name, "package.json"));
      if (!manifest.dependencies?.[name] || pkg.name !== name || typeof pkg.version !== "string")
        throw Error("GEA_INSTALLATION_INCOMPLETE");
      for (const entry of [name, name + "/client"]) {
        let resolved;
        try {
          resolved = await realpath(load.resolve(entry));
        } catch (error) {
          if (["MODULE_NOT_FOUND", "ERR_PACKAGE_PATH_NOT_EXPORTED", "ENOENT"].includes(error.code))
            throw Error("GEA_INSTALLATION_INCOMPLETE");
          throw error;
        }
        if (!inside(modulesRoot, resolved)) throw Error("GEA_INSTALLATION_INCOMPLETE");
      }
    }
  }
  async prepare(
    id,
    install,
    signal,
    { testPlugin = false, commitActivation, replacePending } = {},
  ) {
    const source = graphValues(await json(join(this.profile, "package.json")));
    const receipt = await this.store.prepare({
      id,
      signal,
      queueActivation: true,
      testPlugin,
      replacePending,
      commitActivation,
      install: async (stage, controls) => {
        const manifest = await json(join(this.profile, "package.json"));
        if (!isDeepStrictEqual(graphValues(manifest), source))
          throw Error("GEA_INSTALLATION_BASE_CHANGED");
        await writePluginStoreJson(join(stage, "package.json"), manifest);
        const workspace = await optional(join(this.profile, "pnpm-workspace.yaml"));
        if (workspace) await writeFile(join(stage, "pnpm-workspace.yaml"), workspace);
        await install(stage, controls);
        await this.validate(stage);
        await writePluginStoreJson(join(stage, "activation.json"), {
          schema: 1,
          source,
        });
      },
    });
    return receipt;
  }
  async preparationIdle() {
    return (await this.store.recoverPreparation()) !== "busy";
  }
  async hasPendingActivation() {
    const state = await this.store.status();
    return state.pending != null || (state.booting != null && state.booting !== state.verified);
  }
  async pendingTestPluginActivation() {
    const { pending } = await this.store.status();
    return (await this.store.isTestPluginVersion(pending)) ? pending : null;
  }
  async hasTestPluginActivation() {
    const { pending, booting, verified } = await this.store.status();
    return (
      (await this.store.isTestPluginVersion(pending)) ||
      (booting !== verified && (await this.store.isTestPluginVersion(booting)))
    );
  }
  async activationState(id) {
    const selection = await this.store.status();
    return selection.pending === id
      ? "pending"
      : selection.active === id
        ? "active"
        : rolledBackSelection(selection, id)
          ? "rolled-back"
          : "unavailable";
  }
  async recoverRollback(id) {
    return this.store.withSelectionLock(async () => {
      const selection = await this.store.status();
      if (!rolledBackSelection(selection, id)) return false;
      await this.failOperation(id, selection.rollback.diagnostic);
      return true;
    });
  }
  async validateSelection(id) {
    const selected = await this.store.selected(id);
    if (id !== "baseline" && (await optional(join(selected.path, "boot-failure.json"))))
      throw Error("GEA_INSTALLATION_VERSION_REJECTED");
    if (id === "baseline") {
      const baseline = await json(join(selected.path, "baseline.json"));
      if (baseline.schema !== 1 || baseline.coreHead !== this.coreHead)
        throw Error("GEA_INSTALLATION_CORE_MISMATCH");
    } else if (selected.receipt.ownership?.coreHead !== this.coreHead)
      throw Error("GEA_INSTALLATION_CORE_MISMATCH");
    await this.validate(selected.path);
    return selected;
  }
  async recoverSelection() {
    const current = await this.store.status();
    if ((current.dataSchema ?? 1) !== this.store.dataSchema)
      throw Error("DATA_SCHEMA_INCOMPATIBLE");
    if (!current.pending) {
      try {
        await this.validateSelection(current.active);
        return;
      } catch (error) {
        if (!damagedSelection(error)) throw error;
      }
    }
    return this.store.withSelectionLock(async () => {
      let state = await this.store.status();
      if ((state.dataSchema ?? 1) !== this.store.dataSchema)
        throw Error("DATA_SCHEMA_INCOMPATIBLE");
      const saveRecovery = async (next) => {
        const path = join(this.store.root, "selection.json");
        const original = await optional(path);
        if (original)
          await writeFile(path + ".before-recovery-" + randomUUID(), original, {
            flag: "wx",
            mode: 0o600,
          });
        await writePluginStoreJson(path, next);
        state = next;
      };
      if (state.pending) {
        let diagnostic;
        try {
          const selected = await this.validateSelection(state.pending);
          const activation = await json(join(selected.path, "activation.json"));
          const current = graphValues(await json(join(this.profile, "package.json")));
          if (activation.schema !== 1 || !activation.source)
            throw Error("GEA_INSTALLATION_ACTIVATION_INVALID");
          if (!isDeepStrictEqual(activation.source, current))
            throw Error("GEA_INSTALLATION_BASE_CHANGED");
        } catch (error) {
          if (!damagedSelection(error)) throw error;
          diagnostic = /^[A-Z][A-Z0-9_]+$/.test(error.message)
            ? error.message
            : "GEA_INSTALLATION_CANDIDATE_DAMAGED";
        }
        if (diagnostic) {
          const id = state.pending;
          await saveRecovery({
            ...state,
            pending: null,
            rollback: { operationId: id, diagnostic },
            error: diagnostic,
          });
          await this.failOperation(id, diagnostic);
        }
      }
      try {
        await this.validateSelection(state.active);
        return;
      } catch (error) {
        if (!damagedSelection(error)) throw error;
      }
      const damaged = state.active;
      const candidates = [...new Set([state.verified, state.previous, "baseline"])];
      for (const id of candidates) {
        if (!id || id === damaged || id === state.rollback?.operationId) continue;
        try {
          await this.validateSelection(id);
        } catch {
          continue;
        }
        const diagnostic = "GEA_INSTALLATION_ACTIVE_DAMAGED";
        await saveRecovery({
          ...state,
          active: id,
          previous: null,
          verified: null,
          booting: null,
          rollback: { operationId: damaged, diagnostic },
          error: diagnostic,
        });
        await this.failOperation(damaged, diagnostic);
        return;
      }
      throw Error("GEA_INSTALLATION_RECOVERY_UNAVAILABLE");
    });
  }
  async beginBoot({ activatePending = true, activateNewBundles = [] } = {}) {
    await this.preparationIdle();
    await this.recoverSelection();
    const before = await this.store.status();
    const selected = await this.store.beginBoot({ activatePending });
    if (before.booting && before.active !== selected.id)
      await this.failOperation(before.active, "PREVIOUS_BOOT_INTERRUPTED");
    await this.mount(selected, { activateNewBundles });
    return selected;
  }
  async restoreBaselineSelection() {
    const baseline = await json(join(this.store.baseline, "baseline.json"));
    if (baseline.schema !== 1 || baseline.coreHead !== this.coreHead)
      throw Error("GEA_INSTALLATION_CORE_MISMATCH");
    await this.validate(this.store.baseline);
    await this.store.withSelectionLock(async () => {
      try {
        await this.store.status();
        return;
      } catch (error) {
        if (error.message !== "PLUGIN_SELECTION_INVALID") throw error;
      }
      const path = join(this.store.root, "selection.json");
      const original = await readFile(path);
      await writeFile(path + ".before-recovery-" + randomUUID(), original, {
        flag: "wx",
        mode: 0o600,
      });
      await writePluginStoreJson(path, {
        active: "baseline",
        verified: null,
        previous: null,
        booting: null,
        pending: null,
        dataSchema: this.store.dataSchema,
        referencesUncertain: true,
        error: "PLUGIN_SELECTION_INVALID",
      });
    });
    return this.beginBoot({ activatePending: false });
  }
  async verifiedMounted() {
    const state = await this.store.status();
    if ((state.dataSchema ?? 1) !== this.store.dataSchema) throw Error("DATA_SCHEMA_INCOMPATIBLE");
    if (!state.verified || state.active !== state.verified) return null;
    const marker = await json(join(this.profile, "gea/installation.json"));
    if (marker.schema !== 1 || marker.coreHead !== this.coreHead || marker.graphId !== state.active)
      return null;
    const selected = await this.store.selected();
    const directory = await realpath(selected.path);
    if (!inside(await realpath(this.directory), directory)) return null;
    if (
      selected.id === "baseline" &&
      (await json(join(directory, "baseline.json"))).coreHead !== this.coreHead
    )
      return null;
    if (!(await this.mountedModules(selected, marker))) return null;
    if (
      !isDeepStrictEqual(
        graphValues(await json(join(this.profile, "package.json"))),
        graphValues(await json(join(directory, "package.json"))),
      )
    )
      return null;
    await this.validate(directory);
    if (process.platform === "win32") await this.validate(this.profile);
    return selected;
  }
  async mountedModules(selected, marker) {
    const directory = await realpath(selected.path);
    if (!inside(await realpath(this.directory), directory)) return false;
    if (marker?.schema !== 1 || marker.coreHead !== this.coreHead || marker.graphId !== selected.id)
      return false;
    const modules = join(this.profile, "node_modules");
    const target = join(directory, "node_modules");
    const matches = await companyModulesMatch(this.profile, directory, marker.modules).catch(
      (error) => {
        if (["ENOENT", "ENOTDIR", "ELOOP"].includes(error.code)) return false;
        throw error;
      },
    );
    if (!matches) return false;
    if (process.platform !== "win32" || !marker.modules) return true;
    try {
      await this.validate(this.profile);
      for (const name of [
        ...companyPackageNames,
        ...((await optional(join(target, "@changfenhuang/dsh-genui/package.json")))
          ? ["@changfenhuang/dsh-genui"]
          : []),
      ])
        if (
          (await json(join(modules, name, "package.json"))).version !==
          (await json(join(target, name, "package.json"))).version
        )
          return false;
    } catch (error) {
      if (!damagedSelection(error)) throw error;
      return false;
    }
    return true;
  }
  async cancelGenui(id) {
    await this.store.withSelectionLock(async () => {
      const state = await this.store.status();
      if (state.pending !== id || state.booting || state.active !== state.verified)
        throw Error("GENUI_SELECTION_CHANGED");
      await writePluginStoreJson(join(this.store.root, "selection.json"), {
        ...state,
        pending: null,
      });
    });
  }
  async beginGenui(id) {
    const state = await this.store.status();
    if (state.pending !== id || state.active !== state.verified || state.booting)
      throw Error("GENUI_SELECTION_CHANGED");
    await this.validateSelection(id);
    const selected = await this.store.beginBoot({ activatePending: true });
    if (selected.id !== id) throw Error("GENUI_SELECTION_CHANGED");
    await this.mount(selected, { genuiOnly: true });
  }
  async restoreGenui(id, diagnostic) {
    const reason = genuiActivationFailures.has(diagnostic) ? diagnostic : "GENUI_ACTIVATION_FAILED";
    const fallback = await this.store.failBoot(reason, id);
    if (fallback === null || fallback === id) throw Error("GENUI_RECOVERY_UNCONFIRMED");
    await this.mount(await this.validateSelection(fallback), { genuiOnly: true });
    return reason;
  }
  async mount(
    selected,
    { restoreModules = false, genuiOnly = false, activateNewBundles = [] } = {},
  ) {
    const directory = await realpath(selected.path);
    if (!inside(await realpath(this.directory), directory))
      throw Error("GEA_INSTALLATION_PATH_INVALID");
    await this.validate(directory);
    const modules = join(this.profile, "node_modules");
    const target = join(directory, "node_modules");
    const entry = await lstat(modules).catch((error) => {
      if (error.code === "ENOENT") return null;
      throw error;
    });
    const actual = entry ? await realpath(modules).catch(() => null) : null;
    const marker = await optional(join(this.profile, "gea/installation.json"));
    let mounted;
    try {
      mounted = marker && JSON.parse(marker.toString("utf8"));
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
    }
    if (!genuiOnly && !restoreModules && (await this.mountedModules(selected, mounted))) return;
    const current = await optional(join(this.profile, "package.json"));
    const previousLock = await optional(join(this.profile, "pnpm-lock.yaml"));
    const mountId = randomUUID();
    const recovery = join(this.directory, "mount-before-" + mountId);
    await mkdir(recovery, { mode: 0o700 });
    for (const [name, bytes] of [
      ["package.json", current],
      ["pnpm-lock.yaml", previousLock],
      ["installation.json", marker],
    ])
      if (bytes)
        await writeFile(join(recovery, name), bytes, {
          flag: "wx",
          mode: 0o600,
        });
    const windows = process.platform === "win32";
    if (entry?.isSymbolicLink()) {
      if (actual && !inside(await realpath(join(this.profile, "gea/installations")), actual))
        throw Error("GEA_INSTALLATION_LINK_UNOWNED");
    } else if (entry && !entry.isDirectory()) throw Error("GEA_INSTALLATION_PATH_INVALID");
    let replaced;
    let replacedOwned = entry?.isSymbolicLink();
    let switchModules = actual !== (await realpath(target));
    if (windows) {
      const baseline =
        selected.id === "baseline" ? await json(join(directory, "baseline.json")) : null;
      const identity = await companyModuleIdentity(modules);
      replacedOwned =
        replacedOwned ||
        (mounted?.schema === 1 &&
          mounted.coreHead === this.coreHead &&
          identity !== null &&
          isDeepStrictEqual(mounted.modules?.profile, identity));
      const inherited =
        !marker &&
        identity !== null &&
        isDeepStrictEqual(baseline?.inheritedModules, identity) &&
        isDeepStrictEqual(
          graphValues(await json(join(this.profile, "package.json"))),
          graphValues(await json(join(directory, "package.json"))),
        ) &&
        isDeepStrictEqual(previousLock, await optional(join(directory, "pnpm-lock.yaml")));
      switchModules = !inherited;
    }
    const manifest = current ? JSON.parse(current.toString("utf8").replace(/^\uFEFF/, "")) : {};
    const graph = await json(join(directory, "package.json"));
    const merged = { ...manifest };
    for (const key of graphFields) {
      if (Object.hasOwn(graph, key)) merged[key] = graph[key];
      else delete merged[key];
    }
    if (!current) merged.dsh = graph.dsh;
    for (const name of activateNewBundles) {
      const bundles = merged.dsh?.profile?.bundles;
      if (
        graph.dependencies?.[name] &&
        !manifest.dependencies?.[name] &&
        Array.isArray(bundles) &&
        !bundles.includes(name)
      )
        bundles.push(name);
    }
    const lock = await optional(join(directory, "pnpm-lock.yaml"));
    const undo = [];
    const restoreFiles = [];
    const replaceFile = async (name, original, replace) => {
      const path = join(this.profile, name);
      const restore = join(recovery, "restore-" + name);
      if (original) {
        await writeFile(restore, original, { mode: 0o600, flag: "wx" });
        restoreFiles.push(restore);
      }
      await replace(path);
      undo.push(async () => {
        await rename(path, join(recovery, "failed-" + name));
        if (original) await rename(restore, path);
      });
    };
    try {
      if (genuiOnly) {
        if (!windows || !replacedOwned || entry?.isSymbolicLink())
          throw Error("GENUI_GRAPH_NOT_OWNED");
        const name = "@changfenhuang/dsh-genui";
        const live = join(modules, name);
        const source = join(target, name);
        const saved = join(recovery, "previous-genui");
        const next = join(recovery, "candidate-genui");
        for (const dir of [live, source]) {
          if (
            (await realpath(dir)).toLowerCase() !== dir.toLowerCase() ||
            !(await lstat(dir)).isDirectory()
          )
            throw Error("GENUI_PATH_INVALID");
        }
        const allowed = (pkg) => {
          const copy = graphValues(pkg);
          copy.dependencies = { ...copy.dependencies };
          delete copy.dependencies[name];
          return copy;
        };
        if (
          !isDeepStrictEqual(allowed(manifest), allowed(graph)) ||
          !manifest.dsh.profile.bundles.includes(name)
        )
          throw Error("GENUI_GRAPH_CHANGED");
        const from = await json(join(live, "package.json"));
        const to = await json(join(source, "package.json"));
        if (
          from.name !== name ||
          to.name !== name ||
          Object.keys(to.dependencies ?? {}).length ||
          !isDeepStrictEqual(from.dependencies, to.dependencies) ||
          !isDeepStrictEqual(from.dsh, to.dsh) ||
          !isDeepStrictEqual(from.peerDependencies, to.peerDependencies)
        )
          throw Error("GENUI_RESTART_REQUIRED");
        await copyGraphEntry(source, next);
        await rename(live, saved);
        undo.push(() => rename(saved, live));
        await rename(next, live);
        undo.push(() => rename(live, next));
      } else if (switchModules) {
        const next = join(recovery, "candidate-node_modules");
        if (windows) await copyGraphEntry(target, next);
        else await symlink(target, next, "dir");
        if (entry) {
          replaced =
            windows || replacedOwned
              ? join(recovery, "node_modules")
              : join(this.directory, "legacy-node_modules-" + mountId);
          await rename(modules, replaced);
          undo.push(() => rename(replaced, modules));
        }
        await rename(next, modules);
        undo.push(() => rename(modules, next));
        if (windows)
          await relocateVirtualStore(this.profile, {
            sourceDirectory: directory,
          });
      }
      await replaceFile("package.json", current, (path) => writePluginStoreJson(path, merged));
      if (lock) {
        const temporary = join(recovery, "next-pnpm-lock.yaml");
        await writeFile(temporary, lock, { mode: 0o600, flag: "wx" });
        await replaceFile("pnpm-lock.yaml", previousLock, (path) => rename(temporary, path));
      }
      await mkdir(join(this.profile, "gea"), { recursive: true, mode: 0o700 });
      await writePluginStoreJson(join(this.profile, "gea/installation.json"), {
        schema: 1,
        coreHead: this.coreHead,
        graphId: selected.id,
        ...(windows
          ? {
              modules: {
                profile: await companyModuleIdentity(modules),
                snapshot: await companyModuleIdentity(target),
              },
            }
          : {}),
      });
    } catch (error) {
      for (const restore of undo.reverse()) await restore();
      throw error;
    }
    for (const file of restoreFiles) await rm(file);
    if (replaced && replacedOwned) await rm(replaced, { recursive: true, force: true });
  }
  async confirmRuntime(proofs, signal) {
    signal?.throwIfAborted();
    const selected = await this.store.selected();
    const pending = async (stage, packageName) => {
      if (selected.id === process.env.GEA_TRIAL_GRAPH) {
        const key = JSON.stringify([this.profile, selected.id, stage, packageName]);
        if (lastTrialStatus !== key) {
          lastTrialStatus = key;
          const usage = process.cpuUsage();
          await writePluginStoreJson(
            join(this.profile, "gea/plugin-updates/trial-observation.json"),
            {
              operationId: selected.id,
              id: process.env.GEA_TRIAL_ATTEMPT,
              pid: process.pid,
              stage,
              packageName,
              timestamp: new Date().toISOString(),
              elapsedMs: Math.round(performance.now()),
              durationMs: Math.round((usage.user + usage.system) / 1000),
            },
          ).catch(() => {});
        }
      }
      return false;
    };
    const marker = await json(join(this.profile, "gea/installation.json"));
    if (!(await this.mountedModules(selected, marker))) return pending("mount-mismatch");
    const profile = await json(join(this.profile, "package.json"));
    const memory = "@cleverc2200/dsh-personal-memory";
    const genui = "@changfenhuang/dsh-genui";
    const required = [
      ...companyPackageNames,
      ...(profile.dependencies?.[genui] && profile.dsh?.profile?.bundles?.includes(genui)
        ? [genui]
        : []),
      ...(profile.dependencies?.[memory] && profile.dsh?.profile?.bundles?.includes(memory)
        ? [memory]
        : []),
    ];
    for (const name of required) {
      const manifest = await json(join(selected.path, "node_modules", name, "package.json"));
      const proof = proofs.find((row) => row.name === name);
      if (proof?.host.kind !== "active") return pending("host-missing", name);
      if (proof.client?.kind !== "observed") return pending("client-missing", name);
      if (proof.host.stamp.version !== manifest.version) return pending("host-version", name);
      if (proof.client.stamp.version !== manifest.version) return pending("client-version", name);
      if (
        (await realpath(proof.resolvedDir)) !==
        (await realpath(join(this.profile, "node_modules", name)))
      )
        return pending("module-directory", name);
    }
    const state = await this.store.status();
    if (state.active !== selected.id) return false;
    signal?.throwIfAborted();
    if (state.booting === selected.id) return this.store.confirmBoot(selected.id);
    return state.verified === selected.id && !state.booting;
  }
  async readRepair() {
    const path = join(this.directory, "repair.json");
    const entry = await lstat(path).catch((error) => {
      if (error.code === "ENOENT") return null;
      throw error;
    });
    if (!entry?.isFile()) return null;
    const repair = await json(path);
    if (
      repair.schema !== 1 ||
      repair.coreHead !== this.coreHead ||
      typeof repair.id !== "string" ||
      !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,100}$/.test(repair.id) ||
      typeof repair.store !== "string" ||
      !isAbsolute(repair.store) ||
      !Array.isArray(repair.hashes) ||
      repair.hashes.length !== 3 ||
      !repair.hashes.every((value) => /^[a-f0-9]{64}$/.test(value)) ||
      (repair.inputs != null &&
        (!Array.isArray(repair.inputs) ||
          repair.inputs.length !== repair.hashes.length ||
          !repair.inputs.every(
            (value, index) =>
              typeof value === "string" &&
              toRepairHash(Buffer.from(value, "base64")) === repair.hashes[index],
          ))) ||
      (repair.files != null &&
        (!Array.isArray(repair.files) ||
          !repair.files.every((file) => typeof file === "string"))) ||
      (repair.nodeLinker != null && repair.nodeLinker !== "hoisted") ||
      (repair.versionReceipt != null &&
        !restorableReceipt(
          repair.versionReceipt,
          repair.id,
          this.coreHead,
          this.store.dataSchema,
        )) ||
      !companyPackageNames.every((name) => typeof repair.versions?.[name] === "string") ||
      Object.entries(repair.versions).some(
        ([name, version]) =>
          !repairablePackage(name) || typeof version !== "string" || !version.trim(),
      )
    )
      throw Error("GEA_REPAIR_RECORD_INVALID");
    return repair;
  }
  async withRepairStage(operation, lockOptions) {
    return this.store.withLock(async (owner, lockPath) => {
      const stageName = "staging-" + randomUUID();
      const stage = join(this.store.root, stageName);
      const writer = { ...owner, stage: stageName };
      await writePluginStoreJson(lockPath, writer);
      await mkdir(stage, { mode: 0o700 });
      await writePluginStoreJson(join(stage, "repair-attempt.json"), {
        schema: 1,
        coreHead: this.coreHead,
        writer,
      });
      const result = await operation(stage);
      await rm(stage, { recursive: true, force: true });
      return result;
    }, lockOptions);
  }
  async prepareGenuiRepair(id, root, recovery) {
    if (!root || !id) throw Error("GENUI_REPAIR_UNAVAILABLE");
    const repair = await this.verifyOfflineRepair(root, installCompanyRepair, id, recovery);
    if (!repair || repair.id !== id || !repair.versionReceipt)
      throw Error("GENUI_REPAIR_UNAVAILABLE");
    return async () => {
      const selected = await this.verifiedMounted();
      if (selected?.id !== id || !isDeepStrictEqual(selected.receipt, repair.versionReceipt))
        throw Error("GENUI_SELECTION_CHANGED");
      const files = await companyRepairFiles(this.profile, selected.path);
      if (!isDeepStrictEqual(files.hashes, repair.hashes))
        throw Error("GEA_REPAIR_VERSION_CHANGED");
      await this.store.withSelectionLock(async () => {
        const state = await this.store.status();
        if (state.pending || state.booting || state.active !== id || state.verified !== id)
          throw Error("GENUI_SELECTION_CHANGED");
        await writePluginStoreJson(join(this.directory, "repair.json"), repair);
      });
    };
  }
  async settledGenuiRollback(state, candidate, recovery) {
    const previous = state.rollback?.operationId;
    if (
      !candidate ||
      !previous ||
      previous !== state.previous ||
      previous === candidate ||
      previous === state.active ||
      state.active !== state.verified ||
      state.rollback.diagnostic !== state.error
    )
      return false;
    const receipt = await json(
      join(this.profile, "gea/plugin-updates/operations", previous, "receipt.json"),
    );
    if (receipt.stage === "failed" && genuiActivationFailures.has(state.error)) {
      if (
        !recovery?.processIdentity ||
        !receipt.processIdentity ||
        receipt.processIdentity === recovery.processIdentity ||
        receipt.id !== previous ||
        receipt.installationId !== previous ||
        receipt.diagnostic !== state.error ||
        receipt.packageName !== "@changfenhuang/dsh-genui" ||
        receipt.completionProof ||
        receipt.targets?.length ||
        receipt.managedTargets?.length ||
        state.booting ||
        state.referencesUncertain ||
        state.pending !== candidate
      )
        return false;
      const mounted = await this.verifiedMounted();
      if (!mounted || mounted.id !== state.active) return false;
      const repair = await this.readRepair();
      if (
        !repair ||
        repair.id !== mounted.id ||
        !repair.versions[receipt.packageName] ||
        repair.versions[receipt.packageName] === receipt.targetVersion
      )
        return false;
      const files = await companyRepairFiles(this.profile, mounted.path);
      if (!isDeepStrictEqual(files.hashes, repair.hashes)) return false;
      const current = await json(
        join(mounted.path, "node_modules", receipt.packageName, "package.json"),
      );
      if (current.version !== repair.versions[receipt.packageName] || !(await recovery.confirm()))
        return false;
      return isDeepStrictEqual(state, await this.store.status());
    }
    return (
      receipt.id === previous &&
      receipt.packageName === "@changfenhuang/dsh-genui" &&
      receipt.diagnostic === state.error &&
      (receipt.stage === "restored" ||
        (receipt.stage === "failed" && state.error === "PREVIOUS_BOOT_INTERRUPTED")) &&
      (await this.verifiedMounted())?.id === state.active
    );
  }
  async verifyOfflineRepair(root, install = installCompanyRepair, candidate = null, recovery) {
    const selected = candidate
      ? await this.validateSelection(candidate)
      : await this.verifiedMounted();
    const state = await this.store.status();
    if (
      !selected ||
      (candidate
        ? state.pending !== candidate || state.active !== state.verified
        : state.pending) ||
      state.booting ||
      state.referencesUncertain ||
      ((state.error || state.rollback) &&
        !(await this.settledGenuiRollback(state, candidate, recovery))) ||
      selected.core ||
      selected.receipt?.testPlugin
    )
      return null;
    const files = await companyRepairFiles(this.profile, selected.path);
    const require = createRequire(join(root, "dsh/package.json"));
    const modules = require("yaml").parse(
      await readFile(join(selected.path, "node_modules/.modules.yaml"), "utf8"),
    );
    const store = modules.storeDir;
    const nodeLinker =
      process.platform === "win32" && modules.nodeLinker === "hoisted" ? "hoisted" : undefined;
    if (typeof store !== "string" || !isAbsolute(store)) return null;
    return this.withRepairStage(
      async (stage) => {
        const { hashes, versions } = await install({
          root,
          profile: this.profile,
          directory: selected.path,
          stage,
          store,
          expected: files.hashes,
          nodeLinker,
        });
        await this.validate(stage);
        const current = Object.fromEntries(
          await Promise.all(
            Object.keys(files.dependencies).map(async (name) => [
              name,
              (await json(join(selected.path, "node_modules", name, "package.json"))).version,
            ]),
          ),
        );
        if (!isDeepStrictEqual(current, versions)) throw Error("GEA_REPAIR_VERSION_CHANGED");
        const installedFiles = await installedRepairFiles(selected.path);
        return this.store.withSelectionLock(async () => {
          if (!isDeepStrictEqual(state, await this.store.status())) return null;
          const repair = {
            schema: 1,
            coreHead: this.coreHead,
            id: selected.id,
            store,
            hashes,
            versions,
            inputs: [files.manifest, files.lock, files.workspace].map((value) =>
              value.toString("base64"),
            ),
            files: installedFiles,
            ...(nodeLinker ? { nodeLinker } : {}),
            ...(restorableReceipt(
              selected.receipt,
              selected.id,
              this.coreHead,
              this.store.dataSchema,
            )
              ? { versionReceipt: selected.receipt }
              : {}),
          };
          if (!candidate) await writePluginStoreJson(join(this.directory, "repair.json"), repair);
          return repair;
        });
      },
      { purpose: "maintenance", lockName: "repair" },
    );
  }
  async repairDamaged(root, install = installCompanyRepair) {
    const repair = await this.readRepair();
    if (!repair) return false;
    const statePath = join(this.store.root, "selection.json");
    const readSelection = async () =>
      (await optional(statePath))
        ? this.store.status().catch((error) => {
            if (error.message === "PLUGIN_SELECTION_INVALID") return null;
            throw error;
          })
        : null;
    const state = await readSelection();
    const marker = await json(join(this.profile, "gea/installation.json"));
    if (
      marker.schema !== 1 ||
      marker.coreHead !== this.coreHead ||
      marker.graphId !== repair.id ||
      (state &&
        ((state.booting && state.booting !== repair.id) ||
          state.active !== repair.id ||
          state.verified !== repair.id))
    )
      return false;
    const directory =
      repair.id === "baseline" ? this.store.baseline : join(this.store.root, "versions", repair.id);
    const entry = await lstat(directory);
    if (
      !entry.isDirectory() ||
      entry.isSymbolicLink() ||
      !inside(await realpath(this.directory), await realpath(directory))
    )
      return false;
    const baseline = repair.id === "baseline";
    const receiptPath = join(directory, baseline ? "baseline.json" : "version.json");
    const receiptBackup = baseline ? { schema: 1, coreHead: this.coreHead } : repair.versionReceipt;
    const inputs = repair.inputs?.map((value) => Buffer.from(value, "base64"));
    const changedInputs = inputs
      ? await Promise.all(
          companyRepairInputs.map(async (name, index) => {
            const path = join(directory, name);
            const metadata = await lstat(path).catch((error) => {
              if (error.code === "ENOENT") return null;
              throw error;
            });
            if (metadata && !metadata.isFile()) throw Error("GEA_REPAIR_FILE_UNAVAILABLE");
            return !(await optional(path))?.equals(inputs[index]);
          }),
        )
      : [];
    let restoreReceipt = false;
    if (receiptBackup) {
      try {
        const receipt = baseline
          ? await json(receiptPath)
          : (await this.store.selected(repair.id)).receipt;
        restoreReceipt = baseline
          ? receipt.schema !== 1 || receipt.coreHead !== this.coreHead
          : !isDeepStrictEqual(receipt, receiptBackup);
      } catch (error) {
        if (!damagedSelection(error)) throw error;
        restoreReceipt = true;
      }
    }
    let damaged;
    try {
      if (restoreReceipt) await this.validate(directory);
      else await this.validateSelection(repair.id);
      await readFile(join(directory, "node_modules/.modules.yaml"));
      for (const [name, version] of Object.entries(repair.versions)) {
        const pkg = await json(join(directory, "node_modules", name, "package.json"));
        if (pkg.name !== name || pkg.version !== version)
          throw Error("GEA_INSTALLATION_INCOMPLETE");
      }
      if (repair.files) {
        const actual = new Set(await installedRepairFiles(directory));
        if (repair.files.some((file) => !actual.has(file)))
          throw Error("GEA_INSTALLATION_INCOMPLETE");
      }
    } catch (error) {
      if (!damagedSelection(error)) throw error;
      damaged = error;
    }
    let restoreModules = false;
    if (
      process.platform === "win32" &&
      marker.modules &&
      repair.files &&
      (await companyModulesMatch(this.profile, directory, marker.modules))
    ) {
      try {
        const files = new Set(await installedRepairFiles(this.profile));
        restoreModules = repair.files.some((file) => !files.has(file));
      } catch (error) {
        if (!damagedSelection(error)) throw error;
        restoreModules = true;
      }
    }
    if (!damaged && !restoreReceipt && !changedInputs.includes(true) && state && !restoreModules)
      return false;
    return this.withRepairStage(async (stage) => {
      const rebuild = damaged || changedInputs.includes(true);
      if (rebuild) {
        const { versions } = await install({
          root,
          profile: this.profile,
          directory,
          stage,
          store: repair.store,
          expected: repair.hashes,
          inputs,
          nodeLinker: repair.nodeLinker,
        });
        if (!isDeepStrictEqual(repair.versions, versions))
          throw Error("GEA_REPAIR_VERSION_CHANGED");
        await this.validate(stage);
      }
      return this.store.withSelectionLock(async () => {
        const current = await readSelection();
        if (!isDeepStrictEqual(state, current)) return false;
        if (rebuild) {
          const modules = join(directory, "node_modules");
          const before = join(stage, "before-node_modules");
          const hasModules = await lstat(modules).catch((error) => {
            if (error.code === "ENOENT") return null;
            throw error;
          });
          if (hasModules && (!hasModules.isDirectory() || hasModules.isSymbolicLink()))
            throw Error("GEA_REPAIR_MODULES_UNSAFE");
          if (hasModules) await rename(modules, before);
          try {
            await rename(join(stage, "node_modules"), modules);
          } catch (error) {
            if (hasModules) await rename(before, modules);
            throw error;
          }
          for (const [index, name] of companyRepairInputs.entries()) {
            if (!changedInputs[index]) continue;
            const path = join(directory, name);
            const original = await optional(path);
            if (original)
              await writeFile(path + ".before-recovery-" + randomUUID(), original, {
                flag: "wx",
                mode: 0o600,
              });
            const restored = join(stage, "restored-" + name);
            await writeFile(restored, inputs[index], {
              flag: "wx",
              mode: 0o600,
            });
            await rename(restored, path);
          }
          if (repair.files)
            await writePluginStoreJson(join(this.directory, "repair.json"), {
              ...repair,
              files: await installedRepairFiles(directory),
            });
        }
        if (restoreReceipt) {
          const receipt = await lstat(receiptPath).catch((error) => {
            if (error.code === "ENOENT") return null;
            throw error;
          });
          if (receipt && !receipt.isFile()) throw Error("GEA_REPAIR_FILE_UNAVAILABLE");
          const original = await optional(receiptPath);
          if (original)
            await writeFile(receiptPath + ".before-recovery-" + randomUUID(), original, {
              flag: "wx",
              mode: 0o600,
            });
          await writePluginStoreJson(receiptPath, receiptBackup);
        }
        if (!state) {
          const original = await optional(statePath);
          if (original)
            await writeFile(statePath + ".before-recovery-" + randomUUID(), original, {
              flag: "wx",
              mode: 0o600,
            });
          await writePluginStoreJson(statePath, {
            active: repair.id,
            verified: repair.id,
            booting: null,
            pending: null,
            previous: null,
            referencesUncertain: true,
            dataSchema: this.store.dataSchema,
            error: null,
          });
        }
        if (restoreModules && !rebuild)
          await this.mount({ id: repair.id, path: directory }, { restoreModules: true });
        return true;
      });
    });
  }
  async collectGarbage({ repairRoot } = {}) {
    const repair = repairRoot
      ? await (async () => {
          const state = await this.store.status();
          const previousProof = await this.readRepair().catch(() => null);
          if (previousProof?.id === state.active && !state.previous) {
            const plan = await collectPluginStorage(this.store, {
              dryRun: true,
              repairId: state.active,
            });
            if (!plan.candidates?.length) return null;
          }
          return this.verifyOfflineRepair(repairRoot);
        })().catch((error) => {
          console.error("GEA_STORAGE_REPAIR_CHECK_DEFERRED", error.code ?? error.message);
          return null;
        })
      : null;
    return this.store.collectGarbage(repair?.id);
  }
  async rollback(reason, expectedId) {
    const previous = expectedId ?? (await this.store.status()).active;
    const fallback = await this.store.failBoot(reason, expectedId);
    if (fallback === null)
      return {
        status: "ignored",
        changed: false,
        fallback: (await this.store.status()).active,
      };
    if (fallback !== previous) await this.failOperation(previous, reason);
    return {
      status: fallback !== previous ? "restored" : "unavailable",
      changed: fallback !== previous,
      fallback,
    };
  }
  async failOperation(id, diagnostic) {
    await saveTrialFailure(this.profile, id, diagnostic, "failed").catch(() =>
      console.error("GEA_TRIAL_ARCHIVE_FAILED"),
    );
    const runtime = join(this.profile, "gea/plugin-updates");
    try {
      if (id !== "baseline") {
        const directory = join(this.store.root, "versions", id);
        const entry = await lstat(directory).catch((error) => {
          if (error.code === "ENOENT") return null;
          throw error;
        });
        if (entry?.isDirectory()) {
          await writeFile(
            join(directory, "boot-failure.json"),
            JSON.stringify({ id, diagnostic }) + "\n",
            { flag: "wx", mode: 0o600 },
          ).catch((error) => {
            if (error.code !== "EEXIST") throw error;
          });
          await preserveBootFailure(this.store, directory, id);
        }
      }
      const company = await readCompanyUpdate(this.profile);
      if (company && id === "desktop-" + company.id) {
        const path = companyUpdatePath(this.profile);
        await writeFile(path + ".before-boot-failure-" + randomUUID(), await readFile(path), {
          flag: "wx",
          mode: 0o600,
        });
        await writePluginStoreJson(path, {
          ...company,
          phase: "failed",
          diagnostic,
        });
      }
      const path = join(runtime, "operations", id, "receipt.json");
      const original = await optional(path);
      if (!original) return;
      const receipt = JSON.parse(original.toString("utf8"));
      if (receipt.id !== id || receipt.installationId !== id) return;
      await writeFile(
        join(runtime, "operations", id, "receipt.before-boot-failure-" + randomUUID() + ".json"),
        original,
        { flag: "wx", mode: 0o600 },
      );
      await writePluginStoreJson(path, {
        ...receipt,
        stage: "failed",
        diagnostic,
        completionProof: null,
        completionProofs: undefined,
        updatedAt: new Date().toISOString(),
      });
    } catch (error) {
      await writePluginStoreJson(
        join(this.directory, "operation-failure-" + randomUUID() + ".json"),
        { id, diagnostic, receiptDiagnostic: error.code ?? "INVALID_RECEIPT" },
      );
    }
  }
  async ownsModules(path) {
    const selected = await this.store.selected();
    const marker = await json(join(this.profile, "gea/installation.json"));
    return (
      (await realpath(path)) === (await realpath(join(this.profile, "node_modules"))) &&
      (await this.mountedModules(selected, marker))
    );
  }
}

export async function openCompanyInstallation(profile) {
  const marker = await optional(join(profile, "gea/installation.json"));
  if (!marker) return null;
  const record = JSON.parse(marker.toString("utf8"));
  if (record.schema !== 1) throw Error("GEA_INSTALLATION_STATE_INVALID");
  const installation = new CompanyInstallation(profile, record.coreHead);
  await installation.ownsModules(join(profile, "node_modules")).then((owned) => {
    if (!owned) throw Error("GEA_INSTALLATION_GRAPH_MISMATCH");
  });
  return installation;
}
