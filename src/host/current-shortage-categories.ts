type Row = Record<string, unknown>;
type Read = (queryId: string, base: string | null) => Promise<unknown>;
const fields = ["demand", "allocated", "remaining", "available", "shortage", "invalid"];
const isRow = (value: unknown): value is Row =>
  value !== null && typeof value === "object" && !Array.isArray(value);
const named = (value: unknown): value is string =>
  typeof value === "string" && !!value.trim() && value.trim() === value;
const quantity = (value: unknown) =>
  (typeof value === "number" || named(value)) &&
  Number.isFinite(Number(value)) &&
  Number(value) >= 0;

function page(data: Row, dimension: string) {
  const { rows, returnedColumns, rejectedColumns } = data;
  const required = ["snapshot_date", "location_type", "base", dimension, ...fields];
  if (
    !Array.isArray(returnedColumns) ||
    required.some((key) => !returnedColumns.includes(key)) ||
    (Array.isArray(rejectedColumns) && rejectedColumns.length) ||
    !Array.isArray(rows) ||
    !rows.every(isRow) ||
    data.failure
  )
    throw Error("CURRENT_SHORTAGE_INCOMPLETE");
  if (
    data.hasMore ||
    data.hasMorePages ||
    data.truncated ||
    data.dataStatus === "partial" ||
    rows.length >= 50 ||
    (data.totalRowCount != null && Number(data.totalRowCount) !== rows.length)
  )
    return undefined;
  return rows.filter((r) => r.location_type !== "分仓");
}

function consistent(locations: Row[], categories: Row[]) {
  return ["基地", "待映射"].every((type) => {
    const expected = locations.filter((x) => x.location_type === type);
    const actual = categories.filter((x) => x.location_type === type);
    if (!actual.length || !expected.length) return actual.length === expected.length;
    return fields.every((field) => {
      if ([...expected, ...actual].some((x) => !quantity(x[field]))) return true;
      const sum = (rows: Row[]) => rows.reduce((n, row) => n + Number(row[field]), 0);
      return Math.abs(sum(expected) - sum(actual)) < 0.000001;
    });
  });
}

export async function baseCategoryShortage(read: Read) {
  const index = await read("current-shortage.locations", null);
  if (!isRow(index)) throw Error("CURRENT_SHORTAGE_RESULT_INVALID");
  if (index.success === false) return index;
  const locations = page(index, "location_code");
  if (!locations) throw Error("CURRENT_SHORTAGE_INCOMPLETE");
  const snapshot = locations[0]?.snapshot_date;
  const bases = new Set<string>();
  for (const row of locations) {
    if (
      !named(snapshot) ||
      row.snapshot_date !== snapshot ||
      !named(row.base) ||
      !["基地", "待映射"].includes(String(row.location_type))
    )
      throw Error("CURRENT_SHORTAGE_INCOMPLETE");
    bases.add(row.base);
  }
  const rows: Row[] = [];
  const skipped: Row[] = [];
  for (const base of bases) {
    const data = await read("current-shortage.categories", base);
    if (!isRow(data)) throw Error("CURRENT_SHORTAGE_RESULT_INVALID");
    if (data.success === false) return data;
    const categories = page(data, "category");
    if (!categories) {
      skipped.push({ base, reason: "该基地品类查询未取全，无法确认覆盖范围" });
      continue;
    }
    if (
      categories.some(
        (row) =>
          row.base !== base ||
          row.snapshot_date !== snapshot ||
          !["基地", "待映射"].includes(String(row.location_type)),
      ) ||
      !consistent(
        locations.filter((row) => row.base === base),
        categories,
      )
    ) {
      skipped.push({ base, reason: "该基地品类与地点汇总或快照不一致" });
      continue;
    }
    for (const category of new Set(categories.map((row) => row.category))) {
      const group = categories.filter((row) => row.category === category);
      const mapped = group.filter((row) => row.location_type === "基地");
      const pending = group.filter((row) => row.location_type === "待映射");
      const current = mapped[0];
      if (
        !named(category) ||
        mapped.length !== 1 ||
        pending.length > 1 ||
        !current ||
        !fields.every((key) => quantity(current[key])) ||
        Number(current.invalid) !== 0 ||
        Number(current.shortage) > Number(current.remaining) ||
        (pending.length && !quantity(pending[0]?.remaining))
      ) {
        skipped.push({
          base,
          category,
          reason: "基地品类缺口、单位换算或映射待核实，不能按零处理",
        });
        continue;
      }
      rows.push({
        base,
        category,
        shortage: Number(current.shortage),
        unmappedRemaining: pending.length ? Number(pending[0]?.remaining) : 0,
      });
    }
  }
  return {
    snapshot_date: snapshot,
    unit: "件",
    rows,
    skipped,
    partial: !!skipped.length || rows.some((r) => Number(r.unmappedRemaining) > 0),
    coverage: "base-categories",
    note: "按基地、品类核对。shortage 为已映射缺口，unmappedRemaining 为同组待映射剩余需求上限。风险等级须在整个区间内一致，否则仅跳过该组。skipped 保留待核实，不能判健康。不可用作完整范围总量。",
  };
}
