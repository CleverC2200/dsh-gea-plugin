import { httpAttempt, responseHeadersReceived, type AttemptInit } from "./http-attempt.ts";
import type { GeaRequestCapture } from "./request-capture.ts";
import type {
  ApiCatalogEntry,
  ApiLogRecord,
  ApiLogSnapshot,
  ApiLogContext,
  ApiReplayResult,
} from "@cleverc2200/dsh-agent-workbench/api-log";
export type {
  ApiReplayPolicy,
  ApiCatalogEntry,
  ApiLogRecord,
  ApiLogSnapshot,
  ApiLogContext,
  ApiReplayResult,
} from "@cleverc2200/dsh-agent-workbench/api-log";
import { randomUUID } from "node:crypto";
import { networkError } from "../shared/net-error.ts";

const DEFAULT_LIMIT = 500;
const BODY_LIMIT = 4 * 1024 * 1024;
const BODY_OMITTED = "[正文超过 4 MiB，未保存]";
const STREAM_OMITTED = "[流式响应正文未保存]";
const SENSITIVE_KEY =
  /^(?:authorization|proxy-authorization|cookies?|set-cookie|x-access-token|x-delegation-token|mcp[_-]?session[_-]?id|access[_-]?token|refresh[_-]?token|tokens?|secrets?|passwords?|client[_-]?(?:id|secret)|delegation[_-]?token|api[_-]?key|session[_-]?id|qrcode[_-]?id|credentials?|credential[_-]?id)$/i;

const METADATA_ONLY = new Set([
  "announcements.list",
  "announcements.detail",
  "auth.password",
  "auth.captcha",
  "auth.logout",
  "memory.personal",
  "plans.resubmit",
  "service.submit",
  "service.token",
  "plans.list",
  "plans.detail",
  "plans.version-skus",
  "plans.versions",
  "plans.logs",
]);
const METADATA_REPLAY_NOTE = "仅保留接口审计元数据，重试须使用原受控意图";

type CatalogDefinition = ApiCatalogEntry & {
  matches(method: string, path: string): boolean;
};

const endpoint = (
  entry: Omit<CatalogDefinition, "matches">,
  pattern: RegExp,
): CatalogDefinition => ({
  ...entry,
  ...(METADATA_ONLY.has(entry.id)
    ? { replayPolicy: "blocked" as const, replayNote: METADATA_REPLAY_NOTE }
    : {}),
  matches: (method, path) => {
    if (method !== entry.method) return false;
    const parts = path.split("/").filter(Boolean);
    return [path, ...parts.map((_, index) => "/" + parts.slice(index).join("/"))].some(
      (candidate) => pattern.test(candidate),
    );
  },
});

const safe = "只读请求，可在当前登录身份内直接重发";
const blocked = "包含登录、临时凭证、会话或流式上下文，不允许从日志中心重发";
const idempotent = "写请求仅可二次确认后按原请求体、请求 ID 和幂等键重发";

