import type { Context } from "@deepseek-ai/cordis";
import type {} from "@deepseek-ai/dsh-client-ui-chat/client";
import type {} from "@deepseek-ai/dsh-client-ui-renderer/client";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import type { BusinessIdentityProjection } from "./business-identity-client.ts";
import { companyFeedbackPath, isFeedbackReceipt } from "./shared/company-feedback.ts";

function FeedbackForm({ sessionId, scope }: { sessionId: string; scope: string | null }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const active = useRef<AbortController | null>(null);
  const [description, edit] = useState("");
  const [sending, setSending] = useState(false);
  const [failure, setFailure] = useState("");
  const [reportId, setReportId] = useState("");
  useEffect(() => () => active.current?.abort(), []);
  const close = () => {
    active.current?.abort();
    active.current = null;
    setSending(false);
    setFailure("");
    setReportId("");
    dialog.current?.close();
  };
  const submit = async () => {
    if (!scope || !description.trim() || active.current) return;
    const operation = new AbortController();
    active.current = operation;
    setSending(true);
    setFailure("");
    try {
      const response = await fetch(companyFeedbackPath, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ sessionId, scope, description: description.trim() }),
        signal: operation.signal,
      });
      const result: unknown = await response.json();
      if (operation.signal.aborted) return;
      if (result && typeof result === "object" && "ok" in result) {
        if (
          response.ok &&
          result.ok === true &&
          "value" in result &&
          isFeedbackReceipt(result.value)
        ) {
          setReportId(result.value.reportId);
          edit("");
          return;
        }
        if (
          result.ok === false &&
          "error" in result &&
          result.error &&
          typeof result.error === "object" &&
          "message" in result.error &&
          typeof result.error.message === "string"
        ) {
          setFailure(result.error.message);
          return;
        }
      }
      setFailure("未收到公司反馈回执，请重试。");
    } catch {
      if (!operation.signal.aborted) setFailure("未收到公司反馈回执，请确认登录和网络后重试。");
    } finally {
      if (active.current === operation) {
        active.current = null;
        setSending(false);
      }
    }
  };
  return (
    <>
      <button type="button" onClick={() => dialog.current?.showModal()}>
        公司反馈
      </button>
      <dialog ref={dialog} aria-label="公司反馈" onCancel={close}>
        <h3>公司反馈</h3>
        {reportId ? (
          <p role="status">公司已收到反馈，反馈号 {reportId}</p>
        ) : (
          <>
            <p>提交后将向公司发送本会话日志、请求清单及可用诊断材料。</p>
            <textarea
              aria-label="问题描述"
              rows={5}
              style={{ width: "100%" }}
              value={description}
              disabled={sending}
              onChange={(event) => edit(event.currentTarget.value)}
            />
            {!scope && <p>请先登录 GEA。</p>}
            {failure && <p role="alert">{failure}</p>}
            <button
              type="button"
              disabled={sending || !scope || !description.trim()}
              onClick={submit}
            >
              {sending ? "提交中…" : "提交"}
            </button>
          </>
        )}
        <button type="button" onClick={close}>
          {sending ? "取消" : "关闭"}
        </button>
      </dialog>
    </>
  );
}

function CompanyFeedback({
  sessionId,
  identity,
}: {
  sessionId: string;
  identity: BusinessIdentityProjection;
}) {
  const snapshot = useSyncExternalStore(identity.subscribe, identity.getSnapshot);
  const scope = snapshot.state === "confirmed" ? snapshot.scope : null;
  return (
    <FeedbackForm key={JSON.stringify([sessionId, scope])} sessionId={sessionId} scope={scope} />
  );
}

export function mountCompanyFeedback(ctx: Context): void {
  ctx.slots.inject("conversation.session.header.utilities", () =>
    ctx.slots.register(
      {
        name: "conversation.session.header.utilities",
        id: "gea.session-feedback",
        order: 10,
        inject: () => ({ identity: ctx.geaIdentity }),
      },
      CompanyFeedback,
    ),
  );
}
