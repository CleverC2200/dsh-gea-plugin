import { AUTO_MODEL } from "./model-priority.ts";
import { LoginAccounts, type LoginSelection } from "./login-accounts.ts";
import { PageConnectionLog } from "./page-connection-log.ts";
import { desktopLoginStore, type LoginStore } from "./remembered-login.ts";
import { requestSapDaily, sapRequest } from "./sap-proxy.ts";
import {
  querySapFreezeStatus,
  sapFreezeOperatePermission,
  type SapFreezeStatusEnvironments,
} from "./sap-freeze-status.ts";
import { warningAuthority } from "./warning-authority.ts";
import { warningScopeDirectory } from "./warning-scope.ts";
import { warningStorage } from "./warning-storage.ts";
import { redactObservationText, type ObservationScope } from "./ai-observation.ts";
import { searchPeople } from "./people-search.ts";
import { readAnnouncements } from "./announcements.ts";
import { nativeTaskCenter, type TaskOperation } from "./native-task-center.ts";
import { retryingFetch, httpAttempt, type HttpAttempt, type AttemptInit } from "./http-attempt.ts";
import { mpsQueryFetch } from "./mps-query-fetch.ts";
import { GeaRequestCapture, type CaptureConfig } from "./request-capture.ts";
import {
  orderSalesConfirmation,
  orderSalesConfirmationEnabled,
} from "./order-sales-confirmation.ts";
import { orderReportWithEdits } from "./order-report-edits.ts";
import type { MemoryScope } from "../shared/memory-contract.ts";
import { PersonalMemoryGateway } from "./memory-service.ts";
import { resolveFcDmsTarget } from "./fc-dms-target.ts";
import { resolveFcDmsDeployment, dmsTargetNotice, fcDmsOrderGatewayKey } from "./fc-dms-default.ts";
import {
  decodeSalesPlanResult,
  salesPlanCustomer,
  salesPlanDimensionsPath,
  salesPlanQueryValue,
  salesPlanWireKey,
} from "./sales-plan-wire.ts";
import {
  InventoryReadCache,
  inventoryReadCacheTtl,
  recoverInventorySnapshot,
} from "./inventory-read-cache.ts";
import { fcStorage, type FcStorageEnvironments } from "./fc-storage.ts";
import { checkFcDmsOrderTarget, checkFcSubmissionReadiness } from "./fc-submission-readiness.ts";
import {
  DmsClient,
  parseDmsOrder,
  submitOwnedDmsOrder,
  type DmsEnvironments,
} from "./dms-orders.ts";
import { createGeaSqlDatabase, type ConfiguredSqlRequest } from "../html-sql.ts";
import {
  salesPlanDraftMatches,
  salesPlanDraftSnapshot,
  salesPlanLocalDraftValid,
  type SalesPlanLocalDraft,
  type SalesPlanApprovalRole,
  type ApprovalStageId,
  type GeaSalesPlanDetail,
} from "@cleverc2200/dsh-agent-workbench/sales-plan";
import * as salesPlan from "@cleverc2200/dsh-agent-workbench/sales-plan";
import { SalesPlanTransactions } from "./sales-plan-transactions.ts";
import { object, text, keys } from "./payload.ts";
import {
  modelContextWindow,
  modelImageInput,
  officialModelContextWindow,
} from "../shared/model-context.ts";
export { object } from "./payload.ts";
import { GatewayRequests } from "./gateway-requests.ts";
import { DeploymentTransport } from "./deployment-transport.ts";
import { navigationAgents, navigationDomains } from "./navigation-catalog.ts";
import type { BusinessNavigationCatalog } from "@cleverc2200/dsh-agent-workbench/client";
import { avatarUrl } from "./avatar.ts";
import { mkdir, readFile, writeFile, rename } from "node:fs/promises";
import { resolve } from "node:path";

import { resolveInventoryRoles, type InventoryRoleProfile } from "./inventory-role.ts";
import { prepareGatewayLaunch } from "./html-gateway.ts";
import { prepareGatewayMcp } from "./gateway-mcp.ts";
import { AGED_INVENTORY_AGENT_CODE, OPENBKN_SOURCES } from "./aged-openbkn-contract.ts";
import { readHtmlQuery } from "../html-query.ts";
import { createSqlReadLimit } from "../shared/sql-read-limit.js";
import { createSalesReadonly, SalesReadonlyError } from "../shared/sales-readonly.js";
import { probeTables, withDefaultPaging } from "./plugin-query.ts";
import { openGatewayMcp, type GatewayMcpClient } from "./gateway-mcp-client.ts";
import { currentPageEnvelope, pageIdentityFresh, type PageIdentity } from "./page-identity.ts";
import { workbenchPresence, type WorkbenchPresence } from "./workbench-presence.ts";
import { normalizeSurface, type WorkbenchSurface } from "./workbench-surface.ts";
import { compressForModel } from "@cleverc2200/dsh-agent-workbench/page-interaction/payload-budget";
import { readSalesPlanSkuReview } from "./sales-plan-sku-review.js";
import { salesPlanDealers } from "./sales-plan-dealers.ts";
import { readSalesPlanReportBatch } from "./sales-plan-report-batch.ts";
import { readSalesPlanReportFacts } from "./sales-plan-monthly-report.ts";
import { aggregateSalesPlans } from "./sales-plan-aggregate.ts";

const PLUGIN_SCHEMA_TTL_MS = 10 * 60_000;

import { validateServiceAccounts } from "../shared/service-accounts.js";
import { readSalesPlanWorkflowConfig } from "./workflow-config.ts";
import { createHash, randomUUID } from "node:crypto";
import { brandString, type Branded } from "@deepseek-ai/dsh-brand";
import { resolveEnvironments } from "../shared/environments.js";
import { Decimal } from "decimal.js";
import { transportSignal } from "../shared/transport-signal.ts";
import {
  notificationPage,
  notificationDetail,
} from "@cleverc2200/dsh-agent-workbench/notifications";
import { resolveNavigationTarget, type NavigationInput } from "./navigation-target.ts";
import { GeaResponseError, geaResponseError } from "../shared/gea-error.js";
import { modelHttpError } from "../shared/model-http-error.ts";
import { modelFailure } from "../shared/model-failure.ts";
import { ApiLogBatch, parseApiBatchRequest } from "./api-log-batch.ts";
import { DebugRunCoordinator } from "./debug-run.ts";
import { GeaApiLogCenter, type ApiLogSnapshot } from "./api-log.ts";

import { createCapabilityRegistry, type CapabilityRegistry } from "../capability/registry.ts";
import { workbenchContract, effectRank, type CapabilityEffect } from "../capability/contract.ts";
import { sharedAgentCapability, WORKBENCH_AGENT_CODE } from "./shared-agent.ts";

export type QueryId = Branded<"gea-query">;
export type PreviewId = Branded<"gea-preview">;
export type Row = Record<string, string | number | boolean | null>;
type SalesPlanPeriodPage = {
  records: Row[];
  total: number;
  size: number;
  current: number;
  pages: number;
};
type WorkbenchQueryOptions = {
  forModel?: boolean;
  deferMaterialNames?: true;
  reportList?: true;
  detailLoad?: SalesPlanDetailLoad;
  onPlanPage?: (page: unknown) => void;
  periodIndex?: "refresh" | "reuse";
};
const SALES_PLAN_PERIOD_INDEX_TTL_MS = 60_000;

export interface Deployment {
  updatePolicyChannel?: "stable" | "test";
  memoryGatewayUrl?: string;
  memoryGatewayAllowPrivateHttp?: boolean;

  sqlReadLimit?: {
    consumerCode: string;
    maxRequests: number;
    maxPagesPerQuery: number;
    maxRowsPerQuery: number;
  };

  workbenchCapability?: {
    enabled?: boolean;
    readonlyValidation?: {
      maxRequests: number;
      periods: number;
      list: number;
      detail: number;
      versionSkus: number;
      workflowSql: number;
      maxWorkflowRows: number;
      metadata: number;
    };
  };
  serviceAccounts?: unknown;
  dms?: DmsEnvironments;
  sapFreezeStatus?: SapFreezeStatusEnvironments;
  orderFulfillmentConfirmation?: { production?: boolean; test?: boolean };
  fcStorage?: FcStorageEnvironments;
  geaBaseUrl: string;
  environment?: "production" | "test";
  geaEnvironments?: { production: string; test: string };
  warningSchedulerEnvironments?: Partial<Record<"production" | "test", string>>;
  pageSize: number;
  periodPageSize: number;
  requestTimeoutMs: number;
  mcpRequestTimeoutMs?: number;
  mcpMaxResponseBytes?: number;

  cubeMcpCodes?: { production?: string; test?: string };
  modelRequestTimeoutMs: number;
  maxSnapshotBytes: number;
  runtimeDir: string;
  feedbackCapture?: CaptureConfig;
  analysisMode: "receipt" | "model";
  analysisModel: string;
  analysisModelPriority?: string[];
  analysisAgentCode: string;
  analysisSource: "gea" | "direct" | "receipt";
  inputByteBudget: number;

  agentSqlRead?: boolean;

  visibleContextSubagent?: boolean;
}
export interface Page {
  queryId: QueryId;
  source: "GEA_LIVE_READONLY";
  sourceUrl: string;
  fetchedAt: string;
  tenantId: string;
  query: Record<string, string>;
  current: number;
  size: number;
  total: number;
  records: Row[];
}
export interface Preview {
  previewId: PreviewId;
  snapshotHash: string;
  bytes: number;
  limitBytes: number;
  snapshot: object;
  prompt: string;
}
export interface Collection {
  records: Row[];
  total: number | null;
  returned: number;
  coverage: "complete" | "partial" | "unknown";
  fetchedAt: string;
  sourceUrl: string;
  missingFields: Record<string, string[]>;
}
export interface Detail {
  planId: string;
  scope: "current-plan";
  currentVersion: Row | null;
  fetchedAt: string;
  sourceUrl: string;
  missing: string[];
}

export interface VisibleWorkbenchContext {
  format: "gea-workbench-visible-v1";
  sequence: number;
  view: "regional-approval";
  scope: {
    month: string;
    planType: string;
    approvalStage: string;
    dimension: string | null;
  };
  visibleRows: Array<Record<string, string | number | null>>;
  selectedPlanIds: string[];
  expandedPlanIds: string[];
  expandedFields: Array<{
    id: string;
    label: string;
    value: string;
    editable: boolean;
  }>;
  pagination: { page: number; pageSize: number; total: number };
  evidence: {
    source: "gea-user-session";
    completeness: "paged-queue";
    queryState: "success";
    dataVersion: string;
  };
}

export type GeaModelRoute = {
  baseUrl: string;
  secret: string;
  agentCode: string;
  models: string[];
  names: Record<string, string>;
  contextWindows?: Record<string, number>;
  imageInputs: ReadonlyMap<string, NonNullable<ReturnType<typeof modelImageInput>>>;
};

const planFields = [
  "planId",
  "versionId",
  "seq",
  "periodId",
  "planTypeCode",
  "dealerCode",
  "dealerName",
  "orgCode",
  "orgName",
  "provinceCode",
  "provinceName",
  "areaCode",
  "areaName",
  "regionName",
  "provinceRegionName",
  "salesGroupName",
  "baseName",
  "status",
  "returnReason",
  "targetQty",
  "targetAmount",
  "currentQty",
  "currentAmount",
  "skuCount",
  "submitter",
  "submitTime",
  "finishedAt",
  "updatedAt",
];
const versionFields = [
  "id",
  ...planFields.filter(
    (key) => !["planId", "versionId", "currentQty", "currentAmount", "skuCount"].includes(key),
  ),
  "planId",
  "effective",
];
const skuFields = [
  "id",
  "versionId",
  "skuCode",
  "materialDescription",
  "materialDesc",
  "materialName",
  "skuname",
  "skuName",
  "productName",
  "productCategName",
  "baseQty",
  "qty",
  "price",
  "amt",
  "amtBase",
  "regionConfirmedQty",
  "regionConfirmedAmount",
  "provinceConfirmedQty",
  "provinceConfirmedAmount",
  "areaConfirmedQty",
  "areaConfirmedAmount",
  "categoryConfirmedQty",
  "categoryConfirmedAmount",
];

const materialNameFields = [
  "materialDescription",
  "materialDesc",
  "materialName",
  "skuName",
  "skuname",
  "productName",
] as const;
const materialNameLimit = 5000;
class MaterialNameIndex {
  private readonly names = new Map<string, string>();

  clear(): void {
    this.names.clear();
  }

  apply(records: Array<Record<string, unknown>>): void {
    for (const record of records) {
      const code = record.skuCode == null ? undefined : String(record.skuCode);
      const provided = materialNameFields
        .map((key) => record[key])
        .find((value): value is string => typeof value === "string" && value.trim() !== "");
      if (provided !== undefined && code !== undefined) this.remember(code, provided.trim());
      const name = provided?.trim() ?? (code === undefined ? undefined : this.names.get(code));
      if (name !== undefined && record.materialDescription !== name)
        record.materialDescription = name;
    }
  }

  private remember(code: string, name: string): void {
    if (this.names.get(code) === name) return;
    if (this.names.size >= materialNameLimit) this.names.clear();
    this.names.set(code, name);
  }
}
const exactNumber = /Id$|Code$|Qty$|Amount$|^(id|qty|price|amt|amtBase|qtyDelta|amountDelta)$/;

function parseJson(text: string, salesDimensions = false): unknown {
  return JSON.parse(text, (key: string, value: unknown, context?: { source?: string }) => {
    if (salesDimensions && key === "cust_code" && value !== null) {
      return salesPlanCustomer(typeof value === "number" ? context?.source : value);
    }
    if (typeof value === "number" && exactNumber.test(key)) {
      if (!context?.source) throw new Error("EXACT_JSON_RUNTIME_REQUIRED");
      return context.source;
    }
    return value;
  });
}

function plainObject(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function businessValue(value: unknown): string | undefined {
  return typeof value === "string" || typeof value === "number" ? String(value) : undefined;
}

function businessBrief(snapshot: object): string {
  const root = plainObject(snapshot);
  const records = Array.isArray(root.records)
    ? root.records
    : root.record
      ? [{ record: root.record }]
      : [];
  const lines = records.map((candidate, index) => {
    const entry = plainObject(candidate);
    const detail = plainObject(entry.detail);
    const current = plainObject(detail.currentVersion);
    const row = Object.keys(current).length ? current : plainObject(entry.record);
    const field = (...names: string[]) => {
      for (const name of names) {
        const value = businessValue(row[name] ?? entry[name]);
        if (value !== undefined) return value;
      }
      return "未提供";
    };
    const area = [field("provinceName"), field("regionName")]
      .filter((value) => value !== "未提供")
      .join(" / ");
    return [
      `计划 ${index + 1}`,
      `编号：${field("planId")}`,
      `经销商：${field("dealerName")}`,
      `区域：${area || "未提供"}`,
      `周期：${field("periodId", "periodMonth")}`,
      `数量（目标 / 当前）：${field("targetQty")} / ${field("currentQty")}`,
      `金额（目标 / 当前）：${field("targetAmount")} / ${field("currentAmount")}`,
    ].join("；");
  });
  return [
    "请根据以下销售计划资料，向业务同事给出简洁说明。",
    "先说本次结果和必要依据；说明影响判断的范围或缺口，有实际价值时再给下一步。仅在已核对范围内说明暂未发现明显异常。",
    "默认不倾倒系统字段、接口地址、哈希、JSON、内部状态码或计算中间过程；用业务语言说明实际覆盖范围和重要数据时间，不复述本段原文。",
    "仅在用户明确要求核对明细、审计依据或技术排查时，才补充必要的业务口径说明。不得执行审批、保存、提交或写回。",
    "",
    `业务资料（共 ${lines.length} 条计划）：`,
    ...(lines.length ? lines : ["未取得可供说明的计划资料。"]),
  ].join("\n");
}
function integer(value: unknown, min: number, max = Number.MAX_SAFE_INTEGER): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min || value > max)
    throw new Error("INVALID_QUERY");
  return value;
}

const PLAN_QUERY_FIELDS: Record<string, string[]> = {
  aggregate: [
    "periodId",
    "orderType",
    "planTypeCode",
    "dealerCode",
    "areaCode",
    "provinceCode",
    "orgCode",
    "baseName",
    "status",
  ],
  periods: ["periodMonth", "planType", "pageNo", "pageSize"],
  list: [
    "orderType",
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
    "versionIds",
    "summaryOnly",
    "statuses",
    "approvalRole",
  ],
  detail: ["planId", "orderType", "approvalRole"],
  versions: ["planId"],
  logs: ["planId", "pageNo", "pageSize"],
  versionSkus: ["versionId", "pageNo", "pageSize", "offset"],
  skuReview: ["planId", "versionId"],
  skuQuotes: ["planId", "versionId", "skuCodes"],
  reportBatch: ["month", "plans"],
  authorizedDealers: ["month"],
  reportList: ["periodId", "orderType", "pageNo", "pageSize"],
  reportFacts: ["planId", "versionId", "resolveAreaName"],
  compare: ["planId", "fromVersionId", "toVersionId"],
};

export function normalizePlanQuery(
  kind: string,
  query: Record<string, unknown>,
): Record<string, unknown> {
  const allowed = PLAN_QUERY_FIELDS;
  if (!Object.hasOwn(allowed, kind)) throw new Error("INVALID_QUERY");
  const ignoredPaging = Object.keys(query).filter(
    (key) => (key === "pageNo" || key === "pageSize") && !allowed[kind].includes(key),
  );

  const benignExtras: Record<string, string[]> = { versionSkus: ["planId"] };
  const ignoredBenign =
    kind === "versionSkus" && query.versionId != null
      ? (benignExtras[kind] ?? []).filter((key) => query[key] !== undefined)
      : [];
  const ignoredKeys = [...ignoredPaging, ...ignoredBenign];
  const effective =
    ignoredKeys.length === 0
      ? query
      : Object.fromEntries(Object.entries(query).filter(([key]) => !ignoredKeys.includes(key)));
  const unsupported = Object.keys(effective).filter((key) => !allowed[kind].includes(key));
  if (unsupported.length) {
    const guidance =
      kind === "list"
        ? " For a month, call kind=periods with periodMonth (YYYY-MM) first, then pass the returned periodId together with planTypeCode from that result; never invent periodId or planTypeCode."
        : kind === "detail"
          ? " kind=detail takes planId from kind=list or kind=versions output, plus optional orderType; never pass versionId here and never invent an id."
          : kind === "versionSkus"
            ? " kind=versionSkus takes only versionId (detail 的 currentVersion.id，或 list 的 versionId) plus initial pageNo/pageSize or the returned nextQuery; planId is not needed."
            : kind === "periods"
              ? " periodMonth must be YYYY-MM, for example 2026-09."
              : "";
    throw new Error(
      `INVALID_QUERY: kind=${kind} accepts only ${allowed[kind].join(", ")}.${guidance}`,
    );
  }
  return effective;
}

function versionNumber(value: unknown): number {
  if (typeof value === "number") return integer(value, 0);
  if (typeof value === "string" && /^[0-9]+$/.test(value)) {
    const parsed = Number(value);
    if (Number.isSafeInteger(parsed)) return parsed;
  }
  throw new Error("INVALID_PAYLOAD");
}
function project(value: unknown, fields: readonly string[]): Row {
  const row = object(value);
  return Object.fromEntries(
    fields
      .filter((key) => row[key] != null || (row[key] === null && salesPlanWireKey(key) !== key))
      .map((key) => {
        const v = row[key];
        if (v === null) return [key, null];
        if (!["string", "number", "boolean"].includes(typeof v))
          throw new Error("GEA_INVALID_RECORD");
        return [key, v as string | number | boolean];
      }),
  );
}

function capRows<T extends Record<string, unknown>>(
  rows: readonly T[],
  budgetBytes: number,
): { rows: T[]; omitted: number } {
  const kept: T[] = [];
  let used = 2;
  for (const row of rows) {
    const size = Buffer.byteLength(JSON.stringify(row), "utf8") + 1;
    if (used + size > budgetBytes) break;
    kept.push(row);
    used += size;
  }
  return { rows: kept, omitted: rows.length - kept.length };
}

function visibleWorkbenchText(value: unknown): string {
  if (typeof value !== "string" || value.length > 512) throw new Error("INVALID_WORKBENCH_CONTEXT");
  return value;
}

function validateVisibleWorkbenchContext(
  payload: Record<string, unknown>,
): VisibleWorkbenchContext {
  keys(payload, [
    "format",
    "sequence",
    "view",
    "scope",
    "visibleRows",
    "selectedPlanIds",
    "expandedPlanIds",
    "expandedFields",
    "pagination",
    "evidence",
  ]);
  if (payload.format !== "gea-workbench-visible-v1" || payload.view !== "regional-approval")
    throw new Error("INVALID_WORKBENCH_CONTEXT");
  const scope = object(payload.scope);
  keys(scope, ["month", "planType", "approvalStage", "dimension"]);
  const pagination = object(payload.pagination);
  keys(pagination, ["page", "pageSize", "total"]);
  const evidence = object(payload.evidence);
  keys(evidence, ["source", "completeness", "queryState", "dataVersion"]);
  if (
    evidence.source !== "gea-user-session" ||
    evidence.completeness !== "paged-queue" ||
    evidence.queryState !== "success"
  )
    throw new Error("INVALID_WORKBENCH_CONTEXT");
  if (!Array.isArray(payload.visibleRows) || payload.visibleRows.length > 100)
    throw new Error("INVALID_WORKBENCH_CONTEXT");
  const visibleRows = payload.visibleRows.map((candidate) => {
    const row = object(candidate);
    if (Object.keys(row).length > 20) throw new Error("INVALID_WORKBENCH_CONTEXT");
    return Object.fromEntries(
      Object.entries(row).map(([key, value]) => {
        if (!/^[a-zA-Z][a-zA-Z0-9]*$/.test(key)) throw new Error("INVALID_WORKBENCH_CONTEXT");
        if (value !== null && typeof value !== "string" && typeof value !== "number")
          throw new Error("INVALID_WORKBENCH_CONTEXT");
        if (typeof value === "string" && value.length > 512)
          throw new Error("INVALID_WORKBENCH_CONTEXT");
        if (typeof value === "number" && !Number.isFinite(value))
          throw new Error("INVALID_WORKBENCH_CONTEXT");
        return [key, value] as const;
      }),
    );
  });
  if (
    !Array.isArray(payload.selectedPlanIds) ||
    payload.selectedPlanIds.length > visibleRows.length ||
    payload.selectedPlanIds.some((id) => typeof id !== "string" || id.length > 256)
  )
    throw new Error("INVALID_WORKBENCH_CONTEXT");

  const expandedPlanIds = payload.expandedPlanIds ?? [];
  if (
    !Array.isArray(expandedPlanIds) ||
    expandedPlanIds.length > 100 ||
    expandedPlanIds.some((id) => typeof id !== "string" || id.length > 256)
  )
    throw new Error("INVALID_WORKBENCH_CONTEXT");
  const expandedFields = payload.expandedFields ?? [];
  if (!Array.isArray(expandedFields) || expandedFields.length > 120)
    throw new Error("INVALID_WORKBENCH_CONTEXT");
  const normalizedFields = expandedFields.map((candidate) => {
    const field = object(candidate);
    keys(field, ["id", "label", "value", "editable"]);
    if (typeof field.editable !== "boolean") throw new Error("INVALID_WORKBENCH_CONTEXT");
    return {
      id: visibleWorkbenchText(field.id),
      label: visibleWorkbenchText(field.label),
      value: visibleWorkbenchText(field.value),
      editable: field.editable,
    };
  });
  return {
    format: "gea-workbench-visible-v1",
    sequence: integer(payload.sequence, 1),
    view: "regional-approval",
    scope: {
      month: visibleWorkbenchText(scope.month),
      planType: visibleWorkbenchText(scope.planType),
      approvalStage: visibleWorkbenchText(scope.approvalStage),
      dimension: scope.dimension === null ? null : visibleWorkbenchText(scope.dimension),
    },
    visibleRows,
    selectedPlanIds: [...new Set(payload.selectedPlanIds)],
    expandedPlanIds: [...new Set(expandedPlanIds)],
    expandedFields: normalizedFields,
    pagination: {
      page: integer(pagination.page, 1),
      pageSize: integer(pagination.pageSize, 1, 100),
      total: integer(pagination.total, 0),
    },
    evidence: {
      source: "gea-user-session",
      completeness: "paged-queue",
      queryState: "success",
      dataVersion: visibleWorkbenchText(evidence.dataVersion),
    },
  };
}

