import { cubeRows, type RoleContext, type RoleFact } from "./role-source.ts";

export const baseScopes = ["品类", "基地", "品类*基地"];
export const bases = ["华东", "华南", "郑州", "遂平", "西南"];
export const excludedBranches = ["N436", "Y204", "A221", "A170", "A540"];
export const batchFields = [
  "inv_batch_id",
  "inv_variant_id",
  "inv_entity_hash",
  "inv_business_date",
  "inv_rule_version",
];
export type RecordRow = Record<string, unknown>;
export function day(date: string, step: number) {
  return new Date(Date.parse(date) + step * 86400000).toISOString().slice(0, 10);
}
export function num(value: unknown): number | null {
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value !== "string" || !/^-?\d+(\.\d+)?([eE][+-]?\d+)?$/.test(value)) return null;
  return Number.isFinite(Number(value)) ? Number(value) : null;
}
export function label(value: unknown) {
  return typeof value === "string" ? value.trim() : "";
}
export function dimensions(scope: string, category = "category") {
  if (scope === "基地") return ["belong_base"];
  if (scope === "品类*基地") return [category, "belong_base"];
  if (scope === "品类") return [category];
  if (scope === "分仓") return ["warehouseid"];
  throw Error("不支持此库存维度");
}
export function missing(labels: string[], reason: string): RoleFact {
  return { labels, value: null, reason };
}
export function matchesDay(value: unknown, date: string) {
  return (
    typeof value === "string" &&
    (value === date ||
      value === date.replaceAll("-", "") ||
      (value.slice(0, 10) === date && /^T00:00:00(\.0+)?Z?$/.test(value.slice(10))))
  );
}

const models = {
  inv_base_sku_day_qa: "agents_inv_base_sku_day",
  inv_branch_sku_day_qa: "agents_inv_branch_sku_day",
  inv_order_summary_day_qa: "agents_inv_order_summary_day",
  inventory_sku_data_qa: "agents_scm_inventory_sku_data_d",
  prod_schedule_detail_qa: "agents_prod_schedule_detail_d",
} as const;
type View = keyof typeof models;
type Condition = [field: string, values: string[], operator?: string];
export async function readCube(
  ctx: RoleContext,
  view: View,
  fields: string[],
  measures: string[],
  conditions: Condition[],
  date?: string,
) {
  const member = (field: string) => view + "." + field;
  const dimensions = fields.map(member);
  const rows = await cubeRows(ctx, {
    dimensions,
    measures: measures.map(member),
    timezone: "UTC",
    filters: conditions.map(([field, values, operator]) => ({
      member: member(field),
      operator: operator ?? "equals",
      values,
    })),
    ...(date
      ? { timeDimensions: [{ dimension: member("inv_business_date"), dateRange: [date, date] }] }
      : {}),
    order: Object.fromEntries(dimensions.map((name) => [name, "asc"])),
  });
  const seen = new Set<string>();
  return rows.map((raw) => {
    const row: RecordRow = {};
    for (const field of [...fields, ...measures]) {
      const key = models[view] + "." + field;
      const published = member(field);
      const value = Object.hasOwn(raw, key) ? raw[key] : raw[published];
      if (value === undefined || (Object.hasOwn(raw, published) && raw[published] !== value))
        throw Error("库存返回字段缺失或不一致");
      row[field] = value;
    }
    const key = JSON.stringify(fields.map((f) => row[f]));
    if (seen.has(key)) throw Error("库存取数返回重复对象");
    seen.add(key);
    return row;
  });
}

export async function summary(
  ctx: RoleContext,
  view: Extract<View, `inv_${string}`>,
  date: string,
  variant: string,
  fields: string[],
  measures: string[],
  filters: Condition[] = [],
) {
  const rows = await readCube(
    ctx,
    view,
    ["inv_batch_id", "inv_business_date", "inv_variant_id", "inv_rule_version", ...fields],
    measures,
    [["inv_variant_id", [variant]], ...filters],
    date,
  );
  for (const row of rows) {
    if (
      !matchesDay(row.inv_business_date, date) ||
      row.inv_variant_id !== variant ||
      !label(row.inv_batch_id) ||
      row.inv_batch_id !== rows[0].inv_batch_id ||
      !label(row.inv_rule_version) ||
      row.inv_rule_version !== rows[0].inv_rule_version
    )
      throw Error("库存业务日、批次、规则版本或变体不一致");
  }
  return rows;
}
