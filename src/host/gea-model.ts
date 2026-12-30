import type { CapturedRequest } from "./request-capture.ts";
import { setTimeout as delay } from "node:timers/promises";
import type { Context } from "@deepseek-ai/cordis";
import type {} from "@deepseek-ai/dsh-agent-default-model";
import {
  LlmAdapter,
  LlmError,
  ReasoningEffortId,
  ProviderRequestId,
  attributionHeaders,
  resolveRetryPolicy,
  type GenerateOptions,
  type LlmReasoningEffortInfo,
  type StreamChunk,
} from "@deepseek-ai/dsh-llm";
import { idleWatchdog, timeoutOf } from "@deepseek-ai/dsh-timeout";
import type { Business, GeaModelRoute } from "./business.ts";
import { toGeaMessages, type GeaMessage, type ImageRef } from "./gea-messages.ts";
import { appendOrderCardModelContext } from "./module-page-scope.ts";
import { networkError } from "../shared/net-error.ts";
import { modelHttpError } from "../shared/model-http-error.ts";
import {
  modelCorrelationId,
  modelFailure,
  modelResponseDetails,
  type ModelFailureDetails,
} from "../shared/model-failure.ts";
import { transportSignal } from "../shared/transport-signal.ts";
import { geaTextStream, UnofferedToolCall } from "../shared/gea-stream.ts";
import { KNOWLEDGE_METHODS } from "./knowledge-mcp.ts";
import { WORKBENCH_AGENT_CODE } from "./shared-agent.ts";
import {
  AUTO_MODEL,
  AUTO_MODEL_NAME,
  AutomaticModels,
  ModelCooldowns,
  automaticContextWindow,
  modelMenu,
} from "./model-priority.ts";
import type { AiObservation } from "./ai-observation.ts";

const GEA_REASONING_EFFORTS: readonly LlmReasoningEffortInfo[] = [
  {
    id: ReasoningEffortId("high"),
    name: "高",
    description: "默认档，适合大多数业务问题。",
  },
  {
    id: ReasoningEffortId("max"),
    name: "最高",
    description: "复核、对比与难取数任务，耗时更长。",
  },
];

const GEA_DEFAULT_REASONING_EFFORT = ReasoningEffortId("high");

const GEA_EFFORT_PATTERN = /^[A-Za-z0-9._-]{1,64}$/;
const GEA_MODEL_RETRY_POLICY = resolveRetryPolicy(
  { mode: "normal", maxRetries: 2 },
  "gea-analysis.retryPolicy",
);
const automaticFailoverCodes = new Set([
  "SERVER",
  "TIMEOUT",
  "TRANSPORT",
  "RATE_LIMIT",
  "GEA_MODEL_HTTP_404",
  "GEA_MODEL_EMPTY_RESPONSE",
  "GEA_MODEL_HTTP_NO_BODY",
  "GEA_MODEL_INCOMPLETE_STREAM",
]);
const MPS_PAGE_TOOLS = ["gea_page", "gea_plugin_page_apply"];

type ToolFallback = "mps" | "personal";

class AnswerWithoutTools extends Error {
  constructor(
    readonly reason: ToolFallback,
    cause: unknown,
  ) {
    super(reason, { cause });
  }
}

function personalToolStatus(options: GenerateOptions, messages: GeaMessage[]) {
  const instructions = new Set(
    messages.flatMap((message) =>
      message.role === "system" ? (message.content?.match(/[\w-]+/g) ?? []) : [],
    ),
  );
  const offered = new Set(options.tools?.map((tool) => tool.name));
  const missing = new Set<string>();
  const guidance: string[] = [];
  const prefix = "mcp__gea-gateway__";
  const references = new Set([
    ...offered,
    ...instructions,
    ...["inspect_cube_model", "query_business_data", ...KNOWLEDGE_METHODS].map(
      (name) => prefix + name,
    ),
  ]);
  for (const fullName of references) {
    if (!fullName.startsWith(prefix)) continue;
    const name = fullName.slice(prefix.length);
    if (offered.has(name)) continue;
    if (offered.has(fullName)) {
      if (!instructions.has(name)) continue;
      missing.add(name);
      guidance.push(`请用 ${fullName} 调用 ${name}。`);
      continue;
    }
    if (!instructions.has(name) && !instructions.has(fullName)) continue;
    missing.add(name);
    missing.add(fullName);
    guidance.push(`本轮不可用的工具为 ${name}，请勿调用或声称已查询。`);
  }
  return { missing, guidance: guidance.join("\n") };
}

