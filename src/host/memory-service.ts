import { isDeepStrictEqual } from "node:util";
import { isAgentLoopRequest, type GenerateOptions, type UserMessage } from "@deepseek-ai/dsh-llm";
import { verifySession } from "./memory-lineage.ts";
import { memoryMessage } from "./memory-context.ts";
import type { Context } from "@deepseek-ai/cordis";
import type {} from "@deepseek-ai/dsh-session-query";
import {
  memorySessionError,
  sameMemoryScope,
  type MemorySessionLedger,
} from "./memory-session-ledger.ts";
import { resolveMemoryGatewayUrl } from "../shared/memory-gateway.js";
import z from "@deepseek-ai/schemastery";
import type { Business } from "./business.ts";
import {
  memoryStateSchema,
  memoryProfileSchema,
  type MemoryProfileInput,
  memoryListSchema,
  memoryGetSchema,
  memoryOperationSchema,
  memoryRecallSchema,
  memoryActivityEventSchema,
  type MemoryState,
  type MemoryActivity,
  type MemoryActivityEvent,
  type MemoryGenerateInput,
  type MemoryScope,
  type MemorySettingsInput,
  type MemoryListInput,
  type MemoryUpdateInput,
  type MemoryDeleteInput,
  type MemoryClearInput,
} from "../shared/memory-contract.ts";

type GatewayOwner = {
  allowPrivateHttp?: boolean;
  identity(): MemoryIdentity;
  expire(identity: MemoryIdentity): void;
  fetch(url: string, init: RequestInit): Promise<Response>;
  timeoutMs: number;
};
type MemoryIdentity = {
  token: string;
  scope: MemoryScope;
  signal: AbortSignal;
};
const envelopeSchema = z
  .object({
    success: z.boolean().required(),
    result: z.any<unknown>(),
    errorCode: z.string(),
  })
  .required();
const errors = new Set([
  "MEMORY_UNAUTHENTICATED",
  "MEMORY_FORBIDDEN",
  "MEMORY_IDENTITY_UNAVAILABLE",
  "MEMORY_BACKEND_UNAVAILABLE",
  "MEMORY_INVALID_REQUEST",
  "MEMORY_VERSION_CONFLICT",
  "MEMORY_OPERATION_CONFLICT",
  "MEMORY_NOT_FOUND",
  "MEMORY_NOT_IMPLEMENTED",
  "MEMORY_LIST_LIMIT",
  "MEMORY_MODEL_NOT_CONFIGURED",
  "MEMORY_INVALID_MODEL_RESPONSE",
  "MEMORY_OPERATION_PENDING",
]);

export class PersonalMemoryGateway {
  private readonly base: string | undefined;
  private readonly owner: GatewayOwner;
  constructor(url: string | undefined, owner: GatewayOwner) {
    this.owner = owner;
    this.base = resolveMemoryGatewayUrl(url, owner.allowPrivateHttp);
  }
  state(signal: AbortSignal) {
    return this.request("state", {}, memoryStateSchema, signal);
  }
  profile(signal: AbortSignal) {
    return this.request("profile", {}, memoryProfileSchema, signal);
  }
  saveProfile(input: MemoryProfileInput, signal: AbortSignal) {
    return this.request("profile-save", input, memoryOperationSchema, signal);
  }
  list(input: MemoryListInput, signal: AbortSignal) {
    return this.request("list", input, memoryListSchema, signal);
  }
  get(id: string, signal: AbortSignal) {
    return this.request("get", { id }, memoryGetSchema, signal);
  }
  settings(input: MemorySettingsInput, signal: AbortSignal) {
    return this.request("settings", input, memoryOperationSchema, signal);
  }
  recall(query: string, signal: AbortSignal) {
    return this.request("recall", { query }, memoryRecallSchema, signal);
  }
  generate(input: MemoryGenerateInput, signal: AbortSignal) {
    return this.request("generate", input, memoryOperationSchema, signal);
  }
  update(input: MemoryUpdateInput, signal: AbortSignal) {
    return this.request("update", input, memoryOperationSchema, signal);
  }
  delete(input: MemoryDeleteInput, signal: AbortSignal) {
    return this.request("delete", input, memoryOperationSchema, signal);
  }
  clear(input: MemoryClearInput, signal: AbortSignal) {
    return this.request("clear", input, memoryOperationSchema, signal);
  }
  operation(operationId: string, signal: AbortSignal) {
    return this.request("operations", { operationId }, memoryOperationSchema, signal);
  }

