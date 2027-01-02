import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { windows04 } from "./desktop-core.mjs";

const digest = (bytes) => createHash("sha256").update(bytes).digest("hex");

export async function prepareWindowsClients(desktop, runtime, evidence) {
  if (!evidence) throw Error("GEA_CORE_PREDECESSOR_REQUIRED");
  const source = join(dirname(evidence), "client-input");
  const receipt = await readFile(join(source, "receipt.json"));
  assert.equal(digest(receipt), "c2f9f9636f895db4af4070efba7f1582a0229efaa477f687e87adbeb7eeb7fe6");
  const { head, base, files } = JSON.parse(receipt);
  assert.equal(base, windows04.head);
  const expected = new Map(files.map((row) => [row.path, row.sha256]));
  const { verifyDesktopRuntime, writeDesktopRuntimeAsync } = await import(
    pathToFileURL(join(desktop, "src/runtime-tree.ts"))
  );
  const before = await verifyDesktopRuntime(runtime, windows04.version);
  const modules = [];
  for (const row of before.files) {
    const key =
      /^node_modules\/@deepseek-ai\/dsh-client-(ui-conversation|ui-workspace)\/(.+)$/.exec(
        row.path,
      );
    if (!key || ["LICENSE", "package.json"].includes(key[2])) continue;
    const file = "packages/client/" + key[1] + "/" + key[2];
    const sha256 = expected.get(file);
    if (row.sha256 !== sha256) {
      const bytes = await readFile(join(source, file));
      assert.equal(digest(bytes), sha256, file);
      await writeFile(join(runtime, row.path), bytes);
    }
    if (key[2] === "lib/client.js") modules.push({ path: "dsh/" + row.path, sha256 });
  }
  assert.equal(modules.length, 2);
  await writeDesktopRuntimeAsync(
    runtime,
    before.release,
    before.sharedPackages.map((item) => item.name),
  );
  await verifyDesktopRuntime(runtime, windows04.version);
  return { head, modules };
}

export function verifyWindowsClients(expected, metadata, extract) {
  assert.deepEqual(metadata.dshClientBuild, expected);
  for (const { path, sha256 } of expected.modules)
    assert.equal(digest(extract(path)), sha256, path);
}
