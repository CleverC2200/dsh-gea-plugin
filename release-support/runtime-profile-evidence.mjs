import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";

export async function runtimeProfileEvidence(home, packages, core) {
  const profile = join(home, "profiles", "desktop");
  const read = async (parts, select) => {
    try {
      return select(JSON.parse(await readFile(join(profile, ...parts), "utf8")));
    } catch (error) {
      return { error: error.code ?? error.name };
    }
  };
  const installed = await Promise.all(packages.map(async ({name, version}) => ({
    name,
    expected: version,
    observed: await read(["node_modules", name, "package.json"], (row) => row.version),
  })));
  return {
    packageManifest: await read(["package.json"], (row) => ({name: row.name, bundles: row.dsh?.profile?.bundles})),
    selection: await read(["gea", "installations", core, "plugins", "selection.json"], (row) => ({
      active: row.active, verified: row.verified, pending: row.pending, booting: row.booting, rollback: row.rollback,
    })),
    installation: await read(["gea", "installation.json"], (row) => ({graphId: row.graphId, coreHead: row.coreHead})),
    bootstrap: await read(["gea", "bootstrap", "receipt.json"], (row) => ({status: row.status, diagnostic: row.diagnostic})),
    sessionProjects: await readdir(join(home,"sessions")).then((rows) => rows.length, (error) => error.code),
    installed,
  };
}
