import { join } from "node:path";
import { readFile, writeFile, mkdir } from "node:fs/promises";
import { spawn } from "node:child_process";
import assert from "node:assert/strict";
import { loadedProofs } from "./evidence.mjs";
import { chromium } from "@playwright/test";
const home = process.env.DSH_HOME;
const dir = join(home, "profiles/desktop");
const read = async (p) => JSON.parse(await readFile(p, "utf8"));
const plan = await read(join(home, "acceptance.json"));
const root = join(dir, "gea/installations", plan.core, "plugins");
const selected = () => read(join(root, "selection.json"));
const receipt = async () =>
  plan.managedOnly
    ? null
    : read(join(dir, "gea/plugin-updates/operations", plan.id, "receipt.json"));
assert.equal((await selected()).pending, plan.id);
const evidence = process.env.EVIDENCE;
await mkdir(evidence, { recursive: true });
const port = 32175;
const child = spawn(
  process.env.EX,
  ["--remote-debugging-port=" + port, "--remote-debugging-address=127.0.0.1"],
  {
    stdio: ["ignore", "pipe", "pipe"],
  },
);
let log = "";
for (const stream of [child.stdout, child.stderr])
  stream.on("data", (b) => (log = (log + b).slice(-7000)));
const seen = new Set();
let browser,
  screen = false;
try {
  const started = Date.now();
  let ok = false;
  while (Date.now() - started < 130000) {
    if (child.exitCode !== null) throw Error("unexpected exit " + child.exitCode);
    await new Promise((r) => setTimeout(r, 750));
    const s = await selected();
    const op = await receipt();
    if (s.rollback || op?.stage === "failed")
      throw Error("rollback " + JSON.stringify(s.rollback) + " " + op?.diagnostic);
    if (!screen) {
      try {
        if (!browser?.isConnected())
          browser = await chromium.connectOverCDP("http://127.0.0.1:" + port, { timeout: 1600 });
        for (const page of browser.contexts().flatMap((c) => c.pages())) {
          const url = new URL(page.url());
          const location = url.protocol + "//" + url.hostname;
          if (!seen.has(location)) {
            seen.add(location);
            console.log("renderer", location);
          }
          if (location === "dsh-app://shell" && url.pathname.includes("welcome")) {
            await page.evaluate(() => document.getElementById("company-login")?.click());
            continue;
          }
          if (location !== "dsh-app://app" || (op && op.stage !== "completed")) continue;
          const content = await page.locator("body").innerText({ timeout: 2000 });
          if (
            !content.trim() ||
            /Failed to load plugins|安装或升级未完成|启动恢复失败/.test(content)
          )
            continue;
          if (!(await page.evaluate(() => Boolean(window.dshDesktop?.updates?.open)))) continue;
          await page.screenshot({ path: join(evidence, "window.png"), timeout: 4500 });
          screen = true;
        }
      } catch (error) {
        if (!seen.has(error.name)) {
          seen.add(error.name);
          console.log("window observation", error.name, error.message.split("?")[0].slice(0, 90));
        }
      }
    }
    if (
      s.active === plan.id &&
      s.verified === plan.id &&
      !s.pending &&
      !s.booting &&
      (!op || op.stage === "completed") &&
      screen
    ) {
      ok = true;
      break;
    }
  }
  const s = await selected(),
    op = await receipt();
  console.log(
    "selection",
    JSON.stringify(s),
    "receipt",
    op?.stage,
    op?.diagnostic,
    "window",
    screen,
  );
  assert.ok(ok);
  assert.equal(s.rollback, null);
  if (log.includes("GEA_STORAGE_REPAIR_CHECK_DEFERRED")) assert.equal(s.previous, "baseline");
  for (const { name, version } of plan.packages)
    assert.equal((await read(join(dir, "node_modules", name, "package.json"))).version, version);
  assert.equal(await readFile(join(home, "draft-sample.txt"), "utf8"), "preserved");

  const result = {
    ...plan,
    os: process.platform,
    head: process.env.SOURCE_HEAD,
    lane: process.env.LANE,
    attempt: process.env.GITHUB_RUN_ATTEMPT,
    run: process.env.GITHUB_RUN_ID,
    desktop: process.env.GEA_DESKTOP_VERSION,
    verified: s.verified,
    stage: plan.managedOnly ? "verified" : op.stage,
    proofs: plan.managedOnly ? [] : loadedProofs(op),
    screen,
    retained: true,
    previous: s.previous,
    maintenanceDeferred: log.includes("GEA_STORAGE_REPAIR_CHECK_DEFERRED"),
    shell: "dsh-app://app",
  };
  await writeFile(join(evidence, "proof.json"), JSON.stringify(result, null, 2));
  console.log("accepted", JSON.stringify(result));
} catch (e) {
  const s = await selected(),
    op = await receipt();
  console.log(
    "trial",
    s.active,
    s.verified,
    "receipt",
    op?.stage,
    op?.diagnostic,
    "screen",
    screen,
  );
  console.log(
    log
      .split("\n")
      .filter((l) => /GEA_[A-Z_]+|Error:/.test(l))
      .map((l) => l.split("?")[0].slice(0, 120))
      .slice(-5),
  );
  throw e;
} finally {
  await browser?.close().catch(() => {});
  child.kill();
}