function decimalSources(
  values: unknown[],
): { values: Decimal[] } | { missing: "decimal-source-unavailable" | "decimal-range-exceeded" } {
  if (
    values.some(
      (value) =>
        typeof value !== "string" ||
        !/^-?\d+(\.\d+)?([eE][+-]?\d+)?$/.test(value) ||
        value.length > 1024,
    )
  )
    return { missing: "decimal-source-unavailable" };
  const Exact = Decimal.clone({ precision: 4096 });
  const parsed = values.map((value) => new Exact(String(value)));
  if (parsed.some((value) => !value.isFinite() || Math.abs(value.e) > 1024))
    return { missing: "decimal-range-exceeded" };
  return { values: parsed };
}
function difference(row: Row, target: string, current: string) {
  const decimals = decimalSources([row[target], row[current]]);
  if ("missing" in decimals) return { basis: [target, current], missing: decimals.missing };
  return {
    basis: [target, current],
    operation: "target-minus-current",
    value: decimals.values[0].minus(decimals.values[1]).toFixed(),
  };
}

function skuTotal(rows: Record<string, unknown>[], field: "qty" | "amt") {
  const basis = `detail.skus[].${field}`;
  const recordCount = rows.length;
  const decimals = decimalSources(rows.map((row) => row[field]));
  if ("missing" in decimals)
    return { basis, operation: "sum", recordCount, missing: decimals.missing };
  return {
    basis,
    operation: "sum",
    recordCount,
    value: decimals.values.length
      ? decimals.values.reduce((total, value) => total.plus(value)).toFixed()
      : "0",
  };
}

type SalesPlanDetailLoad = { pageOwner: string; generation: string };

const salesPlanDetailKey = (load: SalesPlanDetailLoad, planId: string, versionId: string) =>
  JSON.stringify([load.pageOwner, load.generation, planId, versionId]);

export class Business {
  private readonly identityListeners = new Set<() => void>();

  watchIdentity(listener: () => void): () => void {
    this.identityListeners.add(listener);
    return () => {
      this.identityListeners.delete(listener);
    };
  }

  private notifyIdentity(): void {
    for (const listener of this.identityListeners) {
      try {
        listener();
      } catch {}
    }
  }

  private auth?: {
    token: string;
    tenantId: string;
    name: string;
    id: string;
    username: string;
    avatar?: string;
    permissionCodes?: string[];
    roles?: SalesPlanApprovalRole[];
  };
  private qr?: { id: string; loginId: string; createdAt: number };
  private readonly logins?: LoginAccounts;
  private passwordChallenge?: {
    id: string;
    createdAt: number;
    submitting: boolean;
    selection?: LoginSelection;
  };
  private warningAccess: {
    state: "unknown" | "allowed" | "denied";
    checking?: Promise<unknown>;
  } = { state: "unknown" };
  private epoch = new AbortController();
  private pageIdentityGeneration = randomUUID();
  private salesPlanPeriodRead = 0;
  private salesPlanPeriodIndex?: {
    epoch: AbortSignal;
    roles: NonNullable<Business["auth"]>["roles"];
    permissions: NonNullable<Business["auth"]>["permissionCodes"];
    expiresAt: number;
    page: SalesPlanPeriodPage;
  };
  private queryEpoch = new AbortController();
  private page?: Page;
  private preview?: Preview;
  private details = new Map<string, Detail>();
  private versionsByPlan = new Map<string, Collection>();
  private skusByVersion = new Map<string, Collection>();
  private readonly visibleWorkbenchContexts = new Map<
    string,
    { sequence: number; receivedAt: string; context: VisibleWorkbenchContext | null }
  >();

  private readonly pageIdentities = new Map<string, PageIdentity>();

  private readonly surfaces = new Map<string, WorkbenchSurface>();
  private requests = new Map<string, AbortController>();
  private readonly materialNames = new MaterialNameIndex();
  private salesPlanDetailHandoffs = new Map<
    string,
    { detail: GeaSalesPlanDetail; expiresAt: number }
  >();
  private modelRoutes = new Map<string, GeaModelRoute>();
  private readonly modelMetadataRetries = new Map<string, { at: number; ids: string[] }>();
  private readonly inventoryReads = new InventoryReadCache(Date.now, (value) =>
    this.capture.clone(value),
  );
  private readonly rejectedSqlLogins = new WeakMap<
    AbortSignal,
    { error: GeaResponseError; epoch: AbortController }
  >();
  private readonly pluginDelegations = new Map<
    string,
    { authToken: string; delegationToken: string }
  >();

  private customerInventoryAccess?: {
    authToken: string;
    profile: InventoryRoleProfile;
  };

  private readonly pluginSchemaCache = new Map<string, { at: number; columns: string[] }>();
  private capabilities: CapabilityRegistry;
  private loginExpired = false;
  readonly runId = randomUUID();
  private selectedBase: string;
  private environment: "production" | "test";
  private readonly environments: Record<string, string>;
  private readonly apiLog: GeaApiLogCenter;
  private readonly transport: DeploymentTransport;
  private readonly debugRuns = new DebugRunCoordinator();
  private readonly apiLogBatch: ApiLogBatch;
  private readonly gatewayRequests: GatewayRequests;
  private readonly salesTransactions: SalesPlanTransactions;
  get base(): string {
    return this.selectedBase;
  }

  identitySignal(): AbortSignal {
    return this.epoch.signal;
  }

  aiObservationScope(): ObservationScope | undefined {
    const auth = this.auth;
    if (!auth || this.salesReadonly) return;
    const base = this.base;
    const signal = this.epoch.signal;
    const request = (
      path: string,
      method: "GET" | "POST" | "DELETE",
      caller: AbortSignal,
      body?: string,
    ) =>
      this.transport.fetch(base + path, {
        method,
        headers: {
          Accept: "application/json",
          "X-Access-Token": auth.token,
          "X-Tenant-Id": auth.tenantId,
          ...(body !== undefined && { "Content-Type": "application/json" }),
        },
        body,
        signal: AbortSignal.any([signal, caller, AbortSignal.timeout(3000)]),
      });
    return {
      signal,
      redact: (text) => redactObservationText(text, auth.token),
      request: (path, caller, body) =>
        request(path, body === undefined ? "GET" : "POST", caller, body),
      ...(auth.id && {
        feedback: {
          owner: JSON.stringify([this.environment, base, auth.tenantId, auth.id]),
          signal,
          request,
        },
      }),
    };
  }

  async assertManagedPluginIdentity(
    environment: "production" | "test",
    signal: AbortSignal,
  ): Promise<void> {
    if (this.environment !== environment) throw Error("MANAGED_PLUGIN_LOGIN_REQUIRED");
    const auth = this.authenticated();
    const identity = object(
      await this.gatewayRequests.read(
        "/sys/user/getUserInfo",
        auth,
        AbortSignal.any([
          signal,
          this.epoch.signal,
          AbortSignal.timeout(this.config.requestTimeoutMs),
        ]),
      ),
    );
    const user = object(identity.userInfo);
    signal.throwIfAborted();
    if (
      this.auth !== auth ||
      this.environment !== environment ||
      String(user.id) !== auth.id ||
      String(user.loginTenantId ?? user.tenantId ?? "") !== auth.tenantId
    )
      throw Error("MANAGED_PLUGIN_IDENTITY_UNCONFIRMED");
  }

  pageSessionScope(): string | undefined {
    return this.auth ? `${this.runId}:${this.pageIdentityGeneration}` : undefined;
  }

  salesPlanStartupSignal(
    scope: string,
    endpoint: string,
    payload: Record<string, unknown>,
  ): AbortSignal {
    const queryRead =
      endpoint === "workbench/query" &&
      typeof payload.kind === "string" &&
      [
        "periods",
        "list",
        "versionSkus",
        "detail",
        "versions",
        "logs",
        "compare",
        "skuReview",
        "skuQuotes",
        "authorizedDealers",
        "reportList",
        "reportBatch",
      ].includes(payload.kind);
    const draftRead = endpoint === "sales-plan/draft" && !Object.hasOwn(payload, "draft");
    if (
      endpoint !== "workflow/config" &&
      !(endpoint === "approval/roles" && Object.keys(payload).length === 0) &&
      !queryRead &&
      !draftRead
    )
      throw Error("GEA_SALES_PLAN_STARTUP_READ_ONLY");
    this.authenticated();
    if (scope !== this.pageSessionScope()) throw Error("PAGE_IDENTITY_CHANGED");
    return this.epoch.signal;
  }

  customerInventoryIdentity(): InventoryRoleProfile | null {
    const auth = this.auth;
    const access = this.customerInventoryAccess;
    return auth && access?.authToken === auth.token ? access.profile : null;
  }

  selectEnvironment(payload: Record<string, unknown>) {
    keys(payload, ["environment"]);
    const environment = text(payload.environment);
    if (!Object.hasOwn(this.environments, environment)) throw new Error("INVALID_GEA_ENVIRONMENT");
    this.clearLogin();
    this.environment = environment as "production" | "test";
    this.selectedBase = this.environments[environment];
    return this.status();
  }

  async logout(payload: Record<string, unknown>, signal = new AbortController().signal) {
    keys(payload, ["forget"]);
    if (payload.forget !== undefined && payload.forget !== true)
      throw Error("GEA_INVALID_LOGIN_INPUT");
    const auth = this.auth;
    const scope = this.loginScope();
    const base = this.base;
    this.clearLogin();
    const removal =
      payload.forget && auth
        ? (this.logins?.forget(scope, "remove", auth.username, auth.id).then(
            () => true,
            () => false,
          ) ?? false)
        : undefined;
    let remoteLogout: "confirmed" | "unconfirmed" | "not-needed" = "not-needed";
    if (auth) {
      try {
        await this.authenticationRequest(
          "/sys/logout",
          AbortSignal.any([signal, AbortSignal.timeout(5000)]),
          {},
          auth.token,
          base,
        );
        remoteLogout = "confirmed";
      } catch {
        remoteLogout = "unconfirmed";
      }
    }
    const forgotten = await removal;
    return { ...this.status(), remoteLogout, ...(forgotten !== undefined && { forgotten }) };
  }

  private readonly sqlReadLimit: ReturnType<typeof createSqlReadLimit>;
  private readonly salesReadonly: ReturnType<typeof createSalesReadonly>;

  memoryScope(): MemoryScope {
    const auth = this.authenticated();
    if (!auth.id || !/^\d+$/.test(auth.tenantId)) throw Error("GEA_IDENTITY_INCOMPLETE");
    return {
      environment: this.environment,
      tenantId: auth.tenantId,
      userId: auth.id,
    };
  }

  readonly memory: PersonalMemoryGateway;