const CATALOG: CatalogDefinition[] = [
  endpoint(
    {
      id: "memory.personal",
      group: "个人记忆",
      name: "当前账号记忆",
      method: "POST",
      path: "/v1/memory/{action}",
      description: "仅保留个人记忆调用的状态与时间，不保存正文。",
      requestFields: [],
      replayPolicy: "blocked",
      replayNote: METADATA_REPLAY_NOTE,
    },
    /^\/v1\/memory\/(?:state|profile|profile-save|settings|list|get|recall|generate|update|delete|clear|operations)$/,
  ),
  ...[
    {
      id: "auth.password",
      name: "账号密码登录",
      method: "POST",
      path: "/sys/login",
      pattern: /^\/sys\/login$/,
    },
    {
      id: "auth.captcha",
      name: "获取图形验证码",
      method: "GET",
      path: "/sys/randomImage/{key}",
      pattern: /^\/sys\/randomImage\/[^/]+$/,
    },
    {
      id: "auth.logout",
      name: "退出登录",
      method: "POST",
      path: "/sys/logout",
      pattern: /^\/sys\/logout$/,
    },
  ].map(({ pattern, ...entry }) =>
    endpoint(
      {
        ...entry,
        group: "登录与身份",
        description: "仅保留认证请求状态，不保存凭据或正文。",
        requestFields: [],
        replayPolicy: "blocked",
        replayNote: blocked,
      },
      pattern,
    ),
  ),
  endpoint(
    {
      id: "auth.qrcode",
      group: "登录与身份",
      name: "获取登录二维码",
      method: "GET",
      path: "/sys/getLoginQrcode",
      description: "申请一次飞书扫码登录二维码。",
      requestFields: [],
      replayPolicy: "blocked",
      replayNote: blocked,
    },
    /^\/sys\/getLoginQrcode$/,
  ),
  endpoint(
    {
      id: "auth.poll",
      group: "登录与身份",
      name: "轮询扫码结果",
      method: "GET",
      path: "/sys/getQrcodeToken?qrcodeId={id}",
      description: "查询当前二维码的扫码与令牌状态。",
      requestFields: ["qrcodeId"],
      replayPolicy: "blocked",
      replayNote: blocked,
    },
    /^\/sys\/getQrcodeToken$/,
  ),
  endpoint(
    {
      id: "identity.profile",
      group: "登录与身份",
      name: "读取当前用户",
      method: "GET",
      path: "/sys/user/getUserInfo",
      description: "读取当前登录用户、租户和头像资料。",
      requestFields: [],
      replayPolicy: "safe",
      replayNote: safe,
    },
    /^\/sys\/user\/getUserInfo$/,
  ),
  endpoint(
    {
      id: "identity.permissions",
      group: "登录与身份",
      name: "读取权限代码",
      method: "GET",
      path: "/sys/permission/getPermCode",
      description: "读取当前用户实际拥有的权限代码。",
      requestFields: [],
      replayPolicy: "safe",
      replayNote: safe,
    },
    /^\/sys\/permission\/getPermCode$/,
  ),
  endpoint(
    {
      id: "notifications.list",
      group: "通知",
      name: "通知列表",
      method: "GET",
      path: "/api/v1/notifications",
      description: "分页读取当前用户通知，可按状态筛选。",
      requestFields: ["pageNo", "pageSize", "state"],
      replayPolicy: "safe",
      replayNote: safe,
    },
    /^\/api\/v1\/notifications$/,
  ),
  endpoint(
    {
      id: "notifications.detail",
      group: "通知",
      name: "通知详情",
      method: "GET",
      path: "/api/v1/notifications/{id}",
      description: "读取一条通知的完整内容。",
      requestFields: ["id"],
      replayPolicy: "safe",
      replayNote: safe,
    },
    /^\/api\/v1\/notifications\/[^/]+$/,
  ),
  endpoint(
    {
      id: "announcements.list",
      group: "通知",
      name: "通知公告列表",
      method: "GET",
      path: "/api/v1/announcements",
      description: "查询当前用户可见的通知公告。",
      requestFields: [],
      replayPolicy: "blocked",
      replayNote: blocked,
    },
    /^\/api\/v1\/announcements$/,
  ),
  endpoint(
    {
      id: "announcements.detail",
      group: "通知",
      name: "通知公告详情",
      method: "GET",
      path: "/api/v1/announcements/{id}",
      description: "读取当前用户可见的公告正文。",
      requestFields: [],
      replayPolicy: "blocked",
      replayNote: blocked,
    },
    /^\/api\/v1\/announcements\/[^/]+$/,
  ),
  endpoint(
    {
      id: "plans.list",
      group: "销售计划",
      name: "计划列表",
      method: "GET",
      path: "/sales-plan/plans",
      description: "按周期、组织和状态分页查询销售计划。",
      requestFields: [
        "periodId",
        "planTypeCode",
        "dealerCode",
        "areaCode",
        "provinceCode",
        "orgCode",
        "baseName",
        "status",
        "pageNo",
        "pageSize",
      ],
      replayPolicy: "safe",
      replayNote: safe,
    },
    /^\/sales-plan\/plans$/,
  ),
  endpoint(
    {
      id: "plans.version-skus",
      group: "销售计划",
      name: "版本 SKU",
      method: "GET",
      path: "/sales-plan/plans/versions/{versionId}/skus",
      description: "读取指定计划版本的完整 SKU 明细。",
      requestFields: ["versionId", "pageNo", "pageSize"],
      replayPolicy: "safe",
      replayNote: safe,
    },
    /^\/sales-plan\/plans\/versions\/[^/]+\/skus$/,
  ),
  endpoint(
    {
      id: "plans.action",
      group: "销售计划",
      name: "版本动作",
      method: "POST",
      path: "/sales-plan/plans/versions/{versionId}/actions",
      description: "保存、审批、驳回或提交节点纠偏决定。",
      requestFields: [
        "versionId",
        "expectedSnapshot",
        "expectedStatus",
        "action",
        "remark",
        "approvalRole",
        "adjustments",
      ],
      replayPolicy: "idempotent",
      replayNote: idempotent,
    },
    /^\/sales-plan\/plans\/versions\/[^/]+\/actions$/,
  ),
  endpoint(
    {
      id: "plans.versions",
      group: "销售计划",
      name: "计划版本",
      method: "GET",
      path: "/sales-plan/plans/{planId}/versions",
      description: "读取计划的历史版本。",
      requestFields: ["planId"],
      replayPolicy: "safe",
      replayNote: safe,
    },
    /^\/sales-plan\/plans\/[^/]+\/versions$/,
  ),
  endpoint(
    {
      id: "plans.logs",
      group: "销售计划",
      name: "审批日志",
      method: "GET",
      path: "/sales-plan/plans/{planId}/logs",
      description: "读取计划审批与操作日志。",
      requestFields: ["planId", "pageNo", "pageSize"],
      replayPolicy: "safe",
      replayNote: safe,
    },
    /^\/sales-plan\/plans\/[^/]+\/logs$/,
  ),
  endpoint(
    {
      id: "plans.compare",
      group: "销售计划",
      name: "版本比较",
      method: "GET",
      path: "/sales-plan/plans/{planId}/compare",
      description: "比较两个计划版本的 SKU 差异。",
      requestFields: ["planId", "fromVersionId", "toVersionId"],
      replayPolicy: "safe",
      replayNote: safe,
    },
    /^\/sales-plan\/plans\/[^/]+\/compare$/,
  ),
  endpoint(
    {
      id: "plans.detail",
      group: "销售计划",
      name: "计划详情",
      method: "GET",
      path: "/sales-plan/plans/{planId}",
      description: "读取当前版本、SKU、版本历史和审批上下文。",
      requestFields: ["planId"],
      replayPolicy: "safe",
      replayNote: safe,
    },
    /^\/sales-plan\/plans\/[^/]+$/,
  ),
  endpoint(
    {
      id: "workflow.session",
      group: "工作流",
      name: "申请工作流会话",
      method: "POST",
      path: "/ai/gateway/agent/session",
      description: "按当前身份申请销售计划工作流读取会话。",
      requestFields: ["agentCode", "channel", "conversationId", "requestId"],
      replayPolicy: "blocked",
      replayNote: blocked,
    },
    /^\/ai\/gateway\/agent\/session$/,
  ),
  endpoint(
    {
      id: "workflow.query",
      group: "工作流",
      name: "查询工作流配置",
      method: "POST",
      path: "/ai/gateway/sql/execute",
      description: "在临时委托会话中分页读取固定工作流配置。",
      requestFields: ["parameters", "pageNo", "pageSize", "includeTotal"],
      replayPolicy: "blocked",
      replayNote: blocked,
    },
    /^\/ai\/gateway\/sql\/execute$/,
  ),
  endpoint(
    {
      id: "model.credentials",
      group: "个人模型",
      name: "模型凭证列表",
      method: "GET",
      path: "/aidata/user-agent-credential/my/list",
      description: "读取当前用户可用的 Agent 模型凭证记录。",
      requestFields: ["pageNo", "pageSize"],
      replayPolicy: "safe",
      replayNote: safe,
    },
    /^\/aidata\/user-agent-credential\/my\/list$/,
  ),
  endpoint(
    {
      id: "model.claim",
      group: "个人模型",
      name: "领取模型凭证",
      method: "POST",
      path: "/aidata/user-agent-credential/my/claim",
      description: "领取一次短期模型访问凭证。",
      requestFields: ["id"],
      replayPolicy: "blocked",
      replayNote: blocked,
    },
    /^\/aidata\/user-agent-credential\/my\/claim$/,
  ),
  endpoint(
    {
      id: "model.metadata",
      group: "个人模型",
      name: "模型元数据",
      method: "GET",
      path: "/airag/airagModel/queryById",
      description: "补充查询模型显示名称。",
      requestFields: ["id"],
      replayPolicy: "safe",
      replayNote: safe,
    },
    /^\/airag\/airagModel\/queryById$/,
  ),
  endpoint(
    {
      id: "model.list",
      group: "个人模型",
      name: "模型服务列表",
      method: "GET",
      path: "/models",
      description: "向个人模型服务读取可用模型列表。",
      requestFields: [],
      replayPolicy: "safe",
      replayNote: safe,
    },
    /^\/models$/,
  ),
  endpoint(
    {
      id: "model.chat",
      group: "个人模型",
      name: "模型流式推理",
      method: "POST",
      path: "/chat/completions",
      description: "向个人模型服务发起流式推理。",
      requestFields: ["model", "messages", "tools", "max_tokens"],
      replayPolicy: "blocked",
      replayNote: blocked,
    },
    /^\/chat\/completions$/,
  ),
  endpoint(
    {
      id: "gateway.session",
      group: "MCP 网关",
      name: "申请 MCP 上下文",
      method: "POST",
      path: "/ai/gateway/session",
      description: "为 Agent 或客户端申请受控 MCP 网关上下文。",
      requestFields: ["consumerType", "consumerCode", "conversationId", "requestId", "channel"],
      replayPolicy: "blocked",
      replayNote: blocked,
    },
    /^\/ai\/gateway\/session$/,
  ),
  endpoint(
    {
      id: "gateway.mcp",
      group: "MCP 网关",
      name: "MCP 代理",
      method: "POST",
      path: "/ai/gateway/mcp/proxy/mcp",
      description: "在已授权上下文中转发 MCP 协议消息。",
      requestFields: ["jsonrpc", "method", "params", "id"],
      replayPolicy: "blocked",
      replayNote: blocked,
    },
    /^\/ai\/gateway\/mcp\/proxy\/mcp$/,
  ),
  endpoint(
    {
      id: "gateway.authorized-resources",
      group: "MCP 网关",
      name: "查询授权资源快照",
      method: "POST",
      path: "/ai/gateway/mcp/proxy/resources",
      description: "在当前可信会话内读取指定工具的资源级授权快照。",
      requestFields: ["agentCode", "mcpCode", "toolName"],
      replayPolicy: "blocked",
      replayNote: blocked,
    },
    /^\/ai\/gateway\/mcp\/proxy\/resources$/,
  ),
  endpoint(
    {
      id: "service.token",
      group: "销售计划提报",
      name: "交换服务令牌",
      method: "POST",
      path: "/api/v1/internal/auth/token",
      description: "获取销售计划提报所需短期服务令牌。",
      requestFields: ["grant_type", "scope"],
      replayPolicy: "blocked",
      replayNote: blocked,
    },
    /^\/api\/v1\/internal\/auth\/token$/,
  ),
  endpoint(
    {
      id: "service.submit",
      group: "销售计划提报",
      name: "销售计划提报与重提",
      method: "POST",
      path: "/api/v1/internal/sales-plans",
      description: "使用服务账号提交销售计划快照。",
      requestFields: [],
      replayPolicy: "blocked",
      replayNote: "重提仅可从原受控提交意图重试，日志中心不保存或重发业务载荷",
    },
    /^\/api\/v1\/internal\/sales-plans$/,
  ),
  endpoint(
    {
      id: "plans.resubmit",
      group: "销售计划",
      name: "员工修改重提",
      method: "POST",
      path: "/sales-plan/plans/resubmit",
      description: "使用当前员工登录提交已完成来源校验的销售计划新版本。",
      requestFields: [],
      replayPolicy: "blocked",
      replayNote: "重提须从原受控提交意图重试，日志仅保留审计元数据",
    },
    /^\/sales-plan\/plans\/resubmit$/,
  ),
];

