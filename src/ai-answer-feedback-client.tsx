import { useSyncExternalStore } from "react";
import type { Context } from "@deepseek-ai/cordis";
import type {} from "@deepseek-ai/dsh-client-ui-chat/client";
import type {} from "@deepseek-ai/dsh-client-ui-renderer/client";
import type {} from "@deepseek-ai/dsh-client-locale/client";
import {
  answerFeedbackKey,
  answerFeedbackStatusPath,
  type AnswerFeedbackAddress,
  type AnswerFeedbackSnapshot,
  type AnswerFeedbackStatus,
} from "./shared/ai-answer-feedback-status.ts";

const namespace = "geaAnswerFeedback";
const zh = {
  pending: "正在同步评价",
  failed: "评价未同步",
  retry: "重试同步",
};
const en = {
  pending: "Syncing feedback",
  failed: "Feedback not synced",
  retry: "Retry sync",
};

declare module "@deepseek-ai/dsh-client-ui-slots" {
  interface LocaleNamespaceMap {
    geaAnswerFeedback: keyof typeof zh;
  }
}

function isSnapshot(value: unknown): value is AnswerFeedbackSnapshot & { scope: string } {
  if (
    !value ||
    typeof value !== "object" ||
    !("scope" in value) ||
    typeof value.scope !== "string" ||
    !("revision" in value) ||
    typeof value.revision !== "number" ||
    !("entries" in value) ||
    !Array.isArray(value.entries)
  )
    return false;
  return value.entries.every(
    (entry: unknown) =>
      !!entry &&
      typeof entry === "object" &&
      "sessionId" in entry &&
      typeof entry.sessionId === "string" &&
      "messageId" in entry &&
      typeof entry.messageId === "string" &&
      "status" in entry &&
      (entry.status === "pending" || entry.status === "failed" || entry.status === "blocked"),
  );
}

function createAnswerFeedbackStatus(ctx: Pick<Context, "geaIdentity">) {
  const listeners = new Set<() => void>();
  let state = new Map<string, AnswerFeedbackStatus>();
  let observer: { scope: string; lifetime: AbortController } | undefined;

  function publish(next: Map<string, AnswerFeedbackStatus>) {
    state = next;
    for (const listener of listeners) listener();
  }

  async function observe(scope: string, signal: AbortSignal) {
    let after: number | undefined;
    while (!signal.aborted) {
      const path = answerFeedbackStatusPath + (after === undefined ? "" : "?after=" + after);
      const response = await fetch(path, {
        credentials: "same-origin",
        signal: AbortSignal.any([signal, AbortSignal.timeout(12000)]),
      }).catch(() => undefined);
      if (signal.aborted) return;
      if (response?.status === 404) return;
      const snapshot: unknown = await response?.json().catch(() => undefined);
      if (!signal.aborted && response?.ok && isSnapshot(snapshot) && snapshot.scope === scope) {
        if (after !== snapshot.revision)
          publish(
            new Map(snapshot.entries.map((entry) => [answerFeedbackKey(entry), entry.status])),
          );
        after = snapshot.revision;
        continue;
      }
      await new Promise<void>((resolve) => window.setTimeout(resolve, 1000));
    }
  }

  function followIdentity() {
    const current = ctx.geaIdentity.getSnapshot();
    const scope =
      listeners.size && current.status?.environment === "test" && current.status.authenticated
        ? (current.scope ?? undefined)
        : undefined;
    if (scope === observer?.scope) return;
    observer?.lifetime.abort();
    observer = undefined;
    publish(new Map());
    if (scope) {
      const lifetime = new AbortController();
      observer = { scope, lifetime };
      void observe(scope, lifetime.signal);
    }
  }

  return {
    subscribe(listener: () => void) {
      listeners.add(listener);
      followIdentity();
      return () => {
        listeners.delete(listener);
        followIdentity();
      };
    },
    status: (address: AnswerFeedbackAddress) => state.get(answerFeedbackKey(address)),
    retry: (address: AnswerFeedbackAddress) => {
      if (!observer || state.get(answerFeedbackKey(address)) !== "failed") return;
      void fetch(answerFeedbackStatusPath, {
        method: "POST",
        credentials: "same-origin",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ scope: observer.scope, ...address }),
        signal: AbortSignal.any([observer.lifetime.signal, AbortSignal.timeout(5000)]),
      })
        .then((response) => response.body?.cancel())
        .catch(() => {});
    },
    start() {
      const stop = ctx.geaIdentity.subscribe(followIdentity);
      followIdentity();
      return () => {
        stop();
        observer?.lifetime.abort();
        observer = undefined;
        listeners.clear();
      };
    },
  };
}

function FeedbackStatus({
  sessionId,
  messageId,
  reader,
  t,
}: AnswerFeedbackAddress & {
  reader: ReturnType<typeof createAnswerFeedbackStatus>;
  t: (key: keyof typeof zh) => string;
}) {
  const address = { sessionId, messageId };
  const status = useSyncExternalStore(reader.subscribe, () => reader.status(address));
  return (
    <>
      <span role="status" style={{ fontSize: "0.75rem" }}>
        {status === "failed" || status === "blocked" ? t("failed") : ""}
      </span>
      {status === "pending" ? <span style={{ fontSize: "0.75rem" }}>{t("pending")}</span> : null}
      {status === "failed" ? (
        <button type="button" style={{ minHeight: 24 }} onClick={() => reader.retry(address)}>
          {t("retry")}
        </button>
      ) : null}
    </>
  );
}

export function mountAnswerFeedbackStatus(ctx: Context) {
  const fiber = ctx.inject(["slots", "locale", "geaIdentity"], (scope) => {
    const reader = createAnswerFeedbackStatus(scope);
    scope.effect(() => reader.start());
    scope.effect(() => scope.locale.register(namespace, { en, zh }));
    scope.slots.inject("conversation.chat.assistant-actions", () =>
      scope.slots.register(
        {
          name: "conversation.chat.assistant-actions",
          id: "gea.answer-feedback-status",
          order: 11,
          locale: namespace,
          inject: (sessionId) => ({ sessionId, reader }),
        },
        FeedbackStatus,
      ),
    );
  });
  return () => fiber.dispose();
}
