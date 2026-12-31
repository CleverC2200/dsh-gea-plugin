import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { runInNewContext } from "node:vm";
import { upgradeCompanyDrafts } from "./company-draft-upgrade.mjs";

const scope = { environment: "test", tenantId: "7", userId: "lab-a" };
const key = 'dsh.scoped-draft.v1.["test","7","lab-a","W","S"]';
const source = "dsh.conversation.S";

function storage() {
  const values = new Map();
  return {
    protocol: { handle() {}, unhandle() {} },
    flushStorageData() {},
    getItem: (name) => values.get(name) ?? null,
    setItem: (name, value) => values.set(name, value),
    removeItem: (name) => values.delete(name),
  };
}

async function fixture(sessionIds = ["S"], workspaceName = "test") {
  const suffix = workspaceName === "test" ? " Test" : "";
  const appData = await mkdtemp(join(tmpdir(), "gea-draft-upgrade-"));
  const home = join(appData, "new");
  const legacyHome = join(appData, "Synear GEA" + suffix, "DSH");
  const profile = join(legacyHome, "profiles/desktop");
  const userData = join(appData, "new-profile");
  const level = join(
    appData,
    "GEA Desktop" + suffix,
    "Local Storage",
    "leveldb",
  );
  await mkdir(level, { recursive: true });
  await writeFile(join(level, "CURRENT"), "fixture");
  const original = storage();
  const target = storage();
  const exe = join(appData, "GEA Desktop", "GEA Desktop.exe");
  const app = {
    whenReady: async () => {},
    getPath: (name) => ({ appData, userData, exe, temp: appData })[name],
  };
  const session = {
    defaultSession: target,
    fromPath(path) {
      assert.equal(path, join(userData, "draft-upgrade-02"));
      return original;
    },
  };
  class BrowserWindow {
    constructor({ webPreferences, show }) {
      assert.equal(show, false);
      this.webContents = {
        session: webPreferences.session,
        executeJavaScript: (code) =>
          runInNewContext(code, { localStorage: webPreferences.session }),
      };
    }
    async loadURL(url) {
      assert.equal(url, "dsh-app://app/");
    }
    destroy() {}
  }
  const workspace = {
    global: { workspaceIds: ["W"], archivedSessionIds: [] },
    tables: { workspaces: { W: { sessionIds } } },
  };
  for (const dir of [home, legacyHome]) {
    await mkdir(join(dir, "storages"), { recursive: true });
    await mkdir(join(dir, "profiles/desktop/gea"), { recursive: true });
    await writeFile(
      join(dir, "storages/workspace.json"),
      JSON.stringify(workspace),
    );
  }
  const ledger = join(profile, "personal-memory-sessions.json");
  await writeFile(
    ledger,
    JSON.stringify({
      version: 1,
      bindings: sessionIds.map((sessionId) => ({ sessionId, scope })),
    }),
  );
  const upgrade = () =>
    upgradeCompanyDrafts({
      app,
      BrowserWindow,
      session,
      legacyHome,
      home,
      workspace: workspaceName,
    });
  return {
    upgrade,
    ledger,
    profile,
    original,
    target,
    level,
    appData,
    app,
    BrowserWindow,
    legacyHome,
  };
}

test("signed-in legacy session opens its unsent draft at the original workspace", async () => {
  const { upgrade, original, target, level } = await fixture();
  const text = "@" + join(level, "missing.txt") + " unsent 02";
  const raw = JSON.stringify({ draft: text, view: null, viewRequest: null });
  original.setItem(source, raw);
  await upgrade();
  assert.deepEqual(JSON.parse(target.getItem(key)), { text, references: [] });
  assert.equal(original.getItem(source), raw);
  assert.equal(await readFile(join(level, "CURRENT"), "utf8"), "fixture");
});

test("upgrading again preserves edited or deliberately cleared drafts", async () => {
  const { upgrade, original, target } = await fixture();
  original.setItem(source, JSON.stringify({ draft: "before upgrade" }));
  const edited = JSON.stringify({
    text: "edited after upgrade",
    references: [],
  });
  target.setItem(key, edited);
  await upgrade();
  assert.equal(target.getItem(key), edited);
  target.removeItem(key);
  await upgrade();
  assert.equal(target.getItem(key), null);
});

const digest = (text) => createHash("sha256").update(text).digest("hex");

