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
  type RecordRow,
} from "./role-inventory-data.ts";

const orderTable = "agents_inv_order_summary_day";
const view = "inv_order_summary_day_qa";
function fulfillment(row: number, scopes: string[]): RoleSource {
  return {
    row,
    scopes,
    resources: (scope) => {
      const fields = [
        ...batchFields,
        "period_demand",
        "period_shortage",
        "period_invalid",
        "category",
      ];
      const required: Record<string, string[]> = { [orderTable]: fields };
      if (row === 7) {
        fields.push("sku", "belong_base");
        required.agents_inv_base_sku_day = [
          ...batchFields,
          "stock_date",
          "sku",
          "belong_base",
          "inventory",
          "material_name",
          "category",
        ];
      } else if (row === 8) fields.push("warehouseid");
      else if (scope === "分仓") fields.push("pickup_type", "pickup_code", "warehouseid");
      else if (scope.includes("基地")) fields.push("belong_base");
      return required;
    },
    measure: orderRatio,
  };
}
async function warehouses(ctx: RoleContext, date: string, batch: unknown) {
  const assignments = await summary(
    ctx,
    view,
    date,
    "BRANCH_CUSTOMER_PERIOD",
    ["pickup_code", "warehouseid"],
    ["record_count"],
  );
  const map = new Map<string, string>();
  for (const row of assignments) {
    if (row.inv_batch_id !== batch) throw Error("全链路和分仓订单批次不一致");
    const code = label(row.pickup_code),
      warehouse = label(row.warehouseid);
    if (code) map.set(code, map.has(code) && map.get(code) !== warehouse ? "" : warehouse);
  }
  return map;
}
async function stocked(ctx: RoleContext, date: string, batch: unknown) {
  const inventory = await summary(
    ctx,
    "inv_base_sku_day_qa",
    date,
    "BASE_AGE",
    ["stock_date", "belong_base", "sku"],
    ["inventory_total"],
    [
      ["belong_base", bases],
      ["material_name", ["C"], "notContains"],
    ],
  );
  if (!inventory.length) throw Error("缺少订单对应的基地库存");
  const map = new Map<string, number | null>();
  for (const row of inventory) {
    if (row.inv_batch_id !== batch || !matchesDay(row.stock_date, date))
      throw Error("订单与库存快照不一致");
    const key = JSON.stringify([row.belong_base, row.sku]);
    if (map.has(key)) throw Error("同基地物料库存重复");
    map.set(key, num(row.inventory_total));
  }
  return map;
}
function complete(row: RecordRow) {
  const count = num(row.record_count);
  return (
    count !== null &&
    Number.isSafeInteger(count) &&
    count > 0 &&
    ["demand", "shortage", "invalid"].every(
      (field) => num(row["period_" + field + "_present_count"]) === count,
    ) &&
    num(row.period_invalid_total) === 0
  );
}
async function orderRatio(ctx: RoleContext) {
  const start = ctx.date.slice(0, 8) + "01";
  const end = day(ctx.date, -1);
  if (end < start) throw Error("本月暂无完整业务日");
  const branch = ctx.scope === "分仓" && ctx.row === 6;
  const axes = dimensions(ctx.scope);
  const variant =
    ctx.row === 6
      ? "PERIOD_ORDER_QLL"
      : ctx.row === 7
        ? "PERIOD_ORDER_AQKC"
        : "BRANCH_CUSTOMER_PERIOD";
  const facts = await summary(
    ctx,
    view,
    end,
    variant,
    ctx.row === 7
      ? ["belong_base", "category", "sku"]
      : branch
        ? ["pickup_code"]
        : ctx.row === 8
          ? ["category", "warehouseid"]
          : axes,
    [
      "record_count",
      "period_demand_total",
      "period_shortage_total",
      "period_invalid_total",
      "period_demand_present_count",
      "period_shortage_present_count",
      "period_invalid_present_count",
    ],
    branch ? [["pickup_type", ["分仓"]]] : ctx.row === 7 ? [["belong_base", bases]] : [],
  );
  if (!facts.length) return { start, end, rows: [] };
  const map = branch ? await warehouses(ctx, end, facts[0].inv_batch_id) : null;
  const pool = ctx.row === 7 ? await stocked(ctx, end, facts[0].inv_batch_id) : null;
  const groups = new Map<
    string,
    { labels: string[]; demand: number; shortage: number; invalid: boolean }
  >();
  for (const fact of facts) {
    const stock = pool?.get(JSON.stringify([fact.belong_base, fact.sku]));
    if (pool && (stock === undefined || stock === 0)) continue;
    const warehouse = map ? map.get(label(fact.pickup_code)) : label(fact.warehouseid);
    if ((branch || ctx.row === 8) && (!warehouse || excludedBranches.includes(warehouse))) continue;
    if (ctx.row === 8 && label(fact.category).includes("饺鲜说")) continue;
    const labels = axes.map((a) => (a === "warehouseid" ? (warehouse ?? "") : label(fact[a])));
    if (labels.some((n) => !n)) continue;
    const key = JSON.stringify(labels);
    const group = groups.get(key) ?? { labels, demand: 0, shortage: 0, invalid: false };
    const demand = num(fact.period_demand_total),
      shortage = num(fact.period_shortage_total);
    if (
      stock === null ||
      !complete(fact) ||
      demand === null ||
      shortage === null ||
      shortage < 0 ||
      shortage > demand
    )
      group.invalid = true;
    else {
      group.demand += demand;
      group.shortage += shortage;
    }
    groups.set(key, group);
  }
  const rows = [...groups.values()].map(({ labels, demand, shortage, invalid }) =>
    invalid || demand <= 0
      ? missing(labels, "订单考核明细异常或最终需求量非正")
      : { labels, value: (100 * (demand - shortage)) / demand },
  );
  return { start, end, rows };
}