type PrivateRecord = ApiLogRecord & {
  ownerScope: string | undefined;
  replay?: (
    signal: AbortSignal,
    context: ApiLogContext,
  ) => Promise<{ response: Response; recordId: string }>;
};

function sanitizeString(value: string): string {
  return value
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, "Bearer [已脱敏]")
    .replace(
      /(client_secret|access_token|refresh_token|delegationToken|secret|password)=([^&\s]+)/gi,
      "$1=[已脱敏]",
    );
}

function sanitizeValue(value: unknown, key = "", depth = 0): unknown {
  if (SENSITIVE_KEY.test(key)) return "[已脱敏]";
  if (depth > 12) return "[层级过深，未保存]";
  if (typeof value === "string") return sanitizeString(value);
  if (Array.isArray(value))
    return value.slice(0, 1000).map((item) => sanitizeValue(item, "", depth + 1));
  if (value && typeof value === "object")
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>).map(([name, item]) => [
        name,
        sanitizeValue(item, name, depth + 1),
      ]),
    );
  return value;
}

function sanitizeHeaders(headers: HeadersInit | undefined): Record<string, string> {
  const result: Record<string, string> = {};
  if (!headers) return result;
  for (const [key, value] of new Headers(headers))
    result[key] = SENSITIVE_KEY.test(key) ? "[已脱敏]" : sanitizeString(value);
  return result;
}

