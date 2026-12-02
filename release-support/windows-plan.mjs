import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { prepareDesktopRelease } from "../scripts/desktop-release.mjs";
import { companyWindowsUpdateUrl } from "../scripts/windows-complete-local/signing.mjs";

const [directory, output, scenario] = process.argv.slice(2);
const input = JSON.parse(await readFile(new URL("./desktop-input.json", import.meta.url), "utf8"));
const published = await prepareDesktopRelease(directory, input.geaSourceSha);
assert.equal(published.platform, "win-x64");
assert.equal(published.version, input.desktopVersion);
assert.equal(published.localCandidate, false);
assert.equal(published.prefix, new URL(companyWindowsUpdateUrl).pathname.slice(1));
const [installer, blockmap, feed] = published.files;
const baselines = {
  legacy: {
    version: "0.2.0-rc.2.20261028.1",
    sha256: "10a82cd7bc5fabc6caf399ef4c7726a4243842de104de334a94c7f30b2e3122c",
  },
  retry: {
    version: "0.2.0-rc.2.20261130.2",
    sha256: "5ecb8750f4d49517829439080edc20181407f7ea34759797dc13b1ac38ed1819",
  },
  online: {
    version: "0.2.0-rc.2.20261120.1",
    sha256: "945c2274b612c90082c8e298d4b857dc85c08f9c309f66a054e0853e7c555a81",
  },
};
await writeFile(
  output,
  JSON.stringify(
    {
      version: published.version,
      sourceSha: published.sourceSha,
      coreSha: input.seed.core.head,
      packages: input.seed.packages.map(({ name, version }) => ({ name, version })),
      companyWindowsUpdateUrl,
      directory: dirname(installer.path),
      installer,
      blockmap,
      feed,
      baseline: scenario === "online" ? baselines.online : baselines.legacy,
      failedUpgrade: baselines.retry,
    },
    null,
    2,
  ),
);
