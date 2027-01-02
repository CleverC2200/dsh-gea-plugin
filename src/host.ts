import { mountUpdatePolicy } from "./host/update-policy.ts";
import { mountFeedbackSubmit } from "./host/feedback-submit.ts";
import { DEFAULT_MEMORY_GATEWAY_URL } from "./shared/memory-gateway.js";
import { mountMemorySessionGuard } from "./host/memory-session-guard.ts";
import {
  memoryUpdateInputSchema,
  memoryProfileInputSchema,
  memoryDeleteInputSchema,
  memoryClearInputSchema,
} from "./shared/memory-contract.ts";
import { MemorySessionLedger } from "./host/memory-session-ledger.ts";
import { createGeaMemoryService } from "./host/memory-service.ts";
import { validateServiceAccounts } from "./shared/service-accounts.js";
import { answerVisibilityRoute } from "./host/ai-answer-visibility.ts";
import { AiObservation, observeConversationEvents } from "./host/ai-observation.ts";
import { AiAnswerFeedback } from "./host/ai-answer-feedback.ts";
import { answerFeedbackStatusPath } from "./shared/ai-answer-feedback-status.ts";
import {
  GeaModelAdapter,
  geaKeptReasoningEffort,
  initializeGeaDefaultModel,
} from "./host/gea-model.ts";
import { mountPluginUpdates } from "./host/plugin-updates.ts";
import { createPluginUpdatePriority } from "./host/plugin-update-priority.ts";
import {
  planPluginInstallRegistries,
  retryPluginInstallFromRegistry,
} from "./host/plugin-install-registry.ts";
import { managedPluginReleaseSources } from "./host/plugin-release-source.ts";
import { mountManagedPluginDistribution } from "./host/test-plugin-distribution.ts";
import { pendingTestPluginRestart } from "./host/test-plugin-installation.ts";
import type {} from "./shared/message-source.ts";
import { attachDesktopLogin } from "./host/desktop-login.ts";
import { createDesktopNavigation } from "./host/desktop-navigation.ts";
import { attachWebLogin } from "./host/web-login.ts";
import { mountIdentityDiagnostics } from "./host/identity-diagnostics.ts";

import { appendFile, mkdir } from "node:fs/promises";
import { isAbsolute, resolve } from "node:path";
import companyDefaults from "../desktop/company.config.json" with { type: "json" };
import type {} from "@deepseek-ai/dsh-app-boot";
import { createHash, randomUUID } from "node:crypto";
import { brandString } from "@deepseek-ai/dsh-brand";
import type { SessionId } from "@deepseek-ai/dsh-session";
import type {} from "@cleverc2200/dsh-agent-workbench";
import type { Context } from "@deepseek-ai/cordis";
import type {} from "@deepseek-ai/dsh-agent";
import {
  LlmAdapter,
  createUserMessage,
  type GenerateOptions,
  type StreamChunk,
} from "@deepseek-ai/dsh-llm";
import z from "@deepseek-ai/schemastery";
import { Business, object, type Deployment } from "./host/business.ts";
import { errorEnvelope } from "./host/error-envelope.ts";
import { salesPlanListResponse } from "./host/sales-plan-list-response.ts";
import { lastUserQuestion } from "./host/turn-anchor.ts";
import { withConversationPresets } from "./host/navigation-catalog.ts";
import { profileFor } from "./host/prompt-policy.ts";
import { mountAgedInventoryAgent } from "./host/aged-inventory-agent.ts";
import {
  assertBusinessResourceAvailable,
  assertSessionResourceAvailable,
  businessIdentityKey,
  mountBusinessIdentity,
  sessionConsumer,
} from "./host/business-identity.ts";
import { mountBusinessPrompts } from "./host/prompt-runtime.ts";
import { registerHtmlPlugins } from "./html-plugins.ts";
import { createSalesPlanDashboardRead } from "./host/sales-plan-dashboard.ts";
import { registerGeaTools } from "./host/agent-tools.ts";
import { mountGatewayMcp } from "./host/gateway-mcp-service.ts";
import {
  sharedAgentCapability,
  WORKBENCH_AGENT_CODE,
  WORKBENCH_SOURCE_REF,
} from "./host/shared-agent.ts";
import { DEFAULT_MCP_RESPONSE_BYTES } from "./host/mcp-response.ts";
import { createCapabilityRegistry } from "./capability/registry.ts";
import { workbenchContract } from "./capability/contract.ts";
function keys(value: Record<string, unknown>, allowed: string[]) {
  if (Object.keys(value).some((key) => !allowed.includes(key)))
    throw Error("MEMORY_INVALID_REQUEST");
}
const WORKBENCH_SURFACE = "gea-workbench";
import type {} from "@deepseek-ai/dsh-api-session-controller";
import type {} from "dsh-agent-manage/business-resources";
import { fileURLToPath } from "node:url";
import type {} from "@deepseek-ai/dsh-client-connection";
import type {} from "@deepseek-ai/dsh-agent-default-model";
export { pluginPackageVersion } from "./plugin-package-version.ts";

