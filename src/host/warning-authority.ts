import { measureRoles, roleSelection, sourceRequirements } from "./role-measure.ts";
import { inventorySnapshot } from "./warning-inventory.ts";
import { z } from "zod";
import { randomUUID } from "node:crypto";
import type { GatewayMcpClient } from "./gateway-mcp-client.ts";

const dimensions = {
  基地: "base_name",
  品类: "category_name",
  大区: "region_name",
  省区: "province_name",
} as const;
const sources = {
  作废率: "cancellation",
  改单率: "amendment",
  订单满足率: "fulfillment",
  "订单满足率（订单工作台）": "fulfillment",
  准交率: "ontime",
} as const;
const common = {
  operator: z.string().min(1),
  recipient: z.string().regex(/^[a-zA-Z0-9_.@-]{1,100}$/),
  name: z.string().trim().min(1).max(100),
};
const request = z.discriminatedUnion("operation", [
  z.object({ operation: z.literal("warning-inventory-age"), operator: common.operator }).strict(),
  z
    .object({
      ...common,
      operation: z.literal("warning-access"),
      items: z.array(roleSelection).min(1).max(163).optional(),
      withOrders: z.literal(true).optional(),
    })
    .strict(),
  z
    .object({
      ...common,
      operation: z.literal("warning-role-batch"),
      items: z.array(roleSelection).min(1).max(163),
      date: z.iso.date(),
    })
    .strict(),
  z
    .object({
      ...common,
      operation: z.literal("warning-measure"),
      metric: z.enum(Object.keys(sources) as [keyof typeof sources, ...(keyof typeof sources)[]]),
      dimensions: z
        .array(
          z.enum(
            Object.keys(dimensions) as [keyof typeof dimensions, ...(keyof typeof dimensions)[]],
          ),
        )
        .min(1)
        .max(2),
      date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
    })
    .strict(),
]);
const record = z.record(z.string(), z.unknown());
const data = z.object({
  userId: z.string(),
  username: z.string(),
  userMissing: z.literal(false),
  identityConsistent: z.literal(true),
  state: z.literal("ACTIVE"),
  authorizationVersion: z.union([z.string(), z.number()]),
  employmentVersion: z.union([z.string(), z.number()]),
  capabilities: z.array(z.object({ capabilityCode: z.string(), decision: z.string() })),
  dataResources: z.object({
    pageNo: z.number(),
    pageSize: z.number(),
    total: z.number().int().nonnegative(),
    records: z.array(record),
  }),
});
type User = z.infer<typeof data>;
type Identity = { id: string; username: string; tenantId?: string; token: string };
type RequestOptions = {
  auth: Identity;
  base: string;
  signal: AbortSignal;
  fetcher: typeof fetch;
  client: () => Promise<Pick<GatewayMcpClient, "call">>;
  cube: string;
  sql?: (query: Record<string, unknown>) => Promise<unknown>;
};
const fail = (message: string): never => {
  throw Error(message);
};
const publicCatalogTables = new Set(["agents_inv_order_summary_day", "agents_dim_product_list_mi"]);
function canRead(resource: Record<string, unknown>, table: string, required: Set<string>) {
  const parsed = z
    .object({
      resourceType: z.literal("TABLE"),
      physicalName: z.literal(table),
      uncontrolled: publicCatalogTables.has(table) ? z.boolean() : z.literal(false),
      effective: z.object({
        actions: z.object({
          QUERY: z.object({
            allowed: z.literal(true),
            rowFilter: z.object({ schemaVersion: z.literal(1), mode: z.literal("ALL") }).strict(),
            returnFields: z.array(z.string()),
          }),
        }),
        queryFieldExceptions: z.unknown(),
      }),
    })
    .safeParse(resource);
  if (!parsed.success) return false;
  const { actions, queryFieldExceptions } = parsed.data.effective;
  if (queryFieldExceptions && Object.keys(queryFieldExceptions).length) return false;
  return [...required].every((k) => actions.QUERY.returnFields.includes(k));
}
const orderFields = new Set([
  "metric_code",
  "record_type",
  "calculation_scope",
  "stat_time",
  "data_cutoff_time",
  "numerator",
  "denominator",
  "pending_count",
  "base_denominator",
  "region_name",
  "province_name",
  "base_name",
  "category_name",
  "rule_version",
  "judgement_state",
  "order_no",
  "record_key",
  "calc_extra_json",
]);
export function canReadWarningOrders(resource: Record<string, unknown>) {
  return canRead(resource, "order_kpi_result_v1", orderFields);
}
export async function warningAuthority(input: unknown, opts: RequestOptions) {
  const req = request.parse(input);
  const { auth, base, signal, fetcher, cube } = opts;
  if (!auth.id || String(auth.id) !== req.operator || !auth.tenantId || !cube)
    throw Error("预警操作身份不一致");
  if (req.operation === "warning-inventory-age")
    return inventorySnapshot(await opts.client(), signal);
  const items = req.operation === "warning-measure" ? undefined : req.items;
  const required = sourceRequirements(items ?? []);
  if (!items || (req.operation === "warning-access" && req.withOrders))
    required.set(
      "order_kpi_result_v1",
      new Set([...(required.get("order_kpi_result_v1") ?? []), ...orderFields]),
    );
  const verified = new Map<string, Set<string>>();
  async function read(path: string, body?: Record<string, unknown>) {
    signal.throwIfAborted();
    const res = await fetcher(base + path, {
      method: body ? "POST" : "GET",
      headers: {
        "X-Access-Token": auth.token,
        "X-Tenant-Id": String(auth.tenantId),
        "Content-Type": "application/json",
      },
      body: body ? JSON.stringify(body) : undefined,
      redirect: "error",
      signal,
    });
    if (!res.ok) throw Error("GEA 预警授权核验不可用");
    const envelope = await res.json();
    signal.throwIfAborted();
    if (envelope.success !== true) throw Error("当前账号不能核验接收人数据权限");
    return envelope.result;
  }
  const people = await read(
    "/sys/user/queryUserComponentData?" +
      new URLSearchParams({ username: req.recipient, pageNo: "1", pageSize: "20" }),
  );
  const matches = z
    .array(record)
    .parse(people.records)
    .filter(
      (v) => v.username === req.recipient && v.realname === req.name && String(v.status) === "1",
    );
  if (matches.length !== 1 || !matches[0].id) throw Error("预警接收人身份已变化");
  const ids = new Map([[req.operator, auth.username]]);
  const target = String(matches[0].id);
  if ((target === req.operator) !== (req.recipient === auth.username))
    throw Error("GEA 身份核验不一致");
  ids.set(target, req.recipient);
  const versions = new Map<string, string>();
  const complete = new Set<string>();
  const checked = new Map<string, Set<unknown>>();
  for (let pageNo = 1; pageNo <= 100 && complete.size < ids.size; pageNo++) {
    const result = await read("/aidata/user-authorization/effective-preview", {
      userIds: [...ids.keys()],
      includeIneffective: false,
      pageNo,
      pageSize: 50,
    });
    if (result?.runtimeMode !== "UNIFIED") throw Error("GEA 统一授权状态无法核实");
    const parsed = z.array(data).safeParse(result.users);
    if (!parsed.success) return { allowed: false };
    const users: User[] = parsed.data;
    if (users.length !== ids.size || new Set(users.map((u) => u.userId)).size !== ids.size)
      throw Error("GEA 人员授权结果不完整");
    for (const user of users) {
      const { userId, username, dataResources: page } = user;
      if (ids.get(userId) !== username) throw Error("GEA 接收人身份不匹配");
      const version = JSON.stringify([
        user.authorizationVersion,
        user.employmentVersion,
        page.total,
      ]);
      if (versions.has(userId) && versions.get(userId) !== version) throw Error("GEA 授权发生变化");
      versions.set(userId, version);
      for (const code of ["AGENT:aps", "MCP:" + cube]) {
        const caps = user.capabilities.filter((c) => c.capabilityCode === code);
        if (code === "AGENT:aps" && userId !== req.operator && caps.length === 0) continue;
        if (caps.length !== 1 || caps[0].decision !== "ALLOW") return { allowed: false };
      }
      if (complete.has(userId)) continue;
      const seen = checked.get(userId) ?? new Set();
      checked.set(userId, seen);
      if (
        page.pageNo !== pageNo ||
        page.pageSize !== 50 ||
        page.records.length !== Math.min(50, page.total - seen.size)
      )
        throw Error("GEA 授权分页不完整");
      for (const resource of page.records) {
        if (!resource.resourceCode || seen.has(resource.resourceCode))
          throw Error("GEA 授权资源重复");
        seen.add(resource.resourceCode);
        const table = resource.physicalName;
        if (typeof table !== "string" || !required.has(table)) continue;
        const granted = verified.get(userId) ?? new Set<string>();
        if (granted.has(table) || !canRead(resource, table, required.get(table)!))
          return { allowed: false };
        granted.add(table);
        verified.set(userId, granted);
        if (!items && granted.size === required.size) complete.add(userId);
      }
      if (seen.size === page.total) {
        if (verified.get(userId)?.size !== required.size) return { allowed: false };
        complete.add(userId);
      }
    }
  }
  signal.throwIfAborted();
  if (complete.size !== ids.size) return { allowed: false };
  if (req.operation === "warning-access") return { allowed: true };
  const today = new Intl.DateTimeFormat("sv-SE", { timeZone: "Asia/Shanghai" }).format(new Date());
  if (req.operation === "warning-role-batch") {
    if (today !== req.date) throw Error("预警执行日期不匹配");
    return measureRoles(req.items, {
      date: today,
      client: await opts.client(),
      sql: opts.sql,
      signal,
    });
  }
  if (today !== req.date) throw Error("预警执行日期不匹配");
  const code = sources[req.metric];
  const scope = req.dimensions.join("*");
  const supported =
    code === "ontime"
      ? ["基地", "大区", "省区"]
      : ["品类", "基地", "品类*基地", ...(code === "fulfillment" ? [] : ["大区", "省区"])];
  if (!supported.includes(scope)) throw Error("指标不支持此维度");
  if (req.date.endsWith("-01"))
    return {
      allowed: true,
      complete: false,
      code,
      scope,
      queryRef: randomUUID(),
      reason: "本月暂无已截止的完整业务日",
    };
  const member = (s: string) => "workbench_" + code + "_qa." + s;
  const by = req.dimensions.map((d) => dimensions[d]);
  const start = today.slice(0, 8) + "01",
    end = new Date(Date.parse(today) - 86400000).toISOString().slice(0, 10);
  const client = await opts.client();
  const queryRef = randomUUID();
  const rows: unknown[] = [];
  let count: number | undefined, generation: string | undefined;
  for (let offset = 0; offset < 2000; offset += 100) {
    const query = {
      measures: ["numerator_final", "denominator_final", "pending_final", "value_final"].map(
        member,
      ),
      dimensions: ["metric_result", ...by].map(member),
      timeDimensions: [{ dimension: member("stat_time"), dateRange: [start, end] }],
      timezone: "Asia/Shanghai",
      limit: 100,
      offset,
      total: true,
      order: by.map((k) => [member(k), "asc"]),
    };
    const response = JSON.parse(
      await client.call(
        "query_business_data",
        {
          action: "query",
          response_mode: "inline_complete",
          queries: [{ name: "warning_" + queryRef.replaceAll("-", ""), query }],
        },
        signal,
      ),
    );
    signal.throwIfAborted();
    const page = response.datasets?.[0];
    const partial = page?.dataStatus === "partial";
    const gapsOnly =
      partial &&
      Array.isArray(page.warnings) &&
      page.warnings.length > 0 &&
      page.warnings.every((w: { code?: string }) => w?.code === "METRIC_VALUE_UNAVAILABLE");
    let missing = false;
    if (
      response.datasets?.length !== 1 ||
      (!gapsOnly && !["ok", "no_data"].includes(page?.dataStatus)) ||
      page.truncated ||
      !Number.isSafeInteger(page.totalRowCount) ||
      page.totalRowCount < 0 ||
      !Array.isArray(page.rows) ||
      page.rows.length !== page.rowCount ||
      page.rowCount !== Math.min(100, page.totalRowCount - offset) ||
      page.hasMorePages !== page.totalRowCount > offset + page.rowCount ||
      (page.dataStatus === "no_data" && page.totalRowCount !== 0)
    )
      throw Error("预警取数分页不完整");
    count ??= page.totalRowCount;
    if (count !== page.totalRowCount) throw Error("预警取数对象数变化");
    for (const row of page.rows) {
      const read = (field: string) => row["order_kpi_result_v1." + field];
      const v = JSON.parse(read("metric_result"));
      if (
        !v?.dataset_generation ||
        v.period?.start !== start ||
        v.period?.endExclusive !== today ||
        v.metricCode !== code ||
        v.unit !== "%"
      )
        throw Error("预警取数指标或统计期不一致");
      generation ??= v.dataset_generation;
      if (generation !== v.dataset_generation) throw Error("预警汇总版本变化");
      for (const key of ["numerator", "denominator", "pending", "value"]) {
        if (
          !Object.hasOwn(v, key) ||
          read(key + "_final") === undefined ||
          (v[key] === null
            ? read(key + "_final") !== null
            : !Number.isFinite(v[key]) ||
              read(key + "_final") == null ||
              Math.abs(Number(read(key + "_final")) - v[key]) > 1e-10 ||
              !Number.isFinite(Number(read(key + "_final"))))
        )
          fail("预警分项取数与指标值不符");
      }
      if (v.value === null) {
        if (typeof v.missingReason !== "string" || !v.missingReason.trim())
          throw Error("空值缺少原因");
        missing = true;
      }
      rows.push({
        labels: by.map(read),
        value: v.value,
        pending: v.pending,
        provisional: v.provisional,
        reason: v.missingReason,
        unit: v.unit,
        target: v.target,
        denominator: v.denominator,
      });
    }
    if (partial && !missing) throw Error("预警返回不完整且未标明缺数对象");
    if (rows.length === count)
      return { allowed: true, rows, queryRef, generation, complete: true, code, start, end };
  }
  throw Error("预警取数超过分页上限");
}
