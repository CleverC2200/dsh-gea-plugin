import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { writeFileAtomic } from "@deepseek-ai/dsh-atomic-write";
import { z } from "zod";
import type {
  AnswerFeedbackAddress,
  AnswerFeedbackSnapshot,
  AnswerFeedbackStatus,
} from "../shared/ai-answer-feedback-status.ts";

const endpoint = "/ai/ops/self/feedback/answers";
const limit = 128;
const receiptLifetimeMs = 60_000;
const maxSuggestionLength = 1000;
const wireId = z.string().regex(/^[A-Za-z0-9._:@-]{1,128}$/);
const locatorSchema = z.object({ conversation_id: wireId, eventId: wireId });
const answerRowId = z.string().regex(/^[a-f0-9]{64}$/);
const ratingSchema = z.enum(["HELPFUL", "UNHELPFUL"]).nullable();
const resolvedSchema = z.object({
  success: z.literal(true),
  result: z.object({ state: z.literal("RESOLVED"), answerEventId: answerRowId }),
});
const waitingSchema = z.object({
  success: z.literal(true),
  result: z.object({ state: z.literal("AWAITING_PERSISTENCE") }),
});
const ratingReplySchema = z.object({
  success: z.literal(true),
  result: z.object({ rating: ratingSchema }),
});
const writeReplySchema = z.object({ success: z.literal(true) });
const issueReplySchema = z.object({
  success: z.literal(true),
  result: z.object({ id: wireId }),
});
const answerFeedbackListSchema = z.object({
  success: z.literal(true),
  result: z.object({
    records: z.array(z.object({ id: wireId, kind: z.string(), note: z.string().nullish() })),
  }),
});
const nativeFeedbackSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("feedback/message-put"),
    data: z.object({
      sessionId: z.string(),
      item: z.object({
        messageId: z.string(),
        rating: z.enum(["positive", "negative"]),
        note: z.string().optional(),
        version: z.string().min(1).max(128).optional(),
      }),
    }),
  }),
  z.object({
    type: z.literal("feedback/message-delete"),
    data: z.object({ sessionId: z.string(), messageId: z.string() }),
  }),
]);

type Locator = z.infer<typeof locatorSchema>;
type Rating = z.infer<typeof ratingSchema>;
type Receipt = { value: string; expiresAt: number };
type Binding = { locator: Locator; registeredAt: number; receipt?: Receipt };
type Suggestion = { note: string; version: string };
type PendingSuggestion = { note: string; previousIds?: Set<string>; blocked?: true };
type Change = { rating: Rating; suggestion?: Suggestion };
type Job = { rating?: Rating; suggestions: Map<string, PendingSuggestion> };
type Sync = AnswerFeedbackAddress & { status: AnswerFeedbackStatus; job: Job };
type SyncFailure = Exclude<AnswerFeedbackStatus, "pending">;
type FeedbackSession = {
  scope: AnswerFeedbackScope;
  bindings: Map<string, Binding>;
  jobs: Map<string, Job>;
  sync: Map<string, Sync>;
  issueReceipts: Map<string, string>;
};

class FeedbackSyncBlocked extends Error {}

export type AnswerFeedbackScope = {
  owner: string;
  signal: AbortSignal;
  request(
    path: string,
    method: "GET" | "POST" | "DELETE",
    signal: AbortSignal,
    body?: string,
  ): Promise<Response>;
};

export function readNativeAnswerFeedback(value: unknown) {
  const parsed = nativeFeedbackSchema.safeParse(value);
  if (!parsed.success) return;
  const event = parsed.data;
  if (event.type === "feedback/message-delete")
    return { sessionId: event.data.sessionId, messageId: event.data.messageId, rating: null };
  const { messageId, rating, note, version } = event.data.item;
  return {
    sessionId: event.data.sessionId,
    messageId,
    rating: rating === "positive" ? ("HELPFUL" as const) : ("UNHELPFUL" as const),
    suggestion: rating === "negative" && note?.trim() && version ? { note, version } : undefined,
  };
}

export class AiAnswerFeedback {
  private current?: FeedbackSession;
  private revision = 0;
  private readonly listeners = new Set<() => void>();
  private readonly directory: string;
  private readonly reportFailure: (reason: string) => void;

  constructor(directory: string, reportFailure: (reason: string) => void) {
    this.directory = directory;
    this.reportFailure = reportFailure;
  }

