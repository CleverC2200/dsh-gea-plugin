import type { Context } from "@deepseek-ai/cordis";
import type { Business } from "./business.ts";
import { cubeAllowed, resolveCubeAccess, sameCubeAccess } from "./cube-access.ts";
import { throwIfAborted, readableError } from "../shared/abort.ts";
import { gatewaySessionExpired, stopExpiredGateway } from "./agent-tools.ts";
import type { GatewayMcpTool } from "./gateway-mcp-client.ts";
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
  type Grant = { access: ReturnType<typeof resolveCubeAccess>; names: Set<string> };
  let grants: Map<string, Grant> | undefined;
  const allows = (sessionId: string, name?: string) => {
    if (name === undefined) return cubeAllowed(ctx, business, sessionId);
    const grant = grants?.get(sessionId);
    if (!grant?.names.has(name)) return false;
    try {
      return sameCubeAccess(grant.access, resolveCubeAccess(ctx, business, sessionId));
    } catch {
      return false;
    }
  };
  return {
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
      const next = new Map<string, Grant>();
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
          for (const tool of tools) {
            if (conflicts.has(tool.name)) continue;
            const previous = discovered.get(tool.name);
            if (!previous) discovered.set(tool.name, tool);
            else if (!isDeepStrictEqual(previous.inputSchema, tool.inputSchema)) {
              conflicts.add(tool.name);
              discovered.delete(tool.name);
            }
          }
          next.set(agent.id, { access, names: new Set(tools.map((tool) => tool.name)) });
        } catch (error) {
          throwIfAborted(signal);
          failure ??= error;
        }
      }
      for (const grant of next.values()) for (const name of conflicts) grant.names.delete(name);
      grants = next;
      if (conflicts.size && !discovered.size) throw Error("GEA_MCP_SCHEMA_CONFLICT");
      if (!grants.size && failure) throw failure;
      return [...discovered.values()];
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
            if (grants && !allows(sessionId, name)) throw Error("GEA_MCP_TOOL_UNAVAILABLE");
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
              if (name === "weknora_ask") {
                knowledgeArguments(name, args);
                const catalog = await module.call("weknora_list_knowledge_bases", {}, signal);
                assertCurrent();
                knowledgeSelection(catalog, args);
              }
              const result = await module.call(name, scopedArgs, signal);
              assertCurrent();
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
