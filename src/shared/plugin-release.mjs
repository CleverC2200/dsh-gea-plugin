import semver from "semver";

export const companyPackageNames = Object.freeze([
  "@cleverc2200/dsh-agent-workbench",
  "dsh-agent-manage",
  "@cleverc2200/gea-dsh-prototype",
]);
export const personalMemoryPackageName = "@cleverc2200/dsh-personal-memory";
export const updatablePackageNames = Object.freeze([
  ...companyPackageNames,
  personalMemoryPackageName,
  "@changfenhuang/dsh-genui",
]);
export const testPluginChannel = "plugin-detail-test";

export function isManagedPluginChannel(channel) {
  return channel === "stable" || channel === testPluginChannel;
}

export function isManagedPluginName(name) {
  return (
    typeof name === "string" &&
    /^@[a-z0-9][a-z0-9._-]*\/[a-z0-9][a-z0-9._-]*$/.test(name) &&
    !name.startsWith("@deepseek-ai/") &&
    (!updatablePackageNames.includes(name) || name === "@changfenhuang/dsh-genui")
  );
}

export function validatePluginCombination({ core, manifests }) {
  const failures = [];
  const versions = new Map(Object.entries(core.sdk));
  for (const manifest of manifests) {
    if (versions.has(manifest.name))
      failures.push({ code: "DUPLICATE_PACKAGE", packageName: manifest.name });
    versions.set(manifest.name, manifest.version);
  }
  for (const manifest of manifests) {
    for (const [name, range] of Object.entries(manifest.peerDependencies ?? {})) {
      const version = versions.get(name);
      if (!version && manifest.peerDependenciesMeta?.[name]?.optional === true) continue;
      if (!version || !semver.satisfies(version, range))
        failures.push({
          code: "PEER_INCOMPATIBLE",
          packageName: manifest.name,
          dependency: name,
          range,
          installed: version ?? null,
        });
    }
    for (const [name, range] of Object.entries(manifest.dependencies ?? {})) {
      if (
        companyPackageNames.includes(name) &&
        (!versions.has(name) || !semver.satisfies(versions.get(name), range))
      )
        failures.push({
          code: "DEPENDENCY_INCOMPATIBLE",
          packageName: manifest.name,
          dependency: name,
          range,
          installed: versions.get(name) ?? null,
        });
    }
  }
  return failures;
}
function planPluginReplacement({ release, core, installed }) {
  const current = installed.find((manifest) => manifest.name === release.name);
  if (!current) return { kind: "blocked", code: "PACKAGE_NOT_INSTALLED" };
  if (
    !release.supportedCores.some(
      (target) => target.head === core.head && target.version === core.version,
    )
  )
    return { kind: "blocked", code: "CORE_UNSUPPORTED" };
  const comparison = semver.compare(release.version, current.version);
  if (comparison < 0) return { kind: "blocked", code: "DOWNGRADE_FORBIDDEN" };
  if (comparison === 0) {
    if (current.artifactSha256 && current.artifactSha256 !== release.artifact.sha256)
      return { kind: "blocked", code: "SAME_VERSION_CONTENT_MISMATCH" };
    return { kind: "current" };
  }
  if (release.dataCompatibility.kind !== "preserve")
    return { kind: "blocked", code: "DATA_MIGRATION_REQUIRED" };
  return { kind: "ready", release };
}
export function planPluginUpdate({ release, core, installed }) {
  const replacement = planPluginReplacement({ release, core, installed });
  if (replacement.kind !== "ready") return replacement;
  const candidate = {
    name: release.name,
    version: release.version,
    peerDependencies: release.peerDependencies,
    peerDependenciesMeta: release.peerDependenciesMeta,
    dependencies: release.dependencies,
  };
  const failures = validatePluginCombination({
    core,
    manifests: installed.map((manifest) => (manifest.name === release.name ? candidate : manifest)),
  });
  return failures.length
    ? { kind: "blocked", code: "COMBINATION_INCOMPATIBLE", failures }
    : { kind: "ready", release };
}

