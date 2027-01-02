import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { execFileSync } from "node:child_process";
import { isDeepStrictEqual } from "node:util";
import { list } from "tar";
import approvals from "./core-refresh-approvals.json" with { type: "json" };

const gea = "@cleverc2200/gea-dsh-prototype";
const digest = (bytes) => createHash("sha256").update(bytes).digest("hex");
const json = async (file) => JSON.parse(await readFile(file, "utf8"));
const artifactsDigest = (core) =>
  digest(JSON.stringify(core.artifacts.map(({ path, sha256 }) => [path, sha256]).sort()));

function requireVerified(condition) {
  if (!condition) throw Error("GEA_CORE_PREDECESSOR_REJECTED");
}

function companyArchive(packages) {
  const candidates = packages.filter((row) => row.name === gea);
  requireVerified(candidates.length === 1 && basename(candidates[0].file) === candidates[0].file);
  return candidates[0];
}

async function verifyArchive(file, expected, registration) {
  const bytes = await readFile(file);
  requireVerified(digest(bytes) === expected.sha256);
  const contents = new Map([
    ["package/package.json", null],
    ["package/scripts/supported-cores.json", null],
  ]);
  list({
    sync: true,
    strict: true,
    onReadEntry(entry) {
      if (!contents.has(entry.path)) return;
      requireVerified(entry.type === "File" && contents.get(entry.path) === null);
      const chunks = [];
      contents.set(entry.path, chunks);
      entry.on("data", (chunk) => chunks.push(chunk));
    },
  }).end(bytes);
  const parse = (name) => {
    const pieces = contents.get(name);
    requireVerified(pieces?.length);
    return JSON.parse(Buffer.concat(pieces));
  };
  const pkg = parse("package/package.json");
  requireVerified(pkg.name === gea && pkg.version === expected.version);
  const rows = parse("package/scripts/supported-cores.json");
  requireVerified(
    isDeepStrictEqual(
      rows.filter((row) => row.head === registration.head),
      [registration],
    ),
  );
}

function verifyDestination(asar, resources, core) {
  const root = join(resources, "app.asar");
  const extract = (path) => asar.extractFile(root, join(...path.split("/")));
  const app = JSON.parse(extract("package.json"));
  const runtime = JSON.parse(extract("dsh/package.json"));
  requireVerified(
    app.name === "@deepseek-ai/dsh-desktop" &&
      app.dshBuildCommit === core.head &&
      app.dshBuildDirty === false &&
      runtime.name === "@deepseek-ai/dsh-desktop-runtime" &&
      runtime.version === core.version &&
      app.version.startsWith(core.version + "."),
  );
  for (const item of core.artifacts) {
    requireVerified(
      item.path.split("/").every((part) => part && part !== "." && part !== "..") &&
        !item.path.includes("\\") &&
        digest(extract(item.path)) === item.sha256,
    );
  }
  return app;
}

async function verifySignedPredecessor(row, expected, registry, core, evidence) {
  const installer = resolve(dirname(evidence), row.installer);
  const resources = resolve(dirname(evidence), row.resources);
  const seed = join(resources, "company-seed");
  const bytes = await readFile(join(seed, "manifest.json"));
  requireVerified(
    digest(await readFile(installer)) === expected.installerSha256 &&
      digest(bytes) === expected.manifestSha256 &&
      digest(await readFile(join(resources, "app.asar"))) === expected.asarSha256,
  );
  const { core: proof, packages } = JSON.parse(bytes);
  const scripts = join(resources, "scripts");
  const supported = await json(join(scripts, "supported-cores.json"));
  const policy = await json(join(scripts, "ci-core-policy.json"));
  const prior = registry.filter((item) => item.head === expected.head);
  requireVerified(
    prior.length === 1 &&
      prior[0].version === expected.coreVersion &&
      isDeepStrictEqual(
        supported.filter((item) => item.head === expected.head),
        prior,
      ) &&
      isDeepStrictEqual(policy.required, [
        { head: expected.head, version: expected.coreVersion },
      ]) &&
      proof.head === expected.head &&
      proof.version === expected.coreVersion &&
      artifactsDigest(proof) === expected.artifactsSha256 &&
      isDeepStrictEqual(
        proof.artifacts.map((item) => item.path).sort(),
        core.artifacts.map((item) => item.path).sort(),
      ),
  );
  const { default: asar } = await import("@electron/asar");
  const app = verifyDestination(asar, resources, proof);
  requireVerified(app.version === expected.desktopVersion);
  companyArchive(packages);
  for (const pkg of packages) {
    requireVerified(
      basename(pkg.file) === pkg.file &&
        digest(await readFile(join(seed, "archives", pkg.file))) === pkg.sha256,
    );
  }
}

