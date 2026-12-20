import { readFile, readdir, realpath, lstat } from "node:fs/promises";
import { setImmediate as yieldToLoop } from "node:timers/promises";
import {
  readFileSync,
  readdirSync,
  realpathSync,
  lstatSync,
  readFile as readFileCallback,
} from "node:fs";
import { promisify } from "node:util";
import { join } from "node:path";
import { createHash, hash, randomUUID } from "node:crypto";
import { AsyncLocalStorage } from "node:async_hooks";
import { execFileSync } from "node:child_process";
import { Worker, parentPort, workerData } from "node:worker_threads";

const parallelReads = new AsyncLocalStorage();

export function withParallelDependencyReads(run) {
  return (...args) => parallelReads.run(true, run, ...args);
}

const digestDependency = (file) => hash("sha256", readFileSync(file));

if (parentPort && workerData?.operation === "source-dependency-digests")
  parentPort.postMessage(workerData.paths.map(digestDependency));

function digestPartition(paths) {
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL(import.meta.url), {
      workerData: { operation: "source-dependency-digests", paths },
      execArgv: [],
    });
    let digests;
    worker.once("message", (result) => {
      digests = result;
    });
    worker.once("error", reject);
    worker.once("exit", (code) => {
      if (code !== 0 || digests?.length !== paths.length)
        reject(Error("SOURCE_DEPENDENCY_READ_INCOMPLETE"));
      else resolve(digests);
    });
  });
}

async function digestPartitions(files, pending) {
  const partitions = [[], [], []];
  for (const [index, path] of pending.entries()) partitions[index % partitions.length].push(path);
  const results = await Promise.allSettled(partitions.map(digestPartition));
  for (const [partition, result] of results.entries()) {
    if (result.status === "rejected") throw result.reason;
    for (const [index, path] of partitions[partition].entries()) files[path] = result.value[index];
  }
  return files;
}

const observations = new AsyncLocalStorage();

export function withSourcePhaseObserver(observer, run) {
  const parent = observations.getStore();
  return observations.run(
    {
      ...parent,
      observer,
      observationId: parent?.observationId ?? randomUUID(),
      sequence: parent?.sequence ?? { next: 0 },
    },
    run,
  );
}

export function sourcePhase(step, run) {
  return function (...args) {
    if (!observations.getStore()) return run(...args);
    return measureSourcePhase(step, () => run(...args));
  };
}

export function measureSourcePhase(step, run, counts) {
  const parent = observations.getStore();
  if (!parent) return run();
  const id = ++parent.sequence.next;
  const started = performance.now();
  return observations.run({ ...parent, parentId: id }, async () => {
    let status = "failed";
    try {
      const result = await run();
      status = "passed";
      return result;
    } finally {
      try {
        const result = parent.observer({
          event: "source-preparation-phase-completed",
          observationId: parent.observationId,
          processId: process.pid,
          id,
          parentId: parent.parentId ?? null,
          step,
          status,
          durationMs: performance.now() - started,
          ...counts?.(),
        });
        if (result?.then) Promise.resolve(result).catch(() => {});
      } catch {}
    }
  });
}

const callbackReadFile = promisify(readFileCallback);
const readBytes = (file, readScope) =>
  readScope
    ? readScope.read(file, 64 * 1024 * 1024)
    : typeof file === "string" || Buffer.isBuffer(file) || file instanceof URL
      ? callbackReadFile(file)
      : readFile(file);
export const fileDigest = async (file, readScope) =>
  createHash("sha256")
    .update(await readBytes(file, readScope))
    .digest("hex");

export async function resourceDigests(directory, prefix = "", readScope) {
  return digestResources(directory, prefix, readScope, false);
}

export async function publishedResourceDigests(directory, prefix = "") {
  return digestResources(directory, prefix, undefined, true);
}

