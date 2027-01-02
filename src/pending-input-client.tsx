import type { Context } from "@deepseek-ai/cordis";
import type {} from "@deepseek-ai/dsh-client-ui-chat/client";
import type {} from "@deepseek-ai/dsh-api-workspace-controller/client";
import type {} from "@deepseek-ai/dsh-client-ui-renderer/client";
import { useEffect, useRef, useState, useSyncExternalStore, useCallback } from "react";
import type { BusinessIdentityProjection } from "./business-identity-client.ts";

type RecoveredText = { seq: number; text: string };
type Props = {
  sessionId: string;
  identity: BusinessIdentityProjection;
  registry: Context["workspaces"]["list"];
};
function scopeOf(identity: BusinessIdentityProjection) {
  const s = identity.getSnapshot();
  return s.state === "confirmed" &&
    s.pagesReady !== false &&
    !s.error &&
    s.status?.authenticated &&
    s.subject &&
    s.scope
    ? s.scope
    : null;
}
function workspaceOf(registry: Props["registry"], id: string) {
  const state = registry.getSnapshot();
  if (state.phase !== "ready" || state.archivedSessionIds.some((key) => key === id)) return;
  const owners = state.items.filter((row) => row.sessionIds.some((key) => key === id));
  return owners.length === 1 ? owners[0]?.workspaceId : undefined;
}
export function RecoveryEntry(props: Props) {
  const { identity, sessionId, registry } = props;
  const snapshot = useSyncExternalStore(identity.subscribe, identity.getSnapshot);
  const workspace = useSyncExternalStore(
    useCallback((fn: () => void) => registry.subscribe(fn), [registry]),
    () => workspaceOf(registry, sessionId),
  );
  const scope = scopeOf(identity);
  if (!scope || !workspace) return null;
  return (
    <RecoveryDialog
      {...props}
      scope={scope}
      workspace={workspace}
      key={JSON.stringify([scope, snapshot.subject, workspace, sessionId])}
    />
  );
}
function RecoveryDialog({
  sessionId,
  identity,
  registry,
  scope,
  workspace,
}: Props & { scope: string; workspace: string }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const active = useRef<AbortController | null>(null);
  const [rows, setRows] = useState<RecoveredText[]>();
  const [notice, setNotice] = useState("");
  const current = () =>
    scopeOf(identity) === scope && workspaceOf(registry, sessionId) === workspace;
  const close = () => {
    active.current?.abort();
    active.current = null;
    setRows(undefined);
    setNotice("");
    dialog.current?.close();
  };
  useEffect(
    () => () => {
      active.current?.abort();
      active.current = null;
    },
    [],
  );
  const open = async () => {
    if (!current() || active.current) return;
    const op = new AbortController();
    active.current = op;
    dialog.current?.showModal();
    setNotice("正在核对会话和账号…");
    try {
      const res = await fetch("/api/gea-proof/pending-input/read", {
        method: "POST",
        credentials: "same-origin",
        headers: { "Content-Type": "application/json" },
        cache: "no-store",
        body: JSON.stringify({ sessionId, scope }),
        signal: AbortSignal.any([op.signal, AbortSignal.timeout(12000)]),
      });
      const data = await res.json();
      if (op.signal.aborted || active.current !== op) return;
      if (!current()) return close();
      if (
        !res.ok ||
        data?.ok !== true ||
        !Array.isArray(data.value) ||
        !data.value.every(
          (r: RecoveredText) => r && Number.isSafeInteger(r.seq) && typeof r.text === "string",
        )
      )
        throw Error("unavailable");
      setRows(data.value);
      setNotice(data.value.length ? "" : "没有可确认归属的待发文字。");
    } catch {
      if (!op.signal.aborted && current())
        setNotice("暂时无法核实待发文字。请检查账号和会话后重试。");
    }
  };
  return (
    <>
      <button type="button" onClick={open}>
        找回待发文字
      </button>
      <dialog
        aria-label="找回待发文字"
        ref={dialog}
        onCancel={close}
        style={{
          width: "min(32rem, 88vw)",
          maxHeight: "75vh",
          overflow: "auto",
          color: "inherit",
          borderRadius: 12,
        }}
      >
        <h3>找回待发文字</h3>
        <p>
          这里只显示本会话因中断而未执行的纯文字。请先核对业务结果，再决定是否重新发送。已有草稿会保留。
        </p>
        {notice && <p role="status">{notice}</p>}
        {rows?.map((row, i) => (
          <section key={row.seq}>
            <textarea
              aria-label={"待发文字 " + (i + 1)}
              value={row.text}
              readOnly
              rows={4}
              style={{ width: "100%", boxSizing: "border-box" }}
              onFocus={(e) => e.currentTarget.select()}
            />
            <button
              type="button"
              onClick={async () => {
                if (!current()) return close();
                try {
                  await navigator.clipboard.writeText(row.text);
                  if (current() && active.current)
                    setNotice("已复制。请在需要的输入框中粘贴并核对。");
                } catch {
                  if (current() && active.current) setNotice("请手动选中文字复制。");
                }
              }}
            >
              复制第 {i + 1} 条
            </button>
          </section>
        ))}
        <button type="button" onClick={close}>
          关闭
        </button>
      </dialog>
    </>
  );
}
export function mountPendingRecovery(ctx: Context) {
  ctx.slots.inject("conversation.session.header.utilities", () =>
    ctx.slots.register(
      {
        name: "conversation.session.header.utilities",
        id: "gea.pending-input",
        order: 11,
        inject: () => ({ identity: ctx.geaIdentity, registry: ctx.workspaces.list }),
      },
      RecoveryEntry,
    ),
  );
}
