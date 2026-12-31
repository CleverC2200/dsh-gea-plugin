import { z } from "zod";
import type { ConnectionRecord } from "@cleverc2200/dsh-agent-workbench/api-log";

const connectionCode = z.union([
  z.string().regex(/^(?:GEA_(?:MCP_SESSION_)?)?HTTP_[45]\d\d$/),
  z.enum([
    "UNKNOWN_ERROR",
    "WORKBENCH_WORKSPACE_REQUIRED",
    "WORKBENCH_WORKSPACE_UNAVAILABLE",
    "RESOURCE_LIST_UNAVAILABLE",
    "RESOURCE_SELECTION_FAILED",
    "RESOURCE_DRAFT_CHANGED",
    "AGENT_RESOURCE_DISABLED_OR_MISSING",
    "PAGE_SESSION_UNAVAILABLE",
    "PAGE_SESSION_PRESET_UNAVAILABLE",
    "PAGE_SESSION_RECOVERY_MISMATCH",
    "PAGE_SESSION_IDENTITY_MISMATCH",
    "PAGE_SESSION_WORKSPACE_MISMATCH",
    "PAGE_AGENT_PRESET_NOT_ALLOWED",
    "PAGE_SESSION_CHANGED",
    "PAGE_METRIC_CONTEXT_TOO_LARGE",
    "INVALID_PAGE_CONTEXT",
    "PAGE_REFERENCE_ACCESS_DENIED",
    "PAGE_VIEW_READ_ONLY",
    "PAGE_ACCESS_DENIED",
    "PAGE_DISCONNECTED",
    "PAGE_OPERATION_NOT_ALLOWED",
    "PAGE_CAPTURE_DENIED",
    "PAGE_VERSION_REQUIRED",
    "PAGE_VERSION_UNAVAILABLE",
    "UNSUPPORTED_PAGE_CATALOG_SOURCE",
    "INVALID_PAGE_DRAFT",
    "INVALID_PAGE_QUESTION",
    "INVALID_CONVERSATION",
    "HTML_PAGE_REQUIRED",
    "HTML_METHOD_NOT_ALLOWED",
    "METHOD_NOT_ALLOWED",
    "ACTION_NOT_ALLOWED",
    "EFFECT_NOT_ALLOWED",
    "GEA_PLUGIN_CONSUMER_NOT_ALLOWED",
    "GEA_MCP_SESSION_REJECTED",
    "GEA_MCP_CONSUMER_REQUIRED",
    "AGENT_RESOURCE_OWNER_CHANGED",
    "INVALID_AGENT_RESOURCE_IDENTITY",
    "INVALID_AGENT_RESOURCE_REFERENCES",
    "WORKBENCH_AGENT_UNAVAILABLE",
    "PAGE_SESSION_EXPIRED",
    "PAGE_SESSION_REJECTED",
    "PAGE_SESSION_NOT_FOUND",
    "PAGE_SESSION_MAX_LIFETIME_EXCEEDED",
    "SESSION_EXPIRED",
    "SESSION_REJECTED",
    "SESSION_MAX_LIFETIME_EXCEEDED",
    "PAGE_AGENT_NOT_READY",
    "PAGE_AGENT_SESSION_MISMATCH",
    "PAGE_AGENT_MISSING",
    "PAGE_RESOURCE_NOT_ALLOWED",
    "PAGE_CHANGED",
    "PAGE_VIEW_MISMATCH",
    "PAGE_VIEW_SESSION_MISMATCH",
    "PAGE_VIEW_RELEASED",
    "PAGE_VIEW_UNAVAILABLE",
    "PAGE_VIEW_NOT_ALLOWED",
    "PAGE_HANDSHAKE_TIMEOUT",
    "PAGE_CONNECTION_LOST",
    "PAGE_REQUEST_FAILED",
    "PAGE_OWNER_RELEASED",
    "PAGE_IDENTITY_CHANGED",
    "PAGE_REFERENCE_LOGIN_REQUIRED",
    "BUSINESS_PAGE_RELEASED",
    "GEA_AGENT_RESOURCE_MISSING",
    "GEA_AGENT_RESOURCE_UNAVAILABLE",
    "GEA_CAPABILITY_DISABLED",
    "GEA_CAPABILITY_MOCK_ONLY",
    "GEA_CAPABILITY_EFFECT_NOT_ALLOWED",
    "GEA_AGENT_RESOURCE_DISABLED",
    "GEA_IDENTITY_INCOMPLETE",
    "AGENT_ACCESS_DENIED",
    "LOGIN_REQUIRED",
    "PAGE_CONTEXT_TOO_LARGE",
    "INVALID_WORKBENCH_CONTEXT",
    "INVALID_PAYLOAD",
    "INVALID_QUERY",
    "INVALID_SELECTION",
    "PAGE_CATALOG_OWNER_MISMATCH",
    "PAGE_INTERPRETER_UNAVAILABLE",
    "NETWORK_ERROR",
    "TIMEOUT",
    "SESSION_NOT_FOUND",
  ]),
]);
const timestamp = z.number().int().min(0).max(8640000000000000);
const connectionSchema = z.strictObject({
  id: z.string().uuid(),
  page: z.string().regex(/^[a-z][a-z0-9_-]{0,79}$/),
  trigger: z.enum(["open", "manual", "restore"]),
  startedAt: timestamp,
  steps: z
    .array(
      z.strictObject({
        stage: z.enum([
          "workspace",
          "resources",
          "select",
          "create",
          "session",
          "restore",
          "open-view",
          "handshake",
          "retain",
          "open",
          "bind",
          "catalog",
          "context",
          "events",
          "register",
          "bridge",
        ]),
        at: timestamp,
        result: z.enum(["retry", "connected", "failed", "cancelled"]),
        code: connectionCode.optional(),
        status: z.number().int().min(400).max(599).optional(),
        delayMs: z.number().int().min(0).max(60000).optional(),
      }),
    )
    .min(1)
    .max(3),
});

