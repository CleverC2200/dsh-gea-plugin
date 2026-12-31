import { createHash as draftHash } from "node:crypto";
import { existsSync as hasDraftFile } from "node:fs";
import * as draftFiles from "node:fs/promises";
import { join as draftPath, win32 as draftWindowsPath } from "node:path";

const draftDigest = (text) => draftHash("sha256").update(text).digest("hex");

const sameDraftOwner = (a, b) =>
  ["environment", "tenantId", "userId"].every((part) => a[part] === b[part]);

async function legacyDraftRoutes(app, legacyHome, environment) {
  const profile = draftPath(legacyHome, "profiles/desktop");
  const ledger = draftPath(profile, "personal-memory-sessions.json");
  const file = draftPath(legacyHome, "storages/workspace.json");
  const records = draftPath(profile, "gea/draft-recovery");
  const pins = draftPath(app.getPath("exe"), "../../draft-recovery");
  const evidence = draftPath(profile, "gea/feedback-evidence");
  const owners = hasDraftFile(evidence)
    ? (await draftFiles.readdir(evidence, { withFileTypes: true })).filter(
        (entry) => entry.isDirectory(),
      )
    : [];
  if (
    !hasDraftFile(file) ||
    (!owners.length && !hasDraftFile(ledger) && !hasDraftFile(records))
  )
    return [];
  const workspace = JSON.parse(await draftFiles.readFile(file, "utf8"));
  const bindings = new Map();
  if (hasDraftFile(ledger)) {
    const data = JSON.parse(await draftFiles.readFile(ledger, "utf8"));
    if (data.version === 1)
      for (const { sessionId, scope } of data.bindings)
        bindings.set(sessionId, bindings.has(sessionId) ? null : scope);
  }
  const sessions = new Map();
  for (const id of workspace.global.workspaceIds)
    for (const sessionId of workspace.tables.workspaces[id].sessionIds)
      sessions.set(sessionId, sessions.has(sessionId) ? null : id);
  const routes = [];
  for (const [sessionId, workspaceId] of sessions) {
    if (
      !workspaceId ||
      workspace.global.archivedSessionIds?.includes(sessionId)
    )
      continue;
    const name = draftDigest(sessionId);
    const record = draftPath(records, name + ".json");
    let scope = bindings.get(sessionId);
    const sessionHash = draftDigest(JSON.stringify(sessionId));
    for (const owner of owners) {
      const capture = draftPath(
        evidence,
        owner.name,
        sessionHash,
        "capture.json",
      );
      if (!hasDraftFile(capture)) continue;
      const record = JSON.parse(await draftFiles.readFile(capture, "utf8"));
      const identity = record.identity;
      if (
        record.sessionId !== sessionId ||
        !identity ||
        owner.name !==
          draftDigest(
            JSON.stringify([
              identity.environment,
              identity.userId,
              identity.tenantId,
              identity.base,
            ]),
          ) ||
        (scope && !sameDraftOwner(scope, identity))
      ) {
        scope = null;
        break;
      }
      scope ??= identity;
    }
    if (scope === null || (bindings.has(sessionId) && !bindings.get(sessionId)))
      continue;
    let sourceDigest;
    let fileReferences;
    if (hasDraftFile(record)) {
      const pin = draftPath(pins, name + ".approved-sha256");
      if (!hasDraftFile(pin)) continue;
      const text = await draftFiles.readFile(record, "utf8");
      if (draftDigest(text) !== (await draftFiles.readFile(pin, "utf8")).trim())
        continue;
      const manifest = JSON.parse(text);
      if (
        manifest.version !== 1 ||
        manifest.sessionId !== sessionId ||
        manifest.workspaceId !== workspaceId ||
        !manifest.sourceSha256
      )
        continue;
      if (scope && !sameDraftOwner(scope, manifest)) continue;
      scope = manifest;
      sourceDigest = manifest.sourceSha256;
      fileReferences = manifest.fileReferences ?? [];
    }
    if (!scope || scope.environment !== environment) continue;
    const owner = [
      scope.environment,
      scope.tenantId,
      scope.userId,
      workspaceId,
      sessionId,
    ];
    if (owner.every((part) => typeof part === "string" && part.length))
      routes.push({
        sessionId,
        cwd: workspace.tables.workspaces[workspaceId].path,
        key: "dsh.scoped-draft.v1." + JSON.stringify(owner),
        sourceDigest,
        fileReferences,
      });
  }
  return routes;
}

function readLegacyDrafts(ids) {
  return ids.map((id) =>
    localStorage.getItem("dsh.composer-draft-attachments-unloaded." + id) ===
    null
      ? localStorage.getItem("dsh.conversation." + id)
      : null,
  );
}

