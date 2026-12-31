import type {} from "@deepseek-ai/dsh-client-file-upload";
import { createPendingRecovery } from "./pending-input.ts";
import { retirePreviousRecall } from "./memory-context.ts";
import type { Context } from "@deepseek-ai/cordis";
import type { Agent } from "@deepseek-ai/dsh-agent";
import { brandString } from "@deepseek-ai/dsh-brand";
import type { StreamChunk } from "@deepseek-ai/dsh-llm";
import type { SessionId } from "@deepseek-ai/dsh-session";
import type { Business } from "./business.ts";
import type { GeaMemoryService } from "./memory-service.ts";

function untilAborted<T>(operation: () => Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    if (signal.aborted) return onAbort();
    signal.addEventListener("abort", onAbort, { once: true });
    Promise.resolve()
      .then(() => {
        signal.throwIfAborted();
        return operation();
      })
      .then(resolve, reject)
      .finally(() => signal.removeEventListener("abort", onAbort));
  });
}

export function mountMemorySessionGuard(
  ctx: Context,
  business: Business,
  memory: GeaMemoryService,
) {
  const lifetime = new AbortController();
  ctx.effect(() => () => lifetime.abort());
  ctx.provide("geaInputApproval", {
    capture(id: SessionId) {
      const signal = AbortSignal.any([business.identitySignal(), lifetime.signal]);
      return { signal, verify: () => memory.assertSession(id, signal) };
    },
  });
  const recovery = createPendingRecovery(ctx, business, memory);
  const pending = new Map<Agent, Map<string, AbortSignal>>();
  const cancel = (agent: Agent, epoch?: AbortSignal, recovering = false) => {
    let removed = false;
    const entries = pending.get(agent);
    for (const message of [...agent.inbox.nextTurn, ...agent.inbox.nextStep]) {
      if (epoch && entries?.get(message.id) !== epoch) continue;
      if (recovering) recovery.hold(agent, message);
      if (!agent.inbox.remove(message.id)) continue;
      removed = true;
      const source = message.source;
      if (source.kind === "user" && "rpcId" in source && typeof source.rpcId === "string")
        ctx.fileUploads.retirePrompt(agent, source.rpcId);
    }
    if (removed)
      ctx.emit(
        "api-session/error",
        agent.session.id,
        "登录状态变化或会话恢复后，未执行的队列消息已停止。请核对记录再决定是否重新发送。",
      );
  };
  const expiry = new Map<AbortSignal, () => void>();
  const forget = (agent: Agent, id: string) => {
    const entries = pending.get(agent);
    entries?.delete(id);
    if (!entries?.size) pending.delete(agent);
  };
  ctx.on("agent/inbox/inserted", ({ agent, message }) => {
    const epoch = business.identitySignal();
    let entries = pending.get(agent);
    if (!entries) pending.set(agent, (entries = new Map()));
    entries.set(message.id, epoch);
    if (epoch.aborted) return cancel(agent, epoch);
    if (expiry.has(epoch)) return;
    const expire = () => {
      expiry.delete(epoch);
      const owners = [...pending.keys()];
      for (const owner of owners) cancel(owner, epoch);
    };
    expiry.set(epoch, expire);
    epoch.addEventListener("abort", expire, { once: true });
  });
  ctx.on("agent/inbox/claimed", ({ agent, message }) => forget(agent, message.id));
  ctx.on("agent/inbox/discarded", ({ agent, message }) => forget(agent, message.id));
  ctx.on("agent/disposed", ({ agent }) => {
    pending.delete(agent);
  });
  ctx.on(
    "agent/created",
    ({ agent, source }) => {
      if (source === "resume" || agent.session.header.isSeeded)
        cancel(agent, undefined, source === "resume");
      return undefined;
    },
    { prepend: true },
  );
  for (const agent of ctx.agents.list()) cancel(agent, undefined, true);
  ctx.effect(() => () => {
    for (const [signal, expire] of expiry) signal.removeEventListener("abort", expire);
    expiry.clear();
    pending.clear();
  });
  ctx.on(
    "agent/pre-step",
    async ({ agent, signal }, next) => {
      memory.forgetRecall(agent.session.id);
      const epoch = business.identitySignal();
      const active = AbortSignal.any([signal, epoch]);
      try {
        await untilAborted(() => memory.assertSession(agent.session.id, active), active);
      } catch (error) {
        if (
          error instanceof Error &&
          "code" in error &&
          typeof error.code === "string" &&
          error.code.startsWith("MEMORY_SESSION_")
        ) {
          cancel(agent, epoch);
          ctx.emit("api-session/error", agent.session.id, "会话归属核验未通过，消息未执行。");
          return { kind: "reject" as const };
        }
        throw error;
      }
      await retirePreviousRecall(agent.session, active);
      return next();
    },
    { prepend: true },
  );
  const activities = new Map<Agent, () => void>();
  const release = (agent: Agent) => {
    memory.forgetRecall(agent.session.id);
    activities.get(agent)?.();
    activities.delete(agent);
  };
  ctx.effect(() =>
    ctx.on("agent/status", ({ agent, status }) => {
      release(agent);
      if (status !== "running") return;
      const identity = business.identitySignal();
      const changed = () => agent.cancel({ kind: "hook", reason: "GEA identity changed" });
      identity.addEventListener("abort", changed, { once: true });
      activities.set(agent, () => identity.removeEventListener("abort", changed));
      if (identity.aborted) changed();
    }),
  );
  ctx.effect(() => ctx.on("agent/disposed", ({ agent }) => release(agent)));
  ctx.effect(() => () => {
    for (const off of activities.values()) off();
    activities.clear();
  });
  ctx.effect(() =>
    ctx.on("llm/stream", async function* (options, next) {
      const identity = business.identitySignal();
      const invalidation = new AbortController();
      const agent = options.sessionId
        ? ctx.agents.get(brandString<SessionId>(options.sessionId))
        : undefined;
      const changed = () => {
        invalidation.abort(Error("MEMORY_IDENTITY_CHANGED"));
        agent?.cancel({ kind: "hook", reason: "GEA identity changed" });
      };
      identity.addEventListener("abort", changed, { once: true });
      if (identity.aborted) changed();
      const signal = AbortSignal.any(
        options.signal ? [options.signal, invalidation.signal] : [invalidation.signal],
      );
      let iterator: AsyncIterator<StreamChunk> | undefined;
      try {
        await untilAborted(() => memory.assertRequest(options, signal), signal);
        signal.throwIfAborted();
        const stream = next()[Symbol.asyncIterator]();
        iterator = stream;
        while (true) {
          const part = await untilAborted(() => stream.next(), signal);
          signal.throwIfAborted();
          if (part.done) return;
          yield part.value;
        }
      } finally {
        identity.removeEventListener("abort", changed);
        if (signal.aborted) void iterator?.return?.().catch(() => {});
        else await iterator?.return?.();
      }
    }),
  );
  return recovery;
}
