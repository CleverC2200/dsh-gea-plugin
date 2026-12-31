import type { RoleContext, RoleSource, RoleFact } from "./role-source.ts";
import { labelFields, planningQuery, type PlanningSql } from "./role-planning-sql.ts";

type Row = Record<string, unknown>;
const production = ["品类", "基地", "品类*基地"];
const sales = ["品类", "大区", "省区"];
function requirements(row: number, scope: string) {
  const result: Record<string, string[]> = {};
  for (const input of row === 130 ? [156, 19] : [row]) {
    for (const [table, fields] of Object.entries(planningQuery(input, scope).resources))
      result[table] = [...new Set([...(result[table] ?? []), ...fields])];
  }
  return result;
}

function validateGatewayError(error: unknown) {
  const data = error as Row | undefined;
  const failure = data?.failure as Row | undefined;
  const reason = [data?.code, data?.gatewayErrorCode, data?.errorCode, failure?.reasonCode].join(
    " ",
  );
  if (
    /AUTH|DENIED|ACCESS|FORBIDDEN|PERMISSION|NO_RETURN|LOGIN|NOT_PUBLISHED|SESSION_REJECTED/i.test(
      reason,
    )
  )
    throw Error("产销预警取数未获授权");
}

export async function read(ctx: RoleContext, query: PlanningSql, expected: string[]) {
  if (!ctx.sql) throw Error("产销角色预警缺少受控取数接口");
  const all: Row[] = [];
  const size = 200;
  let signature: string | undefined;
  for (let offset = 0; offset < 5000; offset += size) {
    ctx.signal.throwIfAborted();
    const page = (await ctx
      .sql({
        sql: query.sql,
        parameters: { ...query.parameters, gea_p1001: size, gea_p1002: offset },
        includeTotal: false,
      })
      .catch((error: unknown) => {
        validateGatewayError(error);
        throw error;
      })) as Row;
    ctx.signal.throwIfAborted();
    if (page?.failure) {
      validateGatewayError(page);
      throw Error("产销预警查询失败");
    }
    if (!Array.isArray(page?.rejectedColumns) || page.rejectedColumns.length)
      throw Error("产销预警缺少返回授权或字段被拒绝");
    if (
      !Array.isArray(page?.rows) ||
      page.dataStatus === "partial" ||
      page.truncated ||
      page.rows.length > size ||
      (page.hasMore && page.rows.length < size)
    )
      throw Error("产销预警查询分页不完整");
    const columns = page.returnedColumns;
    if (!Array.isArray(columns) || !expected.every((field) => columns.includes(field)))
      throw Error("产销预警输出列授权不全");
    signature ??= JSON.stringify(columns ?? null);
    if (signature !== JSON.stringify(columns ?? null)) throw Error("产销预警分页返回权限已变化");
    for (const row of page.rows) {
      if (!row || typeof row !== "object" || !expected.every((field) => Object.hasOwn(row, field)))
        throw Error("产销预警返回字段不全");
      all.push(row);
    }
    if (page.rows.length < size) return all;
  }
  throw Error("产销预警超过对象上限");
}

function numeric(raw: unknown) {
  if (
    typeof raw !== "number" &&
    (typeof raw !== "string" || !/^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/.test(raw.trim()))
  )
    return null;
  const n = Number(raw);
  return Number.isFinite(n) ? n : null;
}

function value(row: Row, accuracy: boolean) {
  if (numeric(row.invalid) !== 0) return null;
  if (accuracy) {
    const initial = numeric(row.initial),
      adjusted = numeric(row.adjusted);
    const a = numeric(row.initial_deviation),
      b = numeric(row.adjusted_deviation);
    if (
      initial === null ||
      adjusted === null ||
      a === null ||
      b === null ||
      initial <= 0 ||
      adjusted <= 0 ||
      a < 0 ||
      b < 0
    )
      return null;
    return 100 - 50 * (a / initial + b / adjusted);
  }
  const planned = numeric(row.plan_qty),
    actual = numeric(row.actual);
  if (planned === null || planned <= 0 || actual === null || actual < 0) return null;
  return (100 * actual) / planned;
}

async function measureOne(ctx: RoleContext, row: number, end: string) {
  const { date, scope, dimensions, cache } = ctx;
  const query = planningQuery(row, scope, date);
  const axis = labelFields(scope);
  const accuracy = row === 13 || row === 15;
  const expected = [
    ...axis,
    "invalid",
    ...(accuracy
      ? ["initial", "adjusted", "initial_deviation", "adjusted_deviation"]
      : ["plan_qty", "actual"]),
    ...(row === 12 ? ["last_day"] : []),
  ];
  const key = JSON.stringify(["aps", row, date, scope]);
  const pending = cache?.get(key) ?? read(ctx, query, expected);
  cache?.set(key, pending);
  const result = await pending;
  if (
    row === 12 &&
    result.length &&
    !result.some((r) => String(r.last_day) === end.replaceAll("-", ""))
  )
    throw Error("MES尚无昨日执行记录");
  const facts = new Map<string, RoleFact>();
  for (const item of result) {
    const unknown = axis.some((k) => typeof item[k] !== "string" || !item[k].trim());
    const labels = axis.map(
      (k, i) => (typeof item[k] === "string" && item[k].trim()) || "未归属" + dimensions[i],
    );
    const group = JSON.stringify(labels);
    if (facts.has(group)) throw Error("产销预警对象重复");
    const v = unknown ? null : value(item, accuracy);
    const reason = unknown
      ? "无唯一归属"
      : accuracy
        ? "月初或纠偏数据缺失、异常或计划合计为零"
        : row === 156
          ? "当月入库或昨日纠偏计划快照缺失、重复或计划合计为零"
          : row === 14
            ? "销售金额或预算快照缺失、重复或预算合计为零"
            : row === 12
              ? "MES 工单缺数、重复或计划合计为零"
              : "月度计划或实际发货数据缺失、异常或计划合计为零";
    facts.set(
      group,
      v === null || !Number.isFinite(v) ? { labels, value: null, reason } : { labels, value: v },
    );
  }
  return facts;
}

async function measure(ctx: RoleContext) {
  const start = ctx.date.slice(0, 7) + "-01",
    end = new Date(Date.parse(ctx.date) - 86400000).toISOString().slice(0, 10);
  if (start > end) throw Error("本月暂无完整业务日");
  if (ctx.row !== 130)
    return { start, end, rows: [...(await measureOne(ctx, ctx.row, end)).values()] };
  const made = await measureOne(ctx, 156, end);
  const sold = await measureOne(ctx, 19, end);
  const rows: RoleFact[] = [];
  for (const key of new Set([...made.keys(), ...sold.keys()])) {
    const a = made.get(key),
      b = sold.get(key);
    const labels = a?.labels ?? b!.labels;
    if (a?.value == null || b?.value == null) {
      rows.push({
        labels,
        value: null,
        reason: a?.value == null ? "缺少同品类有效生产规划达成率" : "缺少同品类有效销售提报达成率",
      });
    } else rows.push({ labels, value: a.value - b.value });
  }
  return { start, end, rows };
}

export const planningSources: RoleSource[] = [12, 13, 14, 15, 18, 19, 130, 156].map((row) => ({
  row,
  scopes: row === 130 ? ["品类"] : [14, 15, 19].includes(row) ? sales : production,
  resources: (scope) => requirements(row, scope),
  measure,
}));
