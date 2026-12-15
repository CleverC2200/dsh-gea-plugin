import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { parse } from "yaml";
import { readChannel } from "../scripts/plugin-promotion/channel.mjs";

test("manual acceptance can inspect a local candidate without publishing it", async () => {
  const candidate = Buffer.from("candidate");
  for (const lane of ["stable", "test"]) {
    assert.deepEqual(
      await readChannel(lane, candidate.toString("base64"), () =>
        assert.fail("unexpected network request"),
      ),
      candidate,
    );
    const live = await readChannel(lane, "", async (url) => url);
    assert.equal(
      live,
      "https://synear-gea.oss-cn-hangzhou.aliyuncs.com/plugin-release/channels/plugin-detail-" +
        lane +
        ".json",
    );
  }
  await assert.rejects(
    readChannel("other", "", () => assert.fail("unexpected network request")),
    /UNKNOWN_CHANNEL/,
  );
});

test("native runners have read-only repository access and export no desktop screenshots", () => {
  const file = readFileSync(
    new URL("../.github/workflows/plugin-promotion.yml", import.meta.url),
    "utf8",
  );
  const config = parse(file);
  assert.deepEqual(Object.keys(config.on), ["workflow_dispatch"]);
  assert.deepEqual(config.permissions, { contents: "read" });
  assert.equal(config.jobs.native.permissions, undefined);
  assert.deepEqual(config.jobs.native.strategy.matrix.os, ["windows-2025", "macos-15"]);
  assert.match(config.jobs.native.steps.at(-1).with.name, /inputs\.lane.*run_attempt.*matrix\.os/);
  assert.equal(config.jobs.native.steps.at(-1).with.path, "proof/proof.json");
  assert.doesNotMatch(file, /secrets\.|contents: write|OSS_ACCESS/);
});
