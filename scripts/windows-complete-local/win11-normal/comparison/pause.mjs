import { createRequire } from "node:module";
import { resolve } from "node:path";
import { execFileSync } from "node:child_process";
import { pauseCommittedWrapper } from "../../resume-fixture.mjs";
const require = createRequire(resolve("runtime/package.json"));
const nsis = await require("app-builder-lib/out/toolsets/windows.js").getMakeNsisPath();
const script = resolve("successor/update.nsi");
await pauseCommittedWrapper(script, "0.2.0-rc.2.20261215.914");
execFileSync(nsis.path, ["/WX", "/V2", script], { env: { ...process.env, ...nsis.env } });
