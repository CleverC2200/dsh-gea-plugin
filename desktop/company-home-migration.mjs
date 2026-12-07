import { constants } from "node:fs";
import {
  copyFile,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { companyPackageNames } from "./company-archives.mjs";
import { assertProfileWritersStopped } from "./company-gea-refresh.mjs";
import { previousWorkspaceBindings } from "./company-workspace.mjs";

const profile = "profiles/desktop";
const patch = join(profile, "cordis.patch.yml");
const savedPaths = [
  "settings.yaml",
  "sessions",
  "attachments",
  "storages",
  ".agent-presets",
  "agent-plugins",
  join(profile, "gea/approval-drafts"),
  join(profile, "gea/dms-orders"),
  join(profile, "gea/analysis-snapshots"),
];
const stat = (file) =>
  lstat(file, { bigint: true }).catch((error) => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
const inside = (root, path) => {
  const part = relative(root, path);
  return part === "" || (!isAbsolute(part) && part !== ".." && !part.startsWith(".." + sep));
};
const readJson = async (file) => JSON.parse((await readFile(file, "utf8")).replace(/^\uFEFF/, ""));

async function physical(root, path) {
  const canonical = await realpath(path);
  if (!inside(root, canonical) || relative(path, canonical) !== "")
    throw Error("GEA_HOME_MIGRATION_PATH_UNSAFE");
}

async function companyInstallation(legacyHome) {
  const directory = join(legacyHome, profile);
  const marker = join(directory, "gea/installation.json");
  const receipt = join(directory, "gea/bootstrap/receipt.json");
  const proof = (await stat(marker)) ? marker : (await stat(receipt)) ? receipt : null;
  if (!proof) return false;
  await physical(legacyHome, proof);
  const record = await readJson(proof);
  if (
    proof === marker
      ? record.schema !== 1 ||
        !/^[a-f0-9]{40}$/.test(record.coreHead) ||
        !/^(baseline|[a-f0-9-]{36})$/.test(record.graphId)
      : record.status !== "installed"
  )
    return false;
  const manifest = join(directory, "package.json");
  await physical(legacyHome, manifest);
  const { dependencies } = await readJson(manifest);
  return companyPackageNames.every((name) => Object.hasOwn(dependencies ?? {}, name));
}

async function inventory(legacyHome) {
  const entries = [];
  async function scan(path) {
    const source = join(legacyHome, path);
    const info = await stat(source);
    if (!info) return;
    await physical(legacyHome, source);
    if (info.isDirectory()) {
      entries.push({ path, directory: true });
      for (const child of (await readdir(source)).sort()) {
        if (child !== "session.lock" && !child.endsWith(".tmp")) await scan(join(path, child));
      }
    } else {
      if (!info.isFile()) throw Error("GEA_HOME_MIGRATION_PATH_UNSAFE");
      entries.push({
        path,
        size: info.size,
        changed: info.ctimeNs,
        modified: info.mtimeNs,
        inode: info.ino,
      });
    }
  }
  for (const path of [...savedPaths, patch]) await scan(path);
  return entries;
}

function relocatedPatch(text, YAML, legacyHome) {
  const document = YAML.parseDocument(text, {
    customTags: [{ tag: "tag:yaml.org,2002:js", resolve: (source) => source }],
  });
  if (document.errors.length || !YAML.isSeq(document.contents))
    throw Error("GEA_HOME_MIGRATION_CONFIG_INVALID");
  for (const row of document.contents.items) {
    if (!YAML.isMap(row)) throw Error("GEA_HOME_MIGRATION_CONFIG_INVALID");
    if (row.get("id") !== "gea-proof" && row.get("name") !== "@cleverc2200/gea-dsh-prototype")
      continue;
    const config = row.get("config", true);
    config?.delete("runtimeDir");
    for (const key of previousWorkspaceBindings) config?.delete(key);
    const updates = config?.get("pluginUpdates", true);
    if (YAML.isMap(updates)) {
      for (const key of ["source", "core", "installationProtocol"]) updates.delete(key);
    }
    if (!YAML.isMap(updates) || !updates.items.length) config?.delete("pluginUpdates");
  }
  const result = document.toString();
  assertPortableConfig(result, legacyHome);
  return result;
}

function assertPortableConfig(text, legacyHome) {
  const normalized = (value) => value.replace(/\\+/g, "/").toLowerCase();
  if (normalized(text).includes(normalized(legacyHome)))
    throw Error("GEA_HOME_MIGRATION_CONFIG_REFERENCES_LEGACY_HOME");
}

export async function migrateCompanyHome({ legacyHome, home, YAML }) {
  if (![legacyHome, home].every(isAbsolute)) throw Error("GEA_HOME_MIGRATION_PATH_UNSAFE");
  const destination = await stat(home);
  if (destination) {
    if (!destination.isDirectory()) throw Error("GEA_HOME_MIGRATION_PATH_UNSAFE");
    await physical(resolve(home), home);
    return "existing";
  }
  if (inside(legacyHome, home) || inside(home, legacyHome))
    throw Error("GEA_HOME_MIGRATION_PATH_UNSAFE");
  if (!(await stat(legacyHome))) return "fresh";
  await physical(resolve(legacyHome), legacyHome);
  if (!(await companyInstallation(legacyHome))) return "fresh";
  await assertProfileWritersStopped(join(legacyHome, profile));
  const before = await inventory(legacyHome);
  await mkdir(dirname(home), { recursive: true, mode: 0o700 });
  await physical(resolve(dirname(home)), dirname(home));
  const stage = await mkdtemp(home + ".import-");
  try {
    for (const entry of before) {
      const source = join(legacyHome, entry.path);
      const target = join(stage, entry.path);
      await physical(legacyHome, source);
      if (entry.directory) await mkdir(target, { recursive: true, mode: 0o700 });
      else {
        await mkdir(dirname(target), { recursive: true, mode: 0o700 });
        if (entry.path === patch) {
          const text = relocatedPatch(await readFile(source, "utf8"), YAML, legacyHome);
          await writeFile(target, text, { flag: "wx", mode: 0o600 });
        } else {
          if (entry.path === "settings.yaml")
            assertPortableConfig(await readFile(source, "utf8"), legacyHome);
          await copyFile(source, target, constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE);
        }
      }
    }
    if (!isDeepStrictEqual(before, await inventory(legacyHome)))
      throw Error("GEA_HOME_MIGRATION_SOURCE_CHANGED");
    if (await stat(home)) throw Error("GEA_HOME_MIGRATION_DESTINATION_EXISTS");
    await rename(stage, home);
    return "migrated";
  } finally {
    await rm(stage, { recursive: true, force: true });
  }
}