  setScope(scope: AnswerFeedbackScope | undefined) {
    if (this.current?.scope.signal === scope?.signal) return;
    this.current = scope
      ? { scope, bindings: new Map(), jobs: new Map(), sync: new Map(), issueReceipts: new Map() }
      : undefined;
    this.changed();
  }

  async status(after: number, signal: AbortSignal): Promise<AnswerFeedbackSnapshot> {
    if (after === this.revision && !signal.aborted) {
      await new Promise<void>((resolve) => {
        const finish = () => {
          clearTimeout(timer);
          signal.removeEventListener("abort", finish);
          this.listeners.delete(finish);
          resolve();
        };
        const timer = setTimeout(finish, 8000);
        timer.unref();
        this.listeners.add(finish);
        signal.addEventListener("abort", finish, { once: true });
      });
    }
    return {
      revision: this.revision,
      entries: Array.from(
        this.current?.sync.values() ?? [],
        ({ sessionId, messageId, status }) => ({
          sessionId,
          messageId,
          status,
        }),
      ),
    };
  }

  retry(sessionId: string, messageId: string, conversationId: string, wireMessageId: string) {
    const current = this.current;
    if (!current || current.scope.signal.aborted || current.jobs.size >= limit) return false;
    const pending = current.sync.get(this.path(current.scope, conversationId, wireMessageId));
    if (pending?.status !== "failed") return false;
    this.queue(conversationId, wireMessageId, { sessionId, messageId });
    return true;
  }

  private changed() {
    this.revision++;
    for (const listener of this.listeners) listener();
  }

  private path(scope: AnswerFeedbackScope, conversationId: string, messageId: string) {
    const digest = createHash("sha256")
      .update(JSON.stringify([scope.owner, conversationId, messageId]))
      .digest("hex");
    return join(this.directory, digest + ".json");
  }

  track(locator: Locator, messageId: string) {
    const current = this.current;
    if (!current || current.scope.signal.aborted) return;
    const pathname = this.path(current.scope, locator.conversation_id, messageId);
    if (current.bindings.has(pathname)) return;
    current.bindings.set(pathname, { locator, registeredAt: Date.now() });
    if (current.bindings.size > limit) {
      const oldest = current.bindings.keys().next().value;
      if (oldest !== undefined) current.bindings.delete(oldest);
    }
    setImmediate(() => {
      if (current.scope.signal.aborted) return;
      void writeFileAtomic(pathname, JSON.stringify(locator), {
        mode: 0o600,
        dirMode: 0o700,
      }).catch(() => this.failed(current.scope, "BINDING_WRITE_FAILED"));
    });
  }

  receipt(locator: Locator, messageId: string, value: unknown) {
    const current = this.current;
    if (
      !current ||
      current.scope.signal.aborted ||
      typeof value !== "string" ||
      !value ||
      value.length > 2048
    )
      return;
    const binding = current.bindings.get(
      this.path(current.scope, locator.conversation_id, messageId),
    );
    if (binding?.locator.eventId === locator.eventId) {
      binding.receipt = { value, expiresAt: Date.now() + receiptLifetimeMs };
    }
  }

  rate(
    conversationId: string,
    messageId: string,
    rating: Rating,
    address: AnswerFeedbackAddress,
    suggestion?: Suggestion,
  ) {
    this.queue(conversationId, messageId, address, { rating, suggestion });
  }

