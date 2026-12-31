import assert from "node:assert/strict";
import test from "node:test";
import { runInNewContext } from "node:vm";
import { X509Certificate, createHash } from "node:crypto";
import { realpath, mkdtemp, rm, writeFile, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  checkWindowsSignature,
  WindowsUpdateTrust,
  publisherIdentity,
} from "../../desktop/windows-update-trust.mjs";
import { withWindowsUpdateTrust } from "./update-trust.mjs";
import { certumWindowsCertificate, companyWindowsCertificate } from "./signing.mjs";

const cert = new X509Certificate(await readFile(certumWindowsCertificate));
const publisher = publisherIdentity(cert);
const sha512 = createHash("sha512").update("sample").digest("base64");
const path = "C:\\temp\\setup.exe";
const proof = {
  path,
  status: "Valid",
  type: "Authenticode",
  timestamped: true,
  signer: cert.raw.toString("base64"),
  sha512,
};
const check = (output) => checkWindowsSignature(output, path, sha512, publisher);

test("only explicit system trust for the intended signed file and publisher qualifies", async () => {
  const other = new X509Certificate(await readFile(companyWindowsCertificate));
  const output = (change) => ({ stdout: JSON.stringify({ ...proof, ...change }), stderr: "" });
  check(output({}));
  for (const invalid of [
    { status: "NotSigned" },
    { status: "UnknownError" },
    { status: "HashMismatch" },
    { status: 0 },
    { type: "Catalog" },
    { timestamped: false },
    { timestamped: "true" },
    { path: "C:\\temp\\other.exe" },
    { path: undefined },
    { signer: undefined },
    { signer: other.raw.toString("base64") },
    { sha512: "invalid" },
  ])
    assert.throws(() => check(output(invalid)), /GEA_UPDATE_/);
  for (const stdout of ["", "NotSigned", "null", "{}", "timed out"])
    assert.throws(() => check({ stdout, stderr: "" }), /GEA_UPDATE_/);
  assert.throws(() => check({ ...output({}), stderr: "warning" }), /GEA_UPDATE_/);
  assert.throws(() => checkWindowsSignature(output({}), path, sha512, null), /PUBLISHER_MISMATCH/);
});

async function scenario(t, verify) {
  const dir = await mkdtemp(join(await realpath(tmpdir()), "gea-trust-"));
  const file = join(dir, "setup.exe");
  t.after(() => rm(dir, { recursive: true, force: true }));
  await writeFile(file, "sample");
  let installs = 0;
  const updater = {
    installerPath: file,
    downloadedUpdateHelper: { downloadedFileInfo: { sha512 } },
    quitAndInstall(silent, run) {
      assert.ok(silent && run);
      installs++;
    },
  };
  const gate = new WindowsUpdateTrust(verify);
  return {
    updater,
    gate,
    file,
    installs: () => installs,
    accept: () => gate.accept(updater, "v", [file]),
    confirm: () => gate.confirm(updater, "v"),
    install: () => gate.install(updater, "v"),
  };
}

test("download completion and cache hits cannot substitute for explicit signature evidence", async (t) => {
  for (const verify of [
    async () => null,
    async () => undefined,
    async () => false,
    async () => {
      throw Error("timeout");
    },
  ]) {
    const lane = await scenario(t, verify);
    await assert.rejects(lane.accept);
    assert.throws(lane.install);
    assert.equal(lane.installs(), 0);
  }
});

test("revalidate after confirmation and consume authorization exactly once", async (t) => {
  let count = 0;
  const lane = await scenario(t, async (path, digest) => {
    assert.equal(path, lane.file);
    assert.equal(digest, sha512);
    count++;
    return true;
  });
  await lane.accept();
  assert.throws(lane.install);
  await lane.confirm();
  lane.install();
  assert.throws(lane.install);
  assert.equal(count, 2);
  assert.equal(lane.installs(), 1);
});