async function legacyFileReferences(text, positions, cwd) {
  const references = [];
  let end = 0;
  const mentions = /(?<!\S)@(?:"[^"\r\n]+"|[^\s"]+)(?=\s|$)/gu;
  const candidates =
    positions ??
    Array.from(text.matchAll(mentions), (match) => ({
      offset: match.index,
      length: match[0].length,
    }));
  if (!Array.isArray(candidates)) return references;
  for (const position of candidates) {
    const { offset, length } = position ?? {};
    if (!Number.isInteger(offset) || offset < end) continue;
    const ref = text.slice(offset, offset + length);
    const match = /^@(?:"([^"\r\n]+)"|([^\s"]+))$/u.exec(ref);
    if (ref.length !== length || !match) continue;
    const path = match[1] ?? match[2];
    const absolute = /^[A-Za-z]:\\/u.test(path);
    if (
      !absolute &&
      (!/^[A-Za-z]:\\/u.test(cwd) ||
        draftWindowsPath.isAbsolute(path) ||
        path.includes(":") ||
        path.split(/[\\/]/u).includes(".."))
    )
      continue;
    const file = absolute ? path : draftWindowsPath.join(cwd, path);
    if (
      (!positions || !absolute) &&
      !(await draftFiles.stat(file).catch(() => null))?.isFile()
    )
      continue;
    references.push({
      source: "reference",
      ref,
      offset,
      length,
      label: draftWindowsPath.basename(file),
      clipboardText: ref,
      appearance: "file",
    });
    end = offset + length;
  }
  return references;
}

async function draftCopies(routes, values) {
  const drafts = [];
  for (const [
    index,
    { key, sourceDigest, fileReferences, cwd },
  ] of routes.entries()) {
    const raw = values[index];
    if (raw === null || (sourceDigest && draftDigest(raw) !== sourceDigest))
      continue;
    let text;
    try {
      text = JSON.parse(raw)?.draft;
    } catch {
      continue;
    }
    if (typeof text === "string" && text)
      drafts.push([
        key,
        JSON.stringify({
          text,
          references: await legacyFileReferences(text, fileReferences, cwd),
        }),
      ]);
  }
  return drafts;
}

function writeUpgradedDrafts(drafts) {
  const receipt = "gea.draft-upgrade-02.v1";
  const previous = JSON.parse(localStorage.getItem(receipt));
  if (typeof previous === "number") return previous;
  const completed = new Set(previous?.completed);
  let count = previous?.count ?? 0;
  for (const [key, value] of drafts) {
    if (completed.has(key)) continue;
    const missing = localStorage.getItem(key) === null;
    if (missing) {
      localStorage.setItem(key, value);
      count++;
    }
    completed.add(key);
    try {
      localStorage.setItem(
        receipt,
        JSON.stringify({ count, completed: [...completed] }),
      );
    } catch (error) {
      if (missing) localStorage.removeItem(key);
      throw error;
    }
  }
  localStorage.setItem(receipt, String(count));
  return count;
}

async function withDraftStorage(BrowserWindow, session, action, input) {
  let window;
  session.protocol.handle(
    "dsh-app",
    () =>
      new Response("<!doctype html>", {
        headers: { "Content-Type": "text/html" },
      }),
  );
  try {
    window = new BrowserWindow({
      show: false,
      webPreferences: { session, sandbox: true },
    });
    await window.loadURL("dsh-app://app/");
    return await window.webContents.executeJavaScript(
      "(" + action + ")(" + JSON.stringify(input) + ")",
    );
  } finally {
    session.protocol.unhandle("dsh-app");
    window?.destroy();
  }
}

async function copiedDraftStorage(app, storage, workspace) {
  const oldProfile = draftPath(
    app.getPath("appData"),
    workspace === "production" ? "GEA Desktop" : "GEA Desktop Test",
  );
  const copy = draftPath(app.getPath("userData"), "draft-upgrade-02");
  const level = "Local Storage/leveldb";
  if (!hasDraftFile(copy)) {
    const stage = copy + ".import";
    await draftFiles.cp(draftPath(oldProfile, level), draftPath(stage, level), {
      recursive: true,
    });
    await draftFiles.rename(stage, copy);
  }
  return storage.fromPath(copy);
}

export async function upgradeCompanyDrafts({
  app,
  BrowserWindow,
  home,
  legacyHome = home,
  workspace,
  session,
}) {
  const receipt = draftPath(home, "profiles/desktop/gea/draft-upgrade-02.json");
  if (hasDraftFile(receipt)) return;
  const routes = await legacyDraftRoutes(app, legacyHome, workspace);
  if (!routes.length) return;
  await app.whenReady();
  const storage = session ?? (await import("electron")).session;
  const source =
    legacyHome === home
      ? storage.defaultSession
      : await copiedDraftStorage(app, storage, workspace);
  const values = await withDraftStorage(
    BrowserWindow,
    source,
    readLegacyDrafts,
    routes.map((route) => route.sessionId),
  );
  const drafts = await draftCopies(routes, values);
  let count = 0;
  if (drafts.length) {
    count = await withDraftStorage(
      BrowserWindow,
      storage.defaultSession,
      writeUpgradedDrafts,
      drafts,
    );
    storage.defaultSession.flushStorageData();
  }
  await draftFiles.writeFile(receipt, JSON.stringify({ count }) + "\n", {
    flag: "wx",
  });
}
