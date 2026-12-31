import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import asar from "@electron/asar";
import * as runtime from "./frozen-runtime.mjs";

test("frozen runtime inventory reflects only receipted client bytes", async () => {
  const dir = await mkdtemp(join(tmpdir(), "gea-frozen-"));
  const app = join(dir, "app");
  const archive = join(dir, "app.asar");
  const pkg = "node_modules/@deepseek-ai/dsh-client-ui-conversation/";
  const source = "packages/client/ui-conversation/";
  const hash = (data) => createHash("sha256").update(data).digest("hex");
  const original = { bytes: 3, sha256: hash("old"), executable: false };
  const files = ["lib/client.js", "package.json", "unlisted.js"].map((file) => ({
    path: pkg + file,
    ...original,
  }));
  await mkdir(join(app, "dsh", pkg, "lib"), { recursive: true });
  await writeFile(join(app, "dsh", pkg, "lib/client.js"), "client");
  await writeFile(join(app, "dsh/desktop-runtime.json"), JSON.stringify({ files }));
  await asar.createPackage(app, archive);
  const receipt = join(dir, "receipt.json");
  const project = async (text) => {
    const data = JSON.stringify({
      files: ["lib/client.js", "package.json"].map((file) => ({
        path: source + file,
        bytes: text.length,
        sha256: hash(text),
      })),
    });
    await writeFile(receipt, data);
    return runtime.frozenClientDescriptor(archive, { path: receipt, sha256: hash(data) });
  };
  const result = JSON.parse(await project("client"));
  assert.deepEqual(result.files, [
    { ...files[0], bytes: 6, sha256: hash("client") },
    files[1],
    files[2],
  ]);
  await assert.rejects(project("forged"), /lib[\/]client.js/);
});
