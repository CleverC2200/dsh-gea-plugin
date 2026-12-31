import { randomUUID } from "node:crypto";
import { z } from "zod";
import { dealerSources } from "./role-dealer.ts";
import { inventorySources } from "./role-inventory.ts";
import { planningSources } from "./role-planning.ts";
import type { RoleContext, RoleSource } from "./role-source.ts";

const sources = new Map<number, RoleSource>();
for (const entry of [...inventorySources, ...planningSources, ...dealerSources]) {
  if (sources.has(entry.row) || entry.row <= 0) throw Error("角色预警取数编号重复");
  sources.set(entry.row, entry);
}
export const roleSelection = z
  .object({
    row: z.number().int().positive(),
    scope: z.enum(["品类", "基地", "品类*基地", "大区", "省区", "分仓"]),
  })
  .strict();
type Selection = z.infer<typeof roleSelection>;

export function sourceRequirements(items: Selection[]) {
  const required = new Map<string, Set<string>>();
  const seen = new Set<number>();
  for (const { row, scope } of items) {
    const source = sources.get(row);
    if (!source || !source.scopes.includes(scope) || seen.has(row))
      throw Error("角色预警指标重复或不支持该维度");
    seen.add(row);
    const resources =
      typeof source.resources === "function" ? source.resources(scope) : source.resources;
    if (!Object.keys(resources).length) throw Error("缺少角色预警授权资源");
    for (const [table, fields] of Object.entries(resources)) {
      if (!table || !fields.length || fields.some((f) => !f)) throw Error("缺少角色预警授权字段");
      required.set(table, new Set([...(required.get(table) ?? []), ...fields]));
    }
  }
  return required;
}

const fact = z.object({
  labels: z.array(z.string().trim().min(1).max(200)).min(1).max(2),
  value: z.number().finite().nullable(),
  reason: z.string().trim().min(1).max(500).optional(),
  total: z.number().finite().optional(),
  change: z.number().finite().optional(),
  idleDays: z.number().int().nonnegative().optional(),
  coverageNote: z.string().trim().min(1).max(200).optional(),
});
const result = z.object({
  start: z.iso.date(),
  end: z.iso.date(),
  rows: z.array(fact).max(5000),
});
export async function measureRoles(
  items: Selection[],
  ctx: Pick<RoleContext, "date" | "client" | "signal" | "sql">,
) {
  const cache: RoleContext["cache"] = new Map();
  const results: unknown[] = [];
  let cursor = 0;
  let denied = false;
  async function worker() {
    while (!denied && cursor < items.length) {
      const index = cursor++;
      const { row, scope } = items[index];
      ctx.signal.throwIfAborted();
      const queryRef = randomUUID();
      const dimensions = scope.split("*");
      const source = sources.get(row)!;
      const code = (row >= 172 ? "core-v0.4-row-" : "core-v0.6-row-") + row;
      try {
        const batch = result.parse(
          await source.measure({ ...ctx, row, metric: code, scope, dimensions, cache }),
        );
        ctx.signal.throwIfAborted();
        if (
          batch.end > ctx.date ||
          batch.start > batch.end ||
          batch.rows.some(
            (r) => r.labels.length !== dimensions.length || (r.value === null && !r.reason),
          )
        )
          throw Error("角色预警取数证据不完整");
        results[index] = { code, scope, queryRef, complete: true, ...batch };
      } catch (error) {
        ctx.signal.throwIfAborted();
        const failure = error as { code?: string; message?: string };
        if (
          /权限|授权|拒绝|登录|AUTH|DENIED|ACCESS|FORBIDDEN|PERMISSION|NO_RETURN|LOGIN|NOT_PUBLISHED|SESSION_REJECTED|HTTP_40[13]/i.test(
            [failure?.code, failure?.message].join(" "),
          )
        ) {
          denied = true;
          return;
        }
        const reason =
          failure?.message === "本月暂无完整业务日"
            ? failure.message
            : "取数失败或数据不完整，请核实指标来源和统计期间";
        results[index] = { code, scope, queryRef, complete: false, reason };
      }
    }
  }
  await Promise.all([worker(), worker()]);
  ctx.signal.throwIfAborted();
  return denied ? { allowed: false } : { allowed: true, results };
}
