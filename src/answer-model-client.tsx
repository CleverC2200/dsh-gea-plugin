import type { Context } from "@deepseek-ai/cordis";
import { Tooltip } from "@deepseek-ai/dsh-client-ui-primitives";
import type {
  ISessions,
  SessionEventSource,
  SessionEventLikeEntry,
} from "@deepseek-ai/dsh-api-session-controller/client";
import type {} from "@deepseek-ai/dsh-client-ui-chat/client";
import type {} from "@deepseek-ai/dsh-client-ui-renderer/client";
import type {} from "@deepseek-ai/dsh-client-locale/client";
import { useSyncExternalStore } from "react";
import { z } from "zod";

const replay = z.object({
  response: z.object({
    geaModel: z.object({
      id: z.string().min(1).max(256),
      name: z.string().trim().min(1).max(256),
    }),
  }),
});

function createModelReader(source: SessionEventSource) {
  const labels = new Map<string, string>();
  const listeners = new Set<() => void>();
  let revision = -1;
  let stop: (() => void) | undefined;

  function collect(entries: readonly SessionEventLikeEntry[]) {
    let changed = false;
    for (const { event } of entries) {
      if (event.type !== "assistant/message") continue;
      const { message } = event.data;
      if (message.source.provider !== "gea-analysis") continue;
      const result = replay.safeParse(message.source.replayState);
      if (!result.success) continue;
      const { id, name } = result.data.response.geaModel;
      if (message.source.model !== "gea-auto" && message.source.model !== id) continue;
      labels.set(message.id, name);
      changed = true;
    }
    return changed;
  }

  function sync() {
    const snapshot = source.getSnapshot();
    if (snapshot.revision === revision) return false;
    const replace = snapshot.revision !== revision + 1 || revision < 0;
    revision = snapshot.revision;
    const change = snapshot.change;
    if (replace || change.kind === "replace") {
      labels.clear();
      collect(snapshot.entries);
      return true;
    }
    if (change.kind === "settle-assistant") return change.entry ? collect([change.entry]) : false;
    return collect(change.entries);
  }

  return {
    read(messageId: string) {
      if (!stop) sync();
      return labels.get(messageId);
    },
    subscribe(listener: () => void) {
      listeners.add(listener);
      if (!stop) {
        stop = source.subscribe(() => {
          if (sync()) for (const notify of listeners) notify();
        });
        sync();
      }
      return () => {
        listeners.delete(listener);
        if (!listeners.size) {
          stop?.();
          stop = undefined;
        }
      };
    },
  };
}

type ModelReader = ReturnType<typeof createModelReader>;

declare module "@deepseek-ai/dsh-client-ui-slots" {
  interface LocaleNamespaceMap {
    geaAnswerModel: "model";
  }
}

function AnswerModel({
  messageId,
  reader,
  t,
}: {
  messageId: string;
  reader: ModelReader;
  t: (key: "model") => string;
}) {
  const name = useSyncExternalStore(reader.subscribe, () => reader.read(messageId));
  if (!name) return null;
  const label = t("model") + " " + name;
  return (
    <Tooltip label={label} side="top" openOnClick portal>
      <button
        type="button"
        aria-label={label}
        dir="auto"
        style={{
          background: "transparent",
          border: 0,
          padding: 0,
          font: "inherit",
          cursor: "help",
          color: "var(--dsw-alias-label-tertiary)",
          fontSize: "calc(var(--dsh-content-font-size-secondary, 13px) - 1px)",
          maxWidth: "16em",
          minWidth: 0,
          overflow: "hidden",
          textOverflow: "ellipsis",
          whiteSpace: "nowrap",
        }}
      >
        {name}
      </button>
    </Tooltip>
  );
}

function hasBindings(value: unknown): value is Pick<ISessions, "binding"> {
  return (
    !!value &&
    typeof value === "object" &&
    "binding" in value &&
    typeof value.binding === "function"
  );
}

export function mountAnswerModel(ctx: Context) {
  const fiber = ctx.inject(["slots", "locale", "sessions"], (scope) => {
    const sessions: unknown = scope.sessions;
    if (!hasBindings(sessions)) return;
    const readers = new WeakMap<SessionEventSource, ModelReader>();
    scope.effect(() =>
      scope.locale.register("geaAnswerModel", {
        zh: { model: "回答模型" },
        en: { model: "Answered by" },
      }),
    );
    scope.slots.inject("conversation.chat.assistant-actions", () =>
      scope.slots.register(
        {
          name: "conversation.chat.assistant-actions",
          id: "gea.answer-model",
          order: 12,
          locale: "geaAnswerModel",
          inject: (sessionId) => {
            const source = sessions.binding(sessionId)?.eventSource;
            if (!source) return { reader: undefined };
            let reader = readers.get(source);
            if (!reader) {
              reader = createModelReader(source);
              readers.set(source, reader);
            }
            return { reader };
          },
        },
        ({
          messageId,
          reader,
          t,
        }: {
          messageId: string;
          reader: ModelReader | undefined;
          t: (key: "model") => string;
        }) => (reader ? <AnswerModel messageId={messageId} reader={reader} t={t} /> : null),
      ),
    );
  });
  return () => fiber.dispose();
}
