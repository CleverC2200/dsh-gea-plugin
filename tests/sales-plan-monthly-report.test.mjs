import { workbenchRoot } from "./fixtures/workbench-source.mjs";
import { resolve } from "node:path";
import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { build } from "esbuild";

const bundle = await build({
  entryPoints: ["src/host/sales-plan-monthly-report.ts"],
  bundle: true,
  write: false,
  format: "esm",
  platform: "node",
});
const { readSalesPlanReportFacts: read } = await import(
  "data:text/javascript;base64," + Buffer.from(bundle.outputFiles[0].contents).toString("base64")
);
const query = { planId: "p1", versionId: "v1" };
const signal = () => new AbortController().signal;
const detail = (codes = ["1001"]) => ({
  currentVersion: {
    id: "v1",
    planId: "p1",
    dealerCode: "c1",
    baseName: "base1",
    provinceCode: "0005",
    effective: true,
  },
  skus: codes.map((skuCode) => ({ skuCode, versionId: "v1" })),
});

function fixture(t) {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  db.exec(`
    CREATE TABLE agents_sales_target_data_d(cust_code TEXT,belong_base TEXT,bill_date TEXT,warehouse_group_type TEXT);
    CREATE TABLE agents_dim_dealer_data_d(cust_code TEXT,cust_type TEXT,cust_group_name TEXT,province_region_code TEXT,region_name TEXT);
    CREATE TABLE agents_dim_cust_sales_material_detail_d(cust_code TEXT,material_code TEXT,material_group TEXT,material_group_name TEXT);
    CREATE TABLE agents_scm_cust_deliv_daily_di(cust_code TEXT,belong_base TEXT,material_code TEXT,act_ship_date TEXT,inventory_org TEXT,act_dl_qty REAL);
    INSERT INTO agents_sales_target_data_d VALUES('c1','base1','202610','FACTORY_WH');
    INSERT INTO agents_dim_dealer_data_d VALUES('c1','dealer','group1','0005','华南经销大区');
    INSERT INTO agents_dim_cust_sales_material_detail_d VALUES('c1','1001','group-code','material-group');
  `);
  const calls = [];
  const sql = async (input, active) => {
    active.throwIfAborted();
    assert.doesNotMatch(input.sql, /\bLIMIT\s+\d+/i);
    calls.push(input);
    const all = db.prepare(input.sql).all(input.parameters);
    return {
      rows: all.slice((input.pageNo - 1) * input.pageSize, input.pageNo * input.pageSize),
      total: all.length,
      rejectedColumns: [],
    };
  };
  return { db, sql, calls };
}

test("report inventory ranks shipment record count, then latest date, then name within authorized customer base SKU", async (t) => {
  const { db, sql, calls } = fixture(t);
  const insert = db.prepare("INSERT INTO agents_scm_cust_deliv_daily_di VALUES(?,?,?,?,?,?)");
  for (const row of [
    ["1001", "20261001", "A", 1],
    ["1001", "20261001", "A", 1],
    ["1001", "20261002", "A", 1],
    ["1001", "20261003", "B", 1000],
    ["1001", "20261003", "B", 1000],
    ["1002", "20261001", "A", 1],
    ["1002", "20261003", "B", 1],
    ["1003", "20261001", "B", 1],
    ["1003", "20261001", "A", 1],
    ["1004", "20261001", "old", 1],
    ["1004", "20261101", "future", 1],
    ["1005", "20261001", null, 1],
    ["1005", "20261001", "", 1],
  ])
    insert.run("c1", "base1", ...row);
  for (let i = 0; i < 10; i++) insert.run("other", "base1", "1001", "20261010", "outside", 1);
  for (let i = 0; i < 10; i++) insert.run("c1", "other", "1001", "20261010", "outside", 1);
  const result = await read(
    query,
    async () => detail(["1001", "1002", "1003", "1004", "1005"]),
    sql,
    () => "2026-10",
    signal(),
  );
  assert.deepEqual(
    result.rows.map((row) => row.inventoryOrganization),
    ["A", "B", "A", "old", null],
  );
  assert.equal(result.rows[0].grading, "FACTORY_WH");
  assert.equal(result.rows[0].customerType, "dealer");
  assert.equal(result.rows[0].customerGroup, "group1");
  assert.equal(result.rows[0].materialGroupCode, "group-code");
  assert.equal(result.rows[1].materialGroupName, null);
  assert.equal(calls.length, 4);
  assert(calls.every((call) => call.includeTotal && call.parameters.customer === "c1"));
  assert.equal(Object.hasOwn(result, "fallbackAreaName"), false);

  for (let i = 0; i < 6; i++) insert.run("c1", "base1", "0999", "20261002", "baseInventory", 1);
  insert.run("c1", "base1", "1006", "20261101", "future", 1);
  const withFallback = await read(
    query,
    async () => detail(["1001", "1005", "1006", "1007"]),
    sql,
    () => "2026-10",
    signal(),
  );
  assert.deepEqual(
    withFallback.rows.map((row) => row.inventoryOrganization),
    ["A", null, "baseInventory", "baseInventory"],
  );
  assert.deepEqual(calls.at(-1).parameters, { customer: "c1", base: "base1", before: "20261101" });
});

