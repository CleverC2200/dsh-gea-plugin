import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve, join } from "node:path";
import { readSourceWindowInputs } from "../tests/fixtures/source-window-inputs.mjs";

const root = resolve(import.meta.dirname, "..");

test(
  "ordinary GEA artifact locks only runtime dependencies and preserves Host-provided peer contracts",
  { timeout: 120000 },
  async (t) => {
    const { core } = await readSourceWindowInputs();
    const pnpm = resolve(core, "apps/desktop/node_modules/pnpm/bin/pnpm.mjs");
    const work = await mkdtemp(join(tmpdir(), "gea-production-package-"));
    t.after(() => rm(work, { recursive: true, force: true }));
    const source = JSON.parse(await readFile(join(root, "package.json"), "utf8"));
    const versions = {
      "@cleverc2200/gea-dsh-prototype": source.version,
      "@cleverc2200/dsh-agent-workbench": "0.1.328-r17.2",
      "dsh-agent-manage": "0.6.3-company.120.r17.3",
      "@changfenhuang/dsh-genui": "0.18.0-company.2.r17.1",
    };
    const input = join(work, "input"),
      output = join(work, "packages"),
      declared = join(work, "versions.json");
    await writeFile(declared, JSON.stringify(versions));
    execFileSync(
      process.execPath,
      [
        "scripts/prepare-package.mjs",
        "--versions",
        declared,
        "--destination",
        input,
        "--pnpm",
        pnpm,
      ],
      { cwd: root, stdio: "pipe" },
    );
    const packed = JSON.parse(
      execFileSync(
        process.execPath,
        ["scripts/package.mjs", "--input", input, "--destination", output],
        { cwd: root, encoding: "utf8" },
      ),
    );
    const manifest = JSON.parse(
      execFileSync("tar", ["-xOf", packed.artifact, "package/package.json"], { encoding: "utf8" }),
    );
    const lock = JSON.parse(
      execFileSync("tar", ["-xOf", packed.artifact, "package/npm-shrinkwrap.json"], {
        encoding: "utf8",
      }),
    );
    const files = execFileSync("tar", ["-tzf", packed.artifact], { encoding: "utf8" }).split("\n");
    assert.equal(
      manifest.dependencies["@modelcontextprotocol/sdk"],
      "1.32.0",
      "the actual Host import is a shipped runtime dependency",
    );
    assert.equal(manifest.peerDependencies["@deepseek-ai/cordis"], "4.3.0");
    assert.equal(manifest.peerDependencies["@deepseek-ai/dsh-timeout"], "0.4.0-rc.1");
    assert.equal(
      manifest.peerDependencies["@cleverc2200/dsh-agent-workbench"],
      source.peerDependencies["@cleverc2200/dsh-agent-workbench"] ??
        versions["@cleverc2200/dsh-agent-workbench"],
    );
    assert.equal(
      manifest.peerDependencies["dsh-agent-manage"],
      "0.6.3-company.120.r17.1 || 0.6.3-company.120.r17.2 || 0.6.3-company.120.r17.3",
    );
    assert.equal(manifest.devDependencies, undefined);
    assert.ok(
      !files.some((file) => file.includes("node_modules/") || file.includes("scripts/start.mjs")),
      "the plugin carries neither another SDK tree nor the retired standalone launcher",
    );
    assert.ok(
      !Object.keys(lock.packages).some(
        (path) =>
          path.includes("node_modules/@deepseek-ai/dsh") ||
          path.includes("node_modules/@deepseek-ai/cordis"),
      ),
      "the official installation provides the SDK singleton",
    );
    assert.deepEqual(lock.packages[""].dependencies, manifest.dependencies);
    assert.deepEqual(lock.packages[""].peerDependencies, manifest.peerDependencies);
    lock.packages[""].dependencies["@modelcontextprotocol/sdk"] = "0.0.0";
    await writeFile(join(input, "npm-shrinkwrap.json"), JSON.stringify(lock));
    assert.throws(
      () =>
        execFileSync(
          process.execPath,
          ["scripts/package.mjs", "--input", input, "--destination", output],
          { cwd: root, stdio: "pipe" },
        ),
      (error) => error.stderr.toString().includes("PRODUCTION_PACKAGE_LOCK_MISMATCH"),
    );
  },
);
