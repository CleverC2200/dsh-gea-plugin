import { mountDesktopUpdateOperations } from "./plugin-update-desktop.ts";
import { prepareWindowsFileCommit } from "./plugin-update-windows.ts";
import type {} from "@deepseek-ai/dsh-plugin-manager";
import type { Context } from "@deepseek-ai/cordis";
import type {} from "@deepseek-ai/dsh-client-connection";
import type {} from "@deepseek-ai/dsh-client-modules";
import type {} from "@deepseek-ai/dsh-cmdline";
import { startupReadinessCheck, startPluginUpdateChecks } from "./plugin-update-checks.ts";
import { openCompanyInstallation } from "../../desktop/company-installation.mjs";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import {
  createPluginReleaseSource,
  parsePluginReleaseSourceConfig,
} from "./plugin-release-source.ts";
import {
  createPluginUpdateController,
  pluginUpdateProcessIdentity,
  type PluginUpdateControllerOptions,
} from "./plugin-update-controller.ts";
import { readHostPluginModules } from "./plugin-update-runtime.ts";
import { readPluginUpdateCore } from "./plugin-update-core.ts";
import { companyPackageNames, updatablePackageNames } from "../shared/plugin-release.mjs";
import {
  parseUpdateClientReport,
  updateObject,
  updatePackageName,
  type UpdateClientStatus,
} from "../shared/plugin-update-wire.ts";
import type { ClientModuleObservation, PluginUpdateRow } from "../shared/plugin-update-state.ts";

export function validateClientObservation(
  raw: unknown,
  binding: {
    hostProcessIdentity: string;
    pageIdentity: string;
    nonce: string;
    expires: number;
  },
  host: Awaited<ReturnType<typeof readHostPluginModules>>,
  graph: { entries: readonly { id: string; rev: string }[] } | undefined,
) {
  const report = parseUpdateClientReport(raw);
  if (
    report.hostProcessIdentity !== binding.hostProcessIdentity ||
    report.pageIdentity !== binding.pageIdentity ||
    report.nonce !== binding.nonce ||
    binding.expires <= Date.now()
  )
    throw Error("UPDATE_CLIENT_BINDING_INVALID");
  for (const module of report.modules) {
    const proof = host.find((row) => row.name === module.stamp.name);
    if (
      proof?.host.kind !== "active" ||
      proof.host.stamp.version !== module.stamp.version ||
      !graph?.entries.some(
        (row) => row.id === module.stamp.name && row.rev === module.desiredArtifactRevision,
      )
    )
      throw Error("UPDATE_CLIENT_STAMP_MISMATCH");
  }
  return report;
}

