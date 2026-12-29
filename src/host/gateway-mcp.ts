import { readMcpTrace, withMcpTrace } from "./mcp-trace.ts";
import { retryingFetch } from "./http-attempt.ts";
import { KNOWLEDGE_METHODS, KNOWLEDGE_SOURCE } from "./knowledge-mcp.ts";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { prepareGatewaySession } from "./gateway-session.ts";
import { createParser } from "eventsource-parser";
import { readMcpResponseText, readMcpHttpFailure } from "./mcp-response.ts";
import { readableError, throwIfAborted } from "../shared/abort.ts";
import { parseAuthorizedResources, type ResourceReader } from "./authorized-resources.ts";
export type GatewayMcpTransport = {
  url: string;
  fetch: typeof fetch;
  authorizedResources: ResourceReader;
  readonly maxResponseBytes?: number;
};

type GatewayMcpRouting = {
  cubeMcpCode?: string;
  dedicatedMcpCode?: string;
  maxResponseBytes?: number;
};

const nonempty = (value: unknown): value is string =>
  typeof value === "string" && value.trim().length > 0;

const routeKey = z.string().refine(nonempty);
const toolPage = z.array(
  z.looseObject({
    name: routeKey,
    _meta: z.looseObject({ sourceCode: routeKey, sourceType: z.string().optional() }),
  }),
);
type DiscoveredTool = z.infer<typeof toolPage>[number];

const cubeTools = new Set(["query_business_data", "inspect_cube_model", "inspect_cube_views"]);

function candidatesFor(name: string, tools: DiscoveredTool[], sources: GatewayMcpRouting) {
  const from = (code: string | undefined) =>
    tools.filter(({ _meta }) => _meta.sourceType === "MCP" && _meta.sourceCode === code);
  if (sources.dedicatedMcpCode) return from(sources.dedicatedMcpCode);
  if (KNOWLEDGE_METHODS.some((method) => method === name)) return from(KNOWLEDGE_SOURCE);
  if (cubeTools.has(name)) return from(sources.cubeMcpCode);
  if (tools.length > 1) {
    const configured = from(sources.cubeMcpCode);
    if (configured.length) return configured;
  }
  return tools;
}

function gatewayToolCatalog(sources: GatewayMcpRouting) {
  const routes = new Map<string, string | null>();
  let pending: { cursor: string; tools: DiscoveredTool[]; seen: Set<string> } | undefined;
  let revision = 0;

  function beginPage(cursor: unknown) {
    if (cursor && cursor !== pending?.cursor) throw Error("GEA_MCP_TOOL_CURSOR_INVALID");
    const previous = cursor ? pending : undefined;
    const tools: DiscoveredTool[] = previous?.tools ?? [];
    const seen = previous?.seen ?? new Set<string>();
    const current = ++revision;
    pending = undefined;
    routes.clear();

    return (raw: unknown[], nextCursor: unknown) => {
      if (current !== revision) throw Error("GEA_MCP_DISCOVERY_SUPERSEDED");
      const page = toolPage.safeParse(raw);
      if (!page.success) throw Error("GEA_MCP_TOOL_ROUTE_INVALID");
      for (const tool of page.data) tools.push(tool);
      if (nextCursor) {
        if (typeof nextCursor !== "string" || seen.has(nextCursor))
          throw Error("GEA_MCP_TOOL_CURSOR_INVALID");
        seen.add(nextCursor);
        pending = { cursor: nextCursor, tools, seen };
        return [];
      }
      const selected = new Set<DiscoveredTool>();
      for (const [name, group] of Map.groupBy(tools, (tool) => tool.name)) {
        const [tool, ...others] = candidatesFor(name, group, sources);
        if (!tool) continue;
        if (others.some((other) => !isDeepStrictEqual(tool, other))) {
          routes.set(name, null);
          continue;
        }
        routes.set(name, tool._meta.sourceCode);
        selected.add(tool);
      }
      return !cursor && selected.size === raw.length
        ? raw
        : tools.filter((tool) => selected.has(tool));
    };
  }

  return {
    beginPage,
    sourceFor(name: string) {
      const code = routes.get(name);
      if (code === null) throw Error("GEA_MCP_TOOL_ROUTE_AMBIGUOUS");
      return code;
    },
  };
}

