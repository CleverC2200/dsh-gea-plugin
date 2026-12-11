import { useEffect, useId, useRef, useState } from "react";
import type { Context } from "@deepseek-ai/cordis";
import type {} from "@deepseek-ai/dsh-client-modules/client";
import semver from "semver";
import { z } from "zod";
import { updatePolicyPath } from "./shared/update-policy.ts";
import type { createDesktopUpdates } from "./desktop-updates-client.ts";
import type { createPluginDetailUpdates } from "./plugin-updates-client.ts";

const snapshotSchema = z.object({
  denial: z.number().int().nonnegative(),
  nonce: z.string(),
  packages: z.array(z.string()),
  cached: z.boolean(),
  restrictions: z.array(
    z.object({
      id: z.string(),
      kind: z.enum(["desktop", "plugin"]),
      packageName: z.string().optional(),
      currentVersion: z.string().nullable(),
      minimumVersion: z.string(),
      reason: z.string(),
    }),
  ),
});
type Snapshot = z.infer<typeof snapshotSchema>;
type Props = {
  context: Context;
  desktop: ReturnType<typeof createDesktopUpdates>;
  updates: ReturnType<typeof createPluginDetailUpdates>;
};

const packageTitles = new Map([
  ["@cleverc2200/dsh-agent-workbench", "公共工作台"],
  ["@cleverc2200/dsh-agent-manage", "智能体管理"],
  ["@cleverc2200/gea-dsh-prototype", "GEA 业务服务"],
]);