export function mountPluginUpdates(
  ctx: Context,
  raw: unknown,
  deployment: { requestTimeoutMs: number; runtimeDir: string },
  options: Pick<
    PluginUpdateControllerOptions,
    "priority" | "installRegistries" | "managedPlan" | "managedActive" | "identitySignal"
  > & {
    testRestart?: () => Promise<string | null>;
    managedOffer?: () => string | undefined;
    managedPause?: () => UpdateClientStatus["managedPause"];
    checkManaged?: (signal: AbortSignal) => Promise<void>;
  } = {},
): () => Promise<void> {
  const lifetime = new AbortController(),
    routes: (() => void)[] = [];
  const startupReadiness = startupReadinessCheck();
  const livePages = new Map<string, { time: number; idle: boolean }>();
  const pages = new Map<string, { nonce: string; expires: number }>();
  const observations = new Map<string, Extract<ClientModuleObservation, { kind: "observed" }>>();
  const readRuntimeProofs = async () => {
    const host = await readHostPluginModules(ctx);
    return host.map((proof) => {
      const observed = observations.get(proof.name);
      const page = observed ? pages.get(observed.binding.pageIdentity) : undefined;
      return {
        ...proof,
        client:
          observed && page && page.nonce === observed.binding.nonce && page.expires > Date.now()
            ? observed
            : {
                kind: "unverified" as const,
                reason: "CLIENT_OBSERVATION_MISSING",
              },
      };
    });
  };
  let controller: ReturnType<typeof createPluginUpdateController> | undefined,
    controllerReady = false;
  let diagnostic = "UPDATE_SOURCE_NOT_CONFIGURED",
    timeout = deployment.requestTimeoutMs,
    pollInterval = 2000,
    revision = 0;
  let initialize: Promise<void> | undefined,
    stopped = false,
    bootReady = ctx.get("appReady") === undefined;
  const blocked = (): PluginUpdateRow[] =>
    companyPackageNames.map((packageName) => ({
      packageName,
      installedVersion: null,
      runningHostVersion: null,
      runningClientVersion: null,
      candidateVersion: null,
      planId: null,
      state: "blocked",
      diagnostic,
      problem: {
        kind: "policy",
        code:
          diagnostic === "UPDATE_SOURCE_NOT_CONFIGURED" ? "source-not-configured" : "conditions",
      },
    }));
  const ready = (): Promise<void> =>
    (initialize ??= (async () => {
      if (raw === undefined || stopped) return;
      try {
        const config = updateObject(raw);
        if (
          Object.keys(config).some(
            (key) =>
              ![
                "source",
                "core",
                "checkTimeoutMs",
                "pollIntervalMs",
                "installationProtocol",
              ].includes(key),
          ) ||
          (config.installationProtocol !== undefined && config.installationProtocol !== 1) ||
          !Number.isSafeInteger(config.checkTimeoutMs) ||
          Number(config.checkTimeoutMs) < 1000 ||
          Number(config.checkTimeoutMs) > 120000 ||
          !Number.isSafeInteger(config.pollIntervalMs) ||
          Number(config.pollIntervalMs) < 1000 ||
          Number(config.pollIntervalMs) > 30000
        )
          throw Error("UPDATE_CONFIG_INVALID");
        timeout = Number(config.checkTimeoutMs);
        pollInterval = Number(config.pollIntervalMs);
        const sourceConfig = parsePluginReleaseSourceConfig(config.source);
        if (sourceConfig.authenticationRef !== "anonymous")
          throw Error("UPDATE_SOURCE_AUTHENTICATION_UNSUPPORTED");
        const core = await readPluginUpdateCore(ctx, config.core);
        lifetime.signal.throwIfAborted();
        const fileCommit =
          process.platform === "win32"
            ? await prepareWindowsFileCommit(
                join(deployment.runtimeDir, "plugin-updates/windows-platform"),
                ctx.profileContext.installAnchor,
                core.version,
              )
            : undefined;
        const source = createPluginReleaseSource(sourceConfig, {
          fileCommit,
          trustDirectory: join(deployment.runtimeDir, "plugin-updates/source-trust"),
          resolveAuthentication: async (reference) => {
            if (reference !== "anonymous") throw Error("UPDATE_SOURCE_AUTHENTICATION_UNSUPPORTED");
            return {};
          },
        });
        controller = createPluginUpdateController({
          live: {
            pollIntervalMs: pollInterval,
            repairRoot:
              updateObject(config.core).kind === "desktop"
                ? String(updateObject(config.core).root)
                : "",
            async replace(mount) {
              const hmr = ctx.get("hmr");
              if (!hmr) throw Error("GENUI_RESTART_REQUIRED");
              return hmr.runExclusive(async () => {
                await mount();
                const result = await hmr.reconcileProfile(["genui"]);
                if (result.restartReason || result.pending.length || result.warnings.length)
                  throw Error("GENUI_RESTART_REQUIRED");
              });
            },
            changed: () => ctx.emit("plugin-manager/changed", { reason: "plugin" }),
            enabled: () => !!ctx.get("hmr"),
            observedSince: (id, since) => (livePages.get(id)?.time ?? 0) > since,
            idle: (since) => {
              const fresh = [...livePages.values()].filter(
                (page) => Date.now() - page.time <= Math.max(8000, pollInterval * 3),
              );
              return fresh.length === 1 && fresh[0]!.idle && fresh[0]!.time > since;
            },
          },
          profile: ctx.profileContext,
          core,
          source,
          runtimeDirectory: join(deployment.runtimeDir, "plugin-updates"),
          fileCommit,
          priority: options.priority,
          testRestart: options.testRestart,
          managedPlan: options.managedPlan,
          identitySignal: options.identitySignal,
          managedActive: options.managedActive,
          installRegistries: options.installRegistries,
          readRuntimeProofs,
        });
        await controller.initialize();
        controllerReady = true;
      } catch (error) {
        diagnostic =
          error instanceof Error && /^UPDATE_[A-Z_]+$/.test(error.message)
            ? error.message
            : "UPDATE_CORE_OR_SOURCE_UNVERIFIED";
      }
    })());
  routes.push(
    mountDesktopUpdateOperations(
      ctx,
      async () => {
        if (!bootReady) throw Error("UPDATE_HOST_STARTING");
        await ready();
        if (stopped) throw Error("UPDATE_HOST_CLOSED");
        if (!controller || !controllerReady) throw Error(diagnostic);
        return controller;
      },
      options.testRestart,
    ),
  );
  routes.push(
    ctx.connection.fetch.register({
      path: "/api/gea/plugin-updates/installation-ready",
      methods: ["POST"],
      requestBody: "buffered",
      fetch: async () => {
        let confirmed = false;
        if (bootReady && !stopped && process.env.GEA_INSTALL_READINESS) {
          const installation = await openCompanyInstallation(ctx.profileContext.dir);
          const proofs = await readRuntimeProofs();
          confirmed = installation !== null && (await installation.confirmRuntime(proofs));
        }
        return Response.json({
          ready: confirmed,
          desktopVersion: process.env.GEA_DESKTOP_VERSION,
        });
      },
    }),
  );
  for (const action of [
    "status",
    "check",
    "update",
    "update-all",
    "observed",
    "company-prepare",
    "company-cancel",
  ] as const) {
    routes.push(
      ctx.connection.fetch.register({
        path: `/api/gea/plugin-updates/${action}`,
        methods: ["POST"],
        requestBody: "buffered",
        fetch: async (request: Request) => {
          const receivedAt = Date.now();
          try {
            if (!bootReady) throw Error("UPDATE_HOST_STARTING");
            await ready();
            if (stopped) throw Error("UPDATE_HOST_CLOSED");
            const payload = updateObject(await request.json());
            if (action === "status") {
              if (
                Object.keys(payload).length !== 1 ||
                typeof payload.pageIdentity !== "string" ||
                !payload.pageIdentity ||
                payload.pageIdentity.length > 200
              )
                throw Error("UPDATE_REQUEST_INVALID");
              for (const [id, page] of pages)
                if (page.expires <= Date.now()) {
                  pages.delete(id);
                  livePages.delete(id);
                }
              let page = pages.get(payload.pageIdentity);
              if (!page) {
                page = { nonce: randomUUID(), expires: 0 };
                pages.set(payload.pageIdentity, page);
              }
              page.expires = Date.now() + Math.max(timeout, pollInterval) * 3;
              const state = controllerReady ? controller?.snapshot() : undefined;
              const items =
                state?.items.map((item) => {
                  const observed = observations.get(item.packageName),
                    owner = observed ? pages.get(observed.binding.pageIdentity) : undefined;
                  return {
                    ...item,
                    runningClientVersion:
                      observed && owner && owner.expires > Date.now()
                        ? observed.stamp.version
                        : null,
                  };
                }) ?? blocked();
              const pendingTestRestart =
                controllerReady && controller?.canRestartTestPlugins()
                  ? await options.testRestart?.().catch(() => null)
                  : null;
              const testPluginRestart = Boolean(
                pendingTestRestart && controller?.canRestartTestPlugins(),
              );
              const value: UpdateClientStatus = {
                restartReady:
                  testPluginRestart || (controllerReady && controller?.restartReady() === true),
                ...(testPluginRestart ? { testPluginRestart } : {}),
                managedOffer: options.managedOffer?.(),
                managedPause: options.managedPause?.(),
                operationId: testPluginRestart
                  ? pendingTestRestart
                  : (state?.operation?.id ?? null),
                revision: Math.max(state?.revision ?? 0, revision),
                companyUpdate: controllerReady
                  ? ((await controller?.companyStatus().catch(() => null)) ?? null)
                  : null,
                items,
                hostProcessIdentity: pluginUpdateProcessIdentity,
                challenge: page.nonce,
                checkTimeoutMs: timeout,
                pollIntervalMs: pollInterval,
              };
              return Response.json(
                { ok: true, value },
                { headers: { "Cache-Control": "no-store" } },
              );
            }
            if (!controller || !controllerReady) throw Error(diagnostic);
            if (action === "company-prepare") {
              if (Object.keys(payload).length !== 1 || typeof payload.desktopVersion !== "string")
                throw Error("UPDATE_REQUEST_INVALID");
              await controller.prepareDesktop(payload.desktopVersion);
            } else if (action === "company-cancel") {
              if (Object.keys(payload).length) throw Error("UPDATE_REQUEST_INVALID");
              await controller.cancelDesktop();
            } else if (action === "check") {
              if (Object.keys(payload).length) throw Error("UPDATE_REQUEST_INVALID");
              const signal = AbortSignal.any([
                request.signal,
                lifetime.signal,
                AbortSignal.timeout(timeout),
              ]);
              await Promise.all([controller.check(signal), options.checkManaged?.(signal)]);
            } else if (
              action === "update-all" &&
              payload.latest === true &&
              Object.keys(payload).length === 1
            ) {
              return Response.json({
                ok: true,
                value: await controller.prepareAll(),
              });
            } else if (action === "update-all") {
              if (
                Object.keys(payload).length !== (payload.liveOnly === true ? 2 : 1) ||
                !Array.isArray(payload.plans) ||
                !payload.plans.length ||
                payload.plans.length > updatablePackageNames.length
              )
                throw Error("UPDATE_REQUEST_INVALID");
              const plans = payload.plans.map((rawPlan) => {
                const plan = updateObject(rawPlan);
                if (
                  Object.keys(plan).length !== 2 ||
                  typeof plan.planId !== "string" ||
                  !/^[a-f0-9-]{36}$/.test(plan.planId)
                )
                  throw Error("UPDATE_REQUEST_INVALID");
                return {
                  packageName: updatePackageName(plan.packageName),
                  planId: plan.planId,
                };
              });
              return Response.json({
                ok: true,
                value: await controller.prepareAll(plans, payload.liveOnly === true),
              });
            } else if (action === "update") {
              if (
                Object.keys(payload).some((key) => !["packageName", "planId"].includes(key)) ||
                typeof payload.planId !== "string" ||
                !/^[a-f0-9-]{36}$/.test(payload.planId)
              )
                throw Error("UPDATE_REQUEST_INVALID");
              const operation = await controller.submit({
                packageName: updatePackageName(payload.packageName),
                planId: payload.planId,
              });
              return Response.json({
                ok: true,
                value: { id: operation.id, stage: operation.stage },
              });
            } else {
              const report = parseUpdateClientReport(payload),
                page = pages.get(report.pageIdentity);
              if (
                report.hostProcessIdentity !== pluginUpdateProcessIdentity ||
                !page ||
                page.nonce !== report.nonce ||
                page.expires <= Date.now()
              )
                throw Error("UPDATE_CLIENT_BINDING_INVALID");
              validateClientObservation(
                report,
                {
                  hostProcessIdentity: pluginUpdateProcessIdentity,
                  pageIdentity: report.pageIdentity,
                  ...page,
                },
                await readHostPluginModules(ctx),
                ctx.get("clientModules")?.graph(),
              );
              for (const [name, observed] of observations)
                if (observed.binding.pageIdentity === report.pageIdentity)
                  observations.delete(name);
              for (const module of report.modules)
                observations.set(module.stamp.name, {
                  kind: "observed",
                  stamp: module.stamp,
                  identity: `${module.identity}:${module.desiredArtifactRevision}`,
                  binding: {
                    hostProcessIdentity: report.hostProcessIdentity,
                    pageIdentity: report.pageIdentity,
                    nonce: report.nonce,
                  },
                });
              const idle =
                report.genuiIdle === true &&
                report.modules.some((mod) => mod.stamp.name === "@changfenhuang/dsh-genui");
              livePages.set(report.pageIdentity, { time: receivedAt, idle });
              await controller.reconcileRuntime();
              await controller.confirmDesktop();
              if (
                !stopped &&
                startupReadiness.confirmed(controller.snapshot().items, report.modules)
              )
                void checks?.check();
            }
            revision++;
            return Response.json({ ok: true, value: null });
          } catch (error) {
            const code =
              error instanceof Error && /^[A-Z][A-Z0-9_]{0,79}$/.test(error.message)
                ? error.message
                : "UPDATE_REQUEST_FAILED";
            return Response.json({ ok: false, error: { code } }, { status: 409 });
          }
        },
      }),
    );
  }
  let checks: ReturnType<typeof startPluginUpdateChecks> | undefined;
  const startChecks = () => {
    checks ??= startPluginUpdateChecks(async () => {
      if (stopped) return;
      await ready();
      if (controllerReady && !stopped && controller) {
        const finish = startupReadiness.begin();
        const snapshot = await controller.check(
          AbortSignal.any([lifetime.signal, AbortSignal.timeout(timeout)]),
        );
        finish(snapshot.items);
      }
    });
  };
  if (bootReady) startChecks();
  const cancelReady = ctx.get("appReady")?.onReady(() => {
    bootReady = true;
    startChecks();
  });
  return async () => {
    if (stopped) return;
    stopped = true;
    checks?.dispose();
    cancelReady?.();
    for (const release of routes) release();
    pages.clear();
    observations.clear();
    lifetime.abort();
    await initialize;
    await controller?.dispose();
  };
}
