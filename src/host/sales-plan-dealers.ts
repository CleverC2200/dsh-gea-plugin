import { object, text } from "./payload.ts";
import { PLUGIN_QUERY_MAX_PAGE_SIZE } from "./plugin-query.ts";
import type { ReadSql } from "./sales-plan-monthly-report.ts";

const directorySql = `SELECT CAST(d.cust_code AS TEXT) AS customer, d.cust_status, d.cust_name,
 d.belong_base, d.region_code, d.region_name, d.province_region_code, d.province_region_name,
 d.sales_group_code, d.sales_group_name, CAST(t.sales_target_amt AS TEXT) AS monthly_target
 FROM agents_dim_dealer_data_d d LEFT JOIN agents_sales_target_data_d t
 ON d.cust_code=t.cust_code AND d.belong_base=t.belong_base AND d.region_code=t.region_code
 AND d.province_region_code=t.province_region_code AND d.sales_group_code=t.sales_group_code
 AND t.bill_date=:month WHERE d.cust_type=:type AND d.cust_status IN (:enabled,:thawed)
 ORDER BY d.cust_code`;

const field = (value: unknown) => {
  if (value == null || value === "") return null;
  return text(value).trim();
};

function dealer(value: unknown) {
  const row = object(value);
  const dealerCode = text(row.customer);
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,95}$/.test(dealerCode)) throw Error("GEA_INVALID_CUSTOMER");
  if (typeof row.cust_status !== "string" || !row.cust_status.trim())
    throw Error("GEA_DEALER_STATUS_MISSING");
  const target = row.monthly_target;
  const amount =
    typeof target === "string" && /^\d{1,16}(?:\.\d{1,2}0*)?$/.test(target)
      ? target.replace(/(\.\d\d)0+$/, "$1")
      : null;
  return {
    monthlyTargetAmount: amount,
    targetIssue: target != null && amount == null ? "INVALID" : null,
    dealerStatus: row.cust_status.trim(),
    dealerCode,
    dealerName: field(row.cust_name),
    baseName: field(row.belong_base),
    areaCode: field(row.region_code),
    areaName: field(row.region_name),
    provinceCode: field(row.province_region_code),
    provinceName: field(row.province_region_name),
    orgCode: field(row.sales_group_code),
    orgName: field(row.sales_group_name),
  };
}

type Period = { periodId: string; planTypeCode: string };

export function activeDealers<T extends { dealerStatus: string }>(month: string, directory: T[]) {
  const dealers = directory.filter(
    ({ dealerStatus }) => dealerStatus === "启用" || dealerStatus === "解冻",
  );
  return { month, total: dealers.length, dealers };
}

const authorizationBatchSize = 500;
const concurrency = 4;

async function parallel(count: number, run: (index: number) => Promise<void>) {
  let next = 0;
  const worker = async () => {
    while (next < count) await run(next++);
  };
  await Promise.all(Array.from({ length: Math.min(count, concurrency) }, worker));
}

export async function salesPlanDealers(
  month: string,
  periods: Period[],
  read: ReadSql,
  check: (period: Period, codes: string[], signal: AbortSignal) => Promise<unknown>,
  caller: AbortSignal,
) {
  if (!periods.length) throw Error("GEA_PLAN_PERIOD_MISSING");
  const cancel = new AbortController();
  const signal = AbortSignal.any([caller, cancel.signal]);
  const size = PLUGIN_QUERY_MAX_PAGE_SIZE;
  const readPage = async (index: number, expected?: number) => {
    signal.throwIfAborted();
    const page = object(
      await read(
        {
          sql: directorySql,
          parameters: {
            type: "jxs",
            month: month.replace("-", ""),
            enabled: "启用",
            thawed: "解冻",
          },
          pageNo: index + 1,
          pageSize: size,
          includeTotal: true,
        },
        signal,
      ),
    );
    signal.throwIfAborted();
    if (
      typeof page.total !== "number" ||
      !Number.isSafeInteger(page.total) ||
      page.total < 0 ||
      (expected !== undefined && page.total !== expected) ||
      !Array.isArray(page.rows) ||
      page.rows.length !== Math.min(size, page.total - index * size) ||
      (page.rejectedColumns !== undefined &&
        (!Array.isArray(page.rejectedColumns) || page.rejectedColumns.length))
    )
      throw Error("GEA_INCOMPLETE_COLLECTION");
    return { total: page.total, dealers: page.rows.map(dealer) };
  };
  const authorize = async (codes: string[]) => {
    for (const period of periods) {
      signal.throwIfAborted();
      const results = await check(period, codes, signal);
      signal.throwIfAborted();
      if (!Array.isArray(results) || results.length !== codes.length)
        throw Error("GEA_DEALER_SCOPE_INCOMPLETE");
      for (const [index, result] of results.entries()) {
        const row = object(result);
        if (
          row.cust_code !== codes[index] ||
          typeof row.submitted !== "boolean" ||
          (row.periodId != null && String(row.periodId) !== period.periodId) ||
          (row.planTypeCode != null && row.planTypeCode !== period.planTypeCode)
        )
          throw Error("GEA_DEALER_SCOPE_MISMATCH");
      }
    }
  };
  try {
    const first = await readPage(0);
    const total = first.total;
    if (!total) return { month, total, dealers: [] };
    const pages = [first.dealers];
    const codes = first.dealers.map((row) => row.dealerCode);
    if (new Set(codes).size !== codes.length) throw Error("GEA_DUPLICATE_DEALER");
    await authorize(codes);
    await parallel(Math.ceil(total / size) - 1, async (i) => {
      pages[i + 1] = (await readPage(i + 1, total)).dealers;
    });
    const dealers = pages.flat();
    const allCodes = dealers.map((row) => row.dealerCode);
    if (new Set(allCodes).size !== total) throw Error("GEA_DUPLICATE_DEALER");
    await parallel(Math.ceil((total - codes.length) / authorizationBatchSize), (i) => {
      const offset = codes.length + i * authorizationBatchSize;
      return authorize(allCodes.slice(offset, offset + authorizationBatchSize));
    });
    signal.throwIfAborted();
    return activeDealers(month, dealers);
  } finally {
    cancel.abort();
  }
}
