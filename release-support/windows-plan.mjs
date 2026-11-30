import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { prepareDesktopRelease } from "../scripts/desktop-release.mjs";
import { certumWindowsUpdateUrl } from "../scripts/windows-complete-local/signing.mjs";

const [directory, output] = process.argv.slice(2);
const input = JSON.parse(await readFile(new URL("./desktop-input.json", import.meta.url), "utf8"));
const published = await prepareDesktopRelease(directory, input.geaSourceSha);
assert.equal(published.platform, "win-x64");
assert.equal(published.version, input.desktopVersion);
assert.equal(published.localCandidate, false);
assert.equal(published.prefix, new URL(certumWindowsUpdateUrl).pathname.slice(1));
const [installer, blockmap, feed] = published.files;
const baseline = {
  version: "0.2.0-rc.2.20261127.1",
  sha256: "db9ad95eec6f5298c35f8b16d8624562eafa236cae66aae6e9b4182c830fa8dd",
};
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
    },
    null,
    2,
  ),
);
