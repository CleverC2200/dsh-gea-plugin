import { join } from "node:path";
import { readFile, writeFile, mkdir } from "node:fs/promises";
import { spawn } from "node:child_process";
import assert from "node:assert/strict";
import { chromium } from "@playwright/test";
const home = process.env.DSH_HOME;
const dir = join(home, "profiles/desktop");
const read = async (p) => JSON.parse(await readFile(p, "utf8"));
const plan = await read(join(home, "acceptance.json"));
const root = join(dir, "gea/installations/17746ac35c8fa08e2da98f2127b05f421132cb16/plugins");
const selected = () => read(join(root, "selection.json"));
const receipt = () => read(join(dir, "gea/plugin-updates/operations", plan.id, "receipt.json"));
assert.equal((await selected()).pending, plan.id);
const evidence = process.env.EVIDENCE;
await mkdir(evidence, { recursive: true });
const port = 32175;
const child = spawn(process.env.EX, ["--remote-debugging-port=" + port], {
  stdio: ["ignore", "pipe", "pipe"],
});
let log = "";
for (const stream of [child.stdout, child.stderr])
  stream.on("data", (b) => (log = (log + b).slice(-7000)));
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
    if (s.rollback || op.stage === "failed")
      throw Error("rollback " + JSON.stringify(s.rollback) + " " + op.diagnostic);
    if (!screen) {
      try {
        if (!browser?.isConnected())
          browser = await chromium.connectOverCDP("http://127.0.0.1:" + port, { timeout: 1600 });
        for (const page of browser.contexts().flatMap((c) => c.pages())) {
          if (!/^https?:\/\/(localhost|127\.0\.0\.1)/.test(page.url())) continue;
          const content = await page.locator("body").innerText({ timeout: 1300 });
          if (!content.includes("GEA") || /Failed to load plugins|安装或升级未完成/.test(content))
            continue;
          await page.screenshot({ path: join(evidence, "window.png") });
          screen = true;
        }
      } catch {}
    }
    if (
      s.active === plan.id &&
      s.verified === plan.id &&
      !s.pending &&
      !s.booting &&
      op.stage === "completed" &&
      screen
    ) {
      ok = true;
      break;
    }
  }
  const s = await selected(),
    op = await receipt();
  console.log("selection", JSON.stringify(s), "receipt", op.stage, op.diagnostic, "window", screen);
  assert.ok(ok);
  for (const [name, version] of Object.entries(plan.targets))
    assert.equal((await read(join(dir, "node_modules", name, "package.json"))).version, version);
  assert.equal(await readFile(join(home, "draft-sample.txt"), "utf8"), "preserved");
  assert.equal(op.completionProofs.length, op.targets.length);
  const result = {
    ...plan,
    os: process.platform,
    head: process.env.SOURCE_HEAD,
    version: process.env.TARGET,
    verified: s.verified,
    stage: op.stage,
    proofs: op.completionProofs.map((p) => [p.host.stamp, p.client.stamp]),
    screen,
    retained: true,
  };
  await writeFile(join(evidence, "proof.json"), JSON.stringify(result, null, 2));
  console.log("accepted", JSON.stringify(result));
} catch (e) {
  const s = await selected(),
    op = await receipt();
  console.log("trial", s.active, s.verified, "receipt", op.stage, op.diagnostic, "screen", screen);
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
