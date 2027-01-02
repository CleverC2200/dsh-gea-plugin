import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { basename, dirname, join, normalize } from "node:path";
import asar from "@electron/asar";
import { inspectPluginArchive } from "../../src/host/plugin-release-source.ts";
import { officialGeaBranding, prepareOfficialGeaMain } from "../../desktop/official-branding.mjs";
import { registerDesktopCoreRefresh } from "../../desktop/prepare-core-refresh.mjs";
import { withWindowsRestartFeedback } from "../../desktop/windows-restart-feedback.mjs";
import { withWindowsUpdateTrust } from "./update-trust.mjs";
import { certumWindowsCertificate } from "./signing.mjs";
import { verifyDesktopPluginArchive } from "./input.mjs";
import { writeChangedAsar } from "./isolated-clients.mjs";

const sha = (bytes) => createHash("sha256").update(bytes).digest("hex");
const encode = (value) => Buffer.from(JSON.stringify(value, null, 2) + "\n");
const save = (path, value) => writeFile(path, encode(value), { flag: "wx" });
const read = async (path) => JSON.parse(await readFile(path));

const descriptorPath = "dsh/desktop-runtime.json";

export async function frozenClientDescriptor(archive, receipt) {
  const data = await readFile(receipt.path);
  assert.equal(sha(data), receipt.sha256, receipt.path);
  const clients = new Map(JSON.parse(data).files.map((row) => [row.path, row]));
  const descriptor = JSON.parse(asar.extractFile(archive, normalize(descriptorPath)));
  for (const row of descriptor.files) {
    const match =
      /^node_modules\/@deepseek-ai\/dsh-client-(ui-workspace|ui-conversation)\/(.+)$/.exec(
        row.path,
      );
    if (!match || ["LICENSE", "package.json"].includes(match[2])) continue;
    const client = clients.get("packages/client/" + match[1] + "/" + match[2]);
    if (!client || (client.sha256 === row.sha256 && client.bytes === row.bytes)) continue;
    const bytes = asar.extractFile(archive, join("dsh", row.path));
    assert.equal(sha(bytes), client.sha256, row.path);
    assert.equal(bytes.length, client.bytes, row.path);
    row.sha256 = client.sha256;
    row.bytes = client.bytes;
  }
  return encode(descriptor);
}

export async function projectWindowsApplication(desktop, output, archive, input) {
  const config = officialGeaBranding({ files: [], extraResources: [] }, { companySeed: true });
  const changes = new Map();
  const company = config.files.find((item) => item.to === ".");
  for (const file of [...company.filter, "windows-update-trust.mjs"])
    changes.set(file, await readFile(join(company.from, file)));
  const main = await prepareOfficialGeaMain(desktop, output);
  const trusted = withWindowsUpdateTrust(
    withWindowsRestartFeedback(await readFile(main, "utf8")),
    certumWindowsCertificate,
  );
  changes.set("lib/main.js", Buffer.from(trusted));
  changes.set("lib/preload-app.cjs", await readFile(join(dirname(main), "preload-app.cjs")));
  const metadata = JSON.parse(asar.extractFile(archive, "package.json"));
  changes.set(
    "package.json",
    encode({
      ...metadata,
      ...config.extraMetadata,
      version: input.desktopVersion,
      geaBrandingCommit: input.geaSourceSha,
      dshLocalTestBuild: true,
      dshLocalPackaging: "official-layout-gea-windows-unsigned-no-publish",
    }),
  );
  return changes;
}

async function identity(path) {
  const bytes = await readFile(path);
  return { path, size: bytes.length, sha256: sha(bytes) };
}

async function smokeWindowsRuntime(target, home, seed) {
  const resources = join(target, "resources");
  const root = join(resources, "app.asar");
  execFileSync(
    join(target, "GEA Desktop.exe"),
    [
      "--expose-internals",
      join(root, "company-bootstrap.mjs"),
      root,
      join(resources, "runtime"),
      join(resources, "company-seed"),
      "--workspace=production",
    ],
    {
      env: { ...process.env, ELECTRON_RUN_AS_NODE: "1", DSH_HOME: home },
      stdio: "inherit",
    },
  );
  const receipt = await read(join(home, "profiles/desktop/gea/bootstrap/receipt.json"));
  assert.equal(receipt.status, "installed");
  assert.deepEqual(
    receipt.packages,
    seed.packages.map(({ name, version }) => ({ name, version })),
  );
  return receipt;
}