test("report facts consume all SKU batches with explicit null for successful empty lookups", async (t) => {
  const { sql, calls } = fixture(t);
  const codes = Array.from({ length: 201 }, (_, index) => String(1001 + index));
  const result = await read(
    query,
    async () => detail(codes),
    sql,
    () => "2026-10",
    signal(),
  );
  assert.equal(result.rows.length, 201);
  assert.equal(result.rows.at(-1).inventoryOrganization, null);
  assert.equal(calls.length, 7);
  assert.equal(calls.filter((call) => call.sql.includes("GROUP BY inventory_org")).length, 1);
});

test("report only fills area names that uniquely match the authorized customer and province", async (t) => {
  const { db, sql, calls } = fixture(t);
  db.exec(`
    INSERT INTO agents_dim_dealer_data_d VALUES('c1','dealer','group1','0006','华东经销大区');
    INSERT INTO agents_dim_dealer_data_d VALUES('other','dealer','group1','0005','另一个大区');
    INSERT INTO agents_dim_dealer_data_d VALUES('c1','dealer','group1','0005',' 华南经销大区 ');
  `);
  const resolve = (readDetail = async () => detail()) =>
    read({ ...query, resolveAreaName: true }, readDetail, sql, () => "2026-10", signal());
  assert.equal((await resolve()).fallbackAreaName, "华南经销大区");
  assert.deepEqual(calls.find((call) => call.sql.includes("region_name")).parameters, {
    customer: "c1",
    province: "0005",
  });
  db.exec(
    "INSERT INTO agents_dim_dealer_data_d VALUES('c1','dealer','group1','0005','冲突的大区')",
  );
  assert.equal((await resolve()).fallbackAreaName, null);
  const missingProvince = detail();
  missingProvince.currentVersion.provinceCode = null;
  calls.length = 0;
  assert.equal((await resolve(async () => missingProvince)).fallbackAreaName, null);
  assert.equal(
    calls.some((call) => call.sql.includes("region_name")),
    false,
  );
});

test("denied, stale or mismatched report detail never reaches SQL", async () => {
  for (const readDetail of [
    async () => {
      throw Error("403");
    },
    async () => ({ ...detail(), currentVersion: { ...detail().currentVersion, effective: false } }),
    async () => ({ ...detail(), currentVersion: { ...detail().currentVersion, id: "v2" } }),
    async () => ({ ...detail(), skus: [{ skuCode: "1001", versionId: "v2" }] }),
  ]) {
    let calls = 0;
    await assert.rejects(
      read(
        query,
        readDetail,
        async () => {
          calls++;
          return { rows: [], total: 0 };
        },
        () => "2026-10",
        signal(),
      ),
    );
    assert.equal(calls, 0);
  }
});

