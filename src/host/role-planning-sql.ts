export type PlanningSql = {
  sql: string;
  parameters: Record<string, string>;
  resources: Record<string, string[]>;
};

const groups = new Map([
  ["品类", "t.category"],
  ["品类*基地", "t.category, t.base"],
  ["基地", "t.base"],
  ["大区", "t.region"],
  ["省区", "t.province"],
]);
const field = { 品类: "category", 基地: "base", 大区: "region", 省区: "province" } as const;
export function labelFields(scope: string) {
  if (!groups.has(scope)) throw Error("产销预警维度无效");
  return scope.split("*").map((name) => field[name as keyof typeof field]);
}

function aggregate(scope: string, columns: string) {
  const dimensions = labelFields(scope);
  const labels = dimensions.map((key) => "t." + key + " AS " + key).join(", ");
  return `SELECT ${labels}, ${columns} FROM facts AS t
    GROUP BY ${groups.get(scope)} ORDER BY ${dimensions.join(", ")}
    LIMIT :gea_p1001 OFFSET :gea_p1002`;
}

const dictionary = `order_material AS (
  SELECT o.new_material_code AS sku, CASE WHEN COUNT(DISTINCT o.product_categ_name)=1 AND COUNT(NULLIF(o.product_categ_name,''))=COUNT(*) THEN MAX(o.product_categ_name) END AS category
  FROM agents_order_execute_isontime_mi AS o WHERE o.new_material_code IS NOT NULL GROUP BY o.new_material_code
), movement_material AS (
  SELECT m.material_code AS sku, CASE WHEN COUNT(DISTINCT m.product_categ_name)=1 AND COUNT(NULLIF(m.product_categ_name,''))=COUNT(*) THEN MAX(m.product_categ_name) END AS category
  FROM agents_scm_material_in_out_summary_d AS m WHERE m.material_code IS NOT NULL GROUP BY m.material_code
), categories AS (
  SELECT k.sku AS sku, COALESCE(MAX(k.order_type), MAX(k.movement_type)) AS category
  FROM (
    SELECT o.sku AS sku, o.category AS order_type, CAST(NULL AS TEXT) AS movement_type FROM order_material AS o
    UNION ALL
    SELECT m.sku AS sku, CAST(NULL AS TEXT) AS order_type, m.category AS movement_type FROM movement_material AS m
  ) AS k GROUP BY k.sku
)`;

const materialTables = {
  agents_order_execute_isontime_mi: ["new_material_code", "product_categ_name"],
  agents_scm_material_in_out_summary_d: ["material_code", "product_categ_name"],
};
const mesBase = `CASE m.factory_code WHEN '3001' THEN '郑州' WHEN '5001' THEN '遂平'
  WHEN '9001' THEN '遂平' WHEN '6001' THEN '华东' WHEN '7001' THEN '华南' WHEN '8001' THEN '西南' END`;
const ratio = "SUM(t.actual) AS actual, SUM(t.plan_qty) AS plan_qty, SUM(t.invalid) AS invalid";

function mes(scope: string, start: string, today: string): PlanningSql {
  const classify = scope !== "基地";
  return {
    resources: {
      agents_mes_prod_oee_line_result_d: [
        "zdate",
        "factory_code",
        "workcenter",
        "team_code",
        "team_typecode",
        "product_line_code",
        "material_code",
        "order_code",
        "batch_no",
        "plan_qty",
        "actual_qty",
      ],
      ...(classify ? materialTables : {}),
    },
    parameters: { gea_p1: start.replaceAll("-", ""), gea_p2: today.replaceAll("-", "") },
    sql: `WITH ${classify ? dictionary + "," : ""} mes AS (
      SELECT m.zdate AS day_key, ${mesBase} AS base, m.material_code AS sku,
        MAX(m.plan_qty) AS plan_qty, MAX(m.actual_qty) AS actual, COUNT(*) AS copies
      FROM agents_mes_prod_oee_line_result_d AS m
      WHERE m.zdate >= :gea_p1 AND m.zdate < :gea_p2
      GROUP BY m.zdate, m.factory_code, m.workcenter, m.team_code, m.team_typecode,
        m.product_line_code, m.material_code, m.order_code, m.batch_no, ${mesBase}
    ), facts AS (
      SELECT m.base AS base, ${classify ? "c.category AS category," : ""}
        m.day_key AS day_key, m.actual AS actual, m.plan_qty AS plan_qty,
        CASE WHEN m.copies<>1 OR m.actual IS NULL OR m.plan_qty IS NULL OR m.actual<0 OR m.plan_qty<0 OR m.base IS NULL THEN 1 ELSE 0 END AS invalid
      FROM mes AS m ${classify ? "LEFT JOIN categories AS c ON c.sku=m.sku" : ""}
    ) ${aggregate(scope, ratio + ", MAX(t.day_key) AS last_day")}`,
  };
}