function sanitizeUrl(raw: string): {
  url: string;
  path: string;
  query: Record<string, string>;
} {
  const parsed = new URL(raw);
  parsed.username = "";
  parsed.password = "";
  const query: Record<string, string> = {};
  for (const [key, value] of parsed.searchParams) {
    const safeValue = SENSITIVE_KEY.test(key) ? "[已脱敏]" : sanitizeString(value);
    query[key] = safeValue;
    parsed.searchParams.set(key, safeValue);
  }
  return { url: parsed.toString(), path: parsed.pathname, query };
}

function bodyPreview(body: BodyInit | null | undefined, headers: Headers): unknown {
  if (body == null) return null;
  let text: string | undefined;
  if (typeof body === "string") text = body;
  else if (body instanceof URLSearchParams) text = body.toString();
  if (text === undefined) return "[二进制或流式请求正文未保存]";
  if (Buffer.byteLength(text, "utf8") > BODY_LIMIT) return BODY_OMITTED;
  const contentType = headers.get("content-type")?.toLowerCase() ?? "";
  if (contentType.includes("application/x-www-form-urlencoded"))
    return sanitizeValue(Object.fromEntries(new URLSearchParams(text)));
  try {
    return sanitizeValue(JSON.parse(text));
  } catch {
    return sanitizeString(text);
  }
}