export function planPluginSuiteVersions({ releases, core, installed }) {
  if (
    releases.length < companyPackageNames.length ||
    releases.length > updatablePackageNames.length ||
    new Set(releases.map((release) => release.name)).size !== releases.length ||
    releases.some((release) => !updatablePackageNames.includes(release.name)) ||
    !companyPackageNames.every(
      (name) => releases.filter((release) => release.name === name).length === 1,
    )
  )
    return { kind: "blocked", code: "RELEASE_NOT_PUBLISHED" };
  const changed = [];
  for (const release of releases) {
    const plan = planPluginReplacement({ release, core, installed });
    if (plan.kind === "blocked") return { ...plan, packageName: release.name };
    if (plan.kind === "ready") changed.push(release);
  }
  return changed.length ? { kind: "ready", releases: changed } : { kind: "current" };
}
export function planPluginSuiteUpdate({ releases, core, installed }) {
  const plan = planPluginSuiteVersions({ releases, core, installed });
  if (plan.kind === "blocked") return plan;
  const changed = plan.kind === "ready" ? plan.releases : [];
  const failures = validatePluginCombination({
    core,
    manifests: installed.map(
      (manifest) => changed.find((release) => release.name === manifest.name) ?? manifest,
    ),
  });
  if (failures.length) return { kind: "blocked", code: "COMBINATION_INCOMPATIBLE", failures };
  return changed.length ? { kind: "ready", releases: changed } : { kind: "current" };
}

export function findPluginUpdatePath({ core, installed, releases, firstStep }) {
  function search(installed, remaining, order) {
    if (!remaining.length)
      return validatePluginCombination({ core, manifests: installed }).length ? null : order;
    for (const release of remaining) {
      if (!order.length && firstStep !== undefined && release.name !== firstStep) continue;
      const plan = planPluginUpdate({ release, core, installed });
      if (plan.kind !== "ready" && plan.kind !== "current") continue;
      const next =
        plan.kind === "current"
          ? installed
          : installed.map((manifest) =>
              manifest.name === release.name
                ? { ...release, artifactSha256: release.artifact.sha256 }
                : manifest,
            );
      const result = search(
        next,
        remaining.filter((entry) => entry !== release),
        [...order, release.name],
      );
      if (result) return result;
    }
    return null;
  }
  return search(installed, releases, []);
}

export function projectPluginRelease({
  manifest,
  artifact,
  supportedCores,
  dataCompatibility,
  notes,
}) {
  const peers = manifest.peerDependencies ?? {};
  return parsePluginRelease({
    schema: 1,
    name: manifest.name,
    version: manifest.version,
    ...(manifest.geaPluginUpdateStrategy
      ? { updateStrategy: manifest.geaPluginUpdateStrategy }
      : {}),
    artifact,
    supportedCores: supportedCores.map(({ head, version }) => ({
      head,
      version,
    })),
    requires: Object.fromEntries(
      Object.entries(peers).filter(([name]) => companyPackageNames.includes(name)),
    ),
    peerDependencies: peers,
    peerDependenciesMeta: manifest.peerDependenciesMeta ?? {},
    dependencies: manifest.dependencies ?? {},
    dataCompatibility,
    notes,
  });
}

const record = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const fail = () => {
  throw Error("RELEASE_INVALID");
};
function ranges(value) {
  if (!record(value)) fail();
  for (const [name, range] of Object.entries(value))
    if (!name || typeof range !== "string" || !semver.validRange(range)) fail();
  return structuredClone(value);
}
export function parseManagedPluginRelease(value) {
  return parseRelease(value, true);
}

export function parsePluginRelease(value) {
  return parseRelease(value, false);
}

function parseRelease(value, managed) {
  if (
    !record(value) ||
    value.schema !== 1 ||
    !(managed ? isManagedPluginName(value.name) : updatablePackageNames.includes(value.name)) ||
    !semver.valid(value.version)
  )
    fail();
  if (
    value.updateStrategy !== undefined &&
    (!["suite", "managed-suite"].includes(value.updateStrategy) ||
      value.name !== companyPackageNames[2])
  )
    fail();
  const artifact = value.artifact;
  if (
    !record(artifact) ||
    typeof artifact.url !== "string" ||
    !Number.isSafeInteger(artifact.size) ||
    artifact.size <= 0 ||
    !/^[a-f0-9]{64}$/.test(artifact.sha256)
  )
    fail();
  const url = new URL(artifact.url);
  if (
    url.protocol !== "https:" ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    !url.pathname.split("/").includes(artifact.sha256)
  )
    fail();
  if (!Array.isArray(value.supportedCores) || !value.supportedCores.length) fail();
  const supportedCores = value.supportedCores.map((core) => {
    if (!record(core) || !/^[a-f0-9]{40}$/.test(core.head) || !semver.valid(core.version)) fail();
    return { head: core.head, version: core.version };
  });
  if (new Set(supportedCores.map((core) => core.head)).size !== supportedCores.length) fail();
  const { peerDependencies, dependencies, peerDependenciesMeta } = parseManifest(
    value,
    true,
    managed,
  );
  const requires = ranges(value.requires);
  const projected = Object.fromEntries(
    Object.entries(peerDependencies).filter(([name]) => companyPackageNames.includes(name)),
  );
  if (
    JSON.stringify(Object.entries(projected).sort()) !==
    JSON.stringify(Object.entries(requires).sort())
  )
    fail();
  const data = value.dataCompatibility;
  if (
    !record(data) ||
    !["preserve", "migration-required"].includes(data.kind) ||
    (data.kind === "migration-required" && (typeof data.note !== "string" || !data.note.trim()))
  )
    fail();
  if (typeof value.notes !== "string") fail();
  return {
    schema: 1,
    ...(value.updateStrategy ? { updateStrategy: value.updateStrategy } : {}),
    name: value.name,
    version: value.version,
    artifact: {
      url: artifact.url,
      size: artifact.size,
      sha256: artifact.sha256,
    },
    supportedCores,
    requires,
    peerDependencies,
    peerDependenciesMeta,
    dependencies,
    dataCompatibility:
      data.kind === "preserve"
        ? { kind: "preserve" }
        : { kind: "migration-required", note: data.note },
    notes: value.notes,
  };
}

