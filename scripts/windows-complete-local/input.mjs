import { isAbsolute, join } from "node:path";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { execFileSync } from "node:child_process";
import { isDeepStrictEqual, parseArgs } from "node:util";
import { pathToFileURL } from "node:url";
import {
  companyPackageNames,
  comparePluginVersions,
  updatablePackageNames,
} from "../../src/shared/plugin-release.mjs";
import { selectWindowsCore, windows04 } from "./desktop-core.mjs";
import { ciCores } from "../ci-core-policy.mjs";
import { assertMacBaseline } from "../mac-complete-local/baseline.mjs";
import semver from "semver";

const desktopCore = ciCores("required")[0];
export const personalMemoryPackage = "@cleverc2200/dsh-personal-memory";
export const desktopPackageNames = [...companyPackageNames, personalMemoryPackage];

export function verifyDesktopPluginArchive(path, row, input) {
  if (row.name === "@cleverc2200/gea-dsh-prototype") {
    const manifest = JSON.parse(
      execFileSync("tar", ["-xOf", path, "package/package.json"], {
        encoding: "utf8",
        timeout: 30000,
        maxBuffer: 1024 * 1024,
      }),
    );
    if (manifest.geaPluginUpdateStrategy !== "managed-suite")
      throw Error("DESKTOP_MANAGED_INSTALLATION_HOST_REQUIRED");
    return;
  }
  if (row.name !== personalMemoryPackage) return;
  const options = { encoding: "utf8", timeout: 30000, maxBuffer: 16 * 1024 * 1024 };
  const entries = execFileSync("tar", ["-tzf", path], options).trim().split(/\r?\n/);
  const listing = execFileSync("tar", ["-tvzf", path], options).trim().split(/\r?\n/);
  if (
    new Set(entries).size !== entries.length ||
    entries.some(
      (name) =>
        !name.startsWith("package/") ||
        /[\\\r\t]/.test(name) ||
        name.split("/").some((part) => part === "." || part === "..") ||
        name.includes("/node_modules/"),
    ) ||
    listing.length !== entries.length ||
    listing.some((line) => !["-", "d"].includes(line[0])) ||
    !["package.json", "index.mjs", "settings.mjs", "lib/client.js", "cordis.patch.yml"].every(
      (file) => entries.includes("package/" + file),
    )
  )
    throw Error("DESKTOP_PERSONAL_MEMORY_ARCHIVE_INVALID");
  const manifest = JSON.parse(execFileSync("tar", ["-xOf", path, "package/package.json"], options));
  const gea = input.seed.packages.find((item) => item.name === "@cleverc2200/gea-dsh-prototype");
  if (
    manifest.name !== row.name ||
    manifest.version !== row.version ||
    manifest.exports?.["./client"] !== "./lib/client.js" ||
    !semver.satisfies(gea.version, manifest.peerDependencies?.[gea.name] ?? "<0.0.0")
  )
    throw Error("DESKTOP_PERSONAL_MEMORY_ARCHIVE_INVALID");
}
export const desktopCoreHead = desktopCore.head;
export const coreArtifactPaths = [
  "package.json",
  "lib/main.js",
  "dsh/package.json",
  ...[
    "dsh",
    "dsh-desktop-host",
    "dsh-app-boot",
    "cordis",
    "dsh-plugin-manager",
    "dsh-atomic-write",
  ].flatMap((name) => [
    `dsh/node_modules/@deepseek-ai/${name}/package.json`,
    ...(name === "dsh" ? [] : [`dsh/node_modules/@deepseek-ai/${name}/lib/index.js`]),
  ]),
  "dsh/node_modules/@deepseek-ai/dsh-plugin-manager/lib/types/operations.js",
];
const oss = "https://synear-gea.oss-cn-hangzhou.aliyuncs.com";
const validSha = (value) =>
  typeof value === "string" && /^[a-f0-9]{64}$/.test(value) && value !== "0".repeat(64);

function verifyDesktopArtifacts(core) {
  if (
    !Array.isArray(core.artifacts) ||
    core.artifacts.length !== coreArtifactPaths.length ||
    new Set(core.artifacts.map((row) => row?.path)).size !== coreArtifactPaths.length ||
    !coreArtifactPaths.every((path) =>
      core.artifacts.some((row) => row.path === path && validSha(row.sha256)),
    )
  )
    throw Error("DESKTOP_CORE_INVALID");
}

