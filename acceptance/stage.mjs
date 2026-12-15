import { join } from "node:path";
import { mkdir, writeFile, readFile, copyFile } from "node:fs/promises";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
const base = import.meta.dirname,
  input = process.env.INPUT,
  res = process.env.RES;
const sha = (b) => createHash("sha256").update(b).digest("hex");
const channel = await readFile(join(base, "channel.json"));
assert.equal(sha(channel), process.env.CHANNEL);
const payload = JSON.parse(Buffer.from(JSON.parse(channel).payloadBase64, "base64"));
await mkdir(input, { recursive: true });
await writeFile(join(input, "channel.json"), channel);
function download(url) {
  assert.ok(
    url.startsWith("https://synear-gea.oss-cn-hangzhou.aliyuncs.com/plugin-release/packages/"),
  );
  return execFileSync("curl", ["-fsS", "--max-time", "100", "--retry", "3", url], {
    maxBuffer: 100 * 1024 * 1024,
  });
}
for (const ref of [
  ...payload.releases,
  ...(payload.companionReleases ?? []),
  ...payload.optionalReleases,
  ...payload.managedReleases,
]) {
  const candidate = ref.name === "@cleverc2200/gea-dsh-prototype";
  const bytes = candidate ? await readFile(join(base, "candidate.json")) : download(ref.url);
  assert.equal(sha(bytes), ref.sha256);
  const pkg = JSON.parse(bytes);
  const tgz = candidate ? await readFile(process.env.CANDIDATE) : download(pkg.artifact.url);
  assert.equal(sha(tgz), pkg.artifact.sha256);
  assert.equal(tgz.length, pkg.artifact.size);
  await writeFile(join(input, ref.sha256 + ".release.json"), bytes);
  await writeFile(join(input, pkg.artifact.sha256 + ".tgz"), tgz);
  console.log(pkg.name, pkg.version, sha(tgz));
}
await import("./prepare.mjs");
const run = (args) =>
  execFileSync(process.env.EX, ["--expose-internals", ...args], {
    env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
    stdio: "inherit",
    timeout: 300000,
  });
const home = process.env.DSH_HOME;
await mkdir(home, { recursive: true });
await writeFile(join(home, "draft-sample.txt"), "preserved", { flag: "wx" });
const root = join(res, "app.asar");
run([
  join(root, "company-bootstrap.mjs"),
  root,
  join(res, "runtime"),
  join(res, "company-seed"),
  "--workspace=production",
]);
run([join(base, "update.mjs")]);
