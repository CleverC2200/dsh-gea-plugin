import { test } from "node:test";
import assert from "node:assert/strict";
import { controlledPluginRestart, readyForPluginRestart } from "./controlled-restart.mjs";
import fs from "node:fs";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
for (const mode of ["busy", "cancel", "draft", "late", "stale", "lost", "duplicate", "ok"])
  test("restart " + mode, async () => {
    const calls = [];
    let valid = true,
      reads = 0,
      again;
    const host = {
      async updateTasks(action) {
        calls.push(action);
        if (action === "lock" && mode === "lost") valid = false;
        return (mode === "busy" && action === "inspect") || (mode === "late" && action === "lock");
      },
    };
    const invoke = controlledPluginRestart({
      host: () => host,
      available: () => valid,
      ready: async () => ++reads === 1 || mode !== "stale",
      confirm: async () => {
        if (mode === "duplicate") again = assert.rejects(invoke("id"), /BUSY/);
        return mode !== "cancel";
      },
      guard: async () => mode !== "draft",
      resume: () => calls.push("resume"),
      restart: () => calls.push("restart"),
    });
    if (mode === "ok" || mode === "duplicate") {
      await invoke("id");
      await again;
      assert.deepEqual(calls, ["inspect", "lock", "restart"]);
    } else if (mode === "cancel") {
      assert.equal(await invoke("id"), "deferred");
      assert.deepEqual(calls, ["inspect"]);
    } else {
      await assert.rejects(invoke("id"));
      assert(!calls.includes("restart"));
      if (calls.includes("lock")) assert.deepEqual(calls.slice(-2), ["unlock", "resume"]);
    }
  });
test("restart evidence bound to approved operation", async (t) => {
  const profile = resolve(tmpdir(), "gate-" + randomUUID()),
    id = randomUUID(),
    root = join(profile, "gea/plugin-updates"),
    folder = join(root, "operations", id);
  fs.mkdirSync(folder, { recursive: true });
  t.after(() => fs.rmSync(profile, { recursive: true, force: true }));
  const installation = {
    profile,
    store: { status: async () => ({ active: "old", verified: "old", pending: id }) },
  };
  const put = (name, o) => fs.writeFileSync(name, JSON.stringify(o));
  put(join(root, "latest.json"), { schema: 1, id });
  const receipt = { schema: 2, id, installationId: id, stage: "pending-restart", diagnostic: null };
  for (const diff of [
    {},
    { stage: "verifying" },
    { installationId: "other" },
    { id: "other" },
    { diagnostic: "failed" },
  ]) {
    put(join(folder, "receipt.json"), { ...receipt, ...diff });
    assert.equal(await readyForPluginRestart(installation, id), !Object.keys(diff).length);
  }
  assert.equal(await readyForPluginRestart(installation, randomUUID()), false);
  assert.equal(await readyForPluginRestart(installation, "../../"), false);
});
test("GenUI recovery only restarts into verified rollback with matching disk proof", async (t) => {
  const profile = resolve(tmpdir(), "restart-" + randomUUID()),
    id = randomUUID(),
    root = join(profile, "gea/plugin-updates"),
    folder = join(root, "operations", id);
  fs.mkdirSync(folder, { recursive: true });
  t.after(() => fs.rmSync(profile, { recursive: true, force: true }));
  const state = {
    active: "old",
    verified: "old",
    previous: id,
    pending: null,
    booting: null,
    rollback: { operationId: id, diagnostic: "GENUI_RUNTIME_TIMEOUT" },
    error: "GENUI_RUNTIME_TIMEOUT",
  };
  const installation = {
    profile,
    store: { status: async () => state },
    verifiedMounted: async () => ({ id: "old" }),
  };
  fs.writeFileSync(join(root, "latest.json"), JSON.stringify({ schema: 1, id }));
  const receipt = {
    schema: 2,
    id,
    installationId: id,
    stage: "unknown",
    packageName: "@changfenhuang/dsh-genui",
    diagnostic: "GENUI_RECOVERY_UNCONFIRMED",
  };
  const put = (patch) =>
    fs.writeFileSync(join(folder, "receipt.json"), JSON.stringify({ ...receipt, ...patch }));
  for (const patch of [
    {},
    { stage: "failed" },
    { packageName: "other" },
    { targets: [{}] },
    { diagnostic: "other" },
  ]) {
    put(patch);
    assert.equal(await readyForPluginRestart(installation, id), Object.keys(patch).length === 0);
  }
  put({});
  for (const patch of [
    { active: "new" },
    { verified: "other" },
    { previous: "other" },
    { pending: "other" },
    { referencesUncertain: true },
    { error: "other" },
    { booting: "old" },
  ]) {
    installation.store.status = async () => ({ ...state, ...patch });
    assert.equal(await readyForPluginRestart(installation, id), false);
  }
});
