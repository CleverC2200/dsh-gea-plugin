import { readFile, realpath } from "node:fs/promises";
import { isAbsolute, join, dirname } from "node:path";
import { pathToFileURL } from "node:url";
import { readPluginUpdateCore } from "../src/host/plugin-update-core.ts";
import { createHash } from "node:crypto";
import { execFileSync, spawnSync } from "node:child_process";
import { inspectPluginArchive } from "../src/host/plugin-release-source.ts";
import {
  companyPackageNames,
  projectPluginRelease,
  planPluginSuiteUpdate,
  planPluginUpdate,
  comparePluginVersions,
  isManagedPluginChannel,
  parsePluginManifest,
  parseInstalledPluginManifest,
} from "../src/shared/plugin-release.mjs";
import { sourceChanges, verifyPackageBuild, builtArchive } from "./package-source-integrity.mjs";
import { coreIdentity, findSupportedCore } from "./supported-cores.mjs";

const fail = (code, detail = "") => {
  throw Error(`${code}${detail ? ": " + detail : ""}`);
};
const read = async (path) => JSON.parse(await readFile(path, "utf8"));
const digest = (bytes) => createHash("sha256").update(bytes).digest("hex");
const absolute = (path) =>
  typeof path === "string" && isAbsolute(path) ? path : fail("RELEASE_ABSOLUTE_INPUTS_REQUIRED");

function validateGraph(manifests) {
  if (
    !Array.isArray(manifests) ||
    new Set(manifests.map((manifest) => manifest?.name)).size !== manifests.length ||
    !companyPackageNames.every((name) => manifests.some((manifest) => manifest?.name === name))
  )
    fail("RELEASE_INSTALLED_GRAPH_INCOMPLETE");
  for (const manifest of manifests) {
    if (typeof manifest?.name !== "string" || !manifest.name)
      fail("RELEASE_INSTALLED_GRAPH_INCOMPLETE");
    if (companyPackageNames.includes(manifest.name)) parsePluginManifest(manifest);
    else parseInstalledPluginManifest(manifest);
    if (
      companyPackageNames.includes(manifest.name) &&
      !/^[a-f0-9]{64}$/.test(manifest.artifactSha256)
    )
      fail("RELEASE_ARTIFACT_IDENTITY_REQUIRED", manifest.name);
  }
}

function validateCore(core) {
  if (
    !core ||
    !/^[a-f0-9]{40}$/.test(core.head) ||
    !core.sdk ||
    typeof core.sdk !== "object" ||
    Array.isArray(core.sdk) ||
    !Object.keys(core.sdk).length
  )
    fail("RELEASE_CORE_SDK_REQUIRED");
  try {
    comparePluginVersions(core.version, core.version);
    for (const [name, version] of Object.entries(core.sdk)) {
      if (!name || typeof version !== "string") fail("RELEASE_CORE_SDK_REQUIRED");
      comparePluginVersions(version, version);
    }
  } catch {
    fail("RELEASE_CORE_SDK_REQUIRED");
  }
}

