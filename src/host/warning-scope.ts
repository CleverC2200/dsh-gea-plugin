const queries = {
  region:
    "SELECT DISTINCT t.region_code AS region_id, t.region_name AS region_name, t.province_region_code AS province_id, t.province_region_name AS province_name FROM agents_scm_cust_plan_order_analysis_d AS t WHERE t.month = :gea_p1 ORDER BY region_id, province_id, region_name, province_name",
  product:
    "SELECT DISTINCT t.belong_base AS base, t.product_categ_name AS category FROM agents_scm_goods_inventory_turnover_data_m AS t WHERE t.year_month = :gea_p1 ORDER BY base, category",
  branch:
    "SELECT DISTINCT t.warehouseid AS branch_id, t.warehouse_name AS branch_name FROM agents_scm_warehouse_transfer_plan_data_d AS t WHERE t.warehouseid NOT IN ('N436', 'Y204', 'A221', 'A170', 'A540') ORDER BY branch_id, branch_name",
};
export async function warningScopeDirectory(
  kind: unknown,
  execute: (query: Record<string, unknown>) => Promise<unknown>,
  now = new Date(),
) {
  if (kind !== "region" && kind !== "product" && kind !== "branch") throw Error("无效的预警目录");
  const month = new Intl.DateTimeFormat("sv-SE", { timeZone: "Asia/Shanghai" })
    .format(now)
    .slice(0, 7);
  const rows: Record<string, unknown>[] = [];
  for (let offset = 0; offset < 10000; offset += 200) {
    const result = (await execute({
      consumerCode: "aps",
      sql: queries[kind] + " LIMIT :gea_p2 OFFSET :gea_p3",
      parameters: {
        ...(kind === "branch"
          ? {}
          : { gea_p1: kind === "region" ? month.replace("-", "") : month + "-01" }),
        gea_p2: 200,
        gea_p3: offset,
      },
      includeTotal: false,
    })) as Record<string, unknown>;
    if (
      !Array.isArray(result?.rows) ||
      result.failure ||
      result.dataStatus === "partial" ||
      result.truncated ||
      (Array.isArray(result.rejectedColumns) && result.rejectedColumns.length) ||
      result.rows.length > 200 ||
      (result.hasMore && result.rows.length < 200)
    )
      throw Error("组织目录不完整，请核对数据授权");
    rows.push(...result.rows);
    if (result.rows.length < 200) return { rows, month };
  }
  throw Error("组织目录超过读取上限");
}
