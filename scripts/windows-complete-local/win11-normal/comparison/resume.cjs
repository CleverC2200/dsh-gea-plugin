const { resumePendingInstallation } = require("./installation-readiness.cjs");
const { readFileSync } = require("node:fs");
const { createHash } = require("node:crypto");
const { join } = require("node:path");
const digest = (file) => createHash("sha256").update(readFileSync(file)).digest("hex");
if (process.env.COMPUTERNAME !== "GEA-VM" || process.env.USERNAME !== "GeaSetup")
  throw Error("study");
resumePendingInstallation(
  {
    exit(code) {
      process.exitCode = code;
    },
  },
  {
    execPath: process.argv[2],
    originPid: Number(process.argv[3]),
    async verifySource(source) {
      if (
        !["next", "paused"].some(
          (folder) => digest(join(__dirname, folder, "replay.exe")) === digest(source),
        )
      )
        throw Error("unbound-input");
    },
  },
)
  .then((ok) => {
    if (!ok) process.exitCode = 1605;
  })
  .catch(() => {
    process.exitCode = 1603;
  });
