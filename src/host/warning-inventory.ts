import { randomUUID } from "node:crypto";
import { z } from "zod";
import type { GatewayMcpClient } from "./gateway-mcp-client.ts";

const bases = ["华东", "华南", "郑州", "遂平", "西南"];
const prefix = "agents_scm_inventory_sku_data_d.";
const member = (name: string) => "inventory_sku_data_qa." + name;
const number = z.number().finite().nullable();
const fact = z.object({
  [prefix + "belong_base"]: z.string(),
  [prefix + "stat_date"]: z.string(),
  [prefix + "base_overaged_qty_total"]: number,
  [prefix + "base_overaged_inventory_share"]: number,
  [prefix + "live_qty_total"]: number,
});

export async function inventorySnapshot(
  client: Pick<GatewayMcpClient, "call">,
  signal: AbortSignal,
) {
  const today = new Intl.DateTimeFormat("sv-SE", { timeZone: "Asia/Shanghai" }).format(new Date());
  const date = new Date(Date.parse(today) - 86400000).toISOString().slice(0, 10);
  const queryRef = randomUUID();
  const query = {
    measures: ["base_overaged_inventory_share", "base_overaged_qty_total", "live_qty_total"].map(
      member,
    ),
    dimensions: [member("belong_base")],
    timezone: "UTC",
    filters: [
      { member: member("month_date"), operator: "equals", values: [date.replaceAll("-", "")] },
      {
        or: [
          { member: member("warehouse_classify"), operator: "equals", values: ["01", "02"] },
          { member: member("warehouseid"), operator: "equals", values: ["A170"] },
        ],
      },
      { member: member("belong_base"), operator: "equals", values: bases },
      { member: member("material_name"), operator: "notContains", values: ["C"] },
    ],
    limit: 100,
    total: true,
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
  const partial =
    page?.dataStatus === "partial" &&
    Array.isArray(page.warnings) &&
    page.warnings.length > 0 &&
    page.warnings.every((w: { code: string }) => w.code === "METRIC_VALUE_UNAVAILABLE");
  if (
    response.datasets?.length !== 1 ||
    (!partial && page?.dataStatus !== "ok") ||
    page.truncated ||
    page.hasMorePages !== false ||
    page.offset !== 0 ||
    !Array.isArray(page.rows) ||
    !page.rows.length ||
    page.rows.length > bases.length ||
    page.rows.length !== page.rowCount ||
    page.rowCount !== page.totalRowCount
  ) {
    throw Error(date + " 基地库存快照无数据或结果不完整");
  }
  const seen = new Set<string>();
  const rows = page.rows.map((raw: unknown) => {
    const parsed = fact.safeParse(raw);
    if (!parsed.success) throw Error("库存快照字段不完整或无返回权限");
    const row = parsed.data;
    const base = row[prefix + "belong_base"];
    if (
      typeof base !== "string" ||
      !bases.includes(base) ||
      seen.has(base) ||
      row[prefix + "stat_date"] !== date + "T00:00:00.000"
    )
      throw Error("库存快照日期或基地异常");
    seen.add(base);
    return {
      base,
      qty: row[prefix + "base_overaged_qty_total"],
      total: row[prefix + "live_qty_total"],
      share: row[prefix + "base_overaged_inventory_share"],
    };
  });
  if (partial && !rows.some((r: Record<string, unknown>) => Object.values(r).includes(null)))
    throw Error("库存快照存在未核实的缺值");
  return { date, queryRef, rows };
}