  async request<S, T extends { scope: MemoryScope }>(
    endpoint: string,
    body: object,
    schema: z<S, T>,
    caller: AbortSignal,
  ): Promise<T> {
    if (!this.base) throw Error("MEMORY_NOT_CONFIGURED");
    const identity = this.owner.identity();
    const timeout = AbortSignal.timeout(this.owner.timeoutMs);
    const signal = AbortSignal.any([caller, identity.signal, timeout]);
    const active = () => {
      if (caller.aborted || identity.signal.aborted) throw Error("STALE_SELECTION");
      if (timeout.aborted) throw Error("MEMORY_TIMEOUT");
    };
    active();
    try {
      const response = await this.owner.fetch(this.base + "/v1/memory/" + endpoint, {
        method: "POST",
        redirect: "error",
        signal,
        headers: {
          Accept: "application/json",
          "Content-Type": "application/json",
          "X-Access-Token": identity.token,
          "X-GEA-Environment": identity.scope.environment,
          "X-GEA-Memory-Protocol": "2",
          "X-GEA-Memory-Profile": "1",
          "X-GEA-Memory-Recall-Status": "1",
        },
        body: JSON.stringify(body),
      });
      active();
      if (!response.body || Number(response.headers.get("content-length")) > 262144)
        throw Error("MEMORY_INVALID_RESPONSE");
      const reader = response.body.getReader();
      const chunks: Uint8Array[] = [];
      let size = 0;
      try {
        while (true) {
          const part = await reader.read();
          active();
          if (part.done) break;
          size += part.value.byteLength;
          if (size > 262144) {
            void reader.cancel().catch(() => {});
            throw Error("MEMORY_INVALID_RESPONSE");
          }
          chunks.push(part.value);
        }
      } finally {
        reader.releaseLock();
      }
      const envelope = this.parse(
        JSON.parse(Buffer.concat(chunks).toString("utf8")),
        envelopeSchema,
      );
      active();
      if (!response.ok || !envelope.success) {
        if (response.status === 401 && envelope.errorCode === "MEMORY_UNAUTHENTICATED")
          this.owner.expire(identity);
        throw Error(
          envelope.errorCode && errors.has(envelope.errorCode)
            ? envelope.errorCode
            : "MEMORY_REQUEST_FAILED",
        );
      }
      const value = this.parse(envelope.result, schema);
      const sameScope = (scope: MemoryScope) =>
        scope.environment === identity.scope.environment &&
        scope.tenantId === identity.scope.tenantId &&
        scope.userId === identity.scope.userId;
      if (
        !sameScope(value.scope) ||
        ("state" in value &&
          value.state &&
          typeof value.state === "object" &&
          "scope" in value.state &&
          JSON.stringify(value.state.scope) !== JSON.stringify(value.scope))
      )
        throw Error("MEMORY_SCOPE_MISMATCH");
      return value;
    } catch (error) {
      active();
      if (error instanceof Error && /^(MEMORY_|STALE_SELECTION)/.test(error.message)) throw error;
      throw Error("MEMORY_GATEWAY_UNAVAILABLE");
    }
  }
  private parse<S, T>(input: unknown, schema: z<S, T>): T {
    try {
      return z.resolve(input, schema, {}, true)[0];
    } catch {
      throw Error("MEMORY_INVALID_RESPONSE");
    }
  }
}

