import { read } from "./role-planning.ts";
import { Decimal } from "decimal.js";
import { cubeRows, type RoleContext, type RoleFact, type RoleSource } from "./role-source.ts";

const plan = "agents_scm_cust_plan_order_analysis_d";
const shipment = "agents_scm_cust_deliv_daily_di";
const categories = "agents_dim_material_prod_sales_info_d";
const regional = ["大区", "省区"];
const planKeys = ["cust_code", "material_code", "create_date", "month"];
const organization = [
  "region_code",
  "region_name",
  "province_region_code",
  "province_region_name",
  "sales_group_code",
  "sales_group_name",
];

function axis(scope: string) {
  if (scope === "大区") return "region_name";
  if (scope === "省区") return "province_region_name";
  if (scope === "品类") return "product_categ_name";
  throw Error("经销商预警维度无效");
}

function resources(row: number, scope: string): Record<string, string[]> {
  if (row === 24)
    return {
      [shipment]: [axis(scope), "act_ship_date", "act_dl_qty", "cust_code", "material_code"],
    };
  const fields =
    row === 23
      ? ["ship_amount", "simulation_need_mny"]
      : row === 30
        ? ["ship_qty", "allnum"]
        : row === 26
          ? ["avg_stock_age", "stock_qty"]
          : row === 105
            ? ["stock_qty", "target_inventory"]
            : ["stock_qty", "in_transit_qty", "daily_sales"];
  const required: Record<string, string[]> = {
    [plan]: [...planKeys, ...(scope === "品类" ? [] : organization), ...fields],
  };
  if (scope === "品类" || row === 30) required[categories] = ["material_code", "prod_big_cls"];
  return required;
}

const day = 86400000;
const iso = (time: number) => new Date(time).toISOString().slice(0, 10);
const month = (date: string) => date.slice(0, 7).replace("-", "");
const adjustedDate = (date: string, months: number) => {
  const [y, m, d] = date.split("-").map(Number);
  const last = new Date(Date.UTC(y, m - months, 0)).getUTCDate();
  return iso(Date.UTC(y, m - 1 - months, Math.min(d, last)));
};
const missing = (label: string, reason: string): RoleFact => ({
  labels: [label],
  value: null,
  reason,
});
type RecordRow = Record<string, unknown>;
type Filter = [string, string, string?];