  private queue(
    conversationId: string,
    messageId: string,
    address: AnswerFeedbackAddress,
    change?: Change,
  ) {
    const current = this.current;
    if (!current || current.scope.signal.aborted) return;
    const pathname = this.path(current.scope, conversationId, messageId);
    const active = current.jobs.get(pathname);
    const job: Job = active ?? current.sync.get(pathname)?.job ?? { suggestions: new Map() };
    if (change?.suggestion) {
      const { version, note } = change.suggestion;
      const issueKey = pathname + "\0" + version;
      if (job.suggestions.has(issueKey) || current.issueReceipts.has(issueKey)) return;
      if (job.suggestions.size >= limit) {
        this.failed(current.scope, "SUGGESTION_QUEUE_FULL");
        return;
      }
      job.suggestions.set(issueKey, { note });
    }
    if (change) job.rating = change.rating;
    if (active) return;
    const status = (value: AnswerFeedbackStatus) => {
      if (this.current !== current || current.scope.signal.aborted) return;
      if (current.sync.size >= limit && !current.sync.has(pathname)) {
        const oldest = current.sync.keys().next().value;
        if (oldest !== undefined) current.sync.delete(oldest);
      }
      current.sync.set(pathname, { ...address, job, status: value });
      this.changed();
    };
    if (current.jobs.size >= limit) {
      if (current.bindings.has(pathname)) status("failed");
      this.failed(current.scope, "QUEUE_FULL");
      return;
    }
    current.jobs.set(pathname, job);
    if (current.bindings.has(pathname) || current.sync.has(pathname)) status("pending");
    setImmediate(async () => {
      try {
        const { scope, bindings } = current;
        const live = bindings.get(pathname);
        const locator = live?.locator ?? (await this.readBinding(pathname));
        if (!locator || locator.conversation_id !== conversationId) {
          if (current.sync.delete(pathname) && this.current === current) this.changed();
          return;
        }
        status("pending");
        const answerId = await this.resolve(scope, locator, live);
        while (!scope.signal.aborted) {
          const rating = job.rating;
          job.rating = undefined;
          const ratingFailure = await this.syncRating(scope, answerId, rating);
          const suggestionFailure = await this.syncSuggestions(current, answerId, job);
          if (job.rating !== undefined) continue;
          if (ratingFailure) job.rating = rating;
          const failure =
            ratingFailure === "failed" || suggestionFailure === "failed"
              ? "failed"
              : (ratingFailure ?? suggestionFailure);
          if (failure) status(failure);
          else if (current.sync.delete(pathname) && this.current === current) this.changed();
          return;
        }
      } catch (error) {
        status(error instanceof FeedbackSyncBlocked ? "blocked" : "failed");
        this.failed(current.scope, "RESOLVE_OR_SYNC_FAILED");
      } finally {
        current.jobs.delete(pathname);
      }
    });
  }

  private async syncRating(
    scope: AnswerFeedbackScope,
    answerId: string,
    rating: Rating | undefined,
  ) {
    if (rating === undefined) return;
    try {
      if (await this.writeRating(scope, answerId, rating)) return;
    } catch (error) {
      if (error instanceof FeedbackSyncBlocked) return "blocked" as const;
    }
    this.failed(scope, "RATING_WRITE_FAILED");
    return "failed" as const;
  }

  private async syncSuggestions(current: FeedbackSession, answerId: string, job: Job) {
    let failure: SyncFailure | undefined;
    for (const [key, suggestion] of job.suggestions) {
      if (current.scope.signal.aborted) return;
      if (suggestion.blocked) {
        failure ??= "blocked";
        continue;
      }
      try {
        const id = await this.writeSuggestion(current.scope, answerId, suggestion);
        if (id) {
          current.issueReceipts.set(key, id);
          if (current.issueReceipts.size > limit) {
            const oldest = current.issueReceipts.keys().next().value;
            if (oldest !== undefined) current.issueReceipts.delete(oldest);
          }
          job.suggestions.delete(key);
          continue;
        }
      } catch (error) {
        if (error instanceof FeedbackSyncBlocked) {
          suggestion.blocked = true;
          failure ??= "blocked";
          this.failed(current.scope, "SUGGESTION_SYNC_BLOCKED");
          continue;
        }
      }
      this.failed(current.scope, "SUGGESTION_SYNC_UNCONFIRMED");
      failure = "failed";
    }
    return failure;
  }

  private async matchingIssues(scope: AnswerFeedbackScope, url: string, note: string) {
    const response = await scope.request(url + "?pageSize=10", "GET", scope.signal);
    if (response.status !== 200) {
      await response.body?.cancel();
      if ([400, 401, 403, 404, 409].includes(response.status)) throw new FeedbackSyncBlocked();
      return;
    }
    const list = answerFeedbackListSchema.safeParse(await response.json().catch(() => undefined));
    if (list.success)
      return list.data.result.records
        .filter((record) => record.kind === "ISSUE" && record.note === note)
        .map(({ id }) => id);
  }

