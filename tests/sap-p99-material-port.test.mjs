import assert from "node:assert/strict";
import test from "node:test";
import { createM099SapPort } from "../src/host/sap-p99-material-port.ts";
import { bindM099FreezeSource } from "../src/host/sap-p99-freeze-source.ts";
import { SapMaterialFreeze } from "../src/host/sap-material-freeze.ts";

const config = {
  queryUrl: "https://sap.example.test/plant-status",
  updateUrl: "https://sap.example.test/change-plant-status",
  username: "fixture-user",
  password: "fixture-password",
};
const material = { plant: "M099", sku: "10002034" };

test("the configured stock scope supplies the M099 material used for list and freeze", async () => {
  const day = "2026-12-09";
  const base = "联调库存基地";
  const signal = new AbortController().signal;
  const load = bindM099FreezeSource(
    base,
    async (scope) => {
      assert.deepEqual(scope, [base]);
      return {
        date: day,
        rows: [
          {
            base,
            sku: material.sku,
            name: "测试物料",
            inventory: 150,
            demand: 10,
            days: 15,
            target: null,
            targetDays: null,
            gap: null,
          },
        ],
      };
    },
    signal,
  );
  let status = "";
  const requests = [];
  const sap = createM099SapPort(config, async (url, options) => {
    const body = JSON.parse(options.body);
    assert.equal(body.IV_WERKS, "M099");
    assert.equal(body.IV_MATNR, material.sku);
    if (url.pathname === "/change-plant-status") {
      requests.push(body);
      status = body.IV_MMSTA;
    }
    return Response.json({ EV_SUCCESS: "S", EV_MMSTA: status });
  });
  let state = {
    day,
    phase: "active",
    source: await load(),
    listed: [material],
    owned: [],
    rows: [{ kind: "unchanged", material, code: "" }],
  };
  const service = new SapMaterialFreeze(
    sap,
    {
      async read() {
        return state;
      },
      async save(next) {
        state = structuredClone(next);
      },
    },
    () => new Date(day + "T02:00:00Z"),
  );
  const before = await service.snapshot();
  assert.equal(before.rows[0].sapState, "unfrozen");
  assert.equal(requests.length, 0);
  await service.change({ batchDay: day, action: "freeze", items: [material] });
  assert.equal((await service.snapshot()).rows[0].sapState, "frozen");
  assert.deepEqual(requests, [{ IV_WERKS: "M099", IV_MATNR: material.sku, IV_MMSTA: "04" }]);
  const wrongScope = bindM099FreezeSource(
    base,
    async () => ({
      date: day,
      rows: [{ ...before.rows[0], base: "其他库存基地" }],
    }),
    signal,
  );
  await assert.rejects(wrongScope(), /映射之外/);
});

test("M099 status reads and updates use the same fixed authentication", async () => {
  const requests = [];
  const port = createM099SapPort(config, async (url, options) => {
    requests.push({
      path: url.pathname,
      authorization: new Headers(options.headers).get("Authorization"),
      redirect: options.redirect,
      body: JSON.parse(options.body),
    });
    return Response.json({ EV_SUCCESS: "S", EV_MMSTA: "" });
  });
  assert.equal((await port.query(material)).EV_MMSTA, "");
  await port.update(material, "", "04");
  const authorization = "Basic " + Buffer.from("fixture-user:fixture-password").toString("base64");
  assert.deepEqual(requests, [
    {
      path: "/plant-status",
      authorization,
      redirect: "error",
      body: { IV_WERKS: "M099", IV_MATNR: material.sku },
    },
    {
      path: "/change-plant-status",
      authorization,
      redirect: "error",
      body: { IV_WERKS: "M099", IV_MATNR: material.sku, IV_MMSTA: "04" },
    },
  ]);
});

test("missing plant and mismatched endpoint fail before a network call", async () => {
  const unexpected = () => assert.fail("SAP should not be called");
  const port = createM099SapPort(config, unexpected);
  assert.throws(() => port.query({ ...material, plant: "" }), /工厂编号/);
  assert.throws(
    () => createM099SapPort({ ...config, updateUrl: "https://other.example.test/update" }),
    /地址配置无效/,
  );
});

test("an authentication error and a business rejection never report a successful change", async () => {
  const unauthorized = createM099SapPort(config, async () => new Response(null, { status: 401 }));
  await assert.rejects(unauthorized.query(material), /鉴权失败/);
  const rejected = createM099SapPort(config, async () => Response.json({ EV_SUCCESS: "E" }));
  assert.equal((await rejected.update(material, "", "04")).kind, "rejected");
});