export async function buildFrozenWindows(root, gea, input, file) {
  const { prepareWindowsCandidate, packageWindowsCandidate } = await import("./isolated-nsis.mjs");
  const { receipt, output, evidence, ui } = input.frozenRuntime;
  const base = await read(receipt);
  const desktop = join(root, "apps/desktop");
  const candidate = join(output, "desktop");
  const target = join(candidate, "win-unpacked");
  const source = dirname(base.executable.path);
  const resources = join(target, "resources");
  const app = "resources/app.asar";
  const policy = "resources/scripts/ci-core-policy.json";
  const manifest = "resources/company-seed/manifest.json";
  const version = input.desktopVersion;
  const bytes = await readFile(base.index.path);
  assert.equal(sha(bytes), base.index.sha256);
  const inventory = new Map(JSON.parse(bytes));
  const archive = join(source, app);
  assert.equal(sha(await readFile(archive)), inventory.get(app));
  assert.equal(sha(await readFile(join(source, manifest))), inventory.get(manifest));
  const seed = structuredClone(input.seed);
  for (const row of seed.packages) {
    const name = "resources/company-seed/archives/" + row.file;
    const path = join(source, name);
    assert.equal(inventory.get(name), row.sha256);
    assert.equal(sha(await readFile(path)), row.sha256);
    verifyDesktopPluginArchive(path, row, input);
    const pkg = await inspectPluginArchive(path);
    assert.equal(pkg.name, row.name);
    assert.equal(pkg.version, row.version);
  }
  await mkdir(candidate);
  const changes = await projectWindowsApplication(desktop, candidate, archive, input);
  changes.set(descriptorPath, await frozenClientDescriptor(archive, base.clientBuild.receipt));
  for (const row of seed.core.artifacts)
    if (changes.has(row.path)) row.sha256 = sha(changes.get(row.path));
  await copyFiles(
    [...inventory].filter(([name]) => name !== app && name !== manifest),
    source,
    target,
  );
  const bundled = join(target, app);
  writeChangedAsar(archive, bundled, changes);
  for (const [name, data] of changes)
    assert.ok(data.equals(asar.extractFile(bundled, normalize(name))), name);
  await save(join(target, manifest), seed);
  const registration = await registerDesktopCoreRefresh({
    resources,
    asar,
    scope: "windows-candidate",
    coreRepository: root,
    evidence,
  });
  const update = await prepareWindowsCandidate({ desktop, version, candidate });
  for (const name of [app, manifest, policy, "GEA Desktop.exe", "resources/app-update.yml"])
    inventory.set(name, sha(await readFile(join(target, name))));
  const index = join(candidate, "files.json");
  await writeFile(
    index,
    JSON.stringify([...inventory].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))),
    { flag: "wx" },
  );
  const firstInstall = await smokeWindowsRuntime(target, join(output, "offline-new-install"), seed);
  await save(join(candidate, "first-install-receipt.json"), firstInstall);
  const artifact = await packageWindowsCandidate({
    desktop,
    version,
    candidate,
    ui,
    output: join(output, "artifacts"),
    input: file,
    fromNightly: input.fromNightly === true,
  });
  const result = join(candidate, "result.json");
  await save(result, {
    status: "packaged-windows-candidate",
    desktopVersion: version,
    coreSha: seed.core.head,
    coreRoot: root,
    geaSha: input.geaSourceSha,
    geaRoot: gea,
    geaPluginSourceSha: input.pluginSourceSha,
    clientBuild: base.clientBuild,
    frozenRuntime: await identity(receipt),
    inputSha256: sha(await readFile(file)),
    executable: await identity(join(target, "GEA Desktop.exe")),
    appAsar: await identity(bundled),
    entry: { path: "official-main.cjs", sha256: sha(changes.get("official-main.cjs")) },
    packaged: JSON.parse(changes.get("package.json")),
    registration,
    seed,
    update,
    windowsHost: "win32-x64",
    index: await identity(index),
    freshCompanyProfileProvisioning: firstInstall,
    artifact: basename(artifact.installer),
    sha256: artifact.sha256,
    size: artifact.size,
    files: artifact.files,
    fromNightly: artifact.fromNightly,
    unsigned: true,
    windowsSigning: null,
    publish: false,
    release: false,
    localCandidate: true,
    nativeDeviceAcceptance: "not performed",
    actualNativeUpdateAcceptance: false,
  });
  console.log(await identity(result));
}

async function copyFiles(rows, source, target) {
  for (const [file] of rows) assert.ok(!normalize(file).split(/[\\/]/).includes(".."));
  for (const dir of new Set(rows.map(([file]) => dirname(join(target, file)))))
    await mkdir(dir, { recursive: true });
  let next = 0;
  async function copy() {
    while (next < rows.length) {
      const [file, expected] = rows[next++];
      const bytes = await readFile(join(source, file));
      assert.equal(sha(bytes), expected, file);
      await writeFile(join(target, file), bytes, { flag: "wx" });
    }
  }
  await Promise.all(Array.from({ length: 12 }, copy));
}
