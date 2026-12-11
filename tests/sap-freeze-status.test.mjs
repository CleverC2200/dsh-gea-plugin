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
