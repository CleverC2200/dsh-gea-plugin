import { isSapOperator } from "./sap-production-catalog.ts";
import {
  readSapPlantStatus,
  sapPlantStatusQuery,
  sapPlantStatusUpdate,
} from "./sap-material-freeze.ts";

type Environment = "production" | "test";
type System = "p01" | "p99";
type StatusEndpoint = {
  queryUrl: string;
  updateUrl?: string;
  username: string;
  password: string;
};
type Product = { base: string; sku: string; name: string };
type StatusConfig = Partial<Record<System, StatusEndpoint>> & {
  mode?: "catalog" | "turnover";
  products?: readonly Product[];
  operators?: readonly string[];
};
export type SapFreezeStatusEnvironments = Partial<Record<Environment, StatusConfig>>;
export const sapFreezeOperatePermission = "gea:sap:material-status:operate";

type Item = { base: string; sku: string };
type PlantStatus =
  | { plant: string; kind: "confirmed"; code: string; canChange?: true }
  | { plant: string; kind: "unavailable" | "failed" };
const p01Plants = new Map([
  ["郑州", "3001"],
  ["华东", "6001"],
  ["华南", "7001"],
  ["西南", "8001"],
  ["遂平", "9001"],
]);
const normalizedBase = (base: string) => base.trim().replace(/基地$/u, "");
const keyOf = ({ base, sku }: Item) => JSON.stringify([base, sku]);
const skuFormat = /^[A-Z0-9_-]{1,40}$/u;
const fields = ["base", "sku", "category"] as const;
const statusSystem = (plant: string): System =>
  plant === "5001" || plant === "S101" ? "p99" : "p01";
const pendingChanges = new Set<string>();

function plantsFor(base: string, category: string) {
  const plant = p01Plants.get(base);
  if (!plant) return [];
  if (base === "郑州" && ["调理肉", "调理肉制品"].includes(category)) return [plant, "S101"];
  return base === "遂平" ? [plant, "5001"] : [plant];
}

function queryEndpoint(config: StatusEndpoint, system: System) {
  const url = new URL(config.queryUrl);
  const method = system === "p99" ? "zmm_material_get_mmsta_p99" : "zmm_material_get_mmsta";
  if (
    !["http:", "https:"].includes(url.protocol) ||
    !url.pathname.endsWith("/" + method) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    !config.username ||
    config.username.includes(":") ||
    !config.password
  )
    throw Error("SAP 状态查询配置无效");
  return url;
}

export async function querySapFreezeStatus(
  config: StatusConfig | undefined,
  plant: string,
  sku: string,
  signal: AbortSignal,
  request: typeof fetch = fetch,
): Promise<PlantStatus> {
  signal.throwIfAborted();
  const system = statusSystem(plant);
  const endpoint = config?.[system];
  if (!endpoint) return { plant, kind: "unavailable" };
  try {
    const response = await request(queryEndpoint(endpoint, system), {
      method: "POST",
      redirect: "error",
      signal: AbortSignal.any([signal, AbortSignal.timeout(4500)]),
      headers: {
        "Content-Type": "application/json",
        Authorization:
          "Basic " + Buffer.from(endpoint.username + ":" + endpoint.password).toString("base64"),
      },
      body: JSON.stringify(sapPlantStatusQuery({ plant, sku })),
    });
    signal.throwIfAborted();
    if (!response.ok) return { plant, kind: "failed" };
    const code = readSapPlantStatus(await response.json());
    signal.throwIfAborted();
    return code === "" || /^[A-Z0-9]{1,2}$/u.test(code)
      ? { plant, kind: "confirmed", code }
      : { plant, kind: "failed" };
  } catch {
    signal.throwIfAborted();
    return { plant, kind: "failed" };
  }
}

