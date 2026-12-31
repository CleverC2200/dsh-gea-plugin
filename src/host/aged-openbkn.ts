import { defineTool } from "@deepseek-ai/dsh-tools";
import type { Context } from "@deepseek-ai/cordis";
import { assertBusinessResourceAvailable } from "./business-identity.ts";
import type { Business } from "./business.ts";
import {
  gatewayToolDefinition,
  openGatewayMcp,
  type GatewayMcpClient,
} from "./gateway-mcp-client.ts";
import {
  AGED_INVENTORY_AGENT_CODE,
  AGED_OPENBKN_TOOL,
  OPENBKN_METHODS,
} from "./aged-openbkn-contract.ts";

export function registerAgedOpenBkn(ctx: Context, business: Business): () => void {
  let connections = new WeakMap<object, GatewayMcpClient>();
  const removeTool = ctx.tools.register(
    defineTool({
      name: AGED_OPENBKN_TOOL,
      description:
        "通过 GEA 授权访问大日期库存 OpenBKN。每轮首次调用省略 toolName 获取获准的工具及参数。随后用同一工具提交 toolName 和 argumentsJson，按定义开始和结束 Interaction。用于库存快照筛选和原生对象只读查询。遇到权限拒绝时报告原错误及返回的申请入口，停止相关调用。",
      parameters: {
        toolName: { type: "string", enum: OPENBKN_METHODS },
        argumentsJson: { type: "string", description: "原生 OpenBKN 工具参数的 JSON 对象" },
      },
      output: {
        schema: { type: "string" },
        render: (_args, value) => [{ type: "text", text: value }],
      },
      isConcurrencySafe: () => false,
      async execute({ toolName, argumentsJson }, exec) {
        const session = exec.agent?.session;
        const preset = () =>
          session ? ctx.sessionProjections.stateOf(session, "agentPreset") : undefined;
        if (!session || preset() !== AGED_INVENTORY_AGENT_CODE)
          throw Error("GEA_AGED_INVENTORY_PRESET_REQUIRED");
        if (!toolName && argumentsJson !== undefined) throw Error("GEA_OPENBKN_TOOL_REQUIRED");
        const args: unknown = argumentsJson === undefined ? {} : JSON.parse(argumentsJson);
        if (!args || typeof args !== "object" || Array.isArray(args))
          throw Error("GEA_OPENBKN_ARGUMENTS_INVALID");
        const current = connections;
        const verifySession = () => {
          exec.signal.throwIfAborted();
          if (current !== connections || preset() !== AGED_INVENTORY_AGENT_CODE)
            throw Error("GEA_OPENBKN_SESSION_CHANGED");
        };
        await assertBusinessResourceAvailable(ctx, AGED_INVENTORY_AGENT_CODE, exec.signal);
        verifySession();
        if (!toolName) current.delete(session);
        let module = current.get(session);
        if (!module) {
          const transport = await business
            .openMcpConnection(
              { consumerType: "AGENT", consumerCode: AGED_INVENTORY_AGENT_CODE },
              exec.signal,
            )
            .catch((error: unknown) => {
              if (
                error instanceof Error &&
                "code" in error &&
                error.code === "AGENT_ACCESS_DENIED" &&
                "accessDecisionStage" in error &&
                error.accessDecisionStage === "AGENT"
              )
                throw Object.assign(
                  Error(
                    "AGENT_ACCESS_DENIED: GEA 拒绝启动大日期库存 Agent。请核对 aged-inventory 的发布状态及当前账号的 Agent 使用授权。",
                    { cause: error },
                  ),
                  { code: error.code, retryable: false },
                );
              throw error;
            });
          module = await openGatewayMcp(transport, exec.signal, OPENBKN_METHODS);
          verifySession();
          if (!module.tools().length)
            throw Error(
              "GEA_OPENBKN_TOOLS_NOT_AUTHORIZED: 当前大日期库存 Agent 没有获准的 OpenBKN 工具。请核对当前环境的接入授权。",
            );
          current.set(session, module);
        }
        if (!toolName)
          return JSON.stringify({ tools: module.tools().map(gatewayToolDefinition) });
        const result = await module.call(toolName, args as Record<string, unknown>, exec.signal);
        verifySession();
        return result;
      },
    }),
  );
  const unwatch = business.watchIdentity(() => {
    connections = new WeakMap();
  });
  return () => {
    unwatch();
    removeTool();
  };
}
