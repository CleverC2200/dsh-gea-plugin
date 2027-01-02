import { UpdatePolicyNotice } from "./update-policy-client.tsx";
import { useEffect, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import type { Context } from "@deepseek-ai/cordis";
import type {} from "@deepseek-ai/dsh-client-ui-renderer/client";
import type {} from "@deepseek-ai/dsh-client-locale/client";
import type {} from "@deepseek-ai/dsh-client-ui-layout/client";
import type {} from "@deepseek-ai/dsh-client-ui-sidebar/client";
import { createSnapshotStore } from "@deepseek-ai/dsh-client-store";
import type {} from "@deepseek-ai/dsh-client-ui-settings/client";
import { createDesktopUpdates, desktopRestartTarget } from "./desktop-updates-client.ts";
import type { PluginDetailProps } from "@deepseek-ai/dsh-client-ui-plugin-manager/client";
import type { PropsLocale, PropsRuntime, TranslateNS } from "@deepseek-ai/dsh-client-ui-slots";
import { Button, Tag, type TagTone } from "@deepseek-ai/dsh-client-ui-primitives";
import { updatablePackageNames } from "./shared/plugin-release.mjs";
import type { PluginUpdateProblem } from "./shared/plugin-update-diagnostics.ts";
import type { PluginUpdateRow } from "./shared/plugin-update-state.ts";
import {
  createPluginDetailUpdates,
  pluginUpdateBusy,
  pluginSuiteReady,
} from "./plugin-updates-client.ts";
import { en, zh, pluginUpdateLocale } from "./plugin-update-locales.ts";
import css from "./plugin-detail-updates.css";

declare module "@deepseek-ai/dsh-client-ui-slots" {
  interface SlotMap {
    "gea.account.actions": {
      kind: "list";
      scope: "root";
      owner: { onSelect: () => void };
    };
  }
}

type Owner = ReturnType<typeof createPluginDetailUpdates>;
type Props = PluginDetailProps &
  PropsLocale<typeof pluginUpdateLocale> & {
    updates: Owner;
  };
function targetName(subject: PluginDetailProps["subject"]) {
  return subject.kind === "bundle"
    ? updatablePackageNames.find((name) => name === subject.pkg.name)
    : undefined;
}
function useDetail(updates: Owner) {
  useEffect(() => updates.retain(), [updates]);
  const snapshot = useSyncExternalStore(updates.subscribe, updates.getSnapshot);
  return {
    ...snapshot,
    confirmationUnconfirmed:
      snapshot.notice?.kind === "unconfirmed" &&
      snapshot.items.some((row) => row.state === "confirming"),
    items: snapshot.items.map((row) =>
      row.state === "confirming" && snapshot.notice?.kind === "unconfirmed"
        ? { ...row, state: "unknown" as const }
        : row,
    ),
  };
}
function pluginSummary(
  items: readonly PluginUpdateRow[],
  checking: boolean,
  pending: boolean,
  available: boolean,
  transportError: boolean,
  unconfirmed: boolean,
) {
  if (transportError) return "checkError";
  if (unconfirmed || items.some((row) => row.state === "unknown")) return "unavailable";
  const active = items.find((row) => row.state !== "pending-restart" && pluginUpdateBusy([row]));
  if (active) return active.state;
  if (checking) return "checking";
  if (pending) return "pending-restart";
  if (items.some((row) => row.state === "check-failed")) return "checkError";
  if (items.some((row) => row.state === "failed")) return "failed";
  if (items.some((row) => row.state === "restored")) return "restored";
  if (items.some((row) => row.state === "blocked")) return "blocked";
  if (available) return "available";
  if (!items.length || items.some((row) => row.state !== "current" && row.state !== "completed"))
    return "unavailable";
  const completed = items.filter((row) => row.state === "completed");
  if (!completed.length) return "current";
  return completed.every(
    (row) =>
      row.candidateVersion &&
      row.installedVersion === row.candidateVersion &&
      row.runningClientVersion === row.candidateVersion &&
      row.runningHostVersion === row.candidateVersion,
  )
    ? "completed"
    : "unavailable";
}

function detailPresentation(row: PluginUpdateRow | undefined, inventory?: string) {
  if (!inventory) return { pending: false, inconsistent: false };
  const versionsMatch =
    row?.installedVersion === inventory &&
    row.runningHostVersion === inventory &&
    row.runningClientVersion === inventory;
  const inconsistent =
    row?.state === "completed" && (!versionsMatch || row.candidateVersion !== inventory);
  const pending =
    !row ||
    (row.state !== "pending-restart" && row.installedVersion !== inventory) ||
    ((row.state === "verifying" || row.state === "restoring" || row.state === "confirming") &&
      !versionsMatch);
  return { pending, inconsistent };
}
function UpdateBadge({ subject, updates, t }: Props): ReactNode {
  const name = targetName(subject);
  return name ? (
    <DetailBadge
      name={name}
      inventory={subject.kind === "bundle" ? subject.pkg.version : undefined}
      updates={updates}
      t={t}
    />
  ) : null;
}
function tone(state: PluginUpdateRow["state"] | "submitting"): TagTone {
  if (["failed", "check-failed", "unknown"].includes(state)) return "danger";
  if (["pending-restart", "restored", "blocked"].includes(state)) return "warning";
  if (["completed", "current"].includes(state)) return "success";
  return "info";
}
function DetailBadge({
  name,
  inventory,
  updates,
  t,
}: { name: string; inventory?: string; updates: Owner } & PropsLocale<
  typeof pluginUpdateLocale
>): ReactNode {
  const state = useDetail(updates),
    row = state.items.find((row) => row.packageName === name);
  const detail = detailPresentation(row, inventory);
  const stage =
    detail.inconsistent || (inventory && state.transportError)
      ? "unknown"
      : detail.pending &&
          (!row || row.state === "current" || row.state === "available" || row.state === "restored")
        ? "confirming"
        : state.submitting?.split(",").includes(name) && (!row || row.state === "available")
          ? "submitting"
          : state.checking
            ? "checking"
            : (row?.state ?? "idle");
  return (
    <span role="status">
      <Tag tone={tone(stage)}>{t(stage)}</Tag>
    </span>
  );
}
function problemText(
  problem: PluginUpdateProblem | undefined,
  t: TranslateNS<typeof pluginUpdateLocale>,
): string | undefined {
  if (!problem) return;
  switch (problem.kind) {
    case "policy":
      return t(
        problem.code === "restored"
          ? "restoredReason"
          : problem.code === "failed"
            ? "failedReason"
            : problem.code,
      );
    case "source":
      return t(problem.code === "unavailable" ? "sourceUnavailable" : problem.code);
    case "environment":
      return t("platform");
    case "core":
      return t("core");
    case "dependencies":
      return t("dependencies");
    default: {
      const exhaustive: never = problem;
      return exhaustive;
    }
  }
}
function UpdateSection({ subject, updates, t }: Props): ReactNode {
  const name = targetName(subject);
  return name ? (
    <DetailSection
      name={name}
      installedVersion={subject.kind === "bundle" ? subject.pkg.version : undefined}
      updates={updates}
      t={t}
    />
  ) : null;
}
function DetailSection({
  name,
  installedVersion,
  showTitle = true,
  updates,
  t,
}: {
  name: string;
  installedVersion?: string;
  showTitle?: boolean;
  updates: Owner;
} & PropsLocale<typeof pluginUpdateLocale>): ReactNode {
  const state = useDetail(updates),
    row = state.items.find((row) => row.packageName === name);
  const detail = detailPresentation(row, installedVersion);
  const problem = problemText(row?.problem, t);
  const verifying =
    detail.pending &&
    !detail.inconsistent &&
    !state.transportError &&
    (!row ||
      row.state === "current" ||
      row.state === "available" ||
      (pluginUpdateBusy([row]) && row.state !== "unknown" && row.state !== "pending-restart"));
  const runtimeLabel = verifying ? t("confirming") : t("unavailable");
  const error =
    row?.state === "blocked" && problem
      ? problem
      : state.transportError
        ? t(
            state.transportError === "check"
              ? "checkError"
              : state.transportError === "unknown"
                ? "unknownError"
                : "statusError",
          )
        : problem;
  return (
    <section className="gea-plugin-update-section" aria-label={t("title")}>
      {showTitle ? <h3 className="gea-plugin-update-title">{t("title")}</h3> : null}
      <dl className="gea-plugin-update-versions">
        <dt>{t("installed")}</dt>
        <dd>{installedVersion ?? row?.installedVersion ?? t("unavailable")}</dd>
        <dt>{t("host")}</dt>
        <dd>
          {detail.pending || detail.inconsistent
            ? runtimeLabel
            : (row?.runningHostVersion ?? t("unavailable"))}
        </dd>
        <dt>{t("client")}</dt>
        <dd>
          {detail.pending || detail.inconsistent
            ? runtimeLabel
            : (row?.runningClientVersion ?? t("unavailable"))}
        </dd>
        <dt>{t("candidate")}</dt>
        <dd>{row?.candidateVersion ?? t("unavailable")}</dd>
      </dl>
      {row?.state === "pending-restart" || row?.state === "confirming" ? (
        <p className="gea-plugin-update-notice" role="status">
          {t(row.state === "confirming" ? "confirming" : "restart")}
        </p>
      ) : null}
      {error ? (
        <p className="gea-plugin-update-error" role="alert">
          {error}
        </p>
      ) : null}
      {row?.problem?.kind === "dependencies" ? (
        <>
          <div
            className="gea-plugin-update-requirements"
            role="region"
            aria-label={t("requirements")}
            tabIndex={0}
          >
            {row.problem.requirements.map((requirement, index) => (
              <dl className="gea-plugin-update-versions" key={index}>
                <dt>{t("consumer")}</dt>
                <dd>{requirement.consumer}</dd>
                <dt>{t("dependency")}</dt>
                <dd>{requirement.dependency}</dd>
                <dt>{t("required")}</dt>
                <dd>{requirement.required}</dd>
                <dt>{t("dependencyCurrent")}</dt>
                <dd>{requirement.current ?? t("unavailable")}</dd>
                <dt>{t("dependencyCandidate")}</dt>
                <dd>{requirement.candidate ?? t("unchanged")}</dd>
              </dl>
            ))}
          </div>
          <p className="gea-plugin-update-notice">
            {row.problem.nextStep
              ? t("dependenciesNextStep", {
                  packageName: row.problem.nextStep.packageName,
                  version: row.problem.nextStep.version,
                })
              : t("dependenciesAction")}
          </p>
        </>
      ) : null}
      {row?.state === "restored" && !error ? (
        <p className="gea-plugin-update-notice">{t("restoredReason")}</p>
      ) : null}
      {row?.state === "unknown" && !error ? (
        <p className="gea-plugin-update-error" role="alert">
          {t("unknownError")}
        </p>
      ) : null}
      {row?.state === "failed" && !error ? (
        <p className="gea-plugin-update-error" role="alert">
          {t(row.diagnostic === "GENUI_BUSY" ? "genuiBusy" : "failedReason")}
        </p>
      ) : null}
    </section>
  );
}
type DesktopOwner = ReturnType<typeof createDesktopUpdates>;
type UpdateEntry = "closed" | "confirm" | "result";
const createUpdateEntry = () => createSnapshotStore<UpdateEntry>("closed");
const createDismissedUpdates = () =>
  createSnapshotStore<string[]>([], {
    persist: { name: "gea.dismissed-update-reminders.v1" },
  });
type UpdateProps = PropsLocale<typeof pluginUpdateLocale> & {
  updates: Owner;
  desktop: DesktopOwner;
};
type SharedProps = UpdateProps & {
  entry: ReturnType<typeof createUpdateEntry>;
  dismissed: ReturnType<typeof createDismissedUpdates>;
};
function updateView(
  plugins: ReturnType<Owner["getSnapshot"]>,
  client: ReturnType<DesktopOwner["getSnapshot"]>,
) {
  const state = client.presentation;
  const desktopTarget = desktopRestartTarget(state);
  const installFailed =
    state?.phase === "error" &&
    (state.failure === "install" || state.failure === "install-network");
  const pending =
    plugins.testPluginRestart === true ||
    plugins.items.some((row) => row.state === "pending-restart");
  const available = plugins.items.filter((row) => row.state === "available");
  const pluginAvailable =
    Boolean(plugins.managedOffer) ||
    (!plugins.transportError &&
      pluginSuiteReady(plugins.items) &&
      available.length > 0 &&
      available.every((row) => row.planId));
  const checking = plugins.checking || state?.phase === "checking";
  const busy =
    client.opening ||
    Boolean(state && ["downloading", "verifying", "installing"].includes(state.phase)) ||
    plugins.submitting !== null ||
    plugins.restart === "requested" ||
    plugins.restart === "restarting" ||
    plugins.items.some(
      (row) =>
        !["pending-restart", "unknown", "checking"].includes(row.state) && pluginUpdateBusy([row]),
    );
  const hasUpdate = Boolean(desktopTarget || pending || pluginAvailable);
  const liveOnly =
    client.supported &&
    !desktopTarget &&
    !pending &&
    !plugins.managedOffer &&
    pluginAvailable &&
    available.length === 1 &&
    available[0]?.packageName === "@changfenhuang/dsh-genui";
  const canUpdate =
    !busy &&
    !checking &&
    (client.canRestartUpdate && pending
      ? plugins.restartReady === true
      : Boolean(
          liveOnly ||
          (desktopTarget && client.canOpen) ||
          (pluginAvailable && client.canRestartUpdate),
        ));
  return {
    liveOnly,
    live:
      !desktopTarget &&
      !pending &&
      !plugins.managedOffer &&
      ((available.length === 1 && available[0]?.packageName === "@changfenhuang/dsh-genui") ||
        (busy &&
          plugins.items.some(
            (row) => row.packageName === "@changfenhuang/dsh-genui" && pluginUpdateBusy([row]),
          ))),
    desktopTarget,
    pending,
    pluginAvailable,
    checking,
    busy,
    hasUpdate,
    canUpdate,
    installFailed,
  };
}
function startAvailableUpdates(updates: Owner, desktop: DesktopOwner) {
  const client = desktop.getSnapshot();
  const plugins = updates.getSnapshot();
  const { canUpdate, desktopTarget, pending, pluginAvailable, liveOnly } = updateView(
    plugins,
    client,
  );
  if (!canUpdate) return;
  if (liveOnly) {
    void updates.updateGenui();
    return;
  }
  if (
    client.canRestartUpdate &&
    (!desktopTarget || client.canRestartDesktop) &&
    (pending || pluginAvailable || (desktopTarget && pluginSuiteReady(plugins.items)))
  ) {
    void updates.updateAll(desktopTarget ? { kind: "desktop", version: desktopTarget } : undefined);
  } else if (desktopTarget && client.canOpen) {
    void desktop.open(desktopTarget).catch(() => {});
  }
}
function UpdateButton({
  view,
  checking = false,
  onClick,
  t,
}: PropsLocale<typeof pluginUpdateLocale> & {
  view: ReturnType<typeof updateView>;
  checking?: boolean;
  onClick: () => void;
}): ReactNode {
  if (!view.hasUpdate && !view.busy) return null;
  const disabled = checking || !view.canUpdate;
  const retryInstall =
    view.installFailed && view.desktopTarget && !view.pending && !view.pluginAvailable;
  return (
    <Button
      size="sm"
      variant="primary"
      className="gea-update-start"
      title={t(view.live ? "liveHint" : "takeoverNotice")}
      aria-disabled={disabled}
      onClick={() => {
        if (!disabled) onClick();
      }}
    >
      {t(
        view.busy
          ? "updatingAll"
          : retryInstall
            ? "retryInstallation"
            : view.live
              ? "liveButton"
              : "updateAll",
      )}
    </Button>
  );
}
function PluginUpdatesTab({ updates, desktop, t }: UpdateProps): ReactNode {
  const state = useDetail(updates);
  return (
    <section>
      <Button size="sm" disabled={state.checking} onClick={() => void updates.check()}>
        {t(state.checking ? "checking" : "check")}
      </Button>
      {state.transportError && <p role="alert">{t("statusError")}</p>}
      <ul>
        {state.items.map((row) => (
          <li key={row.packageName}>
            {row.packageName} <DetailBadge name={row.packageName} updates={updates} t={t} />
            {row.state === "available" && row.candidateVersion && (
              <span>{t("newVersion", { version: row.candidateVersion })}</span>
            )}
          </li>
        ))}
      </ul>
      <SettingsUpdate updates={updates} desktop={desktop} t={t} />
    </section>
  );
}
function SettingsUpdate({ updates, desktop, t }: UpdateProps): ReactNode {
  const plugins = useDetail(updates);
  const client = useSyncExternalStore(desktop.subscribe, desktop.getSnapshot);
  const view = updateView(plugins, client);
  const failed = plugins.restart === "failed" || (client.failed && view.desktopTarget);
  const retry =
    client.canOpen &&
    !view.hasUpdate &&
    !view.busy &&
    (client.failed || client.presentation?.phase === "error");
  if (!view.hasUpdate && !view.busy && !retry && !failed) return null;
  return (
    <div className="gea-plugin-update-actions">
      <UpdateButton view={view} t={t} onClick={() => startAvailableUpdates(updates, desktop)} />
      {retry && (
        <Button size="sm" variant="outline" onClick={() => void desktop.open().catch(() => {})}>
          {t("desktopRetry")}
        </Button>
      )}
      {view.installFailed && !view.busy && <span role="alert">{t("desktopFailureInstall")}</span>}
      {failed && <span role="alert">{t("restartError")}</span>}
    </div>
  );
}
function UpdateToggleBadge({ updates, desktop, t }: UpdateProps): ReactNode {
  const plugins = useDetail(updates);
  const client = useSyncExternalStore(desktop.subscribe, desktop.getSnapshot);
  const view = updateView(plugins, client);
  return view.hasUpdate || view.busy || client.failed || client.presentation?.phase === "error" ? (
    <span className="gea-update-dot" role="img" aria-label={t("updateReminder")} />
  ) : null;
}
function UpdateCard({
  wide,
  updates,
  desktop,
  entry,
  dismissed,
  t,
}: PropsRuntime<"sidebar.footer.action"> & SharedProps): ReactNode {
  const plugins = useDetail(updates);
  const client = useSyncExternalStore(desktop.subscribe, desktop.getSnapshot);
  const manual = useSyncExternalStore(entry.subscribe, entry.getSnapshot);
  const dismissedVersions = useSyncExternalStore(dismissed.subscribe, dismissed.getSnapshot);
  const [checkingNow, setCheckingNow] = useState(false);
  const card = useRef<HTMLElement>(null);
  useEffect(() => {
    if (manual === "confirm") card.current?.focus();
  }, [manual]);
  const state = client.presentation;
  const view = updateView(plugins, client);
  const { desktopTarget, pending, pluginAvailable, busy } = view;
  const checking = checkingNow || view.checking;
  const versions = [
    ...(plugins.managedOffer ? ["managed:" + plugins.managedOffer] : []),
    ...(plugins.managedPause ? ["paused:" + plugins.managedPause.key] : []),
    ...(desktopTarget ? [`desktop:${desktopTarget}`] : []),
    ...plugins.items.flatMap((row) => {
      const version = row.candidateVersion ?? row.installedVersion;
      return version &&
        ((pluginAvailable && row.state === "available") ||
          row.state === "pending-restart" ||
          row.state === "confirming" ||
          (row.state === "unknown" && plugins.confirmationUnconfirmed))
        ? [`${row.packageName}:${version}`]
        : [];
    }),
  ];
  const newVersion = versions.some((version) => !dismissedVersions.includes(version));
  const dismiss = () => {
    dismissed.set([...new Set([...dismissedVersions, ...versions])].slice(-100));
    entry.set("closed");
  };
  const check = () => {
    entry.set("result");
    setCheckingNow(true);
    void Promise.allSettled([
      updates.check(),
      ...(client.canCheck ? [desktop.check()] : []),
    ]).finally(() => setCheckingNow(false));
  };
  const desktopStatus = view.installFailed
    ? [t("desktopFailureInstall"), desktopTarget].filter(Boolean).join(" · ")
    : desktopTarget
      ? t("newVersion", { version: desktopTarget })
      : client.failed || state?.phase === "error"
        ? t("desktopFailureCheck")
        : state?.phase === "checking"
          ? t("checking")
          : client.checked && state?.phase === "idle"
            ? t("desktopIdle")
            : t("idle");
  const genui = plugins.items.find((row) => row.packageName === "@changfenhuang/dsh-genui");
  const recovery =
    genui?.state === "restored"
      ? t("genuiBack")
      : genui?.state === "unknown"
        ? t("genuiUnknown")
        : genui?.state === "failed"
          ? t(genui.diagnostic === "GENUI_BUSY" ? "genuiBusy" : "failedReason")
          : null;
  const pluginStatus = t(
    pluginSummary(
      plugins.items,
      checking,
      pending,
      pluginAvailable,
      !!plugins.transportError,
      plugins.confirmationUnconfirmed,
    ),
  );
  if (!wide || (manual === "closed" && !newVersion)) return null;
  return (
    <article
      ref={card}
      tabIndex={-1}
      className="gea-update-card gea-sidebar-reminder"
      aria-label={t("updateReminder")}
    >
      <button
        className="gea-sidebar-reminder-close"
        type="button"
        aria-label={t("dismissUpdate")}
        onClick={dismiss}
      >
        <span aria-hidden="true">×</span>
      </button>
      {manual === "confirm" && (
        <>
          <span>{t("confirmCheck")}</span>
          <div className="gea-plugin-update-actions">
            <Button size="sm" variant="primary" onClick={check}>
              {t("confirmYes")}
            </Button>
            <Button size="sm" variant="outline" onClick={() => entry.set("closed")}>
              {t("confirmNo")}
            </Button>
          </div>
        </>
      )}
      {(manual === "result" || newVersion || busy) && (
        <div className="gea-update-card-results">
          {client.supported && (
            <section aria-label={t("desktopTitle")}>
              <strong>{t("desktopTitle")}</strong>
              <span role="status">
                {busy && state?.phase === "downloading" && state.percent !== undefined
                  ? t("desktopProgress", {
                      percent: String(Math.round(state.percent)),
                    })
                  : desktopStatus}
                {client.current && state?.phase === "idle" ? ` · ${client.current}` : ""}
              </span>
            </section>
          )}
          <section aria-label={t("pluginsTitle")}>
            <strong>{t("pluginsTitle")}</strong>
            <span role="status">{pluginStatus}</span>
            {recovery && <span role="alert">{recovery}</span>}
            {plugins.managedPause && (
              <span role="alert">
                {t("managedPaused", {
                  reason: t(
                    plugins.managedPause.reason === "dependency"
                      ? "managedDependency"
                      : plugins.managedPause.reason === "verification"
                        ? "managedVerification"
                        : "managedInstallation",
                  ),
                })}
              </span>
            )}
          </section>
          {genui?.state === "unknown" &&
            genui.diagnostic === "GENUI_RECOVERY_UNCONFIRMED" &&
            client.canRestartUpdate &&
            !busy && (
              <Button size="sm" variant="outline" onClick={() => void updates.restart()}>
                {t("restart")}
              </Button>
            )}
          {recovery && !busy && genui?.state !== "unknown" && (
            <Button size="sm" variant="outline" onClick={check}>
              {t("retryCheck")}
            </Button>
          )}
          <UpdateButton
            view={view}
            checking={checking}
            t={t}
            onClick={() => {
              entry.set("result");
              startAvailableUpdates(updates, desktop);
            }}
          />
        </div>
      )}
      {((desktopTarget && !client.canOpen) ||
        ((pluginAvailable || pending) && !view.live && !client.canRestartUpdate)) && (
        <span>{t("takeoverUnsupported")}</span>
      )}
      {(plugins.restart === "failed" || (client.failed && desktopTarget)) && (
        <span role="alert">{t("restartError")}</span>
      )}
    </article>
  );
}

export function mountPluginUpdatesClient(ctx: Context): () => Promise<void> {
  const fiber = ctx.inject(["slots", "locale", "modules"], (scope) => {
    scope.effect(() => {
      const style = document.createElement("style");
      style.textContent = css;
      document.head.append(style);
      return () => style.remove();
    });
    const desktop = createDesktopUpdates();
    const entry = createUpdateEntry();
    const dismissed = createDismissedUpdates();
    const updates = createPluginDetailUpdates(scope, {
      checkTarget: desktop.getSnapshot().canCheck
        ? async () => {
            const result = await desktop.check();
            if (result.phase === "error") throw Error("UPDATE_CHECK_FAILED");
            const version = desktopRestartTarget(result);
            return version ? { kind: "desktop", version } : undefined;
          }
        : undefined,
      restartUpdate: desktop.getSnapshot().canRestartUpdate ? desktop.restartUpdate : undefined,
    });
    scope.effect(() => {
      const release = updates.retain();
      void updates.resume();
      return () => {
        release();
        updates.dispose();
        desktop.dispose();
      };
    });
    scope.effect(() => scope.locale.register(pluginUpdateLocale, { en, zh }));
    const updateProps = () => ({ updates, desktop });
    scope.slots.inject("sidebar.footer.action", () =>
      scope.slots.register(
        {
          name: "sidebar.footer.action",
          id: "gea.update-policy",
          inject: () => ({ context: scope, desktop, updates }),
        },
        UpdatePolicyNotice,
      ),
    );
    scope.slots.inject("settings.general.item", () =>
      scope.slots.register(
        {
          name: "settings.general.item",
          id: "gea.update-action",
          order: 101,
          locale: pluginUpdateLocale,
          inject: updateProps,
        },
        SettingsUpdate,
      ),
    );
    scope.slots.inject("sidebar.toggle.badge", () =>
      scope.slots.register(
        {
          name: "sidebar.toggle.badge",
          priority: -10,
          locale: pluginUpdateLocale,
          inject: updateProps,
        },
        UpdateToggleBadge,
      ),
    );
    scope.slots.inject("gea.account.actions", () =>
      scope.slots.register(
        {
          name: "gea.account.actions",
          id: "gea.check-updates",
          locale: pluginUpdateLocale,
        },
        ({ onSelect, t }) => (
          <button
            type="button"
            role="menuitem"
            className="gea-logout-button"
            onClick={() => {
              entry.set("confirm");
              onSelect();
            }}
          >
            <svg
              aria-hidden="true"
              width="16"
              height="16"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.6"
              strokeLinecap="round"
              strokeLinejoin="round"
            >
              <circle cx="12" cy="12" r="9" />
              <path d="M12 16V8m-4 4 4-4 4 4" />
            </svg>
            <span>{t("check")}</span>
          </button>
        ),
      ),
    );
    scope.slots.inject("sidebar.footer.action", () =>
      scope.slots.register(
        {
          name: "sidebar.footer.action",
          id: "gea.plugin-updates",
          locale: pluginUpdateLocale,
          inject: () => ({ updates, desktop, entry, dismissed }),
        },
        UpdateCard,
      ),
    );
    scope.slots.inject("plugins.tab", () =>
      scope.slots.register(
        {
          name: "plugins.tab",
          id: "gea.plugin-updates",
          label: () => scope.locale.bind(pluginUpdateLocale)("updates"),
          locale: pluginUpdateLocale,
          inject: updateProps,
        },
        PluginUpdatesTab,
      ),
    );
    scope.slots.inject("plugins.detail.badge", () =>
      scope.slots.register(
        {
          name: "plugins.detail.badge",
          id: "gea.plugin-updates.badge",
          locale: pluginUpdateLocale,
          inject: () => ({ updates }),
        },
        UpdateBadge,
      ),
    );
    scope.slots.inject("plugins.detail.section", () =>
      scope.slots.register(
        {
          name: "plugins.detail.section",
          id: "gea.plugin-updates.section",
          locale: pluginUpdateLocale,
          inject: () => ({ updates }),
        },
        UpdateSection,
      ),
    );
  });
  return () => fiber.dispose();
}
