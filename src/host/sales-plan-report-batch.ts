import type {
  GeaSalesPlanReportRequest,
  GeaSalesPlanReportResult,
  GeaSalesPlanSku,
} from "@cleverc2200/dsh-agent-workbench/sales-plan";
import { packedRowsSql, unpackBusinessRows } from "../html-sql.ts";
import { errorEnvelope } from "./error-envelope.ts";
import { PLUGIN_QUERY_MAX_PAGE_SIZE } from "./plugin-query.ts";
import { keys, object, text } from "./payload.ts";
import {
  nullableText,
  readRows,
  readSalesPlanReportFacts,
  reportScope,
  type ReadSql,
} from "./sales-plan-monthly-report.ts";

type Row = Record<string, unknown>;
type Readers = {
  readDetail: (planId: string, signal: AbortSignal) => Promise<unknown>;
  readSkus: (versionId: string, signal: AbortSignal) => Promise<unknown>;
  fillNames: (rows: Row[], signal: AbortSignal) => Promise<void>;
  periodMonth: (planId: string) => string | undefined;
  sql: ReadSql;
};
type Plan = ReturnType<typeof reportScope> & {
  request: GeaSalesPlanReportRequest;
  skus: GeaSalesPlanSku[];
  detail: Row;
  index: number;
};

const maxPlansPerBatch = 200;
const maxSkuReferencesPerQuery = 7000;
const concurrentPlanReads = 10;
const deniedScope = Symbol("deniedScope");
const denied = (code: string) => code === "GEA_HTTP_403" || code === "SALES_PLAN_FORBIDDEN";
const restricted = new Set([
  "ROW_SCOPE_DENIED",
  "RETURN_SCOPE_INCOMPATIBLE",
  "NO_RETURN_COLUMN_ALLOWED",
]);
const key = (...parts: string[]) => JSON.stringify(parts);

function reportFilter(plans: Plan[], fields: ("base" | "province" | "codes")[]) {
  const parameters: Record<string, string> = {};
  const names = new Map<string, string>();
  const bind = (field: string, value: string) => {
    const id = key(field, value);
    let name = names.get(id);
    if (!name) {
      name = "p" + names.size;
      names.set(id, name);
      parameters[name] = value;
    }
    return ":" + name;
  };
  const conditions = new Set<string>();
  for (const plan of plans) {
    const parts = ["cust_code = " + bind("customer", plan.customer)];
    if (fields.includes("base")) parts.push("belong_base = " + bind("base", plan.base));
    if (fields.includes("province"))
      parts.push("province_region_code = " + bind("province", plan.province));
    if (fields.includes("codes"))
      parts.push(
        "material_code IN (" + plan.codes.map((code) => bind("sku", code)).join(",") + ")",
      );
    conditions.add("(" + parts.join(" AND ") + ")");
  }
  return { where: "(" + [...conditions].join(" OR ") + ")", parameters };
}

function indexRows(rows: Row[], fields: string[], allowed: Set<string>) {
  const index = new Map<string, Row>();
  for (const row of rows) {
    const id = key(...fields.map((field) => text(row[field])));
    if (!allowed.has(id)) throw Error("GEA_INVALID_REPORT_FACTS");
    if (index.has(id)) throw Error("GEA_AMBIGUOUS_REPORT_FACTS");
    index.set(id, row);
  }
  return index;
}