function production(scope: string, start: string, end: string): PlanningSql {
  const classify = scope !== "基地";
  return {
    resources: {
      agents_scm_stock_detail_d: [
        "data_month",
        "the_date",
        "belong_base",
        "material_code",
        "channel_name",
        "produce_in_qty",
        "produce_plan_adj",
      ],
      ...(classify ? materialTables : {}),
    },
    parameters: { gea_p1: start, gea_p2: end },
    sql: `WITH ${classify ? dictionary + "," : ""} days AS (
      SELECT NULLIF(TRIM(p.belong_base),'') AS base, p.material_code AS sku, p.channel_name AS channel,
        CAST(p.the_date AS DATE) AS day_key, MAX(p.produce_in_qty) AS inbound,
        MAX(p.produce_plan_adj) AS adjusted, COUNT(*) AS copies
      FROM agents_scm_stock_detail_d AS p
      WHERE p.data_month=CAST(:gea_p1 AS DATE)
        AND CAST(p.the_date AS DATE) BETWEEN CAST(:gea_p1 AS DATE) AND CAST(:gea_p2 AS DATE)
      GROUP BY NULLIF(TRIM(p.belong_base),''), p.material_code, p.channel_name, CAST(p.the_date AS DATE)
    ), channels AS (
      SELECT d.base AS base, d.sku AS sku, SUM(d.inbound) AS actual,
        MAX(CASE WHEN d.day_key=CAST(:gea_p2 AS DATE) THEN d.adjusted END) AS plan_qty,
        MAX(ABS(d.adjusted)) AS any_plan,
        SUM(CASE WHEN d.copies<>1 OR d.inbound IS NULL THEN 1 ELSE 0 END) AS invalid
      FROM days AS d GROUP BY d.base, d.sku, d.channel
    ), facts AS (
      SELECT k.base AS base, ${classify ? "c.category AS category," : ""}
        k.actual AS actual, k.plan_qty AS plan_qty,
        CASE WHEN k.base IS NULL OR k.sku IS NULL OR k.plan_qty<0 OR
            (k.plan_qty IS NULL AND (k.actual<>0 OR k.any_plan>0))
          THEN 1 ELSE k.invalid END AS invalid
      FROM channels AS k ${classify ? "LEFT JOIN categories AS c ON c.sku=k.sku" : ""}
    ) ${aggregate(scope, ratio)}`,
  };
}