function number(value: unknown) {
  if (value === null) return null;
  if (typeof value === "string" && /^-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?$/.test(value))
    value = Number(value);
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

async function grouped(
  ctx: RoleContext,
  end: string,
  dimensions: string[],
  measures: string[],
  filters: Filter[],
) {
  const delivery = ctx.row === 24;
  const table = delivery ? shipment : plan;
  const field = axis(ctx.scope);
  const member = (name: string) =>
    (delivery ? "cust_deliv_daily_qa." : "cust_plan_order_analysis_qa.") + name;
  const by = [field, ...(delivery ? ["act_ship_date"] : ["create_date", "month"]), ...dimensions];
  const selection: Filter[] = delivery
    ? filters
    : [["create_date", "equals", end], ["month", "equals", month(end)], ...filters];
  const data = await cubeRows(ctx, {
    measures: measures.map(member),
    dimensions: by.map(member),
    order: by.map((k) => [member(k), "asc"]),
    timezone: "UTC",
    filters: selection.map(([name, operator, value]) => ({
      member: member(name),
      operator,
      ...(value === undefined ? {} : { values: [value] }),
    })),
    ...(delivery
      ? {
          timeDimensions: [
            {
              dimension: member("shipment_date"),
              dateRange: [iso(Date.parse(end) - 59 * day), end],
            },
          ],
        }
      : {}),
  });
  const groups = new Map<string, RecordRow[]>();
  const seen = new Set<string>();
  for (const raw of data) {
    const item: RecordRow = {};
    for (const key of [...by, ...measures]) {
      const id = table + "." + key;
      const alias = member(key);
      const value = Object.hasOwn(raw, id) ? raw[id] : raw[alias];
      if (value === undefined || (Object.hasOwn(raw, alias) && raw[alias] !== value))
        throw Error("经销商预警取数字段缺失或不一致");
      item[key] = value;
    }
    if (!delivery && (item.create_date !== end || item.month !== month(end)))
      throw Error("经销商库存快照与计划月不一致");
    const label = String(item[field] ?? "").trim();
    if (!label || ["归属冲突", "区域未知"].includes(label)) continue;
    const key = JSON.stringify([label, ...dimensions.map((k) => item[k]), item.act_ship_date]);
    if (seen.has(key)) throw Error("经销商预警分组重复");
    seen.add(key);
    const group = groups.get(label) ?? [];
    group.push(item);
    groups.set(label, group);
  }
  return groups;
}

async function progress(ctx: RoleContext, end: string) {
  const budget = ctx.row === 23;
  const name = budget ? "shipped_budget_completion_rate" : "shipped_plan_completion_rate";
  const filters: Filter[] = budget
    ? [["simulation_need_mny", "gt", "0"]]
    : [
        ["allnum", "gt", "0"],
        ["region_name", "notEquals", "供应链中心"],
        ["product_categ_name", "notContains", "粽子"],
        ["product_categ_name", "set"],
      ];
  const groups = await grouped(ctx, end, [], [name], filters);
  return Array.from(groups, ([label, [record]]) => {
    const value = number(record[name]);
    return value === null
      ? missing(label, "已发货与计划或预算未形成同月有效比例")
      : { labels: [label], value: new Decimal(value).times(100).toNumber() };
  });
}

const stockMeasures = ["stock_qty_total", "stock_qty_present_count", "stock_qty_missing_count"];
function positiveCount(value: unknown) {
  const count = number(value);
  return count !== null && Number.isSafeInteger(count) && count > 0;
}

function stock(r: RecordRow) {
  if (!positiveCount(r.stock_qty_present_count) || number(r.stock_qty_missing_count) !== 0)
    return null;
  return number(r.stock_qty_total);
}

async function gap(ctx: RoleContext, end: string) {
  const groups = await grouped(
    ctx,
    end,
    [],
    [
      "inventory_gap_total",
      "stock_qty_present_count",
      "stock_qty_missing_count",
      "target_inventory_missing_count",
      "target_inventory_nonpositive_count",
    ],
    [["stock_qty", "set"]],
  );
  return Array.from(groups, ([label, [r]]) => {
    const value = number(r.inventory_gap_total),
      present = number(r.stock_qty_present_count),
      absent = number(r.target_inventory_missing_count),
      nonpositive = number(r.target_inventory_nonpositive_count);
    if (
      value === null ||
      present === null ||
      absent === null ||
      nonpositive === null ||
      ![present, absent, nonpositive].every((n) => Number.isSafeInteger(n) && n >= 0) ||
      number(r.stock_qty_missing_count) !== 0 ||
      present < absent + nonpositive
    )
      return missing(label, "客户库存或净差额未完整返回，请核实客户 SKU 和计划版本");
    if (present === absent + nonpositive)
      return missing(
        label,
        `已报库存的客户 SKU 均无有效目标，缺目标 ${absent}、目标非正 ${nonpositive}`,
      );
    if (!absent && !nonpositive) return { labels: [label], value };
    return {
      labels: [label],
      value,
      coverageNote: `仅统计已报库存的客户 SKU，覆盖 ${present - absent - nonpositive}/${present}，剔除缺目标 ${absent}、目标非正 ${nonpositive}`,
    };
  });
}

async function ages(ctx: RoleContext, end: string) {
  const { scope } = ctx;
  const byCategory = scope === "品类";
  const assignments = byCategory
    ? `lookup_data AS (
      SELECT m.material_code AS join_key, MAX(NULLIF(TRIM(m.prod_big_cls),'')) AS dealer_area
      FROM agents_dim_material_prod_sales_info_d AS m
      GROUP BY m.material_code
      HAVING COUNT(NULLIF(TRIM(m.prod_big_cls),'')) = COUNT(*) AND COUNT(DISTINCT NULLIF(TRIM(m.prod_big_cls),''))=1
    )`
    : `orgs AS (
      SELECT p.cust_code AS customer, p.region_code AS region_code, p.region_name AS region_name, p.province_region_code AS province_region_code, p.province_region_name AS province_region_name, p.sales_group_code AS group_code, p.sales_group_name AS group_name
      FROM agents_scm_cust_plan_order_analysis_d AS p
      WHERE p.create_date=:gea_p1 AND p.month=:gea_p2
      GROUP BY p.cust_code, p.region_code, p.region_name, p.province_region_code, p.province_region_name, p.sales_group_code, p.sales_group_name
    ), lookup_data AS (
      SELECT o.customer AS join_key, MAX(o.${axis(scope)}) AS dealer_area FROM orgs AS o
      GROUP BY o.customer HAVING COUNT(*)=1
    )`;
  const sql = `WITH ${assignments}, dealer_rows AS (
    SELECT a.dealer_area AS dealer_area, p.cust_code AS customer, p.material_code AS material, COUNT(*) AS entries,
      SUM(p.avg_stock_age * p.stock_qty) AS weighted_days, SUM(p.stock_qty) AS qty
    FROM agents_scm_cust_plan_order_analysis_d AS p
    INNER JOIN lookup_data AS a ON a.join_key=p.${byCategory ? "material_code" : "cust_code"}
    WHERE p.create_date=:gea_p1 AND p.month=:gea_p2 AND p.avg_stock_age>=0 AND p.stock_qty>0
      AND NULLIF(TRIM(a.dealer_area),'') IS NOT NULL
      AND NULLIF(TRIM(p.cust_code),'') IS NOT NULL AND NULLIF(TRIM(p.material_code),'') IS NOT NULL
    GROUP BY a.dealer_area, p.cust_code, p.material_code
  )
  SELECT d.dealer_area AS dealer_area, MAX(d.entries) AS duplicates_check,
    SUM(d.weighted_days) AS weighted_days, SUM(d.qty) AS qty FROM dealer_rows AS d
  GROUP BY d.dealer_area ORDER BY d.dealer_area LIMIT :gea_p1001 OFFSET :gea_p1002`;
  const rows = await read(
    ctx,
    { sql, parameters: { gea_p1: end, gea_p2: month(end) }, resources: resources(26, scope) },
    ["dealer_area", "duplicates_check", "weighted_days", "qty"],
  );
  const seen = new Set<string>();
  return rows.map((r) => {
    const label = String(r.dealer_area ?? "").trim();
    if (!label || seen.has(label)) throw Error("经销商货龄归属缺失或重复");
    seen.add(label);
    const days = number(r.weighted_days),
      qty = number(r.qty);
    if (number(r.duplicates_check) !== 1 || days === null || days < 0 || qty === null || qty <= 0)
      return missing(label, "经销商货龄、库存量不完整或客户 SKU 重复");
    return { labels: [label], value: new Decimal(days).div(qty).toNumber() };
  });
}

function customerDays(records: RecordRow[]) {
  const customers = new Map<string, { onHand: Decimal; sales: number }>();
  const seen = new Set<string>();
  for (const r of records) {
    const code = String(r.cust_code ?? "").trim();
    if (!code || seen.has(code)) return null;
    seen.add(code);
    const qty = stock(r),
      transit = number(r.in_transit_qty_total),
      sales = number(r.daily_sales_total);
    if (
      qty === null ||
      qty < 0 ||
      transit === null ||
      transit < 0 ||
      sales === null ||
      sales <= 0 ||
      number(r.in_transit_qty_missing_count) !== 0 ||
      !positiveCount(r.in_transit_qty_present_count)
    )
      continue;
    customers.set(code, { onHand: new Decimal(qty).plus(transit), sales });
  }
  return customers;
}

async function turnover(ctx: RoleContext, end: string) {
  const snapshot = (date: string) =>
    grouped(
      ctx,
      date,
      ["cust_code"],
      [
        ...stockMeasures,
        "daily_sales_total",
        "in_transit_qty_total",
        "in_transit_qty_present_count",
        "in_transit_qty_missing_count",
      ],
      [
        ["stock_qty", "gte", "0"],
        ["daily_sales", "gt", "0"],
      ],
    );
  const groups = await snapshot(end);
  const compared =
    ctx.row === 21 ? null : await snapshot(adjustedDate(end, ctx.row === 33 ? 12 : 1));
  return Array.from(groups, ([label, records]) => {
    if (compared && !compared.has(label)) return missing(label, "对比期无同范围经销商记录");
    const current = customerDays(records);
    const prior = compared && customerDays(compared.get(label) ?? []);
    if (!current || (compared && !prior)) return missing(label, "经销商库存、在途或动销数据不完整");
    let qty = new Decimal(0),
      sales = new Decimal(0),
      prevQty = new Decimal(0),
      prevSales = new Decimal(0);
    let covered = 0;
    for (const [code, today] of current) {
      const old = prior?.get(code);
      if (prior && !old) continue;
      covered++;
      qty = qty.plus(today.onHand);
      sales = sales.plus(today.sales);
      if (old) {
        prevQty = prevQty.plus(old.onHand);
        prevSales = prevSales.plus(old.sales);
      }
    }
    if (!current.size) return missing(label, "无库存、在途及动销均完整的客户");
    const coverageNote = prior
      ? `同范围共同客户 ${covered}/${records.length}，剔除本期数据不完整或无有效同期的客户`
      : `覆盖客户 ${covered}/${records.length}，仅含库存、在途及动销均完整的客户`;
    const coverage = covered < records.length ? { coverageNote } : {};
    if (!prior) return { labels: [label], value: qty.div(sales).toNumber(), ...coverage };
    if (!(prevQty.gt(0) && prevSales.gt(0) && sales.gt(0)))
      return missing(label, "无共同客户或对比期周转天数无效");
    const before = prevQty.times(sales);
    return {
      labels: [label],
      ...coverage,
      value: qty.times(prevSales).minus(before).times(100).div(before).toNumber(),
    };
  });
}

async function movement(ctx: RoleContext, end: string) {
  const groups = await grouped(
    ctx,
    end,
    [],
    ["act_dl_qty_total"],
    [
      ["act_dl_qty", "gt", "0"],
      ["cust_code", "set"],
      ["material_code", "set"],
    ],
  );
  const dates = new Set<number>();
  const result = Array.from(groups, ([label, records]) => {
    const seen = new Set<number>();
    let sold = new Decimal(0),
      prior = new Decimal(0),
      idleDays = 30,
      valid = true;
    for (const r of records) {
      const date = String(r.act_ship_date ?? "").replace(/^(\d{4})(\d{2})(\d{2})$/, "$1-$2-$3");
      const age = (Date.parse(end) - Date.parse(date)) / day;
      if (
        !Number.isInteger(age) ||
        age < 0 ||
        age > 59 ||
        iso(Date.parse(date)) !== date ||
        seen.has(age)
      )
        throw Error("经销商发货日重复或超出统计范围");
      seen.add(age);
      dates.add(age);
      const qty = number(r.act_dl_qty_total);
      if (qty === null || qty <= 0) {
        valid = false;
        continue;
      }
      if (age < 30) {
        sold = sold.plus(qty);
        idleDays = Math.min(idleDays, age);
      } else prior = prior.plus(qty);
    }
    if (!valid || sold.isZero()) return missing(label, "近30日缺少有效发货量或取数不完整");
    return {
      labels: [label],
      value: sold.div(30).toNumber(),
      ...(prior.gt(0) ? { change: sold.minus(prior).times(100).div(prior).toNumber() } : {}),
      idleDays,
    };
  });
  if (dates.size !== 60) throw Error("经销商发货来源缺日，无法判定连续未发货天数");
  return result;
}

async function measure(ctx: RoleContext) {
  const end = iso(Date.parse(ctx.date) - day);
  if (ctx.row === 23 || ctx.row === 30)
    return {
      start: end.slice(0, 8) + "01",
      end,
      rows: await progress(ctx, end),
    };
  if (ctx.row === 24)
    return {
      start: iso(Date.parse(ctx.date) - 30 * day),
      end,
      rows: await movement(ctx, end),
    };
  return {
    start: end,
    end,
    rows:
      ctx.row === 26
        ? await ages(ctx, end)
        : ctx.row === 105
          ? await gap(ctx, end)
          : await turnover(ctx, end),
  };
}

export const dealerSources: RoleSource[] = [21, 23, 24, 26, 30, 33, 38, 105].map((row) => ({
  row,
  scopes: row === 26 || row === 105 ? [...regional, "品类"] : regional,
  resources: (scope) => resources(row, scope),
  measure,
}));