export async function checkDesktopCorePredecessors({
  seed,
  scripts,
  coreRepository,
  evidence,
  scope = "desktop",
}) {
  const { core, packages } = await json(join(seed, "manifest.json"));
  const policy = await json(join(scripts, "ci-core-policy.json"));
  const approved = approvals.filter(
    (row) => row.scope === scope && row.head === core.head && row.version === core.version,
  );
  if (!evidence || approved.length !== 1) throw Error("GEA_CORE_PREDECESSOR_REQUIRED");
  const rows = await json(evidence);
  const { predecessors } = approved[0];
  const signed = scope === "windows-candidate" ? (approved[0].signedPredecessors ?? []) : [];
  if (!Array.isArray(rows) || !rows.length || rows.length !== predecessors.length + signed.length)
    throw Error("GEA_CORE_PREDECESSOR_REQUIRED");
  const registry = await json(join(scripts, "supported-cores.json"));
  const targets = registry.filter((row) => row.head === core.head);
  requireVerified(
    targets.length === 1 &&
      targets[0].version === core.version &&
      policy.required.length === 1 &&
      policy.required[0].head === core.head &&
      policy.required[0].version === core.version,
  );
  const [target] = targets;
  const git = (ref) =>
    execFileSync("git", ["-C", coreRepository, "rev-parse", ref], { encoding: "utf8" }).trim();
  requireVerified(git("HEAD") === core.head);
  requireVerified(
    digest(await readFile(join(coreRepository, "pnpm-lock.yaml"))) === target.lockSha256 &&
      (await json(join(coreRepository, "package.json"))).packageManager === target.packageManager &&
      (await json(join(coreRepository, "apps/cli/package.json"))).version === target.version,
  );
  const archive = companyArchive(packages);
  await verifyArchive(join(seed, "archives", archive.file), archive, target);
  const receipts = [];
  for (const [index, expected] of predecessors.entries()) {
    const row = rows[index];
    const receipt = await readFile(resolve(dirname(evidence), row.receipt));
    const proof = await json(resolve(dirname(evidence), row.core));
    const { desktop, packages } = JSON.parse(receipt);
    const archived = companyArchive(packages);
    if (
      digest(receipt) !== expected.receiptSha256 ||
      desktop.version !== expected.desktopVersion ||
      desktop.core !== expected.head ||
      (proof.head !== core.head && proof.head !== git("HEAD^")) ||
      proof.head !== expected.head ||
      proof.version !== core.version ||
      artifactsDigest(proof) !== expected.artifactsSha256 ||
      !isDeepStrictEqual(
        proof.artifacts.map((item) => item.path).sort(),
        core.artifacts.map((item) => item.path).sort(),
      )
    )
      throw Error("GEA_CORE_PREDECESSOR_REJECTED");
    await verifyArchive(resolve(dirname(evidence), row.archive), archived, {
      ...target,
      head: proof.head,
    });
    receipts.push(expected.receiptSha256);
  }
  if (!signed.length) return { core, policy, receipts };
  requireVerified(process.platform === "win32");
  for (const [index, expected] of signed.entries())
    await verifySignedPredecessor(
      rows[predecessors.length + index],
      expected,
      registry,
      core,
      evidence,
    );
  return { core, policy, receipts, signedInstallers: signed.map((row) => row.installerSha256) };
}

export async function registerDesktopCoreRefresh({
  resources,
  coreRepository,
  evidence,
  asar,
  scope = "desktop",
}) {
  const scripts = join(resources, "scripts");
  const { core, policy, receipts, signedInstallers } = await checkDesktopCorePredecessors({
    seed: join(resources, "company-seed"),
    scripts,
    coreRepository,
    evidence,
    scope,
  });
  verifyDestination(asar, resources, core);
  const policyPath = join(scripts, "ci-core-policy.json");
  policy.desktopRefresh = { scope, artifactsSha256: artifactsDigest(core), receipts };
  if (signedInstallers) policy.desktopRefresh.signedInstallers = signedInstallers;
  await writeFile(policyPath, JSON.stringify(policy, null, 2) + "\n");
  return policy.desktopRefresh;
}