async function approve(fixture, raw, owner = scope, fileReferences) {
  const { profile, appData } = fixture;
  const manifest = JSON.stringify({
    version: 1,
    ...owner,
    workspaceId: "W",
    sessionId: "S",
    sourceSha256: digest(raw),
    fileReferences,
  });
  const directory = join(profile, "gea/draft-recovery");
  const approvals = join(appData, "draft-recovery");
  await mkdir(directory);
  await mkdir(approvals, { recursive: true });
  await writeFile(join(directory, digest("S") + ".json"), manifest);
  await writeFile(
    join(approvals, digest("S") + ".approved-sha256"),
    digest(manifest),
  );
}

test("an independently attributed unsent draft is imported without a memory binding", async () => {
  const input = await fixture();
  await unlink(input.ledger);
  const raw = JSON.stringify({
    draft: "first draft",
    view: null,
    viewRequest: null,
  });
  await approve(input, raw);
  input.original.setItem(source, raw);
  await input.upgrade();
  assert.deepEqual(JSON.parse(input.target.getItem(key)), {
    text: "first draft",
    references: [],
  });
});

test("unattributed or changed legacy drafts stay in the old profile", async () => {
  for (const approved of [false, true]) {
    const input = await fixture();
    await unlink(input.ledger);
    if (approved) await approve(input, JSON.stringify({ draft: "previous" }));
    const raw = JSON.stringify({ draft: "unattributed" });
    input.original.setItem(source, raw);
    await input.upgrade();
    assert.equal(input.original.getItem(source), raw);
    assert.equal(input.target.getItem(key), null);
  }
});

test("an interrupted receipt cannot resurrect a draft the user cleared", async () => {
  const input = await fixture();
  input.original.setItem(source, JSON.stringify({ draft: "first" }));
  await input.upgrade();
  await unlink(
    join(input.appData, "new/profiles/desktop/gea/draft-upgrade-02.json"),
  );
  input.target.removeItem(key);
  await input.upgrade();
  assert.equal(input.target.getItem(key), null);
});

async function recordCapture(input, owner) {
  const identity = { ...owner, base: "https://test.invalid" };
  const directory = join(
    input.profile,
    "gea/feedback-evidence",
    digest(
      JSON.stringify([
        identity.environment,
        identity.userId,
        identity.tenantId,
        identity.base,
      ]),
    ),
    digest(JSON.stringify("S")),
  );
  await mkdir(directory, { recursive: true });
  await writeFile(
    join(directory, "capture.json"),
    JSON.stringify({ sessionId: "S", identity }),
  );
}

test("an original request identifies the owner of the next unsent draft", async () => {
  const input = await fixture();
  await unlink(input.ledger);
  await recordCapture(input, scope);
  input.original.setItem(source, JSON.stringify({ draft: "follow-up" }));
  await input.upgrade();
  assert.deepEqual(JSON.parse(input.target.getItem(key)), {
    text: "follow-up",
    references: [],
  });
});

test("multiple identities in a session cannot claim each other's unsent draft", async () => {
  const input = await fixture();
  await unlink(input.ledger);
  await recordCapture(input, scope);
  await recordCapture(input, { ...scope, userId: "lab-b" });
  input.original.setItem(source, JSON.stringify({ draft: "shared session" }));
  await input.upgrade();
  assert.equal(input.target.getItem(key), null);
  assert.equal(input.target.getItem(key.replace("lab-a", "lab-b")), null);
});

test("retry imports only the unfinished session after a storage write fails", async () => {
  const { upgrade, original, target, appData } = await fixture(["S", "T"]);
  const second = 'dsh.scoped-draft.v1.["test","7","lab-a","W","T"]';
  original.setItem(source, JSON.stringify({ draft: "first" }));
  original.setItem("dsh.conversation.T", JSON.stringify({ draft: "second" }));
  const write = target.setItem;
  target.setItem = (name, value) => {
    if (name === second) throw new Error("storage full");
    write(name, value);
  };
  await assert.rejects(upgrade(), /storage full/);
  assert.equal(JSON.parse(target.getItem(key)).text, "first");
  target.removeItem(key);
  target.setItem = write;
  await upgrade();
  assert.equal(target.getItem(key), null);
  assert.equal(JSON.parse(target.getItem(second)).text, "second");
  const receipt = join(
    appData,
    "new/profiles/desktop/gea/draft-upgrade-02.json",
  );
  assert.deepEqual(JSON.parse(await readFile(receipt, "utf8")), { count: 2 });
});