async function digestResources(directory, prefix, readScope, excludeDependencies) {
  const files = {},
    pending = [];
  let directoryCount = 0,
    linkCount = 0;
  async function visit(directory, prefix) {
    directoryCount++;
    if (readScope) await readScope.resolve(directory, { traverse: true });
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      if (excludeDependencies && ["node_modules", ".git"].includes(entry.name)) continue;
      const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
      const file = join(directory, entry.name);
      if (entry.isDirectory()) await visit(file, relative);
      else if (entry.isSymbolicLink()) {
        linkCount++;
        if (readScope) await readScope.resolve(file, { traverse: true });
        files[relative] = "link:" + (await realpath(file));
      } else if (entry.isFile() && (excludeDependencies || relative !== "combination.json")) {
        files[relative] = null;
        pending.push([relative, file]);
      }
    }
  }
  await measureSourcePhase(
    "resource-traversal",
    () => visit(directory, prefix),
    () => ({
      directoryCount,
      fileCount: pending.length,
      linkCount,
    }),
  );
  return measureSourcePhase(
    "resource-read-hash",
    () => hashFiles(files, pending, readScope),
    () => ({
      fileCount: pending.length,
    }),
  );
}

function sameDigests(actual, expected) {
  const keys = Object.keys(actual);
  if (keys.length !== Object.keys(expected).length) return false;
  for (const key of keys)
    if (!Object.hasOwn(expected, key) || actual[key] !== expected[key]) return false;
  return true;
}

export const readSourceCombination = sourcePhase("read-combination", readCombination);

async function readCombination(runtime, id, core, { readScope } = {}) {
  const record = await readRecord(runtime, id, core, readScope);
  verifyDependencies(record, await readDependencies(record, readScope));
  return record.composition;
}

export async function readMergeRecords(runtime, ids, core, expectedManifests) {
  const records = new Map(),
    groups = new Map();
  for (const id of ids) {
    const record = await readRecord(runtime, id, core, undefined, expectedManifests);
    records.set(id, record);
    const key = JSON.stringify([
      record.externalRoots.toSorted(),
      record.externalLockFiles.toSorted(),
    ]);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(record);
  }
  for (const group of groups.values()) {
    const observed = await readDependencies(group[0]);
    for (const record of group) verifyDependencies(record, observed);
  }
  return records;
}

