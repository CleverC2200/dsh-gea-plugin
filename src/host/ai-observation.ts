import { createHash, randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import type { AnswerVisibility } from "../shared/ai-answer-visibility.ts";
import type { Context } from "@deepseek-ai/cordis";
import type { SessionEvent } from "@deepseek-ai/dsh-session/types";
import {
  readNativeAnswerFeedback,
  type AiAnswerFeedback,
  type AnswerFeedbackScope,
} from "./ai-answer-feedback.ts";

const endpoint = "/ai/ops/self/conversations";
const limit = 128;
const preDispatchInputLimit = 4;
const maxTextBytes = 65_536;
const policyLifetimeMs = 5 * 60_000;
const policyRetryMs = 30_000;

export type ObservationScope = {
  signal: AbortSignal;
  request(path: string, signal: AbortSignal, body?: string): Promise<Response>;
  redact(text: string): string;
  feedback?: AnswerFeedbackScope;
};

type Policy = {
  enabled: boolean;
  contentEnabled: boolean;
  executionReceiptsEnabled: boolean;
  maxTextBytes: number;
};
type ObservationContext = {
  source: "GEA_DSH";
  conversation_id: string;
  turn_id: string;
  execution_id: string;
};
type Message = { messageId: string; text?: string };
type Submission = Message & { submittedAt: number };
type Terminal = "SUCCEEDED" | "FAILED" | "CANCELLED" | "REJECTED" | "UNKNOWN";
type ToolTerminal = "SUCCEEDED" | "FAILED" | "CANCELLED";
type Event =
  | { type: "USER_INPUT" | "SESSION_OUTPUT"; messageId: string; text?: string }
  | { type: "FINAL_OUTPUT"; messageId: string }
  | {
      type: "TOOL_STEP";
      stepId: string;
      stepName: string;
      status: "STARTED" | ToolTerminal;
      durationMs?: number;
    }
  | { type: "EXECUTION_END"; status: Terminal; durationMs?: number };
type Receipt = {
  context: ObservationContext;
  agentCode?: string;
  submittedAt?: number;
  sequence: number;
  firstVisibleAt?: number;
  finalVisibleAt?: number;
  finalMessage?: string;
};
type ClosedReceipt = Receipt & { status: Terminal; expires: number };
type Turn = Receipt & {
  startedAt: number;
  startSeq: number;
  turn: number;
  policy: Policy;
  submissions: Submission[];
  modelSecret?: string;
  requestSignal?: AbortSignal;
  gatewayUnlinked?: boolean;
  toolCalls: Set<string>;
};
type AnswerSource = { conversation_id: string; eventId: string; messageId: string };
type Job = { kind: "events" | "execution-receipts"; body: object; answer?: AnswerSource };
type Epoch = {
  scope: ObservationScope;
  lifetime: AbortController;
  signal: AbortSignal;
  policy?: Policy;
  initialPolicy?: { events: (() => void)[]; answers: Set<string> };
  refreshAt: number;
  pending: Map<string, Submission>;
  turns: Map<string, Turn>;
  closed: Map<string, ClosedReceipt>;
  jobs: Job[];
  draining: boolean;
};

function receiptKey(sessionId: string, turn: number, startSeq: number, startedAt: number) {
  return key(sessionId, [turn, startSeq, startedAt].join(":"));
}

function timestamp(value: number | undefined): value is number {
  return (
    value !== undefined &&
    Number.isSafeInteger(value) &&
    value >= 1_000_000_000_000 &&
    value <= Date.now() + 300_000
  );
}

function elapsed(start: number, end: number): number | undefined {
  const duration = end - start;
  return Number.isSafeInteger(start) &&
    start > 0 &&
    Number.isSafeInteger(end) &&
    duration >= 0 &&
    duration <= 86_400_000
    ? duration
    : undefined;
}

function wireId(value: string): string {
  return /^[A-Za-z0-9._:@-]{1,128}$/.test(value)
    ? value
    : "dsh:" + createHash("sha256").update(value).digest("hex");
}

function key(sessionId: string, messageId: string): string {
  return sessionId + "\0" + messageId;
}

type AssistantEvent = Extract<SessionEvent, { type: "assistant/message" }>;

function isPublicAnswer(event: AssistantEvent): boolean {
  const { message } = event.data;
  return (
    event.surfaceOp === "append" &&
    message.source.provider === "gea-analysis" &&
    message.content.some(
      (block) => (block.type === "text" && block.text.trim()) || block.type === "image",
    )
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function envelope(value: unknown): Record<string, unknown> {
  return isRecord(value) && value.success === true && isRecord(value.result) ? value.result : {};
}

function readPolicy(value: unknown): Policy | undefined {
  const result = envelope(value);
  const {
    enabled,
    contentEnabled = false,
    executionReceiptsEnabled,
    maxTextBytes: bytes = 0,
  } = result;
  if (
    typeof enabled !== "boolean" ||
    typeof contentEnabled !== "boolean" ||
    typeof executionReceiptsEnabled !== "boolean" ||
    typeof bytes !== "number" ||
    !Number.isSafeInteger(bytes) ||
    bytes < 0
  )
    return undefined;
  return {
    enabled,
    contentEnabled,
    executionReceiptsEnabled,
    maxTextBytes: Math.min(bytes, maxTextBytes),
  };
}

export function redactObservationText(text: string, ...secrets: string[]): string {
  let redacted = text;
  for (const secret of secrets) {
    if (secret) redacted = redacted.replaceAll(secret, "[已脱敏]");
  }
  return redacted
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, "Bearer [已脱敏]")
    .replace(
      /((?:client[_-]?secret|(?:access|refresh)[_-]?token|delegation[_-]?token|api[_-]?key|x-access-token|password|secret|密码|令牌)["']?\s*[:=：]\s*)("[^"\r\n]*"|'[^'\r\n]*'|[^&\s,;]+)/gi,
      "$1[已脱敏]",
    )
    .replace(/\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi, "[已脱敏]")
    .replace(/\b(?:1[3-9]\d{9}|\d{17}[0-9X])\b/gi, "[已脱敏]");
}

function publicText(
  policy: Policy,
  scope: ObservationScope,
  secret: string | undefined,
  blocks: readonly { type: string; text?: string }[],
): string | undefined {
  if (!policy.contentEnabled) return;
  const parts: string[] = [];
  let bytes = 0;
  for (const block of blocks) {
    if (block.type !== "text" || block.text === undefined) continue;
    bytes += Buffer.byteLength(block.text);
    if (bytes > policy.maxTextBytes) return;
    parts.push(block.text);
  }
  const text = scope.redact(parts.join(""));
  const result = secret ? text.replaceAll(secret, "[已脱敏]") : text;
  return result.trim() && Buffer.byteLength(result) <= policy.maxTextBytes ? result : undefined;
}

function terminal(reason: string): Terminal {
  switch (reason) {
    case "completed":
      return "SUCCEEDED";
    case "aborted":
      return "CANCELLED";
    case "blocked":
      return "REJECTED";
    case "error":
    case "max-tokens":
      return "FAILED";
    default:
      return "UNKNOWN";
  }
}

export class AiObservation {
  private disposed = false;
  private epoch?: Epoch;
  private dropped = 0;

  private readonly reportDropped: (count: number) => void;
  private readonly feedback?: AiAnswerFeedback;

  constructor(reportDropped: (count: number) => void, feedback?: AiAnswerFeedback) {
    this.reportDropped = reportDropped;
    this.feedback = feedback;
  }

  setScope(scope: ObservationScope | undefined): void {
    if (this.disposed || this.epoch?.scope.signal === scope?.signal) return;
    this.clearEpoch();
    if (!scope || scope.signal.aborted) return;
    const lifetime = new AbortController();
    const epoch: Epoch = {
      scope,
      lifetime,
      signal: AbortSignal.any([scope.signal, lifetime.signal]),
      initialPolicy: { events: [], answers: new Set() },
      refreshAt: 0,
      pending: new Map(),
      turns: new Map(),
      closed: new Map(),
      jobs: [],
      draining: false,
    };
    this.epoch = epoch;
    this.feedback?.setScope(scope.feedback && { ...scope.feedback, signal: epoch.signal });
    this.refreshPolicy(epoch);
  }

  dispose(): void {
    this.disposed = true;
    this.clearEpoch();
  }

  private clearEpoch(): void {
    const epoch = this.epoch;
    this.epoch = undefined;
    if (!epoch) return;
    epoch.lifetime.abort();
    epoch.initialPolicy = undefined;
    this.feedback?.setScope(undefined);
    epoch.pending.clear();
    epoch.turns.clear();
    epoch.closed.clear();
    epoch.jobs.length = 0;
  }

  private refreshPolicy(epoch: Epoch): void {
    const now = Date.now();
    if (epoch.signal.aborted || now < epoch.refreshAt) return;
    epoch.refreshAt = Number.POSITIVE_INFINITY;
    setImmediate(async () => {
      if (epoch.signal.aborted) return;
      const previous = epoch.policy;
      try {
        const response = await epoch.scope.request(endpoint + "/capture-policy", epoch.signal);
        if (response.status === 200) epoch.policy = readPolicy(await response.json());
        else {
          await response.body?.cancel();
          epoch.policy = undefined;
        }
      } catch {
        epoch.policy = undefined;
      }
      const initial = epoch.initialPolicy;
      epoch.initialPolicy = undefined;
      if (epoch.signal.aborted) return;
      epoch.refreshAt = Date.now() + (epoch.policy ? policyLifetimeMs : policyRetryMs);
      if (
        !epoch.policy?.enabled ||
        (previous?.contentEnabled &&
          (!epoch.policy.contentEnabled || epoch.policy.maxTextBytes < previous.maxTextBytes))
      ) {
        epoch.pending.clear();
        epoch.turns.clear();
        epoch.closed.clear();
        epoch.jobs.length = 0;
      } else if (previous?.executionReceiptsEnabled && !epoch.policy.executionReceiptsEnabled) {
        epoch.closed.clear();
        epoch.jobs = epoch.jobs.filter((job) => job.kind === "events");
        for (const turn of epoch.turns.values()) {
          turn.policy = { ...turn.policy, executionReceiptsEnabled: false };
          turn.firstVisibleAt = undefined;
          turn.finalVisibleAt = undefined;
        }
      }
      if (epoch.policy?.enabled) {
        for (const replay of initial?.events ?? []) replay();
      }
    });
  }

  private deferUntilInitialPolicy(epoch: Epoch, replay: () => void, answer?: string): void {
    const initial = epoch.initialPolicy;
    if (!initial) return;
    if (initial.events.length >= limit) {
      epoch.initialPolicy = undefined;
      this.drop();
      return;
    }
    initial.events.push(replay);
    if (answer !== undefined) initial.answers.add(answer);
  }

  sessionEvent(sessionId: string, event: SessionEvent): void {
    const epoch = this.epoch;
    if (!epoch || epoch.signal.aborted) return;
    if (epoch.initialPolicy) {
      switch (event.type) {
        case "agent/inbox/spliced":
          if (!event.data.inserted.some((message) => message.source.kind === "user")) return;
          break;
        case "assistant/message":
          if (!isPublicAnswer(event)) return;
          break;
        case "turn/start":
        case "turn/end":
        case "step/start":
        case "tool/call":
          break;
        default:
          return;
      }
      this.deferUntilInitialPolicy(
        epoch,
        () => this.sessionEvent(sessionId, event),
        event.type === "assistant/message" ? key(sessionId, event.data.message.id) : undefined,
      );
      return;
    }
    if (event.type === "agent/inbox/spliced" && event.data.inserted.length > 0) {
      this.refreshPolicy(epoch);
      const policy = epoch.policy;
      if (!policy?.enabled) return;
      for (const message of event.data.inserted) {
        if (message.source.kind !== "user") continue;
        const id = key(sessionId, message.id);
        if (epoch.pending.has(id)) continue;
        if (epoch.pending.size >= limit) {
          this.drop();
          continue;
        }
        epoch.pending.set(id, {
          messageId: wireId(message.id),
          submittedAt: event.time,
          text: publicText(policy, epoch.scope, undefined, message.content),
        });
      }
      return;
    }
    if (event.type === "turn/start" && epoch.policy?.enabled && epoch.turns.size < limit) {
      epoch.turns.set(sessionId, {
        turn: event.data.turn,
        startSeq: event.seq,
        startedAt: event.time,
        context: {
          source: "GEA_DSH",
          conversation_id: wireId(sessionId),
          turn_id: String(event.data.turn),
          execution_id: randomUUID(),
        },
        policy: epoch.policy,
        submissions: [],
        toolCalls: new Set(),
        sequence: 0,
      });
      return;
    }
    const turn = epoch.turns.get(sessionId);
    if (!turn) return;
    if (event.type === "turn/end" && event.data.turn === turn.turn) {
      epoch.turns.delete(sessionId);
      if (!turn.agentCode) return;
      const status = terminal(event.data.reason.kind);
      if (status === "SUCCEEDED" && turn.finalMessage)
        this.event(epoch, turn, { type: "FINAL_OUTPUT", messageId: turn.finalMessage });
      this.event(epoch, turn, {
        type: "EXECUTION_END",
        status,
        durationMs: status === "UNKNOWN" ? undefined : elapsed(turn.startedAt, event.time),
      });
      this.retainReceipt(epoch, sessionId, turn, status);
      this.receipt(epoch, turn, status);
      return;
    }
    if (!turn.agentCode) return;
    if (event.type === "tool/call" && event.data.turn === turn.turn && turn.toolCalls.size < limit)
      turn.toolCalls.add(event.data.callId);
    if (event.type === "step/start" && event.data.turn === turn.turn) {
      turn.finalMessage = undefined;
      turn.finalVisibleAt = undefined;
      turn.toolCalls.clear();
    }
    if (event.type !== "assistant/message" || event.data.turn !== turn.turn) return;
    const { message, interrupted } = event.data;
    if (!isPublicAnswer(event)) return;
    const messageId = wireId(message.id);
    this.event(epoch, turn, {
      type: "SESSION_OUTPUT",
      messageId,
      text: publicText(turn.policy, epoch.scope, turn.modelSecret, message.content),
    });
    if (!interrupted && !message.content.some((block) => block.type === "tool-call")) {
      if (turn.finalMessage !== messageId) turn.finalVisibleAt = undefined;
      turn.finalMessage = messageId;
    }
  }

  claim(sessionId: string, turnNumber: number, messageId: string): void {
    const epoch = this.epoch;
    if (!epoch || epoch.signal.aborted) return;
    if (epoch.initialPolicy) {
      this.deferUntilInitialPolicy(epoch, () => this.claim(sessionId, turnNumber, messageId));
      return;
    }
    const id = key(sessionId, messageId);
    const submission = epoch.pending.get(id);
    epoch.pending.delete(id);
    const turn = epoch.turns.get(sessionId);
    if (!turn || turn.turn !== turnNumber || !submission) return;
    turn.submittedAt ??= submission.submittedAt;
    if (turn.agentCode) this.userInput(epoch, turn, submission);
    else if (turn.submissions.length < preDispatchInputLimit) turn.submissions.push(submission);
    else this.drop();
  }

  discard(sessionId: string, messageId: string): void {
    const epoch = this.epoch;
    if (epoch?.initialPolicy && !epoch.signal.aborted) {
      this.deferUntilInitialPolicy(epoch, () => this.discard(sessionId, messageId));
      return;
    }
    epoch?.pending.delete(key(sessionId, messageId));
  }

  closeSession(sessionId: string): void {
    const epoch = this.epoch;
    if (!epoch) return;
    if (epoch.initialPolicy && !epoch.signal.aborted) {
      this.deferUntilInitialPolicy(epoch, () => this.closeSession(sessionId));
      return;
    }
    epoch.turns.delete(sessionId);
    for (const id of epoch.closed.keys())
      if (id.startsWith(sessionId + "\0")) epoch.closed.delete(id);
    for (const id of epoch.pending.keys()) {
      if (id.startsWith(sessionId + "\0")) epoch.pending.delete(id);
    }
  }

  bindRequest(sessionId: string, turnNumber: number, signal: AbortSignal): void {
    const epoch = this.epoch;
    if (epoch?.initialPolicy && !epoch.signal.aborted) {
      this.deferUntilInitialPolicy(epoch, () => this.bindRequest(sessionId, turnNumber, signal));
      return;
    }
    const turn = epoch?.turns.get(sessionId);
    if (turn?.turn === turnNumber) turn.requestSignal = signal;
  }

  modelRequest(
    sessionId: string,
    signal: AbortSignal,
    agentCode: string,
    secret: string,
  ): ObservationContext | undefined {
    const epoch = this.epoch;
    if (
      !epoch ||
      epoch.signal.aborted ||
      signal.aborted ||
      !/^[A-Za-z0-9._:@-]{1,128}$/.test(agentCode)
    )
      return;
    if (epoch.initialPolicy) {
      this.deferUntilInitialPolicy(epoch, () =>
        this.recordModelRequest(epoch, sessionId, signal, agentCode, secret, true),
      );
      return;
    }
    return this.recordModelRequest(epoch, sessionId, signal, agentCode, secret, false);
  }

  private recordModelRequest(
    epoch: Epoch,
    sessionId: string,
    signal: AbortSignal,
    agentCode: string,
    secret: string,
    gatewayUnlinked: boolean,
  ): ObservationContext | undefined {
    const turn = epoch.turns.get(sessionId);
    if (!turn || turn.submittedAt === undefined || turn.requestSignal !== signal) return;
    if (turn.agentCode && turn.agentCode !== agentCode) {
      this.closeTurn(epoch, sessionId, turn);
      return;
    }
    turn.modelSecret = secret;
    if (!turn.agentCode) {
      turn.agentCode = agentCode;
      turn.gatewayUnlinked = gatewayUnlinked;
      this.receipt(epoch, turn);
      for (const submission of turn.submissions) this.userInput(epoch, turn, submission);
      turn.submissions.length = 0;
    }
    return turn.gatewayUnlinked ? undefined : turn.context;
  }

  private closeTurn(epoch: Epoch, sessionId: string, turn: Turn): void {
    epoch.turns.delete(sessionId);
    this.event(epoch, turn, { type: "EXECUTION_END", status: "UNKNOWN" });
    this.receipt(epoch, turn, "UNKNOWN");
  }

  startTool(
    sessionId: string,
    callId: string,
    stepName: string,
  ): ((status: ToolTerminal) => void) | undefined {
    const epoch = this.epoch;
    const turn = epoch?.turns.get(sessionId);
    if (
      !epoch ||
      !turn?.agentCode ||
      epoch.signal.aborted ||
      !turn.toolCalls.delete(callId) ||
      !/^[A-Za-z0-9._:@-]{1,128}$/.test(stepName)
    )
      return;
    const step = { type: "TOOL_STEP", stepId: randomUUID(), stepName } as const;
    const started = performance.now();
    this.event(epoch, turn, { ...step, status: "STARTED" });
    return (status) => {
      if (epoch.turns.get(sessionId) !== turn || epoch.signal.aborted) return;
      const durationMs = Math.round(performance.now() - started);
      this.event(epoch, turn, {
        ...step,
        status,
        ...(durationMs <= 86_400_000 && { durationMs }),
      });
    };
  }

  private userInput(epoch: Epoch, turn: Turn, submission: Submission): void {
    const secret = turn.modelSecret;
    const safe =
      secret && submission.text ? submission.text.replaceAll(secret, "[已脱敏]") : submission.text;
    this.event(epoch, turn, {
      type: "USER_INPUT",
      messageId: submission.messageId,
      text: safe && Buffer.byteLength(safe) <= turn.policy.maxTextBytes ? safe : undefined,
    });
  }

  private event(epoch: Epoch, turn: Turn, event: Event): void {
    const sequence = ++turn.sequence;
    const eventId = turn.context.execution_id + "." + sequence;
    this.enqueue(
      epoch,
      "events",
      {
        context: turn.context,
        agentCode: turn.agentCode,
        eventId,
        sequence,
        revision: 0,
        ...event,
      },
      event.type === "SESSION_OUTPUT" && epoch.scope.feedback && this.feedback
        ? { conversation_id: turn.context.conversation_id, eventId, messageId: event.messageId }
        : undefined,
    );
  }

  private retainReceipt(epoch: Epoch, sessionId: string, turn: Turn, status: Terminal) {
    if (
      !turn.policy.executionReceiptsEnabled ||
      !epoch.policy?.executionReceiptsEnabled ||
      !timestamp(turn.submittedAt) ||
      !Number.isSafeInteger(turn.startSeq)
    )
      return;
    const finalMessage = status === "SUCCEEDED" ? turn.finalMessage : undefined;
    if (turn.firstVisibleAt !== undefined && (!finalMessage || turn.finalVisibleAt !== undefined))
      return;
    if (epoch.closed.size >= limit) {
      const oldest = epoch.closed.keys().next();
      if (!oldest.done) epoch.closed.delete(oldest.value);
    }
    epoch.closed.set(receiptKey(sessionId, turn.turn, turn.startSeq, turn.startedAt), {
      context: turn.context,
      agentCode: turn.agentCode,
      submittedAt: turn.submittedAt,
      sequence: turn.sequence,
      firstVisibleAt: turn.firstVisibleAt,
      finalMessage,
      finalVisibleAt: finalMessage ? turn.finalVisibleAt : undefined,
      status,
      expires: performance.now() + policyLifetimeMs,
    });
  }

  visible(value: AnswerVisibility): void {
    const epoch = this.epoch;
    if (!epoch || epoch.signal.aborted) return;
    if (epoch.initialPolicy) {
      this.deferUntilInitialPolicy(epoch, () => this.visible(value));
      return;
    }
    if (!epoch.policy?.enabled || !epoch.policy.executionReceiptsEnabled) return;
    const { sessionId, turn, startSeq, startedAt, firstVisibleAt, finalVisibleAt, messageId } =
      value;
    const active = epoch.turns.get(sessionId);
    const id = receiptKey(sessionId, turn, startSeq, startedAt);
    const closed = epoch.closed.get(id);
    if (closed && performance.now() > closed.expires) {
      epoch.closed.delete(id);
      return;
    }
    const receipt =
      closed ??
      (active?.turn === turn && active.startSeq === startSeq && active.startedAt === startedAt
        ? active
        : undefined);
    if (
      !receipt?.agentCode ||
      !timestamp(receipt.submittedAt) ||
      ("policy" in receipt && !receipt.policy.executionReceiptsEnabled)
    )
      return;
    const earliest = Math.max(receipt.submittedAt, startedAt);
    let changed = false;
    if (
      receipt.firstVisibleAt === undefined &&
      timestamp(firstVisibleAt) &&
      firstVisibleAt >= earliest &&
      (receipt.finalVisibleAt === undefined || firstVisibleAt <= receipt.finalVisibleAt)
    ) {
      receipt.firstVisibleAt = firstVisibleAt;
      changed = true;
    }
    if (
      receipt.finalVisibleAt === undefined &&
      (!closed || closed.status === "SUCCEEDED") &&
      messageId &&
      wireId(messageId) === receipt.finalMessage &&
      timestamp(finalVisibleAt) &&
      finalVisibleAt >= (receipt.firstVisibleAt ?? earliest)
    ) {
      receipt.finalVisibleAt = finalVisibleAt;
      changed = true;
    }
    if (changed && closed) {
      this.receipt(epoch, closed, closed.status);
      if (
        closed.firstVisibleAt !== undefined &&
        (!closed.finalMessage || closed.finalVisibleAt !== undefined)
      )
        epoch.closed.delete(id);
    }
  }

  private receipt(epoch: Epoch, turn: Turn | ClosedReceipt, status?: Terminal): void {
    if (
      !epoch.policy?.executionReceiptsEnabled ||
      ("policy" in turn && !turn.policy.executionReceiptsEnabled) ||
      !timestamp(turn.submittedAt)
    )
      return;
    this.enqueue(epoch, "execution-receipts", {
      context: turn.context,
      agentCode: turn.agentCode,
      submittedAt: turn.submittedAt,
      firstVisibleAt: turn.firstVisibleAt,
      finalVisibleAt: status === "SUCCEEDED" ? turn.finalVisibleAt : undefined,
      ...(status && { expectedLastSequence: turn.sequence, terminalState: status }),
    });
  }

  private enqueue(epoch: Epoch, kind: Job["kind"], body: object, answer?: AnswerSource): void {
    if (epoch.signal.aborted) return;
    if (epoch.jobs.length >= limit) {
      this.drop();
      return;
    }
    if (answer) {
      const { messageId, ...locator } = answer;
      this.feedback?.track(locator, messageId);
    }
    epoch.jobs.push({ kind, body, answer });
    if (epoch.draining) return;
    epoch.draining = true;
    setImmediate(() => void this.drain(epoch));
  }

  private async drain(epoch: Epoch): Promise<void> {
    try {
      let job: Job | undefined;
      while (!epoch.signal.aborted && (job = epoch.jobs.shift())) {
        const result = await this.send(epoch, job).catch(() => false);
        if (!result && !epoch.signal.aborted) this.drop();
      }
    } finally {
      epoch.draining = false;
    }
  }

  private async send(epoch: Epoch, job: Job): Promise<boolean> {
    const body = JSON.stringify(job.body);
    for (const wait of [0, 250, 1000]) {
      if (wait) await delay(wait, undefined, { signal: epoch.signal, ref: false });
      if (
        epoch.signal.aborted ||
        !epoch.policy?.enabled ||
        (job.kind === "execution-receipts" && !epoch.policy.executionReceiptsEnabled)
      )
        return false;
      const response = await epoch.scope
        .request(endpoint + "/" + job.kind, epoch.signal, body)
        .catch(() => undefined);
      if (!response) continue;
      if (response.ok) {
        const result = envelope(await response.json().catch(() => undefined));
        if (job.kind === "execution-receipts")
          return response.status === 200 && result.recorded === true;
        if (response.status !== 202 || result.durability !== "VOLATILE") return false;
        if (result.accepted === true) {
          if (job.answer && !epoch.signal.aborted) {
            const { messageId, ...locator } = job.answer;
            this.feedback?.receipt(locator, messageId, result.answerReceipt);
          }
          return true;
        }
        if (result.accepted !== false) return false;
        continue;
      }
      await response.body?.cancel();
      if (response.status !== 408 && response.status !== 429 && response.status < 500) return false;
    }
    return false;
  }

  private drop(): void {
    this.dropped += 1;
    if (this.dropped !== 1) return;
    setImmediate(() => {
      const count = this.dropped;
      this.dropped = 0;
      if (!this.disposed) this.reportDropped(count);
    });
  }

  nativeFeedback(sessionId: string, event: SessionEvent): void {
    if (!this.feedback || !event.type.startsWith("feedback/message-")) return;
    const feedback = readNativeAnswerFeedback(event);
    if (feedback?.sessionId !== sessionId) return;
    const epoch = this.epoch;
    if (
      epoch?.initialPolicy?.answers.has(key(sessionId, feedback.messageId)) &&
      !epoch.signal.aborted
    ) {
      this.deferUntilInitialPolicy(epoch, () => this.nativeFeedback(sessionId, event));
      return;
    }
    this.feedback.rate(
      wireId(sessionId),
      wireId(feedback.messageId),
      feedback.rating,
      { sessionId, messageId: feedback.messageId },
      feedback.suggestion,
    );
  }

  retryFeedback(sessionId: string, messageId: string): boolean {
    return (
      this.feedback?.retry(sessionId, messageId, wireId(sessionId), wireId(messageId)) ?? false
    );
  }
}

declare module "@deepseek-ai/cordis" {
  interface Events {
    "feedback/committed"(inspection: {
      meta: { id: string };
      events: readonly SessionEvent[];
    }): void;
  }
}

export function observeConversationEvents(ctx: Context, observation: AiObservation): () => void {
  const off = [
    ctx.on("session/event", (session, event) => {
      if (session.header.origin === "subagent") return;
      if (event.type.startsWith("feedback/message-")) observation.nativeFeedback(session.id, event);
      else observation.sessionEvent(session.id, event);
    }),
    ctx.on("feedback/committed", ({ meta, events }) => {
      const event = events.at(-1);
      if (event) observation.nativeFeedback(meta.id, event);
    }),
    ctx.on("session/disposed", (session) => observation.closeSession(session.id)),
    ctx.on("agent/inbox/claimed", ({ agent, message, turn }) => {
      if (message.source.kind === "user") observation.claim(agent.id, turn, message.id);
    }),
    ctx.on("agent/inbox/discarded", ({ agent, message }) =>
      observation.discard(agent.id, message.id),
    ),
    ctx.on("agent/request", ({ agent, turn, signal }, next) => {
      observation.bindRequest(agent.id, turn, signal);
      return next();
    }),
    ctx.on("tools/execute", async (execution, next) => {
      const done = execution.agent
        ? observation.startTool(execution.agent.id, execution.callId, execution.name)
        : undefined;
      if (!done) return next();
      const failure = () => (execution.signal.aborted ? "CANCELLED" : "FAILED");
      try {
        const result = await next();
        done(result.isError ? failure() : "SUCCEEDED");
        return result;
      } catch (error) {
        done(failure());
        throw error;
      }
    }),
  ];
  return () => {
    for (const stop of off) stop();
    observation.dispose();
  };
}
