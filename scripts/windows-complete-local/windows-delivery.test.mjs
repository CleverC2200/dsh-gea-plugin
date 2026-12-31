import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import YAML from "yaml";

const workflow = YAML.parse(
  readFileSync(new URL("../../.github/workflows/delivery-fixtures.yml", import.meta.url), "utf8"),
);
const steps = workflow.jobs["windows-complete-package"].steps;

test("Windows completion collects both desktop manifests", () => {
  const path = steps
    .find((s) => s.name === "Keep installer and original build evidence")
    .with.path.split("\n");
  for (const feed of ["stable", "nightly"])
    assert.ok(
      path.includes("core/apps/desktop/.desktop-build/targets/win-x64/artifacts/" + feed + ".yml"),
      feed,
    );
});

test("Windows 0.4 selects an existing run before signing, leaving 0.2 and cache preparation unchanged", () => {
  const step = steps.find((s) => s.id === "desktop-core");
  const script = step.run
    .split("<<'NODE'")[1]
    .split("\nNODE")[0]
    .replace("./gea/scripts/", "./scripts/");
  const dir = mkdtempSync(join(tmpdir(), "gea-selector-"));
  const select = (value, id) => {
    const env = {
      ...process.env,
      DESKTOP_INPUT_JSON: value ? JSON.stringify(value) : "",
      GITHUB_OUTPUT: join(dir, id),
      GITHUB_ENV: join(dir, id + "-env"),
    };
    const result = spawnSync(process.execPath, ["--input-type=module"], {
      input: script,
      cwd: fileURLToPath(new URL("../../", import.meta.url)),
      env,
      encoding: "utf8",
    });
    return result.status === 0 ? readFileSync(env.GITHUB_OUTPUT, "utf8") : result.stderr;
  };
  const value = {
    desktopVersion: "0.4.0-rc.1.20261231.949",
    seed: { core: { head: "8f9cd993bccded99b4b01fe517f3823dfc61a1f5", version: "0.4.0-rc.1" } },
  };
  assert.match(select(value, "missing"), /DESKTOP_PREDECESSOR_RUN_REQUIRED/);
  assert.match(select({ ...value, predecessorRun: "321" }, "valid"), /predecessors=321\n/);
  for (const [key, input] of [
    ["cache", null],
    ["old", { desktopVersion: "0.2.0-rc.2.20261224.1" }],
  ])
    assert.equal(select(input, key), "head=17746ac35c8fa08e2da98f2127b05f421132cb16\n");
  const download = steps.find((s) => s.with?.name === "windows-04-predecessors");
  assert.equal(download.with["run-id"], "$" + "{{ steps.desktop-core.outputs.predecessors }}");
  assert.ok(steps.indexOf(download) < steps.findIndex((s) => s.uses?.endsWith("/windows-certum")));
  assert.match(
    steps.find((s) => s.name?.startsWith("Build full Windows package")).env
      .GEA_DESKTOP_CORE_PREDECESSORS,
    /windows-04-predecessors\/predecessors\.json/,
  );
});

test("cache reuse validates each registered runtime against its own Core version", async () => {
  const { windowsRuntimeVersion } = await import("./prepare.mjs");
  assert.equal(windowsRuntimeVersion("17746ac35c8fa08e2da98f2127b05f421132cb16"), "0.2.0-rc.2");
  assert.equal(windowsRuntimeVersion("8f9cd993bccded99b4b01fe517f3823dfc61a1f5"), "0.4.0-rc.1");
});

test("the Windows 0.4 desktop carries the two verified repair modules", async () => {
  const { verifyWindowsClients } = await import("./windows-clients.mjs");
  const src = new Map([
    ["one", Buffer.from("a")],
    ["two", Buffer.from("b")],
  ]);
  const build = {
    head: "f".repeat(40),
    modules: [
      { path: "one", sha256: "ca978112ca1bbdcafac231b39a23dc4da786eff8147c4e72b9807785afee48bb" },
      { path: "two", sha256: "3e23e8160039594a33894f6564e1b1348bbd7a0088d42c4acb73eeaed59c009d" },
    ],
  };
  const manifest = { dshClientBuild: build };
  verifyWindowsClients(build, manifest, (path) => src.get(path));
  assert.throws(() => verifyWindowsClients(build, {}, (path) => src.get(path)));
  src.set("two", Buffer.from("changed"));
  assert.throws(() => verifyWindowsClients(build, manifest, (path) => src.get(path)));
});

test("Windows 0.4 builds the Desktop native addons before runtime signing", () => {
  const source = readFileSync(new URL("./build.mjs", import.meta.url), "utf8");
  const compiled = source.indexOf("await prepareWindows(root, output, run)");
  const native = source.indexOf(
    'await run("build-native-desktop", ["run", "build:native", "--arch", "x64"], desktop)',
  );
  assert.ok(
    compiled > 0 &&
      native > compiled &&
      native < source.indexOf('await run("sign-company-runtime"'),
  );
  assert.match(source.slice(compiled, native), /if \(windowsScripts\)\s*$/);
});

test("Windows 0.4 uses the frozen Core and native inputs before signing, with the old checkout intact", () => {
  const restored = steps.find((s) => s.with?.name === "windows-04-predecessors");
  const checkout = steps.find((s) => s.with?.repository === "CleverC2200/deepseek-harness");
  const source = steps.find((s) => s.run?.includes("restore-windows-input.ps1"));
  assert.equal(checkout.if, "steps.desktop-core.outputs.predecessors == ''");
  assert.equal(source.if, "steps.desktop-core.outputs.predecessors != ''");
  assert.ok(steps.indexOf(restored) < steps.indexOf(source));
  assert.ok(steps.indexOf(source) < steps.findIndex((s) => s.uses?.endsWith("/windows-certum")));
  assert.match(source.run, /windows-04-predecessors/);
  assert.match(source.run, /DSH_DESKTOP_BUILD_COMMIT/);
});