test("an unavailable receipt defers the draft until it can be remembered", async () => {
  const { upgrade, original, target } = await fixture();
  original.setItem(source, JSON.stringify({ draft: "first" }));
  const write = target.setItem;
  target.setItem = (name, value) => {
    if (name === "gea.draft-upgrade-02.v1") throw new Error("storage full");
    write(name, value);
  };
  await assert.rejects(upgrade(), /storage full/);
  assert.equal(target.getItem(key), null);
  target.setItem = write;
  await upgrade();
  assert.equal(JSON.parse(target.getItem(key)).text, "first");
});

test("retry keeps a cleared draft empty after the final count fails to save", async () => {
  const { upgrade, original, target } = await fixture();
  original.setItem(source, JSON.stringify({ draft: "first" }));
  const write = target.setItem;
  target.setItem = (name, value) => {
    if (name === "gea.draft-upgrade-02.v1" && value === "1")
      throw new Error("count unavailable");
    write(name, value);
  };
  await assert.rejects(upgrade(), /count unavailable/);
  assert.equal(JSON.parse(target.getItem(key)).text, "first");
  target.removeItem(key);
  target.setItem = write;
  await upgrade();
  assert.equal(target.getItem(key), null);
  assert.equal(target.getItem("gea.draft-upgrade-02.v1"), "1");
});

test("only witnessed file selections reopen as references in the original text", async () => {
  const input = await fixture();
  await unlink(input.ledger);
  const text =
    "Sample-A-Unsent @C:\\Sample\\Sample-legacy.txt, @C:\\Sample\\Sample-legacy.txt ";
  const raw = JSON.stringify({ draft: text, view: null, viewRequest: null });
  await approve(input, raw, scope, [{ offset: 13, length: 22 }]);
  input.original.setItem(source, raw);
  await input.upgrade();
  assert.deepEqual(JSON.parse(input.target.getItem(key)), {
    text,
    references: [
      {
        source: "reference",
        ref: "@C:\\Sample\\Sample-legacy.txt",
        offset: 13,
        length: 22,
        label: "Sample-legacy.txt",
        clipboardText: "@C:\\Sample\\Sample-legacy.txt",
        appearance: "file",
      },
    ],
  });
  assert.equal(input.original.getItem(source), raw);
});

test("a non-integer reference position leaves the draft readable as text", async () => {
  const input = await fixture();
  const text = "@C:\\notes.txt ";
  const raw = JSON.stringify({ draft: text });
  await approve(input, raw, scope, [{ offset: 0.5, length: 13 }]);
  input.original.setItem(source, raw);
  await input.upgrade();
  assert.deepEqual(JSON.parse(input.target.getItem(key)), {
    text,
    references: [],
  });
});

const productionKey = 'dsh.scoped-draft.v1.["production","7","lab-a","W","S"]';

async function productionFixture(
  owner = { ...scope, environment: "production" },
) {
  const input = await fixture(["S"], "production");
  await unlink(input.ledger);
  await recordCapture(input, owner);
  return input;
}

test("production upgrades the original request owner's draft from the production Electron profile", async () => {
  const input = await productionFixture();
  const raw = JSON.stringify({ draft: "production follow-up" });
  input.original.setItem(source, raw);
  await input.upgrade();
  assert.equal(
    JSON.parse(input.target.getItem(productionKey)).text,
    "production follow-up",
  );
  assert.equal(input.target.getItem(key), null);
  assert.equal(input.original.getItem(source), raw);
});

test("an ordinary production launch upgrades in place once without reopening live LevelDB", async () => {
  const input = await productionFixture();
  const { app, BrowserWindow, original } = input;
  const upgrade = () =>
    upgradeCompanyDrafts({
      app,
      BrowserWindow,
      workspace: "production",
      home: input.legacyHome,
      session: { defaultSession: original },
    });
  const raw = JSON.stringify({ draft: "in-place draft" });
  original.setItem(source, raw);
  await upgrade();
  assert.equal(
    JSON.parse(original.getItem(productionKey)).text,
    "in-place draft",
  );
  const edited = JSON.stringify({ text: "edited", references: [] });
  original.setItem(productionKey, edited);
  await upgrade();
  assert.equal(original.getItem(productionKey), edited);
  original.removeItem(productionKey);
  await upgrade();
  assert.equal(original.getItem(productionKey), null);
  assert.equal(original.getItem(source), raw);
});