  private async writeSuggestion(
    scope: AnswerFeedbackScope,
    answerId: string,
    suggestion: PendingSuggestion,
  ) {
    const { note } = suggestion;
    if (note.length > maxSuggestionLength && Array.from(note).length > maxSuggestionLength)
      throw new FeedbackSyncBlocked();
    const url = endpoint + "/" + answerId;
    if (!suggestion.previousIds) {
      const previous = await this.matchingIssues(scope, url, note);
      if (!previous) return;
      scope.signal.throwIfAborted();
      suggestion.previousIds = new Set(previous);
      const response = await scope
        .request(url, "POST", scope.signal, JSON.stringify({ kind: "ISSUE", note }))
        .catch(() => undefined);
      if (response?.status === 200) {
        const result = issueReplySchema.safeParse(await response.json().catch(() => undefined));
        if (result.success) return result.data.result.id;
      } else {
        await response?.body?.cancel();
        if (response?.status === 429) {
          suggestion.previousIds = undefined;
          return;
        }
        if (response && response.status >= 400 && response.status < 500 && response.status !== 408)
          throw new FeedbackSyncBlocked();
      }
    }
    scope.signal.throwIfAborted();
    const observed = await this.matchingIssues(scope, url, note);
    return observed?.find((id) => !suggestion.previousIds?.has(id));
  }

  private async readBinding(pathname: string) {
    try {
      return locatorSchema.parse(JSON.parse(await readFile(pathname, "utf8")));
    } catch (error) {
      if (error instanceof Error && "code" in error && error.code === "ENOENT") return;
      throw error;
    }
  }

  private async resolve(scope: AnswerFeedbackScope, locator: Locator, binding?: Binding) {
    for (let attempt = 0; attempt < 6; attempt++) {
      scope.signal.throwIfAborted();
      const now = Date.now();
      const receipt = binding?.receipt;
      const body = JSON.stringify({
        ...locator,
        ...(receipt &&
          now < receipt.expiresAt && {
            answerReceipt: receipt.value,
          }),
      });
      const response = await scope
        .request(endpoint + "/resolve", "POST", scope.signal, body)
        .catch(() => undefined);
      const payload: unknown = await response?.json().catch(() => undefined);
      const resolved = resolvedSchema.safeParse(payload);
      if (response?.status === 200 && resolved.success) return resolved.data.result.answerEventId;
      if (response && [400, 401, 403, 409].includes(response.status))
        throw new FeedbackSyncBlocked("GEA_ANSWER_CANNOT_RESOLVE");
      const pending = response?.status === 202 && waitingSchema.safeParse(payload).success;
      const recentlySubmitted = binding !== undefined && now - binding.registeredAt < 10_000;
      if (
        !(
          pending ||
          !response ||
          response.status === 503 ||
          (response.status === 404 && recentlySubmitted)
        )
      )
        break;
      const retryAfter = Math.max(1, Number(response?.headers.get("retry-after")) || 0);
      if (attempt < 5 && retryAfter < 60)
        await delay(retryAfter * 1000, undefined, { signal: scope.signal, ref: false });
      else break;
    }
    throw Error("GEA_ANSWER_NOT_RESOLVED");
  }

  private async writeRating(scope: AnswerFeedbackScope, answerId: string, rating: Rating) {
    const url = endpoint + "/" + answerId;
    for (const attempt of [0, 1]) {
      scope.signal.throwIfAborted();
      const response =
        rating === null
          ? await scope.request(url + "/rating", "DELETE", scope.signal).catch(() => undefined)
          : await scope
              .request(url, "POST", scope.signal, JSON.stringify({ kind: rating }))
              .catch(() => undefined);
      if (response?.status === 200) {
        const result = writeReplySchema.safeParse(await response.json().catch(() => undefined));
        if (result.success) return true;
      } else {
        await response?.body?.cancel();
      }
      if (response && [400, 401, 403, 409].includes(response.status))
        throw new FeedbackSyncBlocked("GEA_RATING_CANNOT_SYNC");
      if (
        response &&
        response.status >= 400 &&
        response.status < 500 &&
        response.status !== 408 &&
        response.status !== 429
      )
        return false;
      scope.signal.throwIfAborted();
      const read = await scope.request(url + "/rating", "GET", scope.signal).catch(() => undefined);
      const snapshot = ratingReplySchema.safeParse(await read?.json().catch(() => undefined));
      if (read?.status === 200 && snapshot.success) {
        if (snapshot.data.result.rating === rating) return true;
      } else return false;
      if (attempt === 0) await delay(250, undefined, { signal: scope.signal, ref: false });
    }
    return false;
  }

  private failed(scope: AnswerFeedbackScope, reason: string) {
    if (this.current?.scope === scope && !scope.signal.aborted) this.reportFailure(reason);
  }
}
