import type { Context } from "@deepseek-ai/cordis";
import type { HtmlPackage } from "@cleverc2200/dsh-agent-workbench";
import { readFile, realpath } from "node:fs/promises";
import { resolve, sep } from "node:path";
import { z } from "zod";
import type { Business } from "./business.ts";
import { assertBusinessResourceAvailable } from "./business-identity.ts";
import { configuredSqlConfigMaxBytes, readConfiguredHtmlQuery } from "./configured-html-query.ts";

const scope = z.strictObject({
  section: z.enum([
    "warehouses",
    "branch-stock",
    "stock-plan",
    "warehouse-outbound",
    "operations",
    "prior-operations",
    "orders",
    "current-orders",
    "plan",
    "replenishment",
    "urgent-overview",
    "stock-overview",
    "age",
    "month-order-lines",
    "current-lines",
    "month-shortage",
    "month-shortage-sku",
    "age-batches",
    "turnover-categories",
  ]),
  asOf: z.string().date(),
  warehouse: z
    .string()
    .regex(/^[A-Za-z0-9-]{1,24}$/)
    .optional(),
  cycleDays: z.union([z.literal(7), z.literal(14), z.literal(30)]).default(7),
  page: z.number().int().min(1).max(10000).default(1),
  pageSize: z.union([z.literal(10), z.literal(20), z.literal(50)]).default(10),
  search: z.string().trim().max(80).default(""),
  filter: z.enum(["", "aging", "overstock", "current-shortage", "shortage"]).default(""),
  ageBand: z.enum(["60-90", "90+", "60-90,90+"]).optional(),
  ageRisk: z.enum(["预警", "滞库", "正常", "货龄待核实", "无库存"]).optional(),
  category: z.string().trim().min(1).max(80).optional(),
  neededOnly: z.boolean().optional(),
  businessOnly: z.boolean().optional(),
  orderNo: z.string().min(1).max(100).optional(),
  customerCode: z.string().min(1).max(100).optional(),
  freshAfter: z.number().int().nonnegative().optional(),
});

export function createSalesPlanDashboardRead(
  ctx: Context,
  business: Business,
  packages: readonly HtmlPackage[],
) {
  const resource = packages.find((item) => item.manifest.id === "inventory-fc");
  const consumer = "branch-inventory";
  let loadedConfig: Promise<unknown> | undefined;
  return async (payload: unknown, callerSignal: AbortSignal) => {
    const signal = AbortSignal.any([callerSignal, business.identitySignal()]);
    const parsed = scope.safeParse(payload);
    if (!parsed.success) throw Error("销售计划查询参数无效");
    const { freshAfter, ...input } = parsed.data;
    if (
      (input.section !== "age" && (input.ageBand || input.ageRisk || input.category)) ||
      (input.section !== "replenishment" &&
        (input.neededOnly !== undefined || input.businessOnly !== undefined)) ||
      (!input.warehouse && input.section !== "warehouses") ||
      (input.section === "current-lines" && (!input.orderNo || !input.customerCode)) ||
      (input.section === "age-batches" && !input.orderNo) ||
      (freshAfter !== undefined && freshAfter > Date.now() + 1000)
    )
      throw Error("请先选择有效的分仓及查询范围");
    business.assertExecutionAllowed(consumer);
    await assertBusinessResourceAvailable(ctx, "gea-html-inventory-fc", signal);
    if (
      !resource ||
      resource.manifest.sqlConfig !== "sql.config.json" ||
      resource.manifest.gea?.consumerCode !== consumer
    )
      throw Error("分仓数据资源未安装");
    if (!loadedConfig) {
      loadedConfig = (async () => {
        const root = await realpath(resource.directory);
        const path = await realpath(resolve(root, "sql.config.json"));
        if (!path.startsWith(root + sep)) throw Error("分仓数据配置路径无效");
        const raw = await readFile(path, "utf8");
        if (Buffer.byteLength(raw) > configuredSqlConfigMaxBytes(resource.manifest.id))
          throw Error("分仓数据配置超出大小限制");
        return JSON.parse(raw);
      })().catch((error: unknown) => {
        loadedConfig = undefined;
        throw error;
      });
    }
    const facts = await import("@cleverc2200/dsh-agent-workbench/configured-facts");
    if (!("readSalesPlanDashboard" in facts) || typeof facts.readSalesPlanDashboard !== "function")
      throw Error("请更新 Workbench 后重试");
    const value = await facts.readSalesPlanDashboard(
      await loadedConfig,
      { ...input, warehouse: input.warehouse ?? "" },
      {
        signal,
        freshAfter,
        execute: (
          _: unknown,
          call: {
            queryId: string;
            values: Record<string, unknown>;
            signal?: AbortSignal;
          },
        ) =>
          readConfiguredHtmlQuery(
            resource,
            { queryId: call.queryId, parameters: call.values, freshAfter },
            business,
            AbortSignal.any([signal, ...(call.signal ? [call.signal] : [])]),
            consumer,
            true,
          ),
      },
    );
    await assertBusinessResourceAvailable(ctx, "gea-html-inventory-fc", signal);
    signal.throwIfAborted();
    return value;
  };
}