function geaExtraParams(options: GenerateOptions): Record<string, string> | undefined {
  const effort = options.reasoningEffort;
  if (effort === undefined) return undefined;
  const value = String(effort);
  if (!GEA_EFFORT_PATTERN.test(value)) return undefined;
  return { reasoning_effort: value };
}

export function geaKeptReasoningEffort(current: {
  provider?: string;
  reasoningEffort?: ReasoningEffortId;
}): ReasoningEffortId | undefined {
  const effort = current.reasoningEffort;
  if (current.provider !== "gea-analysis" || effort === undefined) return undefined;
  return GEA_REASONING_EFFORTS.some((item) => String(item.id) === String(effort))
    ? effort
    : undefined;
}

export async function initializeGeaDefaultModel(
  business: Business,
  defaults: Pick<Context["agentDefaultModel"], "currentSelection" | "saveSelection">,
  signal: AbortSignal,
): Promise<void> {
  try {
    await business.modelRoute(signal, WORKBENCH_AGENT_CODE);
  } finally {
    signal.throwIfAborted();
    if (defaults.currentSelection().provider !== "gea-analysis")
      await defaults.saveSelection({ provider: "gea-analysis", model: AUTO_MODEL });
  }
}

type ReadImage = (ref: ImageRef, signal: AbortSignal) => Promise<{ data: Uint8Array }>;

class IncompatibleImage extends LlmError {}

async function prepareImages(
  options: GenerateOptions,
  route: GeaModelRoute,
  readImage: ReadImage | undefined,
  signal: AbortSignal,
) {
  const references = options.messages.flatMap((message) =>
    message.role === "user"
      ? message.content.flatMap((block) =>
          block.type === "image" && !block.offloaded ? [block.attachment] : [],
        )
      : [],
  );
  const images = new Map<ImageRef["attachmentId"], string>();
  if (!references.length) return images;
  const input = route.imageInputs.get(options.model);
  if (!input)
    throw new IncompatibleImage(
      "当前 GEA 模型未开放图片输入，请更换支持图片的模型。",
      "INVALID_REQUEST",
    );
  if (options.tools?.length && !input.withTools)
    throw new IncompatibleImage(
      "当前 GEA 模型不支持同时使用图片和工具，请更换模型。",
      "INVALID_REQUEST",
    );
  if (
    references.length > input.count ||
    references.some((ref) => ref.bytes > input.fileBytes) ||
    references.reduce((bytes, ref) => bytes + ref.bytes, 0) > input.totalBytes
  )
    throw new IncompatibleImage(
      "图片超出当前 GEA 模型的附件限额，请减少图片或缩小后重传。",
      "INVALID_REQUEST",
    );
  if (!readImage) throw new LlmError("图片存储不可用。", "INVALID_REQUEST");
  for (const ref of references) {
    const extension = ref.mediaType.slice("image/".length);
    if (
      !input.formats.includes(extension) &&
      !(extension === "jpeg" && input.formats.includes("jpg"))
    )
      throw new IncompatibleImage(
        "当前 GEA 模型不支持这张图片的格式，请换用模型支持的图片格式。",
        "INVALID_REQUEST",
      );
    if (images.has(ref.attachmentId)) continue;
    signal.throwIfAborted();
    const { data } = await readImage(ref, signal).catch(() => {
      signal.throwIfAborted();
      throw new LlmError("无法读取已上传的图片，请重新上传。", "INVALID_REQUEST");
    });
    signal.throwIfAborted();
    images.set(
      ref.attachmentId,
      `data:${ref.mediaType};base64,${Buffer.from(data).toString("base64")}`,
    );
  }
  return images;
}

