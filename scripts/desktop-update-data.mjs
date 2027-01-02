import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { readFile, writeFile } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { isDeepStrictEqual, parseArgs } from "node:util";
import {
  companyWorkspaceConfig,
  isCompanySourceUpgrade,
  previousWorkspaceBindings,
} from "../desktop/company-workspace.mjs";

const gea = (rows) => {
  const matches = rows.filter(
    (row) => row.id === "gea-proof" || row.name === "@cleverc2200/gea-dsh-prototype",
  );
  assert.equal(matches.length, 1, "DESKTOP_UPDATE_GEA_CONFIGURATION_REQUIRED");
  return matches[0];
};

const artifactsDigest = (core) =>
  createHash("sha256")
    .update(JSON.stringify(core.artifacts.map(({ path, sha256 }) => [path, sha256]).sort()))
    .digest("hex");

function verifiedSourceUpgrade(before, after, previous, next, installedCore) {
  const { registration, approval } = after;
  if (
    !before.home ||
    before.home !== after.home ||
    registration?.scope !== "windows-candidate" ||
    approval?.scope !== registration.scope ||
    approval.head !== installedCore.head ||
    approval.version !== installedCore.version ||
    !previous.core ||
    !isDeepStrictEqual(previous.core, before.installedCore) ||
    !isDeepStrictEqual(previous.source, before.workspace?.source) ||
    !isDeepStrictEqual(next.source, after.workspace?.source) ||
    !isCompanySourceUpgrade(previous.source, next.source)
  )
    return false;
  const signed = approval.signedPredecessors;
  return (
    registration.artifactsSha256 === artifactsDigest(installedCore) &&
    isDeepStrictEqual(
      registration.receipts,
      approval.predecessors.map((row) => row.receiptSha256),
    ) &&
    isDeepStrictEqual(
      registration.signedInstallers,
      signed.map((row) => row.installerSha256),
    ) &&
    signed.some(
      (row) =>
        row.desktopVersion === before.version &&
        row.head === previous.core.head &&
        row.coreVersion === previous.core.version &&
        row.artifactsSha256 === artifactsDigest(previous.core),
    )
  );
}

export function compareDesktopUpdateData(before, after, installedCore) {
  assert.ok(
    before.sessions.length > 0 && before.sessions.some((row) => row.events.length > 0),
    "DESKTOP_UPDATE_EXISTING_HISTORY_REQUIRED",
  );
  const patch = structuredClone(after.patch);
  assert.ok(
    isDeepStrictEqual(gea(patch).config.pluginUpdates.core, installedCore),
    "DESKTOP_UPDATE_CORE_PROOF_MISMATCH",
  );
  const previous = gea(before.patch).config;
  const current = gea(patch).config;
  const previousUpdates = previous.pluginUpdates ?? {};
  const nextUpdates = current.pluginUpdates;
  const migrated = before.home && basename(before.home) === ".dsh" && after.workspace;
  if (migrated) {
    const { source, ...bindings } = after.workspace;
    assert.ok(
      isDeepStrictEqual(nextUpdates, {
        source,
        core: installedCore,
        checkTimeoutMs: previousUpdates.checkTimeoutMs ?? 60000,
        pollIntervalMs: previousUpdates.pollIntervalMs ?? 2000,
        installationProtocol: 1,
      }),
      "DESKTOP_UPDATE_WORKSPACE_BINDING_CHANGED",
    );
    for (const [key, value] of Object.entries(bindings)) {
      assert.equal(current[key] === value, true, "DESKTOP_UPDATE_WORKSPACE_BINDING_CHANGED");
      if (Object.hasOwn(previous, key)) current[key] = previous[key];
      else delete current[key];
    }
    for (const key of previousWorkspaceBindings) {
      assert.ok(!Object.hasOwn(current, key), "DESKTOP_UPDATE_WORKSPACE_BINDING_CHANGED");
      if (Object.hasOwn(previous, key)) current[key] = previous[key];
    }
    if (Object.hasOwn(previous, "pluginUpdates")) current.pluginUpdates = previous.pluginUpdates;
    else delete current.pluginUpdates;
  }
  const sourceUpgraded =
    !migrated && verifiedSourceUpgrade(before, after, previousUpdates, nextUpdates, installedCore);
  if (
    !migrated &&
    before.installedCore?.version?.startsWith("0.2.") &&
    installedCore.version?.startsWith("0.4.")
  )
    assert.ok(sourceUpgraded, "DESKTOP_UPDATE_USER_CONFIGURATION_CHANGED");
  if (sourceUpgraded) nextUpdates.source = previousUpdates.source;
  const protocolAdded =
    !migrated &&
    previousUpdates.installationProtocol === undefined &&
    nextUpdates.installationProtocol === 1;
  if (!migrated) {
    if (protocolAdded) delete nextUpdates.installationProtocol;
    nextUpdates.core = previousUpdates.core;
  }
  assert.ok(isDeepStrictEqual(patch, before.patch), "DESKTOP_UPDATE_USER_CONFIGURATION_CHANGED");
  let events = 0;
  for (const original of before.sessions) {
    const current = after.sessions.find((row) => row.header.id === original.header.id);
    assert.ok(
      current &&
        isDeepStrictEqual(current.header, original.header) &&
        isDeepStrictEqual(current.events.slice(0, original.events.length), original.events),
      "DESKTOP_UPDATE_HISTORICAL_SESSION_CHANGED",
    );
    events += original.events.length;
  }
  return {
    status: "passed",
    fromVersion: before.version,
    toVersion: after.version,
    configuration: {
      status: "passed",
      allUserPatchValuesPreserved: true,
      ...(migrated || sourceUpgraded
        ? { onlyExpectedWorkspaceBindingsAndCoreProofChanged: true }
        : { onlyExpectedCoreProofRefreshed: true }),
      coreProofMatchesVerifiedInstalledSeed: true,
      ...(protocolAdded ? { managedInstallationProtocol: 1 } : {}),
    },
    history: {
      status: "passed",
      historicalSessions: before.sessions.length,
      historicalEvents: events,
      allOriginalHeadersAndEventsPreserved: true,
      readWithNewBundledCore: true,
    },
  };
}

