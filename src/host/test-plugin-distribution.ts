import { writeFileAtomic } from "@deepseek-ai/dsh-atomic-write";
import type { Context } from "@deepseek-ai/cordis";
import type {} from "@deepseek-ai/dsh-plugin-manager";
import { mkdir, readFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, normalize } from "node:path";
import {
  type PluginRelease,
  updatablePackageNames,
  validatePluginCombination,
  isManagedPluginName,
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
  managedConflict,
  isPluginPeer,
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

  let offer: string | undefined;
  let approved: Map<string, string> | undefined;
  async function collect(
    preparation: AbortSignal,
    suite?: PluginRelease[],
    snapshot?: { channel: string; payloadSha256: string },
  ) {
    lifetime.signal.throwIfAborted();
    await migrateLegacySelection();
    const environment = eligibleEnvironment();
    if (environment === undefined) return;
    mountedIdentity = business.identitySignal();
    const signal = AbortSignal.any([lifetime.signal, mountedIdentity, preparation]);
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
      if (!signal.aborted) runtime.retain(noBundles);
      throw error;
    }
    signal.throwIfAborted();
    const installed = await manager.listBundles();
    const dependencies = await profileDependencies();
    const authorized = new Set<string>();
    const checked = source.snapshot();
    if (
      snapshot &&
      checked?.channel === snapshot.channel &&
      checked.payloadSha256 !== snapshot.payloadSha256
    )
      throw Error("UPDATE_CHANNEL_CHANGED");
    const applicable = releases.filter((release) => {
      const current = installed.find(({ name }) => name === release.name);
      const spec = dependencies[release.name];
      if ((current || spec !== undefined) && !managedArchive(spec)) return false;
      return (
        release.dataCompatibility.kind === "preserve" &&
        release.supportedCores.some(
          (target) => target.head === core.head && target.version === core.version,
        )
      );
    });
    if (suite && managedConflict(core, suite, applicable))
      throw Error("UPDATE_COMBINATION_INCOMPATIBLE");
    const installedPeers = installed.flatMap(({ name, version }) =>
      version &&
      (updatablePackageNames.some((pkg) => pkg === name) ||
        applicable.some(
          (row) =>
            row.name === name && row.version === version && managedArchive(dependencies[name]),
        ))
        ? [{ name, version }]
        : [],
    );
    const archives: TestBundleArchive[] = [];
    if (!suite) approved = new Map(applicable.map((release) => [release.name, release.version]));
    for (const release of applicable) {
      signal.throwIfAborted();
      const current = installed.find(({ name }) => name === release.name);
      const spec = dependencies[release.name];
      const path = managedArchive(spec);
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
        if (suite) continue;
        if (
          validatePluginCombination({
            core,
            manifests: [...installedPeers.filter((peer) => peer.name !== release.name), release],
          }).some(
            (problem) =>
              problem.packageName === release.name &&
              problem.dependency &&
              isPluginPeer(problem.dependency),
          )
        )
          throw Error("TEST_PLUGIN_COMBINATION_INCOMPATIBLE");
        if (current.enabled) throw Error("TEST_PLUGIN_PERSISTENT_SELECTION");
        await runtime.activate(release.name, signal);
        authorized.add(release.name);
      } catch (error) {
        signal.throwIfAborted();
        if (suite) throw error;
        report(error);
      }
    }
    if (!suite) runtime.retain(authorized);
    offer = archives.length
      ? archives
          .map(({ release }) => release.name + "@" + release.version)
          .sort()
          .join(",")
      : undefined;
    if (!archives.length) paused = undefined;
    const assertCurrent = () => {
      signal.throwIfAborted();
      for (const release of applicable) source.assertCurrentRelease(release);
    };
    return {
      archives,
      assertCurrent,
      async stage(replacePending: string | null) {
        const outcome = await stageTestBundles(
          ctx,
          directory,
          core,
          archives,
          assertCurrent,
          signal,
          attempts,
          { retryKey: paused?.key, replacePending, finalManaged: applicable },
        );

        if (typeof outcome === "object") {
          paused = outcome.paused;
          throw outcome.error ?? Error("MANAGED_INSTALL_PAUSED");
        }
        if (outcome !== "staged") throw Error("MANAGED_INSTALL_NOT_READY");
        paused = undefined;
      },
    };
  }
  let running: Promise<void> | undefined;
  let requested = false;
  const schedule = () => {
    requested = true;
    running ??= Promise.resolve()
      .then(async () => {
        while (requested && !lifetime.signal.aborted) {
          requested = false;
          await priority.managed(lifetime.signal, (signal) => collect(signal)).catch(report);
        }
      })
      .finally(() => {
        running = undefined;
        if (requested && !lifetime.signal.aborted) schedule();
      });
  };
  const unwatch = business.watchIdentity(() => {
    if (mountedIdentity !== business.identitySignal() || eligibleEnvironment() === undefined) {
      approved = undefined;
      offer = undefined;
      paused = undefined;

      runtime.retain(noBundles);
    }
    schedule();
  });
  const timer = setInterval(schedule, refreshIntervalMs);
  timer.unref();
  schedule();
  return {
    plan: (
      signal: AbortSignal,
      suite: PluginRelease[],
      snapshot?: { channel: string; payloadSha256: string },
    ) => collect(signal, suite, snapshot),
    active(name: string, version: string) {
      if (eligibleEnvironment() === undefined) return true;
      if (!approved || mountedIdentity?.aborted) return false;
      return approved.get(name) !== version || runtime.has(name);
    },
    get offer() {
      return mountedIdentity?.aborted ? undefined : offer;
    },
    get paused() {
      return mountedIdentity?.aborted ? undefined : paused;
    },
    async check(signal: AbortSignal) {
      await running;
      signal.throwIfAborted();
      await priority.managed(signal, (preparation) => collect(preparation));
    },
    dispose() {
      unwatch();
      clearInterval(timer);
      lifetime.abort();
      runtime.retain(noBundles);
    },
  };
}