test("unpublished, malformed and partial report reads fail instead of creating zero facts", async () => {
  for (const sql of [
    async () => {
      throw Error("FIELD_NOT_PUBLISHED");
    },
    async () => ({ rows: [], total: 1 }),
    async () => ({ rows: [], total: 0, rejectedColumns: ["cust_type"] }),
    async () => ({ rows: [{}], total: 1 }),
  ])
    await assert.rejects(
      read(
        query,
        async () => detail(),
        sql,
        () => "2026-10",
        signal(),
      ),
    );
});

test("conflicting master data fails while duplicate identical facts are deduplicated by SQL", async (t) => {
  const { db, sql } = fixture(t);
  db.exec(
    "INSERT INTO agents_dim_dealer_data_d VALUES('c1','dealer','group1','0005','华南经销大区')",
  );
  await read(
    query,
    async () => detail(),
    sql,
    () => "2026-10",
    signal(),
  );
  db.exec(
    "INSERT INTO agents_dim_dealer_data_d VALUES('c1','other','group2','0005','华南经销大区')",
  );
  await assert.rejects(
    read(
      query,
      async () => detail(),
      sql,
      () => "2026-10",
      signal(),
    ),
    /AMBIGUOUS_REPORT_FACTS/,
  );
});

test("identity cancellation after a report SQL read discards its result", async () => {
  const controller = new AbortController();
  await assert.rejects(
    read(
      query,
      async () => detail(),
      async () => {
        controller.abort();
        return { rows: [], total: 0 };
      },
      () => "2026-10",
      controller.signal,
    ),
    { name: "AbortError" },
  );
});

const batchBundle = await build({
  entryPoints: ["src/host/sales-plan-report-batch.ts"],
  alias: {
    "@cleverc2200/dsh-agent-workbench/sales-plan": resolve(workbenchRoot, "src/sales-plan.ts"),
  },
  bundle: true,
  write: false,
  format: "esm",
  platform: "node",
});
const { readSalesPlanReportBatch: batch } = await import(
  "data:text/javascript;base64," +
    Buffer.from(batchBundle.outputFiles[0].contents).toString("base64")
);

function batchFixture(t) {
  const { sql, calls, db } = fixture(t);
  const month = "2026-10";
  const data = [
    ["c1", "base1", "0005"],
    ["c2", "base1", "0005"],
    ["c1", "base2", "0006"],
  ].map(([dealerCode, baseName, provinceCode], index) => {
    const planId = "p" + (index + 1);
    const versionId = "v" + (index + 1);
    const record = detail(["1001", "1002", "1003"]);
    Object.assign(record.currentVersion, {
      planId,
      id: versionId,
      dealerCode,
      baseName,
      provinceCode,
    });
    record.skus = record.skus.map((sku, i) => ({ ...sku, versionId, id: versionId + "-" + i }));
    return record;
  });
  db.exec(`
  INSERT INTO agents_sales_target_data_d VALUES('c2','base1','202610','BRANCH_WH'),('c1','base2','202610','SECOND'),('c1','base1','202611','FOREIGN');
  INSERT INTO agents_dim_dealer_data_d VALUES('c2','direct','group2','0005','二'),('c1','dealer','group1','0006','三');
  INSERT INTO agents_dim_cust_sales_material_detail_d VALUES('c2','1001','group-2','other'),('c1','1001','group-code','material-group');
  INSERT INTO agents_scm_cust_deliv_daily_di VALUES
  ('c1','base1','1001','20261002','A',1),('c1','base1','1001','20261002','A',1),
  ('c1','base1','1001','20261003','B',1000),('c1','base1','1002','20261003',NULL,1),
  ('c2','base1','1001','20261004','B',1),('c1','base2','1001','20261001','C',1),
  ('c1','base2','1001','20261101','future',1),('c2','base2','1003','20261002','foreign',1);
 `);
  const plans = data.map(({ currentVersion: v }) => ({
    planId: v.planId,
    versionId: v.id,
    resolveAreaName: true,
  }));
  const readers = {
    fillNames: async () => {},
    periodMonth: () => month,
    readDetail: async (id) => data.find((x) => x.currentVersion.planId === id),
    readSkus: async (id) => data.find((x) => x.currentVersion.id === id).skus.toReversed(),
    sql,
  };
  return {
    plans,
    month,
    readers,
    calls,
    db,
    data,
    run: (active = signal()) => batch({ plans, month }, readers, active),
  };
}

