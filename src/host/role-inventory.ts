import type { RoleContext, RoleFact, RoleSource } from "./role-source.ts";
import {
  baseScopes,
  bases,
  batchFields,
  day,
  dimensions,
  excludedBranches,
  label,
  matchesDay,
  missing,
  num,
  readCube,
  summary,
} from "./role-inventory-data.ts";
import { orderSources } from "./role-inventory-orders.ts";

const batch = "agents_scm_inventory_sku_data_d";
const dictionary = "agents_scm_material_in_out_summary_d";
const summaryTable = "agents_inv_base_sku_day";
const stockFields = [
  "warehouseid",
  "material_code",
  "prod_date",
  "sap_warehouseid",
  "plant",
  "quality_batch",
  "is_good_prod",
  "warehouse_classify",
  "month_date",
  "live_qty",
  "available_qty",
  "pack_unit_qty",
  "freeze_qty",
  "unrestricted_qty",
  "material_name",
  "belong_base",
];
function batchSource(row: number, scopes: string[]): RoleSource {
  return {
    row,
    scopes,
    resources: { [batch]: stockFields, [dictionary]: ["material_code", "product_categ_name"] },
    measure: batchAge,
  };
}
async function batchAge(ctx: RoleContext) {
  const date = day(ctx.date, -1);
  const branch = ctx.scope === "分仓";
  const axes = dimensions(ctx.scope, "product_categ_name");
  const age = [50, 161].includes(ctx.row);
  const inclusive = [172, 173].includes(ctx.row);
  const metric = age
    ? "average_age_days"
    : ctx.row === 59
      ? "base_overaged_sku_count"
      : inclusive
        ? "base_overaged_qty_total"
        : "overaged_qty_total";
  const measures = [
    "live_qty_total",
    metric,
    ...(inclusive ? ["base_overaged_inventory_share"] : []),
  ];
  const source = await readCube(ctx, "inventory_sku_data_qa", ["stat_date", ...axes], measures, [
    ["month_date", [date.replaceAll("-", "")]],
    ["warehouse_type", [branch ? "分仓" : "基地仓"]],
    branch ? ["warehouseid", excludedBranches, "notEquals"] : ["belong_base", bases],
    ["material_name", ["C"], "notContains"],
  ]);
  const rows: RoleFact[] = [];
  for (const record of source) {
    if (!matchesDay(record.stat_date, date)) throw Error("货龄快照日期不一致");
    const labels = axes.map((axis) => label(record[axis]));
    if (labels.some((v) => !v)) continue;
    const total = num(record.live_qty_total),
      qty = num(record[metric]);
    if (
      total === null ||
      total < 0 ||
      qty === null ||
      qty < 0 ||
      (age && !total) ||
      (ctx.row === 59 && !Number.isSafeInteger(qty)) ||
      (!age && ctx.row !== 59 && (qty > total || (!total && ctx.row !== 51)))
    ) {
      rows.push(missing(labels, "库存数量、货龄或快照分母异常"));
      continue;
    }
    if (inclusive) {
      const share = num(record.base_overaged_inventory_share);
      if (share === null || Math.abs(share - qty / total) > 0.00001001) {
        rows.push(missing(labels, "满60天库存量与占比不一致"));
        continue;
      }
    }
    const value =
      ctx.row === 11
        ? ((total - qty) * 100) / total
        : [52, 172].includes(ctx.row)
          ? (qty * 100) / total
          : qty;
    rows.push({ labels, value, ...(ctx.row === 173 ? { total } : {}) });
  }
  return { start: date, end: date, rows };
}

