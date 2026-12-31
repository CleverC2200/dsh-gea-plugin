import { randomUUID } from "node:crypto";
import type { GatewayMcpClient } from "./gateway-mcp-client.ts";

export type RoleFact = {
  labels: string[];
  value: number | null;
  reason?: string;
  total?: number;
  change?: number;
  idleDays?: number;
  coverageNote?: string;
};
export type RoleContext = {
  sql?: (query: Record<string, unknown>) => Promise<unknown>;
  cache?: Map<string, Promise<Record<string, unknown>[]>>;
  client: Pick<GatewayMcpClient, "call">;
  signal: AbortSignal;
  date: string;
  dimensions: string[];
  scope: string;
  metric: string;
  row: number;
};
export type RoleSource = {
  row: number;
  scopes: string[];
  resources: Record<string, string[]> | ((scope: string) => Record<string, string[]>);
  measure: (ctx: RoleContext) => Promise<{ start: string; end: string; rows: RoleFact[] }>;
};

export function cubeRows(ctx: RoleContext, query: Record<string, unknown>) {
  const key = JSON.stringify(query);
  const cached = ctx.cache?.get(key);
  if (cached) return cached;
  const pending = readPages(ctx, query);
  ctx.cache?.set(key, pending);
  return pending;
}
async function readPages({ client, signal }: RoleContext, query: Record<string, unknown>) {
  const rows: Record<string, unknown>[] = [];
  const limit = 500;
  let count: number | undefined;
  for (let offset = 0; offset < 50000; offset += limit) {
    signal.throwIfAborted();
    const response = JSON.parse(
      await client.call(
        "query_business_data",
        {
          action: "query",
          response_mode: "inline_complete",
          queries: [
            {
              name: "warning_" + randomUUID().replaceAll("-", ""),
              query: { ...query, limit, offset, total: true },
            },
          ],
        },
        signal,
      ),
    );
    signal.throwIfAborted();
    const page = response?.datasets?.[0];
    if (
      page?.rejectedColumns?.length ||
      response?.rejectedColumns?.length ||
      /AUTH|DENIED|ACCESS|FORBIDDEN|PERMISSION|LOGIN|NOT_PUBLISHED|NO_RETURN/i.test(
        [
          response?.errorCode,
          response?.failure?.reasonCode,
          page?.failure?.reasonCode,
          page?.errorCode,
        ].join(" "),
      )
    )
      throw Error("角色预警取数未获授权");
    const gapsOnly =
      page?.dataStatus === "partial" &&
      Array.isArray(page.warnings) &&
      page.warnings.length > 0 &&
      page.warnings.every((item: { code?: string }) => item?.code === "METRIC_VALUE_UNAVAILABLE") &&
      Array.isArray(page.rows) &&
      page.rows.some((r: Record<string, unknown>) => r && Object.values(r).includes(null));
    if (
      !page ||
      response.datasets.length !== 1 ||
      response.failure ||
      response.truncated ||
      (!gapsOnly && !["ok", "no_data"].includes(page.dataStatus)) ||
      (page.truncated !== undefined && page.truncated !== false) ||
      page.offset !== offset ||
      !Number.isSafeInteger(page.totalRowCount) ||
      page.totalRowCount < 0 ||
      page.totalRowCount > 50000 ||
      (page.dataStatus === "no_data" && page.totalRowCount !== 0) ||
      (page.totalRowCount > limit && !Object.keys(query.order ?? {}).length) ||
      !Array.isArray(page.rows) ||
      page.rows.length !== page.rowCount ||
      page.rowCount !== Math.min(limit, page.totalRowCount - offset) ||
      page.hasMorePages !== offset + page.rowCount < page.totalRowCount ||
      page.failure ||
      page.rows.some((r: unknown) => !r || typeof r !== "object" || Array.isArray(r))
    ) {
      throw Error("角色预警取数未完整返回");
    }
    count ??= page.totalRowCount;
    if (count !== page.totalRowCount) throw Error("角色预警取数期间总行数发生变化");
    rows.push(...page.rows);
    if (rows.length === count) return rows;
  }
  throw Error("角色预警超过单次取数上限");
}