function budget(scope: string, start: string, end: string): PlanningSql {
  const classify = scope === "品类";
  const org = "NULLIF(TRIM(b.region_name),''), NULLIF(TRIM(b.province_region_name),'')";
  const label = classify ? "c.category AS category" : "u.region AS region, u.province AS province";
  return {
    resources: {
      agents_scm_cust_plan_order_analysis_d: [
        "month",
        "create_date",
        "region_name",
        "province_region_name",
        "sales_group_code",
        "sales_group_name",
        "cust_code",
        "material_code",
        "simulation_need_mny",
      ],
      agents_scm_cust_deliv_daily_di: [
        "act_ship_date",
        "material_code",
        "region_name",
        "province_region_name",
        "income_excl_tax_local",
      ],
      ...(classify ? materialTables : {}),
    },
    parameters: {
      gea_p1: start.slice(0, 7).replace("-", ""),
      gea_p2: end,
      gea_p3: start.replaceAll("-", ""),
      gea_p4: end.replaceAll("-", ""),
    },
    sql: `WITH ${classify ? dictionary + "," : ""} cut AS (
      SELECT MAX(s.create_date) AS snapshot_date
      FROM agents_scm_cust_plan_order_analysis_d AS s
      WHERE s.month=:gea_p1 AND s.create_date<=:gea_p2 AND REPLACE(SUBSTRING(s.create_date,1,7),'-','')=s.month
    ), budgets AS (
      SELECT NULLIF(TRIM(b.region_name),'') AS region, NULLIF(TRIM(b.province_region_name),'') AS province,
        NULLIF(TRIM(b.material_code),'') AS sku,
        CASE WHEN COUNT(*)=1 AND COUNT(NULLIF(TRIM(b.cust_code),''))=1 AND COUNT(NULLIF(TRIM(b.material_code),''))=1
          THEN COALESCE(MAX(b.simulation_need_mny),0) END AS plan_qty
      FROM agents_scm_cust_plan_order_analysis_d AS b INNER JOIN cut AS d ON b.create_date=d.snapshot_date
      WHERE b.month=:gea_p1
      GROUP BY ${org}, COALESCE(NULLIF(TRIM(b.sales_group_code),''),NULLIF(TRIM(b.sales_group_name),'')),
        NULLIF(TRIM(b.cust_code),''), NULLIF(TRIM(b.material_code),'')
    ), both_sides AS (
      SELECT b.region AS region, b.province AS province, b.sku AS sku, b.plan_qty AS plan_qty,
        CAST(NULL AS DECIMAL(30,8)) AS actual, CASE WHEN b.plan_qty IS NULL THEN 1 ELSE 0 END AS invalid
      FROM budgets AS b
      UNION ALL
      SELECT NULLIF(TRIM(s.region_name),'') AS region, NULLIF(TRIM(s.province_region_name),'') AS province,
        NULLIF(TRIM(s.material_code),'') AS sku, CAST(NULL AS DECIMAL(30,8)) AS plan_qty,
        s.income_excl_tax_local AS actual, CASE WHEN s.income_excl_tax_local IS NULL THEN 1 ELSE 0 END AS invalid
      FROM agents_scm_cust_deliv_daily_di AS s
      WHERE s.act_ship_date>=:gea_p3 AND s.act_ship_date<=:gea_p4
    ), facts AS (
      SELECT ${label}, u.actual AS actual, u.plan_qty AS plan_qty, u.invalid AS invalid
      FROM both_sides AS u ${classify ? "LEFT JOIN categories AS c ON c.sku=u.sku" : ""}
    ) ${aggregate(scope, ratio)}`,
  };
}

const deviation = (version: "initial" | "adjusted") =>
  `SUM(ABS((CASE WHEN t.ordered > t.${version} THEN t.actual WHEN t.ordered > t.actual THEN t.ordered ELSE t.actual END) - t.${version})) AS ${version}_deviation`;
const accuracyFields = `SUM(t.initial) AS initial, SUM(t.adjusted) AS adjusted,
  ${deviation("initial")}, ${deviation("adjusted")}, SUM(t.invalid) AS invalid`;

