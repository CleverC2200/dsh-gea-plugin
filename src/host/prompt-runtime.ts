import { CURRENT_SHORTAGE_ROUTING, currentShortageResource } from "./current-shortage-contract.ts";
import { ORDER_AMENDMENT_ROUTING } from "./order-amendment-tool.ts";
import { ORDER_KPI_ROUTING } from "./order-kpi-tool.ts";
import { ORDER_ONTIME_ROUTING } from "./order-ontime-tool.ts";
import { BASE_INVENTORY_ROUTING } from "./base-inventory-tool.ts";
import { BRANCH_INVENTORY_ROUTING } from "./branch-inventory-tool.ts";
import { hasPageReferences } from "@cleverc2200/dsh-agent-workbench/page-interaction/reference";
import { sessionConsumer, assertSessionResourceAvailable } from "./business-identity.ts";
import { businessToolDisplay } from "./business-tool-display.ts";
import { salesSourceIssueForTurns } from "./sales-result-contract.ts";
import type { Context } from "@deepseek-ai/cordis";
import type { Agent } from "@deepseek-ai/dsh-agent";
import { defineTool } from "@deepseek-ai/dsh-tools";
import { resolve } from "node:path";
import type { Business } from "./business.ts";
import type { CapabilityRegistry } from "../capability/registry.ts";
import { isMainSurface } from "./workbench-surface.ts";
import { allowedTools, profileFor, promptMeasurement, TOOL_DESCRIPTIONS } from "./prompt-policy.ts";
import { evidenceTools } from "./aged-sales-tool.ts";
import { registerAgedOpenBkn } from "./aged-openbkn.ts";
import { AGED_INVENTORY_AGENT_CODE, AGED_OPENBKN_TOOL } from "./aged-openbkn-contract.ts";
import { cubeAllowed, resolveCubeAccess } from "./cube-access.ts";
import { PromptExecutionState } from "./prompt-execution-state.ts";
import { modulePagePrompt } from "./module-page-scope.ts";
import { moduleAnswerPolicy } from "./module-answer-policy.ts";
import { KPI_RESULT_EVIDENCE_POLICY } from "./kpi-result-meaning.mjs";
import { orchestrationInventoryAllowed } from "./orchestration-inventory-access.ts";
import { simpleKpiPlan, simpleKpiPrompt } from "./simple-kpi-query.ts";
import { lastUserQuestion } from "./turn-anchor.ts";
import { readUploadedFileTool, uploadedFiles } from "./uploaded-files.ts";
import { createUserMessage } from "@deepseek-ai/dsh-llm";

const fixedInventoryMethod = (name: string) =>
  name === "gea_branch_inventory" ||
  name === "gea_base_inventory" ||
  name === "gea_current_shortage";

const gatewayMethod = (name: string) => /^mcp__gea[-_]gateway__/.test(name);
const scopedTools = [
  "gea_capabilities",
  "gea_evidence_read",
  "gea_visible_workbench_context",
  "gea_sales_plan_read",
  "gea_plugin_read",
  "gea_warning_read",
  "gea_current_shortage",
  "gea_base_inventory",
  "gea_branch_inventory",
  "gea_order_kpi",
  "gea_order_amendment",
  "gea_order_ontime",
  "gea_page",
  "gea_workbench_apply",
  "gea_plugin_page_apply",
  "plan_daily_report",
  AGED_OPENBKN_TOOL,
  ...evidenceTools,
];
const businessMethod = (name: string) =>
  name === "plan_daily_report" ||
  (name.startsWith("gea_") && name !== "gea_runtime_diagnose") ||
  gatewayMethod(name);
const businessSourceRecovery =
  "请选用已安装并启用的对应业务资源；使用个人 Agent 时，在其 MCP 配置中选择并启用 GEA Workbench。独立业务查询无需打开或绑定页面，服务端仍按当前 Consumer 校验权限。Skill、角色名称和页面可见不授予 Consumer 权限。";

type AdmissionState = {
  pageReferences?: boolean;
  attachment?: boolean;
  preset: string;
  dispose?: () => void;
  mask: string;
};