export async function readDesktopInput(file, sourceSha) {
  const input = JSON.parse(await readFile(file, "utf8"));
  if (input.scope === "windows-isolated") throw Error("DESKTOP_THREE_PACKAGES_REQUIRED");
  const packages = input?.seed?.packages;
  const required = selectWindowsCore(input);
  const current = required.head === windows04.head;
  const names = current ? updatablePackageNames : desktopPackageNames;
  const prefix = current ? "/plugin-release/0.4/" : "/plugin-release/";
  if (
    !Array.isArray(packages) ||
    (current ? packages.length !== names.length : packages.length < 3 || packages.length > 4) ||
    new Set(packages.map((row) => row?.name)).size !== packages.length ||
    packages.some((row) => !names.includes(row?.name)) ||
    !companyPackageNames.every((name) => packages.some((row) => row?.name === name))
  )
    throw Error(current ? "DESKTOP_FIVE_PACKAGES_REQUIRED" : "DESKTOP_THREE_PACKAGES_REQUIRED");
  if (!/^[a-f0-9]{40}$/.test(sourceSha ?? "") || input.geaSourceSha !== sourceSha)
    throw Error("DESKTOP_SOURCE_MISMATCH");
  if (input.schemaVersion !== 1) throw Error("DESKTOP_INPUT_INVALID");
  if (input.pluginSourceSha !== undefined && !/^[a-f0-9]{40}$/.test(input.pluginSourceSha ?? ""))
    throw Error("DESKTOP_PLUGIN_SOURCE_INVALID");
  try {
    if (
      typeof input.desktopVersion !== "string" ||
      !input.desktopVersion.startsWith(required.version + ".") ||
      input.desktopVersion.includes("+") ||
      comparePluginVersions(input.desktopVersion, "0.2.0-rc.2.20261018.1") <= 0
    )
      throw Error();
  } catch {
    throw Error("DESKTOP_VERSION_INVALID");
  }
  const core = input.seed.core;
  if (core?.head !== required.head || core?.version !== required.version)
    throw Error(
      `DESKTOP_CORE_POLICY_MISMATCH: seed.core must use ${desktopCore.head} (${desktopCore.version}) from scripts/ci-core-policy.json required; regenerate the desktop input and Core artifact proof`,
    );
  verifyDesktopArtifacts(core);
  const { frozenRuntime } = input;
  if (frozenRuntime !== undefined) {
    if (!current || process.env.GEA_WINDOWS_SIGNED === "1" || process.env.GITHUB_ACTIONS === "true")
      throw Error("DESKTOP_BUILD_ENV_MISMATCH");
    const { receipt, output, evidence, ui } = frozenRuntime;
    if (![receipt, output, evidence, ui].every(isAbsolute)) throw Error("DESKTOP_INPUT_INVALID");
    const bytes = await readFile(receipt);
    if (
      createHash("sha256").update(bytes).digest("hex") !==
      "2475bef6c1827fcc758f4998cf6bcf0a8344314c9a52a7d588bfb8499aac47ba"
    )
      throw Error("DESKTOP_RUNTIME_MISMATCH");
    const base = JSON.parse(bytes);
    const integration = await readFile(base.integration.path);
    if (
      createHash("sha256").update(integration).digest("hex") !== base.integration.sha256 ||
      JSON.parse(integration).repositories.find((row) => row.repo === "dsh-gea-plugin").head !==
        input.pluginSourceSha
    )
      throw Error("DESKTOP_GEA_PACKAGE_SOURCE_MISMATCH");
    if (!isDeepStrictEqual({ ...input.seed, source: base.manifest.source }, base.manifest))
      throw Error("DESKTOP_ARCHIVE_BINDING_INVALID");
  } else {
    const memory = packages.find((row) => row.name === personalMemoryPackage);
    if (!memory || !/^[a-f0-9]{40}$/.test(memory.sourceSha ?? ""))
      throw Error("DESKTOP_PERSONAL_MEMORY_REQUIRED");
    for (const row of packages) {
      const file = `${row.name.replace(/^@/, "").replace("/", "-")}-${row.version}.tgz`;
      try {
        comparePluginVersions(row.version, row.version);
        if (!validSha(row.sha256) || row.url !== `${oss}${prefix}packages/${row.sha256}/${file}`)
          throw Error();
      } catch {
        throw Error("DESKTOP_ARCHIVE_BINDING_INVALID");
      }
    }
  }
  const source = input.seed.source;
  if (
    source?.channel !== "stable" ||
    source.channelUrl !== `${oss}${prefix}channels/plugin-detail-stable.json` ||
    source.authenticationRef !== "anonymous" ||
    JSON.stringify(source.allowed) !== JSON.stringify([{ origin: oss, pathPrefix: prefix }])
  )
    throw Error("DESKTOP_SOURCE_CONFIG_CHANGED");
  if (frozenRuntime) return input;
  return {
    schemaVersion: 1,
    ...(current && input.predecessorRun ? { predecessorRun: input.predecessorRun } : {}),
    ...(current && input.fromNightly === true ? { fromNightly: true } : {}),
    geaSourceSha: input.geaSourceSha,
    ...(input.pluginSourceSha === undefined ? {} : { pluginSourceSha: input.pluginSourceSha }),
    desktopVersion: input.desktopVersion,
    seed: {
      packages: packages
        .map(({ name, version, url, sha256, sourceSha }) => ({
          name,
          version,
          url,
          sha256,
          ...(name === personalMemoryPackage ? { sourceSha } : {}),
        }))
        .sort((a, b) => names.indexOf(a.name) - names.indexOf(b.name)),
      core: {
        head: core.head,
        version: core.version,
        artifacts: core.artifacts.map(({ path, sha256 }) => ({ path, sha256 })),
      },
      source: {
        channel: source.channel,
        channelUrl: source.channelUrl,
        authenticationRef: source.authenticationRef,
        allowed: source.allowed,
      },
    },
  };
}
export function readDesktopPluginSource(input, checkout) {
  const head = input.pluginSourceSha ?? input.geaSourceSha;
  try {
    if (!/^[a-f0-9]{40}$/.test(head ?? "")) throw Error();
    execFileSync("git", ["merge-base", "--is-ancestor", head, input.geaSourceSha], {
      cwd: checkout,
      stdio: "pipe",
    });
    const manifest = JSON.parse(
      execFileSync("git", ["show", head + ":package.json"], {
        cwd: checkout,
        encoding: "utf8",
      }),
    );
    if (
      manifest.name !== "@cleverc2200/gea-dsh-prototype" ||
      !input.seed.packages.some(
        (row) => row.name === manifest.name && row.version === manifest.version,
      )
    )
      throw Error();
    return { head, name: manifest.name, version: manifest.version };
  } catch {
    throw Error("DESKTOP_GEA_PACKAGE_SOURCE_MISMATCH");
  }
}