test("a failed second check, different target, changed bytes or replacement download revokes approval", async (t) => {
  for (const change of ["unavailable", "target", "file", "path", "digest", "web", "repeat"]) {
    let checks = 0;
    const lane = await scenario(t, async () => ++checks === 1 || change !== "unavailable");
    await lane.accept();
    if (change === "unavailable") await assert.rejects(lane.confirm);
    else {
      await lane.confirm();
      if (change === "target") assert.throws(() => lane.gate.install(lane.updater, "v2"));
      if (change === "file") await writeFile(lane.file, "replacement");
      if (change === "path") lane.updater.installerPath += ".other";
      if (change === "digest")
        lane.updater.downloadedUpdateHelper.downloadedFileInfo.sha512 = "other";
      if (change === "web") lane.updater.downloadedUpdateHelper.packageFile = "other";
      if (change === "repeat") await assert.rejects(lane.gate.accept(lane.updater, "v", []));
    }
    if (change !== "target") assert.throws(lane.install);
    assert.equal(lane.installs(), 0);
  }
});

test("Windows assembly refuses drift at every download, confirmation and handoff anchor", () => {
  const anchors = [
    "this.updater = updater;",
    "await this.updater.downloadUpdate();",
    "if (!await this.beforeRestart())",
    "new DesktopUpdateCoordinator(publishUpdate, async () => {",
    'await track("desktop_upgrade_install_restart_click", {});',
    "this.updater.quitAndInstall(true, true);",
  ];
  const source = anchors.join("\n");
  const built = withWindowsUpdateTrust(source, certumWindowsCertificate);
  assert.ok(built.includes(JSON.stringify(publisher)));
  assert.ok(built.indexOf("await confirmWindowsUpdate()") < built.indexOf("await track("));
  assert.ok(!built.includes(".quitAndInstall("));
  for (const anchor of anchors) {
    assert.throws(
      () => withWindowsUpdateTrust(source.replace(anchor, ""), certumWindowsCertificate),
      /DRIFT/,
    );
    assert.throws(() => withWindowsUpdateTrust(source + anchor, certumWindowsCertificate), /DRIFT/);
  }
});

test("a cancelled or superseded download cannot reach trust or report readiness", async () => {
  const download = "await this.updater.downloadUpdate(this.cancellation);";
  const guard = "if (generation !== this.generation || this.disposed) return this.current;";
  const source = `this.updater = updater;
    async function receive(version, generation) {
      ${download}
      ${guard}
      return "ready";
    }
    if (!await this.beforeRestart()) return;
    new DesktopUpdateCoordinator(publishUpdate, async () => {
      await track("desktop_upgrade_install_restart_click", {});
    });
    this.updater.quitAndInstall(true, true);`;
  const built = withWindowsUpdateTrust(source, certumWindowsCertificate);
  const receive = runInNewContext(
    "(" +
      built.slice(
        built.indexOf("async function receive"),
        built.indexOf("if (!await this.beforeRestart"),
      ) +
      ")",
  );
  for (const change of ["none", "cancel", "switch", "dispose", "verify"]) {
    const context = { cancellation: {}, current: "retired", generation: 1 };
    let verified = 0;
    const files = ["setup.exe"];
    context.updater = {
      async downloadUpdate(token) {
        assert.equal(token, context.cancellation);
        if (change === "cancel") throw Error("cancelled");
        if (change === "switch") context.generation++;
        if (change === "dispose") context.disposed = true;
        return files;
      },
    };
    context.geaTrust = {
      async accept(updater, version, paths) {
        verified++;
        assert.equal(updater, context.updater);
        assert.equal(version, "v");
        assert.equal(paths, files);
        if (change === "verify") context.generation++;
      },
    };
    const result = receive.call(context, "v", 1);
    if (change === "cancel") await assert.rejects(result, /cancelled/);
    else assert.equal(await result, change === "none" ? "ready" : "retired");
    assert.equal(verified, Number(change === "none" || change === "verify"));
  }
  for (const changed of [
    source.replace(guard, ""),
    source.replace("this.cancellation", "other"),
    source + download,
    source + "await this.updater.downloadUpdate();",
  ])
    assert.throws(() => withWindowsUpdateTrust(changed, certumWindowsCertificate), /DRIFT/);
});
