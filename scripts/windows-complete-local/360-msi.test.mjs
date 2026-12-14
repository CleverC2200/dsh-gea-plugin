import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdir, writeFile, mkdtemp, symlink, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { writeApplicationManifest } from "./installer-recovery.mjs";
import { obsoleteFiles, installerVersion } from "./360-migration.mjs";
import { verifyInstalledFiles } from "./360-msi.mjs";

test("MSI acceptance checks every staged file, including nested entries, before launching", async (t) => {
  const home = await mkdtemp(join(tmpdir(), "gea-payload-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const root = join(home, "app");
  const manifest = join(home, "manifest.txt");
  await mkdir(join(root, "resources"), { recursive: true });
  const file = join(root, "resources", "应用.asar");
  await writeFile(file, "original");
  await writeFile(join(root, "test.dll"), "library");
  await writeApplicationManifest(root, manifest);
  assert.equal(await verifyInstalledFiles(root, manifest), 2);
  await writeFile(file, "modified");
  await assert.rejects(verifyInstalledFiles(root, manifest), /PAYLOAD_MISMATCH/);
  await rm(file);
  await assert.rejects(verifyInstalledFiles(root, manifest), /PAYLOAD_MISMATCH/);
  await rm(join(root, "resources"), { recursive: true });
  await symlink(tmpdir(), join(root, "resources"), "junction");
  await assert.rejects(
    verifyInstalledFiles(root, manifest),
    /APPLICATION_MANIFEST_ENTRY_UNSUPPORTED/,
  );
});

test("migration retires only superseded files from the previous package", () => {
  const file = (name) => "Path = " + name + "\r\nAttributes = A";
  const listing = [
    "Path = resources\r\nAttributes = D",
    file("resources\\OLD"),
    file("GEA Desktop.exe"),
  ].join("\r\n\r\n");
  assert.deepEqual(obsoleteFiles(listing, ["gea desktop.EXE", "new.dll"]), ["resources\\OLD"]);
  for (const path of ["..\\data", "D:\\data", "resources\\*", "resources\\a?.exe", "a:b"])
    assert.throws(() => obsoleteFiles(file(path), []), /INVALID_LEGACY_FILE/);
});

test("MSI compares the release date and serial in its first three fields", () => {
  const build = (suffix) => installerVersion("0.2.0-rc.2." + suffix);
  assert.equal(build("20261214.901"), "26.12.14901");
  assert.equal(build("20261214.902"), "26.12.14902");
  assert.equal(build("20270101.1"), "27.1.1001");
  for (const suffix of ["20260229.1", "20261214.0", "20261214.1000", "20261214.1+test"])
    assert.throws(() => build(suffix), /INVALID_MSI_VERSION/);
});