async function readRecord(runtime, id, core, readScope, expectedManifests) {
  if (!/^[a-f0-9-]{36}$/.test(id)) throw Error("INVALID_SOURCE_COMBINATION");
  const directory = join(runtime, "source-combinations", id);
  const bytes = await readBytes(join(directory, "combination.json"), readScope);
  if (expectedManifests && hash("sha256", bytes) !== expectedManifests[id])
    throw Error("SOURCE_ARTIFACT_MANIFEST_MISMATCH");
  const record = JSON.parse(bytes.toString("utf8"));
  if (record.composition.id !== id) throw Error("SOURCE_COMBINATION_ID_MISMATCH");
  if (
    core &&
    record.core !==
      execFileSync("/usr/bin/git", ["rev-parse", "HEAD"], {
        cwd: core,
        encoding: "utf8",
      }).trim()
  )
    throw Error("SOURCE_COMBINATION_CORE_MISMATCH");
  if (
    !record.composition.dependencies ||
    typeof record.composition.dependencies !== "object" ||
    Array.isArray(record.composition.dependencies)
  )
    throw Error("INVALID_SOURCE_DEPENDENCIES");
  if (Object.keys(record.composition.dependencies).length) {
    const plugins = JSON.parse(
      (await readBytes(join(directory, "company-plugins.json"), readScope)).toString("utf8"),
    );
    for (const [name, version] of Object.entries(record.composition.dependencies)) {
      if (
        !/^(?:@[a-zA-Z0-9][a-zA-Z0-9._-]*\/)?[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(name) ||
        typeof version !== "string" ||
        !/^\d+\.\d+\.\d+(?:-[a-zA-Z0-9.-]+)?$/.test(version)
      )
        throw Error("INVALID_SOURCE_COMPONENT");
      const manifest = JSON.parse(
        (
          await readBytes(join(directory, "node_modules", name, "package.json"), readScope)
        ).toString("utf8"),
      );
      if (
        manifest.name !== name ||
        manifest.version !== version ||
        plugins[name]?.version !== version
      )
        throw Error("SOURCE_COMPONENT_VERSION_MISMATCH");
    }
  }
  const actual = await resourceDigests(directory, "", readScope);
  if (!sameDigests(actual, record.files))
    throw Object.assign(Error("SOURCE_COMBINATION_DIGEST_MISMATCH"), {
      mismatches: changedInputs(actual, record.files),
    });
  return record;
}

async function readDependencies(record, readScope) {
  const external = await dependencyDigests(record.externalRoots, readScope);
  for (const file of record.externalLockFiles) external[file] = await fileDigest(file, readScope);
  return external;
}

function verifyDependencies(record, external) {
  if (!sameDigests(external, record.externalFiles))
    throw Object.assign(Error("SOURCE_DEPENDENCY_DIGEST_MISMATCH"), {
      mismatches: changedInputs(external, record.externalFiles).map((entry) => ({
        ...entry,
        kind: record.externalLockFiles.includes(entry.path) ? "lock" : "external-dependency",
      })),
    });
}

export async function dependencyDigests(directories, readScope) {
  const files = {},
    visited = new Set(),
    pending = [];
  const batch =
    !readScope && process.platform === "linux" && process.env.GEA_TEST_SOURCE_CORE === "1";
  let nextYield = performance.now() + 8;
  async function pause() {
    await yieldToLoop();
    nextYield = performance.now() + 8;
  }
  let linkCount = 0;
  function enqueue(file) {
    if (batch && Object.hasOwn(files, file)) return;
    files[file] = null;
    pending.push(file);
  }
  const physicalPath = readScope ? (file) => readScope.resolve(file, { traverse: true }) : realpath;
  async function visit(directory) {
    if (batch && performance.now() >= nextYield) await pause();
    const physical = batch ? realpathSync.native(directory) : await physicalPath(directory);
    if (visited.has(physical)) return;
    visited.add(physical);
    const entries = batch
      ? readdirSync(physical, { withFileTypes: true })
      : await readdir(physical, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.name.startsWith(".")) continue;
      const file = join(physical, entry.name);
      if (entry.isFile()) enqueue(file);
      else if (entry.isDirectory()) await visit(file);
      else if (entry.isSymbolicLink()) {
        linkCount++;
        const resolved = batch ? realpathSync.native(file) : await physicalPath(file);
        files[file] = "link:" + resolved;
        if ((batch ? lstatSync(resolved) : await lstat(resolved)).isDirectory())
          await visit(resolved);
        else enqueue(resolved);
      }
    }
  }
  await measureSourcePhase(
    "dependency-traversal",
    async () => {
      for (const directory of directories) await visit(directory);
    },
    () => ({
      directoryCount: visited.size,
      fileCount: pending.length,
      linkCount,
    }),
  );
  return measureSourcePhase(
    "dependency-read-hash",
    async () => {
      if (batch) {
        if (parallelReads.getStore() && pending.length >= 1024)
          return digestPartitions(files, pending);
        for (const file of pending) {
          if (performance.now() >= nextYield) await pause();
          files[file] = digestDependency(file);
        }
        return files;
      }
      return hashFiles(
        files,
        pending.map((file) => [file, file]),
        readScope,
      );
    },
    () => ({ fileCount: pending.length }),
  );
}

async function hashFiles(files, pending, readScope) {
  const digests = [];
  let next = 0,
    failure;
  await Promise.all(
    Array.from({ length: Math.min(readScope ? 1 : 16, pending.length) }, async () => {
      while (!failure && next < pending.length) {
        const index = next++;
        try {
          digests[index] = await fileDigest(pending[index][1], readScope);
        } catch (error) {
          failure ??= error;
        }
      }
    }),
  );
  if (failure) throw failure;
  for (const [index, [key]] of pending.entries()) files[key] = digests[index];
  return files;
}

function changedInputs(actual, expected) {
  return [...new Set([...Object.keys(actual), ...Object.keys(expected)])]
    .sort()
    .filter((path) => actual[path] !== expected[path])
    .map((path) => ({
      path,
      actual: actual[path] ?? null,
      expected: expected[path] ?? null,
    }));
}

export function clientEntry(manifest) {
  const entry = manifest.exports?.["./client"];
  return typeof entry === "string" ? entry : (entry?.default ?? "client/client.js");
}

export function componentArtifactEntries(manifest) {
  return [
    "package.json",
    manifest.main ?? manifest.exports?.["."]?.default ?? "lib/host.js",
    clientEntry(manifest),
  ];
}
