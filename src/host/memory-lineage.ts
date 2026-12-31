import { isDeepStrictEqual } from "node:util";
import type { Context } from "@deepseek-ai/cordis";
import { SessionId } from "@deepseek-ai/dsh-session";
import type { SessionLogSnapshot } from "@deepseek-ai/dsh-session-query";
import { memoryMessage, verifyRecallHistory } from "./memory-context.ts";
import {
  memorySessionError,
  sameMemoryScope,
  type MemorySessionLedger,
} from "./memory-session-ledger.ts";

type Owner = {
  ledger: MemorySessionLedger;
  sessions: Pick<Context["sessionQuery"], "readSession">;
};

function refuse(): never {
  throw memorySessionError("MEMORY_SESSION_UNVERIFIED");
}

export function verifyPrefix(
  child: SessionLogSnapshot,
  parent: SessionLogSnapshot,
  endSeq: number,
) {
  if (
    !child.session.isSeeded ||
    child.inheritedEventCount !== endSeq ||
    (child.session.parentSession && child.session.parentSession !== parent.session.id) ||
    parent.events.length < endSeq ||
    !isDeepStrictEqual(child.events.slice(0, endSeq), parent.events.slice(0, endSeq))
  )
    refuse();
}

export async function verifySession(
  owner: Owner,
  sessionId: string,
  signal: AbortSignal,
  endSeq?: number,
) {
  const visited = new Set<string>();
  const child = await owner.sessions.readSession(SessionId(sessionId));
  let current = child;
  const own = await owner.ledger.evidence(sessionId, signal);
  let evidence = own;
  let included = endSeq ?? child.events.length;
  if (!Number.isSafeInteger(included) || included < 0 || included > child.events.length) refuse();
  while (true) {
    const { session, events, inheritedEventCount } = current;
    const { binding, fork } = evidence;
    if (visited.has(session.id)) refuse();
    visited.add(session.id);
    if (binding?.createdAt !== undefined && binding.createdAt !== session.createdAt) refuse();
    const since = binding?.since ?? 0;
    if (since > events.length) refuse();
    const prefix = events.slice(0, included);
    verifyRecallHistory(prefix);
    for (const event of prefix) {
      if (event.type !== "user/message") continue;
      const source = event.data.source;
      const kind = memoryMessage(event.data);
      if (
        kind !== "recall" &&
        !(kind === "status" && "generationAdmitted" in source && source.generationAdmitted)
      )
        continue;
      if (!binding || event.seq < since) refuse();
      if ("scope" in source && !isDeepStrictEqual(source.scope, binding.scope)) refuse();
    }
    if (!session.isSeeded) {
      if (fork || inheritedEventCount) refuse();
      break;
    }
    if (!fork || fork.createdAt !== session.createdAt || fork.endSeq !== inheritedEventCount)
      refuse();
    const parent = await owner.sessions.readSession(SessionId(fork.parent));
    if (parent.session.createdAt !== fork.parentCreatedAt) refuse();
    verifyPrefix(current, parent, fork.endSeq);
    evidence = await owner.ledger.evidence(fork.parent, signal);
    const inherited =
      evidence.binding && (evidence.binding.since ?? 0) < fork.endSeq
        ? evidence.binding
        : undefined;
    if (inherited) {
      if (
        !fork.inheritedScope ||
        !binding ||
        !sameMemoryScope(binding.scope, inherited.scope) ||
        !sameMemoryScope(fork.inheritedScope, inherited.scope) ||
        since !== (inherited.since ?? 0)
      )
        refuse();
    } else if (fork.inheritedScope || (binding && since < inheritedEventCount)) refuse();
    included = Math.min(included, fork.endSeq);
    current = parent;
  }
  return { log: child, binding: own.binding };
}
