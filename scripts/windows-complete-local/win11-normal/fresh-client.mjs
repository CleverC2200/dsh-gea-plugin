import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Readable } from "node:stream";
import { finished } from "node:stream/promises";

const digest = (data) => createHash("sha256").update(data).digest("hex");

export async function prepareClient(unpacked, desktop) {
  const require = createRequire(
    createRequire(join(desktop, "package.json")).resolve("app-builder-lib/package.json"),
  );
  const asar = require("@electron/asar");
  const { NtExecutable, NtExecutableResource } = require("resedit");
  const input = join(unpacked, "resources", "app.asar");
  const output = join(unpacked, "resources", "fresh.asar");
  const image = join(unpacked, "GEA Desktop.exe");
  const bytes = await readFile(image);
  assert.equal(digest(bytes), "da7ba8d6a764f03fcbddefc537743d336969758120f6084d5e3a6db24f6dd81f");
  assert.equal(
    digest(await readFile(input)),
    "352ab76fbce882af1ea1339fef4df4e4c500692596061ceb187caba32d8d1406",
  );
  const original = asar.getRawHeader(input);
  const entry = "installation-readiness.cjs";
  const replacement = await readFile(
    new URL("../../../desktop/installation-readiness.cjs", import.meta.url),
  );
  const streams = [];
  function collect(tree, parent) {
    for (const [name, info] of Object.entries(tree.files)) {
      const path = join(parent, name);
      if (info.files) {
        streams.push({ path, type: "directory" });
        collect(info, path);
      } else {
        assert.ok(info.integrity && !info.link && !info.executable);
        streams.push({
          path,
          type: "file",
          unpacked: info.unpacked,
          stat: { size: path === entry ? replacement.length : info.size, mode: 0o644 },
          streamGenerator: () =>
            Readable.from([path === entry ? replacement : asar.extractFile(input, path)]),
        });
      }
    }
  }
  collect(original.header, "");
  await finished(await asar.createPackageFromStreams(output, streams));
  const generated = asar.getRawHeader(output);
  assert.deepEqual(asar.listPackage(input), asar.listPackage(output));
  for (const { path, type } of streams) {
    if (type !== "file") continue;
    const next = asar.statFile(output, path);
    assert.equal(next.unpacked, asar.statFile(input, path).unpacked);
    assert.equal(
      next.integrity.hash,
      path === entry ? digest(replacement) : asar.statFile(input, path).integrity.hash,
    );
    assert.equal(digest(asar.extractFile(output, path)), next.integrity.hash);
  }
  const exe = NtExecutable.from(bytes);
  const resources = NtExecutableResource.from(exe);
  const entries = resources.entries.filter(
    (item) => item.type === "INTEGRITY" && item.id === "ELECTRONASAR",
  );
  assert.equal(entries.length, 1);
  const hashes = JSON.parse(Buffer.from(entries[0].bin).toString());
  const items = hashes.filter((item) => item.file === "resources\\app.asar");
  assert.equal(items.length, 1);
  assert.equal(items[0].alg, "SHA256");
  assert.equal(items[0].value, digest(original.headerString));
  items[0].value = digest(generated.headerString);
  entries[0].bin = Buffer.from(JSON.stringify(hashes));
  resources.outputResource(exe);
  await writeFile(image, Buffer.from(exe.generate()));
  const check = NtExecutableResource.from(NtExecutable.from(await readFile(image)));
  assert.deepEqual(
    check.entries.map((item) => [item.type, item.id, digest(Buffer.from(item.bin))]),
    resources.entries.map((item) => [item.type, item.id, digest(Buffer.from(item.bin))]),
  );
  asar.uncacheAll();
  await rename(output, input);
  await rename(output + ".unpacked", join(desktop, "fresh-verified.unpacked"));
  return {
    client: digest(replacement),
    asar: digest(await readFile(input)),
    executable: digest(await readFile(image)),
    entries: streams.length,
  };
}