export function UpdatePolicyNotice({ context, desktop, updates }: Props) {
  const [snapshot, setSnapshot] = useState<Snapshot>();
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const titleId = useId();
  const descriptionId = useId();
  const dialog = useRef<HTMLDialogElement>(null);
  const refresh = useRef<() => Promise<void>>(async () => {});
  useEffect(() => {
    const lifetime = new AbortController();
    const page = crypto.randomUUID();
    let timer: ReturnType<typeof setTimeout>;
    let pending: Promise<void> | undefined;
    const read = (force = false) =>
      (pending ??= (async () => {
        const response = await fetch(
          `${updatePolicyPath}?page=${page}${force ? "&refresh=1" : ""}`,
          { cache: "no-store", signal: lifetime.signal },
        );
        if (!response.ok) return;
        const value = snapshotSchema.parse(await response.json());
        const modules = context.get("modules");
        const observed = [];
        for (const name of value.packages) {
          const entries = [...context.loader.entries()].filter(
            (entry) => entry.options.name === name && !entry.disabled,
          );
          const entry = entries.length === 1 ? entries[0] : undefined;
          const record = modules?.loadCache.get(name);
          const namespace = record?.exports;
          const revision = modules?.manifest.modules.find((row) => row.id === name)?.rev;
          if (
            !entry?.fiber ||
            entry.fiber.state !== 2 ||
            !namespace ||
            !revision ||
            context.registry.resolve(context.loader.unwrapExports(namespace)) !==
              entry.fiber.runtime?.callback
          )
            continue;
          const stamp = z
            .object({ name: z.literal(name), version: z.string() })
            .safeParse(
              typeof namespace === "object" && "pluginPackageVersion" in namespace
                ? namespace.pluginPackageVersion
                : undefined,
            );
          if (stamp.success) observed.push({ ...stamp.data, revision });
        }
        await fetch(updatePolicyPath, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ page, nonce: value.nonce, modules: observed }),
          signal: AbortSignal.any([lifetime.signal, AbortSignal.timeout(10000)]),
        });
        if (!lifetime.signal.aborted) setSnapshot(value);
      })().finally(() => {
        pending = undefined;
      }));
    refresh.current = () => read(true);
    const tick = async () => {
      try {
        await read();
      } catch {}
      if (!lifetime.signal.aborted) timer = setTimeout(tick, 5000);
    };
    void tick();
    return () => {
      lifetime.abort();
      clearTimeout(timer);
    };
  }, [context]);
  const key = snapshot?.restrictions.map((rule) => rule.id).join(",") ?? "";
  const denial = snapshot?.denial ?? 0;
  useEffect(() => {
    if (key && denial > 0) dialog.current?.showModal();
    else dialog.current?.close();
  }, [key, denial]);
  const install = async () => {
    if (!snapshot || busy) return;
    setBusy(true);
    setFailed(false);
    setMessage("正在检查可用更新…");
    try {
      const requiredDesktop = snapshot.restrictions.filter((r) => r.kind === "desktop");
      if (requiredDesktop.length) {
        const available = await desktop.check();
        if (
          !available.version ||
          !requiredDesktop.every(
            (r) =>
              semver.valid(available.version) && semver.gte(available.version!, r.minimumVersion),
          )
        )
          throw Error("尚无满足要求的客户端更新，请稍后重试。");
        await desktop.restartUpdate({ kind: "desktop", version: available.version });
      } else {
        if (!(await updates.check())) throw Error("检查更新失败，请重试。");
        const state = updates.getSnapshot();
        if (state.restartReady || state.testPluginRestart) await updates.restart();
        else {
          if (
            !snapshot.restrictions.every((r) =>
              state.items.some(
                (item) =>
                  item.packageName === r.packageName &&
                  item.candidateVersion &&
                  semver.valid(item.candidateVersion) &&
                  semver.gte(item.candidateVersion, r.minimumVersion),
              ),
            )
          )
            throw Error("尚无满足要求的插件更新，请在插件设置中检查更新后重试。");
          await updates.updateAll();
          const result = updates.getSnapshot();
          if (
            result.transportError ||
            result.notice?.kind === "failed" ||
            result.restart === "failed"
          )
            throw Error("插件更新失败，请重试。");
        }
      }
      setMessage("更新处理中。重启后将重新验证实际运行版本。");
    } catch (error) {
      setFailed(true);
      setMessage(error instanceof Error ? error.message : "更新失败，请重试。");
    } finally {
      setBusy(false);
    }
  };
  return (
    <>
      {key ? (
        <button
          className="gea-update-required-trigger"
          type="button"
          onClick={() => dialog.current?.showModal()}
        >
          立即更新
        </button>
      ) : null}
      <dialog
        ref={dialog}
        aria-labelledby={titleId}
        aria-describedby={descriptionId}
        className="gea-update-required"
      >
        <div className="gea-update-required-heading">
          <span className="gea-update-required-icon" aria-hidden="true">
            <svg
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.8"
              strokeLinecap="round"
              strokeLinejoin="round"
            >
              <path d="M12 16V4m-5 5 5-5 5 5M5 16v4h14v-4" />
            </svg>
          </span>
          <div>
            <h1 id={titleId}>需要更新才能继续</h1>
            <p id={descriptionId}>完成更新并重启后，即可继续当前操作。</p>
          </div>
        </div>
        <ul className="gea-update-required-items">
          {snapshot?.restrictions.map((rule) => {
            const name =
              rule.kind === "desktop"
                ? "GEA 桌面客户端"
                : (packageTitles.get(rule.packageName ?? "") ??
                  rule.packageName?.split("/").at(-1) ??
                  "业务插件");
            return (
              <li key={rule.id}>
                <div className="gea-update-required-item-title">
                  <strong>{name}</strong>
                  <span>{rule.kind === "desktop" ? "客户端" : "插件"}</span>
                </div>
                <p className="gea-update-required-reason">{rule.reason}</p>
                <dl className="gea-update-required-versions">
                  <div>
                    <dt>当前版本</dt>
                    <dd>{rule.currentVersion ?? "待验证"}</dd>
                  </div>
                  <svg
                    aria-hidden="true"
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="1.5"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                  >
                    <path d="M4 12h16m-6-6 6 6-6 6" />
                  </svg>
                  <div>
                    <dt>最低要求</dt>
                    <dd>
                      {rule.minimumVersion}
                      <small>及以上</small>
                    </dd>
                  </div>
                </dl>
              </li>
            );
          })}
        </ul>
        {snapshot?.cached ? (
          <p className="gea-update-required-hint">当前使用上次收到的规则，联网后将重新检查。</p>
        ) : null}
        {message ? (
          <p
            className={`gea-update-required-message${failed ? " is-error" : ""}`}
            role={failed ? "alert" : "status"}
          >
            {message}
          </p>
        ) : null}
        <p className="gea-update-required-hint">更新完成后，请重新执行刚才的操作。</p>
        <div className="gea-update-required-actions">
          <form method="dialog">
            <button className="gea-update-required-back" type="submit">
              返回
            </button>
          </form>
          <button
            type="button"
            disabled={busy}
            onClick={() => {
              void refresh.current();
            }}
          >
            重新检查
          </button>
          <button
            type="button"
            className="gea-update-required-primary"
            disabled={busy}
            onClick={() => {
              void install();
            }}
            ref={(button) => {
              if (button) button.autofocus = true;
            }}
          >
            {busy ? "更新处理中…" : "立即更新"}
          </button>
        </div>
      </dialog>
    </>
  );
}