export function mountBusinessPrompts(
  ctx: Context,
  business: Business,
  capability: CapabilityRegistry,
): () => void {
  const states = new Map<Agent, AdmissionState>();
  const presetOf = (agent: Agent) => {
    const preset = ctx.sessionProjections.stateOf(agent.session, "agentPreset");
    return typeof preset === "string" ? preset : undefined;
  };
  const profileOf = (agent: Agent | undefined) =>
    agent ? profileFor(presetOf(agent) ?? undefined) : undefined;
  const pageBound = (agent: Agent) =>
    !isMainSurface(business.surfaceFor(agent.id)) && !!business.currentPageIdentity?.(agent.id);
  const executionState = new PromptExecutionState(
    resolve(business.config.runtimeDir, "prompt-evidence"),
    (agent) => presetOf(agent) ?? undefined,
    (preset) => !!profileFor(preset),
    { ctx, business },
  );
  const stateOf = (agent: Agent) => {
    let state = states.get(agent);
    const preset = presetOf(agent) ?? "";
    if (state && state.preset !== preset) {
      state.dispose?.();
      states.delete(agent);
      state = undefined;
    }
    if (!state) {
      state = {
        preset,
        mask: "",
      };
      states.set(agent, state);
      agent.ctx.effect(() => () => {
        state?.dispose?.();
        states.delete(agent);
        executionState.forget(agent);
      });
    }
    return state;
  };
  const namesFor = (agent: Agent, state = stateOf(agent)) => {
    const names = allowedTools(
      profileOf(agent)!,
      pageBound(agent) ? business.currentPageIdentity(agent.id)?.pageTool : undefined,
    );
    if (state.pageReferences || hasPageReferences(agent.session.snapshotEvents()))
      names.add("page_reference_read");
    if (business.config.agentSqlRead === true) names.add("gea_plugin_read");
    if (agedSalesAllowed(agent)) for (const name of evidenceTools) names.add(name);
    return names;
  };
  const agedSalesAllowed = (agent: Agent) =>
    presetOf(agent) === AGED_INVENTORY_AGENT_CODE &&
    profileOf(agent)?.consumerCode === AGED_INVENTORY_AGENT_CODE;
  const refreshMask = (agent: Agent) => {
    const state = stateOf(agent);
    const names = profileOf(agent) ? namesFor(agent, state) : new Set<string>();
    if (agedSalesAllowed(agent)) for (const name of evidenceTools) names.add(name);
    if (orchestrationInventoryAllowed(ctx, business, agent.id)) {
      names.add("gea_branch_inventory");
      names.add("gea_base_inventory");
      names.add("gea_current_shortage");
    }
    const deny = scopedTools.filter((name) => !names.has(name));
    if (!state.attachment && !uploadedFiles(agent).length) deny.push("read_uploaded_file");
    const signature = deny.sort().join("|");
    if (signature === state.mask) return;

    const next = deny.length ? agent.ctx.tools.restrict({ deny }) : undefined;
    state.dispose?.();
    state.dispose = next;
    state.mask = signature;
  };
  const clean = () => {
    executionState.clear();
  };
  const refreshAll = () => {
    for (const agent of ctx.agents.list()) refreshMask(agent);
  };
  const offs: Array<() => void> = [
    registerAgedOpenBkn(ctx, business),
    ctx.on("agent/created", ({ agent }) => {
      refreshMask(agent);
      return undefined;
    }),
    ctx.on("agent/inbox/claimed", ({ agent, message }) => {
      if (message.source.kind === "user" && message.content.some((part) => part.type === "file"))
        stateOf(agent).attachment = true;
      refreshMask(agent);
    }),
    ctx.on("agent-preset/selected", refreshAll),
    business.watchIdentity(() => {
      clean();
      refreshAll();
    }),
  ];
  if (ctx.agentResources?.watch) offs.push(ctx.agentResources.watch(refreshAll));
  if (ctx.userAgents) offs.push(ctx.userAgents.watch(refreshAll));
  offs.push(
    ctx.on("session/event", (session, event) => {
      if (event.type !== "turn/start") return;
      const agent = ctx.agents.get(session.id);
      if (!agent) return;
      stateOf(agent).attachment = false;
      refreshMask(agent);
      if (!profileOf(agent) && !cubeAllowed(ctx, business, agent.id)) return;
      executionState.startTurn(agent);
    }),
  );
  offs.push(
    ctx.on("agent/pre-step", async ({ agent, messages = [], signal }, next) => {
      if (profileOf(agent)) {
        await assertSessionResourceAvailable(ctx, agent.id, signal);
        business.assertExecutionAllowed(sessionConsumer(ctx, business, agent.id), "view", agent.id);
      }
      if (
        hasPageReferences(
          messages
            .filter((message) => message.source.kind === "user")
            .map((data) => ({ type: "user/message", data })),
        )
      )
        stateOf(agent).pageReferences = true;
      const before = stateOf(agent).mask;
      refreshMask(agent);
      const decision = await next();
      if (before !== stateOf(agent).mask) return { kind: "reject" };
      if (decision.kind === "reject" || !cubeAllowed(ctx, business, agent.id)) return decision;
      const current = decision.messages ?? messages;
      const question = lastUserQuestion(current) ?? "";
      const simple = simpleKpiPlan(question);
      const metricQuestion = /作废率|改单率|满足率|准交率|货龄占比|可发货天数/.test(question);
      if (!simple && !metricQuestion) return decision;
      const summary = "宿主：简单指标查询范围";
      const notice = createUserMessage({
        source: { kind: "gea-query-scope", form: "notice", summary },
        content: [
          {
            type: "text",
            text: [
              simple ? simpleKpiPrompt(simple) : "",
              metricQuestion ? KPI_RESULT_EVIDENCE_POLICY : "",
            ]
              .filter(Boolean)
              .join("\n"),
          },
        ],
      });
      return {
        ...decision,
        messages: [
          ...current.filter((message) => !(message.source.kind === "gea-query-scope")),
          notice,
        ],
      };
    }),
  );
  offs.push(
    ctx.tools.guard((exec) => {
      const agent = exec.agent;
      if (exec.name === "read_uploaded_file" && !uploadedFiles(agent).length)
        return "GEA_ATTACHMENT_REQUIRED";
      if (evidenceTools.includes(exec.name))
        return agent && agedSalesAllowed(agent) ? undefined : "GEA_AGED_SALES_MCP_REQUIRED";
      const independentTool =
        !!agent &&
        !profileOf(agent) &&
        ((gatewayMethod(exec.name) && cubeAllowed(ctx, business, agent.id)) ||
          (fixedInventoryMethod(exec.name) &&
            orchestrationInventoryAllowed(ctx, business, agent.id)));
      if (!agent || (!profileOf(agent) && !independentTool)) {
        if (businessMethod(exec.name))
          return agent
            ? `GEA_BUSINESS_PROFILE_REQUIRED: 当前实际会话未接入所需的业务资源或 GEA 工具来源。${businessSourceRecovery}`
            : "GEA_BUSINESS_PROFILE_REQUIRED: reason=CALLING_AGENT_MISSING。工具调用未绑定实际Core Agent，无法判定业务身份；需核对调用归属。";
        return;
      }
      if (!businessMethod(exec.name) || gatewayMethod(exec.name)) return;
      const state = stateOf(agent);
      if (!independentTool && !namesFor(agent, state).has(exec.name))
        return ["gea_page", "gea_workbench_apply"].includes(exec.name) && !pageBound(agent)
          ? "GEA_BUSINESS_TOOL_NOT_ALLOWED: reason=PAGE_NOT_BOUND。当前业务会话未绑定页面；打开相应业务页面并连接当前会话后再读取页面证据。独立查询结果不能代替页面确定性结果。"
          : "GEA_BUSINESS_TOOL_NOT_ALLOWED: 当前业务角色未声明此工具能力。";
      if (
        exec.name === "gea_page" &&
        business.currentPageIdentity?.(agent.id)?.pageTool === "gea_workbench_apply" &&
        (exec.arguments as { action?: string }).action !== "snapshot"
      )
        return "GEA_BUSINESS_TOOL_NOT_ALLOWED: 当前 Native 页面只允许 gea_page 的 snapshot 读取，页面动作请用 gea_workbench_apply。";
      if (exec.name === "gea_sales_plan_read") {
        const questions = agent.session
          .snapshotEvents()
          .filter((event) => event.type === "user/message" && event.data.source.kind === "user")
          .map((event) =>
            event.type === "user/message"
              ? event.data.content
                  .filter((b) => b.type === "text")
                  .map((b) => (b.type === "text" ? b.text : ""))
                  .join("\n")
              : "",
          );
        const issue = salesSourceIssueForTurns(questions);
        if (issue) return issue;
      }
      if (
        exec.name === "gea_evidence_read" &&
        business.turnStopKind(agent.id) === "session-expired"
      )
        return "GEA_GATEWAY_SESSION_EXPIRED: 本轮网关会话已过期，不能通过证据回读重建会话；下一轮重新验证。";
    }),
  );
  offs.push(
    ctx.on("tools/execute", async (exec, next) => {
      if (
        exec.agent &&
        profileOf(exec.agent) &&
        (businessMethod(exec.name) || exec.name === "forecast_compute")
      ) {
        if (business.updatePolicy)
          await business.checkUpdates(sessionConsumer(ctx, business, exec.agent.id));
        executionState.begin(exec.agent, exec.token, exec);
      }
      try {
        await assertSessionResourceAvailable(ctx, exec.agent?.id, exec.signal);
        executionState.admitted(executionState.execution(exec.token));
        return await next();
      } catch (error) {
        executionState.take(exec.token);
        throw error;
      }
    }),
  );
  offs.push(
    ctx.on("tools/post-execute", async (exec, result, next) => {
      const execution = executionState.take(exec.token);
      const decision = await next();
      return executionState.finish(execution, result, decision);
    }),
  );

  const output = {
    schema: { type: "string" } as const,
    render: (_args: unknown, value: string) => [{ type: "text" as const, text: value }],
  };
  offs.push(
    ctx.tools.register(
      defineTool({
        name: "gea_runtime_diagnose",
        description:
          "只读核对实际会话、业务资源、GEA 工具来源和恢复路径。独立查询看 independentQuery 与 mcpAccess，不能仅凭 businessProfileDeclared=false 或 pageBound=false 判断不可用；本地接入就绪不代表服务端授权。不会查询业务数据、读取凭据或授予权限。",
        parameters: {},
        output,
        isConcurrencySafe: () => true,
        async execute(_args, exec) {
          exec.signal.throwIfAborted();
          const agent = exec.agent;
          const profile = profileOf(agent);
          const preset = agent ? (presetOf(agent) ?? null) : null;
          const resource =
            profile && preset
              ? (await ctx.agentResources.list({ signal: exec.signal })).find(
                  (item) => item.id === preset && item.kind === "prompt",
                )
              : undefined;
          exec.signal.throwIfAborted();
          let mcpAccess: { sourceRef: string; consumerCode: string } | { error: string } | null =
            null;
          const aged = preset === AGED_INVENTORY_AGENT_CODE;
          if (agent && !aged) {
            try {
              const access = resolveCubeAccess(ctx, business, agent.id);
              mcpAccess = {
                sourceRef: access.sourceRef,
                consumerCode: access.consumerCode,
              };
            } catch (error) {
              mcpAccess = {
                error:
                  (error instanceof Error && error.message.match(/^GEA_[A-Z0-9_]+/)?.[0]) ||
                  "GEA_MCP_ACCESS_UNAVAILABLE",
              };
            }
          }
          const events = agent?.session.snapshotEvents() ?? [];
          const calls = new Map(
            events.flatMap((event) =>
              event.type === "tool/call" ? [[event.data.callId, event.data.name] as const] : [],
            ),
          );
          const recentToolErrors = events
            .flatMap((event) => {
              if (event.type !== "tool/result" || !event.data.message.isError) return [];
              const raw = event.data.error?.code;
              const code =
                raw && /^[A-Z][A-Z0-9_]{2,80}$/.test(raw)
                  ? raw
                  : (event.data.message.content
                      .filter((part) => part.type === "text")
                      .map((part) => (part.type === "text" ? part.text : ""))
                      .join("\n")
                      .match(/\b(?:GEA|AI_GATEWAY|MODEL|MCP|TOOL)_[A-Z0-9_]{2,72}\b/)?.[0] ??
                    "UNCLASSIFIED_TOOL_ERROR");
              return [
                {
                  toolName: calls.get(event.data.message.toolCallId) ?? null,
                  code,
                },
              ];
            })
            .slice(-20);
          const independentQueryAvailable = !!mcpAccess && "consumerCode" in mcpAccess;
          let recovery =
            "当前 GEA 工具来源不可用，请核对所选来源是否已安装、启用及其错误状态；恢复后重试，保留原拒权码，不更换 Consumer。";
          if (!agent)
            recovery =
              "工具调用未绑定实际 Core Agent，请核对调用归属；无法判断当前会话的资源和业务身份。";
          else if (!business.status().authenticated)
            recovery =
              "请通过 GEA 账户入口登录后重试；登录后仍需核对当前会话所选资源与 Consumer 授权。";
          else if (profile && (!resource?.installed || !resource.enabled || resource.error))
            recovery =
              "请在资源目录核对当前业务资源的安装、启用及错误状态，恢复后重新选用；不要更换 Consumer 绕过拒权。";
          else if (aged)
            recovery = `使用 ${AGED_OPENBKN_TOOL} 获取当前 Agent 获准的正式 OpenBKN 工具。连接或授权失败时说明网关原始错误，在授权修复后重试。`;
          else if (independentQueryAvailable)
            recovery =
              "当前会话已接入 GEA 工具来源，独立查询无需打开或绑定页面。仅页面读取或动作需要绑定相应业务页面；实际数据权限仍由服务端按当前 Consumer 校验。";
          else if (
            mcpAccess &&
            "error" in mcpAccess &&
            mcpAccess.error === "GEA_BUSINESS_PROFILE_REQUIRED"
          )
            recovery = businessSourceRecovery;
          return JSON.stringify({
            readOnly: true,
            callingAgentPresent: !!agent,
            sessionId: agent?.id ?? null,
            parentSessionId: agent?.session.header.parentSession ?? null,
            preset,
            businessProfileDeclared: !!profile,
            resourceAvailability: profile
              ? {
                  installed: resource?.installed === true,
                  enabled: resource?.enabled === true,
                  hasError: !!resource?.error,
                }
              : null,
            consumerCode:
              agent && profile
                ? sessionConsumer(ctx, business, agent.id)
                : mcpAccess && "consumerCode" in mcpAccess
                  ? mcpAccess.consumerCode
                  : null,
            mcpAccess,
            independentQuery: {
              available: independentQueryAvailable,
              pageRequired: false,
            },
            recovery,
            pageBound: agent ? pageBound(agent) : false,
            authenticated: business.status().authenticated === true,
            businessAuthorization: "not-checked",
            toolNames: agent ? ctx.tools.getAll(agent).map((tool) => tool.name) : [],
            recentToolErrors,
          });
        },
      }),
    ),
    ctx.tools.register(
      defineTool({
        name: "gea_capabilities",
        description:
          "查看已配置的 GEA 业务模块和当前会话证据索引。证据编号可交给 gea_evidence_read 读取；配置与工具可见不代表业务授权。",
        parameters: {},
        output,
        isConcurrencySafe: () => false,
        async execute(_args, exec) {
          if (!exec.agent || !profileOf(exec.agent)) throw Error("GEA_BUSINESS_SESSION_REQUIRED");
          exec.signal.throwIfAborted();
          const snapshot = executionState.snapshot(exec.agent);
          return JSON.stringify({
            preset: presetOf(exec.agent),
            modulesAreConfiguredNotAuthorized: true,
            evidence: snapshot.evidence.map((evidenceId) => ({
              evidenceId,
              tool: JSON.parse(snapshot.receipts.get(evidenceId)!).tool,
            })),
            modules: capability
              .readModules()
              .filter((module) => !module.data?.mock)
              .map((module) => ({
                name: module.label,
                consumerCode: module.data!.consumerCode,
              })),
          });
        },
      }),
    ),
  );
  offs.push(
    ctx.tools.register(
      defineTool({
        name: "gea_evidence_read",
        description:
          "仅在nextRead非空时续读未展示业务行；完整结果直接使用。缺少证据编号时通过 gea_capabilities 获取当前会话证据索引。默认结构化结果，原始审计需format=raw。回读不重新查询，不改变权限或数据覆盖。",
        parameters: {
          format: {
            type: "string",
            enum: ["structured", "raw"],
            description: "默认structured；raw仅审计原始包，不能用它替代已展示的业务行。",
          },
          reload: {
            type: "boolean",
            description: "明确需要重新展示已读视图时使用，不重新查询。",
          },
          dataset: {
            type: "string",
            description:
              "使用evidenceDatasets的key/nextRead读取业务行；省略时返回结构化业务结果或索引。",
          },
          datasetId: {
            type: "string",
            description: "dataset的兼容别名，取evidenceDatasets.key；优先直接照nextRead调用。",
          },
          rowOffset: {
            type: "integer",
            description: "dataset模式的0起点行偏移，默认0；不与字符offset混用。",
          },
          rowLimit: {
            type: "integer",
            description: "dataset模式每次1–100行，默认30；仍受响应大小限制。",
          },
          evidenceId: { type: "string", required: true },
          offset: { type: "integer", description: "字符偏移，0起点；默认0。" },
          limit: {
            type: "integer",
            description: "字符数1–6000；默认4000，不可传更大值。优先使用返回的nextRead。",
          },
        },
        output,
        isConcurrencySafe: () => true,
        async execute(args, exec) {
          return JSON.stringify(
            await executionState.read(executionState.execution(exec.token), args),
          );
        },
      }),
    ),
  );

  offs.push(ctx.tools.register(readUploadedFileTool(ctx)));

  refreshAll();
  ctx.inject(["systemPrompt"], (promptCtx) => {
    promptCtx.on("system-prompt/assemble", async (_assembly, context, next) => {
      const assembled = await next();
      const agent = context.agent as Agent | undefined;
      const profile = profileOf(agent);
      if (!agent || !profile) return assembled;
      const state = executionState.snapshot(agent);
      const nativePage =
        business.currentPageIdentity?.(agent.id)?.pageTool === "gea_workbench_apply";
      const tools = (context.toolStep?.declarations ?? ctx.tools.getAll(agent)).map(
        ({ name, description, parameters }) => ({ name, description, parameters }),
      );
      const guidance = [...Object.keys(TOOL_DESCRIPTIONS), "render_ui", "validate_dsh_ui"]
        .flatMap((name) => {
          const tool = ctx.tools.getRegistration(name, agent);
          if (!tool) return [];
          const display = businessToolDisplay(
            { ...tool, description: TOOL_DESCRIPTIONS[name] ?? tool.description },
            nativePage,
          );
          return [name + "：" + display.description];
        })
        .join("\n");
      let order = Math.max(0, ...assembled.sections.map((section) => section.order));
      const baseSections = currentShortageResource(profile.consumerCode)
        ? [
            ...assembled.sections,
            {
              name: "gea-current-shortage",
              order: ++order,
              text:
                CURRENT_SHORTAGE_ROUTING +
                (profile.consumerCode === "base-safety-stock"
                  ? "\n\n" + BASE_INVENTORY_ROUTING
                  : "") +
                (profile.consumerCode === "branch-inventory"
                  ? "\n\n" + BRANCH_INVENTORY_ROUTING
                  : ""),
            },
          ]
        : assembled.sections;
      const metricSections =
        profile.consumerCode === "order"
          ? [
              ...baseSections,
              { name: "gea-order-kpi", order: ++order, text: ORDER_KPI_ROUTING },
              { name: "gea-order-amendment", order: ++order, text: ORDER_AMENDMENT_ROUTING },
              { name: "gea-order-ontime", order: ++order, text: ORDER_ONTIME_ROUTING },
            ]
          : baseSections;
      const answerPolicy = moduleAnswerPolicy(presetOf(agent) ?? undefined);
      const answerSections = answerPolicy
        ? [
            ...metricSections,
            { name: "module-answer-evidence", order: ++order, text: answerPolicy },
          ]
        : metricSections;
      const policySections =
        presetOf(agent) === AGED_INVENTORY_AGENT_CODE
          ? [
              ...answerSections,
              {
                name: "gea-aged-openbkn",
                order: ++order,
                text: `需要实时大日期库存数据时，使用 ${AGED_OPENBKN_TOOL} 获取当前 GEA 账号和 Agent 获准的 OpenBKN 工具清单。用返回的实际工具定义执行大日期库存筛选 Skill。本会话使用 GEA 网关，忽略技能中的本地 MCP 连接步骤。问答使用获准的对象查询。完整报告直接调用 gea_aged_prepare_report，固定工具内部独立检查 run_cypher 并管理交互，不依据问答工具列表判断报告是否可用。准备成功后按 Skill 并行取证，四个分支核验通过后调用 gea_aged_finish_report。每条链路按实际可用工具和回执交付，保留权限错误和证据缺口。`,
              },
            ]
          : answerSections;
      const sections = guidance
        ? [...policySections, { name: "gea-tool-guidance", order: ++order, text: guidance }]
        : policySections;
      const measurement = promptMeasurement(
        sections.map((section) => section.text).join("\n\n"),
        tools,
      );
      console.info(
        JSON.stringify({
          event: "GEA_PROMPT_BUDGET",
          preset: presetOf(agent),
          ...measurement,
          resultChars: state.returned,
        }),
      );
      const pageContext = modulePagePrompt(business, agent.id);
      return {
        ...assembled,
        sections: pageContext
          ? [...sections, { name: "current-module-page", order: ++order, text: pageContext }]
          : sections,
      };
    });
  });
  return () => {
    for (const off of offs.reverse()) off();
    for (const state of states.values()) state.dispose?.();
    states.clear();
    executionState.dispose();
  };
}
