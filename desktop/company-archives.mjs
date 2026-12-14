import { createHash, randomUUID } from "node:crypto";
import { link, lstat, mkdir, open, readFile, readdir, rename, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { basename, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

export const companyPackageNames = Object.freeze([
  "@cleverc2200/dsh-agent-workbench",
  "dsh-agent-manage",
  "@cleverc2200/gea-dsh-prototype",
]);

const genui = "@changfenhuang/dsh-genui";
const hash = (bytes) => createHash("sha256").update(bytes).digest("hex");

export function relocateCompanyLock(lock, replacements) {
  let text = JSON.stringify(lock);
  for (const [before, after] of replacements)
    text = text.replaceAll(JSON.stringify(before).slice(1, -1), JSON.stringify(after).slice(1, -1));
  return JSON.parse(text);
}

export async function linkCompanySeedFiles(source, target) {
  for (const root of [source, target]) {
    const entry = await lstat(root);
    if (!entry.isDirectory() || entry.isSymbolicLink()) throw Error("GEA_SEED_STORE_UNSAFE_PATH");
  }
  for (const prefix of await readdir(source, { withFileTypes: true })) {
    if (!/^[a-f0-9]{2}$/.test(prefix.name) || !prefix.isDirectory())
      throw Error("GEA_PREVIOUS_STORE_UNSUPPORTED");
    const directory = join(target, prefix.name);
    await mkdir(directory, { recursive: true, mode: 0o700 });
    if (!(await lstat(directory)).isDirectory()) throw Error("GEA_SEED_STORE_UNSAFE_PATH");
    for (const entry of await readdir(join(source, prefix.name), {
      withFileTypes: true,
    })) {
      if (!/^[a-f0-9]{126}(?:-exec)?$/.test(entry.name) || !entry.isFile())
        throw Error("GEA_PREVIOUS_STORE_UNSUPPORTED");
      if (source !== target)
        await link(join(source, prefix.name, entry.name), join(directory, entry.name)).catch(
          (error) => {
            if (error.code !== "EEXIST") throw error;
          },
        );
    }
  }
}

async function writeArchiveFile(path, bytes) {
  const handle = await open(path, "wx", 0o600);
  try {
    await handle.writeFile(bytes);
    await handle.sync();
  } finally {
    await handle.close();
  }
}

async function cacheArchive(home, file, bytes) {
  let directory = home;
  for (const part of ["desktop-company-cache", "archives", hash(bytes)]) {
    directory = join(directory, part);
    await mkdir(directory, { mode: 0o700 }).catch((error) => {
      if (error.code !== "EEXIST") throw error;
    });
    const entry = await lstat(directory);
    if (!entry.isDirectory() || entry.isSymbolicLink()) throw Error("GEA_ARCHIVE_CACHE_UNSAFE");
  }
  const target = join(directory, file);
  const cached = async () => {
    try {
      const entry = await lstat(target);
      if (!entry.isFile() || entry.isSymbolicLink()) throw Error("GEA_ARCHIVE_CACHE_UNSAFE");
      return await readFile(target);
    } catch (error) {
      if (error.code === "ENOENT") return null;
      throw error;
    }
  };
  if ((await cached())?.equals(bytes)) return target;
  const temporary = target + "." + randomUUID() + ".tmp";
  try {
    await writeArchiveFile(temporary, bytes);
    for (;;) {
      try {
        await link(temporary, target);
        return target;
      } catch (error) {
        if (error.code !== "EEXIST") throw error;
      }
      const current = await cached();
      if (!current) continue;
      if (current.equals(bytes)) return target;
      await writeArchiveFile(target + ".damaged-" + randomUUID(), current);
      for (let attempt = 0; ; attempt++) {
        try {
          await rename(temporary, target);
          return target;
        } catch (error) {
          if (process.platform !== "win32" || !["EPERM", "EBUSY", "EACCES"].includes(error.code))
            throw error;
          if ((await cached())?.equals(bytes)) return target;
          if (attempt === 20) throw error;
          await delay(25);
        }
      }
    }
  } finally {
    await rm(temporary, { force: true });
  }
}

export function companyReleaseIndex(name, version) {
  const expression =
    name === "@cleverc2200/dsh-personal-memory"
      ? /^0\.1\.(\d+)$/
      : name === "dsh-agent-manage"
        ? /^0\.6\.3-company\.(\d+)$/
        : name.endsWith("dsh-agent-workbench")
          ? /^0\.1\.(\d+)$/
          : /^0\.0\.(\d+)$/;
  const match = expression.exec(version);
  if (!match) throw Error("GEA_LEGACY_ARCHIVE_VERSION_UNSUPPORTED");
  return BigInt(match[1]);
}

export async function prepareCompanyArchives({ root, seed, home, profile, packages }) {
  const manifest = JSON.parse(await readFile(join(seed, "manifest.json"), "utf8"));
  const bundled = new Map();
  for (const row of manifest.packages) {
    if (basename(row.file) !== row.file || !row.file.endsWith(".tgz"))
      throw Error("GEA_SEED_INVALID");
    const bytes = await readFile(join(seed, "archives", row.file));
    if (hash(bytes) !== row.sha256) throw Error("GEA_SEED_ARCHIVE_CHANGED");
    bundled.set(row.name, {
      ...row,
      path: await cacheArchive(home, row.file, bytes),
    });
  }
  const requested = packages.map((path) => {
    const row = [...bundled.values()].find(
      (row) => resolve(seed, "archives", row.file) === resolve(path),
    );
    if (!row) throw Error("GEA_INSTALL_ARCHIVE_NOT_BUNDLED");
    return row.path;
  });
  const current = await readFile(join(profile, "package.json"), "utf8")
    .then(JSON.parse)
    .catch((error) => {
      if (error.code === "ENOENT") return {};
      throw error;
    });
  const replacements = [];
  for (const [name, spec] of Object.entries(current.dependencies ?? {})) {
    if (!bundled.has(name) && name !== genui) continue;
    if (typeof spec !== "string" || !spec.startsWith("file:")) continue;
    const source = spec.slice(5);
    const file = source.replaceAll("\\", "/").split("/").at(-1);
    if (!source.replaceAll("\\", "/").includes("/company-seed/archives/")) continue;
    const installed = JSON.parse(
      await readFile(join(profile, "node_modules", name, "package.json"), "utf8"),
    );
    const prefix = name === genui ? "dsh-genui" : name.replace(/^@/, "").replace("/", "-");
    const expected = prefix + "-" + installed.version + ".tgz";
    if (installed.name !== name || file !== expected)
      throw Error("GEA_LEGACY_ARCHIVE_IDENTITY_CHANGED");
    const entry = await lstat(join(profile, "node_modules", name));
    if (!entry.isDirectory() || entry.isSymbolicLink()) throw Error("GEA_LEGACY_ARCHIVE_LINKED");
    let path;
    let version = installed.version;
    const row = bundled.get(name);
    if (row) {
      if (companyReleaseIndex(name, installed.version) > companyReleaseIndex(name, row.version))
        throw Error("GEA_LEGACY_ARCHIVE_DOWNGRADE_REJECTED");
      path = row.path;
      version = row.version;
    } else {
      if (installed.version !== "0.11.3") throw Error("GEA_LEGACY_ARCHIVE_VERSION_UNSUPPORTED");
      const require = createRequire(join(root, "dsh/package.json"));
      const lock = require("yaml").parse(await readFile(join(profile, "pnpm-lock.yaml"), "utf8"));
      const importer = lock.importers?.["."]?.dependencies?.[name];
      const resolutions = Object.entries(lock.packages ?? {}).filter(
        ([key, value]) =>
          key.startsWith(name + "@file:") &&
          typeof value.resolution?.tarball === "string" &&
          resolve(profile, value.resolution.tarball.slice(5)) === resolve(profile, source),
      );
      if (importer?.specifier !== spec || resolutions.length !== 1)
        throw Error("GEA_LEGACY_ARCHIVE_LOCK_MISMATCH");
      const integrity = resolutions[0][1].resolution.integrity;
      if (typeof integrity !== "string" || !/^sha512-[A-Za-z0-9+/]+={0,2}$/.test(integrity))
        throw Error("GEA_LEGACY_ARCHIVE_INTEGRITY_MISSING");
      let bytes = await readFile(source).catch((error) => {
        if (error.code === "ENOENT") return null;
        throw error;
      });
      if (!bytes) {
        const response = await fetch(
          "https://registry.npmjs.org/@changfenhuang/dsh-genui/-/dsh-genui-0.11.3.tgz",
          { signal: AbortSignal.timeout(30000), redirect: "error" },
        );
        if (!response.ok) throw Error("GEA_LEGACY_ARCHIVE_DOWNLOAD_FAILED");
        const chunks = [];
        let size = 0;
        for await (const chunk of response.body) {
          size += chunk.length;
          if (size > 16 * 1024 * 1024) throw Error("GEA_LEGACY_ARCHIVE_TOO_LARGE");
          chunks.push(chunk);
        }
        bytes = Buffer.concat(chunks);
      }
      if ("sha512-" + createHash("sha512").update(bytes).digest("base64") !== integrity)
        throw Error("GEA_LEGACY_ARCHIVE_INTEGRITY_CHANGED");
      path = await cacheArchive(home, file, bytes);
    }
    replacements.push({ name, before: spec, path, version });
    if (!requested.includes(path)) requested.push(path);
  }
  return { packages: requested, replacements };
}

export async function repointCompanyArchives({ root, profile, replacements, writeFileAtomic }) {
  if (!replacements.length) return;
  const manifest = JSON.parse(await readFile(join(profile, "package.json"), "utf8"));
  const require = createRequire(join(root, "dsh/package.json"));
  const YAML = require("yaml");
  const lock = YAML.parse(await readFile(join(profile, "pnpm-lock.yaml"), "utf8"));
  for (const row of replacements) {
    if (
      manifest.dependencies?.[row.name] !== row.before ||
      lock.importers?.["."]?.dependencies?.[row.name]?.specifier !== row.before
    )
      throw Error("GEA_LEGACY_ARCHIVE_LOCK_MISMATCH");
    manifest.dependencies[row.name] = "file:" + row.path.replaceAll("\\", "/");
    delete lock.importers["."].dependencies[row.name];
  }
  for (const section of ["packages", "snapshots"])
    for (const key of Object.keys(lock[section] ?? {}))
      if (replacements.some((row) => key.startsWith(row.name + "@file:")))
        delete lock[section][key];
  await writeFileAtomic(join(profile, "package.json"), JSON.stringify(manifest, null, 2) + "\n", {
    mode: 0o600,
  });
  await writeFileAtomic(join(profile, "pnpm-lock.yaml"), YAML.stringify(lock), {
    mode: 0o600,
  });
}
