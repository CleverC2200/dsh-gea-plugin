import { companionsReady } from "./genui-dependencies.ts";
import type { RestartUpdateRequest } from "./desktop-updates-client.ts";
import type { Context } from "@deepseek-ai/cordis";
import type {} from "@deepseek-ai/cordis-plugin-loader";
import type {} from "@deepseek-ai/dsh-client-modules/client";
import { companyPackageNames, updatablePackageNames } from "./shared/plugin-release.mjs";
import {
  compiledPackageStamp,
  parseUpdateClientStatus,
  updateObject,
  updatePackageName,
  type UpdateClientReport,
  type UpdateClientStatus,
} from "./shared/plugin-update-wire.ts";
import type { PluginUpdateRow } from "./shared/plugin-update-state.ts";

export function readClientPluginModules(ctx: Context): UpdateClientReport["modules"] {
  return readRunningPlugins(ctx).observed;
}

function readRunningPlugins(ctx: Context) {
  const modules = ctx.get("modules");
  const observed: UpdateClientReport["modules"] = [];
  let genui: { idleForUpdate?: () => boolean } | undefined;
  if (!modules || modules.entries.state.getSnapshot().syncing) return { observed, genui };
  const records = [...modules.activeRecords()];
  for (const name of updatablePackageNames) {
    const matches = [...ctx.loader.entries()].filter(
      (entry) => entry.options.name === name && !entry.disabled,
    );
    const entry = matches.length === 1 ? matches[0] : undefined,
      fiber = entry?.fiber;
    if (
      !entry ||
      fiber?.state !== 2 ||
      !fiber.runtime?.callback ||
      modules.entries.state.getSnapshot().failures.some((failure) => failure.id === name)
    )
      continue;
    try {
      const active = records.filter(
        (record) =>
          record.id === name &&
          record.ownerId === name &&
          ctx.registry.resolve(ctx.loader.unwrapExports(updateObject(record.exports))) ===
            fiber.runtime?.callback,
      );
      if (active.length !== 1) continue;
      const namespace = updateObject(active[0]!.exports);
      const revision = modules.manifest.modules.find((row) => row.id === name)?.rev;
      if (revision) {
        observed.push({
          stamp: compiledPackageStamp(namespace.pluginPackageVersion, name),
          identity: `${entry.id}:${fiber.uid}`,
          desiredArtifactRevision: revision,
        });
        if (name === "@changfenhuang/dsh-genui") genui = namespace;
      }
    } catch {}
  }
  return { observed, genui };
}

export type PluginDetailUpdateSnapshot = {
  companyUpdate?: UpdateClientStatus["companyUpdate"];
  items: PluginUpdateRow[];
  checking: boolean;
  submitting: string | null;
  transportError: "check" | "status" | "unknown" | null;
  restart: "idle" | "restarting" | "requested" | "failed" | "unsupported";
  restartReady?: boolean;
  testPluginRestart?: boolean;
  managedOffer?: string;
  managedPause?: UpdateClientStatus["managedPause"];
  notice: {
    kind:
      | "progress"
      | "pending-restart"
      | "confirming"
      | "completed"
      | "restored"
      | "failed"
      | "unconfirmed";
    sequence: number;
    packageName?: string;
  } | null;
};
export const pluginUpdateObservationMs = 120_000;
const operationStages: PluginUpdateRow["state"][] = [
  "downloading",
  "waiting-lock",
  "snapshotting",
  "accepted",
  "installing",
  "verifying",
  "restoring",
  "pending-restart",
  "confirming",
];
const activeStages: PluginUpdateRow["state"][] = [
  "checking",
  "downloading",
  "waiting-lock",
  "snapshotting",
  "accepted",
  "installing",
  "verifying",
  "restoring",
  "pending-restart",
  "confirming",
  "unknown",
];
export const pluginUpdateBusy = (items: PluginUpdateRow[]) =>
  items.some((row) => activeStages.includes(row.state));

export const pluginSuiteReady = (items: PluginUpdateRow[]) =>
  items.length >= companyPackageNames.length &&
  items.length <= updatablePackageNames.length &&
  items.every((row) => row.state === "available" || row.state === "current");

export class PluginUpdateRequestError extends Error {
  constructor(readonly code: string) {
    super(code);
    this.name = "PluginUpdateRequestError";
  }
}

