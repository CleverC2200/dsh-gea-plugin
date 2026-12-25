import assert from "node:assert/strict";
import test from "node:test";
import { mpsQueryFetch } from "../src/host/mps-query-fetch.ts";

const budget = "budget-company.calculation.summary";
const hold = (_input, { signal }) =>
  new Promise((_resolve, reject) => {
    signal.addEventListener("abort", () => reject(Error("transport failed")), { once: true });
  });
function setup(t) {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1000 });
  for (const name of ["GEA_SQL_QUERY_TIMEOUT_SECONDS", "GEA_SQL_REQUEST_TIMEOUT_SECONDS"]) {
    const value = process.env[name];
    delete process.env[name];
    t.after(() => {
      if (value !== undefined) process.env[name] = value;
      else delete process.env[name];
    });
  }
  return new AbortController();
}
test("MPS waits for a slow gateway once, keeps the original retry window and isolates identities", async (t) => {
  const scope = setup(t);
  const call = new AbortController();
  const initial = mpsQueryFetch(
    hold,
    scope.signal,
    budget,
  )("https://unit.invalid", { signal: call.signal });
  t.mock.timers.tick(5999);
  let retrySignal;
  const send = async (_input, { signal }) => {
    retrySignal = signal;
    return new Response("ok");
  };
  t.mock.timers.tick(1);
  await assert.rejects(initial, (e) => e.code === "GEA_SQL_QUERY_TIMEOUT" && e.retryable === true);
  assert.equal(call.signal.aborted, false);
  await mpsQueryFetch(send, scope.signal, budget)("https://unit.invalid", { signal: call.signal });
  assert.equal(retrySignal, call.signal);
  const other = new AbortController();
  await mpsQueryFetch(send, other.signal, budget)("https://unit.invalid", { signal: call.signal });
  assert.notEqual(retrySignal, call.signal);
  t.mock.timers.tick(60000);
  await mpsQueryFetch(send, scope.signal, budget)("https://unit.invalid", { signal: call.signal });
  assert.notEqual(retrySignal, call.signal);
});
test("first-header deadline does not interrupt the response body or swallow a later caller abort", async (t) => {
  const scope = setup(t);
  let received;
  const caller = new AbortController();
  const send = async (_input, { signal }) => {
    received = signal;
    return new Response("body");
  };
  const response = await mpsQueryFetch(
    send,
    scope.signal,
    "budget-skus.detail",
  )("https://unit.invalid", { signal: caller.signal });
  t.mock.timers.tick(7000);
  assert.equal(received.aborted, false);
  assert.equal(await response.text(), "body");
  caller.abort();
  assert.equal(received.aborted, true);
});
for (const kind of ["caller", "identity"]) {
  test("MPS preserves cancellation by " + kind, async (t) => {
    const identity = setup(t);
    const caller = new AbortController();
    const result = mpsQueryFetch(
      hold,
      identity.signal,
      "facts.report.calculation.months",
    )("https://unit.invalid", { signal: caller.signal });
    const reason = Error("cancelled");
    (kind === "caller" ? caller : identity).abort(reason);
    await assert.rejects(result, (error) => error === reason);
  });
}
test("single-month reports retry once with the full wait after the first header deadline", async (t) => {
  const owner = setup(t);
  const id = "facts.report.calculation.atomic";
  const url = "https://unit.invalid";
  const pending = mpsQueryFetch(hold, owner.signal, id)(url);
  t.mock.timers.tick(6000);
  await assert.rejects(pending, (e) => e.code === "GEA_SQL_QUERY_TIMEOUT" && e.retryable);
  const caller = new AbortController();
  const retry = mpsQueryFetch(hold, owner.signal, id)(url, { signal: caller.signal });
  t.mock.timers.tick(30000);
  caller.abort();
  await assert.rejects(retry, /transport failed/);
});

test("other queries and explicit SQL timeouts retain the configured transport", (t) => {
  const owner = setup(t);
  for (const id of ["facts.history.calculation.atomic", "products.detail", undefined])
    assert.equal(mpsQueryFetch(hold, owner.signal, id), hold);
  process.env.GEA_SQL_QUERY_TIMEOUT_SECONDS = "22";
  assert.equal(mpsQueryFetch(hold, owner.signal, budget), hold);
});

test("the GEA log preview may continue reading after headers without triggering a second SQL request", async (t) => {
  const { build } = await import("esbuild");
  const { outputFiles } = await build({
    stdin: {
      contents:
        "export {GeaApiLogCenter} from './src/host/api-log.ts';export {retryingFetch} from './src/host/http-attempt.ts';export {mpsQueryFetch} from './src/host/mps-query-fetch.ts';",
      resolveDir: process.cwd(),
    },
    bundle: true,
    platform: "node",
    format: "esm",
    write: false,
  });
  const module = await import(
    "data:text/javascript;base64," + Buffer.from(outputFiles[0].contents).toString("base64")
  );
  const identity = setup(t);
  let stream;
  let received;
  const log = new module.GeaApiLogCenter(
    () => "test",
    10,
    async (_url, init) => {
      received = init.signal;
      return new Response(
        new ReadableStream({
          start(controller) {
            stream = controller;
          },
        }),
        { headers: { "Content-Type": "application/json" } },
      );
    },
  );
  const send = module.mpsQueryFetch(module.retryingFetch(log.fetch).fetch, identity.signal, budget);
  const pending = send("https://unit.invalid/ai/gateway/sql/execute", {
    method: "POST",
    body: "{}",
  });
  await new Promise((resolve) => setImmediate(resolve));
  t.mock.timers.tick(6500);
  stream.enqueue(new TextEncoder().encode('{"ok":true}'));
  stream.close();
  assert.equal(received.aborted, false);
  assert.deepEqual(await (await pending).json(), { ok: true });
});