export function parsePluginManifest(value, managed = false) {
  return parseManifest(value, true, managed);
}
export function parseInstalledPluginManifest(value) {
  return parseManifest(value, false);
}
function parseManifest(value, publication, managed = false) {
  if (
    !record(value) ||
    typeof value.name !== "string" ||
    !value.name ||
    (publication &&
      !(managed ? isManagedPluginName(value.name) : updatablePackageNames.includes(value.name))) ||
    !semver.valid(value.version)
  )
    fail();
  if (
    value.geaPluginUpdateStrategy !== undefined &&
    (!["suite", "managed-suite"].includes(value.geaPluginUpdateStrategy) ||
      value.name !== companyPackageNames[2])
  )
    fail();
  if (!record(value.dependencies ?? {})) fail();
  const peerDependencies = ranges(value.peerDependencies ?? {}),
    dependencies = ranges(
      publication
        ? (value.dependencies ?? {})
        : Object.fromEntries(
            Object.entries(value.dependencies ?? {}).filter(([name]) =>
              companyPackageNames.includes(name),
            ),
          ),
    );
  const peerDependenciesMeta = {};
  if (!record(value.peerDependenciesMeta ?? {})) fail();
  for (const [name, meta] of Object.entries(value.peerDependenciesMeta ?? {})) {
    if (!publication && !Object.hasOwn(peerDependencies, name)) continue;
    if (
      !record(meta) ||
      typeof meta.optional !== "boolean" ||
      !Object.hasOwn(peerDependencies, name)
    )
      fail();
    peerDependenciesMeta[name] = { optional: meta.optional };
  }
  return {
    name: value.name,
    version: value.version,
    ...(value.geaPluginUpdateStrategy
      ? { geaPluginUpdateStrategy: value.geaPluginUpdateStrategy }
      : {}),
    peerDependencies,
    peerDependenciesMeta,
    dependencies,
  };
}

