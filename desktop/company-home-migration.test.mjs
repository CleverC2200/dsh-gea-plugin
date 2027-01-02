import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import * as YAML from "yaml";
import { migrateCompanyHome } from "./company-home-migration.mjs";

const desktop = "profiles/desktop";
const patch = join(desktop, "cordis.patch.yml");
const contents = {
  "settings.yaml": "locale: zh-CN\n",
  "sessions/project/session-1/session.v4.jsonl": "historical session\n",
  "sessions/project/session-1/session.lock": "stale lease\n",
  "attachments/v1/blob": "attachment\n",
  "storages/workspace.json": '{"selected":"project"}',
  "agent-plugins/data/selected-resources.json": '{"saved":true}',
  [join(desktop, "personal-memory-sessions.json")]: JSON.stringify({
    version: 1,
    bindings: [
      {
        sessionId: "session-1",
        scope: { environment: "test", tenantId: "10", userId: "fixture" },
      },
    ],
  }),
  [join(desktop, "gea/approval-drafts/draft.json")]: '{"saved":"local draft"}',
  [join(desktop, "gea/dms-orders/order.json")]: '{"state":"sent"}',
  [join(desktop, "gea/web-login.json")]: '{"login":"local fixture"}',
  [join(desktop, "node_modules/plugin/index.js")]: "old plugin",
  [join(desktop, "pnpm-lock.yaml")]: "old lock",
  [join("profiles", "full", "package.json")]: '{"name":"official-cli"}',
  ".credentials.yaml": "official-key: fixture\n",
};

async function fixture(t, { company = true } = {}) {
  const root = await mkdtemp(join(await realpath(tmpdir()), "gea-user-home-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const legacyHome = join(root, ".dsh");
  const home = join(root, "appData", "Synear GEA", "DSH");
  const save = async (file, data) => {
    const target = join(legacyHome, file);
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, data);
  };
  for (const [file, text] of Object.entries(contents)) await save(file, text);
  await save(
    patch,
    YAML.stringify([
      {
        id: "gea-proof",
        config: {
          pageSize: 17,
          pluginUpdates: { core: { root: join(legacyHome, "old-graph") } },
        },
      },
    ]),
  );
  if (company) {
    await save(
      join(desktop, "gea/installation.json"),
      JSON.stringify({
        schema: 1,
        coreHead: "1".repeat(40),
        graphId: "baseline",
      }),
    );
    await save(
      join(desktop, "package.json"),
      JSON.stringify({
        dependencies: {
          "@cleverc2200/gea-dsh-prototype": "0.0.392",
          "@cleverc2200/dsh-agent-workbench": "0.1.196",
          "dsh-agent-manage": "0.6.3-company.96",
        },
      }),
    );
  }
  return {
    home,
    legacyHome,
    save,
    migrate: (source = legacyHome) => migrateCompanyHome({ legacyHome: source, home, YAML }),
  };
}

test("copies saved data once and leaves the old home and executable graph alone", async (t) => {
  const { home, legacyHome, migrate } = await fixture(t);
  assert.equal(await migrate(), "migrated");
  assert.deepEqual(YAML.parse(await readFile(join(home, patch), "utf8")), [
    { id: "gea-proof", config: { pageSize: 17 } },
  ]);
  for (const [path, text] of Object.entries(contents)) {
    assert.equal(await readFile(join(legacyHome, path), "utf8"), text);
    if (/session\.lock|web-login|pnpm-lock|node_modules|profiles[/\\]full|\.credentials/.test(path))
      await assert.rejects(readFile(join(home, path)), { code: "ENOENT" });
    else assert.equal(await readFile(join(home, path), "utf8"), text);
  }
  await writeFile(join(home, "settings.yaml"), "locale: en\n");
  assert.equal(await migrate(), "existing");
  assert.equal(await migrate(home), "existing");
  assert.equal(await readFile(join(home, "settings.yaml"), "utf8"), "locale: en\n");
});

test("a home with only official DSH data starts fresh", async (t) => {
  const { home, migrate } = await fixture(t, { company: false });
  assert.equal(await migrate(), "fresh");
  await assert.rejects(realpath(home), { code: "ENOENT" });
});

test("migration drops the old runtime path and keeps configurable update timing", async (t) => {
  const { home, legacyHome, migrate, save } = await fixture(t);
  await save(
    patch,
    YAML.stringify([
      {
        id: "gea-proof",
        config: {
          runtimeDir: join(legacyHome, "profiles/desktop/gea"),
          pluginUpdates: { core: { root: join(legacyHome, "old-graph") }, checkTimeoutMs: 4000 },
        },
      },
    ]),
  );
  assert.equal(await migrate(), "migrated");
  assert.deepEqual(YAML.parse(await readFile(join(home, patch), "utf8")), [
    { id: "gea-proof", config: { pluginUpdates: { checkTimeoutMs: 4000 } } },
  ]);
});

test("a configuration pointing back to the old home leaves the new home absent", async (t) => {
  const { home, legacyHome, migrate, save } = await fixture(t);
  await save("settings.yaml", YAML.stringify({ storage: join(legacyHome, "storage") }));
  await assert.rejects(migrate(), /GEA_HOME_MIGRATION_CONFIG_REFERENCES_LEGACY_HOME/);
  await assert.rejects(realpath(home), { code: "ENOENT" });
  await save("settings.yaml", "locale: en\n");
  assert.equal(await migrate(), "migrated");
});

test("a source directory that redirects to another home cannot be imported", async (t) => {
  const { home, legacyHome, migrate } = await fixture(t);
  const external = join(legacyHome, "profiles", "full");
  await rm(join(legacyHome, "attachments"), { recursive: true });
  await symlink(
    external,
    join(legacyHome, "attachments"),
    process.platform === "win32" ? "junction" : "dir",
  );
  await assert.rejects(migrate(), /GEA_HOME_MIGRATION_PATH_UNSAFE/);
  await assert.rejects(realpath(home), { code: "ENOENT" });
});
