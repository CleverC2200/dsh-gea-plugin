import { writeFileAtomic } from "@deepseek-ai/dsh-atomic-write";
import type { Context } from "@deepseek-ai/cordis";
import type {} from "@deepseek-ai/dsh-plugin-manager";
import { mkdir, readFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, normalize } from "node:path";
import {
  companyPackageNames,
  isManagedPluginName,
  validatePluginCombination,
} from "../shared/plugin-release.mjs";
import type { ManagedPause } from "../shared/plugin-update-wire.ts";
import type { Business } from "./business.ts";
import {
  createManagedPluginReleaseSource,
  managedPluginChannels,
  parsePluginReleaseSourceConfig,
  type ManagedPluginEnvironment,
  type ManagedPluginSources,
} from "./plugin-release-source.ts";
import { readPluginUpdateCore } from "./plugin-update-core.ts";
import type { PluginUpdatePriority } from "./plugin-update-priority.ts";
import { object, optionalFile } from "./plugin-update-profile.ts";
import { prepareWindowsFileCommit } from "./plugin-update-windows.ts";
import {
  managedInstallAttempts,
  stageTestBundles,
  type TestBundleArchive,
} from "./test-plugin-installation.ts";
import { createTestPluginRuntime } from "./test-plugin-runtime.ts";

const refreshIntervalMs = 120_000;
type Identity = Pick<
  Business,
  "status" | "watchIdentity" | "identitySignal" | "assertManagedPluginIdentity"
>;