  feedbackOwner() {
    const auth = this.authenticated();
    const identity = {
      environment: this.environment,
      base: this.base,
      userId: auth.id,
      tenantId: auth.tenantId,
    };
    if (!identity.userId) throw Error("GEA_IDENTITY_INCOMPLETE");
    const signal = this.epoch.signal;
    return {
      identity: { ...identity, userId: identity.userId },
      signal,
      send: async (body: FormData, timeoutMs: number) => {
        signal.throwIfAborted();
        if (this.auth !== auth) throw Error("GEA_FEEDBACK_IDENTITY_MISMATCH");
        const response = await this.apiLog.metadataFetch(identity.base + "/ai/feedback/reports", {
          method: "POST",
          headers: {
            "X-Access-Token": auth.token,
            "X-Tenant-Id": auth.tenantId,
            Accept: "application/json",
          },
          body,
          redirect: "error",
          signal: AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]),
        });
        signal.throwIfAborted();
        return response;
      },
    };
  }

  readonly capture: GeaRequestCapture;

  constructor(
    readonly config: Deployment,
    store: LoginStore | undefined = desktopLoginStore(config.runtimeDir),
  ) {
    this.logins = store && new LoginAccounts(store);
    this.capture = new GeaRequestCapture(
      resolve(config.runtimeDir, "feedback-evidence"),
      () => {
        const auth = this.auth;
        return auth?.id
          ? {
              environment: this.environment,
              base: this.base,
              userId: auth.id,
              tenantId: auth.tenantId,
            }
          : undefined;
      },
      () => this.base,
      config.feedbackCapture,
    );
    this.memory = new PersonalMemoryGateway(config.memoryGatewayUrl, {
      allowPrivateHttp: config.memoryGatewayAllowPrivateHttp,
      timeoutMs: config.requestTimeoutMs,
      identity: () => {
        const auth = this.authenticated();
        return {
          token: auth.token,
          scope: this.memoryScope(),
          signal: this.epoch.signal,
        };
      },
      expire: (identity) => {
        if (
          this.auth?.token === identity.token &&
          this.epoch.signal === identity.signal &&
          !identity.signal.aborted
        )
          this.clearLogin(true);
      },
      fetch: (url, init) => this.apiLog.fetch(url, init),
    });
    this.sqlReadLimit = createSqlReadLimit(config.sqlReadLimit);
    this.salesReadonly = createSalesReadonly(
      config.workbenchCapability?.readonlyValidation,
      config.analysisAgentCode,
      () => this.base,
    );
    this.capabilities = createCapabilityRegistry([
      sharedAgentCapability,
      workbenchContract({
        surface: "gea-workbench",
        pageIds: ["gea-workbench"],
        ...config.workbenchCapability,
      }),
    ]);
    validateServiceAccounts(config.serviceAccounts);
    const resolved = resolveEnvironments(config);
    this.selectedBase = resolved.baseUrl;
    this.environment = resolved.environment;
    this.environments = resolved.environments;
    this.transport = new DeploymentTransport(
      {
        ...config,
        environments: resolved.environments,
      },
      () => ({
        environment: this.environment,
        base: this.base,
        signal: this.epoch.signal,
        identity: this.auth,
      }),
    );
    this.apiLog = new GeaApiLogCenter(
      () => this.environment,
      undefined,
      this.transport.fetch,
      this.salesReadonly?.beforeRequest,
      (url, headers, caller) => {
        const auth = this.auth;
        const epoch = this.epoch.signal;
        const token = headers.get("X-Access-Token") ?? new URL(url).searchParams.get("token");
        const tenant = headers.get("X-Tenant-Id");
        const owned =
          !!auth &&
          url.startsWith(this.base + "/") &&
          token === auth.token &&
          (tenant === null || tenant === auth.tenantId);
        return (response) => {
          if (
            owned &&
            response.status === 401 &&
            this.auth === auth &&
            this.epoch.signal === epoch &&
            !epoch.aborted &&
            !caller?.aborted
          )
            this.clearLogin(true);
        };
      },
      () => this.pageIdentityGeneration,
      this.capture,
    );
    this.apiLogBatch = new ApiLogBatch(this.apiLog, this.debugRuns);
    this.gatewayRequests = new GatewayRequests({
      scope: () => ({ base: this.base, signal: this.epoch.signal }),
      timeoutMs: config.requestTimeoutMs,
      fetch: (url, init, purpose) => this.apiLog.fetch(url, init, purpose),
      expire: (identity) => {
        if (identity && this.auth?.token === identity.token) this.clearLogin(true);
      },
      decode: (raw, path) => {
        if (path === "/aiportal/agent/market" || path === "/sys/dict/getDictItems/business_domain")
          return object(JSON.parse(raw));
        const data = object(parseJson(raw, salesPlanDimensionsPath(path)));
        return { ...data, result: decodeSalesPlanResult(path, data.result) };
      },
    });
    this.salesTransactions = new SalesPlanTransactions({
      scope: (effect) => {
        this.assertExecutionAllowed(this.config.analysisAgentCode, effect);
        if (effect === "submit" && !this.auth) {
          const error = new GeaResponseError(401, {
            message: "请先登录后再修改重提销售计划",
          });
          error.details.resubmitUnavailableReason = "signed-out";
          throw error;
        }
        return {
          auth: this.authenticated(),
          base: this.base,
          signal: this.epoch.signal,
        };
      },
      query: (payload, signal) => this.workbenchQuery(payload, signal),
      workflow: (signal) => this.workflowConfig({}, signal),
      permissions: (signal) => this.refreshPermissions(signal),
      fetch: this.apiLog.fetch,
      expire: (identity) => {
        if (this.auth === identity) this.clearLogin(true);
      },
      decode: parseJson,
      timeoutMs: config.requestTimeoutMs,
      periodPageSize: config.periodPageSize,
    });
  }

  desktopLoginSnapshot(): unknown {
    if (this.logins?.shared) return null;
    return this.auth
      ? {
          schema: 1,
          environment: this.environment,
          base: this.base,
          auth: { ...this.auth },
        }
      : null;
  }
  persistentLoginSnapshot(): unknown {
    return this.desktopLoginSnapshot();
  }
  restorePersistentLogin(value: unknown): void {
    this.restoreDesktopLogin(value);
  }
  restoreDesktopLogin(value: unknown): void {
    if (this.logins?.shared) return;
    const saved = object(value);
    if (
      saved.schema !== 1 ||
      typeof saved.environment !== "string" ||
      this.environments[saved.environment] !== saved.base
    )
      throw Error("DESKTOP_LOGIN_SCOPE_MISMATCH");
    const auth = object(saved.auth);
    if (
      typeof auth.token !== "string" ||
      !auth.token ||
      auth.token.length > 16384 ||
      typeof auth.tenantId !== "string" ||
      !/^\d+$/.test(auth.tenantId)
    )
      throw Error("DESKTOP_LOGIN_INVALID");
    this.clearLogin();
    this.environment = saved.environment as "production" | "test";
    this.selectedBase = this.environments[saved.environment];
    this.auth = {
      token: auth.token,
      tenantId: auth.tenantId,
      name: text(auth.name),
      id: text(auth.id),
      username: text(auth.username),
      avatar: avatarUrl(auth.avatar, this.base),
    };
    this.notifyIdentity();
  }

  dispose(): void {
    this.clearLogin();
    this.epoch.abort();
    this.queryEpoch.abort();
  }

  private clearQuery(): void {
    this.queryEpoch.abort();
    this.queryEpoch = new AbortController();
    this.page = undefined;
    this.preview = undefined;
    this.details.clear();
    this.versionsByPlan.clear();
    this.skusByVersion.clear();

    for (const request of this.requests.values()) request.abort();
    this.requests.clear();
  }

  private clearLogin(expired = false): void {
    this.apiLog.invalidateReplays();
    this.epoch.abort();
    this.epoch = new AbortController();
    this.warningAccess = { state: "unknown" };
    this.pageConnections = new PageConnectionLog();
    this.pageIdentityGeneration = randomUUID();
    this.auth = undefined;
    this.salesPlanPeriodIndex = undefined;
    this.materialNames.clear();
    this.salesPlanDetailHandoffs = new Map();
    this.customerInventoryAccess = undefined;
    this.modelRoutes.clear();
    this.transport.clearModels();
    this.modelMetadataRetries.clear();
    this.pluginDelegations.clear();
    this.moduleMcpCache.clear();
    this.clearTurnReplays();
    this.turnStops.clear();
    this.salesTransactions.clear();
    this.qr = undefined;
    this.passwordChallenge = undefined;
    this.loginExpired = expired;

    this.visibleWorkbenchContexts.clear();
    this.surfaces.clear();

    this.pageIdentities.clear();
    this.clearQuery();
    this.notifyIdentity();
  }

  updateVisibleWorkbenchContext(sessionId: string, payload: Record<string, unknown>): void {
    this.authenticated();
    if (!/^session-[0-9a-f-]{36}$/.test(sessionId)) throw new Error("INVALID_WORKBENCH_SESSION");
    const sequence = integer(payload.sequence, 1);
    const previous = this.visibleWorkbenchContexts.get(sessionId);
    if (
      previous &&
      (sequence < previous.sequence || (sequence === previous.sequence && !previous.context))
    )
      return;
    const receivedAt = new Date().toISOString();
    this.visibleWorkbenchContexts.set(sessionId, { sequence, receivedAt, context: null });
    if (payload.format === "gea-workbench-unavailable-v1") {
      keys(payload, ["format", "sequence"]);
      return;
    }
    const context = validateVisibleWorkbenchContext(payload);
    this.visibleWorkbenchContexts.set(sessionId, { sequence, receivedAt, context });
  }

  clearVisibleWorkbenchContext(sessionId: string): void {
    if (!/^session-[0-9a-f-]{36}$/.test(sessionId)) throw new Error("INVALID_WORKBENCH_SESSION");
    this.visibleWorkbenchContexts.delete(sessionId);
  }

  workbenchStateSnapshot(
    sessionId: string,
  ): { sequence: number; state: VisibleWorkbenchContext } | undefined {
    const value = this.visibleWorkbenchContexts.get(sessionId);
    return value?.context ? { sequence: value.sequence, state: value.context } : undefined;
  }

  touchPageIdentity(sessionId: string, identity: Omit<PageIdentity, "at">): void {
    if (!sessionId) return;
    this.pageIdentities.set(sessionId, { ...identity, at: Date.now() });
  }

  clearPageIdentity(sessionId: string, pluginId?: string): void {
    const current = this.pageIdentities.get(sessionId);
    if (!current) return;
    if (pluginId && current.pluginId !== pluginId) return;
    this.pageIdentities.delete(sessionId);
  }

  setSurface(sessionId: string, input: { menu?: unknown; title?: unknown }): WorkbenchSurface {
    if (!/^session-[0-9a-f-]{36}$/.test(sessionId)) throw new Error("INVALID_WORKBENCH_SESSION");
    const next = normalizeSurface(input);
    const previous = this.surfaces.get(sessionId);
    this.surfaces.set(sessionId, next);

    while (this.surfaces.size > 500) {
      const oldest = this.surfaces.keys().next();
      if (oldest.done || oldest.value === sessionId) break;
      this.surfaces.delete(oldest.value);
    }

    if (previous !== undefined && previous.menu !== next.menu) {
      this.visibleWorkbenchContexts.delete(sessionId);
      this.pageIdentities.delete(sessionId);
    }
    return next;
  }

  surfaceFor(sessionId: string): WorkbenchSurface | undefined {
    return this.surfaces.get(sessionId);
  }

  clearSurface(sessionId: string, menu: string): void {
    if (this.surfaces.get(sessionId)?.menu !== menu) return;
    this.surfaces.delete(sessionId);
  }

  workbenchPresenceFor(sessionId: string): WorkbenchPresence {
    return workbenchPresence({ surface: this.surfaces.get(sessionId) });
  }

  currentPageIdentity(sessionId: string): PageIdentity | undefined {
    const value = this.pageIdentities.get(sessionId);
    if (!value) return undefined;
    if (!pageIdentityFresh(value)) {
      this.pageIdentities.delete(sessionId);
      return undefined;
    }
    return value;
  }

  visibleWorkbenchContext(sessionId: string, focus?: string): string {
    const value = this.visibleWorkbenchContexts.get(sessionId);

    const presence = this.workbenchPresenceFor(sessionId);
    if (!presence.inWorkbench) {
      return JSON.stringify({
        source: "GEA_RENDERED_WORKBENCH",
        coverage: "none",
        authority: "read-only-ui-context",
        inWorkbench: false,
        signal: presence.signal,
        menu: presence.menu,
        menuTitle: presence.menuTitle,
        availability: "not-in-workbench",
        code: "PAGE_NOT_IN_WORKBENCH",
        reason:
          `这个对话在「${presence.menuTitle}」（主对话），没有业务页面证据：不要推断用户在看哪一页，也不要去打开页面。` +
          "这只影响“当前页可见行”这类问题；按月或按范围的数据问题请直接用只读数据工具查询并作答（query_business_data、gea_sales_plan_read；不要自己写 SQL），不要因此拒答或索要经销商编码。" +
          "确实需要“这一屏”时，说清需要哪一页，让用户从左侧功能区点开对应菜单。",
      });
    }
    if (!value?.context) {
      const identity = this.currentPageIdentity(sessionId);
      if (identity) return currentPageEnvelope(identity);
      return JSON.stringify({
        source: "GEA_RENDERED_WORKBENCH",
        coverage: "none",
        authority: "read-only-ui-context",
        inWorkbench: true,
        signal: presence.signal,
        menu: presence.menu,
        menuTitle: presence.menuTitle,
        availability: "in-workbench-no-snapshot",
        code: "PAGE_HAS_NO_SNAPSHOT",
        reason: `这个对话在业务菜单「${presence.menuTitle}」里，但这一屏还没有上报可见行快照：先用 gea_page 读这一屏，或直接按范围用只读数据工具查询。`,
      });
    }
    const compressed = compressForModel(value.context, focus === undefined ? {} : { focus });
    let context: unknown = value.context;
    try {
      context = JSON.parse(compressed.json);
    } catch {}
    const body = JSON.stringify({
      source: "GEA_RENDERED_WORKBENCH",
      renderedAt: value.receivedAt,
      coverage: "current-visible-page",
      authority: "read-only-ui-context",
      inWorkbench: true,
      signal: presence.signal,
      menu: presence.menu,
      menuTitle: presence.menuTitle,
      context,
      ...(compressed.compressed
        ? { contextNote: compressed.note, contextOmitted: compressed.omitted }
        : {}),
    });
    return body;
  }

  async waitVisibleWorkbenchContext(
    sessionId: string,
    timeoutMs = 2000,
    focus?: string,
  ): Promise<string> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (this.visibleWorkbenchContexts.has(sessionId))
        return this.visibleWorkbenchContext(sessionId, focus);
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    return this.visibleWorkbenchContext(sessionId, focus);
  }

  expireModelLogin(): void {
    if (this.auth) this.clearLogin(true);
  }

  private readonly avatarRefreshes = new WeakMap<object, Promise<void>>();

  async refreshMissingAvatar(signal: AbortSignal): Promise<void> {
    const auth = this.auth;
    if (!auth || auth.avatar) return;
    const pending = this.avatarRefreshes.get(auth);
    if (pending) return pending;
    const refresh = (async () => {
      try {
        const identity = object(
          await this.gatewayRequests.read(
            "/sys/user/getUserInfo",
            auth,
            AbortSignal.any([signal, this.epoch.signal]),
          ),
        );
        const user = object(identity.userInfo);
        if (this.auth !== auth || String(user.id) !== auth.id) return;
        const avatar = avatarUrl(user.avatar, this.base);
        if (avatar) {
          auth.avatar = avatar;
          this.notifyIdentity();
        }
      } catch {
        this.avatarRefreshes.delete(auth);
      }
    })();
    this.avatarRefreshes.set(auth, refresh);
    return refresh;
  }

  private readonly permissionRefreshes = new WeakMap<object, Promise<void>>();

  async refreshPermissions(signal: AbortSignal): Promise<void> {
    const auth = this.auth;
    if (!auth || auth.permissionCodes !== undefined) return;
    const pending = this.permissionRefreshes.get(auth);
    if (pending) return pending;
    const refresh = (async () => {
      try {
        const result = object(
          await this.gatewayRequests.read(
            "/sys/permission/getPermCode",
            auth,
            AbortSignal.any([signal, this.epoch.signal]),
          ),
        );
        if (
          !Array.isArray(result.codeList) ||
          result.codeList.some((code) => typeof code !== "string")
        )
          throw new Error("GEA_INVALID_PERMISSION_CODES");
        if (this.auth === auth) auth.permissionCodes = [...new Set(result.codeList as string[])];
      } catch (error) {
        this.permissionRefreshes.delete(auth);
        if (signal.aborted || !this.auth) throw error;
      }
    })();
    this.permissionRefreshes.set(auth, refresh);
    return refresh;
  }

  private readonly roleRefreshes = new WeakMap<object, Promise<void>>();
  private gatewaySession?: {
    authToken: string;
    conversationId: string;
    sessionId: string;
    delegationToken: string;
  };

  async refreshApprovalRoles(
    signal: AbortSignal,
    options: { force?: boolean } = {},
  ): Promise<void> {
    const native = this.capabilities.get("gea-workbench");
    if (!native || native.enabled === false || native.data?.mock) return;
    const auth = this.auth;
    if (!auth || (!options.force && auth.roles !== undefined)) return;
    const pending = this.roleRefreshes.get(auth);
    if (pending) return pending;
    const refresh = (async () => {
      try {
        const combined = AbortSignal.any([signal, this.epoch.signal]);
        const agentCode = this.config.analysisAgentCode;
        let session =
          this.gatewaySession && this.gatewaySession.authToken === auth.token
            ? this.gatewaySession
            : undefined;
        if (!session) {
          const requestId = randomUUID(),
            conversationId = randomUUID();
          const response = await this.apiLog.fetch(this.base + "/ai/gateway/agent/session", {
            method: "POST",
            redirect: "error",
            signal: combined,
            headers: {
              Accept: "application/json",
              "Content-Type": "application/json",
              "X-Access-Token": auth.token,
              "X-Tenant-Id": auth.tenantId,
              "X-Request-Id": requestId,
            },
            body: JSON.stringify({
              agentCode,
              channel: "AI_PORTAL",
              requestId,
              conversationId,
            }),
          });
          if (!response.ok) throw await geaResponseError(response, [auth.token]);
          const body = object(parseJson(await response.text()));
          const result = object(body.result);
          const context = object(result.gatewayContext);
          const sessionId = text(context.sessionId);
          const delegationToken = text(result.delegationToken);
          if (
            body.success !== true ||
            object(result.accessDecision).allowed !== true ||
            !sessionId ||
            !delegationToken
          )
            throw new Error("GEA_APPROVAL_SESSION_REJECTED");
          session = {
            authToken: auth.token,
            conversationId,
            sessionId,
            delegationToken,
          };
          this.gatewaySession = session;
        }
        const resolved = object(
          await this.gatewayRequests.write(
            "/ai/gateway/agent/session/current-user/resolve",
            auth,
            combined,
            {
              agentCode,
              sessionId: session.sessionId,
              conversationId: session.conversationId,
              delegationToken: session.delegationToken,
            },
          ),
        );
        if (resolved.success !== true) throw new Error("GEA_APPROVAL_ROLES_UNAVAILABLE");
        const roles = Array.isArray(resolved.roles) ? resolved.roles : [];
        const mapped: SalesPlanApprovalRole[] = roles
          .filter(
            (entry): entry is Record<string, unknown> =>
              Boolean(entry) && typeof entry === "object" && !Array.isArray(entry),
          )
          .map((entry) => ({ code: text(entry.code), name: text(entry.name) }));
        if (this.auth === auth) auth.roles = mapped;
      } catch (error) {
        if (error instanceof SalesReadonlyError) throw error;
        if (signal.aborted || !this.auth) throw error;
      }
    })();
    this.roleRefreshes.set(auth, refresh);

    void refresh
      .catch(() => {})
      .finally(() => {
        if (this.roleRefreshes.get(auth) === refresh) this.roleRefreshes.delete(auth);
      });
    return refresh;
  }

  status() {
    const readonlyValidation = this.salesReadonly?.snapshot();
    const models = this.modelRoutes.get(WORKBENCH_AGENT_CODE)?.models;
    const resubmitUnavailableReason = this.auth ? undefined : "signed-out";
    return {
      environment: this.environment,
      environments: Object.keys(this.environments),
      authenticated: Boolean(this.auth),
      pageScope: this.pageSessionScope() ?? null,
      resubmitConnected: resubmitUnavailableReason === undefined,
      resubmitUnavailableReason,
      loginState: this.auth ? "authenticated" : this.loginExpired ? "expired" : "signed-out",
      permissionCodes: this.auth?.permissionCodes,
      roles: this.auth?.roles,
      user: this.auth
        ? {
            name: this.auth.name,
            tenantId: this.auth.tenantId,
            id: this.auth.id,
            username: this.auth.username,
            avatar: this.auth.avatar,
          }
        : null,
      source: this.base,
      provider: this.config.analysisMode === "model" ? "gea-analysis" : "gea-proof",
      model:
        models?.length &&
        this.config.analysisModel !== AUTO_MODEL &&
        !models.includes(this.config.analysisModel)
          ? models[0]
          : this.config.analysisModel,
      discoveredModels: models ?? [],
      mode: this.config.analysisMode,
      runId: this.runId,
      ...(readonlyValidation ? { readonlyValidation } : {}),
    };
  }

  private authenticated(): NonNullable<Business["auth"]> {
    if (!this.auth) throw new Error("LOGIN_REQUIRED");
    return this.auth;
  }

  async salesPlanDraft(
    payload: Record<string, unknown>,
    caller: AbortSignal,
    detailLoad?: SalesPlanDetailLoad,
  ) {
    this.assertExecutionAllowed(this.config.analysisAgentCode, "draft");
    keys(payload, ["planId", "versionId", "approvalRole", "draft"]);
    const auth = this.authenticated();
    const signal = AbortSignal.any([caller, this.epoch.signal]);
    const planId = text(payload.planId),
      versionId = text(payload.versionId);
    const approvalRole =
      payload.approvalRole === undefined ? undefined : text(payload.approvalRole);
    if (
      approvalRole !== undefined &&
      !["region", "province", "area", "category"].includes(approvalRole)
    )
      throw new Error("INVALID_PAYLOAD");
    const draftRole = approvalRole as ApprovalStageId | undefined;
    const owner = createHash("sha256")
      .update(JSON.stringify([this.base, auth.tenantId, auth.id, planId, versionId]))
      .digest("hex");
    const dir = resolve(this.config.runtimeDir, "approval-drafts");
    const file = resolve(dir, owner + ".json");
    const canHandoff = detailLoad && payload.draft === undefined;
    const handoffs = this.salesPlanDetailHandoffs;
    const readDetail = () => this.workbenchQuery({ kind: "detail", query: { planId } }, signal);
    const detail = (await (canHandoff
      ? this.capture.prepare(readDetail)
      : readDetail())) as GeaSalesPlanDetail;
    const row = {
      planId,
      versionId,
      status: detail.currentVersion.status,
      planTypeCode: detail.currentVersion.planTypeCode,
    };
    const sourceSnapshot = salesPlanDraftSnapshot(row, detail);
    if (!sourceSnapshot) throw new Error("STALE_DRAFT_VERSION");
    if (payload.draft !== undefined) {
      const draft = payload.draft as SalesPlanLocalDraft;
      if (!salesPlanDraftMatches(draft, row, detail, draftRole)) throw new Error("STALE_DRAFT");

      const value = {
        draft: draftRole ? { ...draft, role: draftRole } : draft,
        savedAt: new Date().toISOString(),
        storage: "host",
      };
      signal.throwIfAborted();
      await mkdir(dir, { recursive: true, mode: 0o700 });
      const temp = resolve(dir, owner + "." + randomUUID() + ".tmp");
      await writeFile(temp, JSON.stringify(value), { mode: 0o600 });
      signal.throwIfAborted();
      await rename(temp, file);
      return value;
    }
    const completed = <T>(value: T) => {
      signal.throwIfAborted();
      if (canHandoff) {
        const key = salesPlanDetailKey(detailLoad, planId, versionId);
        handoffs.delete(key);
        if (handoffs.size >= 200) handoffs.delete(handoffs.keys().next().value!);
        handoffs.set(key, { detail, expiresAt: Date.now() + 15_000 });
      }
      return value;
    };
    try {
      const stored = JSON.parse(await readFile(file, "utf8"));
      signal.throwIfAborted();
      if (
        salesPlanLocalDraftValid(stored.draft, planId, versionId) &&
        stored.draft.status !== row.status
      )
        return completed({ draft: null, sourceSnapshot });
      if (!salesPlanDraftMatches(stored.draft, row, detail))
        return completed({ draft: null, stale: true, sourceSnapshot });
      return completed({ ...stored, sourceSnapshot });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      return completed({ draft: null, sourceSnapshot });
    }
  }

  async workflowConfig(payload: Record<string, unknown>, caller: AbortSignal) {
    this.salesReadonly?.assertWorkflow();
    this.assertExecutionAllowed(this.config.analysisAgentCode);
    keys(payload, []);
    const auth = this.authenticated();
    const signal = AbortSignal.any([
      caller,
      this.epoch.signal,
      AbortSignal.timeout(this.config.requestTimeoutMs),
    ]);
    return readSalesPlanWorkflowConfig(this.base, auth.token, this.apiLog.fetch, signal);
  }

  async branchStorage(payload: Record<string, unknown>, caller: AbortSignal) {
    this.assertExecutionAllowed("branch-inventory");
    const auth = this.authenticated();
    const config = this.config.fcStorage?.[this.environment];
    const matches = config?.users?.filter(
      (user) => user.tenantId === auth.tenantId && user.userId === auth.id,
    );
    if (!config?.published || matches?.length !== 1) throw Error("FC_STORAGE_NOT_CONFIGURED");
    const signal = AbortSignal.any([
      caller,
      this.epoch.signal,
      AbortSignal.timeout(this.config.requestTimeoutMs),
    ]);
    let delegation = this.pluginDelegations.get("branch-inventory");
    if (delegation?.authToken !== auth.token) {
      delegation = await this.capture.prepare(async () => {
        const requestId = randomUUID();
        const response = await this.apiLog.fetch(this.base + "/ai/gateway/agent/session", {
          method: "POST",
          redirect: "error",
          signal,
          headers: {
            "Content-Type": "application/json",
            "X-Access-Token": auth.token,
            "X-Tenant-Id": auth.tenantId,
            "X-Request-Id": requestId,
          },
          body: JSON.stringify({
            agentCode: "branch-inventory",
            channel: "AI_PORTAL",
            requestId,
            conversationId: randomUUID(),
          }),
        });
        const body = object(await response.json());
        const session = object(body.result);
        signal.throwIfAborted();
        if (this.auth !== auth) throw Error("STALE_LOGIN");
        if (
          !response.ok ||
          body.success !== true ||
          object(session.accessDecision).allowed !== true ||
          !text(session.delegationToken)
        )
          throw Error("GEA_PLUGIN_SESSION_REJECTED");
        return {
          authToken: auth.token,
          delegationToken: text(session.delegationToken),
        };
      });
      this.pluginDelegations.set("branch-inventory", delegation);
    }
    const token = this.capture.reuse(delegation!).delegationToken;
    const result = await fcStorage(
      config,
      {
        tenantId: auth.tenantId,
        userId: auth.id,
        warehouses: matches[0].warehouses,
      },
      payload,
      async (request) => {
        signal.throwIfAborted();
        this.assertExecutionAllowed("branch-inventory");
        if (this.auth !== auth) throw Error("STALE_LOGIN");
        const response = await this.apiLog.fetch(this.base.replace(/\/$/, "") + "/ai/sql/execute", {
          method: "POST",
          redirect: "error",
          signal,
          headers: {
            "Content-Type": "application/json",
            "X-Delegation-Token": token,
            "X-Request-Id": randomUUID(),
          },
          body: JSON.stringify(request),
        });
        const body = await response.json();
        signal.throwIfAborted();
        if (this.auth !== auth) throw Error("STALE_LOGIN");
        if (!response.ok && body?.success === true) throw Error("FC_STORAGE_INVALID_RESPONSE");
        return body;
      },
    );
    signal.throwIfAborted();
    if (this.auth !== auth) throw Error("STALE_LOGIN");
    return result;
  }

  async searchPeople(payload: unknown, caller: AbortSignal) {
    this.assertExecutionAllowed("aps");
    const auth = this.authenticated();
    const signal = AbortSignal.any([caller, this.epoch.signal]);
    return searchPeople(
      payload,
      (path, active) => this.gatewayRequests.read(path, auth, active),
      signal,
    );
  }

  async warningStorage(payload: unknown, caller: AbortSignal) {
    this.assertExecutionAllowed("aps");
    if (
      ["warning-access", "warning-measure", "warning-inventory-age"].includes(
        text(object(payload).operation),
      )
    ) {
      const auth = this.authenticated();
      const signal = AbortSignal.any([caller, this.epoch.signal, AbortSignal.timeout(145000)]);
      if (!auth.id || !auth.username || !auth.tenantId) throw Error("GEA_IDENTITY_INCOMPLETE");
      const result = await warningAuthority(payload, {
        auth: {
          id: String(auth.id),
          username: auth.username,
          tenantId: auth.tenantId,
          token: auth.token,
        },
        base: this.base,
        signal,
        fetcher: this.apiLog.fetch,
        client: () => this.moduleMcp("aps", signal),
        cube: this.config.cubeMcpCodes?.[this.environment] ?? "",
      });
      signal.throwIfAborted();
      if (this.auth !== auth) throw Error("STALE_LOGIN");
      return result;
    }
    if (object(payload).operation === "scope-directory") {
      keys(object(payload), ["operation", "kind"]);
      const signal = AbortSignal.any([caller, this.epoch.signal]);
      return warningScopeDirectory(object(payload).kind, (query) =>
        this.pluginSql(query, signal, true),
      );
    }
    const auth = this.authenticated();
    const signal = AbortSignal.any([
      caller,
      this.epoch.signal,
      AbortSignal.timeout(this.config.requestTimeoutMs),
    ]);
    const requestId = randomUUID();
    const sessionResponse = await this.apiLog.fetch(this.base + "/ai/gateway/agent/session", {
      method: "POST",
      redirect: "error",
      signal,
      headers: {
        "Content-Type": "application/json",
        "X-Access-Token": auth.token,
        "X-Tenant-Id": auth.tenantId,
        "X-Request-Id": requestId,
      },
      body: JSON.stringify({
        agentCode: "aps",
        channel: "AI_PORTAL",
        requestId,
        conversationId: randomUUID(),
      }),
    });
    const sessionBody = object(await sessionResponse.json());
    const session = object(sessionBody.result);
    signal.throwIfAborted();
    if (this.auth !== auth) throw Error("STALE_LOGIN");
    if (
      !sessionResponse.ok ||
      sessionBody.success !== true ||
      object(session.accessDecision).allowed !== true ||
      !text(session.delegationToken)
    )
      throw Error("GEA_PLUGIN_SESSION_REJECTED");
    const owner = {
      key: JSON.stringify([this.environment, auth.tenantId ?? null, String(auth.id)]),
      environment: this.environment,
      tenantId: auth.tenantId ?? null,
      id: String(auth.id),
      username: auth.username,
      name: auth.name || auth.username,
    };
    return warningStorage(owner, payload, async (sql, parameters, idempotencyKey) => {
      signal.throwIfAborted();
      if (this.auth !== auth) throw Error("STALE_LOGIN");
      const response = await this.apiLog.fetch(this.base.replace(/\/$/, "") + "/ai/sql/execute", {
        method: "POST",
        redirect: "error",
        signal,
        headers: {
          "Content-Type": "application/json",
          "X-Delegation-Token": text(session.delegationToken),
          "X-Request-Id": idempotencyKey,
        },
        body: JSON.stringify({
          dataSourceCode: "PG-Warning",
          sql,
          parameters,
          idempotencyKey,
        }),
      });
      const body = object(await response.json());
      signal.throwIfAborted();
      if (this.auth !== auth) throw Error("STALE_LOGIN");
      if (!response.ok || body?.success !== true)
        throw await geaResponseError(
          new Response(JSON.stringify(body), {
            status: response.status,
            headers: { "Content-Type": "application/json" },
          }),
          [auth.token, text(session.delegationToken)],
        );
      return body;
    });
  }

  async warningScheduler(payload: unknown, caller: AbortSignal) {
    this.assertExecutionAllowed("aps");
    const auth = this.authenticated();
    if (this.environment !== "production") throw Error("WARNING_SCHEDULER_ENVIRONMENT_UNAVAILABLE");
    const signal = AbortSignal.any([
      caller,
      this.epoch.signal,
      AbortSignal.timeout(this.config.requestTimeoutMs),
    ]);
    const request = object(payload);
    if (
      !["poll", "complete", "xxl", "feishu-status", "feishu-recipient", "feishu-send"].includes(
        text(request.operation),
      )
    )
      throw Error("WARNING_SCHEDULER_OPERATION_INVALID");
    signal.throwIfAborted();
    const { manual, recheck, receiptSession, ...input } = request;
    const operation = text(input.operation);
    if (
      operation === "complete" &&
      receiptSession !== undefined &&
      receiptSession !== this.pageIdentityGeneration
    )
      throw Error("STALE_LOGIN");
    const gate = this.warningAccess;
    const probe = operation === "feishu-status" && recheck === true;
    const background = operation === "poll" || (operation === "feishu-status" && manual !== true);
    const paused = { paused: true, reason: "AGENT_ACCESS_DENIED" };
    const send = async () => {
      signal.throwIfAborted();
      const response = await this.apiLog.fetch(this.transport.warningUrl(), {
        method: "POST",
        redirect: "error",
        signal,
        headers: {
          "Content-Type": "application/json",
          "X-Access-Token": auth.token,
          "X-Tenant-Id": auth.tenantId ?? "",
        },
        body: JSON.stringify(input),
      });
      signal.throwIfAborted();
      if (this.auth !== auth) throw Error("STALE_LOGIN");
      if (response.status === 401) {
        this.clearLogin(true);
        throw Error("STALE_LOGIN");
      }
      const body = object(await response.json());
      signal.throwIfAborted();
      if (this.auth !== auth) throw Error("STALE_LOGIN");
      if (
        background &&
        response.status === 403 &&
        body.ok === false &&
        body.reason === "AGENT_ACCESS_DENIED"
      ) {
        if (gate.state !== "denied") console.info("APS_WARNING_POLLING_PAUSED");
        gate.state = "denied";
        return paused;
      }
      if (!response.ok || body.ok !== true)
        throw Object.assign(Error(text(body.error) || "预警调度服务不可用"), {
          code: "WARNING_SCHEDULER_FAILED",
        });
      if (background && (gate.state === "unknown" || probe)) {
        if (gate.state === "denied") console.info("APS_WARNING_POLLING_RESUMED");
        gate.state = "allowed";
      }
      if (operation === "poll" && object(body.value).job)
        return { ...object(body.value), receiptSession: this.pageIdentityGeneration };
      return body.value;
    };
    if (!background) return send();
    if (probe && gate.state === "unknown" && !gate.checking) return { paused: false };
    if (gate.checking) {
      await gate.checking;
      signal.throwIfAborted();
      if (this.auth !== auth) throw Error("STALE_LOGIN");
      if (probe) return gate.state === "denied" ? paused : { paused: false };
    }
    if (gate.state === "denied" && !probe) return paused;
    if (gate.state === "allowed") return probe ? { paused: false } : send();
    const first = send();
    gate.checking = first;
    try {
      const result = await first;
      return probe && !object(result).paused ? { resumed: true } : result;
    } finally {
      gate.checking = undefined;
    }
  }

  async authorizeSapOperator(caller: AbortSignal): Promise<boolean> {
    this.assertExecutionAllowed("base-safety-stock");
    const auth = this.authenticated();
    const identitySignal = AbortSignal.any([caller, this.identitySignal()]);
    try {
      const result = object(
        await this.gatewayRequests.read(
          "/sys/permission/getPermCode",
          auth,
          AbortSignal.any([identitySignal, AbortSignal.timeout(3000)]),
        ),
      );
      identitySignal.throwIfAborted();
      return (
        this.auth === auth &&
        Array.isArray(result.codeList) &&
        result.codeList.includes(sapFreezeOperatePermission)
      );
    } catch {
      identitySignal.throwIfAborted();
      return false;
    }
  }

  async sapDaily(payload: Record<string, unknown>, caller: AbortSignal) {
    this.assertExecutionAllowed("base-safety-stock");
    if (this.environment !== "production" || this.base !== "https://gea.synear.cn/gea-boot")
      throw Error("SAP 服务环境无效");
    const auth = this.authenticated();
    const signal = AbortSignal.any([caller, this.identitySignal()]);
    const value = await requestSapDaily(
      this.transport.warningUrl(),
      auth,
      payload,
      signal,
      this.transport.fetch,
    );
    signal.throwIfAborted();
    if (this.auth !== auth) throw Error("STALE_LOGIN");
    return value;
  }
  private async sapProxy(
    plant: string,
    sku: string,
    caller: AbortSignal,
    action?: "freeze" | "unfreeze",
  ) {
    this.assertExecutionAllowed("base-safety-stock");
    if (this.environment !== "production" || this.base !== "https://gea.synear.cn/gea-boot")
      throw Error("SAP 服务环境无效");
    const auth = this.authenticated();
    const signal = AbortSignal.any([caller, this.identitySignal()]);
    const result = await sapRequest(
      this.transport.warningUrl(),
      auth,
      plant,
      sku,
      signal,
      this.transport.fetch,
      action,
    );
    signal.throwIfAborted();
    if (this.auth !== auth) throw Error("STALE_LOGIN");
    return result;
  }
  async sapFreezeChange(
    plant: string,
    sku: string,
    action: "freeze" | "unfreeze",
    caller: AbortSignal,
  ) {
    const result = await this.sapProxy(plant, sku, caller, action);
    if (result.kind !== "updated" && result.kind !== "unchanged") throw Error("SAP 未确认变更");
    return result;
  }
  async sapFreezeStatus(plant: string, sku: string, caller: AbortSignal) {
    this.assertExecutionAllowed("base-safety-stock");
    const signal = AbortSignal.any([caller, this.identitySignal()]);
    if (this.environment === "production") {
      const result = await this.sapProxy(plant, sku, signal);
      if (result.kind === "confirmed" || result.kind === "failed") return result;
      throw Error("SAP 未确认状态");
    }
    return querySapFreezeStatus(
      this.config.sapFreezeStatus?.[this.environment],
      plant,
      sku,
      signal,
    );
  }

  async branchDms(payload: Record<string, unknown>, caller: AbortSignal) {
    this.assertExecutionAllowed("branch-inventory");
    const auth = this.authenticated();
    const signal = AbortSignal.any([
      caller,
      this.epoch.signal,
      AbortSignal.timeout(this.config.requestTimeoutMs),
    ]);
    let dmsIdentity: typeof auth & { workNo?: string } = auth;
    if (this.environment === "production" && payload.operation !== "resolve-target") {
      const profile = object(
        await this.gatewayRequests.read(
          "/sys/user/getUserInfo",
          { token: auth.token, tenantId: auth.tenantId },
          signal,
        ),
      );
      const user = object(profile.userInfo);
      signal.throwIfAborted();
      if (this.auth !== auth) throw Error("STALE_LOGIN");
      if (
        text(user.id) !== auth.id ||
        String(user.loginTenantId ?? user.tenantId ?? "") !== auth.tenantId
      )
        throw Error("DMS 当前用户身份核验失败，请重新登录");
      dmsIdentity = {
        ...auth,
        username: text(user.username),
        workNo: text(user.workNo),
      };
      this.assertExecutionAllowed("branch-inventory");
    }
    const config = resolveFcDmsDeployment(this.config.dms, this.environment, dmsIdentity);
    if (payload.operation === "resolve-target") {
      keys(payload, ["operation", "warehouseCode", "addressCode"]);
      if (
        typeof payload.warehouseCode !== "string" ||
        (payload.addressCode !== undefined && typeof payload.addressCode !== "string")
      )
        throw Error("DMS 主数据查询参数无效");
      const signal = AbortSignal.any([caller, this.epoch.signal, AbortSignal.timeout(6000)]);
      const result = await resolveFcDmsTarget(
        payload.warehouseCode,
        typeof payload.addressCode === "string" ? payload.addressCode : "",
        (query) => this.pluginSql({ consumerCode: "branch-inventory", ...query }, signal),
        signal,
      );
      signal.throwIfAborted();
      if (this.auth !== auth) throw Error("STALE_LOGIN");
      this.assertExecutionAllowed("branch-inventory");
      return {
        warehouseCode: result.warehouseCode,
        fields: result.fields,
        addresses: result.addresses,
        message: dmsTargetNotice(config) + result.message,
      };
    }
    const bindings = config?.users?.filter(
      (user) => user.tenantId === auth.tenantId && user.userId === auth.id,
    );
    if (!config || bindings?.length !== 1)
      throw Error("DMS 当前环境或用户映射未配置，请联系管理员");
    keys(payload, ["operation", "order", "warehouseCode"]);
    const client = new DmsClient(config, bindings[0], (input, init) =>
      this.apiLog.metadataFetch(input, init),
    );
    let result: unknown;
    if (payload.operation === "login") {
      if (payload.order !== undefined || payload.warehouseCode !== undefined)
        throw Error("DMS 登录参数无效");
      const login = await client.login(signal);
      result = { redirect: login.redirect };
    } else if (payload.operation === "submit" || payload.operation === "preflight") {
      if (
        typeof payload.warehouseCode !== "string" ||
        !payload.warehouseCode.trim() ||
        payload.warehouseCode.length > 64
      )
        throw Error("DMS 提交缺少分仓编码，请刷新分仓页面后重试");
      const warehouseCode = payload.warehouseCode.trim();
      const readiness =
        payload.operation === "preflight"
          ? checkFcSubmissionReadiness(
              config,
              { tenantId: auth.tenantId, userId: auth.id },
              warehouseCode,
              payload.order,
            )
          : null;
      const order = parseDmsOrder(payload.order);
      const target = await resolveFcDmsTarget(
        warehouseCode,
        order.addressCode,
        (query) => this.pluginSql({ consumerCode: "branch-inventory", ...query }, signal),
        signal,
      );
      signal.throwIfAborted();
      if (this.auth !== auth) throw Error("STALE_LOGIN");
      this.assertExecutionAllowed("branch-inventory");
      checkFcDmsOrderTarget(warehouseCode, order, target);
      if (readiness) {
        result = readiness;
      } else {
        const owner = JSON.stringify([
          this.environment,
          fcDmsOrderGatewayKey(config.gatewayUrl),
          auth.tenantId,
          auth.id,
        ]);
        result = await submitOwnedDmsOrder(
          resolve(this.config.runtimeDir, "dms-orders"),
          owner,
          payload.order,
          client,
          signal,
          payload.warehouseCode.trim(),
        );
      }
    } else throw Error("DMS 操作不支持");
    signal.throwIfAborted();
    if (this.auth !== auth) throw Error("STALE_LOGIN");
    this.assertExecutionAllowed("branch-inventory");
    return result;
  }

  async salesPlanSubmit(payload: Record<string, unknown>, caller: AbortSignal): Promise<unknown> {
    this.salesPlanDetailHandoffs = new Map();
    return this.salesTransactions.submit(payload, caller).finally(() => {
      this.salesPlanDetailHandoffs = new Map();
    });
  }

  salesPlanAction(payload: Record<string, unknown>, caller: AbortSignal): Promise<unknown> {
    this.salesPlanDetailHandoffs = new Map();
    return this.salesTransactions.action(payload, caller).finally(() => {
      this.salesPlanDetailHandoffs = new Map();
    });
  }

  async navigationCatalog(
    payload: Record<string, unknown>,
    caller: AbortSignal,
  ): Promise<BusinessNavigationCatalog> {
    this.assertOperation("navigation/catalog");
    keys(payload, []);
    const auth = this.authenticated();
    const signal = AbortSignal.any([caller, this.epoch.signal]);
    const agents = navigationAgents(
      await this.gatewayRequests.readResult("/aiportal/agent/market", auth, signal),
    );
    let domains: BusinessNavigationCatalog["domains"];
    try {
      const items = navigationDomains(
        await this.gatewayRequests.readResult(
          "/sys/dict/getDictItems/business_domain",
          auth,
          signal,
        ),
      );
      domains = { kind: "available", items };
    } catch {
      signal.throwIfAborted();
      domains = { kind: "unavailable", message: "业务分类暂不可用" };
    }
    signal.throwIfAborted();
    return { agents, domains };
  }

  async resolveClientNavigation(input: NavigationInput, caller: AbortSignal) {
    this.assertExecutionAllowed(this.config.analysisAgentCode);
    const auth = this.authenticated();
    const signal = AbortSignal.any([caller, this.epoch.signal, AbortSignal.timeout(30000)]);
    const target = await resolveNavigationTarget(
      (path, body) => this.navigationRequest(path, body, auth, signal),
      input,
      this.config.analysisAgentCode,
    );
    signal.throwIfAborted();
    if (this.auth !== auth) throw Error("STALE_LOGIN");
    return target;
  }

  async acknowledgeClientNavigation(intentId: string, idempotencyKey: string, caller: AbortSignal) {
    this.assertExecutionAllowed(this.config.analysisAgentCode, "submit");
    if (!/^[A-Za-z0-9._:-]{1,36}$/.test(intentId) || !/^[A-Za-z0-9-]{1,128}$/.test(idempotencyKey))
      throw Error("NAVIGATION_REQUEST_INVALID");
    const auth = this.authenticated();
    await this.navigationRequest(
      `/ai/gateway/client-navigation-intents/${encodeURIComponent(intentId)}/ack`,
      { stage: "TARGET_VISIBLE", result: "SUCCESS", idempotencyKey },
      auth,
      AbortSignal.any([caller, this.epoch.signal]),
    );
  }

  private async navigationRequest(
    path: string,
    body: unknown,
    auth: NonNullable<Business["auth"]>,
    signal: AbortSignal,
  ): Promise<unknown> {
    if (
      !/^\/ai\/gateway\/client-navigation-intents\/(resolve|[A-Za-z0-9._:%-]+\/ack)$/.test(path) &&
      !/^\/api\/v1\/notifications(?:\?pageNo=\d+&pageSize=100|\/[A-Za-z0-9._:%-]+)$/.test(path)
    )
      throw Error("NAVIGATION_REQUEST_INVALID");
    const active = AbortSignal.any([signal, AbortSignal.timeout(this.config.requestTimeoutMs)]);
    active.throwIfAborted();
    let response: Response;
    try {
      response = await this.apiLog.metadataFetch(this.base + path, {
        method: body === undefined ? "GET" : "POST",
        redirect: "error",
        signal: active,
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json",
          "X-Access-Token": auth.token,
          "X-Tenant-Id": auth.tenantId,
          "X-Trace-Id": randomUUID(),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
    } catch {
      throw Error(active.aborted ? "NAVIGATION_REQUEST_CANCELLED" : "NAVIGATION_NETWORK_ERROR");
    }
    active.throwIfAborted();
    if (this.auth !== auth) throw Error("STALE_LOGIN");
    if (response.status === 401) {
      this.clearLogin(true);
      throw Error("LOGIN_REQUIRED");
    }
    let data: Record<string, unknown>;
    try {
      data = object(await response.json());
    } catch {
      throw Error("NAVIGATION_INVALID_RESPONSE");
    }
    active.throwIfAborted();
    if (this.auth !== auth) throw Error("STALE_LOGIN");
    if (data.success !== true || !response.ok) {
      const code =
        typeof data.errorCode === "string" &&
        /^(NAVIGATION|NOTIFICATION)_[A-Z_]{1,64}$/.test(data.errorCode)
          ? data.errorCode
          : "NAVIGATION_REQUEST_REJECTED";
      if (code === "NOTIFICATION_UNAUTHENTICATED") {
        this.clearLogin(true);
        throw Error("LOGIN_REQUIRED");
      }
      throw Error(code);
    }
    return data.result;
  }

  announcements(payload: Record<string, unknown>, caller: AbortSignal) {
    const auth = this.authenticated();
    const signal = AbortSignal.any([caller, this.epoch.signal]);
    return readAnnouncements(payload, (path) =>
      this.gatewayRequests.readResult(path, auth, signal, false),
    );
  }

  async agedTasks(
    operation: `tasks/${TaskOperation}`,
    payload: Record<string, unknown>,
    caller: AbortSignal,
  ) {
    const write = operation === "tasks/dispatch" || operation === "tasks/action";
    const review =
      operation === "tasks/action" && (payload.action === "accept" || payload.action === "return");
    const effect = review ? "approve" : write ? "submit" : "view";
    const auth = this.authenticated();
    const service =
      process.env[
        this.environment === "production"
          ? "GEA_AGED_TASK_SERVICE_URL"
          : "GEA_AGED_TASK_TEST_SERVICE_URL"
      ];
    if (!service) {
      this.salesReadonly?.assertConsumer(this.config.analysisAgentCode, effect);
      const signal = AbortSignal.any([caller, this.epoch.signal, AbortSignal.timeout(15000)]);
      return nativeTaskCenter(
        operation,
        payload,
        (route, init) =>
          this.apiLog.metadataFetch(this.base + route, {
            ...init,
            redirect: "error",
            cache: "no-store",
            headers: {
              Accept: "application/json",
              "X-Access-Token": auth.token,
              "X-Tenant-Id": auth.tenantId,
              ...(init.body === undefined ? {} : { "Content-Type": "application/json" }),
            },
          }),
        signal,
      );
    }
    this.assertExecutionAllowed(this.config.analysisAgentCode, effect);
    const url = new URL(service);
    if (
      (url.protocol !== "https:" && !(url.protocol === "http:" && url.hostname === "127.0.0.1")) ||
      url.username ||
      url.password ||
      url.search ||
      url.hash
    )
      throw Error("AGED_TASK_NOT_CONFIGURED");
    let route = "tasks";
    let body = payload;
    if (operation === "tasks/assignees") route = "assignees";
    if (operation === "tasks/pending-count") {
      keys(payload, []);
      route += "/pending-count";
    }
    if (operation === "tasks/detail" || operation === "tasks/action") {
      keys(
        payload,
        operation === "tasks/detail"
          ? ["id"]
          : [
              "id",
              "action",
              "version",
              "note",
              "evidence",
              "owner_username",
              "instruction",
              "due_date",
              "progress",
            ],
      );
      if (typeof payload.id !== "string" || !/^[A-Za-z0-9_-]{1,100}$/.test(payload.id))
        throw Error("AGED_TASK_HTTP_400");
      route += "/" + payload.id;
      const { id: _id, ...fields } = payload;
      body = fields;
    }
    url.pathname = url.pathname.replace(/\/$/, "") + "/api/" + route;
    if (operation === "tasks/list" || operation === "tasks/assignees") {
      keys(
        payload,
        operation === "tasks/list" ? ["page", "scope", "status", "q", "overdue"] : ["q"],
      );
      for (const [name, value] of Object.entries(payload)) {
        if (
          typeof value !== "string" &&
          !(typeof value === "number" && Number.isSafeInteger(value))
        )
          throw Error("AGED_TASK_HTTP_400");
        url.searchParams.set(name, String(value));
      }
    }
    const signal = AbortSignal.any([caller, this.epoch.signal, AbortSignal.timeout(15000)]);
    const response = await fetch(url, {
      method: write ? "POST" : "GET",
      headers: {
        Accept: "application/json",
        "X-Access-Token": auth.token,
        "X-Tenant-Id": auth.tenantId,
        ...(write ? { "Content-Type": "application/json" } : {}),
      },
      ...(write ? { body: JSON.stringify(body) } : {}),
      redirect: "error",
      signal,
    });
    if (!response.ok) throw Error("AGED_TASK_HTTP_" + response.status);
    const result: unknown = await response.json();
    signal.throwIfAborted();
    return result;
  }

  async notifications(payload: Record<string, unknown>, caller: AbortSignal) {
    this.assertExecutionAllowed(this.config.analysisAgentCode);
    keys(payload, [
      "pageNo",
      "pageSize",
      "state",
      "states",
      "eventType",
      "id",
      "operation",
      "expectedVersion",
      "idempotencyKey",
      "items",
      "action",
      "targetUserId",
      "comment",
    ]);
    const auth = this.authenticated();
    const signal = AbortSignal.any([caller, this.epoch.signal]);
    const operation = payload.operation === undefined ? undefined : text(payload.operation);
    if (
      operation !== undefined &&
      !["unread-count", "read", "dismiss", "batch-read", "approval-action"].includes(operation)
    )
      throw new Error("INVALID_PAYLOAD");
    if (operation === "unread-count") {
      return {
        environment: this.environment,
        fetchedAt: new Date().toISOString(),
        count: object(
          await this.gatewayRequests.read("/api/v1/notifications/unread-count", auth, signal),
        ).count,
      };
    }
    if (operation === "read" || operation === "dismiss") {
      keys(payload, ["operation", "id", "expectedVersion", "idempotencyKey"]);
      const id = text(payload.id);
      const expectedVersion = versionNumber(payload.expectedVersion);
      const idempotencyKey = text(payload.idempotencyKey);
      if (operation === "dismiss") {
        const detail = notificationDetail(
          await this.gatewayRequests.read(
            `/api/v1/notifications/${encodeURIComponent(id)}`,
            auth,
            signal,
          ),
          id,
        );
        if (detail.dismissible !== true) throw new Error("NOTIFICATION_NOT_DISMISSIBLE");
      }
      return await this.gatewayRequests.write(
        `/api/v1/notifications/${encodeURIComponent(id)}/${operation}`,
        auth,
        signal,
        { expectedVersion: String(expectedVersion), idempotencyKey },
      );
    }
    if (operation === "batch-read") {
      keys(payload, ["operation", "items", "idempotencyKey"]);
      if (!Array.isArray(payload.items) || payload.items.length < 1 || payload.items.length > 100)
        throw new Error("INVALID_PAYLOAD");
      const items = payload.items.map((item) => {
        const row = object(item);
        keys(row, ["notificationId", "expectedVersion"]);
        return {
          notification_id: text(row.notificationId),
          expected_version: String(versionNumber(row.expectedVersion)),
        };
      });
      if (new Set(items.map((item) => item.notification_id)).size !== items.length)
        throw new Error("INVALID_PAYLOAD");
      return await this.gatewayRequests.write("/api/v1/notifications/batch-read", auth, signal, {
        idempotency_key: text(payload.idempotencyKey),
        items,
      });
    }
    if (operation === "approval-action") {
      keys(payload, [
        "operation",
        "id",
        "action",
        "targetUserId",
        "comment",
        "expectedVersion",
        "idempotencyKey",
      ]);
      const id = text(payload.id);
      const action = text(payload.action);
      if (!["APPROVE", "REJECT", "TRANSFER"].includes(action)) throw new Error("INVALID_PAYLOAD");
      if (action === "TRANSFER") text(payload.targetUserId);
      if (
        payload.comment != null &&
        (typeof payload.comment !== "string" || payload.comment.length > 500)
      )
        throw new Error("INVALID_PAYLOAD");
      return await this.gatewayRequests.write(
        `/api/v1/notifications/${encodeURIComponent(id)}/approval-action`,
        auth,
        signal,
        {
          action,
          target_user_id: payload.targetUserId == null ? null : text(payload.targetUserId),
          comment: payload.comment ?? null,
          expected_version: versionNumber(payload.expectedVersion),
          idempotency_key: text(payload.idempotencyKey),
        },
      );
    }
    let path = "/api/v1/notifications";
    keys(payload, ["pageNo", "pageSize", "state", "states", "eventType", "id"]);
    if (payload.id !== undefined) {
      if (
        payload.pageNo !== undefined ||
        payload.state !== undefined ||
        payload.states !== undefined ||
        payload.eventType !== undefined
      )
        throw new Error("INVALID_PAYLOAD");
      path += "/" + encodeURIComponent(text(payload.id));
    } else {
      const query = new URLSearchParams({
        pageNo: String(integer(payload.pageNo ?? 1, 1, 100000)),
        pageSize: String(integer(payload.pageSize ?? this.config.pageSize, 1, 100)),
      });
      if (payload.state !== undefined && payload.state !== "")
        query.set("state", text(payload.state));
      if (payload.states !== undefined && payload.states !== "")
        query.set("states", text(payload.states));
      if (payload.eventType !== undefined && payload.eventType !== "")
        query.set("eventType", text(payload.eventType));
      path += "?" + query;
    }
    const value = await this.gatewayRequests.read(path, auth, signal);
    signal.throwIfAborted();
    return {
      environment: this.environment,
      fetchedAt: new Date().toISOString(),
      ...(payload.id === undefined
        ? notificationPage(value, integer(payload.pageSize ?? this.config.pageSize, 1, 100))
        : { detail: notificationDetail(value, text(payload.id)) }),
    };
  }

  async modelRoute(
    signal: AbortSignal,
    agentCode = WORKBENCH_AGENT_CODE,
    pageSessionId?: string,
  ): Promise<GeaModelRoute> {
    this.assertModelAllowed();
    this.assertExecutionAllowed(agentCode, "view", pageSessionId);
    const auth = this.authenticated();
    const epoch = this.epoch.signal;
    if (!/^[A-Za-z0-9._:-]{1,100}$/.test(agentCode)) throw new Error("GEA_MODEL_AGENT_INVALID");
    signal.throwIfAborted();
    const cached = this.modelRoutes.get(agentCode);
    const retry = this.modelMetadataRetries.get(agentCode);
    if (cached && (!retry || Date.now() < retry.at)) return this.capture.reuse(cached);
    return this.capture.prepare(async () => {
      if (cached) this.capture.reuse(cached);
      const failedMetadata: string[] = [];
      const readMetadata = async (id: string): Promise<Record<string, unknown>> => {
        try {
          const metadata = object(
            await this.gatewayRequests.read(
              "/airag/airagModel/queryById?id=" + encodeURIComponent(id),
              auth,
              AbortSignal.any([signal, epoch]),
            ),
          );
          return metadata.id === id ? metadata : {};
        } catch (error) {
          if (epoch.aborted || signal.aborted) throw error;
          if (
            error instanceof Error &&
            (["GEA_NETWORK_ERROR", "GEA_REQUEST_TIMEOUT"].includes(error.message) ||
              ["SERVER", "TIMEOUT", "TRANSPORT", "RATE_LIMIT"].includes(modelFailure(error).code))
          )
            failedMetadata.push(id);
          return {};
        }
      };
      const cacheRoute = (route: GeaModelRoute): GeaModelRoute => {
        epoch.throwIfAborted();
        signal.throwIfAborted();
        this.modelRoutes.set(agentCode, route);
        if (failedMetadata.length)
          this.modelMetadataRetries.set(agentCode, {
            at: Date.now() + 30_000,
            ids: failedMetadata,
          });
        else this.modelMetadataRetries.delete(agentCode);
        return route;
      };
      if (cached && retry) {
        const route = {
          ...cached,
          names: { ...cached.names },
          contextWindows: { ...cached.contextWindows },
        };
        for (const id of retry.ids) {
          const metadata = await readMetadata(id);
          const capacity = modelContextWindow(metadata) ?? officialModelContextWindow(metadata);
          if (capacity !== undefined) route.contextWindows[id] ??= capacity;
          const label = metadata.name || metadata.modelName;
          if (
            cached.names[id] === "GEA 模型（名称未提供）" &&
            typeof label === "string" &&
            label.trim() &&
            label.length <= 256
          )
            route.names[id] = label.trim();
        }
        return cacheRoute(route);
      }
      const credentialAccessError = (error: unknown): never => {
        if (
          error instanceof Error &&
          ((error instanceof GeaResponseError && error.details.httpStatus === 403) ||
            error.message === "GEA_MODEL_HTTP_403")
        )
          throw Object.assign(
            Error(`${error.message}。当前账号无权访问 GEA 模型凭据，请联系管理员开通权限。`),
            {
              code: error instanceof GeaResponseError ? error.code : "GEA_MODEL_HTTP_403",
              ...(error instanceof GeaResponseError ? { details: error.details } : {}),
            },
          );
        throw error;
      };
      const credentialResult = object(
        await this.gatewayRequests
          .read(
            "/aidata/user-agent-credential/my/list?pageNo=1&pageSize=10",
            auth,
            AbortSignal.any([signal, epoch]),
            false,
          )
          .catch(credentialAccessError),
      );
      const records = Array.isArray(credentialResult.records) ? credentialResult.records : [];
      if (records.length > 1) throw new Error("GEA_MODEL_CREDENTIAL_AMBIGUOUS");
      const credential = records[0] ? object(records[0]) : undefined;
      if (!credential)
        throw Object.assign(Error("当前账号尚未开通 GEA 模型权限，请联系管理员开通。"), {
          code: "GEA_MODEL_CREDENTIAL_MISSING",
        });
      const status = credential.status;
      if (status === "DISABLED" || status === "REVOKED")
        throw Object.assign(Error("当前账号的 GEA 模型权限已停用，请联系管理员恢复。"), {
          code: "GEA_MODEL_CREDENTIAL_DISABLED",
        });
      const credentialId = text(credential.credentialId ?? credential.id);
      const claim = await this.gatewayRequests
        .claim(
          "/aidata/user-agent-credential/my/claim?id=" + encodeURIComponent(credentialId),
          auth,
          AbortSignal.any([signal, epoch]),
          false,
        )
        .catch(credentialAccessError);
      const claimed = object(claim);
      if (String(claimed.credentialId ?? "") !== credentialId)
        throw new Error("GEA_MODEL_CREDENTIAL_MISMATCH");
      if (!["ACTIVE", "ENABLED"].includes(String(claimed.status)))
        throw Object.assign(Error("当前账号的 GEA 模型凭据不可用，请联系管理员检查权限。"), {
          code: "GEA_MODEL_CREDENTIAL_UNAVAILABLE",
        });
      const base = new URL(text(claimed.baseUrl));
      if (base.protocol !== "https:" || base.username || base.password || base.search || base.hash)
        throw new Error("GEA_MODEL_BASE_URL_INVALID");
      const baseUrl = base.href.replace(/\/$/, "");
      this.capture.allowModelBase(baseUrl);
      const secret = text(claimed.secret);
      this.transport.allowModel(baseUrl, secret);
      let response: Response;
      try {
        response = await this.apiLog.fetch(baseUrl + "/models", {
          headers: {
            Accept: "application/json",
            Authorization: "Bearer " + secret,
            "X-GEA-Agent-Code": agentCode,
          },
          redirect: "error",
          signal: AbortSignal.any([
            signal,
            epoch,
            AbortSignal.timeout(this.config.requestTimeoutMs),
          ]),
        });
      } catch {
        throw new Error("GEA_MODEL_NETWORK_ERROR");
      }
      if (!response.ok) {
        if (response.status === 401) this.clearLogin(true);
        throw await modelHttpError(response, agentCode, "模型列表读取", [secret, auth.token]);
      }
      const modelsPayload = object(await response.json());
      if (!Array.isArray(modelsPayload.data)) throw new Error("GEA_MODEL_INVALID_RESPONSE");
      const models = modelsPayload.data.map((entry) =>
        typeof entry === "string" ? entry : text(object(entry).id),
      );
      if (!models.length)
        throw Object.assign(Error("当前账号没有可用的 GEA 模型，请联系管理员配置模型权限。"), {
          code: "GEA_MODEL_EMPTY",
        });
      const names: Record<string, string> = {};
      const contextWindows: Record<string, number> = {};
      const imageInputs = new Map<string, NonNullable<ReturnType<typeof modelImageInput>>>();
      for (const id of new Set(models)) {
        const item = modelsPayload.data.find(
          (entry: unknown) =>
            typeof entry === "object" && entry !== null && object(entry).id === id,
        );
        const entry = item && typeof item === "object" ? object(item) : {};
        const imageInput = modelImageInput(entry.gea_attachments);
        if (imageInput) imageInputs.set(id, imageInput);
        let capacity = modelContextWindow(entry);
        let label = entry.name;
        const hasLabel = typeof label === "string" && label.trim();
        if (!hasLabel || capacity === undefined) {
          const metadata = await readMetadata(id);
          if (!hasLabel) label = metadata.name || metadata.modelName;
          capacity ??= modelContextWindow(metadata) ?? officialModelContextWindow(metadata);
        }
        capacity ??= officialModelContextWindow(entry);
        if (capacity !== undefined) contextWindows[id] = capacity;
        names[id] =
          typeof label === "string" && label.trim() && label.length <= 256
            ? label.trim()
            : "GEA 模型（名称未提供）";
      }
      const route = {
        baseUrl,
        secret,
        agentCode,
        models: [...new Set(models)],
        names,
        contextWindows,
        imageInputs,
      };
      return cacheRoute(route);
    });
  }

  async loginStart(signal: AbortSignal, payload: Record<string, unknown> = {}) {
    keys(payload, ["environment"]);
    if (payload.environment !== undefined)
      this.selectEnvironment({ environment: payload.environment });
    this.clearLogin();
    const epoch = this.epoch.signal;
    const result = object(
      await this.gatewayRequests.read(
        "/sys/getLoginQrcode",
        undefined,
        AbortSignal.any([epoch, signal]),
      ),
    );
    const id = text(result.qrcodeId);
    const loginId = randomUUID();
    const url = new URL(this.base + "/sys/thirdLogin/sso/lark/login");
    url.searchParams.set(
      "state",
      `gea-client://scan-login?feishuScanQrcodeId=${encodeURIComponent(id)}`,
    );
    url.searchParams.set("tenantId", "0");
    const { default: QRCode } = await import("qrcode");
    const image = await QRCode.toDataURL(url.href, { width: 256, margin: 2 });
    if (epoch.aborted) throw new Error("STALE_SELECTION");
    this.qr = { id, loginId, createdAt: Date.now() };
    return { loginId, image, expiresIn: 120 };
  }

  async loginPoll(payload: Record<string, unknown>, signal: AbortSignal) {
    if (!this.qr || payload.loginId !== this.qr.loginId) throw new Error("STALE_LOGIN");
    const qr = this.qr;
    if (Date.now() - qr.createdAt >= 120000) return { status: "expired" };
    const epoch = this.epoch.signal;
    const combined = AbortSignal.any([epoch, signal]);
    const result = object(
      await this.gatewayRequests.read(
        "/sys/getQrcodeToken?qrcodeId=" + encodeURIComponent(qr.id),
        undefined,
        combined,
      ),
    );
    if (result.token === "-1") return { status: "pending" };
    if (result.token === "-2") return { status: "expired" };
    if (result.success !== true) throw new Error("GEA_INVALID_LOGIN");
    if (typeof result.token !== "string" || !result.token.trim() || result.token.length > 16384)
      throw new Error("GEA_INVALID_LOGIN");
    const token = result.token;
    const identity = object(
      await this.gatewayRequests.read("/sys/user/getUserInfo", { token }, combined),
    );
    const user = object(identity.userInfo);
    if (epoch.aborted || this.qr !== qr) throw new Error("STALE_LOGIN");
    return this.completeLogin(token, user, combined);
  }

  private async completeLogin(
    token: string,
    user: Record<string, unknown>,
    signal: AbortSignal,
    remember?: () => Promise<void>,
  ) {
    signal.throwIfAborted();
    const tenantId = String(user.loginTenantId ?? user.tenantId ?? "");
    if (!user.id || !/^\d+$/.test(tenantId)) throw new Error("GEA_IDENTITY_INCOMPLETE");
    const auth = {
      token,
      tenantId,
      name: text(user.realname || user.username),
      id: text(user.id),
      username: text(user.username || user.realname),
      avatar: avatarUrl(user.avatar, this.base),
    };
    this.auth = auth;
    this.qr = undefined;
    this.passwordChallenge = undefined;
    try {
      await this.refreshPermissions(signal);
      await this.refreshApprovalRoles(signal);
      signal.throwIfAborted();
      if (remember) {
        await remember();
        signal.throwIfAborted();
      }
    } catch (error) {
      if (this.auth === auth) this.clearLogin();
      throw error;
    }
    this.notifyIdentity();
    return { status: "authenticated", ...this.status() };
  }

  private async authenticationRequest(
    path: string,
    signal: AbortSignal,
    body?: Record<string, unknown>,
    token?: string,
    base = this.base,
  ): Promise<Record<string, unknown>> {
    const timeout = AbortSignal.timeout(this.config.requestTimeoutMs);
    const combined = AbortSignal.any([signal, timeout]);
    const active = () => {
      signal.throwIfAborted();
      if (timeout.aborted) throw Error("GEA_REQUEST_TIMEOUT");
    };
    active();
    let response: Response;
    let data: Record<string, unknown>;
    try {
      response = await this.apiLog.fetch(base + path, {
        method: body === undefined ? "GET" : "POST",
        headers: {
          Accept: "application/json",
          "X-Version": "v3",
          ...(body === undefined ? {} : { "Content-Type": "application/json" }),
          ...(token ? { "X-Access-Token": token } : {}),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        redirect: "error",
        signal: combined,
      });
    } catch {
      active();
      throw Error("GEA_NETWORK_ERROR");
    }
    active();
    try {
      data = object(JSON.parse(await response.text()));
    } catch {
      active();
      if (response.ok) throw Error("GEA_INVALID_JSON");
      data = {};
    }
    active();
    if (!response.ok || data.success !== true || (path === "/sys/login" && data.code !== 200)) {
      const code = !response.ok ? response.status : data.code;
      switch (code) {
        case 412:
          throw Error("GEA_LOGIN_CAPTCHA_INVALID");
        case 429:
          throw Error("GEA_LOGIN_RATE_LIMITED");
        case 503:
          throw Error("GEA_LOGIN_UNAVAILABLE");
        case 428:
          if (response.ok && path === "/sys/login")
            throw Error("GEA_LOGIN_PASSWORD_CHANGE_REQUIRED");
          throw Error("GEA_LOGIN_UNAVAILABLE");
        case 500:
          if (response.ok && path === "/sys/login") throw Error("GEA_LOGIN_REJECTED");
          throw Error("GEA_LOGIN_UNAVAILABLE");
        default:
          throw Error(!response.ok ? "GEA_HTTP_" + response.status : "GEA_INVALID_LOGIN");
      }
    }
    return data;
  }

  async passwordLoginPrepare(signal: AbortSignal, payload: Record<string, unknown>) {
    keys(payload, ["environment"]);
    this.selectEnvironment(payload);
    const combined = AbortSignal.any([signal, this.epoch.signal]);
    const id = randomUUID();
    const data = await this.authenticationRequest("/sys/randomImage/" + id, combined);
    const image = data.result;
    if (typeof image !== "string" || !/^data:image\/jpe?g;base64,[A-Za-z0-9+/=\r\n]+$/.test(image))
      throw Error("GEA_INVALID_CAPTCHA");
    combined.throwIfAborted();
    const selection = await this.logins?.prepare(this.loginScope()).catch(() => undefined);
    combined.throwIfAborted();
    this.passwordChallenge = { id, createdAt: Date.now(), submitting: false, selection };
    const accounts = selection
      ? {
          shared: false,
          entries: selection.accounts.map(({ username, secret, paused, selection }) => ({
            username,
            hasPassword: !!secret,
            paused: !!paused,
            selection,
          })),
        }
      : this.logins?.shared
        ? { shared: true, entries: [] }
        : undefined;
    return { challengeId: id, image, expiresIn: 60, ...(accounts && { accounts }) };
  }

  async manageLoginAccounts(payload: Record<string, unknown>) {
    keys(payload, ["environment", "action", "username"]);
    const { action, environment, username } = payload;
    if (
      !this.logins ||
      this.auth ||
      typeof environment !== "string" ||
      !Object.hasOwn(this.environments, environment)
    )
      throw Error("GEA_LOGIN_STORAGE_UNAVAILABLE");
    const scope = this.loginScope(environment);
    if (action === "list") return this.logins.list(scope);
    if (this.passwordChallenge?.submitting) throw Error("GEA_LOGIN_IN_PROGRESS");
    this.passwordChallenge = undefined;
    if (action === "shared" || action === "personal") {
      await this.logins.setShared(
        action === "shared",
        Object.keys(this.environments).map((name) => this.loginScope(name)),
      );
    } else if (action === "clear") {
      await this.logins.forget(scope, "clear");
    } else if (
      (action === "password" || action === "remove") &&
      typeof username === "string" &&
      username.trim()
    ) {
      await this.logins.forget(scope, action, username);
    } else throw Error("GEA_INVALID_LOGIN_INPUT");
    return this.logins.list(scope);
  }

  private loginScope(environment: string = this.environment) {
    return JSON.stringify([environment, this.environments[environment]]);
  }

  async passwordLogin(payload: Record<string, unknown>, signal: AbortSignal) {
    keys(payload, [
      "challengeId",
      "username",
      "password",
      "captcha",
      "remember",
      "useSavedPassword",
      "selection",
    ]);
    const challenge = this.passwordChallenge;
    if (!challenge || payload.challengeId !== challenge.id) throw Error("STALE_LOGIN");
    if (Date.now() - challenge.createdAt >= 60000) throw Error("GEA_LOGIN_CAPTCHA_INVALID");
    if (challenge.submitting) throw Error("GEA_LOGIN_IN_PROGRESS");
    const { remember, useSavedPassword } = payload;
    const scope = this.loginScope();
    const selection = challenge.selection;
    const chosen = selection?.accounts.find((row) => row.selection === payload.selection);
    if (
      typeof payload.username !== "string" ||
      !payload.username.trim() ||
      payload.username.length > 256 ||
      (remember !== undefined &&
        (!selection ||
          (remember !== "none" && remember !== "account" && remember !== "password"))) ||
      (useSavedPassword !== undefined && useSavedPassword !== true) ||
      (useSavedPassword
        ? !chosen?.secret ||
          chosen.paused ||
          chosen.username !== payload.username.trim() ||
          payload.password !== undefined
        : payload.selection !== undefined ||
          typeof payload.password !== "string" ||
          !payload.password ||
          payload.password.length > 4096) ||
      typeof payload.captcha !== "string" ||
      !/^[A-Za-z0-9]{4}$/.test(payload.captcha.trim())
    )
      throw Error("GEA_INVALID_LOGIN_INPUT");
    const combined = AbortSignal.any([signal, this.epoch.signal]);
    challenge.submitting = true;
    try {
      const username = payload.username.trim();
      const logins = this.logins;
      const password =
        useSavedPassword && selection && logins
          ? await logins.password(selection, username, payload.selection)
          : payload.password;
      combined.throwIfAborted();
      if (this.passwordChallenge !== challenge || (selection && selection.scope !== scope))
        throw Error("STALE_LOGIN");
      if (typeof password !== "string" || !password) throw Error("GEA_INVALID_LOGIN_INPUT");
      const data = await this.authenticationRequest("/sys/login", combined, {
        username,
        password,
        captcha: payload.captcha.trim(),
        checkKey: challenge.id,
      }).catch(async (error) => {
        if (
          useSavedPassword &&
          selection &&
          logins &&
          error instanceof Error &&
          ["GEA_LOGIN_REJECTED", "GEA_LOGIN_PASSWORD_CHANGE_REQUIRED"].includes(error.message)
        )
          await logins.pause(selection, username);
        throw error;
      });
      const result = object(data.result);
      if (typeof result.token !== "string" || !result.token.trim() || result.token.length > 16384)
        throw Error("GEA_INVALID_LOGIN");
      const identity = object(
        await this.gatewayRequests.read("/sys/user/getUserInfo", { token: result.token }, combined),
      );
      combined.throwIfAborted();
      if (this.passwordChallenge !== challenge) throw Error("STALE_LOGIN");
      const user = object(identity.userInfo);
      if (!user.id) throw Error("GEA_IDENTITY_INCOMPLETE");
      const userId = text(user.id);
      const previous = selection?.accounts.find((row) => row.username === username);
      if (previous?.userId && previous.userId !== userId) {
        if (selection && logins) await logins.pause(selection, username);
        throw Error("GEA_LOGIN_ACCOUNT_CHANGED");
      }
      const updateLogin =
        selection && logins && remember
          ? () =>
              logins.save(
                selection,
                username,
                userId,
                password,
                remember,
                useSavedPassword === true,
                combined,
              )
          : undefined;
      return await this.completeLogin(result.token, user, combined, updateLogin);
    } finally {
      if (this.passwordChallenge === challenge) this.passwordChallenge = undefined;
    }
  }

  async htmlLaunch(agentCode: string, signal: AbortSignal, conversationId?: string) {
    this.assertExecutionAllowed(agentCode);
    const auth = this.authenticated();
    const identity = AbortSignal.any([signal, this.epoch.signal]);
    const credentials = await prepareGatewayLaunch(
      this.base,
      auth,
      { consumerType: "AGENT", consumerCode: agentCode },
      identity,
      this.config.requestTimeoutMs,
      this.fetchExternal.bind(this),
      conversationId,
    );
    const inventoryRoleConsumer =
      agentCode === "inventory-personal-workbench" || agentCode === "customer_inventory";
    if (!inventoryRoleConsumer) return credentials;
    try {
      const roleProfile = await resolveInventoryRoles(
        this.base,
        credentials,
        auth.id,
        identity,
        this.config.mcpRequestTimeoutMs ?? 60000,
        this.fetchExternal.bind(this),
      );
      identity.throwIfAborted();
      if (agentCode === "customer_inventory" && this.auth === auth) {
        this.customerInventoryAccess = {
          authToken: auth.token,
          profile: roleProfile,
        };
        this.notifyIdentity();
      }
      return { ...credentials, roleProfile };
    } catch {
      identity.throwIfAborted();
      const roleProfile: InventoryRoleProfile = {
        roleCodes: [],
        roleNames: [],
        roles: [],
        customerInventoryScope: {
          status: "unconfigured",
          regions: [],
          provinces: [],
          customerCodes: [],
          version: null,
          expiresAt: null,
        },
      };
      if (agentCode === "customer_inventory" && this.auth === auth) {
        this.customerInventoryAccess = {
          authToken: auth.token,
          profile: roleProfile,
        };
        this.notifyIdentity();
      }
      return {
        ...credentials,
        roleProfile: { ...roleProfile, roleLookupFailed: true },
      };
    }
  }

  async openMcpConnection(
    consumer: { consumerType: "AGENT" | "CLIENT_APP"; consumerCode: string },
    signal: AbortSignal,
  ) {
    this.salesReadonly?.assertOperation("mcp");
    this.assertExecutionAllowed(consumer.consumerCode);
    const auth = this.authenticated();
    const identity = this.epoch.signal;
    const aged =
      consumer.consumerType === "AGENT" && consumer.consumerCode === AGED_INVENTORY_AGENT_CODE;
    return prepareGatewayMcp(
      this.base,
      auth,
      consumer,
      identity,
      this.config.mcpRequestTimeoutMs ?? 300000,
      this.apiLog.fetch,
      {
        ...(aged
          ? { dedicatedMcpCode: OPENBKN_SOURCES[this.environment] }
          : { cubeMcpCode: this.config.cubeMcpCodes?.[this.environment] }),
        setupSignal: signal,
        maxResponseBytes: this.config.mcpMaxResponseBytes,
      },
    );
  }

  private readonly moduleMcpCache = new Map<string, { token: string; module: GatewayMcpClient }>();

  invalidateModuleMcp(consumerCode: string, expected?: GatewayMcpClient): void {
    if (!expected || this.moduleMcpCache.get(consumerCode)?.module === expected)
      this.moduleMcpCache.delete(consumerCode);
  }

  async moduleMcp(
    consumerCode: string,
    signal: AbortSignal,
    refresh = false,
  ): Promise<GatewayMcpClient> {
    this.assertExecutionAllowed(consumerCode);
    const auth = this.authenticated();
    const identity = this.epoch.signal;
    signal.throwIfAborted();
    const cached = this.moduleMcpCache.get(consumerCode);
    if (cached && cached.token === auth.token) {
      if (refresh) {
        try {
          await cached.module.refresh(signal);
          identity.throwIfAborted();
          signal.throwIfAborted();
        } catch (error) {
          this.invalidateModuleMcp(consumerCode, cached.module);
          throw error;
        }
      }
      return this.capture.reuse(cached.module);
    }
    return this.capture.prepare(async () => {
      const transport = await this.openMcpConnection(
        { consumerType: "AGENT", consumerCode },
        signal,
      );
      const module = await openGatewayMcp(transport, signal);
      identity.throwIfAborted();
      signal.throwIfAborted();
      this.moduleMcpCache.set(consumerCode, { token: auth.token, module });
      return module;
    });
  }

  private readonly turnReplays = new Map<string, { text: string; at: number }>();
  private readonly turnReadRevisions = new Map<string, number>();
  readTurnRevision(scope: string): number {
    return this.turnReadRevisions.get(scope) ?? 0;
  }
  rememberTurnReplay(scope: string, key: string, text: string): void {
    if (!text) return;
    const full = `${scope || "global"}\u0000${key}`;
    this.turnReplays.delete(full);
    this.turnReplays.set(full, { text, at: Date.now() });
    while (this.turnReplays.size > 60) {
      const oldest = this.turnReplays.keys().next().value as string;
      this.turnReplays.delete(oldest);
    }
  }

  successfulPlanEvidence(scope: string): Record<string, unknown>[] {
    const receipts: Record<string, unknown>[] = [];
    const seen = new Set<string>();
    const prefix = `${scope || "global"}\u0000plan|`;

    for (const [key, entry] of this.turnReplays) {
      if (!key.startsWith(prefix)) continue;
      try {
        const result = object(JSON.parse(entry.text));
        const query = object(result.query);
        const value = object(result.value);
        if (
          result.source !== "GEA_LIVE_READONLY" ||
          result.coverage !== "complete" ||
          query.kind !== "aggregate" ||
          !Array.isArray(value.totals)
        )
          continue;
        const fingerprint = JSON.stringify(value);
        if (seen.has(fingerprint)) continue;
        seen.add(fingerprint);
        const receipt: Record<string, unknown> = {
          source: result.source,
          environment: result.environment,
          fetchedAt: result.fetchedAt,
          query,
          coverage: "complete",
          evidenceProjection: "summary",
          geography: "baseName 是基地，不代表组织大区",
          statusBasis: object(value.basis ?? {}).status,
          scopeBasis: object(value.basis ?? {}).scope,
          deliveryBasis: object(value.basis ?? {}).delivery,
          planCount: value.planCount,
          skuRowCount: value.skuRowCount,
          distinctSkuCount: value.distinctSkuCount,
          totals: value.totals,
          bases: value.bases,
          categoryTotals: value.categoryTotals,
          categoryGroupCount: Array.isArray(value.groups) ? value.groups.length : 0,
          groups: Array.isArray(value.groups)
            ? value.groups.map((row) => {
                const group = object(row);
                return Object.fromEntries(
                  [
                    "orderType",
                    "planTypeCode",
                    "baseName",
                    "productCategName",
                    "amt",
                    "qty",
                    "amountShareWithinBase",
                  ].map((field) => [field, group[field]]),
                );
              })
            : [],
          note: "这是成功结果的摘要，不是新的查询。若标有 categoryRowsOmitted/baseRowsOmitted，仅表示此摘要省略；完整表已在对应 aggregate 成功结果中，不能说未取到。",
        };
        if (Buffer.byteLength(JSON.stringify([...receipts, receipt]), "utf8") > 24_000) {
          delete receipt.groups;
          receipt.categoryRowsOmitted = true;
        }
        if (Buffer.byteLength(JSON.stringify([...receipts, receipt]), "utf8") > 24_000) {
          delete receipt.bases;
          receipt.baseRowsOmitted = true;
        }
        if (Buffer.byteLength(JSON.stringify([...receipts, receipt]), "utf8") > 24_000) break;
        receipts.push(receipt);
      } catch {}
    }
    return receipts;
  }

  clearTurnReplays(scope?: string): void {
    if (scope !== undefined) {
      for (const key of this.turnReplays.keys())
        if (key.startsWith(`${scope || "global"}\u0000`)) this.turnReplays.delete(key);
      this.turnReadRevisions.set(scope, this.readTurnRevision(scope) + 1);
    } else {
      this.turnReplays.clear();
      this.turnReadRevisions.clear();
    }
  }

  private readonly turnStops = new Map<
    string,
    { at: number; reason: string; kind: "query" | "session-expired" }
  >();

  stopTurn(scope: string, reason: string, kind: "query" | "session-expired" = "query"): void {
    this.turnStops.set(scope || "global", { at: Date.now(), reason, kind });
  }

  turnStopKind(scope: string): "query" | "session-expired" | undefined {
    return this.turnStops.get(scope || "global")?.kind;
  }

  turnStopped(scope: string): string | undefined {
    return this.turnStops.get(scope || "global")?.reason;
  }

  clearTurnStops(scope?: string): void {
    if (scope !== undefined) this.turnStops.delete(scope || "global");
    else this.turnStops.clear();
  }

  async debugProbeModuleMcp(
    consumerCode: string,
    signal: AbortSignal,
  ): Promise<{
    consumerCode: string;
    ok: boolean;
    error?: string;
    tools?: string[];
    raw: Array<{
      method: string;
      url: string;
      requestBody?: string;
      status?: number;
      mcpSessionId?: string;
      requestHeaders?: Record<string, string>;
      responseBody?: string;
    }>;
    experiments?: Array<{
      label: string;
      status?: number;
      responseBody?: string;
    }>;
  }> {
    this.assertExecutionAllowed(consumerCode);
    const raw: Array<{
      method: string;
      url: string;
      requestBody?: string;
      status?: number;
      mcpSessionId?: string;
      requestHeaders?: Record<string, string>;
      responseBody?: string;
    }> = [];
    const capture: typeof fetch = async (input, init) => {
      const url = input instanceof Request ? input.url : String(input);
      const method = init?.method ?? (input instanceof Request ? input.method : "GET");
      const requestBody = typeof init?.body === "string" ? init.body.slice(0, 4000) : undefined;
      const response = await this.apiLog.fetch(input, init);
      const sessionHeader = response.headers.get("mcp-session-id") ?? undefined;

      const headerBag = new Headers(init?.headers);
      const requestHeaders: Record<string, string> = {};
      for (const key of ["accept", "content-type", "mcp-protocol-version", "mcp-session-id"]) {
        const value = headerBag.get(key);
        if (value) requestHeaders[key] = value;
      }
      let responseBody: string | undefined;
      const type = response.headers.get("content-type") ?? "";

      const length = Number(response.headers.get("content-length") ?? "0");
      if (
        type.includes("json") ||
        type.includes("text") ||
        (Number.isSafeInteger(length) && length > 0 && length < 20_000)
      ) {
        responseBody = await response
          .clone()
          .text()
          .then((text) => text.slice(0, 4000))
          .catch(() => undefined);
      }
      raw.push({
        method,
        url,
        ...(Object.keys(requestHeaders).length ? { requestHeaders } : {}),
        ...(requestBody === undefined ? {} : { requestBody }),
        status: response.status,
        ...(sessionHeader === undefined ? {} : { mcpSessionId: sessionHeader }),
        ...(responseBody === undefined ? {} : { responseBody }),
      });
      return response;
    };

    let meta: Record<string, unknown> | undefined;
    let transportSession: string | undefined;
    const experiments: Array<{
      label: string;
      status?: number;
      responseBody?: string;
    }> = [];
    try {
      const auth = this.authenticated();
      const transport = await prepareGatewayMcp(
        this.base,
        auth,
        { consumerType: "AGENT", consumerCode },
        AbortSignal.any([signal, this.epoch.signal]),
        this.config.mcpRequestTimeoutMs ?? 60000,
        capture,
      );
      for (const entry of raw) {
        if (!entry.responseBody) continue;
        try {
          const parsed = JSON.parse(entry.responseBody) as {
            result?: {
              gatewayContext?: { sessionId?: string; conversationId?: string };
              delegationToken?: string;
            };
          };
          const context = parsed.result?.gatewayContext;
          if (context?.sessionId && parsed.result?.delegationToken) {
            transportSession = transportSession ?? entry.mcpSessionId;
            meta = {
              sessionId: context.sessionId,
              conversationId: context.conversationId,
              delegationToken: parsed.result.delegationToken,
              agentCode: consumerCode,
            };
          }
        } catch {}
      }
      const module = await openGatewayMcp(transport, signal);
      return {
        consumerCode,
        ok: true,
        tools: module.tools().map((tool) => tool.name),
        raw,
        ...(experiments.length ? { experiments } : {}),
      };
    } catch (error) {
      if (meta) {
        const headers: Record<string, string> = {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          "mcp-protocol-version": "2025-06-18",
        };
        const session = transportSession ?? raw.find((r) => r.mcpSessionId)?.mcpSessionId;
        if (session) headers["mcp-session-id"] = session;

        const failedList = raw.find(
          (entry) => entry.status === 400 && entry.requestBody?.includes('"tools/list"'),
        );
        const variants: Array<[string, string]> = [
          [
            "tools/list（不带 _meta）",
            JSON.stringify({
              jsonrpc: "2.0",
              id: "probe-0",
              method: "tools/list",
              params: {},
            }),
          ],
          [
            "tools/list（带 _meta，复刻线上）",
            JSON.stringify({
              jsonrpc: "2.0",
              id: "probe-1",
              method: "tools/list",
              params: { _meta: meta },
            }),
          ],
          ...(failedList?.requestBody
            ? ([["原样重放失败的那条 tools/list", failedList.requestBody]] as Array<
                [string, string]
              >)
            : []),
        ];
        for (const [label, body] of variants) {
          try {
            const response = await capture(this.base + "/ai/gateway/mcp/proxy/mcp", {
              method: "POST",
              headers,
              body,
            });
            experiments.push({
              label,
              status: response.status,
              responseBody: raw.at(-1)?.responseBody,
            });
          } catch (experimentError) {
            experiments.push({
              label,
              responseBody:
                experimentError instanceof Error
                  ? experimentError.message
                  : String(experimentError),
            });
          }
        }
      }
      return {
        consumerCode,
        ok: false,
        error: error instanceof Error ? error.message : String(error),
        raw,
        ...(experiments.length ? { experiments } : {}),
      };
    }
  }

  private orderReportQueue: Promise<unknown> = Promise.resolve();
  async orderSalesConfirmation(payload: unknown, caller: AbortSignal) {
    this.assertExecutionAllowed("order01");
    const auth = this.authenticated();
    return orderSalesConfirmation(
      payload,
      {
        enabled: orderSalesConfirmationEnabled(
          this.config.orderFulfillmentConfirmation,
          this.environment,
          this.base,
        ),
        base: this.base,
        auth,
        identity: this.epoch.signal,
        signal: caller,
        timeoutMs: this.config.requestTimeoutMs,
      },
      this.apiLog.fetch,
    );
  }
  async orderReport(payload: Record<string, unknown>, caller: AbortSignal) {
    const auth = this.authenticated();
    const signal = AbortSignal.any([caller, this.epoch.signal]);
    const run = async () => {
      signal.throwIfAborted();
      this.assertExecutionAllowed("order", payload.operation === "load" ? "view" : "submit");
      const resolveScope = async () => {
        const bases: string[] = [];
        let after: string | null = null;
        while (true) {
          const result = object(
            await this.pluginSql(
              {
                consumerCode: "order",
                sql: "SELECT DISTINCT belong_base FROM agents_order_cancel_change_di WHERE belong_base IS NOT NULL AND (:scope_after IS NULL OR belong_base > :scope_after) ORDER BY belong_base LIMIT 200",
                parameters: { scope_after: after },
              },
              signal,
              true,
            ),
          );
          const rows = result.rows;
          if (
            !Array.isArray(rows) ||
            rows.length > 200 ||
            (result.rejectedColumns != null &&
              (!Array.isArray(result.rejectedColumns) || result.rejectedColumns.length > 0))
          )
            throw Error("ORDER_REPORT_SCOPE_UNSUPPORTED");
          for (const row of rows) {
            const base = object(row).belong_base;
            if (
              typeof base !== "string" ||
              !base.trim() ||
              base !== base.trim() ||
              base.length > 50 ||
              bases.includes(base)
            )
              throw Error("ORDER_REPORT_SCOPE_UNSUPPORTED");
            bases.push(base);
          }
          if (bases.length > 1000) throw Error("ORDER_REPORT_SCOPE_UNSUPPORTED");
          if (rows.length < 200) break;
          after = bases[bases.length - 1];
        }
        if (!bases.length) throw Error("ORDER_REPORT_SCOPE_UNSUPPORTED");
        bases.sort();
        const legacyKey = "order:base:" + bases[0];
        if (bases.length === 1 && Buffer.byteLength(legacyKey) <= 64)
          return { key: legacyKey, base: bases[0] };
        return {
          key:
            "order:bases:" + createHash("sha256").update(JSON.stringify(bases)).digest("base64url"),
          base: bases.length === 1 ? bases[0] : "",
          ...(bases.length > 1 ? { bases } : {}),
        };
      };
      const reportScope = await resolveScope();
      const readOnly = payload.operation === "load";
      const result = await orderReportWithEdits(
        payload,
        { ...auth, reportScope },
        async (sql, parameters, requestId) => {
          signal.throwIfAborted();
          this.assertExecutionAllowed("order", readOnly ? "view" : "submit");
          if (!readOnly && (await resolveScope()).key !== reportScope.key)
            throw Error("ORDER_REPORT_SCOPE_CHANGED");
          if (requestId)
            return this.pluginSql({ consumerCode: "order", sql, parameters }, signal, true, {
              idempotencyKey: requestId,
            });
          return this.pluginSql({ consumerCode: "order", sql, parameters }, signal, true);
        },
      );

      signal.throwIfAborted();
      if (readOnly && (await resolveScope()).key !== reportScope.key)
        throw Error("ORDER_REPORT_SCOPE_CHANGED");
      signal.throwIfAborted();
      return result;
    };
    if (payload.operation === "load") return run();
    const task = this.orderReportQueue.then(run, run);
    this.orderReportQueue = task.catch(() => {});
    return task;
  }

  async pluginSql(
    payload: Record<string, unknown>,
    caller: AbortSignal,
    configured = false,
    reportWrite?: { idempotencyKey: string },
    recoverEmptySnapshot = false,
    pageRead = false,
    configuredQueryId?: string,
  ): Promise<unknown> {
    const query =
      payload.query && typeof payload.query === "object" && !Array.isArray(payload.query)
        ? object(payload.query)
        : payload;
    keys(payload, [
      "consumerCode",
      "sql",
      "parameters",
      "values",
      "pageNo",
      "pageSize",
      "maxRows",
      "packing",
      "resultShape",
      "includeTotal",
      "cacheFreshAfter",
      "query",
    ]);
    const consumerCode = text(payload.consumerCode ?? query.consumerCode);
    this.assertExecutionAllowed(consumerCode);
    this.sqlReadLimit?.assertAvailable(consumerCode);
    const auth = this.authenticated();
    const sqlValue = query.sql;
    if (typeof sqlValue !== "string" || !sqlValue.trim() || sqlValue.length > 200_000)
      throw new Error("GEA_PLUGIN_SQL_INVALID");
    const identity = this.epoch.signal;
    const signal = AbortSignal.any([caller, identity]);
    signal.throwIfAborted();
    const readStartedAt = Date.now();
    const freshAfter = payload.cacheFreshAfter ?? 0;
    if (
      typeof freshAfter !== "number" ||
      !Number.isSafeInteger(freshAfter) ||
      freshAfter < 0 ||
      freshAfter > Date.now() + 1000
    )
      throw Error("INVALID_QUERY_CACHE_REFRESH");
    const cacheable =
      !reportWrite &&
      ((configured &&
        ["base-safety-stock", "branch-inventory", "full-chain-inventory", "aps"].includes(
          consumerCode,
        )) ||
        (pageRead && ["customer_inventory", "order", "order01"].includes(consumerCode)));
    const { cacheFreshAfter: _freshAfter, ...readQuery } = query;
    const pagedQuery = withDefaultPaging(readQuery);
    const cacheKey = JSON.stringify([
      consumerCode,
      configured,
      configured ? [query.sql, query.parameters] : pagedQuery,
    ]);
    if (cacheable) {
      const cached = this.inventoryReads.get(
        identity,
        cacheKey,
        freshAfter,
        inventoryReadCacheTtl(consumerCode),
      );
      if (cached !== undefined) return this.capture.reuse(cached);
    }
    const getDelegation = async () => {
      const cached = this.pluginDelegations.get(consumerCode);
      if (cached?.authToken === auth.token) return this.capture.reuse(cached);
      await this.inventoryReads.share(
        identity,
        JSON.stringify(["sql-delegation", consumerCode]),
        caller,
        async (requestSignal) =>
          this.capture.prepare(async () => {
            const requestId = randomUUID();
            const response = await this.apiLog.fetch(this.base + "/ai/gateway/agent/session", {
              method: "POST",
              redirect: "error",
              signal: requestSignal,
              headers: {
                Accept: "application/json",
                "Content-Type": "application/json",
                "X-Access-Token": auth.token,
                "X-Tenant-Id": auth.tenantId,
                "X-Request-Id": requestId,
              },
              body: JSON.stringify({
                agentCode: consumerCode,
                channel: "AI_PORTAL",
                requestId,
                conversationId: randomUUID(),
              }),
            });
            if (!response.ok) {
              const error = await geaResponseError(response, [auth.token]);
              requestSignal.throwIfAborted();
              if (response.status === 401 && this.auth?.token === auth.token) {
                this.clearLogin(true);
                this.rejectedSqlLogins.set(identity, {
                  error,
                  epoch: this.epoch,
                });
              }
              throw error;
            }
            const body = object(await response.json());
            requestSignal.throwIfAborted();
            if (this.auth !== auth) throw Error("STALE_LOGIN");
            const result = object(body.result);
            if (
              body.success !== true ||
              object(result.accessDecision).allowed !== true ||
              typeof result.delegationToken !== "string" ||
              !result.delegationToken
            )
              throw new Error("GEA_PLUGIN_SESSION_REJECTED");
            const delegation = {
              authToken: auth.token,
              delegationToken: result.delegationToken,
            };
            this.pluginDelegations.set(consumerCode, delegation);
            requestSignal.throwIfAborted();
            return delegation;
          }),
      );
      signal.throwIfAborted();
      const delegation = this.pluginDelegations.get(consumerCode);
      if (delegation?.authToken !== auth.token) throw Error("GEA_PLUGIN_SESSION_REJECTED");
      return this.capture.reuse(delegation);
    };
    const http = retryingFetch(this.apiLog.fetch);
    try {
      for (let attempt = 0; attempt < 2; attempt++) {
        if (attempt) http.retry();
        this.sqlReadLimit?.assertAvailable(consumerCode);
        const delegation = await getDelegation();
        try {
          const transport = {
            endpoint: this.base.replace(/\/$/, "") + "/ai/gateway/sql/execute",
            token: delegation.delegationToken,
            fetch:
              pageRead && configured && !reportWrite && consumerCode === "mps"
                ? mpsQueryFetch(http.fetch, identity, configuredQueryId)
                : http.fetch,
            signal,
            limit: this.sqlReadLimit,
          };
          if (reportWrite) {
            this.assertExecutionAllowed("order", "submit");
            if (
              consumerCode !== "order" ||
              !/^\s*(INSERT INTO|UPDATE) agents_order_workbench_report\b/.test(String(query.sql))
            )
              throw Error("ORDER_REPORT_WRITE_INVALID");
            const response = await this.apiLog.fetch(
              this.base.replace(/\/$/, "") + "/ai/sql/execute",
              {
                method: "POST",
                redirect: "error",
                signal,
                headers: {
                  "Content-Type": "application/json",
                  "X-Delegation-Token": delegation.delegationToken,
                  "X-Request-Id": reportWrite.idempotencyKey,
                },
                body: JSON.stringify({
                  dataSourceCode: "Doris-OA",
                  sql: query.sql,
                  parameters: query.parameters,
                  idempotencyKey: reportWrite.idempotencyKey,
                }),
              },
            );
            const body = object(await response.json().catch(() => ({})));
            signal.throwIfAborted();
            if (!response.ok || body.success !== true || object(body.result).failure) {
              const failure = new GeaResponseError(response.status, body, [
                auth.token,
                delegation.delegationToken,
              ]);
              if (
                response.status === 401 ||
                /^(AI_GATEWAY_SESSION_(MAX_LIFETIME_EXCEEDED|EXPIRED|REVOKED|NOT_FOUND)|GEA_GATEWAY_SESSION_REJECTED)$/.test(
                  String(body.errorCode),
                )
              )
                throw Object.assign(failure, {
                  code: "GEA_GATEWAY_SESSION_REJECTED",
                });
              throw Object.assign(failure, {
                code: body.errorCode || "ORDER_REPORT_WRITE_FAILED",
              });
            }
            return body.result;
          }
          const read = async (readSignal: AbortSignal) =>
            configured
              ? await createGeaSqlDatabase(() => delegation.delegationToken, {
                  ...transport,
                  signal: readSignal,
                  onConnectionRetry:
                    consumerCode === "full-chain-inventory" ? () => http.retry() : undefined,
                }).queryConfigured!({
                  sql: query.sql,
                  parameters: query.parameters,
                  includeTotal: false,
                } as ConfiguredSqlRequest)
              : await readHtmlQuery(pagedQuery, {
                  ...transport,
                  signal: readSignal,
                });
          const perform = (readSignal: AbortSignal) =>
            this.capture.prepare(() => {
              this.capture.reuse(delegation);
              let repeated = false;
              return cacheable && recoverEmptySnapshot
                ? recoverInventorySnapshot(() => {
                    if (repeated) http.retry();
                    repeated = true;
                    return read(readSignal);
                  }, readSignal)
                : read(readSignal);
            });
          const shareRead =
            cacheable &&
            configured &&
            ["base-safety-stock", "branch-inventory", "full-chain-inventory"].includes(
              consumerCode,
            );
          const result = shareRead
            ? await this.inventoryReads.share(
                identity,
                JSON.stringify([cacheKey, freshAfter, recoverEmptySnapshot]),
                caller,
                perform,
              )
            : await perform(signal);
          signal.throwIfAborted();
          if (cacheable)
            this.inventoryReads.set(
              identity,
              cacheKey,
              result,
              recoverEmptySnapshot,
              readStartedAt,
            );
          return this.capture.reuse(result);
        } catch (error) {
          if ((error as { code?: string })?.code === "GEA_GATEWAY_SESSION_REJECTED") {
            if (this.pluginDelegations.get(consumerCode) === delegation)
              this.pluginDelegations.delete(consumerCode);
            if (attempt === 0 && !signal.aborted) continue;
          }
          throw error;
        }
      }
      throw new Error("GEA_PLUGIN_SESSION_REJECTED");
    } catch (error) {
      caller.throwIfAborted();
      const rejectedCurrentLogin = this.rejectedSqlLogins.get(identity);
      if (
        rejectedCurrentLogin !== undefined &&
        rejectedCurrentLogin.epoch === this.epoch &&
        !this.auth &&
        this.loginExpired
      )
        throw rejectedCurrentLogin.error;

      signal.throwIfAborted();

      if (error instanceof GeaResponseError) this.pluginDelegations.delete(consumerCode);
      throw error;
    }
  }

  fetchExternal(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
    return this.apiLog.fetch(input, init);
  }

  setCapabilities(capabilities: CapabilityRegistry): void {
    this.capabilities = capabilities;
  }

  updatePolicy?: { check(source?: string): Promise<void>; assert(source?: string): void };

  async checkUpdates(consumerCode?: string): Promise<void> {
    const source = consumerCode
      ? this.capabilities.list().find((item) => item.data?.consumerCode === consumerCode)?.source
      : undefined;
    await this.updatePolicy?.check(source);
  }

  assertOperation(operation: string): void {
    this.salesReadonly?.assertOperation(operation);
  }

  assertModelAllowed(): void {
    this.salesReadonly?.assertModel();
  }

  assertExecutionAllowed(
    consumerCode: string,
    effect: CapabilityEffect = "view",
    pageSessionId?: string,
  ): void {
    this.salesReadonly?.assertConsumer(consumerCode, effect);
    const contract =
      consumerCode === this.config.analysisAgentCode && consumerCode !== WORKBENCH_AGENT_CODE
        ? this.capabilities.get("gea-workbench")
        : this.capabilities.list().find((item) => item.data?.consumerCode === consumerCode);
    this.updatePolicy?.assert(contract?.source);
    const page = pageSessionId ? this.currentPageIdentity(pageSessionId) : undefined;
    const pageAnalysis =
      effect === "view" &&
      page?.mock === true &&
      page.consumerCode === consumerCode &&
      page.pluginId === contract?.id;
    let code: string | undefined;
    if (!contract) code = "GEA_PLUGIN_CONSUMER_NOT_ALLOWED";
    else if (contract.enabled === false) code = "GEA_CAPABILITY_DISABLED";
    else if (contract.data?.mock && !pageAnalysis) code = "GEA_CAPABILITY_MOCK_ONLY";
    else if (
      effectRank(effect) > effectRank(contract.maxEffect) ||
      (contract.view && !this.capabilities.allows(contract.view.surface, effect))
    )
      code = "GEA_CAPABILITY_EFFECT_NOT_ALLOWED";
    if (code) throw Object.assign(Error(code), { code });
  }

  async pluginSchema(payload: Record<string, unknown>, caller: AbortSignal): Promise<unknown> {
    this.assertExecutionAllowed(text(payload.consumerCode));
    keys(payload, ["consumerCode", "tables"]);
    const consumerCode = text(payload.consumerCode);
    const requested = Array.isArray(payload.tables) ? payload.tables : [];
    const tables = requested
      .filter(
        (table): table is string => typeof table === "string" && /^agents?_[a-z0-9_]+$/.test(table),
      )
      .slice(0, 20);
    const result: Array<{ table: string; columns: string[]; error?: string }> = [];

    const pending: string[] = [];
    for (const table of tables) {
      const cacheKey = consumerCode + ":" + table;
      const cached = this.pluginSchemaCache.get(cacheKey);
      if (cached && Date.now() - cached.at < PLUGIN_SCHEMA_TTL_MS) {
        result.push({ table, columns: cached.columns });
        continue;
      }
      pending.push(table);
    }
    const { outcomes, skipped } = await probeTables(
      pending,
      async (table, signal) => {
        const page = object(
          await this.pluginSql(
            {
              consumerCode,
              sql: `SELECT * FROM ${table}`,
              pageNo: 1,
              pageSize: 1,
            },
            signal,
          ),
        );
        const rows = Array.isArray(page.rows)
          ? page.rows
          : Array.isArray(page.records)
            ? page.records
            : [];
        const columns = Array.isArray(page.returnedColumns)
          ? page.returnedColumns.map((column) => String(column))
          : rows.length > 0
            ? Object.keys(object(rows[0]))
            : [];
        return columns.slice(0, 200);
      },
      { signal: caller, limit: tables.length },
    );
    for (const outcome of outcomes) {
      const { table } = outcome;
      if (outcome.error !== undefined) {
        result.push({ table, columns: [], error: outcome.error });
        continue;
      }
      const bounded = outcome.value ?? [];
      const cacheKey = consumerCode + ":" + table;
      if (bounded.length > 0)
        this.pluginSchemaCache.set(cacheKey, {
          at: Date.now(),
          columns: bounded,
        });
      result.push({ table, columns: bounded });
    }
    const byTable = new Map(result.map((row) => [row.table, row]));
    const ordered = tables
      .map((table) => byTable.get(table))
      .filter((row): row is { table: string; columns: string[]; error?: string } => Boolean(row));
    return {
      consumerCode,
      tables: ordered,

      ...(skipped.length
        ? {
            skipped,
            note: `本轮只探了 ${ordered.length} 张表（每次最多 ${
              ordered.length + skipped.length
            } 张）：${skipped.slice(0, 5).join("、")} 等 ${
              skipped.length
            } 张还没探，需要时再调一次 describe。`,
          }
        : {}),
      ...(tables.length === 0
        ? {
            note: "该模块没有可直读的业务表（未声明受管 SQL）：需要它的数据请先打开对应页面，用页面工具读取。",
          }
        : {}),
    };
  }

  private pageConnections = new PageConnectionLog();
  recordPageConnection(payload: Record<string, unknown>, pages: ReadonlySet<string>) {
    keys(payload, ["scope", "record"]);
    this.authenticated();
    if (typeof payload.scope !== "string" || payload.scope !== this.pageSessionScope())
      throw Error("PAGE_IDENTITY_CHANGED");
    this.pageConnections.record(payload.record, pages);
    return { recorded: true };
  }

  apiLogSnapshot(payload: Record<string, unknown>): ApiLogSnapshot {
    keys(payload, []);
    this.authenticated();
    return {
      ...this.apiLog.snapshot(),
      connections: this.pageConnections.snapshot(),
      connectionLimit: this.pageConnections.limit,
    };
  }

  apiLogClear(payload: Record<string, unknown>): ApiLogSnapshot {
    keys(payload, []);
    this.authenticated();
    this.pageConnections.clear();
    return { ...this.apiLog.clear(), connections: [], connectionLimit: this.pageConnections.limit };
  }

  async apiLogReplay(payload: Record<string, unknown>, signal: AbortSignal) {
    let release: (() => void) | undefined;
    try {
      this.assertExecutionAllowed(this.config.analysisAgentCode);
      keys(payload, ["id", "confirmed"]);
      this.authenticated();
      if (payload.confirmed !== true && payload.confirmed !== false) throw Error("INVALID_PAYLOAD");
      release = this.debugRuns.claim(randomUUID());
      return await this.apiLog.replay(
        text(payload.id),
        payload.confirmed,
        AbortSignal.any([signal, this.epoch.signal]),
      );
    } catch (error) {
      return {
        outcome: "rejected",
        recordId: null,
        reason: error instanceof Error ? error.message : "重发被拒绝，无调用日志",
      } as const;
    } finally {
      release?.();
    }
  }

  private debugScope(): string {
    const scope = this.pageSessionScope();
    if (!scope) throw Error("LOGIN_REQUIRED");
    return scope;
  }

  apiLogBatchStart(payload: Record<string, unknown>, signal: AbortSignal) {
    this.assertExecutionAllowed(this.config.analysisAgentCode);
    this.authenticated();
    return this.apiLogBatch.start(
      parseApiBatchRequest(payload),
      this.debugScope(),
      this.epoch.signal,
      signal,
    );
  }
  apiLogBatchRead(payload: Record<string, unknown>) {
    keys(payload, ["runId"]);
    this.authenticated();
    return this.apiLogBatch.read(
      payload.runId === undefined ? undefined : text(payload.runId),
      this.debugScope(),
    );
  }
  apiLogBatchStop(payload: Record<string, unknown>) {
    keys(payload, ["runId"]);
    this.authenticated();
    return this.apiLogBatch.stop(text(payload.runId), this.debugScope());
  }

  async plans(payload: Record<string, unknown>, signal: AbortSignal): Promise<Page> {
    this.assertExecutionAllowed(this.config.analysisAgentCode);
    this.clearQuery();
    const auth = this.authenticated();
    keys(payload, ["pageNo", "pageSize", "periodId", "planTypeCode", "status"]);
    const current = integer(payload.pageNo ?? 1, 1),
      size = integer(payload.pageSize ?? this.config.pageSize, 1, this.config.pageSize);
    const query = new URLSearchParams({
      pageNo: String(current),
      pageSize: String(size),
    });
    for (const key of ["periodId", "planTypeCode", "status"]) {
      if (payload[key] === undefined || payload[key] === "") continue;
      const value = text(payload[key]);
      if (key === "status" && !/^\d+$/.test(value)) throw new Error("INVALID_QUERY");
      query.set(key, value);
    }
    const epoch = this.queryEpoch.signal;
    const page = object(
      await this.gatewayRequests.read(
        "/sales-plan/plans?" + query,
        auth,
        AbortSignal.any([epoch, this.epoch.signal, signal]),
      ),
    );
    if (!Array.isArray(page.records)) throw new Error("GEA_INVALID_PAGE");
    const records = page.records.map((row) => project(row, planFields));
    records.forEach((row) => text(row.planId));
    if (new Set(records.map((row) => row.planId)).size !== records.length)
      throw new Error("GEA_DUPLICATE_PLAN");
    const result: Page = {
      queryId: brandString<QueryId>(randomUUID()),
      source: "GEA_LIVE_READONLY",
      sourceUrl: this.base + "/sales-plan/plans",
      fetchedAt: new Date().toISOString(),
      tenantId: auth.tenantId,
      query: Object.fromEntries(query),
      current: integer(page.current ?? current, 1),
      size: integer(page.size ?? size, 1),
      total: integer(page.total, 0),
      records,
    };
    if (epoch.aborted) throw new Error("STALE_SELECTION");
    this.page = result;
    return result;
  }

  private selected(payload: Record<string, unknown>) {
    this.authenticated();
    if (!this.page || payload.queryId !== this.page.queryId) throw new Error("STALE_SELECTION");
    const row = this.page.records.find((row) => row.planId === payload.planId);
    if (!row) throw new Error("INVALID_SELECTION");
    return { page: this.page, row };
  }

  private async authorizedDealers(month: string, caller: AbortSignal) {
    if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) throw Error("INVALID_QUERY");
    const auth = this.authenticated();
    const signal = AbortSignal.any([caller, this.epoch.signal]);
    const consumerCode = this.config.analysisAgentCode;
    const page = await this.salesPlanPeriodPage(
      { periodMonth: month, planType: "MONTHLY", pageNo: 1, pageSize: 200 },
      signal,
    );
    if (page.records.length !== page.total) throw Error("GEA_INCOMPLETE_COLLECTION");
    const periods = page.records.map((row) => ({
      periodId: text(row.periodId),
      planTypeCode: text(row.planTypeCode),
    }));
    return salesPlanDealers(
      month,
      periods,
      (input, active) => this.pluginSql({ ...input, consumerCode }, active),
      async (period, codes, active) => {
        this.assertExecutionAllowed(consumerCode);
        const delegation = this.pluginDelegations.get(consumerCode);
        if (this.auth !== auth || delegation?.authToken !== auth.token) throw Error("STALE_LOGIN");
        const requestId = randomUUID();
        const attempt: HttpAttempt = {};
        const response = await this.apiLog.metadataFetch(
          this.base + "/api/v1/internal/sales-plans/submission-statuses",
          {
            method: "POST",
            redirect: "error",
            signal: AbortSignal.any([active, AbortSignal.timeout(this.config.requestTimeoutMs)]),
            headers: {
              "Content-Type": "application/json",
              "X-Delegation-Token": this.capture.reuse(delegation).delegationToken,
              "X-Request-Id": requestId,
            },
            body: JSON.stringify({ ...period, cust_codes: codes }),
            [httpAttempt]: attempt,
          } as AttemptInit,
        );
        active.throwIfAborted();
        if (!response.ok) throw Error("GEA_DEALER_SCOPE_DENIED");
        const body = object(parseJson(await response.text()));
        active.throwIfAborted();
        if (
          this.auth !== auth ||
          body.success !== true ||
          body.code !== 200 ||
          body.requestId !== (attempt.requestId ?? requestId)
        )
          throw Error("GEA_DEALER_SCOPE_INVALID");
        return body.result;
      },
      signal,
    );
  }

  private async salesPlanPeriodPage(
    query: Record<string, unknown>,
    signal: AbortSignal,
  ): Promise<SalesPlanPeriodPage> {
    if (query.status != null && query.status !== "")
      throw new Error(
        "INVALID_QUERY: period status was removed; filter visible plans by plan status instead.",
      );
    const auth = this.authenticated();
    if (typeof salesPlan.salesPlanPeriodMonthForPlanId !== "function")
      throw Object.assign(new Error("请先完成 Workbench 更新后再读取销售计划周期"), {
        code: "GEA_WORKBENCH_UPDATE_REQUIRED",
      });
    const upstreamPageSize = 200;
    const rows: Record<string, unknown>[] = [];
    let pageNo = 1;
    let pageCount = 1;
    let upstreamTotal = 0;
    do {
      const path = `/sales-plan/plans?pageNo=${pageNo}&pageSize=${upstreamPageSize}`;
      const page = object(
        await this.gatewayRequests.read(
          path,
          auth,
          AbortSignal.any([signal, this.epoch.signal]),
          true,
          "periods",
        ),
      );
      if (!Array.isArray(page.records)) throw new Error("GEA_INVALID_PAGE");
      rows.push(...page.records.map(object));
      upstreamTotal = integer(page.total, rows.length);
      const actualSize = integer(page.size ?? upstreamPageSize, 1);
      pageCount = integer(page.pages ?? Math.ceil(upstreamTotal / actualSize), 0, 1000);
      pageNo += 1;
    } while (pageNo <= pageCount);
    if (rows.length < upstreamTotal) throw new Error("GEA_INCOMPLETE_COLLECTION");

    const selectedPlanType =
      query.planType == null || query.planType === "" ? undefined : text(query.planType);
    const discovered = new Map<string, Row>();
    for (const row of rows) {
      const periodId = text(row.periodId);
      const planTypeCode = text(row.planTypeCode);
      const periodMonth = salesPlan.salesPlanPeriodMonthForPlanId(text(row.planId));
      if (!periodMonth) throw new Error("GEA_PLAN_MONTH_SOURCE_MISSING");
      const orderType = row.orderType == null ? "" : text(row.orderType);
      const planType =
        orderType === "Z" || (selectedPlanType === "CORRECTION" && orderType === "M")
          ? "CORRECTION"
          : orderType === "M"
            ? "MONTHLY"
            : "UNKNOWN";
      if (selectedPlanType != null && planType !== selectedPlanType) continue;
      discovered.set(`${periodId}\u0000${planTypeCode}`, {
        periodId,
        tenantId: auth.tenantId,
        periodMonth,
        planType,
        planTypeCode,
        status: "UNKNOWN",
      });
    }
    const periodMonth =
      query.periodMonth == null || query.periodMonth === "" ? undefined : text(query.periodMonth);
    const records = [...discovered.values()]
      .filter((row) => periodMonth == null || row.periodMonth === periodMonth)
      .toSorted(
        (left, right) =>
          String(right.periodMonth).localeCompare(String(left.periodMonth)) ||
          String(left.periodId).localeCompare(String(right.periodId)) ||
          String(left.planTypeCode).localeCompare(String(right.planTypeCode)),
      );
    const current = integer(query.pageNo ?? 1, 1);
    const size = integer(query.pageSize ?? this.config.periodPageSize, 1, 1000);
    const start = (current - 1) * size;
    return {
      records: records.slice(start, start + size),
      total: records.length,
      size,
      current,
      pages: records.length === 0 ? 0 : Math.ceil(records.length / size),
    };
  }

  private async startupPeriodIndex(
    query: Record<string, unknown>,
    caller: AbortSignal,
    mode: "refresh" | "reuse",
  ): Promise<SalesPlanPeriodPage> {
    const auth = this.authenticated();
    const epoch = this.epoch.signal;
    const signal = AbortSignal.any([caller, epoch]);
    signal.throwIfAborted();
    const roles = auth.roles;
    const permissions = auth.permissionCodes;
    const cached = this.salesPlanPeriodIndex;
    const size = integer(query.pageSize ?? this.config.periodPageSize, 1, 1000);
    if (
      mode === "reuse" &&
      cached?.epoch === epoch &&
      cached.roles === roles &&
      cached.permissions === permissions &&
      cached.page.size === size &&
      cached.expiresAt > Date.now()
    )
      return cached.page;

    this.salesPlanPeriodIndex = undefined;
    const revision = ++this.salesPlanPeriodRead;
    const page = await this.salesPlanPeriodPage(query, signal);
    signal.throwIfAborted();
    if (
      revision === this.salesPlanPeriodRead &&
      auth.roles === roles &&
      auth.permissionCodes === permissions &&
      page.total > 0 &&
      page.records.length === page.total
    ) {
      this.salesPlanPeriodIndex = {
        epoch,
        roles,
        permissions,
        page,
        expiresAt: Date.now() + SALES_PLAN_PERIOD_INDEX_TTL_MS,
      };
    }
    return page;
  }

  async periods(signal: AbortSignal): Promise<Collection> {
    this.assertExecutionAllowed(this.config.analysisAgentCode);
    const path = "/sales-plan/plans";
    const result = await this.salesPlanPeriodPage({}, signal);
    return this.collection(
      result,
      [
        "periodId",
        "tenantId",
        "periodMonth",
        "planType",
        "planTypeCode",
        "status",
        "submitDeadline",
        "createdAt",
        "updatedAt",
      ],
      ["periodId", "periodMonth", "planTypeCode"],
      path,
      "periodId",
    );
  }

  private collection(
    result: unknown,
    fields: string[],
    expected: string[],
    path: string,
    idKey = "id",
  ): Collection {
    const page = Array.isArray(result) ? { records: result, total: result.length } : object(result);
    if (!Array.isArray(page.records)) throw new Error("GEA_INVALID_PAGE");
    const records = page.records.map((row) => project(row, fields));
    records.forEach((row) => text(row[idKey]));
    if (new Set(records.map((row) => row[idKey])).size !== records.length)
      throw new Error("GEA_DUPLICATE_RECORD");
    const total = page.total == null ? null : integer(page.total, records.length);
    return {
      records,
      total,
      returned: records.length,
      coverage: total === null ? "unknown" : total === records.length ? "complete" : "partial",
      fetchedAt: new Date().toISOString(),
      sourceUrl: this.base + path,
      missingFields: Object.fromEntries(
        records.map((row) => [row[idKey], expected.filter((key) => row[key] == null)]),
      ),
    };
  }

  private request(key: string, signal: AbortSignal): AbortSignal {
    this.requests.get(key)?.abort();
    const request = new AbortController();
    this.requests.set(key, request);
    this.preview = undefined;
    return AbortSignal.any([request.signal, this.queryEpoch.signal, this.epoch.signal, signal]);
  }

  async detail(payload: Record<string, unknown>, signal: AbortSignal): Promise<Detail> {
    this.assertExecutionAllowed(this.config.analysisAgentCode);
    const { row } = this.selected(payload);
    const id = text(row.planId),
      path = "/sales-plan/plans/" + encodeURIComponent(id);
    const active = this.request("detail:" + id, signal);
    this.details.delete(id);
    const result = object(await this.gatewayRequests.read(path, this.authenticated(), active));
    const currentVersion =
      result.currentVersion == null ? null : project(result.currentVersion, versionFields);
    if (currentVersion && (currentVersion.planId !== id || !currentVersion.id))
      throw new Error("GEA_IDENTITY_MISMATCH");
    const detail: Detail = {
      planId: id,
      scope: "current-plan",
      currentVersion,
      fetchedAt: new Date().toISOString(),
      sourceUrl: this.base + path,
      missing: currentVersion
        ? versionFields.filter((key) => currentVersion[key] == null)
        : ["currentVersion"],
    };
    if (active.aborted) throw new Error("STALE_SELECTION");
    this.details.set(id, detail);
    return detail;
  }

  async versions(payload: Record<string, unknown>, signal: AbortSignal): Promise<Collection> {
    this.assertExecutionAllowed(this.config.analysisAgentCode);
    const { row } = this.selected(payload);
    const id = text(row.planId),
      path = "/sales-plan/plans/" + encodeURIComponent(id) + "/versions";
    const active = this.request("versions:" + id, signal);
    this.versionsByPlan.delete(id);
    const result = this.collection(
      await this.gatewayRequests.read(path, this.authenticated(), active),
      versionFields,
      ["id", "planId", "seq", "status", "targetQty", "targetAmount"],
      path,
    );
    if (result.records.some((record) => record.planId !== id))
      throw new Error("GEA_IDENTITY_MISMATCH");
    if (active.aborted) throw new Error("STALE_SELECTION");
    this.versionsByPlan.set(id, result);
    return result;
  }

  private selectedVersion(planId: string, versionId: unknown) {
    const versions = this.versionsByPlan.get(planId);
    const record = versions?.records.find((row) => row.id === versionId);
    if (!record || !versions) throw new Error("INVALID_VERSION");
    return {
      record,
      fetchedAt: versions.fetchedAt,
      sourceUrl: versions.sourceUrl,
      missing: versions.missingFields[String(record.id)],
    };
  }

  async skus(payload: Record<string, unknown>, signal: AbortSignal): Promise<Collection> {
    this.assertExecutionAllowed(this.config.analysisAgentCode);
    const { row } = this.selected(payload);
    const version = this.selectedVersion(text(row.planId), payload.versionId);
    const id = text(version.record.id),
      path = "/sales-plan/plans/versions/" + encodeURIComponent(id) + "/skus";
    const active = this.request("skus:" + id, signal);
    this.skusByVersion.delete(id);
    const result = this.collection(
      await this.gatewayRequests.read(path, this.authenticated(), active),
      skuFields,
      ["skuCode", "baseQty", "qty", "price", "amt", "amtBase"],
      path,
    );
    this.materialNames.apply(result.records);
    if (result.records.some((record) => record.versionId !== id))
      throw new Error("GEA_IDENTITY_MISMATCH");
    if (active.aborted) throw new Error("STALE_SELECTION");
    this.skusByVersion.set(id, result);
    return result;
  }

  prepare(payload: Record<string, unknown>): Preview {
    this.assertModelAllowed();
    this.preview = undefined;
    keys(payload, ["queryId", "planId", "includeDetail", "versionId", "skuIds"]);
    const { page, row } = this.selected(payload);
    if (payload.includeDetail !== undefined && typeof payload.includeDetail !== "boolean")
      throw new Error("INVALID_PAYLOAD");
    const missing: string[] = [];
    const detail = payload.includeDetail ? this.details.get(text(row.planId)) : undefined;
    if (payload.includeDetail && !detail) throw new Error("DETAIL_NOT_FETCHED");
    if (!detail) missing.push("plan-detail-not-requested");
    const version =
      payload.versionId === undefined
        ? undefined
        : this.selectedVersion(text(row.planId), payload.versionId);
    if (!version) missing.push("version-not-selected");
    let skus:
      | (Collection & {
          selected: number;
          selection: "all-returned" | "subset";
        })
      | undefined;
    if (payload.skuIds !== undefined) {
      if (!version) throw new Error("INVALID_VERSION");
      const loaded = this.skusByVersion.get(text(version.record.id));
      if (!loaded) throw new Error("SKUS_NOT_FETCHED");
      if (
        !Array.isArray(payload.skuIds) ||
        payload.skuIds.some((id) => typeof id !== "string") ||
        new Set(payload.skuIds).size !== payload.skuIds.length
      )
        throw new Error("INVALID_SKU_SELECTION");
      const ids = new Set(payload.skuIds);
      const chosen = loaded.records.filter((row) => ids.has(row.id));
      if (chosen.length !== ids.size) throw new Error("INVALID_SKU_SELECTION");
      skus = {
        ...loaded,
        records: chosen,
        selected: chosen.length,
        selection: chosen.length === loaded.records.length ? "all-returned" : "subset",
        missingFields: Object.fromEntries(
          chosen.map((row) => [row.id, loaded.missingFields[String(row.id)]]),
        ),
      };
    } else missing.push("skus-not-requested");
    const { records, ...metadata } = page;
    const snapshot = {
      format: "gea-readonly-v1",
      pluginVersion: "0.0.1",
      runId: this.runId,
      ...metadata,
      pageRecordCount: records.length,
      coverage: "one-selected-plan",
      record: row,
      calculations: {
        quantityGap: difference(row, "targetQty", "currentQty"),
        amountGap: difference(row, "targetAmount", "currentAmount"),
      },
      missingFields: planFields.filter((key) => row[key] == null),
      detail,
      version,
      skus,
      missing,
    };
    return this.recordPreview(snapshot);
  }

  async workbenchQuery(
    payload: Record<string, unknown>,
    signal: AbortSignal,
    options: Omit<WorkbenchQueryOptions, "forModel" | "deferMaterialNames" | "reportList"> = {},
  ): Promise<unknown> {
    this.assertExecutionAllowed(this.config.analysisAgentCode);
    this.clearQuery();
    return this.readWorkbenchQuery(payload, signal, options);
  }

  private async fillMaterialNames(
    rows: Record<string, unknown>[],
    caller: AbortSignal,
    index = this.materialNames,
  ): Promise<void> {
    const signal = AbortSignal.any([caller, this.epoch.signal]);
    index.apply(rows);
    const missing = [
      ...new Set(
        rows
          .filter((row) => !row.materialDescription && row.skuCode != null)
          .map((row) => String(row.skuCode)),
      ),
    ];
    for (let offset = 0; offset < missing.length; offset += 100) {
      const batch = missing.slice(offset, offset + 100);
      const parameters = Object.fromEntries(batch.map((code, index) => [`code${index}`, code]));
      const placeholders = Object.keys(parameters)
        .map((key) => `:${key}`)
        .join(", ");
      try {
        const result = object(
          await this.pluginSql(
            {
              consumerCode: this.config.analysisAgentCode,
              sql: `SELECT material_code, material_name FROM agents_dim_product_list_mi WHERE material_code IN (${placeholders}) GROUP BY material_code, material_name`,
              parameters,
              pageNo: 1,
              pageSize: 200,
            },
            signal,
          ),
        );
        signal.throwIfAborted();
        if (
          !Array.isArray(result.rows) ||
          result.total !== result.rows.length ||
          (Array.isArray(result.rejectedColumns) && result.rejectedColumns.length)
        )
          continue;
        const names = new Map<string, Set<string>>();
        for (const value of result.rows) {
          const row = object(value);
          if (
            typeof row.material_code !== "string" ||
            !batch.includes(row.material_code) ||
            typeof row.material_name !== "string" ||
            !row.material_name.trim()
          )
            continue;
          const values = names.get(row.material_code) ?? new Set<string>();
          values.add(row.material_name.trim());
          names.set(row.material_code, values);
        }
        const resolved = [...names].flatMap(([skuCode, values]) =>
          values.size === 1 ? [{ skuCode, materialDescription: [...values][0] }] : [],
        );
        index.apply(resolved);
      } catch {
        signal.throwIfAborted();
      }
    }
    signal.throwIfAborted();
    index.apply(rows);
  }

  private async salesPlanShipments(
    rows: Record<string, unknown>[],
    caller: AbortSignal,
    orderType: "M" | "Z",
  ): Promise<Record<string, unknown>[]> {
    const signal = AbortSignal.any([caller, this.epoch.signal]);
    const quantities = new Map<string, string>();
    const amounts = new Map<string, string>();
    const failures = new Map<string, string>();
    const byMonth = new Map<string, Set<string>>();
    for (const row of rows) {
      if (orderType === "M" && row.shipQty != null && row.shipAmount != null) continue;
      const month = salesPlan.salesPlanPeriodMonthForPlanId(text(row.planId));
      if (!month || typeof row.dealerCode !== "string" || !row.dealerCode) continue;
      const customers = byMonth.get(month) ?? new Set<string>();
      customers.add(row.dealerCode);
      byMonth.set(month, customers);
    }
    for (const [month, codes] of byMonth) {
      const customers = [...codes];
      const [year, number] = month.split("-").map(Number);
      const nextMonth =
        number === 12 ? `${year + 1}-01` : `${year}-${String(number + 1).padStart(2, "0")}`;
      for (let offset = 0; offset < customers.length; offset += 100) {
        const batch = customers.slice(offset, offset + 100);
        const customerParameters: Record<string, string> = {};
        const placeholders = batch.map((customer, index) => {
          customerParameters[`customer${index}`] = customer;
          return `:customer${index}`;
        });
        const sources = [
          {
            label: "发货数量",
            field: "ship_qty",
            values: quantities,
            sql: `SELECT cust_code, CAST(SUM(qtyshipped) AS TEXT) AS ship_qty FROM agents_order_execute_isontime_mi WHERE fromorderno_month >= :start AND fromorderno_month < :end AND cust_code IN (${placeholders.join(", ")}) GROUP BY cust_code ORDER BY cust_code`,
            parameters: {
              start: `${month}-01`,
              end: `${nextMonth}-01`,
              ...customerParameters,
            },
          },
          {
            label: "发货金额",
            field: "ship_amount",
            values: amounts,
            sql: `SELECT cust_code, CAST(SUM(income_excl_tax_local) AS TEXT) AS ship_amount FROM agents_scm_cust_deliv_daily_di WHERE ship_month = :month AND cust_code IN (${placeholders.join(", ")}) GROUP BY cust_code ORDER BY cust_code`,
            parameters: {
              month: month.replace("-", ""),
              ...customerParameters,
            },
          },
        ];
        await Promise.all(
          sources.map(async (source) => {
            try {
              const result = object(
                await this.pluginSql(
                  {
                    consumerCode: this.config.analysisAgentCode,
                    sql: source.sql,
                    parameters: source.parameters,
                    pageNo: 1,
                    pageSize: 200,
                  },
                  signal,
                ),
              );
              if (
                !Array.isArray(result.rows) ||
                result.total !== result.rows.length ||
                (Array.isArray(result.rejectedColumns) && result.rejectedColumns.length)
              )
                throw new Error("发货数据读取不完整");
              const received = new Map<string, string>();
              for (const value of result.rows) {
                const row = object(value);
                const metric = row[source.field];
                if (
                  typeof row.cust_code !== "string" ||
                  !batch.includes(row.cust_code) ||
                  received.has(row.cust_code) ||
                  typeof metric !== "string" ||
                  !/^-?\d+(?:\.\d+)?$/.test(metric)
                )
                  throw new Error("发货数据格式不完整");
                received.set(row.cust_code, metric);
              }
              for (const [customer, metric] of received)
                source.values.set(`${month}\u0000${customer}`, metric);
            } catch (error) {
              signal.throwIfAborted();
              for (const customer of batch) {
                const key = `${month}\u0000${customer}`;
                const message = `${source.label}读取失败：${error instanceof Error ? error.message : "查询失败"}`;
                failures.set(key, [failures.get(key), message].filter(Boolean).join("；"));
              }
            }
          }),
        );
      }
    }
    signal.throwIfAborted();
    return rows.map((row) => {
      const month = salesPlan.salesPlanPeriodMonthForPlanId(text(row.planId));
      const key = `${month}\u0000${row.dealerCode}`;
      const shipQty = (orderType === "M" ? row.shipQty : null) ?? quantities.get(key) ?? null;
      const shipAmount = (orderType === "M" ? row.shipAmount : null) ?? amounts.get(key) ?? null;
      const progress = decimalSources([shipAmount, row.targetAmount]);
      const missing = [
        shipQty == null && "发货数量未取得",
        shipAmount == null && "发货金额未取得",
      ].filter(Boolean);
      return {
        ...row,
        shipQty,
        shipAmount,
        amountProgress:
          orderType === "M" && row.amountProgress != null
            ? row.amountProgress
            : "values" in progress && progress.values[1].gt(0)
              ? progress.values[0].div(progress.values[1]).times(100).toFixed()
              : null,
        shipmentQueryFailed: failures.has(key),
        shipmentError:
          failures.get(key) ??
          (missing.length ? `${month ?? "当前期间"} ${missing.join("、")}` : null),
      };
    });
  }

  async agentQuery(payload: Record<string, unknown>, signal: AbortSignal): Promise<string> {
    this.assertModelAllowed();
    this.assertExecutionAllowed(this.config.analysisAgentCode);
    const identity = this.epoch.signal;
    const transport = transportSignal(AbortSignal.any([signal, identity]));
    let value: unknown;
    try {
      value = await this.readWorkbenchQuery(payload, transport.signal, {
        forModel: true,
      });
    } catch (error) {
      signal.throwIfAborted();
      identity.throwIfAborted();
      throw error;
    } finally {
      transport.dispose();
    }
    signal.throwIfAborted();
    identity.throwIfAborted();
    const page = Array.isArray(value) ? undefined : object(value);
    const coverage =
      page && Array.isArray(page.records)
        ? page.records.length === page.total
          ? "complete"
          : "partial"
        : "complete";
    const envelope = (coverageValue: string, valueOut: unknown) =>
      JSON.stringify({
        source: "GEA_LIVE_READONLY",
        environment: this.environment,
        fetchedAt: new Date().toISOString(),
        query: payload,
        coverage: coverageValue,
        value: valueOut,
      });

    if (text(payload.kind) === "versionSkus") {
      const rows = (
        Array.isArray(value) ? value : Array.isArray(page?.records) ? page.records : []
      ).map(object);
      const skuView = (row: Record<string, unknown>) => ({
        skuCode: row.skuCode,
        productCategName: row.productCategName ?? null,
        materialDescription: row.materialDescription ?? row.skuName ?? null,
        qty: row.qty ?? null,
        amt: row.amt ?? null,
        price: row.price ?? null,
        baseQty: row.baseQty ?? null,
        amtBase: row.amtBase ?? null,
        regionConfirmedQty: row.regionConfirmedQty ?? null,
        provinceConfirmedQty: row.provinceConfirmedQty ?? null,
        areaConfirmedQty: row.areaConfirmedQty ?? null,
        categoryConfirmedQty: row.categoryConfirmedQty ?? null,
      });
      const views = rows.map(skuView);
      const query = object(payload.query ?? {});
      const requested = Math.min(50, integer(query.pageSize ?? 5, 1, 1000));
      const offset =
        query.offset === undefined
          ? (integer(query.pageNo ?? 1, 1) - 1) * requested
          : integer(query.offset, 0);
      let size = Math.max(1, Math.min(requested, views.length - offset || 1));
      for (;;) {
        const recordsPage = views.slice(offset, offset + size);
        const nextOffset = offset + recordsPage.length;
        const nextQuery =
          nextOffset < views.length
            ? {
                versionId: query.versionId,
                offset: nextOffset,
                pageSize: requested,
              }
            : null;
        const result = envelope(nextQuery === null ? "complete" : "partial", {
          records: recordsPage,
          total: views.length,
          offset,
          pageSize: recordsPage.length,
          nextQuery,
          note:
            nextQuery === null
              ? "本页为最后一页。"
              : `还有 ${views.length - nextOffset} 条：将 nextQuery 原样作为 query 继续取。`,
        });
        const resultBytes = Buffer.byteLength(result, "utf8");
        if (resultBytes <= this.config.inputByteBudget) return result;
        if (size <= 1)
          throw new Error(
            `SNAPSHOT_TOO_LARGE: 单条 SKU 投影 ${resultBytes} 字节，超过单次读取上限 ${this.config.inputByteBudget} 字节。`,
          );
        size = Math.max(1, Math.floor(size / 2));
      }
    }

    if (text(payload.kind) === "detail") {
      const detail = object(value);
      const skus = Array.isArray(detail.skus) ? detail.skus.map(object) : [];
      const { skus: _skus, logs: _logs, ...head } = detail;
      const trimmed = envelope("partial", {
        ...head,
        skuCount: skus.length,
        skuSample: skus.slice(0, 3).map((row) => ({
          skuCode: row.skuCode,
          qty: row.qty ?? null,
          amt: row.amt ?? null,
        })),
        omitted:
          "已省略 SKU 明细与审批日志：需要时用 kind=versionSkus（按返回的 nextQuery 续读）或 kind=logs 单独读取。",
      });
      if (Buffer.byteLength(trimmed, "utf8") <= this.config.inputByteBudget) return trimmed;
    }
    const result = envelope(coverage, value);
    const resultBytes = Buffer.byteLength(result, "utf8");
    if (resultBytes > this.config.inputByteBudget)
      throw new Error(
        `SNAPSHOT_TOO_LARGE: 本次结果 ${resultBytes} 字节，超过单次读取上限 ${this.config.inputByteBudget} 字节。` +
          `请缩小范围后重试：list 把 pageSize 降到 5~10 并分页，versions/logs 按单个 planId 查，` +
          `需要看"用户当前这一屏"时改用 gea_visible_workbench_context。`,
      );
    return result;
  }

  private async readWorkbenchQuery(
    payload: Record<string, unknown>,
    signal: AbortSignal,
    options: WorkbenchQueryOptions = {},
  ): Promise<unknown> {
    keys(payload, ["kind", "query"]);
    let query = object(payload.query ?? {});
    const kind = text(payload.kind);
    this.salesReadonly?.assertQuery(kind);
    query = normalizePlanQuery(kind, query);
    if (kind === "list" && query.versionIds !== undefined) {
      if (!Array.isArray(query.versionIds) || query.versionIds.length === 0)
        throw new Error("INVALID_QUERY");
      const versionIds = query.versionIds.map((value) => text(value));
      if (versionIds.some((value) => value.includes(","))) throw new Error("INVALID_QUERY");
      query = { ...query, versionIds: [...new Set(versionIds)].join(",") };
    }
    if (kind === "list" && query.summaryOnly !== undefined) {
      if (typeof query.summaryOnly !== "boolean") throw new Error("INVALID_QUERY");
      query = { ...query, summaryOnly: String(query.summaryOnly) };
    }
    if (kind === "list" && query.statuses !== undefined) {
      if (
        !Array.isArray(query.statuses) ||
        query.statuses.length === 0 ||
        (query.status != null && query.status !== "")
      )
        throw new Error("INVALID_QUERY");
      const statuses = query.statuses.map((value) => integer(value, 0));
      query = { ...query, statuses: [...new Set(statuses)].join(",") };
    }
    if (kind === "versionSkus") {
      if (query.offset !== undefined && query.pageNo !== undefined)
        throw new Error("INVALID_QUERY: versionSkus uses either pageNo or offset from nextQuery.");
      if (query.offset !== undefined) integer(query.offset, 0);
      if (query.pageNo !== undefined) integer(query.pageNo, 1);
      if (query.pageSize !== undefined) integer(query.pageSize, 1, 1000);
    }
    if (
      kind === "periods" &&
      query.periodMonth != null &&
      !/^\d{4}-\d{2}$/.test(text(query.periodMonth).trim())
    )
      throw new Error(
        "INVALID_QUERY: periodMonth must be YYYY-MM, for example 2026-09 (Chinese month names are not accepted).",
      );
    if (query.orderType != null && !["M", "Z"].includes(String(query.orderType)))
      throw new Error("INVALID_QUERY");
    if (
      query.approvalRole != null &&
      !["region", "province", "area", "category"].includes(String(query.approvalRole))
    )
      throw new Error("INVALID_QUERY");
    if (kind === "periods") {
      if (
        options.periodIndex &&
        integer(query.pageNo ?? 1, 1) === 1 &&
        (query.periodMonth == null || query.periodMonth === "") &&
        (query.planType == null || query.planType === "")
      )
        return this.startupPeriodIndex(query, signal, options.periodIndex);
      return this.salesPlanPeriodPage(query, signal);
    }
    if (kind === "authorizedDealers") {
      if (options.forModel) throw Error("INVALID_QUERY");
      return this.authorizedDealers(text(query.month), signal);
    }
    if (kind === "reportList") {
      if (options.forModel || !query.orderType) throw new Error("INVALID_QUERY");
      text(query.periodId);
      return this.readWorkbenchQuery({ kind: "list", query }, signal, { reportList: true });
    }
    if (kind === "reportBatch") {
      if (options.forModel) throw new Error("INVALID_QUERY");
      return readSalesPlanReportBatch(
        query,
        {
          periodMonth: salesPlan.salesPlanPeriodMonthForPlanId,
          readDetail: (planId, current) =>
            this.readWorkbenchQuery({ kind: "detail", query: { planId } }, current, {
              deferMaterialNames: true,
            }),
          readSkus: (versionId, current) =>
            this.readWorkbenchQuery({ kind: "versionSkus", query: { versionId } }, current, {
              deferMaterialNames: true,
            }),
          fillNames: (rows, current) =>
            this.fillMaterialNames(rows, current, new MaterialNameIndex()),
          sql: (input, current) =>
            this.pluginSql({ ...input, consumerCode: this.config.analysisAgentCode }, current),
        },
        AbortSignal.any([signal, this.epoch.signal]),
      );
    }
    if (kind === "reportFacts") {
      if (options.forModel) throw new Error("INVALID_QUERY");
      if (query.resolveAreaName !== undefined && query.resolveAreaName !== true)
        throw new Error("INVALID_QUERY");
      const active = AbortSignal.any([signal, this.epoch.signal]);
      return readSalesPlanReportFacts(
        {
          planId: text(query.planId),
          versionId: text(query.versionId),
          resolveAreaName: query.resolveAreaName,
        },
        (planId, current) =>
          this.readWorkbenchQuery({ kind: "detail", query: { planId } }, current, {
            deferMaterialNames: true,
          }),
        (input, current) =>
          this.pluginSql({ ...input, consumerCode: this.config.analysisAgentCode }, current),
        salesPlan.salesPlanPeriodMonthForPlanId,
        active,
      );
    }
    if (kind === "skuQuotes") {
      if (options.forModel || !Array.isArray(query.skuCodes)) throw new Error("INVALID_QUERY");
      const codes = [...new Set(query.skuCodes.map(text))];
      if (typeof salesPlan.isSalesPlanSkuCode !== "function")
        throw new GeaResponseError(409, {
          message: "请更新销售计划工作台后再添加 SKU",
        });
      if (!codes.length || codes.length > 5000 || !codes.every(salesPlan.isSalesPlanSkuCode))
        throw new Error("INVALID_QUERY");
      const active = AbortSignal.any([signal, this.epoch.signal]);
      const planId = text(query.planId);
      const versionId = text(query.versionId);
      const detail = (await this.readWorkbenchQuery({ kind: "detail", query: { planId } }, active, {
        deferMaterialNames: true,
      })) as GeaSalesPlanDetail;
      const version = detail.currentVersion;
      if (!version.effective || version.id !== versionId || version.planId !== planId)
        throw new Error("STALE_DRAFT_VERSION");
      const customer = salesPlanCustomer(version.dealerCode);
      const placeholders = codes.map((_, index) => "sku" + index);
      const skuList = placeholders.map((name) => ":" + name).join(", ");
      const sql = `SELECT DISTINCT s.material_code, s.material_name, s.product_categ_name,
        CASE WHEN p.positive_price_count = 1 AND p.cif_price > 0 THEN CAST(p.cif_price AS STRING) ELSE NULL END AS price
        FROM agents_dim_cust_sales_material_detail_d s
        LEFT JOIN (
          SELECT cust_code, material_code, positive_price_count, cif_price
          FROM agents_sales_plan_sku_price_v
          WHERE cust_code = :customer AND material_code IN (${skuList})
          AND stat_date = (SELECT MAX(stat_date) FROM agents_sales_plan_sku_price_v)
        ) p ON p.cust_code = s.cust_code AND p.material_code = s.material_code
        WHERE s.cust_code = :customer AND s.material_code IN (${skuList})
        ORDER BY s.material_code`;
      const parameters = {
        customer,
        ...Object.fromEntries(placeholders.map((name, index) => [name, codes[index]])),
      };
      const requested = new Set(codes);
      const pageSize = Math.min(codes.length + 1, 200);
      const quotes = new Map<string, salesPlan.GeaSalesPlanSkuQuote>();
      let total: number | undefined;
      for (let pageNo = 1; ; pageNo++) {
        const page = object(
          await this.pluginSql(
            {
              sql,
              parameters,
              pageNo,
              pageSize,
              consumerCode: this.config.analysisAgentCode,
            },
            active,
          ),
        );
        if (
          !Array.isArray(page.rows) ||
          typeof page.total !== "number" ||
          !Number.isSafeInteger(page.total) ||
          page.total < 0 ||
          page.total > codes.length ||
          (total !== undefined && total !== page.total) ||
          (Array.isArray(page.rejectedColumns) && page.rejectedColumns.length > 0)
        )
          throw new Error("GEA_INCOMPLETE_COLLECTION");
        total = page.total;
        for (const value of page.rows) {
          const row = object(value);
          const skuCode = text(row.material_code);
          const skuName = text(row.material_name);
          const productCategName = text(row.product_categ_name);
          const price = row.price === null ? null : text(row.price);
          if (
            !requested.has(skuCode) ||
            quotes.has(skuCode) ||
            !skuName.trim() ||
            !productCategName.trim() ||
            (price !== null && (!/^\d{1,14}(?:\.\d{1,4})?$/.test(price) || Number(price) <= 0))
          )
            throw new Error("GEA_INVALID_SKU_PRICE");
          quotes.set(skuCode, { skuCode, skuName, productCategName, price });
        }
        if (quotes.size === total) return [...quotes.values()];
        if (!page.rows.length || quotes.size > total) throw new Error("GEA_INCOMPLETE_COLLECTION");
      }
    }
    if (kind === "skuReview") {
      if (options.forModel) throw new Error("INVALID_QUERY");
      const active = AbortSignal.any([signal, this.epoch.signal]);
      active.throwIfAborted();
      const planId = text(query.planId);
      const versionId = text(query.versionId);
      const key = options.detailLoad && salesPlanDetailKey(options.detailLoad, planId, versionId);
      const handoff = key && this.salesPlanDetailHandoffs.get(key);
      if (key) this.salesPlanDetailHandoffs.delete(key);
      const reusable = handoff && handoff.expiresAt > Date.now() ? handoff.detail : undefined;
      return readSalesPlanSkuReview(
        { planId, versionId },
        async (planId, current) =>
          reusable
            ? this.capture.reuse(reusable)
            : this.readWorkbenchQuery({ kind: "detail", query: { planId } }, current, {
                deferMaterialNames: true,
              }),
        (input, current) =>
          this.pluginSql({ ...input, consumerCode: this.config.analysisAgentCode }, current),
        salesPlan.salesPlanPeriodMonthForPlanId,
        active,
        reusable ? undefined : (skus, current) => this.fillMaterialNames(skus, current),
      );
    }
    if (kind === "aggregate")
      return aggregateSalesPlans(
        (input, active) => this.readWorkbenchQuery(input, active),
        query,
        signal,
      );
    const id = (key: string) => encodeURIComponent(text(query[key]));
    const paths: Record<string, () => string> = {
      list: () => "/sales-plan/plans",
      detail: () => "/sales-plan/plans/" + id("planId"),
      versions: () => "/sales-plan/plans/" + id("planId") + "/versions",
      logs: () => "/sales-plan/plans/" + id("planId") + "/logs",
      versionSkus: () => "/sales-plan/plans/versions/" + id("versionId") + "/skus",
      compare: () => "/sales-plan/plans/" + id("planId") + "/compare",
    };
    if (kind === "compare") {
      text(query.fromVersionId);
      text(query.toVersionId);
    }

    const paged = kind === "periods" || kind === "list";
    const current = paged ? integer(query.pageNo ?? 1, 1) : 1;
    const size = paged
      ? integer(
          query.pageSize ??
            (kind === "periods" ? this.config.periodPageSize : this.config.pageSize),
          1,
          1000,
        )
      : 1;
    const params = new URLSearchParams();
    if (paged) {
      params.set("pageNo", String(current));
      params.set("pageSize", String(size));
    }
    for (const [key, value] of Object.entries(query)) {
      if (value == null || value === "" || key === "planId" || key === "versionId") continue;
      if (kind === "versionSkus" && ["pageNo", "pageSize", "offset"].includes(key)) continue;
      if (key === "pageNo" || key === "pageSize")
        params.set(
          key,
          String(integer(value, 1, key === "pageSize" ? 1000 : Number.MAX_SAFE_INTEGER)),
        );
      else if (key === "status" && kind !== "periods") params.set(key, String(integer(value, 0)));
      else if (key === "versionIds" || key === "statuses") params.set(key, String(value));
      else
        params.set(
          salesPlanWireKey(key),
          salesPlanQueryValue(key, key === "dealerCode" ? value : text(value)),
        );
    }
    const active = AbortSignal.any([signal, this.epoch.signal]);
    const result = await this.gatewayRequests.read(
      paths[kind]() + (params.size ? "?" + params : ""),
      this.authenticated(),
      active,
      true,
      kind,
    );

    const records = (value: unknown): Record<string, unknown>[] => {
      if (Array.isArray(value)) return value.map(object);
      const page = object(value);
      if (!Array.isArray(page.records)) throw new Error("GEA_INVALID_COLLECTION");
      if (
        (page.total != null && integer(page.total, page.records.length) > page.records.length) ||
        (page.pages != null && integer(page.pages, 0) > 1) ||
        (page.current != null && integer(page.current, 1) > 1)
      )
        throw new Error("GEA_INCOMPLETE_COLLECTION");
      return page.records.map(object);
    };
    if (paged) {
      active.throwIfAborted();
      const page = object(result);
      if (!Array.isArray(page.records)) throw new Error("GEA_INVALID_COLLECTION");
      const total = integer(page.total, page.records.length);
      const pageSize = integer(page.size ?? size, 1);
      const planRows = page.records.map(object);
      if (
        kind === "list" &&
        query.periodId != null &&
        query.periodId !== "" &&
        planRows.some(
          (row) =>
            (typeof row.periodId !== "string" && typeof row.periodId !== "number") ||
            String(row.periodId) !== query.periodId,
        )
      )
        throw new Error("GEA_PLAN_PERIOD_MISMATCH");
      const orderType =
        kind === "list" && (query.orderType === "M" || query.orderType === "Z")
          ? query.orderType
          : undefined;
      const planPage = {
        ...page,
        ...(orderType && Array.isArray(page.groupMetrics)
          ? {
              groupMetrics: page.groupMetrics.map((value) => {
                const metric = { ...object(value) };
                for (const field of ["shipQty", "shipAmount", "amountProgress", "shipmentError"])
                  if (orderType === "Z" || metric[field] == null) delete metric[field];
                return metric;
              }),
            }
          : {}),
        records: planRows,
        total,
        size: pageSize,
        current: integer(page.current ?? current, 1),
        pages: integer(page.pages ?? Math.ceil(total / pageSize), 0),
      };
      if (!orderType || options.reportList) return planPage;
      if (options.onPlanPage && query.summaryOnly !== "true") {
        const records = planRows.map((row) =>
          orderType === "M" && row.shipQty != null && row.shipAmount != null
            ? row
            : {
                ...row,
                shipQty: null,
                shipAmount: null,
                amountProgress: null,
                shipmentError: null,
                shipmentPending: true,
              },
        );
        if (records.some((row) => row.shipmentPending))
          options.onPlanPage({ ...planPage, records });
      }
      return {
        ...planPage,
        records: await this.salesPlanShipments(planRows, active, orderType),
      };
    }
    if (kind === "detail") {
      const detail = object(result);
      const currentVersion = object(detail.currentVersion);
      const skus = records(detail.skus),
        versions = records(detail.versions),
        logs = records(detail.logs);
      const versionId = text(currentVersion.id);
      const versionIds = new Set([versionId, ...versions.map((version) => text(version.id))]);
      if (
        currentVersion.planId !== query.planId ||
        versions.some((version) => version.planId !== query.planId) ||
        skus.some((sku) => sku.versionId !== versionId) ||
        logs.some((log) => log.planId !== query.planId || !versionIds.has(text(log.versionId)))
      )
        throw new Error("GEA_IDENTITY_MISMATCH");
      if (!options.deferMaterialNames) await this.fillMaterialNames(skus, signal);
      if (options.forModel) {
        const budget = Math.max(4096, Math.floor(this.config.inputByteBudget / 2));
        const cappedSkus = capRows(
          skus.map((sku) => project(sku, skuFields)),
          Math.floor(budget * 0.6),
        );
        const cappedVersions = capRows(
          versions.map((version) => project(version, versionFields)),
          Math.floor(budget * 0.2),
        );
        const cappedLogs = capRows(logs, Math.floor(budget * 0.2));
        return {
          planId: text(detail.planId ?? query.planId),
          currentVersion: project(currentVersion, versionFields),
          skus: cappedSkus.rows,
          skuCoverage: cappedSkus.omitted === 0 ? "complete" : "partial",
          ...(cappedSkus.omitted === 0
            ? {}
            : {
                skuOmitted: cappedSkus.omitted,
                skuHint:
                  "其余明细用 kind=versionSkus（传 currentVersion.id 作为 versionId）分页读取",
              }),
          versions: cappedVersions.rows,
          ...(cappedVersions.omitted === 0 ? {} : { versionsOmitted: cappedVersions.omitted }),
          logs: cappedLogs.rows,
          ...(cappedLogs.omitted === 0 ? {} : { logsOmitted: cappedLogs.omitted }),
        };
      }

      const rest = { ...detail };
      delete rest.workflowApproval;
      delete rest.workflow_approval;
      return { ...rest, currentVersion, skus, versions, logs };
    }
    const values = records(result);
    if (
      (kind === "versions" || kind === "logs") &&
      values.some((row) => row.planId !== query.planId)
    )
      throw new Error("GEA_IDENTITY_MISMATCH");
    if (kind === "versionSkus" && values.some((row) => row.versionId !== query.versionId))
      throw new Error("GEA_IDENTITY_MISMATCH");
    if (kind === "versionSkus" && !options.deferMaterialNames)
      await this.fillMaterialNames(values, signal);
    if (
      kind === "compare" &&
      values.some((row) => {
        const before = row.before == null ? undefined : object(row.before);
        const after = row.after == null ? undefined : object(row.after);
        return (
          (before &&
            (before.versionId !== query.fromVersionId || before.skuCode !== row.skuCode)) ||
          (after && (after.versionId !== query.toVersionId || after.skuCode !== row.skuCode))
        );
      })
    )
      throw new Error("GEA_IDENTITY_MISMATCH");
    return values;
  }

  async prepareWorkbench(payload: Record<string, unknown>, signal: AbortSignal): Promise<Preview> {
    this.assertModelAllowed();
    this.assertExecutionAllowed(this.config.analysisAgentCode);
    this.clearQuery();
    keys(payload, ["planIds", "scope"]);
    const scope = payload.scope === undefined ? "details" : payload.scope;
    if (scope !== "summary" && scope !== "details") throw new Error("INVALID_SELECTION");
    if (
      !Array.isArray(payload.planIds) ||
      payload.planIds.length < 1 ||
      payload.planIds.length > 100
    )
      throw new Error("INVALID_SELECTION");
    const ids = payload.planIds.map(text);
    if (new Set(ids).size !== ids.length) throw new Error("INVALID_SELECTION");
    const active = AbortSignal.any([signal, this.epoch.signal, this.queryEpoch.signal]);
    const records: unknown[] = [];
    const summaryFields = ["id", ...planFields, "effective", "createdAt"];

    for (const planId of ids) {
      const detail = object(
        await this.readWorkbenchQuery({ kind: "detail", query: { planId } }, active),
      );
      if (scope === "summary") {
        const currentVersion = project(detail.currentVersion, summaryFields);
        const skus = detail.skus as Record<string, unknown>[];
        records.push({
          planId,
          detail: { currentVersion },
          derivedTotals: {
            quantity: skuTotal(skus, "qty"),
            amount: skuTotal(skus, "amt"),
          },
          missingFields: summaryFields.filter((key) => currentVersion[key] == null),
        });
      } else records.push({ planId, detail });
    }
    active.throwIfAborted();
    const snapshot = {
      format: "gea-workbench-readonly-v1",
      source: "GEA_LIVE_READONLY",
      runId: this.runId,
      fetchedAt: new Date().toISOString(),
      sourceUrl: this.base + "/sales-plan/plans",
      scope,
      coverage:
        scope === "summary" ? "selected-plans-current-summary" : "selected-plans-current-detail",
      records,
      missing:
        scope === "summary"
          ? [
              "unselected-plans",
              "external-history",
              "sku-details-not-in-summary",
              "historical-versions-not-in-summary",
              "approval-logs-not-in-summary",
              "action-context-not-in-summary",
              "additional-version-fields-not-in-summary",
            ]
          : ["unselected-plans", "external-history", "unfetched-sku-details"],
    };
    return this.recordPreview(snapshot);
  }

  private recordPreview(snapshot: object): Preview {
    const json = JSON.stringify(snapshot, null, 2);
    const snapshotHash = createHash("sha256").update(json).digest("hex");
    const prompt = businessBrief(snapshot);

    const bytes = Buffer.byteLength(json);
    const limitBytes = Math.min(this.config.maxSnapshotBytes, this.config.inputByteBudget);
    if (bytes > limitBytes) throw new Error("SNAPSHOT_TOO_LARGE");
    this.preview = {
      previewId: brandString<PreviewId>(randomUUID()),
      snapshotHash,
      bytes,
      limitBytes,
      snapshot,
      prompt,
    };
    return this.preview;
  }

  async archivePreview(sessionId: string, preview: Preview): Promise<void> {
    if (!/^session-[a-zA-Z0-9-]+$/.test(sessionId)) throw new Error("INVALID_SESSION");
    const dir = resolve(this.config.runtimeDir, "analysis-snapshots");
    const file = resolve(dir, sessionId + ".json");
    const temp = resolve(dir, sessionId + "." + randomUUID() + ".tmp");
    await mkdir(dir, { recursive: true, mode: 0o700 });
    await writeFile(
      temp,
      JSON.stringify(
        {
          schema: 1,
          sessionId,
          snapshotHash: preview.snapshotHash,
          snapshot: preview.snapshot,
        },
        null,
        2,
      ) + "\n",
      { mode: 0o600 },
    );
    await rename(temp, file);
  }

  admissionSignal(caller: AbortSignal): AbortSignal {
    return AbortSignal.any([caller, this.epoch.signal, this.queryEpoch.signal]);
  }

  prepared(id: unknown): Preview {
    this.authenticated();
    if (!this.preview || this.preview.previewId !== id) throw new Error("STALE_PREVIEW");
    return this.preview;
  }
}