export function createPluginDetailUpdates(
  ctx: Context,
  desktop?: {
    checkTarget?: () => Promise<RestartUpdateRequest | undefined>;
    restartUpdate?: (
      request: RestartUpdateRequest,
      operationId?: string | null,
    ) => Promise<unknown>;
  },
) {
  const rendererId = "renderer-" + performance.timeOrigin;
  const listeners = new Set<() => void>();
  let snapshot: PluginDetailUpdateSnapshot = {
    items: [],
    checking: false,
    submitting: null,
    transportError: null,
    restart: "idle",
    notice: null,
  };
  let status: UpdateClientStatus | undefined;
  let statusRequestGeneration = 0;
  const previousHosts = new Set<string>();
  let page:
    | {
        lifetime: AbortController;
        identity: string;
        refs: number;
        timer?: ReturnType<typeof setTimeout>;
        poll?: Promise<void>;
        recovering: boolean;
        recoveryTimer?: ReturnType<typeof setTimeout>;
        check?: AbortController;
        awaitingClient?: boolean;
        observation?: {
          names: readonly string[];
          restartRequest?: RestartUpdateRequest;
          expired?: boolean;
          accepted?: { operationId: string; hostProcessIdentity: string };
          timer: ReturnType<typeof setTimeout>;
        };
      }
    | undefined;
  let checking: Promise<boolean> | undefined, submitting: Promise<void> | undefined;
  let disposed = false;
  let resumed = false;
  let notified:
    | Pick<NonNullable<PluginDetailUpdateSnapshot["notice"]>, "kind" | "packageName">
    | undefined;
  let noticeSequence = 0;
  const publish = (patch: Partial<PluginDetailUpdateSnapshot>) => {
    if (disposed) return;
    snapshot = { ...snapshot, ...patch };
    for (const listener of listeners) listener();
  };
  const request = async (
    action: string,
    payload: object,
    signal: AbortSignal,
  ): Promise<unknown> => {
    const response = await fetch(`/api/gea/plugin-updates/${action}`, {
      method: "POST",
      credentials: "same-origin",
      cache: "no-store",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
      signal,
    });
    const result = updateObject(await response.json());
    signal.throwIfAborted();
    if (!response.ok || result.ok !== true) {
      const failure = result.error;
      const code =
        failure !== null &&
        typeof failure === "object" &&
        "code" in failure &&
        typeof failure.code === "string" &&
        /^[A-Z][A-Z0-9_]{0,79}$/.test(failure.code)
          ? failure.code
          : "UPDATE_TRANSPORT_FAILED";
      throw new PluginUpdateRequestError(code);
    }
    return result.value;
  };
  const signalFor = (owner: NonNullable<typeof page>) =>
    AbortSignal.any([owner.lifetime.signal, AbortSignal.timeout(status?.checkTimeoutMs ?? 5000)]);
  const notify = (
    owner: NonNullable<typeof page>,
    kind: NonNullable<PluginDetailUpdateSnapshot["notice"]>["kind"],
  ) => {
    const packageName = owner.observation?.names[0];
    if (notified?.kind === kind && notified.packageName === packageName) return;
    notified = { kind, packageName };
    publish({ notice: { ...notified, sequence: ++noticeSequence } });
  };
  const endObservation = (owner: NonNullable<typeof page>) => {
    clearTimeout(owner.observation?.timer);
    owner.observation = undefined;
    if (!owner.refs && !owner.recovering) close(owner);
  };
  const observe = (
    owner: NonNullable<typeof page>,
    names: readonly string[],
    restartRequest?: RestartUpdateRequest,
  ) => {
    if (owner.observation || disposed) return;
    notified = undefined;
    owner.observation = {
      names,
      restartRequest,
      timer: setTimeout(() => {
        if (owner.observation) owner.observation.expired = true;
        notify(owner, "unconfirmed");
        if (!owner.observation?.accepted && snapshot.submitting === null) endObservation(owner);
      }, pluginUpdateObservationMs),
    };
  };
  const restart = async (request: RestartUpdateRequest = { kind: "plugins-restart" }) => {
    if (
      disposed ||
      (snapshot.restartReady !== true &&
        !(
          request.kind === "plugins-restart" &&
          status?.operationId &&
          snapshot.items.some(
            (row) =>
              row.packageName === "@changfenhuang/dsh-genui" &&
              row.state === "unknown" &&
              row.diagnostic === "GENUI_RECOVERY_UNCONFIRMED",
          )
        )) ||
      snapshot.restart === "restarting" ||
      snapshot.restart === "requested"
    )
      return;
    if (!desktop?.restartUpdate) {
      publish({ restart: "unsupported" });
      return;
    }
    publish({ restart: "restarting" });
    try {
      const result = await desktop.restartUpdate(request, status?.operationId);
      publish({ restart: result === "deferred" ? "idle" : "requested" });
    } catch {
      publish({ restart: "failed" });
    }
  };
  const reflectObservation = (owner: NonNullable<typeof page>) => {
    if (!owner.observation || page !== owner || snapshot.submitting !== null) return;
    const rows = owner.observation.names.map((name) =>
      snapshot.items.find((row) => row.packageName === name),
    );
    if (
      !owner.awaitingClient &&
      rows.every(
        (row) => row && ["pending-restart", "completed", "restored", "failed"].includes(row.state),
      )
    ) {
      notify(
        owner,
        rows.some((row) => row?.state === "pending-restart")
          ? "pending-restart"
          : rows.some((row) => row?.state === "failed")
            ? "failed"
            : rows.some((row) => row?.state === "restored")
              ? "restored"
              : "completed",
      );
      const pending = rows.some((row) => row?.state === "pending-restart");
      const accepted = owner.observation.accepted;
      if (
        pending &&
        accepted &&
        status?.operationId === accepted.operationId &&
        status.hostProcessIdentity === accepted.hostProcessIdentity
      ) {
        if (!snapshot.restartReady) return;
        if (rows.every((row) => row?.state === "pending-restart" && row.candidateVersion !== null))
          void restart(owner.observation.restartRequest);
      }
      endObservation(owner);
    } else
      notify(
        owner,
        rows.some((row) => row?.state === "unknown") ||
          (owner.observation.expired && rows.some((row) => row?.state === "confirming")) ||
          !rows.some((row) => row && operationStages.includes(row.state))
          ? "unconfirmed"
          : rows.some((row) => row?.state === "confirming")
            ? "confirming"
            : "progress",
      );
  };
  const publishStatus = (next: UpdateClientStatus) => {
    if (previousHosts.has(next.hostProcessIdentity)) return false;
    if (
      !status ||
      status.hostProcessIdentity !== next.hostProcessIdentity ||
      next.revision >= status.revision
    ) {
      if (status && status.hostProcessIdentity !== next.hostProcessIdentity)
        previousHosts.add(status.hostProcessIdentity);
      status = next;
      publish({
        items: next.items,
        companyUpdate: next.companyUpdate,
        restartReady: next.restartReady,
        testPluginRestart: next.testPluginRestart,
        managedOffer: next.managedOffer,
        managedPause: next.managedPause,
        transportError: null,
      });
      return true;
    }
    return false;
  };
  const refresh = async (
    owner: NonNullable<typeof page>,
    signal = signalFor(owner),
    recovering = false,
  ) => {
    let generation = ++statusRequestGeneration;
    try {
      const next = parseUpdateClientStatus(
        await request("status", { pageIdentity: owner.identity }, signal),
      );
      if (page !== owner || generation !== statusRequestGeneration) return;
      if (!publishStatus(next)) return;
      if (recovering && owner.recovering) {
        owner.recovering = false;
        clearTimeout(owner.recoveryTimer);
        const names = snapshot.items
          .filter((row) => operationStages.includes(row.state))
          .map((row) => row.packageName);
        if (names.length) observe(owner, names);
      }
      const confirming = snapshot.items.filter(
        (row) =>
          row.state === "confirming" &&
          row.candidateVersion !== null &&
          row.runningHostVersion === row.candidateVersion,
      );
      owner.awaitingClient = confirming.length > 0;
      const { observed: modules, genui } = readRunningPlugins(ctx);
      const service = ctx.get("sessions") as unknown as
        | {
            list: {
              getSnapshot(): {
                phase: string;
                ids: string[];
                byId: Record<string, { running: boolean }>;
              };
            };
          }
        | undefined;
      const sessions = service?.list.getSnapshot();
      const genuiIdle =
        companionsReady(next.items, modules) &&
        genui?.idleForUpdate?.() === true &&
        sessions?.phase === "ready" &&
        sessions.ids.every((id) => sessions.byId[id]?.running === false);
      if (genuiIdle && !modules.some((row) => row.stamp.name === "@changfenhuang/dsh-genui"))
        throw Error("GENUI_PAGE_UNVERIFIED");
      let acknowledged = false;
      if (modules.length && next.items.some((row) => row.runningHostVersion !== null)) {
        await request(
          "observed",
          {
            hostProcessIdentity: next.hostProcessIdentity,
            pageIdentity: owner.identity,
            nonce: next.challenge,
            genuiIdle,
            modules,
          },
          signal,
        )
          .then(() => {
            acknowledged = true;
          })
          .catch(() => {
            signal.throwIfAborted();
          });
      }
      if (page !== owner || generation !== statusRequestGeneration) return;
      if (
        acknowledged &&
        confirming.length &&
        confirming.every((row) =>
          modules.some(
            (module) =>
              module.stamp.name === row.packageName &&
              module.stamp.version === row.candidateVersion,
          ),
        )
      ) {
        generation = ++statusRequestGeneration;
        const confirmed = parseUpdateClientStatus(
          await request("status", { pageIdentity: owner.identity }, signal),
        );
        if (page !== owner || generation !== statusRequestGeneration) return;
        if (publishStatus(confirmed)) owner.awaitingClient = false;
      }
      reflectObservation(owner);
    } catch (error) {
      if (page !== owner || generation !== statusRequestGeneration) return;
      throw error;
    }
  };
  const tick = async (owner: NonNullable<typeof page>) => {
    try {
      await refresh(owner, signalFor(owner), true);
      if (page !== owner) return;
    } catch {
      if (
        !owner.lifetime.signal.aborted &&
        !(
          owner.observation &&
          !owner.observation.expired &&
          snapshot.items.some((row) => row.state === "confirming")
        )
      ) {
        publish({ transportError: "status" });
        if (owner.observation) notify(owner, "unconfirmed");
      }
    }
    if (!owner.refs && !owner.observation && !owner.recovering) close(owner);
    if (page === owner && !owner.lifetime.signal.aborted)
      owner.timer = setTimeout(() => {
        owner.poll = tick(owner);
      }, status?.pollIntervalMs ?? 2000);
  };
  const close = (owner: NonNullable<typeof page>) => {
    if (page !== owner) return;
    clearTimeout(owner.timer);
    clearTimeout(owner.recoveryTimer);
    clearTimeout(owner.observation?.timer);
    owner.lifetime.abort();
    statusRequestGeneration++;
    page = undefined;
    publish({ checking: false });
  };
  const submitRows = (
    requestedName?: string,
    restartRequest?: RestartUpdateRequest,
    liveOnly = false,
  ): Promise<void> => {
    if (submitting) return submitting;
    const pending = snapshot.restartReady === true;
    const extra = !requestedName && (pending || snapshot.managedOffer || restartRequest);
    if (!pluginSuiteReady(snapshot.items) && !extra) return Promise.resolve();
    const available = snapshot.items.filter((row) => row.state === "available");
    const selected = available.filter(
      (row): row is PluginUpdateRow & { planId: string } => typeof row.planId === "string",
    );
    if (
      !page ||
      snapshot.checking ||
      snapshot.transportError !== null ||
      pluginUpdateBusy(
        snapshot.items.filter((row) => !pending || row.state !== "pending-restart"),
      ) ||
      (!selected.length && !extra) ||
      selected.length !== available.length ||
      (requestedName && !selected.some((row) => row.packageName === requestedName))
    )
      return Promise.resolve();
    if (requestedName)
      selected.sort(
        (left, right) =>
          Number(right.packageName === requestedName) - Number(left.packageName === requestedName),
      );
    const names = selected.map((row) => row.packageName);
    if (
      liveOnly &&
      (pending ||
        snapshot.testPluginRestart ||
        snapshot.managedOffer ||
        restartRequest ||
        names.length !== 1 ||
        names[0] !== "@changfenhuang/dsh-genui")
    )
      return Promise.resolve();
    if (!liveOnly && !desktop?.restartUpdate) {
      publish({ restart: "unsupported" });
      return Promise.resolve();
    }
    const owner = page;
    publish({
      submitting: names.join(","),
      transportError: null,
      restart: "idle",
    });
    if (owner.observation) endObservation(owner);
    observe(owner, names, restartRequest);
    notify(owner, "progress");
    const hostProcessIdentity = status?.hostProcessIdentity;
    const run = async () => {
      try {
        if (!liveOnly && desktop?.checkTarget) {
          restartRequest = await desktop.checkTarget();
          if (owner.observation) owner.observation.restartRequest = restartRequest;
        }
        const accepted = updateObject(
          await request(
            "update-all",
            selected.length
              ? {
                  ...(liveOnly ? { liveOnly: true } : {}),
                  plans: selected.map((row) => ({
                    packageName: row.packageName,
                    planId: row.planId,
                  })),
                }
              : { latest: true },
            AbortSignal.any([owner.lifetime.signal, AbortSignal.timeout(900_000)]),
          ),
        );
        if (accepted.current === true) {
          endObservation(owner);
          if (
            !liveOnly &&
            desktop?.restartUpdate &&
            restartRequest?.kind === "desktop" &&
            page === owner &&
            status?.hostProcessIdentity === hostProcessIdentity
          ) {
            await desktop.restartUpdate!(restartRequest);
            publish({ restart: "requested" });
          }
          return;
        }
        if (accepted.ready === true) {
          if (liveOnly) throw Error("GENUI_RESTART_REQUIRED");
          await refresh(owner);
          endObservation(owner);
          if (
            !hostProcessIdentity ||
            status?.hostProcessIdentity !== hostProcessIdentity ||
            !snapshot.restartReady ||
            !accepted.id ||
            accepted.id !== status.operationId
          )
            throw Error("UPDATE_PENDING_CHANGED");
          await restart(restartRequest);
          return;
        }
        if (Array.isArray(accepted.names) && owner.observation)
          owner.observation.names = accepted.names.map(updatePackageName);
        if (
          hostProcessIdentity &&
          typeof accepted.id === "string" &&
          /^[a-f0-9-]{36}$/.test(accepted.id) &&
          owner.observation
        )
          owner.observation.accepted = { operationId: accepted.id, hostProcessIdentity };
      } catch (error) {
        if (error instanceof PluginUpdateRequestError) {
          publish({ transportError: "check" });
          notify(owner, "failed");
          endObservation(owner);
        } else {
          notify(owner, "unconfirmed");
          publish({
            transportError: "unknown",
            items: snapshot.items.map((item) =>
              names.includes(item.packageName) ? { ...item, state: "unknown" } : item,
            ),
          });
        }
      } finally {
        publish({ submitting: null });
        if (owner.observation?.expired && !owner.observation.accepted) endObservation(owner);
      }
      if (page)
        await refresh(page).catch(() => {
          publish({ transportError: "status" });
          if (page?.observation) notify(page, "unconfirmed");
        });
    };
    submitting = run().finally(() => {
      submitting = undefined;
    });
    return submitting;
  };
  function check(): Promise<boolean> {
    if (checking) return checking;
    const owner = page;
    if (!owner || submitting || pluginUpdateBusy(snapshot.items)) return Promise.resolve(false);
    const cancellation = new AbortController();
    owner.check = cancellation;
    const signal = () => AbortSignal.any([signalFor(owner), cancellation.signal]);
    publish({ checking: true, transportError: null });
    const run = async () => {
      try {
        if (!status) await refresh(owner, signal());
        await request("check", {}, signal());
        await refresh(owner, signal());
        return true;
      } catch {
        if (!cancellation.signal.aborted && !owner.lifetime.signal.aborted && page === owner)
          publish({ transportError: "check" });
        return false;
      } finally {
        if (owner.check === cancellation) owner.check = undefined;
        if (page === owner) publish({ checking: false });
      }
    };
    checking = run().finally(() => {
      checking = undefined;
    });
    return checking;
  }
  return {
    getSnapshot: () => snapshot,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    dismissNotice() {
      publish({ notice: null });
    },
    resume(): Promise<void> {
      if (resumed || disposed) return Promise.resolve();
      resumed = true;
      page ??= {
        lifetime: new AbortController(),
        identity: rendererId,
        refs: 0,
        recovering: true,
      };
      const owner = page;
      owner.recovering = true;
      owner.recoveryTimer = setTimeout(() => {
        owner.recovering = false;
        if (!owner.refs && !owner.observation) close(owner);
      }, pluginUpdateObservationMs);
      page.poll ??= tick(page);
      return page.poll;
    },
    retain() {
      if (disposed) return () => {};
      if (!page) {
        page = {
          lifetime: new AbortController(),
          identity: rendererId,
          refs: 0,
          recovering: false,
        };
        page.poll = tick(page);
      }
      const owner = page;
      owner.refs++;
      return () => {
        if (--owner.refs === 0) {
          owner.check?.abort();
          if (!owner.observation && !owner.recovering) close(owner);
        }
      };
    },
    check,
    restart,
    update: (name: string) => submitRows(name),
    updateGenui: () => submitRows("@changfenhuang/dsh-genui", undefined, true),
    updateAll: (restartRequest?: RestartUpdateRequest) => submitRows(undefined, restartRequest),
    async dispose() {
      disposed = true;
      listeners.clear();
      const owner = page;
      if (owner) close(owner);
      await Promise.all([checking, owner?.poll]);
    },
  };
}