test("batch dimensions match every original field across customers, bases and inventory fallbacks", async (t) => {
  const { plans, readers, run, calls } = batchFixture(t);
  const actual = await run();
  assert.equal(calls.length, 6);
  for (const [i, plan] of plans.entries()) {
    const expected = await read(
      plan,
      readers.readDetail,
      readers.sql,
      readers.periodMonth,
      signal(),
    );
    assert.deepEqual(actual[i].facts, expected);
    assert.deepEqual(actual[i].skus, await readers.readSkus(plan.versionId));
  }
  assert.equal(calls.length, 24);
});

test("report batch validates complete requests and rejects stale or mismatched versions before SQL", async (t) => {
  const { plans, month, readers, calls, run, data } = batchFixture(t);
  for (const invalid of [
    [],
    [plans[0], plans[0]],
    [{ ...plans[0], customer: "c3" }],
    Array(201).fill(plans[0]),
  ])
    await assert.rejects(batch({ plans: invalid, month }, readers, signal()), /INVALID/);
  await assert.rejects(batch({ plans, month: "2027-01" }, readers, signal()), /INVALID_QUERY/);
  data[0].currentVersion.effective = false;
  await assert.rejects(run(), /IDENTITY_MISMATCH/);
  data[0].currentVersion.effective = true;
  readers.readSkus = async () => [];
  await assert.rejects(run(), /INCOMPLETE_COLLECTION/);
  assert.equal(calls.length, 0);
});

test("mixed permissions isolate restricted facts and exclude unreadable plans", async (t) => {
  const { readers, run, calls } = batchFixture(t);
  const detail = readers.readDetail,
    sql = readers.sql;
  readers.readDetail = async (id) => {
    if (id === "p3") throw Error("GEA_HTTP_403");
    return detail(id);
  };
  readers.sql = async (input, signal) => {
    if (Object.values(input.parameters).includes("c2")) throw Error("ROW_SCOPE_DENIED");
    return sql(input, signal);
  };
  const results = await run();
  assert.deepEqual(
    results.map((r) => r.status),
    ["complete", "restricted", "denied"],
  );
  assert.equal(results[0].facts.rows[0].customerGroup, "group1");
  assert.equal(results[1].skus.length, 3);
  assert(!("facts" in results[1]));
  assert(!("skus" in results[2]));
  assert(calls.every((c) => !Object.values(c.parameters).includes("base2")));
});

test("batch cancellation, ambiguous rows and partial reads never create a report", async (t) => {
  const { readers, run, db } = batchFixture(t);
  db.exec("INSERT INTO agents_dim_dealer_data_d VALUES('c2','conflict','group2','0005','二')");
  await assert.rejects(run(), /AMBIGUOUS_REPORT_FACTS/);
  readers.sql = async () => ({ rows: [], total: 1 });
  await assert.rejects(run(), /INCOMPLETE_COLLECTION/);
  const ctrl = new AbortController();
  readers.sql = async () => {
    ctrl.abort();
    return { rows: [], total: 0 };
  };
  await assert.rejects(run(ctrl.signal), { name: "AbortError" });
});

