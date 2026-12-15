import { join } from "node:path";
import { mkdir, writeFile } from "node:fs/promises";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { channelUrl, download, inspectChannel } from "./channel.mjs";

const base = import.meta.dirname,
  input = process.env.INPUT,
  res = process.env.RES;
const { LANE, ENVELOPE, BINDING } = process.env;
const rehearsal = process.env.GITHUB_EVENT_NAME === "pull_request";
if (!rehearsal) assert.match(BINDING, /^[a-f0-9]{64}$/);
assert.ok(["stable", "test"].includes(LANE));
const channel = rehearsal ? await download(channelUrl(LANE)) : Buffer.from(ENVELOPE, "base64");
if (LANE === "test") assert.deepEqual(await download(channelUrl(LANE)), channel);
await mkdir(input, { recursive: true });
await writeFile(join(input, "channel.json"), channel);
const packages = await inspectChannel(channel, LANE, (file, bytes) =>
  writeFile(join(input, file), bytes),
);
await writeFile(join(input, "packages.json"), JSON.stringify(packages));
await import("./prepare.mjs");
const run = (args) =>
  execFileSync(process.env.EX, ["--expose-internals", ...args], {
    env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
    stdio: "inherit",
    timeout: 300000,
  });
const home = process.env.DSH_HOME;
await mkdir(home, { recursive: true });
await writeFile(join(home, "draft-sample.txt"), "preserved", { flag: "wx" });
const root = join(res, "app.asar");
run([
  join(root, "company-bootstrap.mjs"),
  root,
  join(res, "runtime"),
  join(res, "company-seed"),
  "--workspace=production",
]);
run([join(base, "update.mjs")]);
