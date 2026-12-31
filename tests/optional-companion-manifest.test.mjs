import test from "node:test";
import assert from "node:assert/strict";
import semver from "semver";
import { readFile } from "node:fs/promises";
import { validatePluginCombination } from "../src/shared/plugin-release.mjs";
import { productionManifest } from "../scripts/production-manifest.mjs";
const source = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8"));
const rc = source.engines?.dsh === "0.4.0-rc.1";
const versions = {
  "@cleverc2200/dsh-agent-workbench": rc ? "0.1.327-r17.1" : "0.1.10",
  "dsh-agent-manage": source.peerDependencies["dsh-agent-manage"],
  "@changfenhuang/dsh-genui": rc ? "0.18.0-company.2.r17.1" : "0.11.3",
};
test("ordinary three-package manifest keeps required companions and exact optional enhancement peers", () => {
  const manifest = productionManifest(source, versions);
  for (const name of ["@cleverc2200/dsh-agent-workbench", "dsh-agent-manage"]) {
    assert.equal(manifest.peerDependencies[name], source.peerDependencies[name] ?? versions[name]);
    assert.notEqual(manifest.peerDependenciesMeta?.[name]?.optional, true);
  }
  assert.deepEqual(
    Object.keys(manifest.peerDependenciesMeta).filter(
      (key) => manifest.peerDependenciesMeta[key].optional && !key.startsWith("@deepseek-ai/"),
    ),
    ["@changfenhuang/dsh-genui"],
  );
  const name = "@changfenhuang/dsh-genui";
  assert.equal(manifest.peerDependencies[name], source.peerDependencies?.[name] ?? versions[name]);
  assert.equal(manifest.peerDependenciesMeta?.[name]?.optional, true);
  assert.equal(manifest.dependencies[name], undefined);
  assert.equal(
    manifest.peerDependencies["@deepseek-ai/cordis"],
    rc ? "4.3.0" : "4.0.4 || 4.0.5-alpha.1",
  );
});
test("production manifest preserves an existing exact peer when another package gets an independent version", () => {
  const manifest = productionManifest(source, {
    ...versions,
    "dsh-agent-manage": "0.6.3-company.7",
  });
  assert.equal(
    manifest.peerDependencies["dsh-agent-manage"],
    source.peerDependencies["dsh-agent-manage"],
  );
  assert.notEqual(manifest.peerDependencies["dsh-agent-manage"], "0.6.3-company.7");
  const ranged = productionManifest(
    {
      ...source,
      peerDependencies: {
        ...source.peerDependencies,
        "dsh-agent-manage": "^0.6.3",
      },
    },
    versions,
  );
  assert.equal(ranged.peerDependencies["dsh-agent-manage"], "^0.6.3");
});

test("production release accepts the integrated inventory companion versions", () => {
  const targets = {
    "@cleverc2200/dsh-agent-workbench": rc ? "0.1.328-r17.1" : "0.1.46",
    "dsh-agent-manage": rc ? "0.6.3-company.120.r17.1" : "0.6.3-company.42",
  };
  const manifest = productionManifest(source, { ...versions, ...targets });
  for (const [name, version] of Object.entries(targets))
    assert.equal(
      semver.satisfies(version, manifest.peerDependencies[name]),
      true,
      `${name}@${version} must be installable in the released suite`,
    );
});

test("GenUI source update preserves installed optional companion compatibility", () => {
  const manifest = productionManifest(source, {
    ...versions,
    "@changfenhuang/dsh-genui": rc ? "0.18.0-company.2.r17.2" : "0.16.0-company.1",
  });
  for (const version of [
    undefined,
    ...(rc ? ["0.18.0-company.2.r17.1", "0.18.0-company.2.r17.2"] : ["0.11.3", "0.16.0-company.1"]),
  ]) {
    const peers = Object.entries(manifest.peerDependencies)
      .filter(([name]) => name !== "@changfenhuang/dsh-genui")
      .map(([name, range]) => ({
        name,
        version: semver.minVersion(range).version,
      }));
    if (version) peers.push({ name: "@changfenhuang/dsh-genui", version });
    assert.deepEqual(
      validatePluginCombination({
        core: { sdk: {} },
        manifests: [manifest, ...peers],
      }),
      [],
    );
  }
  assert.equal(
    semver.satisfies("0.15.0", manifest.peerDependencies["@changfenhuang/dsh-genui"]),
    false,
  );
  assert.equal(
    semver.satisfies("0.17.0", manifest.peerDependencies["@changfenhuang/dsh-genui"]),
    false,
  );
  assert.equal(manifest.dependencies["@changfenhuang/dsh-genui"], undefined);
});