test("181 plans with 5430 SKUs use two batches with complete packed rows and no unrelated keys", async (t) => {
  const { readers, month } = batchFixture(t);
  const plans = Array.from({ length: 181 }, (_, i) => ({ planId: "plan" + i, versionId: "v" + i }));
  const codes = Array.from({ length: 30 }, (_, i) => String(i + 1001));
  const skus = (id) => codes.map((skuCode) => ({ id: id + "-" + skuCode, versionId: id, skuCode }));
  readers.readDetail = async (planId) => {
    const customer = planId.slice(4);
    const id = "v" + customer;
    return {
      currentVersion: {
        planId,
        id,
        effective: true,
        dealerCode: "c" + customer,
        baseName: "base1",
      },
      skus: skus(id),
    };
  };
  readers.readSkus = async (id) => skus(id);
  let calls = 0;
  let incomplete = false;
  readers.sql = async (input) => {
    calls++;
    assert.equal(input.pageNo, 1);
    assert.equal(input.pageSize, 200);
    assert.equal(input.includeTotal, true);
    assert(!input.sql.includes("JSONB_AGG"));
    if (!input.sql.includes("ARRAY_AGG")) return { rows: [], total: 0 };
    assert(!input.sql.includes("'c1'"));
    const customers = new Set(Object.values(input.parameters));
    const encode = (value) =>
      value === null ? "N" : "V" + Buffer.byteLength(String(value)) + ":" + value;
    const tuples = plans.flatMap((_, i) => {
      const customer = "c" + i;
      if (!customers.has(customer)) return [];
      return input.sql.includes("material_group")
        ? codes.map((code) => [customer, code, customer, null])
        : codes.slice(1).map((code) => [customer, "base1", code, "org" + i]);
    });
    const rows = [];
    for (let start = 0; start < tuples.length; start += 64) {
      const packet_rows = tuples
        .slice(start, start + 64)
        .map((values, i) => [start + i + 1, ...values].map(encode).join(""));
      rows.push({
        packet_index: rows.length,
        packet_count: packet_rows.length + (incomplete ? 1 : 0),
        packet_scope_total: tuples.length,
        packet_rows,
      });
    }
    return { rows, total: rows.length };
  };
  const results = await batch({ plans, month }, readers, signal());
  assert.equal(calls, 10);
  assert.equal(results.length, 181);
  for (const [i, result] of results.entries()) {
    assert.equal(result.facts.rows.length, 30);
    assert.equal(result.facts.rows[0].inventoryOrganization, null);
    assert.equal(result.facts.rows[1].inventoryOrganization, "org" + i);
    assert.equal(result.facts.rows[0].materialGroupCode, "c" + i);
  }
  incomplete = true;
  await assert.rejects(batch({ plans, month }, readers, signal()), {
    code: "GEA_SQL_RESULT_INCOMPLETE",
  });
});

test("numeric customer and SKU lists match whole codes within the authorized base", async (t) => {
  const { db, data, run, calls } = batchFixture(t);
  db.exec(`
  INSERT INTO agents_dim_cust_sales_material_detail_d VALUES('101','1','A','甲'),('101','11','B','乙'),('101','111','extra','不匹配'),('102','1','extra','不匹配'),('102','111','C','丙');
  INSERT INTO agents_scm_cust_deliv_daily_di VALUES
  ('101','base1','1','20261001','A',1),('101','base1','11','20261001','other',1),('101','base2','11','20261001','B',1),
  ('102','base1','111','20261001','C',1);
 `);
  for (const [i, item] of data.entries()) {
    item.currentVersion.dealerCode = i === 1 ? "102" : "101";
    item.skus = [{ versionId: item.currentVersion.id, skuCode: ["1", "111", "11"][i] }];
  }
  const actual = await run();
  assert(calls.some((q) => q.sql.includes("LIKE CONCAT")));
  assert.deepEqual(
    actual.map((r) => r.facts.rows[0].materialGroupCode),
    ["A", "C", "B"],
  );
  assert.deepEqual(
    actual.map((r) => r.facts.rows[0].inventoryOrganization),
    ["A", "C", "B"],
  );
});

test("monthly names do not inherit a correction version's product description", async (t) => {
  const { readers, run, data } = batchFixture(t);
  for (const [i, plan] of data.entries()) {
    plan.currentVersion.orderType = i === 1 ? "Z" : "M";
    if (i === 1) plan.skus[0].materialDescription = "纠偏品名";
  }
  const groups = [];
  readers.fillNames = async (rows) => {
    groups.push(rows.length);
    const names = new Map(
      rows
        .filter((row) => row.materialDescription)
        .map((row) => [row.skuCode, row.materialDescription]),
    );
    for (const row of rows) row.materialDescription = names.get(row.skuCode);
  };
  const result = await run();
  assert.deepEqual(groups, [6, 3]);
  const names = result.map(
    (plan) => plan.skus.find((row) => row.skuCode === "1001").materialDescription,
  );
  assert.deepEqual(names, [undefined, "纠偏品名", undefined]);
});
