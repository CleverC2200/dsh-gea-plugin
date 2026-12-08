import assert from "node:assert/strict";
import test from "node:test";
import {
  SapMaterialFreeze,
  readSapPlantStatus,
  sapPlantStatusQuery,
  sapPlantStatusUpdate,
} from "../src/host/sap-material-freeze.ts";

const first = { plant: "M099", sku: "10002034" };
const second = { plant: "M099", sku: "10002035" };
const third = { plant: "M099", sku: "10002036" };

function harness(initial) {
  let clock = new Date("2026-12-08T01:10:00Z");
  let batch;
  const codes = new Map(initial);
  const updates = [];
  const calls = [];
  const sap = {
    async query(material) {
      calls.push(["read", material]);
      return { EV_SUCCESS: "S", EV_MMSTA: codes.get(material.sku) };
    },
    async update(material, before, after) {
      calls.push(["write", material]);
      assert.equal(codes.get(material.sku), before);
      updates.push(sapPlantStatusUpdate(material, after));
      codes.set(material.sku, after);
    },
  };
  const store = {
    async read() {
      return batch;
    },
    async save(next) {
      batch = structuredClone(next);
    },
  };
  const service = new SapMaterialFreeze(sap, store, () => clock);
  return {
    codes,
    updates,
    calls,
    sap,
    service,
    setTime: (time) => {
      clock = new Date(time);
    },
  };
}

test("M099 update payloads preserve product and plant identifiers", () => {
  assert.deepEqual(sapPlantStatusQuery(first), {
    IV_MATNR: "10002034",
    IV_WERKS: "M099",
  });
  assert.deepEqual(sapPlantStatusUpdate(first, ""), {
    IV_MATNR: "10002034",
    IV_WERKS: "M099",
    IV_MMSTA: "",
  });
  assert.throws(() => sapPlantStatusQuery({ ...first, plant: "" }), /工厂编号/);
});

test("a P99 missing MARC response is distinct from a successfully read blank status", async () => {
  const { service, sap, updates } = harness([[first.sku, ""]]);
  const missing = {
    EV_SUCCESS: "E",
    EV_MMSTA: "",
    EV_MSTAE: "",
    EV_MESSAGE: "物料 10002034 在工厂 M099 无工厂数据（MARC）",
  };
  sap.query = async () => missing;
  const batch = await service.refresh(async () => [first]);
  assert.deepEqual(batch.rows, [
    { kind: "failed", material: first, message: missing.EV_MESSAGE },
  ]);
  assert.deepEqual(updates, []);
  assert.deepEqual((await service.snapshot()).rows, []);
  assert.equal(readSapPlantStatus({ EV_SUCCESS: "S", EV_MMSTA: "" }), "");
  assert.throws(
    () => readSapPlantStatus({ EV_SUCCESS: "S" }),
    /未返回工厂物料状态码/,
  );
});

test("freeze and batch unfreeze require authoritative SAP status and read back every update", async () => {
  const { codes, updates, calls, service } = harness([
    [first.sku, ""],
    [second.sku, ""],
    [third.sku, "02"],
  ]);
  const batch = await service.refresh(async () => [
    first,
    first,
    second,
    third,
  ]);
  assert.deepEqual(
    batch.rows.map((row) => row.kind),
    ["updated", "updated", "blocked"],
  );
  const snapshot = await service.snapshot();
  assert.equal(snapshot.kind, "ready");
  assert.deepEqual(
    snapshot.rows.map(({ material }) => material.sku),
    [first.sku, second.sku],
  );
  assert.equal(codes.get(first.sku), "04");
  codes.set(second.sku, "03");
  const results = await service.change("unfreeze", [first, second, third]);
  assert.deepEqual(
    results.map((row) => row.kind),
    ["updated", "blocked", "failed"],
  );
  assert.deepEqual([...codes.values()], ["", "03", "02"]);
  assert.deepEqual(
    updates.map((update) => update.IV_MMSTA),
    ["04", "04", ""],
  );
  assert.deepEqual(
    calls.map(([action]) => action),
    [
      "read",
      "write",
      "read",
      "read",
      "write",
      "read",
      "read",
      "read",
      "write",
      "read",
      "read",
    ],
  );
});

test("restores only this workflow's previous freezes and publishes one batch after 09:10 Shanghai time", async () => {
  const { codes, updates, service, setTime } = harness([
    [first.sku, ""],
    [second.sku, "04"],
  ]);
  await service.refresh(async () => [first, second]);
  setTime("2026-12-09T00:51:00Z");
  await service.restorePrevious();
  assert.deepEqual(await service.snapshot(), { kind: "updating" });
  assert.deepEqual([...codes.values()], ["", "04"]);
  assert.equal(
    (
      await service.refresh(async () => {
        throw Error("not due");
      })
    ).day,
    "2026-12-08",
  );
  setTime("2026-12-09T01:10:00Z");
  assert.equal((await service.refresh(async () => [first])).day, "2026-12-09");
  await service.refresh(async () => {
    throw Error("already processed");
  });
  assert.deepEqual(
    updates.map((update) => [update.IV_MATNR, update.IV_MMSTA]),
    [
      [first.sku, "04"],
      [first.sku, ""],
      [first.sku, "04"],
    ],
  );
});

test("failed prior restore blocks a new batch until a retry confirms the restore", async () => {
  const { codes, service, setTime, sap } = harness([
    [first.sku, ""],
    [second.sku, ""],
  ]);
  await service.refresh(async () => [first]);
  setTime("2026-12-09T01:11:00Z");
  const query = sap.query;
  sap.query = async () => {
    throw Error("读取失败");
  };
  await assert.rejects(
    service.refresh(async () => [second]),
    /上一批冻结尚未还原/,
  );
  assert.equal(codes.get(second.sku), "");
  sap.query = query;
  await service.refresh(async () => [second]);
  assert.deepEqual([...codes.values()], ["", "04"]);
});