function plans(row: number, scope: string, start: string, today: string): PlanningSql {
  const demand = row === 13 || row === 18;
  const accuracy = row === 13 || row === 15;
  const salesExclusion = accuracy
    ? `AND (r.category IS NULL OR r.category<>'粽子' OR r.initial>0 OR r.adjusted>0)
       AND (r.initial IS NULL OR r.adjusted IS NULL OR r.actual IS NULL OR r.initial<>0 OR r.adjusted<>0 OR r.actual<>0)`
    : "AND (r.category IS NULL OR r.category<>'粽子')";
  return {
    resources: {
      agents_scm_demand_sales_f: [
        "stat_month",
        "source_flag",
        "material_code",
        "product_categ_name",
        "plan_qty_initial",
        "plan_qty_adjusted",
        "act_dl_qty",
        ...(accuracy ? ["order_qty_origin"] : []),
        ...(demand ? ["belong_name"] : ["region_name", "province_region_name"]),
      ],
      agents_order_execute_isontime_mi: [
        "fromorderno_month",
        "new_material_code",
        "product_categ_name",
      ],
      agents_scm_cust_deliv_daily_di: ["act_ship_date", "material_code", "product_categ_name"],
      ...(demand
        ? { agents_dim_product_list_mi: ["material_code", "transfer_tag", "stat_period"] }
        : {}),
    },
    parameters: {
      gea_p1: start,
      gea_p2: today,
      gea_p3: start.replaceAll("-", ""),
      gea_p4: today.replaceAll("-", ""),
      gea_p5: demand ? "基地口径" : "销售口径",
    },
    sql: `WITH month_codes AS (
      SELECT o.new_material_code AS sku, NULLIF(TRIM(o.product_categ_name),'') AS category
      FROM agents_order_execute_isontime_mi AS o
      WHERE o.fromorderno_month>=CAST(:gea_p1 AS DATE) AND o.fromorderno_month<CAST(:gea_p2 AS DATE)
      UNION ALL
      SELECT d.material_code AS sku, NULLIF(TRIM(d.product_categ_name),'') AS category
      FROM agents_scm_cust_deliv_daily_di AS d WHERE d.act_ship_date>=:gea_p3 AND d.act_ship_date<:gea_p4
    ), categories AS (
      SELECT c.sku AS sku, CASE WHEN COUNT(DISTINCT c.category)=1 THEN MAX(c.category) END AS category
      FROM month_codes AS c WHERE c.sku IS NOT NULL GROUP BY c.sku
    ), ${
      demand
        ? `new_products AS (
      SELECT p.material_code AS sku FROM agents_dim_product_list_mi AS p
      WHERE TRIM(p.transfer_tag)='新品' AND SUBSTRING(p.stat_period,1,7)=SUBSTRING(:gea_p1,1,7)
        AND p.stat_period<=:gea_p2 GROUP BY p.material_code
    ),`
        : ""
    } source_rows AS (
      SELECT COALESCE(NULLIF(TRIM(s.product_categ_name),''),c.category) AS category,
        ${demand ? "NULLIF(TRIM(s.belong_name),'') AS base" : "NULLIF(TRIM(s.region_name),'') AS region, NULLIF(TRIM(s.province_region_name),'') AS province"},
        s.plan_qty_initial AS initial, s.plan_qty_adjusted AS adjusted, s.act_dl_qty AS actual
        ${accuracy ? ", s.order_qty_origin AS ordered" : ""}
      FROM agents_scm_demand_sales_f AS s
      LEFT JOIN categories AS c ON c.sku=s.material_code
      ${demand ? "LEFT JOIN new_products AS n ON n.sku=s.material_code" : ""}
      WHERE s.stat_month=CAST(:gea_p1 AS DATE) AND s.source_flag=:gea_p5 ${demand ? "AND n.sku IS NULL" : ""}
    ), facts AS (
      SELECT r.category AS category, ${demand ? "r.base AS base" : "r.region AS region, r.province AS province"},
        ${accuracy ? "r.initial AS initial, r.adjusted AS adjusted, r.ordered AS ordered" : "COALESCE(r.adjusted,r.initial) AS plan_qty"},
        r.actual AS actual, CASE WHEN r.actual IS NULL
          ${demand ? "" : "OR r.region IS NULL"}
          ${accuracy ? "OR r.initial IS NULL OR r.adjusted IS NULL OR r.ordered IS NULL" : "OR COALESCE(r.adjusted,r.initial) IS NULL"}
          THEN 1 ELSE 0 END AS invalid
      FROM source_rows AS r
      WHERE ${demand ? "(r.category IS NULL OR r.category NOT IN ('粽子','饺鲜说'))" : "(r.region IS NULL OR r.region<>'供应链中心') " + salesExclusion}
    ) ${aggregate(scope, accuracy ? accuracyFields : ratio)}`,
  };
}

export function planningQuery(row: number, scope: string, date = "") {
  const start = date.slice(0, 7) + "-01";
  const end = date ? new Date(Date.parse(date) - 86400000).toISOString().slice(0, 10) : "";
  switch (row) {
    case 12:
      return mes(scope, start, date);
    case 14:
      return budget(scope, start, end);
    case 156:
      return production(scope, start, end);
    case 13:
    case 15:
    case 18:
    case 19:
      return plans(row, scope, start, date);
    default:
      throw Error("没有匹配的产销预警来源");
  }
}
