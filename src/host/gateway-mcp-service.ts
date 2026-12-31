import { createHash } from "node:crypto";
import type { Agent } from "@deepseek-ai/dsh-agent";
import type { Context } from "@deepseek-ai/cordis";
import type { Business } from "./business.ts";
import { cubeAllowed, resolveCubeAccess, sameCubeAccess } from "./cube-access.ts";
import { throwIfAborted, readableError } from "../shared/abort.ts";
import { gatewaySessionExpired, stopExpiredGateway } from "./agent-tools.ts";
import { gatewayToolDefinition, type GatewayMcpTool } from "./gateway-mcp-client.ts";
import { isDeepStrictEqual } from "node:util";
import { cubeKpiResultMeaning } from "./kpi-result-meaning.mjs";
import { knowledgeArguments, knowledgeSelection } from "./knowledge-mcp.ts";
import {
  latestUserQuestion,
  simpleKpiPlan,
  terminalCubeFailure,
  validateSimpleKpiQuery,
} from "./simple-kpi-query.ts";
import {
  inheritModuleCubeScope,
  moduleScopeSignature,
  moduleCubeScopeReceipt,
} from "./module-page-scope.ts";

export function createGatewayMcpService(ctx: Context, business: Business) {
  type Grant = {
    access: ReturnType<typeof resolveCubeAccess>;
    tools: ReadonlyMap<string, GatewayMcpTool>;
    owner: object;
  };
  let grants = new Map<string, Grant>();
  const allows = (sessionId: string, name?: string) => {
    if (name === undefined) return cubeAllowed(ctx, business, sessionId);
    const grant = grants.get(sessionId);
    if (!grant?.tools.has(name)) return false;
    if (name === "weknora_ask" && !grant.tools.has("weknora_list_knowledge_bases")) return false;
    try {
      return sameCubeAccess(grant.access, resolveCubeAccess(ctx, business, sessionId));
    } catch {
      return false;
    }
  };
  return {
    authorization: (id: string) => {
      const grant = grants.get(id);
      if (!grant?.tools.size || !cubeAllowed(ctx, business, id)) return;
      if (sameCubeAccess(grant.access, resolveCubeAccess(ctx, business, id))) return grant;
    },
    version: 2 as const,
    authenticated: () => business.status().authenticated,
    identitySignal: () => business.identitySignal(),
    watch: (listener: () => void) => {
      const offs = [
        business.watchIdentity(listener),
        ...(ctx.agentResources.watch ? [ctx.agentResources.watch(listener)] : []),
        ...(ctx.userAgents ? [ctx.userAgents.watch(listener)] : []),
        ...(
          ["agent/created", "agent/disposed", "agent-preset/selected", "skills/change"] as const
        ).map((event) => ctx.on(event, listener)),
      ];
      return () => offs.forEach((off) => off());
    },
    allows,
    listTools: async (signal: AbortSignal, refreshSessions: readonly string[] = []) => {
      signal = AbortSignal.any([signal, business.identitySignal()]);
      throwIfAborted(signal);
      const refreshed = new Set<string>();
      for (const id of refreshSessions) {
        if (cubeAllowed(ctx, business, id))
          refreshed.add(resolveCubeAccess(ctx, business, id).consumerCode);
      }
      const available = new Map<string, { access: Grant["access"]; tools: GatewayMcpTool[] }>();
      let failure: unknown;
      const discovered = new Map<string, GatewayMcpTool>();
      const conflicts = new Set<string>();
      for (const agent of ctx.agents.list()) {
        if (!cubeAllowed(ctx, business, agent.id)) continue;
        try {
          const access = resolveCubeAccess(ctx, business, agent.id);
          const consumer = access.consumerCode;
          const ownedSignal = AbortSignal.any([
            signal,
            access.sourceSignal,
            ...(access.associationSignal ? [access.associationSignal] : []),
          ]);
          const module = await business.capture.run(agent.id, "MCP 工具发现", () =>
            business.moduleMcp(consumer, ownedSignal, refreshed.delete(consumer)),
          );
          throwIfAborted(signal);
          if (!sameCubeAccess(access, resolveCubeAccess(ctx, business, agent.id)))
            throw Error("GEA_MCP_EXECUTION_OWNER_CHANGED");
          const tools = module.tools();
          available.set(agent.id, { access, tools });
          for (const tool of tools) {
            if (conflicts.has(tool.name)) continue;
            const previous = discovered.get(tool.name);
            if (!previous) discovered.set(tool.name, tool);
            else if (!isDeepStrictEqual(previous.inputSchema, tool.inputSchema)) {
              conflicts.add(tool.name);
              discovered.delete(tool.name);
            }
          }
        } catch (error) {
          throwIfAborted(signal);
          failure ??= error;
        }
      }
      const next = new Map<string, Grant>();
      for (const [id, { access, tools }] of available) {
        const definitions = new Map(
          tools
            .filter((tool) => !conflicts.has(tool.name))
            .map((tool) => [tool.name, structuredClone(tool)]),
        );
        const prior = grants.get(id);
        const compatible =
          prior &&
          sameCubeAccess(access, prior.access) &&
          [...prior.tools].every(([name, tool]) => isDeepStrictEqual(definitions.get(name), tool));
        next.set(
          id,
          compatible && prior.tools.size === definitions.size
            ? prior
            : { access, tools: definitions, owner: compatible ? prior.owner : {} },
        );
      }
      grants = next;
      if (conflicts.size && !discovered.size) throw Error("GEA_MCP_SCHEMA_CONFLICT");
      if (!grants.size && failure) throw failure;
      return [...discovered.values()].map(gatewayToolDefinition);
    },
    call: async (
      sessionId: string,
      name: string,
      args: Record<string, unknown>,
      signal: AbortSignal,
    ) =>
      business.capture.retrying((retry) =>
        business.capture.run(sessionId, "MCP " + name, async () => {
          const requestedSignal = signal;
          const grant = grants.get(sessionId);
          if (!grant || !allows(sessionId, name)) throw Error("GEA_MCP_TOOL_UNAVAILABLE");
          const access = resolveCubeAccess(ctx, business, sessionId);
          const simple =
            name === "query_business_data" || name === "inspect_cube_model"
              ? simpleKpiPlan(
                  latestUserQuestion(
                    ctx.agents
                      .get(sessionId as Parameters<typeof ctx.agents.get>[0])
                      ?.session.snapshotEvents?.(),
                  ),
                )
              : undefined;
          signal = AbortSignal.any([
            signal,
            ...(simple ? [AbortSignal.timeout(30000)] : []),
            access.identity,
            access.sourceSignal,
            ...(access.associationSignal ? [access.associationSignal] : []),
          ]);
          const consumer = access.consumerCode;
          const stopped = business.turnStopped(sessionId);
          if (stopped) throw Error(`GEA_TURN_STOPPED: ${stopped}`);
          if (simple && name === "query_business_data") validateSimpleKpiQuery(simple, args);
          if (name === "inspect_cube_model") business.invalidateModuleMcp(consumer);
          const scopedArgs =
            name === "query_business_data"
              ? inheritModuleCubeScope(business, sessionId, args)
              : args;
          const scopeSignature = moduleScopeSignature(business, sessionId);
          const assertCurrent = () => {
            throwIfAborted(signal);
            if (!sameCubeAccess(access, resolveCubeAccess(ctx, business, sessionId)))
              throw Error("GEA_MCP_EXECUTION_OWNER_CHANGED");
            if (grants.get(sessionId)?.owner !== grant.owner || !allows(sessionId, name))
              throw Error("GEA_MCP_TOOL_UNAVAILABLE");
            const stopped = business.turnStopped(sessionId);
            if (stopped) throw Error(`GEA_TURN_STOPPED: ${stopped}`);
            if (
              name === "query_business_data" &&
              scopeSignature !== moduleScopeSignature(business, sessionId)
            )
              throw Error("GEA_PAGE_SCOPE_CHANGED: 查询期间页面范围已变，本次结果不用于新页面。");
          };
          let module: Awaited<ReturnType<Business["moduleMcp"]>> | undefined;
          for (let attempt = 0; ; attempt++) {
            try {
              assertCurrent();
              module ??= await business.moduleMcp(consumer, signal);
              assertCurrent();
              const connected = module;
              const validateModule = () => {
                const actual = connected.tools();
                const names =
                  name === "weknora_ask" ? [name, "weknora_list_knowledge_bases"] : [name];
                for (const required of names) {
                  const matches = actual.filter((tool) => tool.name === required);
                  if (!matches.length) throw Error("GEA_MCP_TOOL_UNAVAILABLE");
                  if (
                    matches.length !== 1 ||
                    !isDeepStrictEqual(grant.tools.get(required), matches[0])
                  )
                    throw Error("GEA_MCP_TOOL_DEFINITION_CHANGED");
                }
              };
              validateModule();
              if (name === "weknora_ask") {
                knowledgeArguments(name, args);
                const catalog = await module.call("weknora_list_knowledge_bases", {}, signal);
                assertCurrent();
                knowledgeSelection(catalog, args);
                validateModule();
              }
              const result = await module.call(name, scopedArgs, signal);
              assertCurrent();
              validateModule();
              return name === "query_business_data"
                ? cubeKpiResultMeaning(moduleCubeScopeReceipt(business, sessionId, result))
                : result;
            } catch (error) {
              const current =
                !signal.aborted &&
                cubeAllowed(ctx, business, sessionId) &&
                sameCubeAccess(access, resolveCubeAccess(ctx, business, sessionId));
              if (
                attempt === 0 &&
                current &&
                error instanceof Error &&
                "code" in error &&
                (error.code === "AI_GATEWAY_SESSION_MAX_LIFETIME_EXCEEDED" ||
                  error.code === "AI_GATEWAY_SESSION_EXPIRED")
              ) {
                assertCurrent();
                retry();
                business.invalidateModuleMcp(consumer, module);
                module = await business.moduleMcp(consumer, signal);
                continue;
              }
              if (
                name === "weknora_ask" &&
                ((error instanceof Error && "code" in error && error.code === "GEA_MCP_HTTP_404") ||
                  gatewaySessionExpired(error))
              )
                business.invalidateModuleMcp(consumer, module);
              const expired = current
                ? stopExpiredGateway(business, consumer, sessionId, error, module)
                : undefined;
              if (expired) throw expired;
              if (
                (name === "query_business_data" || name === "inspect_cube_model") &&
                terminalCubeFailure(error) &&
                !requestedSignal.aborted &&
                cubeAllowed(ctx, business, sessionId) &&
                sameCubeAccess(access, resolveCubeAccess(ctx, business, sessionId))
              )
                business.stopTurn(
                  sessionId,
                  "Cube查询失败或超时，本轮不再重复请求；请直接说明未取得有效结果。",
                );
              throw readableError(error);
            }
          }
        }),
      ),
  };
}