async function capture(home) {
  assert.ok(process.versions.electron, "DESKTOP_UPDATE_USE_INSTALLED_APP_NODE");
  const appRoot =
    process.platform === "darwin"
      ? resolve(dirname(process.execPath), "../Resources/app.asar")
      : resolve(dirname(process.execPath), "resources/app.asar");
  const require = createRequire(join(appRoot, "dsh/node_modules/@deepseek-ai/dsh/package.json"));
  const { Context } = await import(pathToFileURL(require.resolve("@deepseek-ai/cordis")));
  const persistence = await import(
    pathToFileURL(require.resolve("@deepseek-ai/dsh-session-persistence-jsonl"))
  );
  const YAML = require("yaml");
  const app = JSON.parse(await readFile(join(appRoot, "package.json"), "utf8"));
  const seed = JSON.parse(await readFile(join(appRoot, "../company-seed/manifest.json"), "utf8"));
  for (const artifact of seed.core.artifacts)
    assert.equal(
      createHash("sha256")
        .update(await readFile(join(appRoot, artifact.path)))
        .digest("hex"),
      artifact.sha256,
      "DESKTOP_UPDATE_INSTALLED_CORE_CHANGED",
    );
  const installedCore = { ...seed.core, root: appRoot, kind: "desktop" };
  const profile = join(home, "profiles/desktop");
  const patch = YAML.parse(await readFile(join(profile, "cordis.patch.yml"), "utf8"));
  const environment =
    basename(home) === "DSH"
      ? new Map([
          ["Synear GEA", "production"],
          ["Synear GEA Test", "test"],
        ]).get(basename(dirname(home)))
      : undefined;
  const config = environment
    ? await readFile(join(appRoot, "company.config.json"), "utf8").catch((error) => {
        if (error.code !== "ENOENT") throw error;
      })
    : undefined;
  const workspace = config
    ? companyWorkspaceConfig(environment, profile, seed.source, JSON.parse(config).geaEnvironments)
    : undefined;
  let registration;
  let approval;
  if (workspace && seed.core.version.startsWith("0.4.") && process.platform === "win32") {
    const policy = JSON.parse(
      await readFile(join(appRoot, "../scripts/ci-core-policy.json"), "utf8"),
    );
    registration = policy.desktopRefresh;
    if (registration?.scope === "windows-candidate") {
      const approvals = JSON.parse(
        await readFile(join(appRoot, "core-refresh-approvals.json"), "utf8"),
      );
      approval = approvals.find(
        (row) =>
          row.scope === registration.scope &&
          row.head === installedCore.head &&
          row.version === installedCore.version,
      );
    }
  }
  const sessions = [];
  const ctx = new Context();
  try {
    await ctx.plugin(persistence.default ?? persistence, {
      root: join(home, "sessions"),
      compression: "zstd",
    });
    for (const item of await ctx.sessionPersistence.list()) {
      const handle = await ctx.sessionPersistence.open(item.header.id, "read");
      try {
        sessions.push({ header: handle.header, events: (await handle.read()).events });
      } finally {
        await handle.close();
      }
    }
  } finally {
    await ctx.fiber.dispose();
  }
  return {
    version: app.version,
    home,
    patch,
    sessions,
    installedCore,
    workspace,
    registration,
    approval,
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    const { values } = parseArgs({
      options: {
        home: { type: "string" },
        capture: { type: "string" },
        before: { type: "string" },
        output: { type: "string" },
      },
    });
    assert.ok(
      values.home &&
        (values.capture ? !values.before && !values.output : values.before && values.output),
      "DESKTOP_UPDATE_DATA_ARGUMENTS_REQUIRED",
    );
    const current = await capture(resolve(values.home));
    let result;
    if (values.capture) {
      await writeFile(values.capture, JSON.stringify(current), { flag: "wx", mode: 0o600 });
      result = {
        status: "captured",
        version: current.version,
        sessions: current.sessions.length,
        events: current.sessions.reduce((count, row) => count + row.events.length, 0),
      };
    } else {
      result = compareDesktopUpdateData(
        JSON.parse(await readFile(values.before, "utf8")),
        current,
        current.installedCore,
      );
      await writeFile(values.output, JSON.stringify(result, null, 2) + "\n", {
        flag: "wx",
        mode: 0o600,
      });
    }
    console.log(JSON.stringify(result));
  } catch (error) {
    console.error(
      error.message?.match(/^DESKTOP_UPDATE_[A-Z_]+/)?.[0] ??
        ([
          "MODULE_NOT_FOUND",
          "ERR_MODULE_NOT_FOUND",
          "ENOENT",
          "EPERM",
          "EACCES",
          "EBUSY",
          "EINVAL",
        ].includes(error.code)
          ? `DESKTOP_UPDATE_DATA_FAILED ${error.code}`
          : "DESKTOP_UPDATE_DATA_FAILED"),
    );
    process.exitCode = 1;
  }
}