const stockView = "inv_base_sku_day_qa";
function baseSource(row: number): RoleSource {
  return {
    row,
    scopes: baseScopes,
    resources: (scope) => ({
      [summaryTable]: [
        ...batchFields,
        "belong_base",
        "month",
        "effective_version",
        "stock_date",
        "target_source_rows",
        "target",
        "daily_demand",
        "inventory",
        ...(scope.includes("品类") ? ["category"] : []),
        ...(row === 46
          ? ["gap"]
          : ["avg_daily_deliv_qty", "target_avg_30d_sale", "stock_source_rows"]),
        ...(row === 48 ? ["sales_plan_qty", "transfer_out_plan_qty", "sku"] : []),
        ...(row === 58 ? ["final_target", "rolling_ship_positive"] : []),
      ],
    }),
    measure: baseTurnover,
  };
}
async function baseTurnover(ctx: RoleContext) {
  const date = ctx.date;
  const next = Number(date.slice(-2)) >= 21;
  const month = next
    ? day(date.slice(0, 8) + "01", 32).slice(0, 8) + "01"
    : date.slice(0, 8) + "01";
  const candidates = next ? ["月初", "滚动"] : ["纠偏", "月初"];
  const axes = dimensions(ctx.scope);
  const metrics =
    ctx.row === 46
      ? ["inventory_total", "target_total", "gap_total"]
      : [
          ctx.row === 48 ? "base_board_forecast_days" : "base_board_review_days",
          "base_board_target_days",
        ];
  for (const version of candidates) {
    const variant = "BASE_STOCK:" + version;
    const conditions: [string, string[]][] = [
      ["month", [month]],
      ["belong_base", bases],
    ];
    const versions = await summary(
      ctx,
      stockView,
      date,
      variant,
      ["month", "effective_version", "stock_date"],
      ["target_source_rows_total", "daily_demand_total"],
      conditions,
    );
    let hasPlan = false;
    for (const fact of versions) {
      const count = num(fact.target_source_rows_total);
      if (
        fact.month !== month ||
        !matchesDay(fact.stock_date, date) ||
        (fact.effective_version !== version && (fact.effective_version !== null || count !== 0))
      )
        throw Error("库存快照与目标月份或计划版本不符");
      if (count !== null && count > 0 && num(fact.daily_demand_total) !== null) hasPlan = true;
    }
    if (!hasPlan) continue;
    const facts = await summary(
      ctx,
      stockView,
      date,
      variant,
      ["month", "stock_date", ...axes],
      metrics,
      conditions,
    );
    const rows: RoleFact[] = [];
    for (const fact of facts) {
      if (
        fact.month !== month ||
        !matchesDay(fact.stock_date, date) ||
        fact.inv_batch_id !== versions[0].inv_batch_id ||
        fact.inv_rule_version !== versions[0].inv_rule_version
      )
        throw Error("库存快照与计划版本批次不一致");
      const labels = axes.map((a) => label(fact[a]));
      if (labels.some((n) => !n)) continue;
      const current = num(fact[metrics[0]]),
        target = num(fact[metrics[1]]);
      if (
        current === null ||
        target === null ||
        target < 0 ||
        (ctx.row !== 46 && (current < 0 || target === 0))
      ) {
        rows.push(missing(labels, "同日库存、目标或周转分母不足"));
        continue;
      }
      if (ctx.row === 46) {
        const gap = num(fact.gap_total);
        if (gap === null || Math.abs(current - target - gap) > 0.00001) {
          rows.push(missing(labels, "库存与目标差额核对不一致"));
          continue;
        }
        rows.push({ labels, value: gap });
      } else if (ctx.row === 48) rows.push({ labels, value: current, total: target });
      else rows.push({ labels, value: current - target });
    }
    return { start: date, end: date, rows };
  }
  throw Error("缺少对应的有效目标库存版本");
}