export class PageConnectionLog {
  readonly limit = 100;
  private readonly entries = new Map<string, ConnectionRecord>();
  private clearedAt = -1;

  record(input: unknown, pages: ReadonlySet<string>) {
    const parsed = connectionSchema.safeParse(input);
    if (!parsed.success || !pages.has(parsed.data.page) || parsed.data.page.startsWith("session-"))
      throw Error("INVALID_CONNECTION_RECORD");
    const record = parsed.data;
    if (
      record.steps.some(
        (step, index) =>
          (index < record.steps.length - 1 && step.result !== "retry") ||
          (step.result === "retry" || step.result === "failed") !== Boolean(step.code) ||
          (step.result === "retry") !== (step.delayMs !== undefined),
      )
    )
      throw Error("INVALID_CONNECTION_RECORD");
    if (record.startedAt <= this.clearedAt) return;
    const previous = this.entries.get(record.id);
    if (previous) {
      if (previous.steps.length >= record.steps.length || previous.steps.at(-1)?.result !== "retry")
        return;
      if (
        previous.page !== record.page ||
        previous.startedAt !== record.startedAt ||
        previous.trigger !== record.trigger ||
        previous.steps.some((step, i) => JSON.stringify(step) !== JSON.stringify(record.steps[i]))
      )
        throw Error("INVALID_CONNECTION_RECORD");
    }
    this.entries.delete(record.id);
    this.entries.set(record.id, record);
    if (this.entries.size > this.limit) {
      const oldest = [...this.entries.values()].reduce((a, b) =>
        a.steps.at(-1)!.at <= b.steps.at(-1)!.at ? a : b,
      );
      this.entries.delete(oldest.id);
    }
  }
  snapshot() {
    return structuredClone(
      [...this.entries.values()].reverse().sort((a, b) => b.steps.at(-1)!.at - a.steps.at(-1)!.at),
    );
  }
  clear() {
    this.entries.clear();
    this.clearedAt = Date.now();
  }
}
