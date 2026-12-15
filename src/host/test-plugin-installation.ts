import { randomUUID } from "node:crypto";
import { mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { withFileLock, writeFileAtomic } from "@deepseek-ai/dsh-atomic-write";
import type { Context } from "@deepseek-ai/cordis";
import type {} from "@deepseek-ai/dsh-plugin-manager";
import { runProfilePnpm } from "@deepseek-ai/dsh-plugin-manager/operations";
import { assertProfileIdle } from "../../desktop/company-gea-refresh.mjs";
import { openCompanyInstallation } from "../../desktop/company-installation.mjs";
import { companyUpdateActive, readCompanyUpdate } from "../../desktop/company-update.mjs";
import { companyPnpmNetworkArguments } from "../../desktop/company-pnpm.mjs";
import {
  updatablePackageNames,
  isManagedPluginName,
  validatePluginCombination,
  type FixedCore,
  type PluginRelease,
  type PluginManifest,
} from "../shared/plugin-release.mjs";
import {
  canonical,
  sha256,
  pluginProfileStoreDirectory,
  optionalFile,
  object,
  readPluginProfile,
  type ProfileSnapshot,
  retainsProfileUpdates,
} from "./plugin-update-profile.ts";
import {
  observeProfilePackageProcesses,
  profilePackageRunStopped,
} from "./plugin-update-processes.ts";
import { parseManagedPause, type ManagedPause } from "../shared/plugin-update-wire.ts";
import type { ManagedPluginEnvironment } from "./plugin-release-source.ts";
import { prepareWindowsPackageRun } from "./plugin-update-windows.ts";
import {
  planPluginInstallRegistries,
  retryPluginInstallFromRegistry,
} from "./plugin-install-registry.ts";

export type TestBundleArchive = {
  release: PluginRelease<string>;
  archivePath: string;
  previousSpec: unknown;
};

export async function pendingTestPluginRestart(
  profile: string,
  directory: string,
): Promise<string | null> {
  const receipt = await optionalFile(join(directory, "pending-restart.json"));
  if (!receipt) return null;
  const { id } = object(JSON.parse(receipt.toString("utf8")));
  if (typeof id !== "string" || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(id))
    return null;
  const installation = await openCompanyInstallation(profile);
  return (await installation?.pendingTestPluginActivation()) === id ? id : null;
}

const failureLimit = 3;

export async function managedInstallAttempts(
  directory: string,
  environment: ManagedPluginEnvironment,
  logger: Pick<Context["logger"], "warn">,
) {
  const path = join(directory, "install-failures-" + environment + ".json");
  let failures: (ManagedPause & { count: number }) | null = null;
  try {
    const bytes = await optionalFile(path);
    const saved: unknown = bytes ? JSON.parse(bytes.toString("utf8")) : null;
    if (saved !== null) {
      const { count } = object(saved);
      if (
        typeof count !== "number" ||
        !Number.isInteger(count) ||
        count < 1 ||
        count > failureLimit
      )
        throw Error("MANAGED_INSTALL_FAILURES_INVALID");
      failures = { ...parseManagedPause(saved), count };
    }
  } catch {
    logger.warn("Could not restore managed plugin failure count");
  }
  async function record(next: typeof failures) {
    failures = next;
    await writeFileAtomic(path, JSON.stringify(next), { mode: 0o600 }).catch(() =>
      logger.warn("Could not save managed plugin failure count"),
    );
  }
  return {
    paused(key: string) {
      if (failures?.key === key && failures.count === failureLimit)
        return { key, reason: failures.reason };
    },
    async fail(key: string, reason: ManagedPause["reason"]) {
      const count = failures?.key === key ? Math.min(failures.count + 1, failureLimit) : 1;
      await record({ key, reason, count });
      if (count === failureLimit) return { key, reason };
    },
    async clear() {
      if (failures) await record(null);
    },
  };
}

export function isPluginPeer(name: string) {
  return (
    name.startsWith("@deepseek-ai/") ||
    updatablePackageNames.some((pkg) => pkg === name) ||
    isManagedPluginName(name)
  );
}

export function managedConflict(
  core: FixedCore,
  installed: PluginManifest[],
  releases: PluginRelease<string>[],
) {
  const targets = new Set(releases.map(({ name }) => name));
  return validatePluginCombination({ core, manifests: [...installed, ...releases] }).some(
    ({ packageName, dependency }) =>
      dependency !== undefined &&
      (targets.has(dependency) || (targets.has(packageName) && isPluginPeer(dependency))),
  );
}

export async function stageTestBundles(
  ctx: Context,
  directory: string,
  core: FixedCore,
  archives: readonly TestBundleArchive[],
  assertCurrent: () => void,
  signal: AbortSignal,
  attempts: Awaited<ReturnType<typeof managedInstallAttempts>>,
  {
    retryKey,
    replacePending,
    finalManaged,
  }: {
    retryKey?: string;
    replacePending?: string | null;
    finalManaged?: PluginRelease<string>[];
  } = {},
): Promise<"staged" | "waiting" | "incompatible" | { paused: ManagedPause; error?: unknown }> {
  signal.throwIfAborted();
  const profile = ctx.profileContext;
  if (replacePending === undefined && (await pendingTestPluginRestart(profile.dir, directory)))
    return "staged";
  const releases = archives.map(({ release }) => release);
  const hasConflict = (before: ProfileSnapshot) => {
    const dependencies = object(before.manifest.dependencies ?? {});
    if (archives.some(({ release, previousSpec }) => dependencies[release.name] !== previousSpec))
      throw Error("TEST_PLUGIN_INSTALLATION_CHANGED");
    return managedConflict(core, before.packages, finalManaged ?? releases);
  };
  const lockProfile = <T>(run: () => Promise<T>) =>
    withFileLock(join(profile.dir, "package.json"), run, { waitMs: 30_000 });
  const installation = await openCompanyInstallation(profile.dir);
  if (!installation) throw Error("TEST_PLUGIN_MANAGED_DESKTOP_REQUIRED");
  const hasOtherActivation = async () =>
    (await installation.hasPendingActivation()) &&
    (!replacePending || (await installation.pendingTestPluginActivation()) !== replacePending);
  const baseline = await lockProfile(async () => {
    signal.throwIfAborted();
    assertCurrent();
    if (await hasOtherActivation())
      return replacePending === undefined &&
        (await pendingTestPluginRestart(profile.dir, directory))
        ? "staged"
        : "waiting";
    if (companyUpdateActive(await readCompanyUpdate(profile.dir))) return "waiting";
    await assertProfileIdle(profile.dir, {});
    if (!profilePackageRunStopped(profile.dir)) throw Error("PROFILE_WRITER_UNCONFIRMED");
    return {
      profile: await readPluginProfile(profile.dir),
      store: await pluginProfileStoreDirectory(profile.dir),
    };
  });
  if (typeof baseline === "string") return baseline;

  if (hasConflict(baseline.profile)) return "incompatible";
  const key = sha256(
    canonical({
      profile: baseline.profile.sha256,
      core: core.head,
      targets: releases
        .map((r) => [r.name, r.version, r.artifact.sha256])
        .sort(([a], [b]) => a.localeCompare(b)),
    }),
  );
  const pause = attempts.paused(key);
  if (pause && retryKey !== key) return { paused: pause };
  const registryAttempts = await planPluginInstallRegistries(
    profile,
    await ctx.pluginManager.registries(),
    join(directory, "registry-cache"),
    signal,
  );
  for (const [index, registryArgs] of registryAttempts.entries()) {
    signal.throwIfAborted();
    const id = randomUUID();
    const operation = join(directory, id);
    await mkdir(operation, { mode: 0o700 });
    let retryRegistry = false;
    try {
      await installation.prepare(
        id,
        async (
          stage: string,
          controls: {
            registerProcess(pid: number): Promise<void>;
          },
        ) => {
          const before = await readPluginProfile(stage);
          if (hasConflict(before)) throw Error("TEST_PLUGIN_COMBINATION_INCOMPATIBLE");
          const windowsRun =
            process.platform === "win32"
              ? await prepareWindowsPackageRun(
                  operation,
                  stage,
                  profile.installAnchor,
                  core.version,
                  profile.packageManager,
                  async ({ pid }) => controls.registerProcess(pid),
                )
              : null;
          const monitor = windowsRun ?? (await observeProfilePackageProcesses(stage));
          const stopLauncher = windowsRun ? new AbortController() : null;
          let stopTimer: ReturnType<typeof setTimeout> | undefined;
          const cancelJob = () => {
            stopTimer = setTimeout(() => stopLauncher?.abort(), 5_000);
            stopTimer.unref();
            try {
              windowsRun?.cancelObserved();
            } catch {
              stopLauncher?.abort();
            }
          };
          try {
            signal.throwIfAborted();
            if (windowsRun) signal.addEventListener("abort", cancelJob, { once: true });
            const result = await runProfilePnpm(
              {
                profile: profile.name,
                dir: stage,
                installAnchor: profile.installAnchor,
                cwd: profile.cwd,
                home: profile.home,
              },
              [
                "add",
                ...archives.map(({ archivePath }) => "file:" + archivePath),
                "--store-dir=" + baseline.store,
                "--save-exact",
                "--ignore-scripts",
                "--ignore-pnpmfile",
                "--config.auto-install-peers=false",
                "--config.update-notifier=false",
                ...companyPnpmNetworkArguments,
                ...registryArgs,
              ],
              {
                ...(windowsRun?.packageManager ?? profile.packageManager),
                execution: "service",
                signal: stopLauncher?.signal ?? signal,
                outputBytes: 16_000,
                activateNewBundles: false,
                idleTimeoutMs: 90_000,
                lookupTimeoutMs: 20_000,
                onOutput: () => monitor.capture(),
              },
            ).finally(async () => {
              if (await monitor.waitForQuiescence(2_000)) return;
              if (stopTimer === undefined) monitor.cancelObserved();
              if (!(await monitor.waitForQuiescence(2_000)))
                throw Error("TEST_PLUGIN_PACKAGE_WRITERS_UNCONFIRMED");
              if (!signal.aborted) throw Error("TEST_PLUGIN_PACKAGE_WRITERS_INTERRUPTED");
            });
            signal.throwIfAborted();
            if (result.exitCode !== 0 || result.timedOut) {
              retryRegistry = retryPluginInstallFromRegistry(result.output, result.timedOut);
              throw Error("TEST_PLUGIN_STAGE_FAILED");
            }
            assertCurrent();
            const after = await readPluginProfile(stage);
            if (!retainsProfileUpdates(before, after, archives))
              throw Error("TEST_PLUGIN_GRAPH_CHANGED");
            for (const { release } of archives) {
              const actual = JSON.parse(
                await readFile(join(stage, "node_modules", release.name, "package.json"), "utf8"),
              );
              if (actual.name !== release.name || actual.version !== release.version)
                throw Error("TEST_PLUGIN_GRAPH_CHANGED");
            }
          } finally {
            signal.removeEventListener("abort", cancelJob);
            clearTimeout(stopTimer);
            monitor.close();
          }
        },
        signal,
        {
          testPlugin: true,
          replacePending,
          commitActivation: (activate: () => Promise<void>) =>
            lockProfile(async () => {
              signal.throwIfAborted();
              assertCurrent();
              await assertProfileIdle(profile.dir, {});
              if (!profilePackageRunStopped(profile.dir)) throw Error("PROFILE_WRITER_UNCONFIRMED");
              if (
                companyUpdateActive(await readCompanyUpdate(profile.dir)) ||
                (await hasOtherActivation()) ||
                (await readPluginProfile(profile.dir)).sha256 !== baseline.profile.sha256
              )
                throw Error("TEST_PLUGIN_INSTALLATION_CHANGED");
              const pendingPath = join(directory, "pending-restart.json");
              const previous = await optionalFile(pendingPath);
              await writeFileAtomic(
                pendingPath,
                JSON.stringify({
                  id,
                  bundles: archives.map(({ release }) => ({
                    name: release.name,
                    version: release.version,
                  })),
                }),
                { mode: 0o600 },
              );
              try {
                await activate();
              } catch (error) {
                if (previous)
                  await writeFileAtomic(pendingPath, previous.toString("utf8"), { mode: 0o600 });
                throw error;
              }
            }),
        },
      );
      await attempts.clear();
      ctx.logger.info("Restart required to finish installing test plugins");
      return "staged";
    } catch (error) {
      if (
        signal.aborted ||
        (error instanceof Error &&
          (error.name === "AbortError" ||
            [
              "PLUGIN_UPDATE_BUSY",
              "GEA_REFRESH_PROFILE_BUSY",
              "GEA_REFRESH_UPDATE_PENDING",
              "PROFILE_WRITER_UNCONFIRMED",
              "TEST_PLUGIN_INSTALLATION_CHANGED",
              "TEST_PLUGIN_COMBINATION_INCOMPATIBLE",
              "GEA_INSTALLATION_BASE_CHANGED",
              "SOURCE_APPROVAL_EXPIRED",
              "SOURCE_RELEASE_NOT_VERIFIED",
            ].includes(error.message)))
      )
        throw error;
      if (retryRegistry && index + 1 < registryAttempts.length) continue;
      const paused = await attempts.fail(
        key,
        retryRegistry
          ? "dependency"
          : error instanceof Error && error.message === "TEST_PLUGIN_GRAPH_CHANGED"
            ? "verification"
            : "installation",
      );
      if (paused) return { paused, error };
      throw error;
    }
  }
  return "waiting";
}
