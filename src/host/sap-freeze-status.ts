import { readSapPlantStatus, sapPlantStatusQuery } from "./sap-material-freeze.ts";

type Environment = "production" | "test";
type System = "p01" | "p99";
type StatusEndpoint = { queryUrl: string; username: string; password: string };
type StatusConfig = Partial<Record<System, StatusEndpoint>>;
export type SapFreezeStatusEnvironments = Partial<Record<Environment, StatusConfig>>;

type Item = { base: string; sku: string };
type PlantStatus =
  | { plant: string; kind: "confirmed"; code: string }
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
  const system = plant === "5001" || plant === "S101" ? "p99" : "p01";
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
) {
  const admitted = new Map<string, string>();
  return {
    observeStock(result: {
      rows?: unknown[];
      returnedColumns?: unknown[];
      rejectedColumns?: unknown[];
    }) {
      if (
        !fields.every((field) => result.returnedColumns?.includes(field)) ||
        fields.some((field) => result.rejectedColumns?.includes(field))
      )
        return;
      for (const row of result.rows ?? []) {
        if (!row || typeof row !== "object") continue;
        const { base, sku, category } = row as Record<string, unknown>;
        if (typeof base !== "string" || typeof sku !== "string" || !skuFormat.test(sku)) continue;
        if (admitted.size >= 50000) admitted.delete(admitted.keys().next().value!);
        admitted.set(
          keyOf({ base: normalizedBase(base), sku }),
          typeof category === "string" ? category.trim() : "",
        );
      }
    },
    async read(input: unknown, signal: AbortSignal) {
      signal.throwIfAborted();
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
        const category = admitted.get(keyOf(item));
        return {
          ...item,
          route: category === undefined ? [] : plantsFor(item.base, category),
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
      signal.throwIfAborted();
      return result;
    },
  };
}
