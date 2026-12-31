import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import asar from "@electron/asar";

const req = createRequire(import.meta.url);
const sha = (bytes) => createHash("sha256").update(bytes).digest("hex");

export function packIsolatedClients(archive, { corePath, files }) {
  const changes = new Map();
  const modules = [];
  const source = new Map(files.map((row) => [row.path, row.sha256]));
  for (const [path, entry] of packed(asar.getRawHeader(archive).header.files)) {
    const match =
      /^dsh\/node_modules\/@deepseek-ai\/dsh-client-(ui-workspace|ui-conversation)\/(.+)$/.exec(
        path,
      );
    if (!match || ["LICENSE", "package.json"].includes(match[2])) continue;
    const file = "packages/client/" + match[1] + "/" + match[2];
    const bytes = readFileSync(join(corePath, file));
    const sha256 = sha(bytes);
    assert.equal(sha256, source.get(file), file);
    if (sha256 !== entry.integrity.hash) changes.set(path, bytes);
    if (match[2] === "lib/client.js") modules.push({ path, sha256 });
  }
  assert.equal(modules.length, 2);
  return { changes, modules };
}

function* packed(files, parent = "") {
  for (const [name, entry] of Object.entries(files)) {
    const key = parent + name;
    if (entry.files) yield* packed(entry.files, key + "/");
    else if (!entry.unpacked) yield [key, entry];
  }
}

export function writeChangedAsar(source, target, changes) {
  const { Pickle } = req("@electron/asar/lib/pickle");
  const { header: base, headerSize } = asar.getRawHeader(source);
  const header = structuredClone(base);
  const original = readFileSync(source).subarray(8 + headerSize);
  const parts = [];
  const remaining = new Set(changes.keys());
  for (const name of remaining) {
    if (!name.includes("/") && !Object.hasOwn(header.files, name)) {
      assert.match(name, /^[a-z-]+\.(?:mjs|cjs|json)$/);
      header.files[name] = {
        offset: String(original.length),
        size: 0,
        integrity: { blockSize: 4194304 },
      };
    }
  }
  let offset = 0;
  let previous = 0;
  for (const [key, entry] of packed(header.files)) {
    assert.equal(entry.offset, String(previous), key);
    const start = previous;
    previous += entry.size;
    const bytes = changes.get(key) ?? original.subarray(start, previous);
    entry.offset = String(offset);
    if (remaining.delete(key)) {
      const { blockSize } = entry.integrity;
      assert.ok(blockSize > 0 && bytes.length > 0);
      const blocks = [];
      for (let i = 0; i < bytes.length; i += blockSize)
        blocks.push(sha(bytes.subarray(i, i + blockSize)));
      entry.integrity = { algorithm: "SHA256", hash: sha(bytes), blockSize, blocks };
      entry.size = bytes.length;
    }
    parts.push(bytes);
    offset += bytes.length;
  }
  assert.equal(previous, original.length);
  assert.equal(remaining.size, 0);
  const data = Pickle.createEmpty();
  data.writeString(JSON.stringify(header));
  const size = Pickle.createEmpty();
  size.writeUInt32(data.toBuffer().length);
  writeFileSync(target, Buffer.concat([size.toBuffer(), data.toBuffer(), ...parts]), {
    flag: "wx",
  });
}