export function createGeaMemoryService(
  business: Business,
  owner: {
    ledger: MemorySessionLedger;
    sessions: Pick<Context["sessionQuery"], "readSession">;
  },
) {
  const recalls = new Map<
    string,
    {
      message: UserMessage;
      state: MemoryState;
      signal: AbortSignal;
    }
  >();
  function admitRecall(
    sessionId: string,
    message: UserMessage,
    state: MemoryState,
    signal: AbortSignal,
  ) {
    signal.throwIfAborted();
    if (!sameMemoryScope(state.scope, business.memoryScope()))
      throw memorySessionError("MEMORY_SESSION_SCOPE_MISMATCH");
    recalls.set(sessionId, { message, state: structuredClone(state), signal });
  }
  async function assertRequest(request: GenerateOptions, signal: AbortSignal) {
    const sessionId = request.sessionId;
    if (sessionId) await assertSession(sessionId, signal);
    const injections = request.messages.filter((message) => memoryMessage(message) === "recall");
    if (!injections.length) return;
    const current = sessionId && recalls.get(sessionId);
    if (
      !current ||
      !isAgentLoopRequest(request) ||
      injections.length !== 1 ||
      !isDeepStrictEqual(injections[0], current.message)
    )
      throw memorySessionError("MEMORY_SESSION_UNVERIFIED");
    const active = AbortSignal.any([current.signal, signal]);
    active.throwIfAborted();
    const state = await business.memory.state(active);
    active.throwIfAborted();
    if (
      recalls.get(sessionId) !== current ||
      !sameMemoryScope(state.scope, current.state.scope) ||
      state.revision !== current.state.revision ||
      state.bankGeneration !== current.state.bankGeneration
    )
      throw memorySessionError("MEMORY_SESSION_UNVERIFIED");
  }
  const activities = new Map<string, MemoryActivity>();
  let activityIdentity: AbortSignal | undefined;
  function currentActivityIdentity() {
    const identity = business.identitySignal();
    if (identity !== activityIdentity) {
      activities.clear();
      activityIdentity = identity;
      identity.addEventListener(
        "abort",
        () => {
          if (activityIdentity === identity) activities.clear();
        },
        { once: true },
      );
    }
    return identity;
  }
  function reportActivity(identity: AbortSignal, event: MemoryActivityEvent) {
    try {
      if (
        identity !== currentActivityIdentity() ||
        identity.aborted ||
        !business.status().authenticated
      )
        return;
      const value = z.resolve(event, memoryActivityEventSchema, {}, true)[0];
      if (!value.recall && !value.generation) return;
      if (
        value.recall?.candidateCount !== undefined &&
        value.recall.candidateCount < value.recall.injectedCount
      )
        return;
      const previous = activities.get(value.id);
      if (!previous && !value.recall) return;
      activities.set(value.id, {
        at: previous?.at ?? new Date().toISOString(),
        ...(previous?.recall ? { recall: previous.recall } : {}),
        ...(previous?.generation ? { generation: previous.generation } : {}),
        ...(value.recall ? { recall: value.recall } : {}),
        ...(value.generation ? { generation: value.generation } : {}),
      });
      while (activities.size > 10) activities.delete(activities.keys().next().value!);
    } catch {}
  }
  async function list(input: MemoryListInput, caller: AbortSignal) {
    const identity = currentActivityIdentity();
    const signal = AbortSignal.any([caller, identity]);
    const result = await business.memory.list(input, signal);
    if (signal.aborted || identity !== currentActivityIdentity()) throw Error("STALE_SELECTION");
    if (!business.status().authenticated) throw Error("MEMORY_UNAUTHENTICATED");
    return {
      ...result,
      ...(activities.size ? { activity: structuredClone([...activities.values()].reverse()) } : {}),
    };
  }
  async function bindSession(sessionId: string, caller: AbortSignal) {
    const signal = AbortSignal.any([caller, business.identitySignal()]);
    const state = await business.memory.state(signal);
    const known = await owner.ledger.scope(sessionId, signal);
    if (known && !sameMemoryScope(known, state.scope))
      throw memorySessionError("MEMORY_SESSION_SCOPE_MISMATCH");
    const { log, binding } = await verifySession(owner, sessionId, signal);
    const bound = binding?.scope;
    if (bound && !sameMemoryScope(bound, state.scope))
      throw memorySessionError("MEMORY_SESSION_SCOPE_MISMATCH");
    signal.throwIfAborted();
    await owner.ledger.bind(
      sessionId,
      state.scope,
      signal,
      log.session.createdAt,
      log.events.length,
    );
  }
  async function assertSession(sessionId: string, caller: AbortSignal) {
    const signal = AbortSignal.any([caller, business.identitySignal()]);
    const bound = (await verifySession(owner, sessionId, signal)).binding?.scope;
    if (!bound) return;
    let current: MemoryScope;
    try {
      current = business.memoryScope();
    } catch {
      throw memorySessionError("MEMORY_SESSION_SCOPE_MISMATCH");
    }
    if (!sameMemoryScope(current, bound)) throw memorySessionError("MEMORY_SESSION_SCOPE_MISMATCH");
  }
  async function source(id: string, caller: AbortSignal) {
    const signal = AbortSignal.any([caller, business.identitySignal()]);
    const result = await business.memory.get(id, signal);
    await owner.ledger.assertBound(result.item.source.sessionId, result.scope, signal);
    try {
      const { log: session } = await verifySession(owner, result.item.source.sessionId, signal);
      signal.throwIfAborted();
      if (
        !session.events.some(
          (event) =>
            event.type === "user/message" &&
            event.data.source.kind === "user" &&
            event.data.id === result.item.source.messageId,
        )
      )
        throw Error("MEMORY_SOURCE_UNAVAILABLE");
      return { scope: result.scope, sessionId: result.item.source.sessionId };
    } catch {
      throw Error("MEMORY_SOURCE_UNAVAILABLE");
    }
  }
  return {
    bindSession,
    admitRecall,
    forgetRecall: (sessionId: string) => recalls.delete(sessionId),
    assertRequest,
    assertSession,
    source,
    reportActivity,
    authenticated: () => business.status().authenticated,
    identitySignal: () => business.identitySignal(),
    watch: (listener: () => void) => business.watchIdentity(listener),
    state: (signal: AbortSignal) => business.memory.state(signal),
    list,
    get: (id: string, signal: AbortSignal) => business.memory.get(id, signal),
    settings: (input: MemorySettingsInput, signal: AbortSignal) =>
      business.memory.settings(input, signal),
    recall: (query: string, signal: AbortSignal) => business.memory.recall(query, signal),
    generate: (input: MemoryGenerateInput, signal: AbortSignal) =>
      business.memory.generate(input, signal),
    update: (input: MemoryUpdateInput, signal: AbortSignal) =>
      business.memory.update(input, signal),
    delete: (input: MemoryDeleteInput, signal: AbortSignal) =>
      business.memory.delete(input, signal),
    clear: (input: MemoryClearInput, signal: AbortSignal) => business.memory.clear(input, signal),
    operation: (id: string, signal: AbortSignal) => business.memory.operation(id, signal),
  };
}
export type GeaMemoryService = ReturnType<typeof createGeaMemoryService>;
declare module "@deepseek-ai/cordis" {
  interface Context {
    geaMemory: GeaMemoryService;
  }
}
