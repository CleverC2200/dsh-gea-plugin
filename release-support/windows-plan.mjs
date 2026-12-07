import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { prepareDesktopRelease } from "../scripts/desktop-release.mjs";
import { certumWindowsUpdateUrl } from "../scripts/windows-complete-local/signing.mjs";

const [directory, output, baselineKind] = process.argv.slice(2);
const input = JSON.parse(await readFile(new URL("./desktop-input.json", import.meta.url), "utf8"));
const published = await prepareDesktopRelease(directory, input.geaSourceSha);
assert.equal(published.platform, "win-x64");
assert.equal(published.version, input.desktopVersion);
assert.equal(published.localCandidate, false);
assert.equal(published.prefix, new URL(certumWindowsUpdateUrl).pathname.slice(1));
const [installer, blockmap, feed] = published.files;
const legacy = {
  version: "0.2.0-rc.2.20261028.1",
  sha256: "10a82cd7bc5fabc6caf399ef4c7726a4243842de104de334a94c7f30b2e3122c",
  url: "https://synear-gea.oss-cn-hangzhou.aliyuncs.com/client-release/raw/8a14fd8a4261a8896bbea07a6d5e9e84b8f11596/desktop/GEA-Desktop-0.2.0-rc.2.20261028.1-win-x64-complete-local-unsigned.exe",
};
const current = {
  version: "0.2.0-rc.2.20261202.1",
  sha256: "110abc6fc2737c4f95840b8d2a7d7676cd08d78070e624197153ce0c06f29f0f",
  source: "1b64181cc10ef072c0e774c91f960b7f94e4857a",
};
current.url = "https://synear-gea.oss-cn-hangzhou.aliyuncs.com/client-release/raw/" + current.source
  + "/desktop/Synear-GEA-" + current.version + "-win-x64-signed.exe";
const baseline = baselineKind === "legacy" ? legacy : current;
await writeFile(
  output,
  JSON.stringify(
    {
      version: published.version,
      sourceSha: published.sourceSha,
      coreSha: input.seed.core.head,
      packages: input.seed.packages.map(({ name, version }) => ({ name, version })),
      certumWindowsUpdateUrl,
      directory: dirname(installer.path),
      installer,
      blockmap,
      feed,
      baseline,
      failedUpgrade: current,
    },
    null,
    2,
  ),
);
