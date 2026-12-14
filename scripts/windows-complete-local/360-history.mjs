import { execFileSync } from "node:child_process";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";

const mode = process.argv[2];
if (
  process.platform !== "win32" ||
  process.env.RUNNER_ENVIRONMENT !== "github-hosted" ||
  process.env.GEA_MSI_MIGRATE !== "true" ||
  !["create", "rollback", "migrated"].includes(mode)
)
  throw Error("ISOLATED_MIGRATION_REQUIRED");

const home = join(process.env.APPDATA, "Synear GEA", "DSH");
const temp = process.env.RUNNER_TEMP;
const parameters = join(temp, "gea-history.json");
const snapshot = join(temp, "gea-history-before.json");
const bundled = (script, ...args) => {
  const output = execFileSync(
    "D:\\GEA\\GEA Desktop.exe",
    ["--expose-internals", join(import.meta.dirname, script), ...args],
    {
      env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
      encoding: "utf8",
      timeout: 60000,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  return JSON.parse(output.trim().split(/\r?\n/).at(-1));
};

await writeFile(
  parameters,
  JSON.stringify({
    root: "D:\\GEA\\resources\\app.asar",
    home,
    cwd: temp,
    sessionId: "gea-msi-history",
    mode,
  }),
);
try {
  const seeded = bundled("r9/seed-history.mjs", parameters);
  const create = mode === "create";
  const proof = bundled(
    "../desktop-update-data.mjs",
    "--home",
    home,
    ...(create
      ? ["--capture", snapshot]
      : ["--before", snapshot, "--output", join(temp, "gea-compare-" + mode + ".json")]),
  );
  if (
    create
      ? proof.status !== "captured" || proof.sessions < 1 || proof.events < 3
      : proof.status !== "passed" ||
        !proof.history.allOriginalHeadersAndEventsPreserved ||
        !proof.configuration.allUserPatchValuesPreserved
  )
    throw Error("SESSION_COMPARISON_FAILED");
  console.log(
    JSON.stringify({
      status: "passed",
      history: seeded.status,
      events: create ? proof.events : proof.history.historicalEvents,
      configuration: proof.configuration?.status,
    }),
  );
} catch (error) {
  console.log(
    JSON.stringify({
      status: "failed",
      code:
        String(error.stderr).match(/DESKTOP_UPDATE_[A-Z_]+|HISTORICAL_SESSION_[A-Z_]+/)?.[0] ??
        "SESSION_COMPARISON_FAILED",
    }),
  );
  process.exitCode = 1;
}
