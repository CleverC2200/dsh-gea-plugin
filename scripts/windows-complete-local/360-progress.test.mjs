import assert from "node:assert/strict";
import test from "node:test";
import { progressEvidence } from "./360-progress.mjs";
const helper = {
  pid: 12,
  startedUtc: "2026-12-18T00:00:00.000Z",
  version: "B",
  sourceDigest: "a".repeat(64),
};
const painted = {
  ...helper,
  kind: "painted",
  utc: "2026-12-18T00:00:01.000Z",
  ticks: 100,
  frequency: 1000,
};
test("handoff requires a painted frame belonging to the exact helper and package", () => {
  assert.equal(progressEvidence([painted], helper).visible, true);
  for (const change of [
    { pid: 13 },
    { startedUtc: "other" },
    { version: "A" },
    { sourceDigest: "b".repeat(64) },
    { kind: "shown" },
  ])
    assert.equal(progressEvidence([{ ...painted, ...change }], helper).visible, false);
});
test("renderer and helper clocks are reported as separate segments", () => {
  const result = progressEvidence([painted], helper);
  assert.equal(result.clickToInstallerMs, null);
  assert.equal(result.installationSucceeded, null);
});
test("invalid or missing first-frame evidence never passes", () => {
  assert.equal(progressEvidence([], helper).visible, false);
  for (const change of [{ ticks: -1 }, { frequency: 0 }, { utc: "bad" }])
    assert.equal(progressEvidence([{ ...painted, ...change }], helper).visible, false);
});

test("two actual observer processes read each hop from the installer TEMP rather than ambient TEMP", async () => {
  const { mkdtemp, writeFile, readFile, rm } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { spawn } = await import("node:child_process");
  const { once } = await import("node:events");
  const { startProgressObserver } = await import("./360-progress.mjs");
  const directory = await mkdtemp(join(tmpdir(), "gea-progress-temp-"));
  try {
    const script = join(directory, "observe.cjs");
    await writeFile(
      script,
      `const fs=require('node:fs'),p=require('node:path'); const version=process.argv[2]; fs.writeFileSync(process.argv[3],fs.readFileSync(p.join(process.env.TEMP,'Synear-GEA-'+version+'-recovery.log')));`,
    );
    for (const version of ["A", "B"]) {
      await writeFile(
        join(directory, `Synear-GEA-${version}-recovery.log`),
        version + "-new-frame",
      );
      const output = join(directory, version + ".json");
      const child = startProgressObserver({
        output,
        version,
        digest: "a".repeat(64),
        sourcePid: 12,
        environment: { ...process.env, TEMP: directory, TMP: directory },
        launch: (_command, args, options) =>
          spawn(
            process.execPath,
            [script, args[args.indexOf("-Version") + 1], args[args.indexOf("-Output") + 1]],
            options,
          ),
      });
      const [code] = await once(child, "exit");
      assert.equal(code, 0);
      assert.equal(await readFile(output, "utf8"), version + "-new-frame");
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