export function mountManagedPluginDistribution(
  ctx: Context,
  business: Identity,
  sources: ManagedPluginSources,
  pluginUpdates: unknown,
  directory: string,
  priority: PluginUpdatePriority,
) {
  const lifetime = new AbortController();
  const manager = ctx.pluginManager;
  const runtime = createTestPluginRuntime(ctx);
  const archiveDirectory = join(directory, "archives");
  const noBundles = new Set<string>();
  const profileDependencies = async () =>
    object(
      object(JSON.parse(await readFile(join(ctx.profileContext.dir, "package.json"), "utf8")))
        .dependencies ?? {},
    );
  const managedArchive = (spec: unknown) => {
    if (typeof spec !== "string" || !spec.startsWith("file:")) return;
    const path = normalize(spec.slice(5));
    if (
      isAbsolute(path) &&
      dirname(path) === archiveDirectory &&
      /^[a-f0-9]{64}\.tgz$/.test(basename(path))
    )
      return path;
  };
  let migrated = false;
  const migrateLegacySelection = async () => {
    if (migrated) return;
    const bytes = await optionalFile(join(directory, "managed-bundles.json"));
    if (bytes) {
      const names: unknown = JSON.parse(bytes.toString("utf8"));
      if (!Array.isArray(names) || !names.every(isManagedPluginName))
        throw Error("TEST_PLUGIN_OWNERSHIP_INVALID");
      const dependencies = await profileDependencies();
      for (const bundle of await manager.listBundles()) {
        if (
          !bundle.enabled ||
          !names.includes(bundle.name) ||
          !managedArchive(dependencies[bundle.name])
        )
          continue;
        lifetime.signal.throwIfAborted();
        const outcome = await manager.setBundleEnabled(bundle.name, false);
        if (outcome.application !== "applied") throw Error("TEST_PLUGIN_LEGACY_DISABLE_FAILED");
      }
    }
    migrated = true;
  };
  let mountedIdentity: AbortSignal | undefined;
  const eligibleEnvironment = () => {
    const status = business.status();
    if (status.authenticated && sources[status.environment] !== undefined)
      return status.environment;
  };
  const report = (error: unknown) => {
    if (lifetime.signal.aborted || (error instanceof Error && error.name === "AbortError")) return;
    ctx.logger.warn("Managed plugin distribution failed", error);
    const diagnostic =
      error instanceof Error && /^[A-Z][A-Z_0-9]{0,100}$/.test(error.message)
        ? error.message
        : "MANAGED_PLUGIN_DISTRIBUTION_FAILED";
    void mkdir(directory, { recursive: true, mode: 0o700 })
      .then(() =>
        writeFileAtomic(join(directory, "last-failure.json"), JSON.stringify({ diagnostic }), {
          mode: 0o600,
        }),
      )
      .catch(() => {});
  };
  const loadSource = async (environment: ManagedPluginEnvironment) => {
    const sourceConfig = parsePluginReleaseSourceConfig(sources[environment]);
    if (sourceConfig.channel !== managedPluginChannels[environment])
      throw Error("SOURCE_CHANNEL_INVALID");
    if (sourceConfig.authenticationRef !== "anonymous")
      throw Error("UPDATE_SOURCE_AUTHENTICATION_UNSUPPORTED");
    const core = await readPluginUpdateCore(ctx, object(pluginUpdates).core);
    const source = createManagedPluginReleaseSource(sourceConfig, {
      trustDirectory: join(
        directory,
        environment === "test" ? "source-trust" : "stable-source-trust",
      ),
      resolveAuthentication: async () => ({}),
      fileCommit:
        process.platform === "win32"
          ? await prepareWindowsFileCommit(
              join(directory, "windows-platform"),
              ctx.profileContext.installAnchor,
              core.version,
            )
          : undefined,
    });
    return {
      core,
      source,
      attempts: await managedInstallAttempts(directory, environment, ctx.logger),
    };
  };
  const sourceLoading: Partial<Record<ManagedPluginEnvironment, ReturnType<typeof loadSource>>> =
    {};
  let paused: ManagedPause | undefined;
  let retryKey: string | undefined;
  let lastWarnedVersions: string | undefined;
  let restartCheck: ReturnType<typeof setTimeout> | undefined;
  async function reconcile() {
    lifetime.signal.throwIfAborted();
    await migrateLegacySelection();
    const environment = eligibleEnvironment();
    if (environment === undefined) return;
    mountedIdentity = business.identitySignal();
    const signal = AbortSignal.any([lifetime.signal, mountedIdentity]);
    const { core, source, attempts } = await (sourceLoading[environment] ??= loadSource(
      environment,
    ).catch((error) => {
      delete sourceLoading[environment];
      throw error;
    }));
    let releases: Awaited<ReturnType<typeof source.check>>;
    try {
      await business.assertManagedPluginIdentity(environment, signal);
      releases = await source.check(AbortSignal.any([signal, AbortSignal.timeout(60_000)]));
    } catch (error) {
      runtime.retain(noBundles);
      throw error;
    }
    signal.throwIfAborted();
    const installed = await manager.listBundles();
    const dependencies = await profileDependencies();
    const authorized = new Set<string>();
    const companyManifests = installed.flatMap(({ name, version }) =>
      version && companyPackageNames.some((company) => company === name) ? [{ name, version }] : [],
    );
    const archives: TestBundleArchive[] = [];
    for (const release of releases) {
      signal.throwIfAborted();
      const current = installed.find(({ name }) => name === release.name);
      const spec = dependencies[release.name];
      const path = managedArchive(spec);
      if ((current || spec !== undefined) && !path) continue;
      if (
        release.dataCompatibility.kind !== "preserve" ||
        !release.supportedCores.some(
          ({ head, version }) => head === core.head && version === core.version,
        )
      )
        continue;
      const compatibility = validatePluginCombination({
        core,
        manifests: [
          ...companyManifests,
          {
            ...release,
            peerDependencies: Object.fromEntries(
              Object.entries(release.peerDependencies).filter(
                ([name]) =>
                  name.startsWith("@deepseek-ai/") ||
                  companyPackageNames.some((company) => company === name),
              ),
            ),
          },
        ],
      });
      if (compatibility.length) {
        ctx.logger.warn("Managed plugin requires a compatible Core", release.name);
        continue;
      }
      try {
        if (path && current?.version && runtime.has(release.name)) authorized.add(release.name);
        const archive = await source.download(
          release,
          archiveDirectory,
          AbortSignal.any([signal, AbortSignal.timeout(120_000)]),
        );
        signal.throwIfAborted();
        source.assertCurrentRelease(release);
        if (current?.version !== release.version || path !== archive) {
          archives.push({ release, archivePath: archive, previousSpec: spec });
          continue;
        }
        if (current.enabled) throw Error("TEST_PLUGIN_PERSISTENT_SELECTION");
        await runtime.activate(release.name, signal);
        authorized.add(release.name);
      } catch (error) {
        signal.throwIfAborted();
        report(error);
      }
    }
    runtime.retain(authorized);
    if (!archives.length) {
      paused = undefined;
      retryKey = undefined;
      lastWarnedVersions = undefined;
      return;
    }
    const staging = await priority.managed(signal, (preparation) => {
      const retry = retryKey;
      retryKey = undefined;
      return stageTestBundles(
        ctx,
        directory,
        core,
        archives,
        () => {
          for (const { release } of archives) source.assertCurrentRelease(release);
        },
        preparation,
        attempts,
        retry,
      );
    });
    if (!staging || signal.aborted) return;
    if (typeof staging === "object") {
      paused = staging.paused;
      if (staging.error) report(staging.error);
      return;
    }
    if (staging !== "waiting") paused = undefined;
    if (staging === "incompatible") {
      const versions = archives
        .map(({ release }) => release.name + "@" + release.version)
        .join(", ");
      if (lastWarnedVersions !== versions)
        ctx.logger.warn("Managed plugins require compatible installed packages", versions);
      lastWarnedVersions = versions;
      return;
    }
    lastWarnedVersions = undefined;
    if (staging === "waiting" && !restartCheck && !signal.aborted) {
      restartCheck = setTimeout(() => {
        restartCheck = undefined;
        if (eligibleEnvironment() !== undefined) schedule();
      }, 2_000);
      restartCheck.unref();
    }
  }
  let running: Promise<void> | undefined;
  let requested = false;
  const schedule = () => {
    requested = true;
    running ??= Promise.resolve()
      .then(async () => {
        while (requested && !lifetime.signal.aborted) {
          requested = false;
          await reconcile().catch(report);
        }
      })
      .finally(() => {
        running = undefined;
        if (requested && !lifetime.signal.aborted) schedule();
      });
  };
  const unwatch = business.watchIdentity(() => {
    if (mountedIdentity !== business.identitySignal() || eligibleEnvironment() === undefined) {
      paused = undefined;
      retryKey = undefined;
      runtime.retain(noBundles);
    }
    schedule();
  });
  const timer = setInterval(schedule, refreshIntervalMs);
  timer.unref();
  schedule();
  return {
    get paused() {
      return mountedIdentity?.aborted ? undefined : paused;
    },
    retry(key: string) {
      if (paused?.key !== key || mountedIdentity?.aborted || lifetime.signal.aborted) return;
      retryKey = key;
      schedule();
    },
    dispose() {
      unwatch();
      clearInterval(timer);
      clearTimeout(restartCheck);
      lifetime.abort();
      runtime.retain(noBundles);
    },
  };
}
