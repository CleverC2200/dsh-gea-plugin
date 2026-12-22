import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { prepareRebootWrapper } from "../resume-fixture.mjs";

if (
  process.platform !== "win32" ||
  process.env.GEA_WIN11_ONLY !== "true" ||
  process.env.GEA_WINDOWS_SIGNED !== "0" ||
  process.env.RUNNER_ENVIRONMENT !== "github-hosted" ||
  process.env.GITHUB_REF_NAME !== "codex/gea-360-signed-1215" ||
  process.env.GITHUB_EVENT_NAME !== "workflow_dispatch" ||
  process.env.GITHUB_REPOSITORY !== "CleverC2200/dsh-gea-plugin" ||
  process.env.GITHUB_ACTOR !== "CleverC2200" ||
  process.env.GITHUB_TRIGGERING_ACTOR !== "CleverC2200"
)
  throw Error("ISOLATED_WIN11_FIXTURE_ONLY");
const require = createRequire(resolve("runtime/package.json"));
const nsis = await require("app-builder-lib/out/toolsets/windows.js").getMakeNsisPath();
const script = resolve("successor/update.nsi");
await prepareRebootWrapper(script, 3010);
execFileSync(nsis.path, ["/WX", "/V2", script], {
  env: { ...process.env, ...nsis.env },
  stdio: "inherit",
});