async function responsePreview(response: Response): Promise<unknown> {
  const contentType = response.headers.get("content-type")?.toLowerCase() ?? "";
  if (contentType.startsWith("text/event-stream")) return STREAM_OMITTED;
  const body = response.clone().body;
  if (!body) return null;
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > BODY_LIMIT) {
        void reader.cancel();
        return BODY_OMITTED;
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  const text = new TextDecoder().decode(bytes);
  if (!text) return null;
  try {
    return sanitizeValue(JSON.parse(text));
  } catch {
    return sanitizeString(text);
  }
}

function auditMetadata(
  value: unknown,
  authentication = false,
): Record<string, string | number | boolean> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  const data = value as Record<string, unknown>;
  if (authentication)
    return {
      ...(typeof data.success === "boolean" ? { success: data.success } : {}),
      ...(typeof data.code === "number" && Number.isFinite(data.code) ? { code: data.code } : {}),
    };
  const result =
    data.result && typeof data.result === "object" && !Array.isArray(data.result)
      ? (data.result as Record<string, unknown>)
      : {};
  return Object.fromEntries(
    ["errorCode", "requestId", "traceId", "auditId"].flatMap((key) => {
      const field = data[key] ?? result[key];
      return typeof field === "string" && /^[A-Za-z0-9:._-]{1,128}$/.test(field)
        ? [[key, field]]
        : [];
    }),
  );
}

function auditHeaders(headers: Headers): Record<string, string> {
  return Object.fromEntries(
    [...headers].filter(
      ([key, value]) =>
        ["x-request-id", "x-trace-id", "x-audit-id"].includes(key) &&
        /^[A-Za-z0-9:._-]{1,128}$/.test(value),
    ),
  );
}