const factories = new Map([
  ["3001", "郑州"],
  ["5001", "遂平"],
  ["9001", "遂平"],
  ["6001", "华东"],
  ["7001", "华南"],
  ["8001", "西南"],
  ["S101", "濮阳"],
]);
async function shortage(ctx: RoleContext) {
  const date = ctx.date;
  const source = await summary(
    ctx,
    view,
    date,
    "BASE_CURRENT",
    ["snapshot_date", "belong_base", "category"],
    [
      "shortage_shortage_total",
      "shortage_invalid_total",
      "record_count",
      "shortage_shortage_present_count",
      "shortage_invalid_present_count",
    ],
    [["location_type", ["基地"]]],
  );
  const days = [1, 2, 3].map((n) => day(date, n).replaceAll("-", ""));
  const schedules = await readCube(
    ctx,
    "prod_schedule_detail_qa",
    [
      "base_finish_day",
      "factory_code",
      "product_categ_name",
      "measure_unit",
      "data_source",
      "material_code",
      "order_no",
      "order_qty",
    ],
    ["record_count", "order_count", "order_qty_source_total"],
    [
      ["base_finish_day", days],
      ["measure_unit", ["ST"]],
    ],
  );
  const coverage = new Map<string, Set<string>>();
  const invalid = new Set<string>(),
    totals = new Map<string, number>();
  const orders = new Map<string, Set<string>>();
  for (const plan of schedules) {
    const base = factories.get(label(plan.factory_code)),
      dateKey = label(plan.base_finish_day);
    if (!days.includes(dateKey) || plan.measure_unit !== "ST")
      throw Error("排产归属、时段或单位无效");
    if (!base) continue;
    const category = label(plan.product_categ_name);
    if (!category) {
      invalid.add(base);
      continue;
    }
    const key = JSON.stringify([category, base]);
    const order = label(plan.order_no);
    const orderKey = JSON.stringify([base, order, dateKey, plan.material_code]);
    const duplicate = orders.has(orderKey);
    const assigned = orders.get(orderKey) ?? new Set<string>();
    assigned.add(key);
    orders.set(orderKey, assigned);
    const qty = num(plan.order_qty_source_total);
    if (
      duplicate ||
      !order ||
      !label(plan.material_code) ||
      !label(plan.data_source) ||
      qty === null ||
      qty < 0 ||
      num(plan.record_count) !== 1 ||
      num(plan.order_count) !== 1 ||
      num(plan.order_qty) !== qty
    ) {
      for (const member of assigned) invalid.add(member);
      continue;
    }
    const present = coverage.get(base) ?? new Set<string>();
    present.add(dateKey);
    coverage.set(base, present);
    totals.set(key, (totals.get(key) ?? 0) + qty);
  }
  const rows: RoleFact[] = [];
  for (const r of source) {
    const base = label(r.belong_base),
      category = label(r.category);
    if (!base || !category) continue;
    const labels = [category, base];
    const key = JSON.stringify(labels);
    const gap = num(r.shortage_shortage_total),
      count = num(r.record_count);
    if (
      !matchesDay(r.snapshot_date, date) ||
      gap === null ||
      gap < 0 ||
      !count ||
      count !== num(r.shortage_shortage_present_count) ||
      count !== num(r.shortage_invalid_present_count) ||
      num(r.shortage_invalid_total) !== 0
    ) {
      rows.push(missing(labels, "缺口快照或库存池明细异常"));
      continue;
    }
    const total = totals.get(key) ?? 0;
    if (gap === 0) {
      rows.push({ labels, value: 0 });
      continue;
    }
    if (invalid.has(base) || invalid.has(key)) {
      rows.push(missing(labels, "排产单有重复、归属或数量异常"));
      continue;
    }
    const partial = coverage.get(base)?.size !== 3;
    if (partial) {
      rows.push(missing(labels, "基地三日排产缺天，不能补零"));
      continue;
    }
    rows.push({ labels, value: gap, total });
  }
  return { start: date, end: date, rows };
}
export const orderSources: RoleSource[] = [
  fulfillment(6, [...baseScopes, "分仓"]),
  fulfillment(7, baseScopes),
  fulfillment(8, ["品类", "分仓"]),
  {
    row: 56,
    scopes: ["品类*基地"],
    resources: {
      [orderTable]: [
        ...batchFields,
        "snapshot_date",
        "location_type",
        "category",
        "belong_base",
        "shortage_shortage",
        "shortage_invalid",
      ],
      agents_prod_schedule_detail_d: [
        "base_finish_day",
        "factory_code",
        "product_categ_name",
        "measure_unit",
        "data_source",
        "material_code",
        "order_no",
        "order_qty",
      ],
    },
    measure: shortage,
  },
];