export const inject = [
  "profileContext",
  "workbenchPages",
  "agentResources",
  "userAgents",
  "agents",
  "connection",
  "tools",
  "skills",
  "llm",
  "sessionController",
  "fileUploads",
  "sessionQuery",
  "sessions",
  "sessionProjections",
  "agentDefaultModel",
  "agentPresets",
];
const environmentSchema = z.union(["production", "test"]);
export const Config = z.object({
  memoryGatewayUrl: z.string().default(DEFAULT_MEMORY_GATEWAY_URL),
  feedbackCapture: z
    .object({
      sessionBytes: z.natural().default(8 * 1024 * 1024),
      profileBytes: z
        .natural()
        .min(1024)
        .default(64 * 1024 * 1024),
      retentionMs: z
        .natural()
        .min(1000)
        .default(7 * 86400000),
    })
    .default({
      sessionBytes: 8 * 1024 * 1024,
      profileBytes: 64 * 1024 * 1024,
      retentionMs: 7 * 86400000,
    }),
  feedbackUploadTimeoutMs: z.natural().min(1000).default(120000),
  feedbackMaxZipBytes: z
    .natural()
    .min(1024)
    .default(20 * 1024 * 1024),
  memoryGatewayAllowPrivateHttp: z.boolean().default(false),
  geaBaseUrl: z.string().default(companyDefaults.geaBaseUrl),
  serviceAccounts: z.any(),
  dms: z.any<Deployment["dms"]>(),
  sapFreezeStatus: z.any<Deployment["sapFreezeStatus"]>(),
  warningSchedulerEnvironments: z.object({ production: z.string(), test: z.string() }),
  orderFulfillmentConfirmation: z.any<Deployment["orderFulfillmentConfirmation"]>(),
  fcStorage: z.any<Deployment["fcStorage"]>(),
  environment: environmentSchema.default(
    z.resolve(companyDefaults.environment, environmentSchema, {})[0],
  ),
  geaEnvironments: z.union([
    z.object({
      production: z.string().required(),
      test: z.string().required(),
    }),
  ]),
  pageSize: z.natural().min(1).max(100).default(companyDefaults.pageSize),
  periodPageSize: z.natural().min(1).max(1000).default(companyDefaults.periodPageSize),
  requestTimeoutMs: z.natural().min(1000).max(120000).default(companyDefaults.requestTimeoutMs),
  mcpRequestTimeoutMs: z.natural().min(1000).max(600000).default(300000),
  mcpMaxResponseBytes: z
    .natural()
    .min(1024)
    .max(1024 * 1024 * 1024)
    .default(DEFAULT_MCP_RESPONSE_BYTES),
  cubeMcpCodes: z
    .object({ production: z.string(), test: z.string() })
    .default(companyDefaults.cubeMcpCodes),
  modelRequestTimeoutMs: z.natural().min(1000).max(600000).default(600000),
  maxSnapshotBytes: z.natural().min(1000).max(5000000).default(companyDefaults.maxSnapshotBytes),
  runtimeDir: z.string(),

  pluginUpdates: z.any<unknown>(),
  updatePolicyChannel: z.union(["stable", "test"]),
  testPluginDistribution: z.any<unknown>(),
  analysisMode: z.union(["receipt", "model"]).default("model"),
  analysisModel: z.string().default(companyDefaults.analysis.model),
  analysisSource: z.union(["gea", "direct", "receipt"]).default("gea"),
  analysisAgentCode: z.string().default(companyDefaults.analysis.agentCode),
  inputByteBudget: z
    .natural()
    .min(1)
    .default(
      Math.min(
        companyDefaults.maxSnapshotBytes,
        companyDefaults.analysis.contextWindow - companyDefaults.analysis.maxTokens - 1000,
      ),
    ),

  agentSqlRead: z.boolean().default(false),
  workbenchCapability: z
    .object({
      enabled: z.boolean(),
      readonlyValidation: z.union([
        z.object({
          maxRequests: z.natural().required(),
          periods: z.natural().required(),
          list: z.natural().required(),
          detail: z.natural().required(),
          versionSkus: z.natural().required(),
          workflowSql: z.natural().required(),
          maxWorkflowRows: z.natural().min(1).required(),
          metadata: z.natural().required(),
        }),
      ]),
    })
    .default({}),
  sqlReadLimit: z.union([
    z.object({
      consumerCode: z.string().required(),
      maxRequests: z.natural().required(),
      maxPagesPerQuery: z.natural().min(1).required(),
      maxRowsPerQuery: z.natural().min(1).required(),
    }),
  ]),
});

class ReceiptAdapter extends LlmAdapter {
  constructor(
    private readonly config: Deployment,
    private readonly runId: string,
    private readonly business: Business,
  ) {
    super();
  }
  override providerInfo(id: string) {
    return { id, name: "GEA local receipt (no AI)" };
  }
  override async listModels(provider: string) {
    return [{ provider, id: "receipt", name: "Local receipt / 本地验证回执" }];
  }
  async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    this.business.assertModelAllowed();
    options.signal?.throwIfAborted();
    const request = JSON.stringify(options.messages);
    const text =
      "本地验证回执（非 AI 分析）：业务资料已进入会话。\n\n这是数据传递验证，不构成审批意见。";
    await mkdir(this.config.runtimeDir, { recursive: true, mode: 0o700 });
    await appendFile(
      resolve(this.config.runtimeDir, "receipts.jsonl"),
      JSON.stringify({
        at: new Date().toISOString(),
        runId: this.runId,
        requestHash: createHash("sha256").update(request).digest("hex"),
        provider: options.provider,
        model: options.model,
      }) + "\n",
      { mode: 0o600 },
    );
    yield { type: "block-start", index: 0, blockType: "text" };
    yield { type: "text-delta", index: 0, text };
    yield { type: "block-end", index: 0, block: { type: "text", text } };
    yield { type: "finish", reason: { kind: "stop" } };
  }
}