export function createFreezeStatusScope(
  query: (plant: string, sku: string, signal: AbortSignal) => Promise<PlantStatus>,
  config?: StatusConfig,
  operator?: string,
  request: typeof fetch = fetch,
  authorizeOperator?: (signal: AbortSignal) => Promise<boolean>,
  environment?: Environment,
  changeProxy?: (
    plant: string,
    sku: string,
    action: "freeze" | "unfreeze",
    signal: AbortSignal,
  ) => Promise<{ kind: "updated" | "unchanged"; plant: string; sku: string; code: string }>,
  daily?: (payload: Record<string, unknown>, signal: AbortSignal) => Promise<any>,
) {
  const production = environment === "production";
  if (production) config = { mode: "turnover" };
  const admitted = new Map<string, string>();
  const dailyItems = new Set<string>();
  const catalogMode = config?.mode === "catalog";
  const products = new Map<string, Product>();
  for (const entry of Array.isArray(config?.products) ? config.products : []) {
    if (
      typeof entry?.base !== "string" ||
      typeof entry.sku !== "string" ||
      typeof entry.name !== "string"
    )
      continue;
    const product = {
      base: normalizedBase(entry.base),
      sku: entry.sku.trim(),
      name: entry.name.trim(),
    };
    if (p01Plants.has(product.base) && skuFormat.test(product.sku) && product.name)
      products.set(keyOf(product), product);
  }
  function route(item: Item) {
    const key = keyOf(item);
    const category = admitted.get(key);
    return (!catalogMode || products.has(key)) && category !== undefined
      ? plantsFor(item.base, category)
      : [];
  }
  function writeEndpoint(plant: string) {
    const system = statusSystem(plant);
    const endpoint = config?.[system];
    if (!endpoint?.updateUrl) return;
    try {
      const read = queryEndpoint(endpoint, system);
      const write = new URL(endpoint.updateUrl);
      const method =
        system === "p99" ? "zmm_material_change_mmsta_p99" : "zmm_material_change_mmsta";
      if (
        write.origin === read.origin &&
        !write.username &&
        !write.password &&
        !write.search &&
        !write.hash &&
        write.pathname === read.pathname.replace(/zmm_material_get_mmsta(?:_p99)?$/u, method)
      )
        return { write, endpoint };
    } catch {
      return;
    }
  }
  async function canOperate(signal: AbortSignal) {
    if (!operator) return false;
    if (production && (!isSapOperator(operator) || !authorizeOperator)) return false;
    if (config?.operators !== undefined || !authorizeOperator) {
      if (!Array.isArray(config?.operators) || !config.operators.includes(operator)) return false;
    }
    return authorizeOperator ? authorizeOperator(signal) : true;
  }
  return {
    observeStock(
      result: {
        rows?: unknown[];
        returnedColumns?: unknown[];
        rejectedColumns?: unknown[];
      },
      reset = false,
    ) {
      if (reset) admitted.clear();
      if (
        !fields.every((field) => result.returnedColumns?.includes(field)) ||
        fields.some((field) => result.rejectedColumns?.includes(field))
      )
        return;
      for (const row of result.rows ?? []) {
        if (!row || typeof row !== "object") continue;
        const { base, sku, category } = row as Record<string, unknown>;
        if (typeof base !== "string" || typeof sku !== "string" || !skuFormat.test(sku)) continue;
        const normalized = normalizedBase(base);
        const key = keyOf({ base: normalized, sku });
        if (production && !p01Plants.has(normalized)) continue;
        if (catalogMode && !products.has(key)) continue;
        if (admitted.size >= 50000 && !admitted.has(key))
          admitted.delete(admitted.keys().next().value!);
        admitted.set(key, typeof category === "string" ? category.trim() : "");
      }
    },
    async read(input: unknown, signal: AbortSignal) {
      signal.throwIfAborted();
      if (production && !(await canOperate(signal)))
        throw Error("当前账号无权查看周转天数冻结产品");
      signal.throwIfAborted();
      if (
        input &&
        typeof input === "object" &&
        "operation" in input &&
        input.operation === "catalog"
      ) {
        if (!catalogMode)
          return {
            mode: "turnover",
            ...(environment && { visible: true }),
            ...(production && { managed: true }),
            ...(production && daily && { daily: true }),
          };
        return {
          mode: "catalog",
          ...(environment && { visible: true }),
          products: [...products]
            .filter(([key]) => admitted.has(key))
            .map(([, product]) => product),
        };
      }
      if (production && daily) {
        const args = input as { operation?: string; bases?: unknown; revision?: unknown };
        if (
          args?.operation !== "daily" ||
          !Array.isArray(args.bases) ||
          !args.bases.every((b) => typeof b === "string")
        )
          throw Error("请刷新库存清单");
        const bases = [...new Set(args.bases.map(normalizedBase).filter((b) => p01Plants.has(b)))];
        const result = await daily(
          {
            operation: "sap-daily-list",
            bases,
            revision: typeof args.revision === "string" ? args.revision : undefined,
          },
          signal,
        );
        if (result.kind === "ready") {
          if (
            !Array.isArray(result.rows) ||
            !result.rows.every((r: Item) => bases.includes(r.base) && skuFormat.test(r.sku))
          )
            throw Error("清单超出授权范围");
          dailyItems.clear();
          for (const row of result.rows) {
            for (const p of row.plants) {
              if (
                !plantsFor(row.base, row.category ?? "").includes(p.plant) ||
                !["", "04"].includes(p.code)
              )
                throw Error("工厂范围无效");
              if (p.canChange === true)
                dailyItems.add(
                  JSON.stringify([
                    result.batchId,
                    row.base,
                    row.sku,
                    p.plant,
                    p.version,
                    p.code === "" ? "freeze" : "unfreeze",
                  ]),
                );
            }
          }
        } else if (!["updating", "same", "failed", "empty"].includes(result.kind))
          throw Error("批次状态无效");
        if (result.kind !== "ready" && result.kind !== "same") dailyItems.clear();
        return result;
      }
      if (!Array.isArray(input) || input.length > 10) throw Error("SAP 状态查询范围无效");
      const rows = input.map((value: unknown) => {
        if (!value || typeof value !== "object") throw Error("SAP 状态查询参数无效");
        const { base, sku } = value as Partial<Item>;
        if (
          typeof base !== "string" ||
          base.length > 40 ||
          typeof sku !== "string" ||
          !skuFormat.test(sku)
        )
          throw Error("SAP 状态查询参数无效");
        const item = { base: normalizedBase(base), sku };
        return {
          ...item,
          route: route(item),
        };
      });
      const work = rows.flatMap(({ sku, route }, row) =>
        route.map((plant) => ({ sku, row, plant })),
      );
      const result = rows.map(({ route: _route, ...item }) => ({
        ...item,
        plants: [] as PlantStatus[],
      }));
      for (let offset = 0; offset < work.length; offset += 6) {
        signal.throwIfAborted();
        const receipts = await Promise.all(
          work.slice(offset, offset + 6).map(async ({ sku, row, plant }) => ({
            row,
            status: await query(plant, sku, signal),
          })),
        );
        for (const { row, status } of receipts) result[row].plants.push(status);
      }
      const actionable = (
        status: PlantStatus,
      ): status is Extract<PlantStatus, { kind: "confirmed" }> =>
        status.kind === "confirmed" &&
        (status.code === "" || status.code === "04") &&
        (production
          ? Boolean(changeProxy && status.canChange)
          : Boolean(writeEndpoint(status.plant)));
      if (
        (production || catalogMode) &&
        result.some(({ plants }) => plants.some(actionable)) &&
        (production || (await canOperate(signal)))
      ) {
        for (const row of result) {
          row.plants = row.plants.map((status) =>
            actionable(status) ? { ...status, canChange: true } : status,
          );
        }
      }
      signal.throwIfAborted();
      return result;
    },
    async change(input: unknown, signal: AbortSignal) {
      signal.throwIfAborted();
      if (!production && !catalogMode) throw Error("当前未启用 SAP 指定产品清单");
      if (!input || typeof input !== "object" || !("action" in input) || !("item" in input))
        throw Error("SAP 参数无效");
      const { action, item } = input;
      if (production && daily) {
        if (
          (action !== "freeze" && action !== "unfreeze") ||
          !item ||
          typeof item !== "object" ||
          !(await canOperate(signal))
        )
          throw Error("SAP 操作无效");
        const { plant, sku, base, batchId, version } = item as Record<string, unknown>;
        if (
          typeof batchId !== "string" ||
          typeof version !== "string" ||
          typeof sku !== "string" ||
          !skuFormat.test(sku) ||
          typeof base !== "string" ||
          typeof plant !== "string" ||
          !dailyItems.has(JSON.stringify([batchId, base, sku, plant, version, action]))
        )
          throw Error("请重新加载批次");
        const receipt = await daily(
          { operation: "sap-daily-change", plant, sku, base, batchId, version, action },
          signal,
        );
        if (
          receipt.kind !== "updated" ||
          receipt.sku !== sku ||
          receipt.plant !== plant ||
          receipt.code !== (action === "freeze" ? "04" : "")
        )
          throw Error("状态已变化，请重新查询");
        return receipt;
      }
      if ((action !== "freeze" && action !== "unfreeze") || !item || typeof item !== "object")
        throw Error("SAP 参数无效");
      const { base, sku, plant } = item as Partial<Item & { plant: string }>;
      if (
        typeof base !== "string" ||
        typeof sku !== "string" ||
        typeof plant !== "string" ||
        !route({ base: normalizedBase(base), sku }).includes(plant)
      )
        throw Error("工厂与产品组合不在当前授权的 SAP 清单");
      const destination = writeEndpoint(plant);
      if (!(production ? changeProxy : destination) || !(await canOperate(signal)))
        throw Error("当前账号未配置该 SAP 工厂的变更权限");
      const next = action === "freeze" ? "04" : "";
      const previous = action === "freeze" ? "" : "04";
      const material = { plant, sku };
      const key = `${destination?.write.origin ?? "proxy"}/${plant}/${sku}`;
      if (pendingChanges.has(key)) throw Error("这条 SAP 物料正在处理，请稍后查询");
      pendingChanges.add(key);
      try {
        const current = await query(plant, sku, signal);
        if (current.kind !== "confirmed") throw Error("未能确认 SAP 当前状态");
        if (current.code === next) return { kind: "unchanged", ...material, code: next };
        if (current.code !== previous) throw Error("SAP 当前状态不允许此操作");
        signal.throwIfAborted();
        if (production) {
          if (!changeProxy || !current.canChange)
            throw Error("当前账号未配置该 SAP 工厂的变更权限");
          return await changeProxy(plant, sku, action, signal);
        }
        if (!destination) throw Error("SAP 服务不可用");
        const { endpoint, write } = destination;
        try {
          const response = await request(write, {
            method: "POST",
            redirect: "error",
            signal: AbortSignal.any([signal, AbortSignal.timeout(4500)]),
            headers: {
              "Content-Type": "application/json",
              Authorization:
                "Basic " +
                Buffer.from(endpoint.username + ":" + endpoint.password).toString("base64"),
            },
            body: JSON.stringify(sapPlantStatusUpdate(material, next)),
          });
          await response.body?.cancel();
        } catch {
          signal.throwIfAborted();
        }
        const result = await query(plant, sku, signal);
        if (result.kind !== "confirmed" || result.code !== next)
          throw Error("SAP 未确认变更，请重新查询状态");
        return { kind: "updated", ...material, code: next };
      } finally {
        pendingChanges.delete(key);
      }
    },
  };
}