function replayableBody(body: BodyInit | null | undefined): BodyInit | undefined | false {
  if (body == null) return undefined;
  if (typeof body === "string") return Buffer.byteLength(body, "utf8") <= BODY_LIMIT ? body : false;
  if (body instanceof URLSearchParams)
    return Buffer.byteLength(body.toString(), "utf8") <= BODY_LIMIT
      ? new URLSearchParams(body)
      : false;
  return false;
}

class CapturedRequestError extends Error {
  readonly code?: string;
  constructor(
    readonly recordId: string,
    cause: Error,
  ) {
    super(cause.message, { cause });
    this.name = cause.name;
    if ("code" in cause && typeof cause.code === "string") this.code = cause.code;
  }
}

export class GeaApiLogCenter {
  private readonly records: PrivateRecord[] = [];
  private revision = 0;
  private sequence = 0;

  constructor(
    private readonly environment: () => string,
    private readonly limit = DEFAULT_LIMIT,
    private readonly fetchImpl?: typeof fetch,
    private readonly beforeRequest?: (
      input: RequestInfo | URL,
      init?: RequestInit,
      purpose?: string,
    ) => Promise<() => void>,
    private readonly observeReplay?: (
      url: string,
      headers: Headers,
      signal: AbortSignal | undefined,
    ) => (response: Response) => void,
    private readonly currentScope: () => string | undefined = () => undefined,
    private readonly capture?: GeaRequestCapture,
  ) {}

  readonly fetch = (input: RequestInfo | URL, init?: RequestInit, purpose?: string) =>
    this.fetchRequest(input, init, undefined, undefined, purpose);

  metadataFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
    return this.fetchRequest(
      input,
      init,
      undefined,
      undefined,
      undefined,
      { source: "daily" },
      true,
    );
  }

  scopedFetch(context: ApiLogContext, onRecord?: (id: string) => void): typeof fetch {
    return (input, init) => this.fetchRequest(input, init, undefined, onRecord, undefined, context);
  }

  private async fetchRequest(
    input: RequestInfo | URL,
    init?: RequestInit,
    replayedFrom?: string,
    onRecord?: (id: string) => void,
    purpose?: string,
    context: ApiLogContext = { source: "daily" },
    forceMetadata = false,
  ): Promise<Response> {
    const environment = this.environment();
    const ownerScope = this.currentScope();
    const acceptRequest = this.beforeRequest
      ? await this.beforeRequest(input, init, purpose)
      : undefined;
    init?.signal?.throwIfAborted();
    const rawUrl = input instanceof Request ? input.url : String(input);
    const method = (
      init?.method ?? (input instanceof Request ? input.method : "GET")
    ).toUpperCase();
    const originalHeaders = input instanceof Request ? input.headers : undefined;
    const requestHeaders = new Headers(originalHeaders);
    if (init?.headers)
      for (const [key, value] of new Headers(init.headers)) requestHeaders.set(key, value);
    const observeResponse =
      context.source === "replay" || context.source === "api-batch"
        ? this.observeReplay?.(rawUrl, requestHeaders, init?.signal ?? undefined)
        : undefined;
    const requestBody = init?.body;
    let operation: string | undefined;
    if (this.capture && typeof requestBody === "string" && /\/mcp\//.test(rawUrl)) {
      try {
        const rpc = JSON.parse(requestBody);
        if (rpc?.method === "tools/call" && typeof rpc.params?.name === "string")
          operation = "tools/call:" + rpc.params.name;
      } catch {}
    }
    const captured = this.capture?.begin(
      rawUrl,
      method,
      requestHeaders,
      purpose,
      (init as AttemptInit | undefined)?.[httpAttempt],
      operation,
    );
    const safeUrl = sanitizeUrl(rawUrl);
    const catalog = CATALOG.find((entry) => entry.matches(method, safeUrl.path));
    const metadataOnly = forceMetadata || !!(catalog && METADATA_ONLY.has(catalog.id));
    const auditPath =
      catalog?.id === "memory.personal"
        ? "/" + safeUrl.path.split("/").filter(Boolean).slice(-3).join("/")
        : (catalog?.path ?? safeUrl.path);
    const loggedUrl = metadataOnly ? { url: auditPath, path: auditPath, query: {} } : safeUrl;
    const started = Date.now();
    const record: PrivateRecord = {
      ...context,
      ownerScope,
      id: randomUUID(),
      sequence: ++this.sequence,
      catalogId: catalog?.id ?? null,
      catalogName: catalog?.name ?? "未登记接口",
      group: catalog?.group ?? "未登记",
      environment,
      startedAt: new Date(started).toISOString(),
      outcome: "pending",
      replayPolicy: catalog?.replayPolicy ?? "blocked",
      replayAvailable: false,
      ...(replayedFrom ? { replayedFrom } : {}),
      request: {
        method,
        origin: new URL(rawUrl).origin,
        ...loggedUrl,
        headers: metadataOnly ? auditHeaders(requestHeaders) : sanitizeHeaders(requestHeaders),
        body: metadataOnly
          ? null
          : catalog?.id === "model.chat"
            ? "[模型请求正文未保存]"
            : bodyPreview(requestBody, requestHeaders),
      },
    };
    const body = metadataOnly ? false : replayableBody(requestBody);
    if (
      catalog &&
      catalog.replayPolicy !== "blocked" &&
      !(input instanceof Request) &&
      body !== false
    ) {
      const {
        signal: _originalSignal,
        [responseHeadersReceived]: _notify,
        ...stableInit
      } = (init ?? {}) as AttemptInit;
      const replayInit: RequestInit = {
        ...stableInit,
        headers: new Headers(requestHeaders),
        body,
      };
      record.replayAvailable = true;
      record.replay = (signal, context) =>
        this.fetchWithSource(
          rawUrl,
          {
            ...replayInit,
            signal: AbortSignal.any([signal, AbortSignal.timeout(30_000)]),
          },
          record.id,
          context,
        );
    }
    if (!record.replayAvailable)
      record.replayUnavailableReason = metadataOnly
        ? METADATA_REPLAY_NOTE
        : catalog?.replayPolicy === "blocked"
          ? catalog.replayNote
          : !catalog
            ? "该调用未登记，不能重发"
            : "二进制、流式或无法保留原正文，不能重发";
    acceptRequest?.();
    this.prepend(record);
    onRecord?.(record.id);
    if (captured) captured.row.apiLogId = record.id;
    try {
      const originalResponse = await (this.fetchImpl ?? globalThis.fetch)(
        input,
        captured ? { ...init, headers: requestHeaders } : init,
      );
      (init as AttemptInit | undefined)?.[responseHeadersReceived]?.();
      const response = captured
        ? (this.capture?.response(
            originalResponse,
            captured,
            init?.signal ?? (input instanceof Request ? input.signal : undefined),
          ) ?? originalResponse)
        : originalResponse;
      record.response = {
        status: response.status,
        statusText: response.statusText,
        headers: metadataOnly ? auditHeaders(response.headers) : sanitizeHeaders(response.headers),
        body: metadataOnly
          ? auditMetadata(await responsePreview(response), catalog?.group === "登录与身份")
          : catalog?.id === "model.chat"
            ? response.headers.get("content-type")?.toLowerCase().startsWith("text/event-stream")
              ? STREAM_OMITTED
              : "[模型响应正文未保存]"
            : await responsePreview(response),
      };
      const preview = record.response.body;
      if (captured && preview && typeof preview === "object") {
        const body = preview as Record<string, unknown>;
        const code = body.errorCode ?? (body.success === false ? body.code : undefined);
        if (
          (typeof code === "string" || typeof code === "number") &&
          /^[A-Za-z0-9._:-]{1,100}$/.test(String(code))
        ) {
          captured.row.errorCode = String(code);
          this.capture?.update(captured);
        }
      }
      record.outcome = response.ok ? "success" : "error";
      this.finish(record, started);
      observeResponse?.(response);
      return response;
    } catch (error) {
      this.capture?.fail(captured, error, init?.signal);
      record.outcome = "error";
      record.error = {
        name: error instanceof Error ? error.name : "Error",
        message: metadataOnly
          ? "请求未返回有效响应"
          : sanitizeString(error instanceof Error ? error.message : String(error)),
      };
      this.finish(record, started);

      throw new CapturedRequestError(
        record.id,
        networkError(error, {
          what: safeUrl.path,
          stage: "请求",
        }),
      );
    }
  }

  private async fetchWithSource(
    input: RequestInfo | URL,
    init: RequestInit | undefined,
    replayedFrom: string,
    context: ApiLogContext,
  ): Promise<{ response: Response; recordId: string }> {
    let recordId = "";
    const response = await this.fetchRequest(
      input,
      init,
      replayedFrom,
      (id) => {
        recordId = id;
      },
      undefined,
      context,
    );
    if (!recordId) throw new Error("API_LOG_REPLAY_RECORD_MISSING");
    return { response, recordId };
  }

  snapshot(): ApiLogSnapshot {
    return {
      revision: this.revision,
      limit: this.limit,
      catalog: this.catalog(),
      records: this.records
        .filter((record) => record.ownerScope === this.currentScope())
        .map(({ replay: _replay, ownerScope: _ownerScope, ...record }) => structuredClone(record)),
    };
  }

  catalog(): ApiCatalogEntry[] {
    return CATALOG.map(({ matches: _matches, ...entry }) => structuredClone(entry));
  }

  batchSampleRejection(catalogId: string, recordId: string | null, confirmed: boolean) {
    const catalog = CATALOG.find((entry) => entry.id === catalogId);
    if (!catalog) return "未登记接口，无调用日志";
    if (catalog.replayPolicy === "blocked") return catalog.replayNote;
    if (recordId === null) return "没有已捕获样本，无调用日志";
    const record = this.records.find(
      (entry) => entry.id === recordId && entry.ownerScope === this.currentScope(),
    );
    if (!record) return "原样本已淘汰或清空，不替换样本，无调用日志";
    if (record.catalogId !== catalogId) return "样本与接口不匹配，无调用日志";
    if (!record.replayAvailable)
      return record.replayUnavailableReason ?? "原请求条件已失效，无调用日志";
    if (record.replayPolicy === "idempotent" && !confirmed) return "未确认这条写记录，无调用日志";
    return undefined;
  }

  clear(): ApiLogSnapshot {
    for (let index = this.records.length - 1; index >= 0; index--)
      if (this.records[index].ownerScope === this.currentScope()) this.records.splice(index, 1);
    this.revision++;
    return this.snapshot();
  }

  invalidateReplays(): void {
    let changed = false;
    for (const record of this.records) {
      if (!record.replayAvailable && !record.replay) continue;
      record.replayAvailable = false;
      record.replayUnavailableReason = "原身份或环境已失效，不能重发";
      record.replay = undefined;
      changed = true;
    }
    if (changed) this.revision++;
  }

  async replay(
    id: string,
    confirmed: boolean,
    signal: AbortSignal = new AbortController().signal,
    context: ApiLogContext = { source: "replay" },
  ): Promise<ApiReplayResult> {
    const target = this.records.find(
      (record) => record.id === id && record.ownerScope === this.currentScope(),
    );
    if (!target) throw new Error("API_LOG_NOT_FOUND");
    if (!target.replayAvailable || !target.replay) throw new Error("API_LOG_REPLAY_UNAVAILABLE");
    if (target.replayPolicy === "idempotent" && !confirmed)
      throw new Error("API_LOG_REPLAY_CONFIRMATION_REQUIRED");
    signal.throwIfAborted();
    try {
      const { response, recordId } = await target.replay(signal, context);
      await response.body?.cancel();
      if (signal.aborted)
        return {
          outcome: "cancelled",
          recordId,
          reason: "已取消",
          resultUnknown: target.replayPolicy === "idempotent",
        };
      return response.ok
        ? { outcome: "replayed", recordId }
        : {
            outcome: "failed",
            recordId,
            reason: `HTTP ${response.status}`,
            resultUnknown: false,
          };
    } catch (error) {
      if (!(error instanceof CapturedRequestError)) throw error;
      return {
        outcome: signal.aborted ? "cancelled" : "failed",
        recordId: error.recordId,
        reason: error.message,
        resultUnknown: target.replayPolicy === "idempotent",
      };
    }
  }

  private prepend(record: PrivateRecord): void {
    this.records.unshift(record);
    if (this.records.length > this.limit) this.records.length = this.limit;
    this.revision++;
  }

  private finish(record: PrivateRecord, started: number): void {
    record.endedAt = new Date().toISOString();
    record.durationMs = Date.now() - started;
    this.revision++;
  }
}