async function dimensions(plans: Plan[], read: ReadSql, signal: AbortSignal) {
  const month = plans[0].month;
  const [year, number] = month.split("-").map(Number);
  const next = new Date(Date.UTC(year, number, 1));
  const before =
    String(next.getUTCFullYear()) + String(next.getUTCMonth() + 1).padStart(2, "0") + "01";
  const bases = reportFilter(plans, ["base"]);
  const dealers = reportFilter(plans, []);
  const missingAreas = plans.filter((p) => p.request.resolveAreaName && p.province);
  const areas = reportFilter(missingAreas, ["province"]);
  const products = plans.filter((p) => p.codes.length);
  const material = reportFilter(products, ["codes"]);
  const inventory = reportFilter(products, ["base", "codes"]);
  const byCustomer = new Set(plans.map((p) => key(p.customer)));
  const byBase = new Set(plans.map((p) => key(p.customer, p.base)));
  const byMaterial = new Set(plans.flatMap((p) => p.codes.map((code) => key(p.customer, code))));
  const byInventory = new Set(
    plans.flatMap((p) => p.codes.map((code) => key(p.customer, p.base, code))),
  );
  const readProducts = async (sql: string, parameters: Record<string, string>) => {
    if (!products.length) return [];
    if (byInventory.size <= PLUGIN_QUERY_MAX_PAGE_SIZE)
      return readRows(read, sql, parameters, signal);
    const packed = packedRowsSql(sql, { keys: ["customer"], order: ["material_code"] });
    return unpackBusinessRows(await readRows(read, packed, parameters, signal)).rows;
  };
  const [gradingRows, dealerRows, areaRows, materialRows, inventoryRows] = await Promise.all([
    readRows(
      read,
      `SELECT DISTINCT CAST(cust_code AS TEXT) AS customer, belong_base, warehouse_group_type FROM agents_sales_target_data_d WHERE ${bases.where} AND bill_date = :month ORDER BY customer,belong_base,warehouse_group_type`,
      { ...bases.parameters, month: month.replace("-", "") },
      signal,
    ),
    readRows(
      read,
      `SELECT DISTINCT CAST(cust_code AS TEXT) AS customer, cust_type,cust_group_name FROM agents_dim_dealer_data_d WHERE ${dealers.where} ORDER BY customer,cust_type,cust_group_name`,
      dealers.parameters,
      signal,
    ),
    !missingAreas.length
      ? []
      : readRows(
          read,
          `SELECT DISTINCT CAST(cust_code AS TEXT) AS customer, province_region_code,region_name FROM agents_dim_dealer_data_d WHERE ${areas.where} ORDER BY customer,province_region_code,region_name`,
          areas.parameters,
          signal,
        ),
    readProducts(
      `SELECT DISTINCT CAST(cust_code AS TEXT) AS customer,material_code,material_group,material_group_name FROM agents_dim_cust_sales_material_detail_d WHERE ${material.where} ORDER BY customer,material_code,material_group,material_group_name`,
      material.parameters,
    ),
    readProducts(
      `SELECT customer,belong_base,material_code,inventory_org FROM (
      SELECT CAST(cust_code AS TEXT) AS customer,belong_base,material_code,inventory_org,
        ROW_NUMBER() OVER(PARTITION BY cust_code,belong_base,material_code ORDER BY
          CASE WHEN inventory_org IS NULL OR TRIM(inventory_org) = '' THEN 1 ELSE 0 END,
          COUNT(*) DESC,MAX(act_ship_date) DESC,inventory_org ASC) AS org_rank
      FROM agents_scm_cust_deliv_daily_di WHERE ${inventory.where} AND act_ship_date < :before
      GROUP BY cust_code,belong_base,material_code,inventory_org
    ) ranked WHERE org_rank=1 ORDER BY customer,belong_base,material_code`,
      { ...inventory.parameters, before },
    ),
  ]);
  const grading = indexRows(gradingRows, ["customer", "belong_base"], byBase);
  const dealer = indexRows(dealerRows, ["customer"], byCustomer);
  const materials = indexRows(materialRows, ["customer", "material_code"], byMaterial);
  const inventories = indexRows(
    inventoryRows,
    ["customer", "belong_base", "material_code"],
    byInventory,
  );
  const missing = plans.filter((p) =>
    p.codes.some((code) => !inventories.has(key(p.customer, p.base, code))),
  );
  const fallback = reportFilter(missing, ["base"]);
  const baseRows = missing.length
    ? await readRows(
        read,
        `SELECT customer,belong_base,inventory_org FROM (
    SELECT CAST(cust_code AS TEXT) AS customer,belong_base,inventory_org,
      ROW_NUMBER() OVER(PARTITION BY cust_code,belong_base ORDER BY COUNT(*) DESC,MAX(act_ship_date) DESC,inventory_org ASC) AS org_rank
    FROM agents_scm_cust_deliv_daily_di WHERE ${fallback.where} AND act_ship_date < :before
      AND inventory_org IS NOT NULL AND TRIM(inventory_org) <> ''
    GROUP BY cust_code,belong_base,inventory_org
  ) ranked WHERE org_rank=1 ORDER BY customer,belong_base`,
        { ...fallback.parameters, before },
        signal,
      )
    : [];
  const baseOrgs = indexRows(
    baseRows,
    ["customer", "belong_base"],
    new Set(missing.map((p) => key(p.customer, p.base))),
  );
  const allowedAreas = new Set(missingAreas.map((p) => key(p.customer, p.province)));
  const areaNames = new Map<string, Set<string>>();
  for (const row of areaRows) {
    const id = key(text(row.customer), text(row.province_region_code));
    if (!allowedAreas.has(id)) throw Error("GEA_INVALID_REPORT_FACTS");
    const name = nullableText(row.region_name);
    const names = areaNames.get(id) ?? new Set<string>();
    if (name) names.add(name);
    areaNames.set(id, names);
  }
  return plans.map(({ customer, base, province, codes, request }) => {
    const grade = grading.get(key(customer, base));
    const group = dealer.get(key(customer));
    const names = areaNames.get(key(customer, province));
    const fields = {
      grading: grade ? nullableText(grade.warehouse_group_type) : null,
      customerType: group ? nullableText(group.cust_type) : null,
      customerGroup: group ? nullableText(group.cust_group_name) : null,
    };
    return {
      planId: request.planId,
      versionId: request.versionId,
      month,
      ...(request.resolveAreaName
        ? { fallbackAreaName: names?.size === 1 ? [...names][0] : null }
        : {}),
      rows: codes.map((skuCode) => {
        const material = materials.get(key(customer, skuCode));
        const org =
          inventories.get(key(customer, base, skuCode)) ?? baseOrgs.get(key(customer, base));
        return {
          skuCode,
          ...fields,
          materialGroupCode: material ? nullableText(material.material_group) : null,
          materialGroupName: material ? nullableText(material.material_group_name) : null,
          inventoryOrganization: org ? nullableText(org.inventory_org) : null,
        };
      }),
    };
  });
}

