import assert from "node:assert/strict";
import test from "node:test";
import { createFreezeStatusScope, querySapFreezeStatus } from "../src/host/sap-freeze-status.ts";

const signal = new AbortController().signal;
const p01 = {
  queryUrl: "https://sap.example/zmm_material_get_mmsta",
  username: "u",
  password: "p",
};
const p99 = {
  ...p01,
  queryUrl: "https://sap.example/zmm_material_get_mmsta_p99",
};
const columns = ["base", "sku", "category"];

test("SAP statuses are queried only for stock returned to the current page grant", async () => {
  const calls = [];
  const scope = createFreezeStatusScope(async (plant, sku) => {
    calls.push([plant, sku]);
    return { plant, kind: "confirmed", code: plant === "5001" ? "Z2" : "" };
  });
  const east = { base: "华东", sku: "10000055", category: "汤圆" };
  const suiping = { base: "遂平", sku: "10000055", category: "汤圆" };
  const zhengzhou = {
    base: "郑州基地",
    sku: "10000055",
    category: "调理肉制品",
  };
  const excluded = { base: "西南", sku: "10000055", category: "汤圆" };
  scope.observeStock({
    rows: [excluded],
    returnedColumns: ["base", "sku"],
    rejectedColumns: ["category"],
  });
  scope.observeStock({
    rows: [east, suiping, zhengzhou],
    returnedColumns: columns,
  });
  const rows = await scope.read([east, suiping, zhengzhou, excluded], signal);
  assert.deepEqual(calls, [
    ["6001", east.sku],
    ["9001", suiping.sku],
    ["5001", suiping.sku],
    ["3001", zhengzhou.sku],
    ["S101", zhengzhou.sku],
  ]);
  assert.deepEqual(
    rows.map((row) => row.plants.map(({ code }) => code)),
    [[""], ["", "Z2"], ["", ""], []],
  );
  assert.deepEqual(
    await createFreezeStatusScope(() => assert.fail("other page grant")).read([east], signal),
    [{ base: east.base, sku: east.sku, plants: [] }],
  );
});

test("catalog mode limits both reads and manual changes to the authorized base and SKU pair", async () => {
  const allowed = { base: "华东", sku: "SKU01", name: "登记商品" };
  const notAuthorized = { base: "遂平", sku: "SKU02", name: "无权限商品" };
  const otherBase = { base: "郑州", sku: allowed.sku };
  const otherSku = { base: allowed.base, sku: "SKU02" };
  const readCalls = [];
  const writes = [];
  let code = "";
  const read = async (plant, sku) => {
    readCalls.push({ plant, sku });
    return { plant, kind: "confirmed", code };
  };
  const config = {
    mode: "catalog",
    products: [allowed, notAuthorized],
    operators: ["operator"],
    p01: { ...p01, updateUrl: "https://sap.example/zmm_material_change_mmsta" },
  };
  const request = async (url, { body }) => {
    assert.equal(url.pathname, "/zmm_material_change_mmsta");
    writes.push(JSON.parse(body));
    code = writes.at(-1).IV_MMSTA;
    return Response.json({ EV_SUCCESS: "S" });
  };
  const scope = createFreezeStatusScope(read, config, "operator", request);
  const stock = {
    returnedColumns: columns,
    rows: [allowed, otherBase, otherSku],
  };
  scope.observeStock(stock);
  assert.deepEqual(await scope.read({ operation: "catalog" }, signal), {
    mode: "catalog",
    products: [allowed],
  });
  const status = await scope.read([allowed, otherBase, otherSku], signal);
  assert.deepEqual(
    status.map(({ plants }) => plants.length),
    [1, 0, 0],
  );
  assert.equal(status[0].plants[0].canChange, true);
  const change = (target, action = "freeze", plant = "6001") => ({
    action,
    item: { ...target, plant },
  });
  for (const input of [
    change(otherBase),
    change(otherSku),
    change(allowed, "freeze", "3001"),
    change(notAuthorized),
  ])
    await assert.rejects(scope.change(input, signal), /组合不在/);
  const readonly = createFreezeStatusScope(read, config, "viewer", request);
  readonly.observeStock(stock);
  await assert.rejects(readonly.change(change(allowed), signal), /变更权限/);
  assert.equal(readCalls.length, 1);
  assert.equal(writes.length, 0);
  assert.equal((await scope.change(change(allowed), signal)).code, "04");
  assert.equal((await scope.change(change(allowed), signal)).kind, "unchanged");
  assert.equal((await scope.change(change(allowed, "unfreeze"), signal)).code, "");
  assert.deepEqual(writes, [
    { IV_MATNR: allowed.sku, IV_WERKS: "6001", IV_MMSTA: "04" },
    { IV_MATNR: allowed.sku, IV_WERKS: "6001", IV_MMSTA: "" },
  ]);
  const original = createFreezeStatusScope(
    read,
    { ...config, mode: "turnover" },
    "operator",
    request,
  );
  original.observeStock(stock);
  assert.deepEqual(await original.read({ operation: "catalog" }, signal), {
    mode: "turnover",
  });
  assert.equal((await original.read([otherBase], signal))[0].plants.length, 1);
  await assert.rejects(original.change(change(allowed), signal), /未启用/);
});

