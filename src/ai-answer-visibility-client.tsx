import { memo, useLayoutEffect, useRef, type ComponentType } from "react";
import type { Context } from "@deepseek-ai/cordis";
import type { ChatNodeViewProps } from "@deepseek-ai/dsh-client-ui-chat/client";
import type {} from "@deepseek-ai/dsh-client-ui-renderer/client";
import type {} from "@deepseek-ai/dsh-client-ui-session/client";
import type { StoredEntry } from "@deepseek-ai/dsh-client-ui-slots";
import { answerVisibilityPath, type AnswerVisibility } from "./shared/ai-answer-visibility.ts";

const slot = "conversation.chat.node";
const key = "assistant-step";
type AnswerProps = ChatNodeViewProps<"assistant-step">;

function isAnswerRenderer(component: unknown): component is ComponentType<AnswerProps> {
  return (
    typeof component === "function" ||
    (!!component &&
      typeof component === "object" &&
      "$$typeof" in component &&
      component.$$typeof === Symbol.for("react.memo"))
  );
}

function trackAnswers(ctx: Context) {
  const seen = new Map<string, { firstVisibleAt: number; messageId?: string }>();
  const mountedAt = Date.now();
  const lifetime = new AbortController();
  let owner = ctx.geaIdentity.getSnapshot().scope;
  const stop = ctx.geaIdentity.subscribe(() => {
    const next = ctx.geaIdentity.getSnapshot().scope;
    if (next === owner) return;
    seen.clear();
    owner = next;
  });
  function observe(
    element: Element,
    address: Omit<AnswerVisibility, "firstVisibleAt" | "finalVisibleAt">,
  ) {
    const { sessionId, turn, startSeq, startedAt, messageId } = address;
    const scope = ctx.geaIdentity.getSnapshot().scope;
    if (!scope || startedAt < mountedAt || typeof IntersectionObserver === "undefined") return;
    if (owner !== scope || typeof element.checkVisibility !== "function") return;
    const id = JSON.stringify([sessionId, turn, startSeq, startedAt]);
    const known = () => seen.has(id) && (!messageId || seen.get(id)?.messageId === messageId);
    if (known()) return;
    let stopped = false;
    const observer = new IntersectionObserver((entries) => {
      if (
        stopped ||
        lifetime.signal.aborted ||
        scope !== ctx.geaIdentity.getSnapshot().scope ||
        known()
      )
        return disconnect();
      if (
        document.visibilityState !== "visible" ||
        !element.isConnected ||
        !entries.some(
          (entry) =>
            entry.isIntersecting &&
            entry.intersectionRect.width > 0 &&
            entry.intersectionRect.height > 0,
        ) ||
        !element.checkVisibility({
          opacityProperty: true,
          visibilityProperty: true,
          contentVisibilityAuto: true,
        }) ||
        !(element instanceof HTMLElement && element.innerText.trim())
      )
        return;
      disconnect();
      const at = Date.now();
      const firstVisibleAt = seen.get(id)?.firstVisibleAt ?? at;
      if (!seen.has(id) && seen.size >= 128) {
        const oldest = seen.keys().next();
        if (!oldest.done) seen.delete(oldest.value);
      }
      seen.set(id, { firstVisibleAt, messageId });
      void fetch(answerVisibilityPath, {
        method: "POST",
        credentials: "same-origin",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          ...address,
          scope,
          firstVisibleAt,
          finalVisibleAt: messageId ? at : undefined,
        }),
        signal: AbortSignal.any([lifetime.signal, AbortSignal.timeout(3000)]),
      }).catch(() => {});
    });
    function resume() {
      observer.disconnect();
      if (document.visibilityState === "visible") observer.observe(element);
    }
    function disconnect() {
      stopped = true;
      observer.disconnect();
      document.removeEventListener("visibilitychange", resume);
    }
    document.addEventListener("visibilitychange", resume);
    resume();
    return disconnect;
  }
  return {
    observe,
    dispose() {
      stop();
      lifetime.abort();
      seen.clear();
    },
  };
}

export function mountAnswerVisibility(ctx: Context) {
  const fiber = ctx.inject(["slots", "geaIdentity"], (scope) => {
    const tracker = trackAnswers(scope);
    scope.effect(() => tracker.dispose);
    scope.slots.inject(slot, () => {
      let source: StoredEntry | undefined;
      let remove: (() => void) | undefined;
      function sync() {
        const entry = scope.slots
          .entries(slot)
          .find(
            (item) =>
              item.options.key === key &&
              item.options.priority === undefined &&
              item.locale === "chat",
          );
        if (source === entry) return;
        remove?.();
        remove = undefined;
        source = entry;
        if (!entry?.inject || entry.store || entry.children) return;
        const Renderer = entry.component;
        if (!isAnswerRenderer(Renderer)) return;
        const Observed = memo(function Observed(props: AnswerProps) {
          const { node, sessionId, groupPart } = props;
          const { data, location } = node;
          const start =
            location.kind === "step" || location.kind === "turn" ? location.turn.start : undefined;
          const messageId =
            data.status === "settled" && !data.blocks.some((block) => block.kind === "tool-call")
              ? data.finalNode?.messageId
              : undefined;
          const readable =
            node.visibility === "visible" &&
            groupPart !== "reasoning" &&
            data.blocks.some((block) => block.kind === "text" && block.text.trim());
          const ref = useRef<HTMLDivElement>(null);
          useLayoutEffect(() => {
            const body = ref.current?.firstElementChild;
            if (!body || !readable || !start || start.data.turn !== data.turn) return;
            return tracker.observe(body, {
              sessionId,
              turn: data.turn,
              startSeq: start.seq,
              startedAt: start.time,
              messageId,
            });
          }, [sessionId, start, data.turn, readable, messageId]);
          return (
            <div ref={ref} style={{ display: "contents" }}>
              <Renderer {...props} />
            </div>
          );
        });
        const inject = entry.inject;
        remove = scope.slots.register(
          { name: slot, key, priority: -1, locale: "chat", inject: () => inject() },
          Observed,
        );
      }
      const unsubscribe = scope.slots.subscribe(slot, sync);
      sync();
      return () => {
        unsubscribe();
        remove?.();
      };
    });
  });
  return () => fiber.dispose();
}