async function forEachLimited<T>(
  items: T[],
  limit: number,
  signal: AbortSignal,
  work: (item: T, index: number) => Promise<void>,
) {
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(items.length, limit) }, async () => {
      while (next < items.length) {
        signal.throwIfAborted();
        const index = next++;
        await work(items[index], index);
      }
    }),
  );
}

export async function readSalesPlanReportBatch(
  query: Row,
  readers: Readers,
  caller: AbortSignal,
): Promise<GeaSalesPlanReportResult[]> {
  caller.throwIfAborted();
  const month = text(query.month);
  if (
    !/^\d{4}-(0[1-9]|1[0-2])$/.test(month) ||
    !Array.isArray(query.plans) ||
    !query.plans.length ||
    query.plans.length > maxPlansPerBatch
  )
    throw Error("INVALID_QUERY");
  const plans = new Set<string>();
  const versions = new Set<string>();
  const requests = query.plans.map((entry): GeaSalesPlanReportRequest => {
    const row = object(entry);
    keys(row, ["planId", "versionId", "resolveAreaName"]);
    const planId = text(row.planId);
    const versionId = text(row.versionId);
    if (
      readers.periodMonth(planId) !== month ||
      plans.has(planId) ||
      versions.has(versionId) ||
      (row.resolveAreaName !== undefined && row.resolveAreaName !== true)
    )
      throw Error("INVALID_QUERY");
    plans.add(planId);
    versions.add(versionId);
    return { planId, versionId, ...(row.resolveAreaName ? { resolveAreaName: true } : {}) };
  });
  const stop = new AbortController();
  const signal = AbortSignal.any([caller, stop.signal]);
  const authorized: Plan[] = [];
  const results: GeaSalesPlanReportResult[] = [];
  try {
    await forEachLimited(requests, concurrentPlanReads, signal, async (request, index) => {
      const { planId, versionId } = request;
      const read = async (pending: Promise<unknown>) => {
        try {
          return await pending;
        } catch (error) {
          signal.throwIfAborted();
          if (denied(errorEnvelope(error).code)) return deniedScope;
          throw error;
        }
      };
      const [detail, skus] = await Promise.all([
        read(readers.readDetail(planId, signal)),
        read(readers.readSkus(versionId, signal)),
      ]);
      if (detail === deniedScope || skus === deniedScope) {
        results[index] = { planId, versionId, status: "denied" };
        return;
      }
      const record = object(detail);
      const scope = reportScope(request, record, readers.periodMonth);
      const codes = new Set(scope.codes);
      if (
        !Array.isArray(skus) ||
        skus.length !== codes.size ||
        skus.some((item) => {
          const sku = object(item);
          return sku.versionId !== versionId || !codes.delete(text(sku.skuCode));
        })
      )
        throw Error("GEA_INCOMPLETE_COLLECTION");
      authorized[index] = { ...scope, request, skus, detail: record, index };
    });
    signal.throwIfAborted();
    const readable = authorized.filter(Boolean);
    if (!readable.length) return results;
    const groups: Plan[][] = [];
    let units = 0;
    for (const plan of readable) {
      if (!groups.length || units + plan.codes.length > maxSkuReferencesPerQuery) {
        groups.push([]);
        units = 0;
      }
      groups[groups.length - 1].push(plan);
      units += plan.codes.length;
    }
    const isolated = async (plan: Plan) => {
      const { index, request, skus } = plan;
      const { planId, versionId } = request;
      try {
        const facts = await readSalesPlanReportFacts(
          request,
          async () => plan.detail,
          readers.sql,
          readers.periodMonth,
          signal,
        );
        results[index] = { planId, versionId, status: "complete", skus, facts };
      } catch (error) {
        signal.throwIfAborted();
        const code = errorEnvelope(error).code;
        if (restricted.has(code))
          results[index] = { planId, versionId, status: "restricted", skus };
        else if (denied(code)) results[index] = { planId, versionId, status: "denied" };
        else throw error;
      }
    };
    await Promise.all([
      readers.fillNames(
        readable.flatMap((plan) => plan.skus),
        signal,
      ),
      forEachLimited(groups, 2, signal, async (group) => {
        if (group.length === 1) return isolated(group[0]);
        const batch = new AbortController();
        try {
          const facts = await dimensions(
            group,
            readers.sql,
            AbortSignal.any([batch.signal, signal]),
          );
          group.forEach(({ index, request: { planId, versionId }, skus }, i) => {
            results[index] = { planId, versionId, status: "complete", skus, facts: facts[i] };
          });
        } catch (error) {
          batch.abort(error);
          signal.throwIfAborted();
          const code = errorEnvelope(error).code;
          if (!restricted.has(code) && !denied(code)) throw error;
          await forEachLimited(group, 4, signal, isolated);
        }
      }),
    ]);
    signal.throwIfAborted();
    return results;
  } catch (error) {
    stop.abort(error);
    throw error;
  }
}