test(
  "Windows production startup restores unsent work before releasing the official app",
  { skip: process.platform !== "win32" },
  async (t) => {
    const { startCompanyDesktop } = await import("./company-desktop.mjs");
    const { EventEmitter } = await import("node:events");
    const input = await productionFixture();
    const { original, legacyHome, profile, BrowserWindow } = input;
    const app = Object.assign(new EventEmitter(), input.app);
    const previous = process.env.DSH_HOME;
    process.env.DSH_HOME = legacyHome;
    t.after(() => {
      app.emit("will-quit");
      if (previous === undefined) delete process.env.DSH_HOME;
      else process.env.DSH_HOME = previous;
    });
    original.setItem(source, JSON.stringify({ draft: "pending" }));
    let available;
    await startCompanyDesktop({
      app,
      BrowserWindow,
      workspace: "production",
      legacyHome: join(input.appData, ".dsh"),
      session: { defaultSession: original },
      runBootstrap: () => ({
        schema: 1,
        profile,
        coreHead: "a".repeat(40),
        graphId: "baseline",
        trial: false,
      }),
      loadOfficial() {
        available = app.geaCompanyStartup.then(() =>
          original.getItem(productionKey),
        );
      },
    });
    assert.equal(JSON.parse(await available)?.text, "pending");
  },
);

test(
  "production restores local file mentions from the original draft without an approval sidecar",
  { skip: process.platform !== "win32" },
  async () => {
    const input = await productionFixture();
    const first = join(input.appData, "selected.txt");
    const second = join(input.appData, "selected with spaces.txt");
    await writeFile(first, "one");
    await writeFile(second, "two");
    const plain = "@" + first;
    const quoted = '@"' + second + '"';
    const text =
      "\u{1F4CE} " +
      plain +
      " " +
      quoted +
      " @" +
      first +
      ".missing embedded" +
      plain;
    const raw = JSON.stringify({ draft: text, view: null, viewRequest: null });
    input.original.setItem(source, raw);
    await input.upgrade();
    const restored = JSON.parse(input.target.getItem(productionKey));
    assert.equal(restored.text, text);
    assert.deepEqual(restored.references, [
      {
        source: "reference",
        ref: plain,
        offset: 3,
        length: plain.length,
        label: "selected.txt",
        clipboardText: plain,
        appearance: "file",
      },
      {
        source: "reference",
        ref: quoted,
        offset: 4 + plain.length,
        length: quoted.length,
        label: "selected with spaces.txt",
        clipboardText: quoted,
        appearance: "file",
      },
    ]);
    assert.equal(input.original.getItem(source), raw);
    assert.equal(await readFile(first, "utf8"), "one");
    assert.equal(await readFile(second, "utf8"), "two");
  },
);

test("production does not migrate test identity records in the same legacy directory", async () => {
  const input = await productionFixture(scope);
  const raw = JSON.stringify({ draft: "test user" });
  input.original.setItem(source, raw);
  await input.upgrade();
  assert.equal(input.target.getItem(key), null);
  assert.equal(input.target.getItem(productionKey), null);
  assert.equal(input.original.getItem(source), raw);
});

test(
  "production reopens relative selections in the original session workspace",
  { skip: process.platform !== "win32" },
  async () => {
    const input = await productionFixture();
    const cwd = join(input.appData, "old project");
    await mkdir(join(cwd, "sub folder"), { recursive: true });
    await writeFile(join(cwd, "sample.txt"), "one");
    await writeFile(join(cwd, "sub folder", "a.txt"), "two");
    await writeFile(join(input.appData, "outside.txt"), "outside");
    const workspace = join(input.legacyHome, "storages/workspace.json");
    const records = JSON.parse(await readFile(workspace, "utf8"));
    records.tables.workspaces.W.path = cwd;
    await writeFile(workspace, JSON.stringify(records));
    const text =
      'See @sample.txt @"sub folder\\a.txt" @missing @..\\outside.txt';
    const raw = JSON.stringify({ draft: text, view: null, viewRequest: null });
    input.original.setItem(source, raw);
    await input.upgrade();
    const restored = JSON.parse(input.target.getItem(productionKey));
    assert.equal(restored.text, text);
    assert.deepEqual(restored.references, [
      {
        source: "reference",
        ref: "@sample.txt",
        offset: 4,
        length: 11,
        label: "sample.txt",
        clipboardText: "@sample.txt",
        appearance: "file",
      },
      {
        source: "reference",
        ref: '@"sub folder\\a.txt"',
        offset: 16,
        length: 19,
        label: "a.txt",
        clipboardText: '@"sub folder\\a.txt"',
        appearance: "file",
      },
    ]);
    assert.equal(input.original.getItem(source), raw);
  },
);
