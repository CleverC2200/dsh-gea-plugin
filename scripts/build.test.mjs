import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, readFile, stat, copyFile, rm, rename } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { spawn } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";

const builder = fileURLToPath(new URL("./build.mjs", import.meta.url));
const outputs = ["lib/host.js", "lib/client.js", "lib/memory-session-data.js"];

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), "gea-build-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, "scripts"));
  await copyFile(
    new URL("./generate-plugin-package-version.mjs", import.meta.url),
    join(root, "scripts/generate-plugin-package-version.mjs"),
  );
  await writeFile(
    join(root, "package.json"),
    JSON.stringify({ name: "@cleverc2200/gea-dsh-prototype", version: "1.0.0-fixture" }),
  );
  const inputs = {
    "src/host.ts": "export const value = 'host-original';",
    "src/memory-session-data.ts": "export const value = 'memory';",
    "src/client.tsx": "export const value = 'client';",
  };
  for (const [file, content] of Object.entries(inputs)) {
    await mkdir(join(root, file, ".."), { recursive: true });
    await writeFile(join(root, file), content);
  }
  return root;
}

function run(root, args = []) {
  const ipcStop = process.platform === "win32" && args.includes("--watch");
  const flags = ipcStop
    ? ["--import", "data:text/javascript,process.once('message', () => process.emit('SIGTERM'))"]
    : [];
  const child = spawn(process.execPath, [...flags, builder, ...args], {
    cwd: root,
    stdio: ipcStop ? ["ignore", "pipe", "pipe", "ipc"] : ["ignore", "pipe", "pipe"],
  });
  let log = "";
  child.stdout.on("data", (data) => {
    log += data;
  });
  child.stderr.on("data", (data) => {
    log += data;
  });
  const done = new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("close", (code, signal) => resolve({ code, signal, log }));
  });
  return { child, done, log: () => log };
}

async function replaceSource(file, text) {
  const next = file + ".next";
  await writeFile(next, text);
  await rename(next, file);
}

async function until(predicate) {
  const deadline = Date.now() + 10000;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await delay(50);
  }
  assert.fail("build condition not reached within 10 seconds");
}

test(
  "all preserves outputs; host target leaves other targets untouched; invalid targets fail",
  { timeout: 20000 },
  async (t) => {
    const root = await fixture(t);
    assert.equal((await run(root).done).code, 0);
    for (const file of outputs) assert.ok((await stat(join(root, file))).size > 0, file);
    assert.match(
      await readFile(join(root, "lib/client.js"), "utf8"),
      /window\.__ModuleLoader__\.load/,
    );
    const unaffected = outputs.filter(
      (file) => !["lib/host.js", "lib/memory-session-data.js"].includes(file),
    );
    const before = await Promise.all(unaffected.map((file) => stat(join(root, file))));
    await writeFile(join(root, "src/host.ts"), "export const value = 'host-changed';");
    await writeFile(
      join(root, "src/memory-session-data.ts"),
      "export const value = 'memory-changed';",
    );
    assert.equal((await run(root, ["--target", "host"]).done).code, 0);
    assert.match(
      await readFile(join(root, "lib/memory-session-data.js"), "utf8"),
      /memory-changed/,
    );
    assert.match(await readFile(join(root, "lib/host.js"), "utf8"), /host-changed/);
    for (const [i, file] of unaffected.entries())
      assert.equal((await stat(join(root, file))).mtimeMs, before[i].mtimeMs, file);
    const invalid = await run(root, ["--target", "unknown"]).done;
    assert.notEqual(invalid.code, 0);
    assert.match(invalid.log, /UNKNOWN_BUILD_TARGET/);
  },
);

test(
  "watch rebuilds client wrapper, retains last good output on syntax errors and shuts down",
  { timeout: 30000 },
  async (t) => {
    const root = await fixture(t);
    const watch = run(root, ["--target", "client", "--watch"]);
    t.after(async () => {
      if (watch.child.exitCode === null) watch.child.kill("SIGTERM");
      await watch.done;
    });
    const output = join(root, "lib/client.js");
    const content = () => readFile(output, "utf8").catch(() => "");
    await until(async () => (await content()).includes("client"));
    await replaceSource(join(root, "src/client.tsx"), "export const value = 'watch-updated';");
    await until(async () => (await content()).includes("watch-updated"));
    const good = await content();
    assert.match(good, /window\.__ModuleLoader__\.load/);
    await replaceSource(join(root, "src/client.tsx"), "export const value = ;");
    await until(() => watch.log().includes("ERROR"));
    assert.equal(await content(), good);
    await replaceSource(join(root, "src/client.tsx"), "export const value = 'watch-recovered';");
    await until(async () => (await content()).includes("watch-recovered"));
    if (process.platform === "win32") watch.child.send("stop");
    else watch.child.kill("SIGTERM");
    const stopped = await watch.done;
    assert.equal(stopped.code, 0, stopped.log);
  },
);