export async function runPluginReleasePreflight(
  inputPath,
  { desktopCore, publicationChannel } = {},
) {
  const inputBytes = await readFile(absolute(inputPath));
  const input = JSON.parse(inputBytes);
  if (
    input?.schemaVersion !== 1 ||
    !Array.isArray(input.targets) ||
    input.targets.length !== 3 ||
    !input.environment
  )
    fail("RELEASE_PREFLIGHT_INPUT_REQUIRED");
  const { channel, deployed, environment } = input;
  if (channel !== undefined && !isManagedPluginChannel(channel)) fail("RELEASE_CHANNEL_INVALID");
  if (publicationChannel !== undefined && channel !== publicationChannel)
    fail("RELEASE_PREFLIGHT_CHANNEL_MISMATCH");
  if (!Array.isArray(deployed) || !deployed.length) fail("RELEASE_DEPLOYED_INPUT_REQUIRED");
  const deployedChannels = new Set();
  for (const snapshot of deployed) {
    if (typeof snapshot?.id !== "string" || !snapshot.id) fail("RELEASE_SNAPSHOT_ID_REQUIRED");
    if (snapshot.channel === undefined) continue;
    if (!isManagedPluginChannel(snapshot.channel))
      fail("RELEASE_DEPLOYED_CHANNEL_INVALID", snapshot.id);
    deployedChannels.add(snapshot.channel);
  }
  if (channel === undefined && deployedChannels.size) fail("RELEASE_CHANNEL_REQUIRED");
  if (channel !== undefined && deployedChannels.size !== 2)
    fail("RELEASE_DEPLOYED_CHANNELS_REQUIRED");
  if (
    !Array.isArray(input.sources) ||
    input.sources.length !== 3 ||
    new Set(input.sources.map((source) => source.name)).size !== 3
  )
    fail("RELEASE_SOURCE_COVERAGE_REQUIRED");
  const sources = [];
  for (const source of input.sources) {
    if (
      !companyPackageNames.includes(source.name) ||
      !/^[a-f0-9]{40}$/.test(source.head) ||
      !Array.isArray(source.requiredCommits) ||
      !source.requiredCommits.length ||
      !source.requiredCommits.every((commit) => /^[a-f0-9]{40}$/.test(commit))
    )
      fail("RELEASE_SOURCE_COVERAGE_REQUIRED");
    const path = await realpath(absolute(source.path));
    const git = (...args) =>
      execFileSync("git", ["-C", path, ...args], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
      }).trim();
    if (git("rev-parse", "HEAD") !== source.head) fail("RELEASE_SOURCE_HEAD_MISMATCH", source.name);
    if (sourceChanges(path).length) fail("RELEASE_SOURCE_DIRTY", source.name);
    for (const commit of source.requiredCommits) {
      if (
        spawnSync("git", ["-C", path, "merge-base", "--is-ancestor", commit, source.head])
          .status !== 0
      )
        fail("RELEASE_REQUIRED_COMMIT_MISSING", `${source.name}@${commit}`);
    }
    sources.push({ ...source, path, manifest: await read(join(path, "package.json")) });
  }
  if (typeof input.deliveryManifest !== "string" || !isAbsolute(input.deliveryManifest))
    fail("RELEASE_DELIVERY_MANIFEST_REQUIRED");
  const deliveryBytes = await readFile(input.deliveryManifest),
    delivery = JSON.parse(deliveryBytes);
  if (
    delivery?.stage !== "ordinary-three-package-delivery" ||
    delivery.status !== "packaged" ||
    !Array.isArray(delivery.packages) ||
    delivery.packages.length !== 3 ||
    new Set(delivery.packages.map((row) => row.name)).size !== 3
  )
    fail("RELEASE_DELIVERY_MANIFEST_REQUIRED");
  const deliveryCore = findSupportedCore(delivery.core);
  if (!deliveryCore) fail("RELEASE_DELIVERY_CORE_UNVERIFIED");
  const targets = [];
  for (const target of input.targets) {
    const bytes = await readFile(absolute(target.archive)),
      metadata = await read(absolute(target.metadata));
    if (
      !Array.isArray(metadata.supportedCores) ||
      !metadata.supportedCores.length ||
      !metadata.supportedCores.every(
        (core) =>
          findSupportedCore(core) ||
          (desktopCore && core?.head === desktopCore.head && core?.version === desktopCore.version),
      )
    )
      fail("RELEASE_CORE_UNSUPPORTED");
    const manifest = await inspectPluginArchive(target.archive);
    const release = projectPluginRelease({
      manifest,
      artifact: { url: metadata.artifactUrl, size: bytes.length, sha256: digest(bytes) },
      supportedCores: metadata.supportedCores,
      dataCompatibility: metadata.dataCompatibility,
      notes: metadata.notes,
    });
    const source = sources.find((entry) => entry.name === release.name);
    if (
      !source ||
      source.manifest.name !== release.name ||
      source.manifest.version !== release.version
    )
      fail("RELEASE_SOURCE_ARTIFACT_MISMATCH", release.name);
    const delivered = delivery.packages.find((row) => row.name === release.name);
    if (
      !delivered ||
      delivered.version !== release.version ||
      delivered.sha256 !== release.artifact.sha256 ||
      delivered.source?.head !== source.head ||
      (await realpath(absolute(delivered.source?.path))) !== source.path ||
      typeof delivered.filename !== "string" ||
      (await realpath(join(dirname(input.deliveryManifest), "packages", delivered.filename))) !==
        (await realpath(target.archive))
    )
      fail("RELEASE_DELIVERY_SOURCE_MISMATCH", release.name);
    if (delivered.source.kind === "immutable-published-archive") {
      const published = deployed.some(
        (snapshot) =>
          Array.isArray(snapshot.installed) &&
          snapshot.installed.some(
            (installed) =>
              installed.name === release.name &&
              installed.version === release.version &&
              installed.artifactSha256 === release.artifact.sha256,
          ),
      );
      const tag = spawnSync(
        "git",
        ["-C", source.path, "rev-parse", `v${release.version}^{commit}`],
        { encoding: "utf8" },
      );
      if (
        release.name === companyPackageNames[2] ||
        !published ||
        tag.status !== 0 ||
        tag.stdout.trim() !== source.head
      )
        fail("RELEASE_PUBLISHED_ARCHIVE_PROOF_REQUIRED", release.name);
      targets.push({ ...target, metadataSha256: digest(await readFile(target.metadata)), release });
      continue;
    }
    const build = await verifyPackageBuild({
      path: source.path,
      head: source.head,
      buildReceipt: delivered.source.buildReceipt,
      lock: release.name === companyPackageNames[0] ? "package-lock.json" : "pnpm-lock.yaml",
    });
    if (
      build.lockSha256 !== delivered.source.lockSha256 ||
      build.buildReceiptSha256 !== delivered.source.buildReceiptSha256
    )
      fail("RELEASE_DELIVERY_SOURCE_MISMATCH", release.name);
    const publishedOutputs = build.outputs.filter(
      (output) =>
        !delivered.excludedProvenanceFiles?.some(
          (excluded) =>
            /^lib\/business\/.+\/build-inputs\.json$/.test(excluded.path) &&
            excluded.path === output.path &&
            excluded.sha256 === output.sha256,
        ),
    );
    builtArchive(
      target.archive,
      JSON.parse(
        execFileSync("tar", ["-xOf", target.archive, "package/package.json"], {
          encoding: "utf8",
          maxBuffer: 32 * 1024 * 1024,
        }),
      ),
      publishedOutputs,
    );
    targets.push({ ...target, metadataSha256: digest(await readFile(target.metadata)), release });
  }
  if (new Set(targets.map(({ release }) => release.name)).size !== 3)
    fail("RELEASE_TARGET_GRAPH_INCOMPLETE");
  for (const snapshot of [...deployed, { ...environment, id: "current-environment", channel }]) {
    validateGraph(snapshot.installed);
    const appliesVersionFloor = snapshot.channel === undefined || snapshot.channel === channel;
    for (const { release } of targets) {
      const installed = snapshot.installed.find((manifest) => manifest.name === release.name);
      const comparison = comparePluginVersions(release.version, installed.version);
      if (appliesVersionFloor && comparison < 0)
        fail(
          "RELEASE_VERSION_BELOW_DEPLOYED_HIGH_WATER",
          `${snapshot.id}:${release.name}@${installed.version}`,
        );
      if (comparison === 0 && release.artifact.sha256 !== installed.artifactSha256)
        fail(
          "RELEASE_SAME_VERSION_CONTENT_MISMATCH",
          `${snapshot.id}:${release.name}@${installed.version}`,
        );
    }
  }
  validateCore(input.environment.core);
  const releases = targets.map(({ release }) => release);
  const suite = planPluginSuiteUpdate({
    core: input.environment.core,
    installed: input.environment.installed,
    releases,
  });
  if (suite.kind === "blocked") fail("RELEASE_TARGET_COMBINATION_INCOMPATIBLE");
  const updater = input.environment.installed.find(
    (manifest) => manifest.name === companyPackageNames[2],
  );
  const bridge = releases.find((release) => release.name === companyPackageNames[2]);
  const bootstrap =
    updater.geaPluginUpdateStrategy !== "suite" && bridge.updateStrategy === "suite";
  if (
    bootstrap &&
    suite.kind === "ready" &&
    planPluginUpdate({
      release: bridge,
      core: input.environment.core,
      installed: input.environment.installed,
    }).kind !== "ready"
  )
    fail("RELEASE_LEGACY_BRIDGE_REQUIRED");

  return {
    status: "release-preflight-passed",
    ...(channel !== undefined ? { channel } : {}),
    inputSha256: digest(inputBytes),
    deliveryManifestSha256: digest(deliveryBytes),
    deliveryCore: coreIdentity(deliveryCore),
    sources: sources.map(({ manifest: _manifest, ...source }) => source),
    targets,
    targetCombination: {
      strategy: bootstrap ? "legacy-bootstrap" : "suite",
      ...(bootstrap ? { bootstrap: bridge.name } : {}),
      core: input.environment.core,
      packages: targets.map(({ release }) => ({ name: release.name, version: release.version })),
    },
  };
}

export async function readReleaseDesktopCore(proofPath) {
  if (proofPath === undefined) return undefined;
  let desktopCore;
  if (!isAbsolute(proofPath)) throw Error("RELEASE_ABSOLUTE_INPUTS_REQUIRED");
  const proof = JSON.parse(await readFile(proofPath, "utf8"));
  if (proof?.kind !== "desktop" || typeof proof.root !== "string" || !isAbsolute(proof.root))
    throw Error("UPDATE_CORE_PROVENANCE_REQUIRED");
  const { Context } = await import("@deepseek-ai/cordis");
  const { PluginPackages } = await import("@deepseek-ai/dsh-app-boot");
  const context = new Context();
  try {
    await context.plugin(PluginPackages);
    desktopCore = await readPluginUpdateCore(
      {
        profileContext: {
          installAnchor: join(proof.root, "dsh/node_modules/@deepseek-ai/dsh/package.json"),
        },
        fiber: {
          entry: {
            parent: {
              tree: { ctx: { baseUrl: pathToFileURL(join(proof.root, "dsh/package.json")).href } },
            },
          },
        },
        get: (name) => context.get(name),
      },
      proof,
    );
  } finally {
    await context.fiber.dispose();
  }
  return desktopCore;
}
