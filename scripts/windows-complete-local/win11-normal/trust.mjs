import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { X509Certificate } from "node:crypto";
import {
  publisherIdentity,
  verifyWindowsSetup,
  WindowsUpdateTrust,
} from "./windows-update-trust.mjs";

assert.equal(process.platform, "win32");
assert.equal(process.env.COMPUTERNAME, "GEA-VM");
const base = import.meta.dirname;
const publisher = publisherIdentity(
  new X509Certificate(readFileSync(join(base, "codesign-certum.cer"))),
);
const files = JSON.parse(readFileSync(join(base, "controls.json"), "utf8"));
let complete = true;
for (const key of ["unsigned", "recent", "old"]) {
  const file = join(base, key + ".exe");
  const { version, sha512 } = files[key];
  const updater = {
    installerPath: file,
    downloadedUpdateHelper: { downloadedFileInfo: { sha512 } },
  };
  const trust = new WindowsUpdateTrust((path, hash) => verifyWindowsSetup(path, hash, publisher));
  const started = Date.now();
  let result;
  try {
    await trust.accept(updater, version, [file]);
    await trust.confirm(updater, version);
    result = "verified-twice";
  } catch (e) {
    result = /^GEA_UPDATE_[A-Z_]+$/.test(e.message) ? e.message : "error";
  }
  console.log("Trust", key, result, Date.now() - started);
  if (result !== (key === "unsigned" ? "GEA_UPDATE_UNSIGNED" : "verified-twice")) complete = false;
}
if (!complete) process.exitCode = 1;