export async function apply(
  ctx: Context,
  input: Omit<Deployment, "runtimeDir"> & {
    runtimeDir?: string;
    pluginUpdates?: unknown;
    testPluginDistribution?: unknown;
    feedbackUploadTimeoutMs?: number;
    feedbackMaxZipBytes?: number;
  },
): Promise<void> {
  const runtimeDir = input.runtimeDir ?? resolve(ctx.profileContext.dir, "gea");
  if (!isAbsolute(runtimeDir)) throw Error("INVALID_GEA_RUNTIME_DIR: absolute directory required");
  await mkdir(runtimeDir, { recursive: true, mode: 0o700 });
  const config: Deployment = {
    ...input,
    runtimeDir,
    geaEnvironments:
      input.geaEnvironments ??
      (input.geaBaseUrl === companyDefaults.geaBaseUrl
        ? companyDefaults.geaEnvironments
        : undefined),
  };
  validateServiceAccounts(config.serviceAccounts);
  const business = new Business(config);
  if (process.env.GEA_DESKTOP_VERSION || input.pluginUpdates !== undefined) {
    const channel =
      input.updatePolicyChannel ??
      (input.pluginUpdates &&
      typeof input.pluginUpdates === "object" &&
      "source" in input.pluginUpdates &&
      input.pluginUpdates.source &&
      typeof input.pluginUpdates.source === "object" &&
      "channel" in input.pluginUpdates.source &&
      input.pluginUpdates.source.channel === "plugin-detail-test"
        ? "test"
        : "stable");
    const policy = mountUpdatePolicy(ctx, runtimeDir, channel);
    business.updatePolicy = policy;
    ctx.effect(() => () => policy.dispose());
  }
  mountIdentityDiagnostics(ctx, runtimeDir);
  const managedSources = managedPluginReleaseSources(
    input.testPluginDistribution,
    input.pluginUpdates,
  );
  const managedDirectory = resolve(runtimeDir, "test-plugin-distribution");
  const hasManagedSources = Object.keys(managedSources).length > 0;
  const managedRestart = hasManagedSources
    ? () => pendingTestPluginRestart(ctx.profileContext.dir, managedDirectory)
    : undefined;
  let distribution: ReturnType<typeof mountManagedPluginDistribution> | undefined;
  const updatePriority = createPluginUpdatePriority();
  ctx.effect(() =>
    mountPluginUpdates(ctx, input.pluginUpdates, config, {
      testRestart: managedRestart,
      identitySignal: () => business.identitySignal(),
      managedOffer: () => distribution?.offer,
      managedActive: (name, version) => distribution?.active(name, version) ?? !hasManagedSources,
      managedPlan: hasManagedSources
        ? async (signal, suite, snapshot) => {
            if (!distribution) throw Error("MANAGED_INSTALL_NOT_READY");
            return distribution.plan(signal, suite, snapshot);
          }
        : undefined,
      managedPause: () => distribution?.paused,
      checkManaged: async (signal) => distribution?.check(signal),
      priority: updatePriority,
      installRegistries: {
        canRetry: retryPluginInstallFromRegistry,
        async plan(signal) {
          const manager = ctx.get("pluginManager");
          if (!manager) return [[]];
          return planPluginInstallRegistries(
            ctx.profileContext,
            await manager.registries(),
            resolve(runtimeDir, "plugin-updates/registry-cache"),
            signal,
          );
        },
      },
    }),
  );
  if (hasManagedSources) {
    ctx.inject(["pluginManager"], (scope) => {
      scope.effect(() => {
        const mounted = mountManagedPluginDistribution(
          scope,
          business,
          managedSources,
          input.pluginUpdates,
          managedDirectory,
          updatePriority,
        );
        distribution = mounted;
        return () => {
          if (distribution === mounted) distribution = undefined;
          mounted.dispose();
        };
      });
    });
  }
  business.capture.session = (id) => {
    const agent = id ? ctx.agents.get(brandString<SessionId>(id)) : ctx.agents.currentInitiator();
    const session =
      agent?.session ?? (id ? ctx.get("sessions")?.get(brandString<SessionId>(id)) : undefined);
    if (!session) return id ? { sessionId: id, rootSessionId: id } : undefined;
    let root = session;
    const visited = new Set<string>();
    while (
      root.header.origin === "subagent" &&
      root.header.parentSession &&
      !visited.has(root.id)
    ) {
      visited.add(root.id);
      const parent = ctx.get("sessions")?.get(root.header.parentSession);
      if (!parent) break;
      root = parent;
    }
    return { sessionId: session.id, rootSessionId: root.id, createdAt: root.header.createdAt };
  };
  mountFeedbackSubmit(
    ctx,
    business,
    input.feedbackUploadTimeoutMs ?? 120000,
    input.feedbackMaxZipBytes ?? 20 * 1024 * 1024,
  );
  const desktopLogin = await attachDesktopLogin(business);
  const webLogin = await attachWebLogin(business);
  ctx.effect(() => async () => {
    await desktopLogin.dispose();
    await webLogin.dispose();
    business.dispose();
    await business.capture.dispose();
  });
  let pagesReady = false;
  mountBusinessIdentity(ctx, business, () => pagesReady);
  registerEndpoints([
    "navigation/catalog",
    "environment/select",
    "logout",
    "login/start",
    "login/poll",
    "login/password/accounts",
    "login/password/prepare",
    "login/password",
  ]);

  const diagnosticPages = new Set<string>(["gea-proof", "gea-inbox", "sales-plan-dashboard"]);
  for (const item of ctx.workbenchPages.packages()) {
    for (const page of item.manifest.pages ?? []) diagnosticPages.add(page.id);
  }
  const htmlPackages = ctx.workbenchPages
    .packages()
    .filter((item) => item.manifest.gea?.contract === "gea-html-v2");
  const releaseOriginalResources = await ctx.agentResources.register([
    {
      id: WORKBENCH_SOURCE_REF,
      cube: true,
      label: sharedAgentCapability.label,
      root: fileURLToPath(new URL("../", import.meta.url)),
      profile: {
        label: sharedAgentCapability.label,
        consumerCode: WORKBENCH_AGENT_CODE,
        skills: [],
      },
    },
    {
      id: "gea-readonly",
      cube: true,
      enabled: config.workbenchCapability?.enabled !== false,
      label: profileFor("gea-readonly")!.label,
      presetName: profileFor("gea-readonly")!.presetName,
      description: profileFor("gea-readonly")!.description,
      root: fileURLToPath(new URL("../", import.meta.url)),
      prompt: "presets/prompt-policy.json",
      publishPreset: true,
      profileKey: "gea-readonly",
      profile: profileFor("gea-readonly")!,
    },
  ]);
  ctx.effect(() => releaseOriginalResources);
  const htmlPlugins = await registerHtmlPlugins(ctx, business, htmlPackages);
  const readSalesDashboard = createSalesPlanDashboardRead(ctx, business, htmlPackages);
  const agedInventory = await mountAgedInventoryAgent(ctx);

  const capability = createCapabilityRegistry([
    sharedAgentCapability,
    ...(agedInventory ? [agedInventory] : []),
    ...htmlPlugins.capabilityContracts,
    workbenchContract({
      ...config.workbenchCapability,
      surface: WORKBENCH_SURFACE,
      pageIds: [WORKBENCH_SURFACE],
      keywords: ["区域计划", "审批", "销售计划", "计划量"],
    }),
  ]);

  business.setCapabilities(capability);

  ctx.effect(() =>
    ctx.on("llm/stream", async function* (options, next) {
      business.assertModelAllowed();
      const agent = options.sessionId ? ctx.agents.get(options.sessionId as SessionId) : undefined;
      const preset = agent
        ? ctx.sessionProjections.stateOf(agent.session, "agentPreset")
        : undefined;
      if (preset != null && typeof preset !== "string") throw Error("GEA_INVALID_AGENT_PRESET");
      if (
        options.provider !== "gea-proof" &&
        (options.provider === "gea-analysis" || profileFor(preset ?? undefined))
      ) {
        await assertSessionResourceAvailable(ctx, options.sessionId, options.signal);
        business.assertExecutionAllowed(
          sessionConsumer(ctx, business, options.sessionId),
          "view",
          options.sessionId,
        );
      }
      yield* next();
    }),
  );
  ctx.effect(() =>
    ctx.workbenchPages.registerBusinessPage(
      {
        id: "gea-proof",
        kind: "native",
        label: "销售计划",
        resourceId: "gea-readonly",
        catalog: { surface: WORKBENCH_SURFACE, tool: "gea_workbench_apply" },
      },
      async (sessionId, resourceId, signal) => {
        business.assertExecutionAllowed(config.analysisAgentCode);
        if (!business.status().authenticated || !business.pageSessionScope())
          throw Error("PAGE_REFERENCE_LOGIN_REQUIRED");
        const referenceScope = businessIdentityKey(business);
        if (!referenceScope) throw Error("GEA_IDENTITY_INCOMPLETE");
        const agent = ctx.agents.get(sessionId as SessionId);
        if (!agent) throw Error("PAGE_AGENT_NOT_READY");
        if (ctx.sessionProjections.stateOf(agent.session, "agentPreset") !== resourceId)
          throw Error("PAGE_AGENT_SESSION_MISMATCH");
        signal.throwIfAborted();
        const surface = business.setSurface(sessionId, {
          menu: "gea-proof",
          title: "销售计划",
        });
        const identity = business.identitySignal();
        const pageIdentity = {
          pluginId: "gea-proof",
          consumerCode: config.analysisAgentCode,
          label: "销售计划",
          pageTool: "gea_workbench_apply",
        };
        business.touchPageIdentity(sessionId, pageIdentity);
        let projection = business.currentPageIdentity(sessionId);
        return {
          signal: identity,
          access: { authenticated: true },
          referenceScope,
          allowsEffect: (effect) => capability.allows(WORKBENCH_SURFACE, effect),
          snapshot: () => business.workbenchStateSnapshot(sessionId),
          observe: (context) => {
            identity.throwIfAborted();
            if (business.surfaceFor(sessionId) !== surface) throw Error("PAGE_OWNER_RELEASED");
            business.touchPageIdentity(sessionId, pageIdentity);
            projection = business.currentPageIdentity(sessionId);
            business.updateVisibleWorkbenchContext(sessionId, context);
          },
          release: () => {
            if (business.currentPageIdentity(sessionId) === projection)
              business.clearPageIdentity(sessionId, pageIdentity.pluginId);
            if (business.surfaceFor(sessionId) !== surface) return;
            business.clearVisibleWorkbenchContext(sessionId);
            business.clearSurface(sessionId, surface.menu);
          },
        };
      },
    ),
  );

  const desktopNavigation = createDesktopNavigation(business);
  ctx.effect(() => () => desktopNavigation.dispose());
  const memory = createGeaMemoryService(business, {
    ledger: new MemorySessionLedger(ctx.profileContext.dir),
    sessions: ctx.sessionQuery,
  });
  ctx.provide("geaMemory", memory);
  const pendingRecovery = mountMemorySessionGuard(ctx, business, memory);
  mountGatewayMcp(ctx, business);
  registerGeaTools(ctx, business, capability, htmlPackages);
  ctx.effect(() => mountBusinessPrompts(ctx, business, capability));
  const resetReadTurn = (scope: string) => {
    business.clearTurnReplays(scope);
    business.clearTurnStops(scope);
  };

  ctx.effect(() =>
    ctx.on("agent/inbox/claimed", ({ agent, message }) => {
      if (message.source.kind !== "user") return;
      const question = lastUserQuestion([message]);
      if (question) resetReadTurn(agent.id);
    }),
  );
  if (config.analysisMode === "receipt")
    ctx.effect(() =>
      ctx.llm.registerAdapter(["gea-proof"], new ReceiptAdapter(config, business.runId, business)),
    );
  if (config.analysisMode === "model" && config.analysisSource === "gea")
    ctx.effect(() => {
      const feedback = new AiAnswerFeedback(
        resolve(config.runtimeDir, "ai-answer-feedback"),
        (reason) => ctx.logger.warn("GEA_AI_ANSWER_FEEDBACK_FAILED %s", reason),
      );
      const observation = new AiObservation(
        (count) => ctx.logger.warn("GEA_AI_OBSERVATION_DROPPED %d", count),
        feedback,
      );
      const stopObservation = observeConversationEvents(ctx, observation);
      observation.setScope(business.aiObservationScope());
      const registration = ctx.llm.registerAdapter(
        ["gea-analysis"],
        new GeaModelAdapter(
          business,
          htmlPlugins.modelAccessForSession,
          (ref, signal) => {
            const attachments = ctx.get("attachments");
            if (!attachments) throw Error("GEA_IMAGE_STORAGE_UNAVAILABLE");
            return attachments.readImage(ref, signal);
          },
          observation,
        ),
      );
      let identity = business.identitySignal();
      let authenticated = business.status().authenticated;
      const lifetime = new AbortController();
      const stopVisibility = ctx.connection.fetch.register(
        answerVisibilityRoute(
          () => business.pageSessionScope(),
          (value) => observation.visible(value),
        ),
      );
      const stopFeedbackStatus = ctx.connection.fetch.register({
        path: answerFeedbackStatusPath,
        methods: ["GET", "POST"],
        requestBody: "buffered",
        async fetch(request) {
          const scope = business.pageSessionScope();
          const headers = { "Cache-Control": "no-store" };
          if (!scope) return new Response(null, { status: 401, headers });
          if (request.method === "GET") {
            const after = new URL(request.url).searchParams.get("after");
            const signal = AbortSignal.any([
              request.signal,
              business.identitySignal(),
              lifetime.signal,
            ]);
            const snapshot = await feedback.status(after === null ? -1 : Number(after), signal);
            if (signal.aborted) return new Response(null, { status: 409, headers });
            return Response.json({ ...snapshot, scope }, { headers });
          }
          const input: unknown = await request.json().catch(() => undefined);
          if (!input || typeof input !== "object" || !("scope" in input) || input.scope !== scope)
            return new Response(null, { status: 409, headers });
          if (
            !("sessionId" in input) ||
            typeof input.sessionId !== "string" ||
            !input.sessionId ||
            input.sessionId.length > 512 ||
            !("messageId" in input) ||
            typeof input.messageId !== "string" ||
            !input.messageId ||
            input.messageId.length > 512
          )
            return new Response(null, { status: 400, headers });
          const queued = observation.retryFeedback(input.sessionId, input.messageId);
          return Response.json({ queued }, { status: queued ? 202 : 409, headers });
        },
      });
      const updateRegistration = () => {
        const expectedIdentity = identity;
        if (!authenticated || process.env.GEA_COMPANY_CLIENT !== "1") {
          registration.replace(authenticated ? ["gea-analysis"] : []);
          return;
        }
        registration.replace([]);
        const signal = AbortSignal.any([identity, lifetime.signal]);
        void initializeGeaDefaultModel(business, ctx.agentDefaultModel, signal)
          .catch((error: unknown) => {
            if (!signal.aborted) {
              const { code, message } = errorEnvelope(error);
              console.warn(
                JSON.stringify({
                  event: "GEA_DEFAULT_MODEL_UNAVAILABLE",
                  code,
                  message,
                }),
              );
            }
          })
          .finally(() => {
            if (!signal.aborted && business.identitySignal() === expectedIdentity)
              registration.replace(["gea-analysis"]);
          });
      };
      updateRegistration();

      const unwatch = business.watchIdentity(() => {
        const nextIdentity = business.identitySignal();
        const nextAuthenticated = business.status().authenticated;
        if (identity === nextIdentity && authenticated === nextAuthenticated) return;
        identity = nextIdentity;
        authenticated = nextAuthenticated;
        observation.setScope(business.aiObservationScope());
        updateRegistration();
      });
      return () => {
        stopObservation();
        unwatch();
        lifetime.abort();
        void stopVisibility();
        void stopFeedbackStatus();
        registration();
      };
    });
  let submission:
    | {
        id: string;
        sessionId: SessionId;
        result?: Promise<{ sessionId: SessionId }>;
      }
    | undefined;
  function submit(payload: Record<string, unknown>, requestSignal: AbortSignal) {
    business.assertExecutionAllowed(config.analysisAgentCode);
    if (Object.keys(payload).some((key) => key !== "previewId" && key !== "workbenchContext"))
      throw new Error("INVALID_PAYLOAD");
    const preview = business.prepared(payload.previewId);
    const workbenchContext =
      payload.workbenchContext === undefined ? undefined : object(payload.workbenchContext);
    requestSignal.throwIfAborted();
    if (submission?.id !== preview.previewId)
      submission = {
        id: preview.previewId,
        sessionId: brandString<SessionId>(`session-${randomUUID()}`),
      };
    const attempt = submission;
    if (workbenchContext)
      business.updateVisibleWorkbenchContext(attempt.sessionId, workbenchContext);
    if (attempt.result) return attempt.result;
    const signal = business.admissionSignal(requestSignal);
    attempt.result = (async () => {
      signal.throwIfAborted();
      let selectedModel = config.analysisModel;
      if (config.analysisMode === "model" && config.analysisSource === "gea") {
        const route = await business.modelRoute(signal, config.analysisAgentCode);
        selectedModel = route.models.includes(config.analysisModel)
          ? config.analysisModel
          : route.models[0]!;
      }
      const cwd = resolve(config.runtimeDir, "workspace");
      const resource = await ctx.agentResources.select("gea-readonly", signal, cwd);
      signal.throwIfAborted();
      const session = await ctx.sessionController.create({
        sessionId: attempt.sessionId,
        cwd,
        agentPreset: resource.preset,
      });
      signal.throwIfAborted();
      business.prepared(preview.previewId);

      const keptEffort =
        config.analysisMode === "model" && config.analysisSource === "gea"
          ? geaKeptReasoningEffort(ctx.agentDefaultModel.currentSelection())
          : undefined;
      await ctx.sessionController.selectModel({
        sessionId: session.sessionId,
        provider: config.analysisMode === "model" ? "gea-analysis" : "gea-proof",
        model: selectedModel,
        ...(keptEffort === undefined ? {} : { reasoningEffort: keptEffort }),
      });
      signal.throwIfAborted();
      business.prepared(preview.previewId);
      await business.archivePreview(session.sessionId, preview);
      signal.throwIfAborted();
      business.prepared(preview.previewId);
      const agent = ctx.agents.get(session.sessionId);
      if (!agent) throw new Error("SESSION_NOT_FOUND");
      agent.followup(
        createUserMessage({
          source: {
            kind: "gea-proof",
            form: "notice",
            summary:
              config.analysisMode === "receipt"
                ? "已提交只读快照，正在验证数据传递"
                : "已提交只读分析：对比所选计划的数量和金额差异",
          },
          content: [{ type: "text", text: preview.prompt }],
        }),
      );
      return session;
    })().catch((error: unknown) => {
      attempt.result = undefined;
      throw error;
    });
    return attempt.result;
  }
  registerEndpoints([
    "pending-input/read",
    "memory/state",
    "memory/profile",
    "memory/profile-save",
    "memory/list",
    "memory/get",
    "memory/source",
    "memory/update",
    "memory/delete",
    "memory/clear",
    "memory/settings",
    "memory/operations",
    "navigation/poll",
    "navigation/finish",
    "navigation/retry",
    "status",
    "notifications",
    "announcements",
    "tasks/list",
    "tasks/pending-count",
    "tasks/detail",
    "tasks/assignees",
    "tasks/action",
    "tasks/dispatch",
    "workflow/config",

    "approval/roles",
    "sales-plan/dashboard",
    "sales-plan/action",
    "sales-plan/draft",
    "sales-plan/submit",
    "model/discover",
    "model/advice",
    "periods",
    "plans",
    "detail",
    "versions",
    "skus",
    "prepare",
    "submit",
    "workbench/query",
    "plugin/sql",
    "people/search",
    "warning/storage",
    "warning/scheduler",
    "workbench/prepare",

    "api-log/snapshot",
    "api-log/connection",
    "api-log/replay",
    "api-log/clear",
    "api-log/batch/start",
    "api-log/batch/read",
    "api-log/batch/stop",

    ...(process.env.GEA_DEBUG_PROBE === "1" ? ["debug/mcp-probe"] : []),
  ]);
  pagesReady = true;
  function registerEndpoints(endpoints: readonly string[]): void {
    for (const endpoint of endpoints)
      ctx.effect(() =>
        ctx.connection.fetch.register({
          path: "/api/gea-proof/" + endpoint,
          methods: ["POST"],
          requestBody: "buffered",
          fetch: async (request: Request) => {
            const pageOwner = request.headers.get("X-Workbench-Page-Owner");
            try {
              const page = pageOwner ? ctx.workbenchPages.requestContext(pageOwner) : undefined;
              if (page)
                request = new Request(request, {
                  signal: AbortSignal.any([request.signal, page.signal]),
                });
              return await business.capture.run(page?.sessionId, endpoint, async () => {
                if (
                  !/^(?:login(?:\/|$)|logout$|status$|navigation\/|api-log\/(?:snapshot|connection|clear|batch\/read|batch\/stop)$)/.test(
                    endpoint,
                  )
                )
                  if (endpoint.startsWith("memory/"))
                    await business.updatePolicy?.check("@cleverc2200/dsh-personal-memory");
                  else await business.updatePolicy?.check();
                business.assertOperation(endpoint);
                const payload = object(await request.json());
                const scope = request.headers.get("X-GEA-Sales-Plan-Scope");
                const startupSignal =
                  scope === null
                    ? undefined
                    : business.salesPlanStartupSignal(scope, endpoint, payload);
                const generation = request.headers.get("X-Sales-Plan-Detail-Load");
                const detailScope = startupSignal
                  ? "identity:" + scope
                  : page
                    ? pageOwner
                    : undefined;
                const detailLoad =
                  detailScope &&
                  generation &&
                  /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/.test(generation)
                    ? { pageOwner: detailScope, generation }
                    : undefined;
                const readSignal = startupSignal
                  ? AbortSignal.any([request.signal, startupSignal])
                  : request.signal;
                let value: unknown;
                switch (endpoint) {
                  case "pending-input/read": {
                    keys(payload, ["sessionId", "scope"]);
                    if (
                      pageOwner ||
                      typeof payload.sessionId !== "string" ||
                      typeof payload.scope !== "string" ||
                      !payload.scope ||
                      business.pageSessionScope() !== payload.scope
                    )
                      throw Error("GEA_RECOVERY_UNAVAILABLE");
                    const id = payload.sessionId as SessionId;
                    const signal = AbortSignal.any([request.signal, business.identitySignal()]);
                    await assertSessionResourceAvailable(ctx, id, signal);
                    business.assertExecutionAllowed(sessionConsumer(ctx, business, id), "view", id);
                    await desktopLogin.flush();
                    await webLogin.flush();
                    const messages = await pendingRecovery.read(id, payload.scope, signal);
                    signal.throwIfAborted();
                    if (business.pageSessionScope() !== payload.scope)
                      throw Error("GEA_RECOVERY_UNAVAILABLE");
                    business.assertExecutionAllowed(sessionConsumer(ctx, business, id), "view", id);
                    return Response.json(
                      { ok: true, value: messages },
                      { headers: { "Cache-Control": "no-store" } },
                    );
                  }
                  case "memory/state":
                    keys(payload, []);
                    value = await business.memory.state(request.signal);
                    break;
                  case "memory/profile":
                    keys(payload, []);
                    value = await business.memory.profile(request.signal);
                    break;
                  case "memory/profile-save":
                    keys(payload, [
                      "operationId",
                      "mode",
                      "binding",
                      "expectedVersion",
                      "expectedRevision",
                      "bankGeneration",
                      "values",
                    ]);
                    value = await business.memory.saveProfile(
                      z.resolve(payload, memoryProfileInputSchema, {}, true)[0],
                      request.signal,
                    );
                    break;
                  case "memory/list":
                    keys(payload, ["query", "category"]);
                    value = await memory.list(payload, request.signal);
                    break;
                  case "memory/update":
                    keys(payload, [
                      "operationId",
                      "id",
                      "expectedVersion",
                      "expectedRevision",
                      "bankGeneration",
                      "category",
                      "content",
                    ]);
                    value = await business.memory.update(
                      z.resolve(payload, memoryUpdateInputSchema, {}, true)[0],
                      request.signal,
                    );
                    break;
                  case "memory/delete":
                    keys(payload, [
                      "operationId",
                      "id",
                      "expectedVersion",
                      "expectedRevision",
                      "bankGeneration",
                    ]);
                    value = await business.memory.delete(
                      z.resolve(payload, memoryDeleteInputSchema, {}, true)[0],
                      request.signal,
                    );
                    break;
                  case "memory/clear":
                    keys(payload, [
                      "operationId",
                      "expectedRevision",
                      "bankGeneration",
                      "confirmation",
                    ]);
                    value = await business.memory.clear(
                      z.resolve(payload, memoryClearInputSchema, {}, true)[0],
                      request.signal,
                    );
                    break;
                  case "memory/source":
                    keys(payload, ["id"]);
                    if (typeof payload.id !== "string") throw Error("MEMORY_INVALID_REQUEST");
                    value = await memory.source(payload.id, request.signal);
                    break;
                  case "memory/get":
                    keys(payload, ["id"]);
                    if (typeof payload.id !== "string") throw Error("MEMORY_INVALID_REQUEST");
                    value = await business.memory.get(payload.id, request.signal);
                    break;
                  case "memory/settings":
                    keys(payload, ["generationEnabled", "expectedRevision", "operationId"]);
                    if (
                      typeof payload.generationEnabled !== "boolean" ||
                      !Number.isSafeInteger(payload.expectedRevision) ||
                      typeof payload.operationId !== "string"
                    )
                      throw Error("MEMORY_INVALID_REQUEST");
                    value = await business.memory.settings(
                      {
                        generationEnabled: payload.generationEnabled,
                        expectedRevision: Number(payload.expectedRevision),
                        operationId: payload.operationId,
                      },
                      request.signal,
                    );
                    break;
                  case "memory/operations":
                    keys(payload, ["operationId"]);
                    if (typeof payload.operationId !== "string")
                      throw Error("MEMORY_INVALID_REQUEST");
                    value = await business.memory.operation(payload.operationId, request.signal);
                    break;
                  case "navigation/catalog": {
                    const signal = AbortSignal.any([request.signal, business.identitySignal()]);
                    const catalog = await business.navigationCatalog(payload, signal);
                    value = pagesReady
                      ? await withConversationPresets(ctx, capability, catalog, signal)
                      : catalog;
                    break;
                  }
                  case "navigation/poll":
                  case "navigation/retry":
                    if (Object.keys(payload).length) throw Error("NAVIGATION_REQUEST_INVALID");
                    value =
                      endpoint === "navigation/poll"
                        ? await desktopNavigation.poll()
                        : await desktopNavigation.retry();
                    break;
                  case "navigation/finish":
                    value = await desktopNavigation.finish(payload);
                    break;
                  case "api-log/connection":
                    value = business.recordPageConnection(payload, diagnosticPages);
                    break;
                  case "api-log/snapshot":
                    value = business.apiLogSnapshot(payload);
                    break;
                  case "api-log/replay":
                    value = await business.apiLogReplay(payload, request.signal);
                    break;
                  case "api-log/clear":
                    value = business.apiLogClear(payload);
                    break;
                  case "api-log/batch/start":
                    value = business.apiLogBatchStart(payload, request.signal);
                    break;
                  case "api-log/batch/read":
                    value = business.apiLogBatchRead(payload);
                    break;
                  case "api-log/batch/stop":
                    value = business.apiLogBatchStop(payload);
                    break;
                  case "debug/mcp-probe":
                    value = await business.debugProbeModuleMcp(
                      String(payload.consumerCode ?? ""),
                      request.signal,
                    );
                    break;
                  case "workbench/query":
                    if (
                      (page || startupSignal) &&
                      payload.kind === "list" &&
                      request.headers.get("Accept") === "application/x-ndjson"
                    )
                      return salesPlanListResponse(
                        readSignal,
                        (signal, onPage) =>
                          business.workbenchQuery(payload, signal, {
                            detailLoad,
                            onPlanPage: onPage,
                          }),
                        async () => {
                          await desktopLogin.flush();
                          await webLogin.flush();
                        },
                      );
                    value = await business.workbenchQuery(payload, readSignal, {
                      detailLoad,
                      ...(startupSignal && payload.kind === "periods"
                        ? {
                            periodIndex:
                              request.headers.get("X-GEA-Sales-Plan-Period-Index") === "reuse"
                                ? "reuse"
                                : "refresh",
                          }
                        : {}),
                    });
                    break;
                  case "people/search":
                    value = await business.searchPeople(payload, request.signal);
                    break;
                  case "warning/scheduler":
                    value = await business.warningScheduler(payload, request.signal);
                    break;
                  case "warning/storage":
                    value = await business.warningStorage(payload, request.signal);
                    break;
                  case "plugin/sql":
                    value = await business.pluginSql(payload, request.signal);
                    break;
                  case "workbench/prepare":
                    value = await business.prepareWorkbench(payload, request.signal);
                    break;
                  case "sales-plan/submit":
                    value = await business.salesPlanSubmit(payload, request.signal);
                    break;
                  case "sales-plan/draft":
                    value = await business.salesPlanDraft(payload, readSignal, detailLoad);
                    break;
                  case "sales-plan/dashboard":
                    value = await readSalesDashboard(payload, request.signal);
                    break;
                  case "sales-plan/action":
                    value = await business.salesPlanAction(payload, request.signal);
                    break;
                  case "workflow/config":
                    value = await business.workflowConfig(payload, readSignal);
                    break;

                  case "approval/roles":
                    business.assertExecutionAllowed(config.analysisAgentCode);
                    await business.refreshApprovalRoles(readSignal, {
                      force: true,
                    });
                    readSignal.throwIfAborted();
                    value = { roles: business.status().roles ?? [] };
                    break;
                  case "notifications":
                    value = await business.notifications(payload, request.signal);
                    break;
                  case "announcements":
                    value = await business.announcements(payload, request.signal);
                    break;
                  case "tasks/list":
                  case "tasks/pending-count":
                  case "tasks/detail":
                  case "tasks/assignees":
                  case "tasks/action":
                  case "tasks/dispatch":
                    value = await business.agedTasks(endpoint, payload, request.signal);
                    break;
                  case "status":
                    if (!business.status().readonlyValidation) {
                      await Promise.all([
                        business.refreshMissingAvatar(request.signal),
                        business.refreshPermissions(request.signal),
                        business.refreshApprovalRoles(request.signal),
                      ]);
                    }

                    value = {
                      ...business.status(),
                      salesPlanStartupReads: true,
                      salesPlanDetailReads: true,
                      salesPlanDealerReads: !business.status().readonlyValidation,
                      htmlPlugins: htmlPackages.length > 0,
                      modules: capability.modules(),
                    };
                    break;
                  case "model/advice": {
                    business.assertExecutionAllowed(WORKBENCH_AGENT_CODE);
                    if (!business.status().authenticated) throw new Error("LOGIN_REQUIRED");
                    if (config.analysisMode !== "model")
                      throw new Error("GEA_ADVICE_MODEL_REQUIRED");
                    if (
                      typeof payload.question !== "string" ||
                      !payload.question.trim() ||
                      Buffer.byteLength(payload.question) > config.inputByteBudget
                    )
                      throw new Error("INVALID_ADVICE_INPUT");
                    const signal = AbortSignal.any([request.signal, business.identitySignal()]);
                    let model = config.analysisModel;
                    if (config.analysisSource === "gea") {
                      const route = await business.modelRoute(signal, WORKBENCH_AGENT_CODE);
                      model = route.models.includes(model) ? model : route.models[0]!;
                    }
                    let answer = "";
                    let finished = false;
                    for await (const chunk of ctx.llm.stream({
                      provider: "gea-analysis",
                      model,
                      messages: [
                        createUserMessage({
                          source: { kind: "user" },
                          content: [{ type: "text", text: payload.question }],
                        }),
                      ],
                      maxTokens: 4096,
                      signal,
                    })) {
                      signal.throwIfAborted();
                      if (chunk.type === "text-delta") answer += chunk.text;
                      if (Buffer.byteLength(answer) > config.maxSnapshotBytes)
                        throw new Error("GEA_ADVICE_TOO_LARGE");
                      if (chunk.type === "finish") finished = chunk.reason.kind === "stop";
                    }
                    signal.throwIfAborted();
                    if (!finished) throw new Error("GEA_ADVICE_INCOMPLETE");
                    value = {
                      status: answer.trim() ? "ok" : "noAnswer",
                      provider_id: "gea-analysis",
                      model,
                      answer,
                    };
                    break;
                  }
                  case "model/discover": {
                    if (!business.status().authenticated) throw new Error("LOGIN_REQUIRED");
                    const requestedPreset = payload.agentPreset;
                    if (
                      requestedPreset !== undefined &&
                      (typeof requestedPreset !== "string" || !profileFor(requestedPreset))
                    )
                      throw Error("GEA_AGENT_PRESET_UNSUPPORTED");
                    await assertBusinessResourceAvailable(
                      ctx,
                      typeof requestedPreset === "string" ? requestedPreset : undefined,
                      request.signal,
                    );
                    const discoveryConsumer =
                      requestedPreset === undefined
                        ? WORKBENCH_AGENT_CODE
                        : requestedPreset === "gea-readonly"
                          ? config.analysisAgentCode
                          : profileFor(requestedPreset)!.consumerCode;
                    const route =
                      config.analysisSource === "direct"
                        ? {
                            models: [config.analysisModel],
                            names: {
                              [config.analysisModel]: config.analysisModel,
                            },
                          }
                        : await business.modelRoute(request.signal, discoveryConsumer);
                    const selected = route.models.includes(config.analysisModel)
                      ? config.analysisModel
                      : route.models[0]!;
                    request.signal.throwIfAborted();

                    const kept = geaKeptReasoningEffort(ctx.agentDefaultModel.currentSelection());
                    if (requestedPreset === undefined)
                      await ctx.agentDefaultModel.saveSelection({
                        provider: "gea-analysis",
                        model: selected,
                        ...(kept === undefined ? {} : { reasoningEffort: kept }),
                      });
                    value = {
                      ...(requestedPreset === undefined ? {} : { consumerCode: discoveryConsumer }),
                      models: route.models,
                      selected,
                      names: route.names,
                      selectedName: route.names[selected],
                    };
                    break;
                  }
                  case "environment/select":
                    value = business.selectEnvironment(payload);
                    break;
                  case "logout":
                    value = await business.logout(payload, request.signal);
                    break;
                  case "login/start":
                    value = await business.loginStart(request.signal, payload);
                    break;
                  case "login/password/accounts":
                    value = await business.manageLoginAccounts(payload);
                    break;
                  case "login/password/prepare":
                    value = await business.passwordLoginPrepare(request.signal, payload);
                    break;
                  case "login/password":
                    value = await business.passwordLogin(payload, request.signal);
                    break;
                  case "login/poll":
                    value = await business.loginPoll(payload, request.signal);
                    break;
                  case "plans":
                    value = await business.plans(payload, request.signal);
                    break;
                  case "periods":
                    value = await business.periods(request.signal);
                    break;
                  case "detail":
                    value = await business.detail(payload, request.signal);
                    break;
                  case "versions":
                    value = await business.versions(payload, request.signal);
                    break;
                  case "skus":
                    value = await business.skus(payload, request.signal);
                    break;
                  case "prepare":
                    value = business.prepare(payload);
                    break;
                  case "submit":
                    value = await submit(payload, request.signal);
                    break;
                  default:
                    throw new Error("UNKNOWN_ENDPOINT");
                }
                await desktopLogin.flush();
                await webLogin.flush();
                return Response.json(
                  { ok: true, value },
                  { headers: { "Cache-Control": "no-store" } },
                );
              });
            } catch (caughtError) {
              let error = caughtError;

              try {
                await desktopLogin.flush();
                await webLogin.flush();
              } catch (storageError) {
                error = storageError;
              }
              return Response.json(
                { ok: false, error: errorEnvelope(error) },
                { headers: { "Cache-Control": "no-store" } },
              );
            }
          },
        }),
      );
  }
}

export { SapMaterialFreeze } from "./host/sap-material-freeze.ts";
export { bindM099FreezeSource } from "./host/sap-p99-freeze-source.ts";
export { createM099SapPort } from "./host/sap-p99-material-port.ts";