const branchFields = [
  ...batchFields,
  "warehouseid",
  "inventory_qty",
  "month_out_plan",
  "cycle_days",
  "future30_qty",
  "stock_date",
  "stat_month",
  "plan_source",
];
const branchSource: RoleSource = {
  row: 57,
  scopes: ["分仓"],
  resources: {
    agents_inv_branch_sku_day: [...branchFields, "rolling_ship_daily", "remaining_outbound_qty"],
  },
  measure: branchTurnover,
};
const branchDifference: RoleSource = {
  row: 106,
  scopes: ["品类", "分仓"],
  resources: (scope) => ({
    agents_inv_branch_sku_day: [...branchFields, "sku", ...(scope === "品类" ? ["category"] : [])],
  }),
  measure: branchGap,
};
function branchContext(date: string) {
  const [year, month, today] = date.split("-").map(Number);
  const monthDays = new Date(Date.UTC(year, month, 0)).getUTCDate();
  const next = new Date(Date.UTC(year, month + 1, 0)).getUTCDate();
  const currentMonth = today <= 20;
  const planField = currentMonth ? "month_out_plan" : "future30_qty";
  const planDays = currentMonth ? monthDays : next;
  const rest = monthDays - today;
  const span = Math.min(30 - rest, next);
  return { planDays, planField, rest, next, span, currentMonth };
}
function officialBranchPlan(plan: Record<string, unknown>, date: string) {
  return plan.stat_month === date.slice(0, 7).replace("-", "") && plan.plan_source === "分仓同步表";
}
async function branchGap(ctx: RoleContext) {
  const date = ctx.date;
  const { planDays, planField } = branchContext(date);
  const category = ctx.scope === "品类";
  const data = await summary(
    ctx,
    "inv_branch_sku_day_qa",
    date,
    "BRANCH_DEFAULT",
    [
      "warehouseid",
      "stock_date",
      "cycle_days",
      "stat_month",
      "plan_source",
      ...(category ? ["category"] : []),
    ],
    ["inventory_qty_total", planField + "_total", "record_count", "sku_count"],
    [
      ["warehouseid", excludedBranches, "notEquals"],
      [planField, ["0"], "gt"],
      ["cycle_days", ["0"], "gte"],
      ["inventory_qty", ["0"], "gte"],
    ],
  );
  const rows: RoleFact[] = [];
  for (const [axis, parts] of Map.groupBy(data, (r) =>
    label(category ? r.category : r.warehouseid),
  )) {
    if (!axis) continue;
    let gap = 0;
    const valid = parts.every((r) => {
      const inventory = num(r.inventory_qty_total);
      const plan = num(r[planField + "_total"]);
      const cycle = num(r.cycle_days);
      const count = num(r.record_count);
      if (
        !matchesDay(r.stock_date, date) ||
        !officialBranchPlan(r, date) ||
        !label(r.warehouseid) ||
        !count ||
        count !== num(r.sku_count) ||
        inventory === null ||
        inventory < 0 ||
        plan === null ||
        plan <= 0 ||
        cycle === null ||
        cycle < 0
      )
        return false;
      gap += inventory - (plan * (cycle + 3)) / planDays;
      return true;
    });
    rows.push(
      valid
        ? { labels: [axis], value: gap }
        : missing([axis], "分仓库存或目标月份、计划版本、SKU唯一性异常"),
    );
  }
  return { start: date, end: date, rows };
}
async function branchTurnover(ctx: RoleContext) {
  const date = ctx.date;
  const { rest, next, span, currentMonth, planField, planDays } = branchContext(date);
  const view = "inv_branch_sku_day_qa";
  const actual = await summary(
    ctx,
    view,
    date,
    "BRANCH_DEFAULT",
    ["warehouseid", "stock_date"],
    ["inventory_qty_total", "rolling_ship_daily_total"],
    [["warehouseid", excludedBranches, "notEquals"]],
  );

  const desired = await summary(
    ctx,
    view,
    date,
    "BRANCH_DEFAULT",
    ["warehouseid", "cycle_days", "stat_month", "plan_source"],
    [
      ...(currentMonth ? ["month_out_plan_total"] : []),
      ...(rest ? ["remaining_outbound_qty_total"] : []),
      ...(span ? ["future30_qty_total"] : []),
    ],
    [
      ["warehouseid", excludedBranches, "notEquals"],
      [planField, ["0"], "gt"],
      ["cycle_days", ["0"], "gte"],
      ...(rest ? [["remaining_outbound_qty", ["0"], "gte"] as [string, string[], string]] : []),
      ...(span && currentMonth
        ? [["future30_qty", ["0"], "gte"] as [string, string[], string]]
        : []),
    ],
  );
  const plans = new Map<string, { target: number; demand: number; valid: boolean }>();
  for (const plan of desired) {
    const warehouse = label(plan.warehouseid);
    if (!warehouse) continue;
    if (
      plan.inv_batch_id !== actual[0]?.inv_batch_id ||
      plan.inv_rule_version !== actual[0]?.inv_rule_version
    )
      throw Error("分仓库存和计划批次不一致");
    const totals = plans.get(warehouse) ?? { target: 0, demand: 0, valid: true };
    const planned = num(plan[planField + "_total"]);
    const cycle = num(plan.cycle_days);
    const remain = rest ? num(plan.remaining_outbound_qty_total) : 0;
    const future = span ? num(plan.future30_qty_total) : 0;
    if (
      !officialBranchPlan(plan, date) ||
      planned === null ||
      planned <= 0 ||
      cycle === null ||
      cycle < 0 ||
      remain === null ||
      remain < 0 ||
      future === null ||
      future < 0
    )
      totals.valid = false;
    else {
      totals.target += (planned * (cycle + 3)) / planDays;
      totals.demand += (remain + (future * span) / next) / 30;
    }
    plans.set(warehouse, totals);
  }
  const rows: RoleFact[] = [];
  for (const [warehouse, stocks] of Map.groupBy(actual, (r) => label(r.warehouseid))) {
    if (!warehouse) continue;
    const labels = [warehouse];
    const plan = plans.get(warehouse);
    const dated = stocks.filter((r) => matchesDay(r.stock_date, date));
    if (
      !plan ||
      dated.length !== 1 ||
      stocks.some((r) => r.stock_date !== null && !matchesDay(r.stock_date, date))
    ) {
      rows.push(missing(labels, "无同日同批分仓出货计划与库存"));
      continue;
    }
    const qty = num(dated[0].inventory_qty_total);
    const daily = stocks.reduce(
      (sum, r) => sum + Math.max(0, num(r.rolling_ship_daily_total) ?? 0),
      0,
    );
    if (
      qty === null ||
      qty < 0 ||
      daily <= 0 ||
      !plan.valid ||
      plan.demand <= 0 ||
      stocks.some((r) => r.stock_date === null && r.inventory_qty_total !== null)
    ) {
      rows.push(missing(labels, "分仓近30日发货或目标周转分母不足"));
      continue;
    }
    rows.push({ labels, value: qty / daily - plan.target / plan.demand });
  }
  return { start: date, end: date, rows };
}
export const inventorySources: RoleSource[] = [
  batchSource(11, ["品类"]),
  batchSource(50, ["基地", "品类*基地", "分仓"]),
  ...[51, 52, 59, 161].map((row) => batchSource(row, baseScopes)),
  ...[172, 173].map((row) => batchSource(row, ["基地"])),
  ...[46, 48, 58].map(baseSource),
  branchSource,
  branchDifference,
  ...orderSources,
];
