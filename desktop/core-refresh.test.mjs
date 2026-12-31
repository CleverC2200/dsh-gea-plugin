import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { officialGeaBranding } from "./official-branding.mjs";

test("a new-generation company build refuses missing predecessor evidence before packaging", async () => {
  const companySeed = await mkdtemp(join(tmpdir(), "gea-seed-"));
  const core = { version: "0.4.0-rc.1", head: "f".repeat(40) };
  await writeFile(join(companySeed, "manifest.json"), JSON.stringify({ core }));
  const config = officialGeaBranding(
    { extraMetadata: { dshBuildCommit: core.head }, files: [], extraResources: [] },
    { companySeed },
  );
  const context = { packager: { appInfo: {} } };
  await assert.rejects(config.beforePack(context), /GEA_CORE_PREDECESSOR_REQUIRED/);
});

test("lab predecessor evidence cannot authorize official packaging", async () => {
  const companySeed = await mkdtemp(join(tmpdir(), "gea-lab-only-"));
  const core = { version: "0.4.0-rc.1", head: "8f9cd993bccded99b4b01fe517f3823dfc61a1f5" };
  await writeFile(join(companySeed, "manifest.json"), JSON.stringify({ core }));
  const config = officialGeaBranding(
    { extraMetadata: { dshBuildCommit: core.head }, files: [], extraResources: [] },
    {
      companySeed,
      corePredecessors: new URL("../../lab/core-refresh-input.json", import.meta.url),
    },
  );
  const context = { packager: { projectDir: companySeed, appInfo: {} } };
  await assert.rejects(config.beforePack(context), /GEA_CORE_PREDECESSOR_REQUIRED/);
});
