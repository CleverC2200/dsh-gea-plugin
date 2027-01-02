import { createHash } from "node:crypto";
import {
  copyFile,
  lstat,
  mkdir,
  readFile,
  readdir,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { createRequire } from "node:module";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import {
  companyPackageNames,
  linkCompanySeedFiles,
  relocateCompanyLock,
} from "./company-archives.mjs";
import { relocateVirtualStore } from "./copy-graph.mjs";

const managed = new Set([
  ...companyPackageNames,
  "@cleverc2200/dsh-personal-memory",
  "@changfenhuang/dsh-genui",
]);
export const repairablePackage = (name) => managed.has(name);
const sha = (bytes) => createHash("sha256").update(bytes).digest("hex");
export const companyRepairInputs = ["package.json", "pnpm-lock.yaml", "pnpm-workspace.yaml"];
const normalized = (path) => path.replaceAll("\\", "/");
const within = (root, path) => {
  const value = normalized(relative(root, path));
  return value && value !== ".." && !value.startsWith("../") && !isAbsolute(value);
};

async function physicalFile(path) {
  if (!(await lstat(path)).isFile()) throw Error("GEA_REPAIR_FILE_UNAVAILABLE");
  return readFile(path);
}

export async function installedRepairFiles(directory) {
  const modules = join(directory, "node_modules");
  const directories = [""];
  const files = [];
  while (directories.length) {
    await Promise.all(
      directories.splice(-8).map(async (directory) => {
        const entries = await readdir(join(modules, directory), {
          withFileTypes: true,
        });
        for (const entry of entries) {
          const name = directory ? directory + "/" + entry.name : entry.name;
          if (entry.isDirectory()) directories.push(name);
          else if (entry.isFile() || entry.isSymbolicLink()) files.push(normalized(name));
        }
      }),
    );
  }
  return files.sort();
}

export async function companyRepairFiles(profile, directory, saved) {
  const home = resolve(profile, "../..");
  const inputs =
    saved ??
    (await Promise.all(companyRepairInputs.map((name) => physicalFile(join(directory, name)))));
  const [manifest, lock, workspace] = inputs;
  const current = JSON.parse(manifest);
  const dependencies = current.dependencies;
  if (
    !companyPackageNames.every((name) => typeof dependencies?.[name] === "string") ||
    Object.keys(dependencies).some((name) => !repairablePackage(name)) ||
    [
      "devDependencies",
      "optionalDependencies",
      "peerDependencies",
      "pnpm",
      "overrides",
      "resolutions",
    ].some((field) => Object.keys(current[field] ?? {}).length)
  )
    throw Error("GEA_REPAIR_DEPENDENCIES_UNSUPPORTED");
  for (const spec of Object.values(dependencies)) {
    const archive = spec.slice(5);
    if (
      !spec.startsWith("file:") ||
      !archive.endsWith(".tgz") ||
      !isAbsolute(archive) ||
      !(await lstat(archive)).isFile() ||
      ![
        join(home, "desktop-company-cache/archives"),
        join(profile, "gea/plugin-updates/cache"),
      ].some((root) => within(root, archive)) ||
      !within(await realpath(home), await realpath(archive))
    )
      throw Error("GEA_REPAIR_ARCHIVE_UNAVAILABLE");
  }
  return {
    home,
    manifest,
    lock,
    workspace,
    dependencies,
    hashes: inputs.map(sha),
  };
}

export async function installCompanyRepair({
  root,
  profile,
  directory,
  stage,
  expected,
  store,
  inputs,
  nodeLinker,
}) {
  const files = await companyRepairFiles(profile, directory, inputs);
  if (expected && files.hashes.some((hash, index) => hash !== expected[index]))
    throw Error("GEA_REPAIR_INPUT_CHANGED");
  const anchor = join(root, "dsh/node_modules/@deepseek-ai/dsh/package.json");
  const require = createRequire(anchor);
  const YAML = require("yaml");
  const cached = await realpath(store);
  if (basename(cached) !== "v11" || !within(await realpath(files.home), cached))
    throw Error("GEA_REPAIR_STORE_UNAVAILABLE");
  const lock = YAML.parse(files.lock.toString("utf8"));
  const importer = lock.importers?.["."]?.dependencies;
  if (!importer || Object.keys(importer).length !== Object.keys(files.dependencies).length)
    throw Error("GEA_REPAIR_LOCK_INVALID");
  const replacements = Object.entries(files.dependencies).map(([name, specifier]) => {
    const dependency = importer[name];
    const source = /^file:.+?\.tgz(?=\(|$)/.exec(dependency?.version)?.[0];
    if (
      !source ||
      dependency.specifier !== specifier ||
      !source.endsWith(basename(specifier.slice(5)))
    )
      throw Error("GEA_REPAIR_LOCK_INVALID");
    return [source, "file:" + normalized(relative(stage, specifier.slice(5)))];
  });
  const relocated = relocateCompanyLock(lock, replacements);
  for (const [name, specifier] of Object.entries(files.dependencies))
    relocated.importers["."].dependencies[name].specifier = specifier;
  await writeFile(join(stage, "package.json"), files.manifest, { mode: 0o600 });
  await writeFile(join(stage, "pnpm-workspace.yaml"), files.workspace, {
    mode: 0o600,
  });
  await writeFile(join(stage, "pnpm-lock.yaml"), YAML.stringify(relocated), {
    mode: 0o600,
  });
  const hoisted = process.platform === "win32" && nodeLinker === "hoisted";
  const temporaryStore = join(stage, "repair-store");
  const { runProfilePnpm } = await import(
    pathToFileURL(require.resolve("@deepseek-ai/dsh-plugin-manager/operations"))
  );
  let result;
  try {
    if (hoisted) {
      const index = join(cached, "index.db");
      const before = await lstat(index);
      if (
        !before.isFile() ||
        (await lstat(index + "-wal").catch((error) => {
          if (error.code === "ENOENT") return null;
          throw error;
        }))
      )
        throw Error("GEA_REPAIR_STORE_UNAVAILABLE");
      await mkdir(join(temporaryStore, "v11/files"), {
        recursive: true,
        mode: 0o700,
      });
      await copyFile(index, join(temporaryStore, "v11/index.db"));
      await linkCompanySeedFiles(join(cached, "files"), join(temporaryStore, "v11/files"));
      const after = await lstat(index);
      if (before.size !== after.size || before.mtimeMs !== after.mtimeMs)
        throw Error("GEA_REPAIR_STORE_UNAVAILABLE");
    }
    result = await runProfilePnpm(
      {
        dir: stage,
        cwd: stage,
        home: files.home,
        profile: "desktop",
        installAnchor: anchor,
      },
      [
        "install",
        "--offline",
        "--frozen-lockfile",
        "--trust-lockfile",
        "--ignore-scripts",
        "--ignore-pnpmfile",
        ...(hoisted ? ["--config.node-linker=hoisted"] : []),
        "--config.update-notifier=false",
        "--store-dir=" + (hoisted ? temporaryStore : dirname(cached)),
      ],
      {
        execution: "service",
        activateNewBundles: false,
        command: process.execPath,
        args: [
          "--expose-internals",
          join(dirname(root), "runtime/primary-runtime/dependencies/pnpm/bin/pnpm.mjs"),
        ],
        env: { ELECTRON_RUN_AS_NODE: "1", DSH_HOME: files.home },
        idleTimeoutMs: 30000,
      },
    );
  } finally {
    if (hoisted) await rm(temporaryStore, { recursive: true, force: true });
  }
  if (result.exitCode !== 0 || result.timedOut) throw Error("GEA_REPAIR_OFFLINE_INSTALL_FAILED");
  await relocateVirtualStore(stage);
  if (hoisted) {
    const path = join(stage, "node_modules/.modules.yaml");
    const metadata = YAML.parse(await readFile(path, "utf8"));
    metadata.storeDir = cached;
    await writeFile(path, YAML.stringify(metadata));
  }
  const versions = Object.fromEntries(
    await Promise.all(
      Object.keys(files.dependencies).map(async (name) => {
        const manifest = JSON.parse(
          await physicalFile(join(stage, "node_modules", name, "package.json")),
        );
        if (manifest.name !== name || typeof manifest.version !== "string")
          throw Error("GEA_REPAIR_PACKAGE_INVALID");
        return [name, manifest.version];
      }),
    ),
  );
  return { hashes: files.hashes, versions };
}
