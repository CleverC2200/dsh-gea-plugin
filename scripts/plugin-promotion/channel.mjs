import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  parsePluginChannel,
  parsePluginRelease,
  parseManagedPluginRelease,
  isManagedPluginName,
  companyPackageNames,
  testPluginChannel,
} from "../../src/shared/plugin-release.mjs";

const digest = (data) => createHash("sha256").update(data).digest("hex");
const root = "https://synear-gea.oss-cn-hangzhou.aliyuncs.com/plugin-release/";
function releaseBase() {
  const line = process.env.GEA_PLUGIN_RELEASE_LINE ?? "0.2";
  assert.ok(["0.2", "0.4"].includes(line), "UNKNOWN_PLUGIN_RELEASE_LINE");
  return line === "0.4" ? root + "0.4/" : root;
}
export const channelReferences = (channel) => [
  ...channel.releases,
  ...(channel.companionReleases ?? []),
  ...(channel.optionalReleases ?? []),
  ...(channel.managedReleases ?? []),
];

function decode(bytes, lane) {
  const { payloadBase64 } = JSON.parse(bytes);
  const payload = parsePluginChannel(JSON.parse(Buffer.from(payloadBase64, "base64")));
  assert.equal(payload.channel, lane === "stable" ? "stable" : testPluginChannel);
  assert.equal(payload.suite, true);
  const names = channelReferences(payload).map((row) => row.name);
  assert.equal(new Set(names).size, names.length);
  assert.ok(companyPackageNames.every((name) => names.includes(name)));
  return payload;
}

async function download(url) {
  const response = await fetch(url, {
    redirect: "error",
    cache: "no-store",
    signal: AbortSignal.timeout(120000),
  });
  assert.equal(response.status, 200, url);
  return Buffer.from(await response.arrayBuffer());
}

export async function readChannel(lane, envelope, read = download) {
  assert.ok(["stable", "test"].includes(lane), "UNKNOWN_CHANNEL");
  return envelope
    ? Buffer.from(envelope, "base64")
    : read(releaseBase() + "channels/plugin-detail-" + lane + ".json");
}

export async function inspectChannel(bytes, lane, save = async () => {}, read = download) {
  const base = releaseBase();
  const payload = decode(bytes, lane);
  assert.ok(
    Date.parse(payload.issuedAt) <= Date.now() && Date.now() < Date.parse(payload.expiresAt),
    "CHANNEL_TIME_INVALID",
  );
  const packages = [];
  for (const ref of channelReferences(payload)) {
    const file = ref.sha256 + ".release.json";
    assert.equal(ref.url, base + "packages/" + ref.sha256 + "/" + file);
    const metadata = await read(ref.url);
    assert.equal(digest(metadata), ref.sha256);
    const parse = isManagedPluginName(ref.name) ? parseManagedPluginRelease : parsePluginRelease;
    const { name, version, artifact } = parse(JSON.parse(metadata));
    assert.equal(name, ref.name);
    const prefix = base + "packages/" + artifact.sha256 + "/";
    assert.ok(
      artifact.url.startsWith(prefix) && /^[\w.-]+\.tgz$/.test(artifact.url.slice(prefix.length)),
    );
    const archive = await read(artifact.url);
    assert.equal(archive.length, artifact.size);
    assert.equal(digest(archive), artifact.sha256);
    await save(file, metadata);
    await save(artifact.sha256 + ".tgz", archive);
    packages.push({ name, version, sha256: artifact.sha256 });
  }
  return packages;
}