test("a live production permission controls the SAP action independently of status", async () => {
  const item = { base: "华东", sku: "10000055", name: "测试产品", category: "汤圆" };
  const operator = "production-operator";
  const config = {
    mode: "catalog",
    products: [item],
    p01: { ...p01, updateUrl: "https://sap.example/zmm_material_change_mmsta" },
  };
  let granted = true;
  let permissionChecks = 0;
  const makeScope = (configuration) => {
    const scope = createFreezeStatusScope(
      async (plant) => ({ plant, kind: "confirmed", code: "" }),
      configuration,
      operator,
      () => assert.fail("SAP write was called"),
      async () => {
        permissionChecks++;
        return granted;
      },
    );
    scope.observeStock({ rows: [item], returnedColumns: columns });
    return scope;
  };
  const scope = makeScope(config);
  assert.equal((await scope.read([item], signal))[0].plants[0].canChange, true);
  assert.equal(permissionChecks, 1);
  granted = false;
  await assert.rejects(
    scope.change({ action: "freeze", item: { ...item, plant: "6001" } }, signal),
    /未配置/,
  );
  assert.deepEqual((await scope.read([item], signal))[0].plants, [
    { plant: "6001", kind: "confirmed", code: "" },
  ]);
  granted = true;
  assert.equal(
    (await makeScope({ ...config, operators: [] }).read([item], signal))[0].plants[0].canChange,
    undefined,
  );
  assert.equal(permissionChecks, 3);
});

test("SAP readonly port separates blank, frozen, other code, unavailable and failed", async () => {
  const requests = [];
  const stub =
    (reply, status = 200) =>
    async (input, options) => {
      const body = JSON.parse(options.body);
      assert.deepEqual(Object.keys(body).sort(), ["IV_MATNR", "IV_WERKS"]);
      requests.push([options.method, input.pathname, body.IV_WERKS]);
      return Response.json(reply, { status });
    };
  const read = (plant, reply, status) =>
    querySapFreezeStatus({ p01, p99 }, plant, "10000055", signal, stub(reply, status));
  assert.deepEqual(await read("6001", { EV_SUCCESS: "S", EV_MMSTA: "" }), {
    plant: "6001",
    kind: "confirmed",
    code: "",
  });
  assert.deepEqual(await read("3001", { EV_SUCCESS: "S", EV_MMSTA: "04" }), {
    plant: "3001",
    kind: "confirmed",
    code: "04",
  });
  assert.deepEqual(await read("5001", { EV_SUCCESS: "S", EV_MMSTA: "Z2" }), {
    plant: "5001",
    kind: "confirmed",
    code: "Z2",
  });
  assert.deepEqual(await read("6001", { EV_SUCCESS: "S" }), {
    plant: "6001",
    kind: "failed",
  });
  assert.deepEqual(await read("S101", {}, 403), {
    plant: "S101",
    kind: "failed",
  });
  assert.deepEqual(
    await querySapFreezeStatus(undefined, "6001", "10000055", signal, () => assert.fail()),
    { plant: "6001", kind: "unavailable" },
  );
  assert.ok(requests.every(([method, path]) => method === "POST" && path.includes("_get_")));
  assert.deepEqual(
    await querySapFreezeStatus(
      {
        p01: { ...p01, queryUrl: "https://sap.example/zmm_material_set_mmsta" },
      },
      "6001",
      "10000055",
      signal,
      () => assert.fail(),
    ),
    { plant: "6001", kind: "failed" },
  );
});

test("production does not trust local catalog or operator grants even with inherited permission", async () => {
  const operator = '["production","tenant","other"]';
  const item = { base: "华东", sku: "10000055", category: "汤圆" };
  const unknown = { ...item, sku: "OTHER" };
  for (const config of [
    undefined,
    {
      mode: "turnover",
      operators: [operator],
      products: [{ ...unknown, name: "other" }],
      p01: { ...p01, updateUrl: "https://sap.example/zmm_material_change_mmsta" },
    },
  ]) {
    const scope = createFreezeStatusScope(
      () => assert.fail("unauthorized query"),
      config,
      operator,
      () => assert.fail("unauthorized change"),
      async () => true,
      "production",
    );
    scope.observeStock({ rows: [item, unknown], returnedColumns: columns });
    await assert.rejects(scope.read({ operation: "catalog" }, signal), /无权/);
    await assert.rejects(scope.read([item], signal), /无权/);
    const attempt = (row) =>
      scope.change({ action: "freeze", item: { ...row, plant: "6001" } }, signal);
    await assert.rejects(attempt(unknown), /变更权限/);
    await assert.rejects(attempt(item), /变更权限/);
  }
});
