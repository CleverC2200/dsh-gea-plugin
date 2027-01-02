import { isDeepStrictEqual } from "node:util";
import { createUserMessage, type RequestMessage } from "@deepseek-ai/dsh-llm";
import type { Session, SessionEvent, SessionSeq } from "@deepseek-ai/dsh-session";
import { memorySessionError } from "./memory-session-ledger.ts";

import type {} from "../shared/message-source.ts";

const sources = new Set(["gea-personal-memory", "openviking-memory", "viking-memory"]);

export function memoryMessage(message: RequestMessage) {
  if (message.role !== "user" || !message.source) return;
  const source = message.source;
  const kind: string = source.kind;
  if (kind === "plugin:gea-personal-memory-status") return "status";
  const plugin =
    kind === "plugin" && "plugin" in source
      ? source.plugin
      : kind.startsWith("plugin:")
        ? kind.slice(7)
        : undefined;
  if (typeof plugin === "string" && sources.has(plugin)) return "recall";
}

export function verifyRecallHistory(events: readonly SessionEvent[]) {
  const injections = new Set<SessionSeq>();
  const sensitive = new Set<SessionSeq>();
  for (const event of events) {
    if (event.sourceEventSeqs?.some((seq) => sensitive.has(seq))) {
      if (
        event.type === "user/message" &&
        event.data.source.kind === "gea-retired-recall" &&
        event.data.content.length === 0 &&
        event.surfaceOp !== "append" &&
        event.surfaceOp.startSeq === event.surfaceOp.endSeq &&
        injections.has(event.surfaceOp.startSeq)
      )
        continue;
      const origin = events[event.sourceEventSeqs[0]];
      if (
        event.type !== "user/message" ||
        event.surfaceOp === "append" ||
        event.sourceEventSeqs.length !== 1 ||
        origin?.type !== "user/message" ||
        event.surfaceOp.startSeq !== origin.seq ||
        event.surfaceOp.endSeq !== origin.seq ||
        !isDeepStrictEqual(event.data, origin.data)
      )
        throw memorySessionError("MEMORY_SESSION_UNVERIFIED");
    }
    if (event.type !== "user/message") continue;
    const kind = memoryMessage(event.data);
    if (!kind) continue;
    injections.add(event.seq);
    const source = event.data.source;
    if (kind === "status" && "generationAdmitted" in source && source.generationAdmitted === false)
      continue;
    sensitive.add(event.seq);
  }
  return injections;
}

export async function retirePreviousRecall(session: Session, signal: AbortSignal) {
  const events = await session.readEvents();
  const injections = verifyRecallHistory(events);
  signal.throwIfAborted();
  const originalNodes = [...session.surface.nodes];
  for (const seq of originalNodes) {
    if (!injections.has(seq)) continue;
    session.append(
      "user/message",
      createUserMessage({ content: [], source: { kind: "gea-retired-recall" } }),
      { surfaceOp: { op: "replace", startSeq: seq, endSeq: seq }, sourceEventSeqs: [seq] },
    );
  }
}