export function comparePluginVersions(left, right) {
  return semver.compare(left, right);
}
export function parsePluginChannel(value, { readManagedReleases = true } = {}) {
  if (
    !record(value) ||
    value.schema !== 1 ||
    typeof value.channel !== "string" ||
    !value.channel ||
    !Number.isSafeInteger(value.revision) ||
    value.revision < 1 ||
    !Array.isArray(value.releases) ||
    value.releases.length === 0 ||
    value.releases.length > companyPackageNames.length
  )
    throw Error("SOURCE_CHANNEL_INVALID");
  for (const date of [value.issuedAt, value.expiresAt]) {
    if (
      typeof date !== "string" ||
      !Number.isFinite(Date.parse(date)) ||
      new Date(date).toISOString() !== date
    )
      throw Error("SOURCE_CHANNEL_TIME_INVALID");
  }
  if (Date.parse(value.expiresAt) <= Date.parse(value.issuedAt))
    throw Error("SOURCE_CHANNEL_TIME_INVALID");
  const parseReference = (reference, acceptsName) => {
    if (
      !record(reference) ||
      !acceptsName(reference.name) ||
      typeof reference.url !== "string" ||
      !/^[a-f0-9]{64}$/.test(reference.sha256)
    )
      throw Error("SOURCE_CHANNEL_INVALID");
    const url = new URL(reference.url);
    if (
      url.protocol !== "https:" ||
      url.username ||
      url.password ||
      url.search ||
      url.hash ||
      /[%\\]/.test(reference.url) ||
      !url.pathname.split("/").includes(reference.sha256)
    )
      throw Error("SOURCE_URL_FORBIDDEN");
    return {
      name: reference.name,
      url: reference.url,
      sha256: reference.sha256,
    };
  };
  const releases = value.releases.map((reference) =>
    parseReference(reference, (name) => companyPackageNames.includes(name)),
  );
  let companionReleases;
  if (value.companionReleases !== undefined) {
    if (
      !Array.isArray(value.companionReleases) ||
      !value.companionReleases.length ||
      releases.length !== 1 ||
      releases[0].name !== "@cleverc2200/gea-dsh-prototype"
    )
      throw Error("SOURCE_CHANNEL_INVALID");
    companionReleases = value.companionReleases.map((reference) =>
      parseReference(reference, (name) => companyPackageNames.includes(name)),
    );
  }
  const combined = [...releases, ...(companionReleases ?? [])];
  if (
    combined.length > companyPackageNames.length ||
    new Set(combined.map((reference) => reference.name)).size !== combined.length
  )
    throw Error("SOURCE_CHANNEL_INVALID");
  if (
    value.suite !== undefined &&
    (value.suite !== true || combined.length !== companyPackageNames.length)
  )
    throw Error("SOURCE_CHANNEL_INVALID");
  let optionalReleases;
  if (value.optionalReleases !== undefined) {
    if (
      !Array.isArray(value.optionalReleases) ||
      !value.optionalReleases.length ||
      value.optionalReleases.length > 2
    )
      throw Error("SOURCE_CHANNEL_INVALID");
    optionalReleases = value.optionalReleases.map((reference) =>
      parseReference(
        reference,
        (name) => name === personalMemoryPackageName || name === "@changfenhuang/dsh-genui",
      ),
    );
  }
  if (
    optionalReleases &&
    new Set(optionalReleases.map((row) => row.name)).size !== optionalReleases.length
  )
    throw Error("SOURCE_CHANNEL_INVALID");
  if (
    optionalReleases?.some((row) => row.name === "@changfenhuang/dsh-genui") &&
    Array.isArray(value.managedReleases) &&
    value.managedReleases.some((row) => row?.name === "@changfenhuang/dsh-genui")
  )
    throw Error("SOURCE_CHANNEL_INVALID");
  let managedReleases;
  if (
    readManagedReleases &&
    value.managedReleases !== undefined &&
    isManagedPluginChannel(value.channel)
  ) {
    if (!Array.isArray(value.managedReleases)) throw Error("SOURCE_CHANNEL_INVALID");
    managedReleases = value.managedReleases.map((reference) =>
      parseReference(reference, isManagedPluginName),
    );
    if (new Set(managedReleases.map(({ name }) => name)).size !== managedReleases.length)
      throw Error("SOURCE_CHANNEL_INVALID");
  }
  return {
    schema: 1,
    channel: value.channel,
    revision: value.revision,
    issuedAt: value.issuedAt,
    expiresAt: value.expiresAt,
    ...(value.suite ? { suite: true } : {}),
    releases,
    ...(companionReleases ? { companionReleases } : {}),
    ...(optionalReleases ? { optionalReleases } : {}),
    ...(managedReleases ? { managedReleases } : {}),
  };
}

export function mergePluginChannelRelease({ previous, release, revision, issuedAt, expiresAt }) {
  const channel = parsePluginChannel(previous);
  if (!Number.isSafeInteger(revision) || revision <= channel.revision)
    throw Error("CHANNEL_REVISION_REQUIRED");
  if (release.name === personalMemoryPackageName)
    return parsePluginChannel({
      ...channel,
      revision,
      issuedAt,
      expiresAt,
      optionalReleases: [release],
    });
  const managed = isManagedPluginName(release.name);
  if (managed && !isManagedPluginChannel(channel.channel)) throw Error("SOURCE_CHANNEL_INVALID");
  if (!managed && channel.suite) throw Error("CHANNEL_SUITE_REPLACEMENT_REQUIRED");
  const selected = managed
    ? "managedReleases"
    : channel.companionReleases && release.name !== "@cleverc2200/gea-dsh-prototype"
      ? "companionReleases"
      : "releases";
  const references = channel[selected] ?? [];
  return parsePluginChannel({
    ...channel,
    revision,
    issuedAt,
    expiresAt,
    [selected]: references.some((reference) => reference.name === release.name)
      ? references.map((reference) => (reference.name === release.name ? release : reference))
      : [...references, release],
  });
}
export function satisfiesPluginVersion(version, range) {
  return semver.satisfies(version, range);
}
