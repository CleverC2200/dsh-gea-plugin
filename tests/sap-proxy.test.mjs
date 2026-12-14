import test from "node:test";
import assert from "node:assert/strict";
import { sapRequest } from "../src/host/sap-proxy.ts";
const url = "https://gea.synear.cn:4443/gea-warning/client";
const auth = { tenantId: "0", token: "mock" };
const signal = new AbortController().signal;
const item = { plant: "3001", sku: "10006994" };
test("SAP production transport separates status from explicit changes and checks receipts", async () => {
  const calls = [];
  const invoke = (value, action) =>
    sapRequest(
      url,
      auth,
      item.plant,
      item.sku,
      signal,
      async (path, o) => {
        assert.equal(path, url);
        assert.equal(o.headers.Authorization, undefined);
        calls.push(JSON.parse(o.body));
        return Response.json({
          ok: true,
          value: { ...item, kind: "confirmed", canChange: true, ...value },
        });
      },
      action,
    );
  assert.equal((await invoke({ code: "" })).canChange, true);
  assert.deepEqual(calls[0], { operation: "sap-status", ...item });
  assert.equal((await invoke({ code: "Z2" })).canChange, undefined);
  assert.equal((await invoke({ code: "04", plant: "5001" })).kind, "failed");
  await assert.rejects(invoke({ kind: "updated", code: "" }, "freeze"), /未确认/u);
  assert.equal((await invoke({ kind: "updated", code: "04" }, "freeze")).kind, "updated");
  assert.deepEqual(calls.at(-1), { operation: "sap-change", ...item, action: "freeze" });
  assert.equal((await invoke({ kind: "unchanged", code: "" }, "unfreeze")).kind, "unchanged");
});