export class GeaModelAdapter extends LlmAdapter {
  private readonly cooldowns = new WeakMap<AbortSignal, ModelCooldowns>();
  private readonly requestOwners = new WeakMap<AbortSignal, AbortSignal>();
  constructor(
    private readonly business: Business,
    private readonly htmlAccess: (
      session?: string,
      signal?: AbortSignal,
    ) => Promise<
      { consumerCode: string; signal: AbortSignal; personalAgent?: boolean } | undefined
    > = async () => undefined,
    private readonly readImage?: ReadImage,
    private readonly observation?: Pick<AiObservation, "modelRequest">,
  ) {
    super();
  }
  override providerInfo(id: string) {
    return { id, name: "GEA personal model" };
  }
  override providerRetryPolicy(_provider: string) {
    return GEA_MODEL_RETRY_POLICY;
  }
  async listModels(provider: string) {
    const route = await this.business.modelRoute(
      new AbortController().signal,
      WORKBENCH_AGENT_CODE,
    );
    const menu = modelMenu(route);
    return menu.models.map((id) => ({ provider, id, name: menu.names[id] }));
  }
  async resolveModel(provider: string, model: string, signal?: AbortSignal) {
    const route = await this.business.modelRoute(
      signal ?? new AbortController().signal,
      WORKBENCH_AGENT_CODE,
    );
    const automatic = model === AUTO_MODEL;
    const contextWindow = automatic
      ? automaticContextWindow(this.business.config, route)
      : route.contextWindows?.[model];
    return {
      provider,
      id: model,
      ...(contextWindow ? { context: { contextWindow } } : {}),
      name: automatic ? AUTO_MODEL_NAME : (route.names[model] ?? "GEA 模型（名称未提供）"),
      reasoning: {
        efforts: GEA_REASONING_EFFORTS,
        defaultEffort: GEA_DEFAULT_REASONING_EFFORT,
      },
    };
  }
  async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    if (options.model === AUTO_MODEL) {
      yield* this.streamAutomatic(options);
      return;
    }
    if (options.purpose !== "compaction") {
      const signal = options.signal ?? new AbortController().signal;
      try {
        yield* this.streamAttempt({ ...options, signal });
      } catch (error) {
        if (!(error instanceof AnswerWithoutTools)) throw error;
        signal.throwIfAborted();
        this.requestOwners.get(signal)?.throwIfAborted();
        yield* this.streamAttempt({ ...options, signal, tools: [] }, error.reason);
      }
      return;
    }
    const signal = options.signal ?? new AbortController().signal;
    const policy = this.providerRetryPolicy(options.provider);
    for (let retry = 0; ; retry++) {
      try {
        const chunks: StreamChunk[] = [];
        for await (const chunk of this.streamAttempt({ ...options, signal })) chunks.push(chunk);
        signal.throwIfAborted();
        this.requestOwners.get(signal)?.throwIfAborted();
        yield* chunks;
        return;
      } catch (error) {
        const active = AbortSignal.any([
          signal,
          this.requestOwners.get(signal) ?? this.business.identitySignal(),
        ]);
        active.throwIfAborted();
        if (
          !(error instanceof LlmError) ||
          policy.mode !== "normal" ||
          !policy.retryableCodes.includes(error.code) ||
          retry >= policy.maxRetries
        )
          throw error;
        const requestedDelay = error.failure.providerRetryAfterMs;
        if (requestedDelay !== undefined && requestedDelay > policy.maxDelayMs) throw error;
        const delayMs =
          requestedDelay ??
          Math.min(
            Math.min(policy.initialDelayMs * 2 ** retry, policy.maxDelayMs) *
              (1 - policy.jitterRatio + 2 * policy.jitterRatio * Math.random()),
            policy.maxDelayMs,
          );
        console.info(
          JSON.stringify({
            event: "GEA_MODEL_RETRY",
            purpose: options.purpose,
            sessionId: options.sessionId,
            model: options.model,
            retry: retry + 1,
            delayMs,
            code: error.code,
            requestId: error.failure.requestId,
            httpStatus: error.failure.status,
          }),
        );
        await delay(delayMs, undefined, { signal: active });
      }
    }
  }
  private async *streamAutomatic(options: GenerateOptions): AsyncIterable<StreamChunk> {
    const signal = options.signal ?? new AbortController().signal;
    const identity = this.business.identitySignal();
    let cooldowns = this.cooldowns.get(identity);
    if (!cooldowns) {
      cooldowns = new ModelCooldowns();
      this.cooldowns.set(identity, cooldowns);
    }
    const models = new AutomaticModels(this.business.config, cooldowns);
    const summary = options.purpose === "compaction";
    let answerWithoutTools: ToolFallback | undefined;
    for (;;) {
      signal.throwIfAborted();
      this.requestOwners.get(signal)?.throwIfAborted();
      let published = false;
      const buffered: StreamChunk[] = [];
      try {
        const attempt = answerWithoutTools
          ? { ...options, signal, tools: [] }
          : { ...options, signal };
        for await (const chunk of this.streamAttempt(attempt, answerWithoutTools, models)) {
          if (chunk.type === "finish") models.succeeded();
          if (summary || (!published && chunk.type === "block-start")) {
            buffered.push(chunk);
            continue;
          }
          if (!published) {
            published = true;
            yield* buffered;
            buffered.length = 0;
          }
          yield chunk;
        }
        signal.throwIfAborted();
        this.requestOwners.get(signal)?.throwIfAborted();
        yield* buffered;
        return;
      } catch (error) {
        signal.throwIfAborted();
        this.requestOwners.get(signal)?.throwIfAborted();
        if (!models.current) throw error;
        if (error instanceof AnswerWithoutTools && !summary && !published && !answerWithoutTools) {
          answerWithoutTools = error.reason;
          continue;
        }
        answerWithoutTools = undefined;
        const failedModel = models.current;
        if (error instanceof IncompatibleImage && models.hasNext) {
          models.current = undefined;
          continue;
        }
        if (!(error instanceof LlmError) || !automaticFailoverCodes.has(error.code)) throw error;
        models.failed();
        models.current = undefined;
        if (published || !models.hasNext)
          throw new LlmError(
            (published ? "模型输出已中断，未切换模型。" : "自动选择的可用模型均请求失败。") +
              error.message,
            published ? "GEA_AUTO_MODEL_INTERRUPTED" : "GEA_AUTO_MODELS_EXHAUSTED",
            { cause: error, status: error.failure.status, requestId: error.failure.requestId },
          );
        console.info(
          JSON.stringify({
            event: "GEA_MODEL_FAILOVER",
            sessionId: options.sessionId,
            model: failedModel,
            code: error.code,
            requestId: error.failure.requestId,
          }),
        );
      }
    }
  }
  private async *streamAttempt(
    options: GenerateOptions,
    answerWithoutTools?: ToolFallback,
    automatic?: AutomaticModels,
  ): AsyncIterable<StreamChunk> {
    const identity =
      (options.signal && this.requestOwners.get(options.signal)) ?? this.business.identitySignal();
    if (options.signal) this.requestOwners.set(options.signal, identity);
    identity.throwIfAborted();
    const startedAt = Date.now();
    let requestId: string | undefined;
    let captured: CapturedRequest | undefined;
    let responseReceivedMs: number | null = null;
    let textChars = 0;
    let responseDetails: ModelFailureDetails = {};
    let modelSecret = "";
    let unavailableMpsTools: string[] = [];
    let personal: ReturnType<typeof personalToolStatus> | undefined;
    const cancellation = new AbortController();
    let releaseSource: (() => void) | undefined;
    using watchdog = idleWatchdog(
      AbortSignal.any([cancellation.signal, ...(options.signal ? [options.signal] : []), identity]),
      this.business.config.modelRequestTimeoutMs,
      "GEA_MODEL_IDLE",
    );
    const transport = transportSignal(watchdog.signal);
    const signal = transport.signal;

    let stage = "连接";
    const modelHost = "GEA 模型网关";
    const business = this.business;
    const htmlAccess = this.htmlAccess;
    const readImage = this.readImage;
    const requestOwners = this.requestOwners;
    const observation = this.observation;
    const request = async function* (): AsyncGenerator<StreamChunk> {
      const access = await htmlAccess(options.sessionId, signal);
      if (access) {
        if (options.signal)
          requestOwners.set(options.signal, AbortSignal.any([identity, access.signal]));
        const abort = () => cancellation.abort(access.signal.reason);
        access.signal.addEventListener("abort", abort, { once: true });
        releaseSource = () => access.signal.removeEventListener("abort", abort);
        access.signal.throwIfAborted();
      }
      const consumer = access?.consumerCode;
      if (consumer === "mps" && options.purpose === undefined && !answerWithoutTools)
        unavailableMpsTools = MPS_PAGE_TOOLS.filter(
          (name) => !options.tools?.some((tool) => tool.name === name),
        );
      business.assertExecutionAllowed(consumer ?? WORKBENCH_AGENT_CODE, "view", options.sessionId);
      const route = await business.modelRoute(
        signal,
        consumer ?? WORKBENCH_AGENT_CODE,
        options.sessionId,
      );
      signal.throwIfAborted();
      if (automatic)
        options = { ...options, model: automatic.select(route, Boolean(answerWithoutTools)) };
      if (!route.models.includes(options.model))
        throw new LlmError(
          "GEA_MODEL_NOT_FOUND: 当前Agent不支持所选模型，请按当前Agent重新发现并选择模型；不能借用其它Agent的模型身份。",
          "MODEL_NOT_FOUND",
        );
      const images = await prepareImages(options, route, readImage, signal);
      const requestBody = toGeaRequest(options, images);
      if (access?.personalAgent && options.purpose === undefined && !answerWithoutTools)
        personal = personalToolStatus(options, requestBody.messages);
      if (answerWithoutTools)
        requestBody.messages = requestBody.messages.flatMap((message): GeaMessage[] => {
          if (message.role === "tool") return [];
          if (message.role !== "assistant") return [message];
          return message.content ? [{ role: "assistant", content: message.content }] : [];
        });
      let toolStatus = personal?.guidance;
      if (answerWithoutTools === "personal")
        toolStatus =
          "本轮无法调用工具。仅依据对话中已提供的信息回答，如需实时数据，请说明缺少的查询能力，不得编造结果。";
      else if (answerWithoutTools === "mps")
        toolStatus =
          "当前只用对话里已有的结果回答，不调用工具。若不能核实实时进度，请给出最后确认的状态，并说明目前无法查看页面。";
      else if (unavailableMpsTools.length)
        toolStatus = `本次请求暂不可用的 MPS 页面工具是 ${unavailableMpsTools.join("、")}。已有工具调用记录只代表当时的页面。查询不到当前状态时，直接回答最后确认的进度，区分文件已生成和页面计算已完成。`;
      if (toolStatus) {
        const system = requestBody.messages[0];
        if (system?.role === "system")
          system.content = [system.content, toolStatus].filter(Boolean).join("\n\n");
        else requestBody.messages.unshift({ role: "system", content: toolStatus });
      }
      appendOrderCardModelContext(
        business,
        options.sessionId,
        options.messages,
        requestBody.messages,
      );
      modelSecret = route.secret;
      const context =
        options.purpose === undefined && options.sessionId && options.signal
          ? observation?.modelRequest(
              options.sessionId,
              options.signal,
              route.agentCode,
              route.secret,
            )
          : undefined;
      const response = await business.capture.observe(
        () =>
          business.fetchExternal(route.baseUrl + "/chat/completions", {
            method: "POST",
            headers: {
              Accept: "text/event-stream",
              "Content-Type": "application/json",
              ...attributionHeaders(),
              Authorization: "Bearer " + route.secret,
              "X-GEA-Agent-Code": route.agentCode,
            },
            body: JSON.stringify(context ? { ...requestBody, gea_context: context } : requestBody),
            redirect: "error",
            signal,
          }),
        (request) => {
          if (request.row.requestType !== "MODEL") return;
          captured = request;
          requestId = request.row.requestId;
          console.info(
            JSON.stringify({
              event: "GEA_MODEL_REQUEST",
              requestId,
              purpose: options.purpose ?? "conversation",
              sessionId: options.sessionId,
              consumerCode: route.agentCode,
              model: options.model,
              messageChars: JSON.stringify(requestBody.messages).length,
              toolSchemaChars: JSON.stringify(requestBody.tools ?? []).length,
              messageBreakdown: ["system", "user", "assistant", "tool"].map((role) => ({
                role,
                count: requestBody.messages.filter((m) => m.role === role).length,
                chars: JSON.stringify(requestBody.messages.filter((m) => m.role === role)).length,
              })),
            }),
          );
        },
      );
      responseReceivedMs = Date.now() - startedAt;
      responseDetails = {
        httpStatus: response.status,
        ...modelResponseDetails(response.headers, [route.secret]),
      };
      if (!response.ok) {
        if (response.status === 401) business.expireModelLogin();
        throw await modelHttpError(response, route.agentCode, "模型推理", [route.secret], (value) =>
          business.capture.diagnostic(captured, "received", value),
        );
      }
      if (!response.body) {
        if (automatic) throw new LlmError("模型网关未返回响应内容。", "GEA_MODEL_HTTP_NO_BODY");
        throw new Error("GEA_MODEL_HTTP_NO_BODY");
      }
      stage = "流式读取";
      if (!response.headers.get("content-type")?.toLowerCase().startsWith("text/event-stream"))
        throw new Error("GEA_MODEL_NOT_SSE");
      let reportedUsage = false;
      const unpublished: StreamChunk[] = [];
      for await (const chunk of geaTextStream(
        response.body,
        signal,
        {
          names: options.tools?.map((tool) => tool.name) ?? [],
          unavailable: personal?.missing,
        },
        () => watchdog.pulse(),
        {
          received: (text) => business.capture.diagnostic(captured, "received", text),
          assembled: (value) => business.capture.diagnostic(captured, "assembled", value),
          terminal: (state, error) => {
            if (error) business.capture.fail(captured, error, signal);
            else business.capture.finish(captured, state);
            business.capture.diagnostic(captured, "terminal", {
              state: captured?.row.state,
              errorCode: captured?.row.errorCode,
            });
          },
        },
      )) {
        if (chunk.type === "text-delta") textChars += chunk.text.length;
        if (chunk.type === "usage") {
          reportedUsage = true;
          console.info(
            JSON.stringify({
              event: "GEA_MODEL_USAGE",
              requestId,
              serverRequestId: responseDetails.requestId,
              traceId: responseDetails.traceId ?? requestId,
              sessionId: options.sessionId,
              usage: chunk.usage,
            }),
          );
        }
        const output =
          chunk.type === "finish" && options.purpose === undefined
            ? {
                ...chunk,
                replayState: {
                  response: {
                    geaModel: {
                      id: options.model,
                      name: route.names?.[options.model] ?? options.model,
                    },
                  },
                },
              }
            : chunk;
        if (unavailableMpsTools.length || personal?.missing.size || answerWithoutTools)
          unpublished.push(output);
        else yield output;
      }
      if (!reportedUsage)
        console.info(
          JSON.stringify({
            event: "GEA_MODEL_USAGE",
            requestId,
            serverRequestId: responseDetails.requestId,
            traceId: responseDetails.traceId ?? requestId,
            sessionId: options.sessionId,
            usage: null,
          }),
        );
      yield* unpublished;
    };
    const iterator = business.capture.iterate(
      options.sessionId,
      options.purpose ?? "模型推理",
      request(),
    );
    try {
      while (true) {
        const next = await watchdog.next(iterator);
        signal.throwIfAborted();
        if (next.done) return;
        yield next.value;
      }
    } catch (error) {
      business.capture.fail(captured, error, signal);
      business.capture.diagnostic(captured, "terminal", {
        state: captured?.row.state,
        errorCode: captured?.row.errorCode,
      });

      const idle = timeoutOf(watchdog.signal, "GEA_MODEL_IDLE");
      if (!idle && error instanceof LlmError) throw error;
      const code = (error as { code?: string })?.code;
      const toolText = code === "GEA_MODEL_TOOL_TEXT";
      if (toolText && !unavailableMpsTools.length && !answerWithoutTools)
        throw new LlmError((error as Error).message, "PROVIDER_PROTOCOL");
      const converted = networkError(
        idle ? new DOMException(idle.message, "TimeoutError") : error,
        {
          what: modelHost,
          stage,
          timeoutMs: this.business.config.modelRequestTimeoutMs,
          timeoutScope: "model-idle",
        },
      );
      if (converted.name === "AbortError") throw converted;
      const failure = modelFailure(converted);
      const details = { ...failure.details, ...responseDetails };
      const serverRequestId = modelCorrelationId(details.requestId, [modelSecret]);
      const traceId = modelCorrelationId(details.traceId, [modelSecret]) ?? requestId;
      const correlation = serverRequestId ?? requestId;
      console.info(
        JSON.stringify({
          event: "GEA_MODEL_FAILURE",
          requestId,
          purpose: options.purpose ?? "conversation",
          sessionId: options.sessionId,
          model: options.model,
          code: failure.code,
          geaCode: failure.originalCode,
          serverRequestId,
          traceId,
          httpStatus: details.httpStatus,
          upstreamCode: details.upstreamCode,
          stage,
          elapsedMs: Date.now() - startedAt,
          responseReceivedMs,
          textChars,
          timeoutMs: this.business.config.modelRequestTimeoutMs,
        }),
      );
      if (
        !idle &&
        ((toolText && unavailableMpsTools.length > 0) ||
          (error instanceof UnofferedToolCall && unavailableMpsTools.includes(error.toolName)))
      ) {
        signal.throwIfAborted();
        throw new AnswerWithoutTools("mps", error);
      }
      if (!idle && error instanceof UnofferedToolCall && personal?.missing.has(error.toolName)) {
        signal.throwIfAborted();
        throw new AnswerWithoutTools("personal", error);
      }
      if (!idle && answerWithoutTools && (toolText || code === "GEA_MODEL_UNSUPPORTED_TOOL_CALL")) {
        signal.throwIfAborted();
        const text =
          answerWithoutTools === "personal"
            ? "当前智能体无法使用所需的查询工具，本轮未执行查询。请检查智能体的数据源配置和工具授权。"
            : "我目前无法核实 MPS 是否跑完。请重新连接 MPS 页面后再查看当前状态。";
        yield { type: "block-start", index: 0, blockType: "text" };
        yield { type: "text-delta", index: 0, text };
        yield { type: "block-end", index: 0, block: { type: "text", text } };
        yield { type: "finish", reason: { kind: "stop" } };
        return;
      }
      throw new LlmError(
        `${converted.message} requestId=${serverRequestId ?? requestId} clientRequestId=${requestId} traceId=${traceId}`,
        failure.code,
        {
          ...(correlation ? { requestId: ProviderRequestId(correlation) } : {}),
          status: details.httpStatus,
          providerRetryAfterMs: details.providerRetryAfterMs,
          cause: converted,
        },
      );
    } finally {
      releaseSource?.();
      cancellation.abort();
      try {
        await iterator.return(undefined);
      } catch {}
      transport.dispose();
    }
  }
}

function toGeaRequest(
  options: GenerateOptions,
  images: ReadonlyMap<ImageRef["attachmentId"], string>,
) {
  const extraParams = geaExtraParams(options);
  return {
    model: options.model,
    messages: toGeaMessages(options, images),
    stream: true,
    gea_tool_execution_mode: "client",
    stream_options: { include_usage: true },
    ...(extraParams === undefined ? {} : { extra_params: extraParams }),
    ...(options.tools && options.tools.length > 0
      ? {
          tools: options.tools.map((tool) => ({
            type: "function",
            function: tool,
          })),
        }
      : {}),
    ...(options.temperature === undefined ? {} : { temperature: options.temperature }),
    ...(options.maxTokens === undefined ? {} : { max_tokens: options.maxTokens }),
    ...(options.stop === undefined ? {} : { stop: options.stop }),
  };
}
