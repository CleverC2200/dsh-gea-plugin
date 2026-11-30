import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mountIdentityDiagnostics } from "../src/host/identity-diagnostics.ts";
import { IDENTITY_DIAGNOSTICS_PATH } from "../src/shared/identity-diagnostics.ts";

test("the identity diagnostic route persists only validated records across Host instances", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "gea-identity-diagnostics-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const mount = () => {
    let handler;
    mountIdentityDiagnostics(
      {
        effect: (fn) => fn(),
        connection: {
          fetch: {
            register: (route) => {
              assert.equal(route.path, IDENTITY_DIAGNOSTICS_PATH);
              handler = route.fetch;
            },
          },
        },
      },
      dir,
    );
    return (records) =>
      handler(
        new Request("https://fixture.example" + IDENTITY_DIAGNOSTICS_PATH, {
          method: "POST",
          body: JSON.stringify(records),
        }),
      );
  };
  const report = {
    code: "IDENTITY_HTTP_503",
    observedAt: 1000,
    consecutiveFailures: 1,
    warningVisible: false,
  };
  assert.equal((await mount()([{ ...report, token: "not-a-log-field" }])).status, 400);
  assert.equal((await mount()([report])).status, 204);
  assert.equal(
    (await mount()([{ ...report, code: "IDENTITY_TRANSPORT_ERROR", observedAt: 2000 }])).status,
    204,
  );
  const file = join(dir, "identity-diagnostics.jsonl");
  const lines = (await readFile(file, "utf8")).trim().split("\n").map(JSON.parse);
  assert.ok(lines.every(({ receivedAt }) => Number.isSafeInteger(receivedAt)));
  assert.deepEqual(
    lines.map(({ receivedAt: _receivedAt, ...record }) => record),
    [
      { event: "GEA_IDENTITY_READ_FAILED", ...report },
      {
        event: "GEA_IDENTITY_READ_FAILED",
        ...report,
        code: "IDENTITY_TRANSPORT_ERROR",
        observedAt: 2000,
      },
    ],
  );
  if (process.platform !== "win32") assert.equal((await stat(file)).mode & 0o777, 0o600);
});
