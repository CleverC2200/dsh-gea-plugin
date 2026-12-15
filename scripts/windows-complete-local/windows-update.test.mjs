import assert from "node:assert/strict";
import test from "node:test";
import catalog from "./windows-predecessors.json" with { type: "json" };
import { candidateSequence, verifyCandidatePair, historicalLayouts } from "./windows-update.mjs";

const initial = "0.2.0-rc.2.20261215.901";
const next = "0.2.0-rc.2.20261215.902";
test("a production build emits only its requested version, qualification adds one later version", () => {
  assert.deepEqual(candidateSequence(initial), [initial]);
  assert.deepEqual(candidateSequence(initial, next), [initial, next]);
  for (const invalid of [initial, "0.2.0-rc.2.20261214.999", "invalid"])
    assert.throws(() => candidateSequence(initial, invalid));
});

test("require each candidate to have its own verified inputs and first install", () => {
  const build = (version) => ({
    version,
    source: "a".repeat(40),
    run: "71",
    signed: true,
    inputSha256: version === initial ? "7".repeat(64) : "8".repeat(64),
    phases: ["package-windows", "smoke-windows", "isolated-first-install", "package-msi-update"],
    sha256: version === initial ? "b".repeat(64) : "c".repeat(64),
  });
  const pair = [build(initial), build(next)];
  verifyCandidatePair(pair);
  for (const change of [
    { inputSha256: pair[0].inputSha256 },
    { phases: ["package-windows"] },
    { source: "d".repeat(40) },
    { signed: false },
    { sha256: pair[0].sha256 },
  ])
    assert.throws(() => verifyCandidatePair([pair[0], { ...pair[1], ...change }]));
});

test("the Windows migration catalog covers the bridge and every published Certum installer", () => {
  assert.deepEqual(
    catalog.map((row) => row.version.slice(-6)),
    [
      "1125.1",
      "1125.2",
      "1125.4",
      "1126.2",
      "1127.1",
      "1130.2",
      "1202.1",
      "1207.2",
      "1207.3",
      "1211.2",
      "1214.1",
    ],
  );
  assert.equal(
    catalog[0].sha256,
    "93b9ef17ed5f393a99d03ce828139160847fd8851964ed51d133e90e9c19a73e",
  );
  assert.equal(catalog[0].signer, "bridge");
  for (const row of catalog.slice(1)) assert.equal(row.signer, "certum");
  for (const row of catalog) {
    assert.equal(
      row.url,
      "https://synear-gea.oss-cn-hangzhou.aliyuncs.com/client-release/raw/" +
        row.source +
        "/desktop/Synear-GEA-" +
        row.version +
        "-win-x64-signed.exe",
    );
    for (const field of ["sha256", "exeHash", "asarHash", "layoutHash"])
      assert.match(row[field], /^[a-f0-9]{64}$/);
  }
});

test("historical layouts keep the common files and add only their own changing paths", async () => {
  const archive = "resources\\company-seed\\archives\\cleverc2200-dsh-agent-workbench-0.1.169.tgz";
  const reference =
    "resources\\company-seed\\archives\\cleverc2200-dsh-agent-workbench-0.1.257.tgz";
  const layouts = await historicalLayouts(["GEA Desktop.exe", reference]);
  assert.ok(layouts.every((row) => row.paths.includes("GEA Desktop.exe")));
  assert.equal(layouts[0].paths.length, 472);
  assert.ok(layouts[0].paths.includes(archive));
  assert.ok(!layouts[0].paths.includes(reference));
  assert.ok(!layouts[2].paths.includes(archive));
  assert.deepEqual(
    layouts.filter((row) => row.paths.includes(reference)).map((row) => row.version),
    ["0.2.0-rc.2.20261214.1"],
  );
});

test("rollback inventory identifies verified predecessors and scopes removals to their versions", async () => {
  const { rollbackInventory } = await import("./windows-update.mjs");
  const previous = catalog.at(-2);
  const incoming = ["F" + "1".repeat(64) + " resources\\app.asar"];
  const obsolete = [{ version: previous.version, files: ["resources\\old.txt"] }];
  const lines = rollbackInventory(incoming, obsolete).split("\n");
  assert.ok(lines.includes("P|" + "1".repeat(64) + "|resources\\app.asar"));
  assert.ok(
    lines.includes("V|" + previous.version + "|" + previous.exeHash + "|" + previous.asarHash),
  );
  assert.ok(lines.includes("F|" + previous.version + "|resources\\old.txt"));
  assert.ok(lines.includes("F|" + previous.version + "|Uninstall GEA Desktop.exe"));
  assert.ok(!lines.some((line) => line.includes(catalog[0].version)));
  assert.throws(() => rollbackInventory(incoming, [{ version: "unknown", files: [] }]));
});
