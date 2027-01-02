import assert from "node:assert/strict";
import test from "node:test";
import source from "../package.json" with { type: "json" };
import { productionManifest } from "./production-manifest.mjs";
import { supportedCores, supportsRegisteredCores, validSdkPeers } from "./supported-cores.mjs";

const core = { head: "8f9cd993bccded99b4b01fe517f3823dfc61a1f5", version: "0.4.0-rc.1" };
const versions = {
  "@cleverc2200/dsh-agent-workbench": "0.1.311-r17.5",
  "dsh-agent-manage": "0.6.3-company.118.r17.1",
  "@changfenhuang/dsh-genui": "0.18.0-company.2.r17.1",
};

test("RC production keeps the declared SDK exact and rejects aliases, combined ranges and absent peers", () => {
  const tools = "@deepseek-ai/dsh-tools";
  for (const [name, range] of [
    [tools, "*"],
    [tools, "^0.4.0-rc.1"],
    [tools, "0.2.0-rc.2 || 0.2.1-alpha.1 || 0.4.0-rc.1"],
    ["@deepseek-ai/cordis", "4.0.4"],
    ["@deepseek-ai/dsh-unknown", core.version],
  ]) {
    const peerDependencies = { ...source.peerDependencies, [name]: range };
    assert.throws(
      () => productionManifest({ ...source, peerDependencies }, versions),
      /SDK_PEER_INCOMPATIBLE/,
    );
  }
  for (const overrides of [
    { engines: {} },
    { engines: { dsh: ">=0.2" } },
    { peerDependencies: {} },
    { peerDependencies: { [tools]: core.version } },
  ]) {
    assert.throws(
      () => productionManifest({ ...source, ...overrides }, versions),
      /SDK_PEER_INCOMPATIBLE/,
    );
  }
  const result = productionManifest(source, versions);
  assert.deepEqual(result.peerDependencies, source.peerDependencies);
  assert.equal(result.engines.dsh, core.version);
  assert.equal(validSdkPeers(result, core), true);
});

test("RC delivery supports only the exact registered Core and keeps the legacy declaration separate", () => {
  const earlier = { ...core, head: "3d0dc85813a4baf8a401d8f64086b48e06ab3125" };
  const legacy = { head: "639ed015397290b3745d163aafe02ffee4aa3f84", version: "0.2.0-rc.2" };
  const previous = {
    peerDependencies: { "@deepseek-ai/dsh-tools": "0.2.0-rc.2 || 0.2.1-alpha.1" },
  };
  assert.ok(supportedCores.some(({ head }) => head === core.head));
  assert.equal(validSdkPeers(previous, legacy), true);
  assert.equal(validSdkPeers(source, earlier), false);
  assert.equal(validSdkPeers(source, legacy), false);
  assert.equal(validSdkPeers(previous, core), false);
  assert.equal(supportsRegisteredCores({ core, supportedCores: [core] }), true);
  assert.equal(supportsRegisteredCores({ core, supportedCores: [core, legacy] }), false);
  assert.equal(supportsRegisteredCores({ core: earlier, supportedCores: [earlier] }), false);
});

test("the RC production package retains the Core registration required by desktop preflight", () => {
  const manifest = productionManifest(source, versions);
  assert.deepEqual(
    manifest.files.filter((file) => file.startsWith("scripts/")),
    ["scripts/supported-cores.json"],
  );
  assert.equal(manifest.files.includes("npm-shrinkwrap.json"), true);
  assert.equal(Object.hasOwn(manifest, "devDependencies"), false);
  assert.equal(Object.hasOwn(manifest, "scripts"), false);
});
