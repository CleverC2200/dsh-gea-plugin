import { prepareClient } from "./fresh-client.mjs";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { createReadStream } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { packageMsi } from "../360-msi.mjs";
import { writeApplicationManifest } from "../installer-recovery.mjs";
import { buildUpdateWrapper, compileRecovery, loadPredecessors } from "../windows-update.mjs";

const env = process.env;
assert.equal(process.platform, "win32");
assert.equal(env.GEA_FRESH_1618, "true");
assert.equal(env.GEA_WINDOWS_SIGNED, "0");
assert.equal(env.GITHUB_REPOSITORY, "CleverC2200/dsh-gea-plugin");
assert.equal(env.GITHUB_REF_NAME, "codex/gea-360-signed-1215");
assert.equal(env.GITHUB_EVENT_NAME, "workflow_dispatch");
assert.equal(env.RUNNER_ENVIRONMENT, "github-hosted");
assert.equal(env.GITHUB_RUN_ATTEMPT, "1");
assert.ok(!env.GH_TOKEN);
const version = "0.2.0-rc.2.20261218.906";
const desktop = resolve("runtime");
const require = createRequire(resolve(desktop, "package.json"));
require("app-builder-lib");
const makensis = await require("app-builder-lib/out/toolsets/windows.js").getMakeNsisPath();
const folder = resolve("msi");
const unpacked = resolve("payload");
const manifest = resolve(folder, "inventory.txt");
const exe = resolve("fresh/next.exe");
await mkdir(folder);
await mkdir("fresh");
const application = await prepareClient(unpacked, desktop);
await writeApplicationManifest(unpacked, manifest);
const legacy = await loadPredecessors(resolve("layouts"));
const { file, incoming, obsolete, readyGate } = await packageMsi({
  desktop,
  version,
  folder,
  application: unpacked,
  manifest,
  legacy,
  update: true,
  prepareReadyGate: ({ incoming, obsolete }) =>
    compileRecovery({ folder, unpacked, version, incoming, obsolete }),
});
await buildUpdateWrapper({
  folder,
  unpacked,
  version,
  exe,
  file,
  makensis,
  incoming,
  obsolete,
  readyGate,
});
async function digest(path) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest("hex");
}
const identity = {
  diagnostic: "fresh-1618",
  signed: false,
  ...application,
  version,
  helperSource: "dd1978d6b57f6331131c5a47102abb5913b7bff4",
  source: "810d5032fb1ea61e84c1d72193a1a49de5d79139",
  run: env.GITHUB_RUN_ID,
  head: env.GITHUB_SHA,
  sha256: await digest(exe),
  msi: await digest(file),
  helper: await digest(readyGate),
  manifest: await digest(manifest),
};
console.log(JSON.stringify(identity));
await writeFile(resolve("fresh/identity.json"), JSON.stringify(identity), { flag: "wx" });