export async function bindCandidatePlugin(input, checkout, directory, expected) {
  const head = execFileSync("git", ["rev-parse", "HEAD"], {
    cwd: checkout,
    encoding: "utf8",
  }).trim();
  if (head !== input.geaSourceSha) throw Error("CANDIDATE_PLUGIN_SOURCE_MISMATCH");
  const { name, version } = JSON.parse(await readFile(join(checkout, "package.json"), "utf8"));
  if (name !== "@cleverc2200/gea-dsh-prototype" || !semver.valid(version) || !validSha(expected))
    throw Error("CANDIDATE_PLUGIN_INVALID");
  const filename = `cleverc2200-gea-dsh-prototype-${version}.tgz`;
  const path = join(directory, filename);
  const bytes = await readFile(path);
  if (
    bytes.length > 32 * 1024 * 1024 ||
    createHash("sha256").update(bytes).digest("hex") !== expected
  )
    throw Error("CANDIDATE_PLUGIN_CHANGED");
  const entry = (file) =>
    execFileSync("tar", ["-xOf", path, "package/" + file], { maxBuffer: 32 * 1024 * 1024 });
  const manifest = JSON.parse(entry("package.json"));
  if (
    manifest.name !== name ||
    manifest.version !== version ||
    manifest.geaPluginUpdateStrategy !== "managed-suite"
  )
    throw Error("CANDIDATE_PLUGIN_IDENTITY");
  for (const file of ["lib/client.js", "lib/host.js"])
    if (!entry(file).equals(await readFile(join(checkout, file))))
      throw Error("CANDIDATE_PLUGIN_BUILD_MISMATCH");
  const seed = structuredClone(input.seed);
  const index = seed.packages.findIndex((pkg) => pkg.name === name);
  if (index < 0) throw Error("DESKTOP_THREE_PACKAGES_REQUIRED");
  seed.packages[index] = { name, version, sha256: expected };
  const bound = { ...input, pluginSourceSha: input.geaSourceSha, seed };
  readDesktopPluginSource(bound, checkout);
  return { input: bound, name, filename, bytes };
}

export function resolveDesktopAcceptanceSource(sourceSha, qualifiedSourceSha, checkout) {
  const expected = qualifiedSourceSha ?? sourceSha;
  if (!/^[a-f0-9]{40}$/.test(expected ?? "")) throw Error("DESKTOP_NATIVE_SOURCE_INVALID");
  if (qualifiedSourceSha !== undefined) {
    try {
      const head = execFileSync("git", ["rev-parse", "HEAD"], {
        cwd: checkout,
        encoding: "utf8",
      }).trim();
      if (head !== sourceSha) throw Error();
      execFileSync("git", ["merge-base", "--is-ancestor", expected, head], {
        cwd: checkout,
        stdio: "pipe",
      });
    } catch {
      throw Error("DESKTOP_NATIVE_SOURCE_INVALID");
    }
  }
  return expected;
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { values } = parseArgs({
    options: {
      input: { type: "string" },
      "source-sha": { type: "string" },
      "mac-baseline": { type: "boolean" },
      "check-candidate": { type: "boolean" },
    },
  });
  let input = await readDesktopInput(values.input, values["source-sha"]);
  if (values["check-candidate"])
    input = (
      await bindCandidatePlugin(
        input,
        process.cwd(),
        join(process.env.RUNNER_TEMP, "candidate-plugin"),
        process.env.GEA_CANDIDATE_PLUGIN_SHA256,
      )
    ).input;
  if (values["mac-baseline"]) assertMacBaseline(input.seed.core.head);
  console.log(
    JSON.stringify({
      status: "input-validated",
      built: false,
      ...(input.fromNightly ? { fromNightly: true } : {}),
      desktopVersion: input.desktopVersion,
      geaSourceSha: input.geaSourceSha,
      core: { head: input.seed.core.head, version: input.seed.core.version },
      packages: input.seed.packages,
    }),
  );
}
