import type { FreezeCandidate, FreezeSource } from "./sap-material-freeze.ts";

type StockSnapshot = {
  date: string;
  rows: readonly Omit<FreezeCandidate, "plant">[];
};

export function bindM099FreezeSource(
  stockBase: string,
  readStock: (bases: string[], signal: AbortSignal) => Promise<StockSnapshot>,
  signal: AbortSignal,
): () => Promise<FreezeSource> {
  if (!stockBase.trim() || stockBase !== stockBase.trim())
    throw Error("请配置 M099 在库存汇总中的基地名称");

  return async () => {
    signal.throwIfAborted();
    const { date, rows } = await readStock([stockBase], signal);
    signal.throwIfAborted();
    if (rows.some((row) => row.base !== stockBase))
      throw Error("库存汇总返回了 M099 映射之外的基地");
    return {
      stockDate: date,
      candidates: rows.map((row) => ({ ...row, plant: "M099" })),
    };
  };
}
