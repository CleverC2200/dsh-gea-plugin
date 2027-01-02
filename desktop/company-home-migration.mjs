import { createHash } from "node:crypto";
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
const segments = join("sessions", ".segments");
const memoryLedger = join(profile, "personal-memory-sessions.json");
const savedPaths = [
  "settings.yaml",
  "sessions",
  "attachments",
  "storages",
  ".agent-presets",
  "agent-plugins",
  memoryLedger,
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

async function memoryRecords(home) {
  const path = join(home, memoryLedger);
  if (!(await stat(path))?.isFile()) throw Error("GEA_HOME_MIGRATION_MEMORY_CONFLICT");
  await physical(home, path);
  const ledger = await readJson(path);
  if (
    ledger?.version !== 1 ||
    !Array.isArray(ledger.bindings) ||
    (ledger.forks !== undefined && !Array.isArray(ledger.forks))
  )
    throw Error("GEA_HOME_MIGRATION_MEMORY_CONFLICT");
  const records = new Map();
  const add = (kind, key, entry) => {
    const id = kind + "/" + key;
    if (typeof key !== "string" || !key || records.has(id))
      throw Error("GEA_HOME_MIGRATION_MEMORY_CONFLICT");
    records.set(id, entry);
  };
  for (const entry of ledger.bindings) add("binding", entry?.sessionId, entry);
  for (const entry of ledger.forks ?? []) add("fork", entry?.child, entry);
  return records;
}

async function verifyExistingMemory(legacyHome, home) {
  if (
    resolve(home) === resolve(legacyHome) ||
    !(await stat(join(home, "sessions"))) ||
    !(await stat(join(legacyHome, memoryLedger)))
  )
    return;
  await physical(resolve(legacyHome), legacyHome);
  if (!(await companyInstallation(legacyHome))) return;
  const source = await memoryRecords(legacyHome);
  if (!source.size) return;
  const target = await memoryRecords(home);
  for (const [id, entry] of source) {
    if (!isDeepStrictEqual(entry, target.get(id)))
      throw Error("GEA_HOME_MIGRATION_MEMORY_CONFLICT");
  }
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

function parsePatch(text, YAML) {
  const document = YAML.parseDocument(text, {
    customTags: [{ tag: "tag:yaml.org,2002:js", resolve: (source) => source }],
  });
  if (document.errors.length || !YAML.isSeq(document.contents))
    throw Error("GEA_HOME_MIGRATION_CONFIG_INVALID");
  return document;
}

function relocatedPatch(text, YAML, legacyHome) {
  const document = parsePatch(text, YAML);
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

const database = join(segments, "sessions.sqlite");
const digest = (value) => createHash("sha256").update(value).digest("hex");

const archiveLimit = 256 * 1024 * 1024;
const eventColumns = "seq, type, time, surface_op, source_seqs, ignorable, codec, data";

async function coldHistory(home, db) {
  const cold = new Map();
  if (
    db
      .prepare(
        "SELECT 1 FROM events e LEFT JOIN cold_segments c USING(segment_id) WHERE e.codec = 254 AND c.segment_id IS NULL",
      )
      .get()
  )
    throw Error("GEA_HOME_MIGRATION_SEGMENT_ARCHIVE");
  const archived = db.prepare(
    "SELECT c.*, s.session_id, s.header, s.inherited_count, g.parent_id, g.base_seq FROM cold_segments c LEFT JOIN sessions s ON s.head_segment_id = c.segment_id JOIN segments g ON g.segment_id = c.segment_id",
  );
  const events = db.prepare(
    "SELECT " + eventColumns + " FROM events WHERE segment_id = ? ORDER BY seq",
  );
  for (const row of archived.iterate()) {
    const { archive, sha256, bytes, segment_id, session_id } = row;
    if (
      !session_id ||
      row.parent_id !== null ||
      row.base_seq !== 0 ||
      db.prepare("SELECT 1 FROM segments WHERE parent_id = ?").get(segment_id) ||
      !/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(archive) ||
      bytes < 1 ||
      bytes > archiveLimit + 1024 * 1024
    )
      throw Error("GEA_HOME_MIGRATION_SEGMENT_ARCHIVE");
    const path = join(home, database + ".cold", archive + ".jsonl.zst");
    if ((await stat(path))?.size !== BigInt(bytes))
      throw Error("GEA_HOME_MIGRATION_SEGMENT_ARCHIVE");
    const data = await readFile(path);
    if (data.length !== bytes || digest(data) !== sha256)
      throw Error("GEA_HOME_MIGRATION_SEGMENT_ARCHIVE");
    const { zstdDecompressSync } = await import("node:zlib");
    const body = zstdDecompressSync(data, { maxOutputLength: archiveLimit });
    const lines = new TextDecoder("utf-8", { fatal: true }).decode(body).split("\n");
    const { inheritedEventCount = 0, ...header } = JSON.parse(lines[0]);
    if (
      lines.pop() !== "" ||
      header.version !== 4 ||
      inheritedEventCount !== row.inherited_count ||
      !isDeepStrictEqual(header, JSON.parse(row.header))
    )
      throw Error("GEA_HOME_MIGRATION_SEGMENT_ARCHIVE");
    const payloads = [];
    for (const event of events.iterate(segment_id)) {
      const { data: payload, ...envelope } = JSON.parse(lines[payloads.length + 1]);
      const expected = { seq: event.seq, type: event.type, time: event.time };
      if (event.surface_op !== null)
        expected.surfaceOp =
          event.surface_op === "append" ? "append" : JSON.parse(event.surface_op);
      if (event.source_seqs !== null) expected.sourceEventSeqs = JSON.parse(event.source_seqs);
      if (event.ignorable) expected.ignorable = true;
      if (
        event.codec !== 254 ||
        event.data.length ||
        payload === undefined ||
        event.seq !== payloads.length ||
        !isDeepStrictEqual(envelope, expected)
      )
        throw Error("GEA_HOME_MIGRATION_SEGMENT_ARCHIVE");
      payloads.push(digest(JSON.stringify(payload)));
    }
    if (lines.length !== payloads.length + 1) throw Error("GEA_HOME_MIGRATION_SEGMENT_ARCHIVE");
    cold.set(session_id, payloads);
  }
  return cold;
}

async function segmentRoutes(home, db, destination = home) {
  if (
    db.prepare("PRAGMA application_id").get().application_id !== 0x44535043 ||
    db.prepare("PRAGMA user_version").get().user_version !== 3 ||
    db.prepare("PRAGMA integrity_check").get().integrity_check !== "ok" ||
    db.prepare("PRAGMA foreign_key_check").get()
  )
    throw Error("GEA_HOME_MIGRATION_SEGMENT_DATABASE");
  const cold = await coldHistory(home, db);
  const ledger = await memoryRecords(home);
  const lookup = db.prepare("SELECT created_at FROM sessions WHERE session_id = ?");
  const shared = db.prepare(
    "SELECT count(*) AS n FROM session_events a JOIN session_events b ON a.event_no = b.event_no WHERE a.session_id = ? AND b.session_id = ? AND a.seq < ?",
  );
  for (const row of db.prepare("SELECT * FROM session_summary").iterate()) {
    const binding = ledger.get("binding/" + row.session_id);
    const fork = ledger.get("fork/" + row.session_id);
    if (
      binding &&
      ((binding.createdAt !== undefined && binding.createdAt !== row.created_at) ||
        !binding.scope?.tenantId ||
        !binding.scope.userId ||
        !["production", "test"].includes(binding.scope.environment))
    )
      throw Error("GEA_HOME_MIGRATION_MEMORY_CONFLICT");
    if (row.inherited_count || fork) {
      if (
        !fork ||
        fork.parent === fork.child ||
        fork.endSeq !== row.inherited_count ||
        shared.get(fork.child, fork.parent, fork.endSeq).n !== fork.endSeq ||
        fork.createdAt !== row.created_at ||
        fork.parentCreatedAt !== lookup.get(fork.parent)?.created_at ||
        (fork.inheritedScope && !isDeepStrictEqual(fork.inheritedScope, binding?.scope))
      )
        throw Error("GEA_HOME_MIGRATION_MEMORY_CONFLICT");
    }
  }
  const routes = new Map();
  for (const { session_id: id, header } of db
    .prepare("SELECT session_id, header FROM sessions")
    .all()) {
    if (!id || JSON.parse(header).id !== id) throw Error("GEA_HOME_MIGRATION_SEGMENT_DATABASE");
    const path = join(segments, digest(id) + ".json");
    if (
      !(await stat(join(home, path)))?.isFile() ||
      !isDeepStrictEqual(await readJson(join(home, path)), {
        id,
        database: join(destination, database),
      })
    )
      throw Error("GEA_HOME_MIGRATION_SEGMENT_ROUTE");
    routes.set(path, id);
  }
  for (const name of await readdir(join(home, segments))) {
    if (name.endsWith(".json") && !routes.has(join(segments, name)))
      throw Error("GEA_HOME_MIGRATION_SEGMENT_ROUTE");
  }
  return { routes, cold };
}

async function assertSegmentProfile(home, YAML) {
  const path = join(home, patch);
  if (!(await stat(path))?.isFile()) throw Error("GEA_HOME_MIGRATION_SEGMENT_PROFILE");
  await physical(home, path);
  const rows = parsePatch(await readFile(path, "utf8"), YAML).contents.items;
  const isProvider = (row) =>
    ["id", "name"].some((key) => /session-persistence-(sqlite|jsonl)/.test(row.get(key)));
  const overrides = rows.filter(isProvider);
  const inserted = rows.flatMap((row) => row.get("insert")?.items ?? []).filter(isProvider);
  const provider = inserted[0];
  const config = provider?.get("config");
  const root = config?.get("root", true);
  if (
    overrides.length !== 1 ||
    overrides[0].get("id") !== "session-persistence-jsonl" ||
    overrides[0].get("disabled") !== true ||
    inserted.length !== 1 ||
    provider.get("id") !== "session-persistence-sqlite" ||
    provider.get("disabled") ||
    provider.get("name") !== "@deepseek-ai/dsh-session-persistence-sqlite" ||
    root?.tag !== "tag:yaml.org,2002:js" ||
    root.value !== "dshHomePath('sessions')" ||
    config.get("recovery") !== "report"
  )
    throw Error("GEA_HOME_MIGRATION_SEGMENT_PROFILE");
}

async function withSegmentSnapshot(home, YAML, action) {
  const file = join(home, database);
  const directory = join(home, segments);
  const existing = await stat(directory);
  if (existing) await physical(home, directory);
  if (!existing || !(await readdir(directory)).length) {
    const config = join(home, patch);
    if (await stat(config)) {
      await physical(home, config);
      if ((await readFile(config, "utf8")).includes("session-persistence-sqlite"))
        throw Error("GEA_HOME_MIGRATION_SEGMENT_DATABASE");
    }
    return action();
  }
  if (!(await stat(file))?.isFile()) throw Error("GEA_HOME_MIGRATION_SEGMENT_DATABASE");
  await assertSegmentProfile(home, YAML);
  const { DatabaseSync, backup } = await import("node:sqlite");
  const preserveWal = await stat(file + "-wal");
  const reader = new DatabaseSync(file, { readOnly: true });
  let writer;
  try {
    writer = new DatabaseSync(file);
    writer.exec("BEGIN IMMEDIATE");
    reader.exec("BEGIN");
    const { routes, cold } = await segmentRoutes(home, reader);
    return await action({ routes, cold, reader, save: (target) => backup(reader, target) });
  } finally {
    if (preserveWal) writer?.close();
    reader.close();
    if (!preserveWal) writer?.close();
  }
}

function assertPrefix({ reader: source, cold: oldCold }, { reader: target, cold: newCold }) {
  const header = "SELECT session_id, header, inherited_count FROM sessions";
  const lookup = target.prepare(header + " WHERE session_id = ?");
  const events =
    "SELECT " + eventColumns + " FROM session_events WHERE session_id = ? ORDER BY seq";
  const previous = source.prepare(events);
  const current = target.prepare(events);
  for (const row of source.prepare(header).iterate()) {
    const id = row.session_id;
    if (!isDeepStrictEqual(row, lookup.get(id))) throw Error("GEA_HOME_MIGRATION_SEGMENT_CONFLICT");
    const next = current.iterate(id);
    try {
      for (const event of previous.iterate(id)) {
        if (
          !isDeepStrictEqual(event, next.next().value) ||
          oldCold.get(id)?.[event.seq] !== newCold.get(id)?.[event.seq]
        )
          throw Error("GEA_HOME_MIGRATION_SEGMENT_CONFLICT");
      }
    } finally {
      next.return();
    }
  }
}

async function verifyCopy(snapshot, stage, home, YAML) {
  const { DatabaseSync } = await import("node:sqlite");
  const copy = new DatabaseSync(join(stage, database), { readOnly: true });
  try {
    copy.exec("BEGIN");
    await assertSegmentProfile(stage, YAML);
    const { routes, cold } = await segmentRoutes(stage, copy, home);
    if (!isDeepStrictEqual(routes, snapshot.routes))
      throw Error("GEA_HOME_MIGRATION_SEGMENT_CONFLICT");
    assertPrefix(snapshot, { reader: copy, cold });
  } finally {
    copy.close();
  }
}

async function verifyExistingSegments(legacyHome, home, YAML) {
  const same = resolve(home) === resolve(legacyHome);
  const source = !same && (await companyInstallation(legacyHome));
  if (!source && !(await stat(join(home, segments))) && !(await stat(join(home, patch)))) return;
  if (source) {
    await physical(resolve(legacyHome), legacyHome);
    await inventory(legacyHome);
  }
  if (await stat(join(home, segments))) await inventory(home);
  await withSegmentSnapshot(home, YAML, async (target) => {
    if (!source) return;
    await withSegmentSnapshot(legacyHome, YAML, (original) => {
      if (!original) return;
      if (!target) throw Error("GEA_HOME_MIGRATION_SEGMENT_CONFLICT");
      assertPrefix(original, target);
    });
  });
}

export async function migrateCompanyHome({ legacyHome, home, YAML }) {
  if (![legacyHome, home].every(isAbsolute)) throw Error("GEA_HOME_MIGRATION_PATH_UNSAFE");
  const destination = await stat(home);
  if (destination) {
    if (!destination.isDirectory()) throw Error("GEA_HOME_MIGRATION_PATH_UNSAFE");
    await physical(resolve(home), home);
    await verifyExistingMemory(legacyHome, home);
    await verifyExistingSegments(legacyHome, home, YAML);
    return "existing";
  }
  if (inside(legacyHome, home) || inside(home, legacyHome))
    throw Error("GEA_HOME_MIGRATION_PATH_UNSAFE");
  if (!(await stat(legacyHome))) return "fresh";
  await physical(resolve(legacyHome), legacyHome);
  if (!(await companyInstallation(legacyHome))) return "fresh";
  await assertProfileWritersStopped(join(legacyHome, profile));
  if (await stat(join(legacyHome, memoryLedger))) await memoryRecords(legacyHome);
  await inventory(legacyHome);
  return withSegmentSnapshot(legacyHome, YAML, (snapshot) =>
    copyHome(legacyHome, home, YAML, snapshot),
  );
}

async function copyHome(legacyHome, home, YAML, snapshot) {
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
        if (entry.path === database) {
          await snapshot.save(target);
        } else if (entry.path === database + "-wal" || entry.path === database + "-shm") {
          continue;
        } else if (snapshot?.routes.has(entry.path)) {
          const route = { id: snapshot.routes.get(entry.path), database: join(home, database) };
          await writeFile(target, JSON.stringify(route) + "\n", { flag: "wx", mode: 0o600 });
        } else if (entry.path === patch) {
          const text = relocatedPatch(await readFile(source, "utf8"), YAML, legacyHome);
          await writeFile(target, text, { flag: "wx", mode: 0o600 });
        } else {
          if (entry.path === "settings.yaml")
            assertPortableConfig(await readFile(source, "utf8"), legacyHome);
          await copyFile(source, target, constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE);
          if (
            entry.path === memoryLedger &&
            !(await readFile(source)).equals(await readFile(target))
          )
            throw Error("GEA_HOME_MIGRATION_MEMORY_CONFLICT");
        }
      }
    }
    if (snapshot) await verifyCopy(snapshot, stage, home, YAML);
    if (!isDeepStrictEqual(before, await inventory(legacyHome)))
      throw Error("GEA_HOME_MIGRATION_SOURCE_CHANGED");
    if (await stat(home)) throw Error("GEA_HOME_MIGRATION_DESTINATION_EXISTS");
    await rename(stage, home);
    return "migrated";
  } finally {
    await rm(stage, { recursive: true, force: true });
  }
}