export class GatewayMcpToolUnavailable extends Error {
  readonly code = "GEA_MCP_TOOL_UNAVAILABLE";
  readonly toolName: string;
  readonly sourceCode: string;
  constructor(toolName: string, sourceCode: string) {
    super(
      `GEA_MCP_TOOL_UNAVAILABLE: 当前业务会话的授权工具列表未返回 ${toolName}（来源 ${sourceCode}），未发起该工具调用。请核对本环境的能力发布、人员和 Consumer 授权；工具注册可发现不代表当前会话已获准。不要换身份或旧来源重试。`,
    );
    this.toolName = toolName;
    this.sourceCode = sourceCode;
  }
}

function retryAfterMs(headers: Headers): number | undefined {
  const raw = headers.get("Retry-After")?.trim();
  if (!raw) return undefined;
  if (/^\d+$/.test(raw)) return Number(raw) * 1000;
  const at = Date.parse(raw);
  return Number.isNaN(at) ? undefined : Math.max(0, at - Date.now());
}

export async function prepareGatewayMcp(
  base: string,
  auth: { token: string; tenantId: string },
  consumer: { consumerType: "AGENT" | "CLIENT_APP"; consumerCode: string },
  identity: AbortSignal,
  timeoutMs: number,
  fetchImpl: typeof fetch = fetch,
  routing: GatewayMcpRouting & { setupSignal?: AbortSignal } = {},
): Promise<GatewayMcpTransport> {
  const setup = AbortSignal.any([identity, ...(routing.setupSignal ? [routing.setupSignal] : [])]);
  const meta = await prepareGatewaySession(base, auth, consumer, setup, timeoutMs, fetchImpl);
  throwIfAborted(setup);
  return gatewayMcpTransport(base, meta, identity, timeoutMs, fetchImpl, routing);
}
export function gatewayMcpTransport(
  base: string,
  meta: {
    sessionId: string;
    conversationId: string;
    delegationToken: string;
    agentCode?: string;
  },
  identity: AbortSignal,
  timeoutMs: number,
  fetchImpl: typeof fetch = fetch,
  routing: GatewayMcpRouting = {},
): GatewayMcpTransport {
  if (routing.cubeMcpCode !== undefined && !nonempty(routing.cubeMcpCode))
    throw Error("GEA_MCP_CUBE_SOURCE_INVALID");
  const url = base + "/ai/gateway/mcp/proxy/mcp";
  const catalog = gatewayToolCatalog(routing);
  let discovered = false;
  const routeFor = (toolName: string): string => {
    const code = catalog.sourceFor(toolName);
    if (code) return code;
    if (discovered && routing.cubeMcpCode && cubeTools.has(toolName))
      throw new GatewayMcpToolUnavailable(toolName, routing.cubeMcpCode);
    throw Error("GEA_MCP_TOOL_ROUTE_REQUIRED");
  };
  const artifactRoutes = new Map<string, string>();
  let initializeBody: string | undefined;
  let transportSession: string | undefined;
  let reconnect: Promise<void> | undefined;

  const send = async (init: RequestInit): Promise<Response> => {
    const headers = new Headers(init.headers);
    try {
      return await fetchImpl(url, {
        ...init,
        headers,
        redirect: "error",
        signal: AbortSignal.any([
          identity,
          ...(init.signal ? [init.signal] : []),
          AbortSignal.timeout(timeoutMs),
        ]),
      });
    } catch (error) {
      throw readableError(error);
    }
  };
  const restore = async (headers: Headers) => {
    headers.delete("MCP-Session-Id");
    const response = await send({
      method: "POST",
      headers,
      body: initializeBody,
    });
    throwIfAborted(identity);
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error(`GEA_MCP_RECONNECT_HTTP_${response.status}`);
    }
    const session = response.headers.get("MCP-Session-Id");
    const result = await response.json();
    if (
      !session ||
      result.error ||
      result.result?.protocolVersion !== headers.get("MCP-Protocol-Version")
    )
      throw new Error("GEA_MCP_RECONNECT_REJECTED: 网关协议已变化，请重新登录建立连接。");
    headers.set("MCP-Session-Id", session);
    const ready = await send({
      method: "POST",
      headers,
      body: JSON.stringify({
        jsonrpc: "2.0",
        method: "notifications/initialized",
      }),
    });
    await ready.body?.cancel();
    throwIfAborted(identity);
    if (!ready.ok) throw new Error(`GEA_MCP_RECONNECT_HTTP_${ready.status}`);
    transportSession = session;
  };
  const gatewayFetch: typeof fetch = async (input, init) => {
    throwIfAborted(identity);
    const target = input instanceof Request ? input.url : String(input);
    if (target !== url) throw new Error("GEA_MCP_ENDPOINT_REJECTED");
    let body = init?.body;
    let method: string | undefined;
    let discovery: { id: unknown; select: ReturnType<typeof catalog.beginPage> } | undefined;
    let invocation: { id: unknown; code: string; name: string } | undefined;
    if (body !== undefined && body !== null) {
      if (typeof body !== "string") throw new Error("GEA_MCP_BODY_INVALID");
      const message = JSON.parse(body);
      if (Array.isArray(message) || !message || typeof message !== "object")
        throw new Error("GEA_MCP_BODY_INVALID");
      method = message.method;
      if (message.method === "tools/list")
        discovery = { id: message.id, select: catalog.beginPage(message.params?.cursor) };
      if (
        message.method === "resources/read" &&
        typeof message.params?.uri === "string" &&
        /^file:/i.test(message.params.uri.trim())
      )
        throw new Error(
          "GEA_MCP_LOCAL_RESOURCE: 本地 Skill 参考文件请使用 skill_reference_read，传入技能名和正文链接的相对路径；MCP 只读取该服务返回的资源 URI。",
        );
      if (
        ["tools/list", "tools/call", "resources/list", "resources/read"].includes(message.method)
      ) {
        message.params = { ...message.params, _meta: meta };
        if (message.method === "tools/call") {
          const mcpCode = routeFor(message.params.name);
          message.params._meta = { ...meta, mcpCode };
          invocation = {
            id: message.id,
            code: mcpCode,
            name: message.params.name,
          };
        } else if (message.method === "resources/read") {
          const code = artifactRoutes.get(message.params.uri);
          if (code) message.params._meta = { ...meta, mcpCode: code };
          else if (
            routing.cubeMcpCode &&
            String(message.params.uri).startsWith("data-artifact://gateway/")
          )
            throw Error("GEA_MCP_RESOURCE_ROUTE_REQUIRED");
        }
      }
      body = JSON.stringify(message);
    }
    const headers = new Headers(init?.headers);
    if (transportSession && method !== "initialize")
      headers.set("MCP-Session-Id", transportSession);
    const sentSession = headers.get("MCP-Session-Id");
    const attempt = retryingFetch((_input, options) => send(options ?? {}));
    let res = await attempt.fetch(url, { ...init, headers, body });
    if (method === "initialize" && res.ok) {
      initializeBody = body as string;
      transportSession = res.headers.get("MCP-Session-Id") ?? undefined;
    }

    if (
      res.status === 404 &&
      init?.method === "POST" &&
      method !== "initialize" &&
      invocation?.name !== "weknora_ask" &&
      sentSession &&
      initializeBody
    ) {
      await res.body?.cancel();
      if (sentSession === transportSession) {
        reconnect ??= restore(new Headers(headers)).finally(() => {
          reconnect = undefined;
        });
        await reconnect;
      }
      throwIfAborted(identity);
      throwIfAborted(init?.signal);
      headers.set("MCP-Session-Id", transportSession!);
      attempt.retry();
      res = await attempt.fetch(url, { ...init, headers, body });
    }
    throwIfAborted(identity);
    if (!res.ok && init?.method === "POST") {
      const gatewayTrace = KNOWLEDGE_METHODS.some((name) => name === invocation?.name)
        ? readMcpTrace(res.headers)
        : {};
      const businessFailure = await readMcpHttpFailure(
        res,
        AbortSignal.any([identity, ...(init?.signal ? [init.signal] : [])]),
        routing.maxResponseBytes,
      );
      if (businessFailure) {
        if (res.status === 429 && !("retryAfterMs" in businessFailure)) {
          const waitMs = retryAfterMs(res.headers);
          if (waitMs !== undefined) {
            Object.assign(businessFailure, { retryAfterMs: waitMs });
            businessFailure.message += ` 服务端提示等待${Math.ceil(waitMs / 1000)}秒。`;
          }
        }
        throw withMcpTrace(businessFailure, gatewayTrace);
      }

      if (res.status === 429) {
        const waitMs = retryAfterMs(res.headers);
        throw withMcpTrace(
          Object.assign(
            new Error(
              `GEA_MCP_RATE_LIMITED: 网关限流（HTTP 429）${
                waitMs === undefined ? "" : `，建议等 ${Math.ceil(waitMs / 1000)} 秒再试`
              }。请降低并发或缩小查询范围后再来，不要原样立刻重试。`,
            ),
            {
              code: "GEA_MCP_RATE_LIMITED",
              httpStatus: res.status,
              retryable: true,
              ...(waitMs === undefined ? {} : { retryAfterMs: waitMs }),
            },
          ),
          gatewayTrace,
        );
      }
      throw withMcpTrace(
        Object.assign(
          new Error(`GEA_MCP_HTTP_${res.status}: 网关请求失败，未取得有效结果，不自动重试。`),
          {
            code: `GEA_MCP_HTTP_${res.status}`,
            httpStatus: res.status,
            retryable: false,
          },
        ),
        gatewayTrace,
      );
    }

    if ((discovery || (invocation && invocation.code !== KNOWLEDGE_SOURCE)) && res.ok) {
      const text = await readMcpResponseText(
        res,
        AbortSignal.any([identity, ...(init?.signal ? [init.signal] : [])]),
        routing.maxResponseBytes,
      );
      throwIfAborted(identity);
      const messages: unknown[] = [];
      if (res.headers.get("content-type")?.includes("text/event-stream")) {
        createParser({
          onEvent: (event) => messages.push(JSON.parse(event.data)),
        }).feed(text);
      } else {
        messages.push(JSON.parse(text));
      }
      let discoveryFiltered = false;
      for (const value of messages) {
        if (!value || typeof value !== "object") continue;
        if (!("id" in value)) continue;
        if (invocation && value.id === invocation.id) {
          const result = value as {
            result?: {
              isError?: boolean;
              content?: Array<{ type?: string; uri?: string }>;
            };
          };
          if (result.result?.isError !== true && Array.isArray(result.result?.content))
            for (const item of result.result.content)
              if (item.type === "resource_link" && nonempty(item.uri)) {
                const existing = artifactRoutes.get(item.uri);
                if (existing && existing !== invocation.code)
                  throw Error("GEA_MCP_RESOURCE_ROUTE_AMBIGUOUS");
                artifactRoutes.set(item.uri, invocation.code);
              }
        }
        if (!discovery || value.id !== discovery.id || !("result" in value)) continue;
        const result = value.result;
        if (
          !result ||
          typeof result !== "object" ||
          !("tools" in result) ||
          !Array.isArray(result.tools)
        )
          continue;
        const selectedTools = discovery.select(
          result.tools,
          "nextCursor" in result ? result.nextCursor : undefined,
        );
        discoveryFiltered ||= selectedTools !== result.tools;
        result.tools = selectedTools;
        discovered = true;
      }
      if (discovery && discoveryFiltered) {
        const headers = new Headers(res.headers);
        headers.delete("content-length");
        headers.delete("content-encoding");
        return new Response(
          headers.get("content-type")?.includes("text/event-stream")
            ? messages
                .map((message) => "event: message\ndata: " + JSON.stringify(message) + "\n\n")
                .join("")
            : JSON.stringify(messages[0]),
          { status: res.status, headers },
        );
      }

      const headers = new Headers(res.headers);
      headers.delete("content-length");
      headers.delete("content-encoding");
      return new Response(text, { status: res.status, headers });
    }
    return res;
  };
  const authorizedResources: ResourceReader = async (toolName, signal) => {
    throwIfAborted(identity);
    throwIfAborted(signal);
    const mcpCode = routeFor(toolName);
    const response = await fetchImpl(base + "/ai/gateway/mcp/proxy/resources", {
      method: "POST",
      redirect: "error",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
      },
      body: JSON.stringify({ ...meta, mcpCode, toolName }),
      signal: AbortSignal.any([identity, signal, AbortSignal.timeout(timeoutMs)]),
    });
    throwIfAborted(identity);
    throwIfAborted(signal);
    if (response.status === 429) {
      const retryAfter = retryAfterMs(response.headers);
      await response.body?.cancel();
      throw Object.assign(
        Error(
          `GEA_RESOURCE_DISCOVERY_RATE_LIMITED: ${retryAfter === undefined ? "遵循 Retry-After" : "至少等待 " + Math.ceil(retryAfter / 1000) + " 秒"}，停止本次资源发现，不立即重试。`,
        ),
        { retryAfterMs: retryAfter },
      );
    }
    if (!response.ok) {
      await response.body?.cancel();
      throw Error("GEA_RESOURCE_DISCOVERY_HTTP_" + response.status);
    }
    let payload: unknown;
    try {
      payload = await response.json();
    } catch {
      throw Error("GEA_RESOURCE_DISCOVERY_INVALID_JSON");
    }
    throwIfAborted(identity);
    throwIfAborted(signal);
    return parseAuthorizedResources(payload, `MCP_TOOL:${mcpCode}:${toolName}`);
  };
  return {
    url,
    fetch: gatewayFetch,
    authorizedResources,
    maxResponseBytes: routing.maxResponseBytes,
  };
}