export function mountGatewayMcp(ctx: Context, business: Business) {
  const { authorization, ...service } = createGatewayMcpService(ctx, business);
  type Grant = NonNullable<ReturnType<typeof authorization>>;
  const retained = new WeakMap<Agent, Grant | "clean" | "unverified">();
  const suspended = new Map<string, { digest: string; grant: Grant }>();
  const resume = new WeakMap<Agent, Grant>();
  const proposed = new WeakMap<Agent, Grant | undefined>();
  const digest = (agent: Agent) => {
    const { header } = agent.session;
    const events = agent.session.snapshotEvents();
    const history = events.at(-1)?.type === "session/end-seed" ? events.slice(0, -1) : events;
    return createHash("sha256")
      .update(
        JSON.stringify([{ ...header, delegationDepth: header.delegationDepth ?? 0 }, history]),
      )
      .digest("hex");
  };
  ctx.on("agent/disposed", ({ agent }) => {
    const grant = retained.get(agent);
    if (!grant || typeof grant === "string" || grant.access.identity.aborted) return;
    suspended.set(agent.id, { digest: digest(agent), grant });
  });
  ctx.on("agent/created", ({ agent, source }) => {
    const prior = suspended.get(agent.id);
    suspended.delete(agent.id);
    if (source === "resume" && prior && prior.digest === digest(agent))
      resume.set(agent, prior.grant);
    return undefined;
  });
  ctx.effect(() =>
    business.watchIdentity(() => {
      for (const [id, { grant }] of suspended)
        if (grant.access.identity.aborted) suspended.delete(id);
    }),
  );
  const current = (agent: Agent) => {
    const grant = authorization(agent.id);
    if (!retained.has(agent)) {
      const prior = resume.get(agent);
      const restored = agent.session
        .snapshotEvents()
        .some(
          (event) =>
            ["request/header", "system/message", "tool/call", "tool/ptc-dispatch"].includes(
              event.type,
            ) && /mcp__gea[-_]gateway__/.test(JSON.stringify(event.data)),
        );
      if (prior && !grant) return false;
      if (
        prior &&
        grant &&
        sameCubeAccess(prior.access, grant.access) &&
        isDeepStrictEqual(prior.tools, grant.tools)
      )
        retained.set(agent, grant);
      else retained.set(agent, prior || restored ? "unverified" : "clean");
    }
    const previous = retained.get(agent);
    if (previous === "unverified")
      throw Error("GEA_MCP_HISTORY_OWNER_UNVERIFIED: 无法确认历史工具的身份及授权，请新建对话。");
    if (previous === "clean") return true;
    if (!previous || !grant) return false;
    return (
      previous.owner === grant.owner ||
      (sameCubeAccess(previous.access, grant.access) &&
        isDeepStrictEqual(previous.tools, grant.tools))
    );
  };
  ctx.on("system-prompt/assemble", async (_assembly, { agent, toolStep }, next) => {
    if (agent && toolStep) proposed.set(agent, authorization(agent.id));
    return next();
  });
  ctx.on(
    "agent/pre-step",
    async ({ agent }, next) => {
      const decision = await next();
      if (decision.kind === "reject" || !current(agent)) return { kind: "reject" };
      const grant = authorization(agent.id);
      if (!proposed.has(agent) || proposed.get(agent) !== grant) return { kind: "reject" };
      if (grant) retained.set(agent, grant);
      return decision;
    },
    { prepend: true },
  );
  ctx.on("llm/stream", async function* (options, next) {
    const agent = options.sessionId && ctx.agents.get(options.sessionId);
    const dashboardInsight =
      options.provider === "gea-analysis" &&
      options.purpose === "gea-dashboard-insight" &&
      options.tools?.length === 0;
    if (
      agent
        ? !current(agent) || (!dashboardInsight && proposed.get(agent) !== authorization(agent.id))
        : /mcp__gea[-_]gateway__/.test(JSON.stringify([options.tools, options.messages]))
    )
      throw Error("GEA_MCP_HISTORY_OWNER_CHANGED");
    yield* next();
  });
  ctx.tools.guard(({ name, agent }) =>
    /^mcp__gea[-_]gateway__/.test(name) && (!agent || !current(agent))
      ? "GEA_MCP_HISTORY_OWNER_CHANGED"
      : undefined,
  );
  ctx.provide("geaMcp", service);
}
