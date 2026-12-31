import test from "node:test";
import assert from "node:assert/strict";
import { spawn, execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import { mkdir, readdir, readFile, writeFile, mkdtemp, realpath } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { pathToFileURL, fileURLToPath } from "node:url";
import { createServer } from "node:net";
import { chromium } from "@playwright/test";
import { CompanyInstallation } from "../desktop/company-installation.mjs";
import { windowsCompanyInput } from "../scripts/ci-windows-update.mjs";

const app = process.env.GEA_WINDOWS_APP;
const evidence = process.env.GEA_WINDOWS_EVIDENCE;
if (
  process.platform !== "win32" ||
  !app ||
  !evidence ||
  !/^[a-f0-9]{40}$/.test(process.env.GEA_WINDOWS_SOURCE_HEAD ?? "")
)
  throw Error("WINDOWS_COMPANY_INPUT_REQUIRED");
const executable = join(app, "GEA Desktop.exe");
const root = join(app, "resources/app.asar");
const ownFile = fileURLToPath(import.meta.url);
const gea = "@cleverc2200/gea-dsh-prototype";
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function until(action, timeout = 60000) {
  const deadline = Date.now() + timeout;
  let error;
  do {
    try {
      const value = await action();
      if (value) return value;
    } catch (failure) {
      error = failure;
    }
    await wait(250);
  } while (Date.now() < deadline);
  throw Error("WINDOWS_COMPANY_WAIT_FAILED", { cause: error });
}

if (process.argv[2] === "initialize-worker") {
  const installation = new CompanyInstallation(process.argv[3], windowsCompanyInput.coreHead);
  const resources = join(app, "resources");
  const { bootstrapCompanyProfile } = await import(
    pathToFileURL(join(root, "company-bootstrap.mjs"))
  );
  await bootstrapCompanyProfile({
    root,
    support: join(resources, "runtime"),
    seed: join(resources, "company-seed"),
    home: process.env.DSH_HOME,
  });
  await installation.initialize(async (stage) => {
    assert.ok((await readFile(join(stage, "package.json"))).length);
    await writeFile(process.argv[4], "locked");
    await new Promise(() => setInterval(() => {}, 1000));
  });
} else if (process.argv[2] === "prepare-worker") {
  const installation = new CompanyInstallation(process.argv[3], windowsCompanyInput.coreHead);
  await installation.prepare("interrupted", async (stage) => {
    await writeFile(
      join(stage, "node_modules", gea, "lib/host.js"),
      "throw Error('INTERRUPTED_CANDIDATE');",
    );
    await writeFile(process.argv[4], stage);
    await new Promise(() => setInterval(() => {}, 1000));
  });
} else
  test(
    "released Windows desktop entry survives killed preparation, killed trial and user-selected boot rollback without changing user data",
    { timeout: 330000 },
    async (t) => {
      let previous = performance.now();
      const timings = {};
      const mark = (name) => {
        const now = performance.now();
        timings[name] = Math.round(now - previous);
        previous = now;
        console.log(JSON.stringify({ stage: name, elapsedMs: timings[name] }));
      };
      const fixture = await mkdtemp(join(await realpath(tmpdir()), "gh-"));
      const appData = join(fixture, "appData");
      const osHome = join(fixture, "osHome");
      const home = join(appData, "Synear GEA", "DSH");
      const profile = join(home, "profiles/desktop");
      const env = {
        ...process.env,
        DSH_HOME: home,
        APPDATA: appData,
        LOCALAPPDATA: join(fixture, "localAppData"),
        GEA_WINDOWS_FIXTURE_APP_DATA: appData,
        GEA_WINDOWS_FIXTURE_OS_HOME: osHome,
      };
      delete env.ELECTRON_RUN_AS_NODE;
      await mkdir(env.APPDATA, { recursive: true });
      await mkdir(env.LOCALAPPDATA, { recursive: true });
      await mkdir(osHome);
      const installation = new CompanyInstallation(profile, windowsCompanyInput.coreHead);
      const initialLock = join(installation.store.root, "prepare.lock");
      const load = createRequire(join(process.env.GEA_WINDOWS_RUNTIME, "dsh/package.json"));
      const { Context } = await import(pathToFileURL(load.resolve("@deepseek-ai/cordis")));
      const { default: Persistence } = await import(
        pathToFileURL(load.resolve("@deepseek-ai/dsh-session-persistence-jsonl"))
      );
      const { SESSION_FORMAT_VERSION } = await import(
        pathToFileURL(load.resolve("@deepseek-ai/dsh-session"))
      );
      const header = {
        version: SESSION_FORMAT_VERSION,
        id: "interrupted-update-retention",
        createdAt: 1,
        isSeeded: false,
      };
      const events = [
        { type: "turn/start", seq: 0, time: 2, data: { turn: 1 } },
        {
          type: "user/message",
          surfaceOp: "append",
          seq: 1,
          time: 3,
          data: {
            id: "kept",
            role: "user",
            source: { kind: "user" },
            content: [{ type: "text", text: "保留更新前的会话" }],
          },
        },
        { type: "turn/end", seq: 2, time: 4, data: { turn: 1, reason: { kind: "completed" } } },
      ];
      const persistence = async (create) => {
        const ctx = new Context();
        try {
          await ctx.plugin(Persistence, { root: join(home, "sessions"), compression: "none" });
          const handle = create
            ? await ctx.sessionPersistence.create(header)
            : await ctx.sessionPersistence.open(header.id, "read");
          try {
            if (create) {
              await handle.append(events);
              await handle.flush();
            } else assert.deepEqual((await handle.read()).events, events);
          } finally {
            await handle.close();
          }
        } finally {
          await ctx.fiber.dispose();
        }
      };
      await persistence(true);
      const initialDraft = join(home, "draft-before-initialization.json");
      await writeFile(initialDraft, "draft before interrupted initialization");
      const initializationReady = join(home, "initialization-started");
      const initialWorker = spawn(
        executable,
        ["--expose-internals", ownFile, "initialize-worker", profile, initializationReady],
        {
          env: { ...env, ELECTRON_RUN_AS_NODE: "1" },
          stdio: "inherit",
        },
      );
      try {
        await until(() => readFile(initializationReady, "utf8"), 150000);
        const owner = JSON.parse(await readFile(initialLock));
        assert.equal(owner.pid, initialWorker.pid);
        assert.match(owner.stage, /^baseline-/);
      } finally {
        if (initialWorker.exitCode === null)
          execFileSync("taskkill", ["/PID", String(initialWorker.pid), "/T", "/F"], {
            stdio: "ignore",
          });
      }
      await until(() => initialWorker.exitCode !== null || initialWorker.signalCode !== null);
      assert.equal(JSON.parse(await readFile(initialLock)).pid, initialWorker.pid);
      execFileSync(
        executable,
        [
          "--expose-internals",
          join(root, "company-bootstrap.mjs"),
          root,
          join(app, "resources/runtime"),
          join(app, "resources/company-seed"),
          "--workspace=production",
        ],
        {
          env: { ...env, ELECTRON_RUN_AS_NODE: "1" },
          timeout: 180000,
          stdio: "inherit",
        },
      );
      await assert.rejects(readFile(initialLock), { code: "ENOENT" });
      assert.equal(await readFile(initialDraft, "utf8"), "draft before interrupted initialization");
      const configured = load("yaml").parse(
        await readFile(join(profile, "cordis.patch.yml"), "utf8"),
      );
      assert.equal(
        configured.find((row) => row.id === "gea-proof").config.pluginUpdates.installationProtocol,
        1,
      );
      await persistence(false);
      mark("initialization");
      await writeFile(join(evidence, "initialization-ready"), "ready", { flag: "wx" });
      const retained = {
        "user-draft.json": '{"text":"未完成的工作"}',
        "test-credentials.encrypted": "encrypted-test-value",
      };
      for (const [name, value] of Object.entries(retained))
        await writeFile(join(home, name), value);
      const patch = await readFile(join(profile, "cordis.patch.yml"));
      const baseline = await readFile(join(profile, "node_modules", gea, "lib/host.js"));
      const preserved = async () => {
        assert.deepEqual(await readFile(join(profile, "cordis.patch.yml")), patch);
        for (const [name, value] of Object.entries(retained))
          assert.equal(await readFile(join(home, name), "utf8"), value);
        await persistence(false);
      };
      const server = createServer();
      await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
      const port = server.address().port;
      await new Promise((resolve) => server.close(resolve));
      const stop = () => {
        execFileSync(
          "powershell.exe",
          [
            "-NoProfile",
            "-Command",
            "$target=$env:GEA_ACCEPTANCE_EXECUTABLE; Get-CimInstance Win32_Process | Where-Object { $_.ExecutablePath -eq $target } | ForEach-Object { taskkill /PID $_.ProcessId /T /F 2>$null | Out-Null }",
          ],
          {
            env: { ...process.env, GEA_ACCEPTANCE_EXECUTABLE: executable },
            stdio: "ignore",
          },
        );
      };
      t.after(stop);
      let logs = "";
      const start = () => {
        const child = spawn(executable, ["--remote-debugging-port=" + port], {
          env,
          stdio: ["ignore", "pipe", "pipe"],
        });
        child.stdout.on("data", (bytes) => {
          logs += bytes;
        });
        child.stderr.on("data", (bytes) => {
          logs += bytes;
        });
        return child;
      };
      const window = async (name) => {
        let browser;
        try {
          const page = await until(async () => {
            if (!browser?.isConnected())
              browser = await chromium.connectOverCDP("http://127.0.0.1:" + port, {
                timeout: 1500,
              });
            const pages = browser
              .contexts()
              .flatMap((context) => context.pages())
              .filter(
                (page) =>
                  !page.url().startsWith("devtools:") &&
                  !page.url().startsWith("data:") &&
                  page.url() !== "about:blank",
              );
            for (const page of pages) {
              const text = await page.locator("body").innerText({ timeout: 1000 });
              if (text.includes("GEA") && !text.includes("安装或升级未完成")) return page;
            }
            return false;
          });
          await page.screenshot({ path: join(evidence, name + ".png") });
          return { url: page.url(), title: await page.title() };
        } catch (error) {
          if (browser?.isConnected())
            await writeFile(
              join(evidence, name + "-windows.json"),
              JSON.stringify(
                await Promise.all(
                  browser
                    .contexts()
                    .flatMap((context) => context.pages())
                    .map(async (page) => ({
                      url: page.url(),
                      title: await page.title().catch(() => ""),
                      text: await page
                        .locator("body")
                        .innerText({ timeout: 1000 })
                        .catch(() => ""),
                    })),
                ),
                null,
                2,
              ),
            );
          throw error;
        } finally {
          await browser?.close().catch(() => {});
        }
      };
      const results = [];
      try {
        start();
        results.push({ stage: "baseline", window: await window("baseline") });
        stop();
        await installation.store.confirmBoot("baseline");
        mark("baseline");
        const ready = join(home, "preparation-started");
        const worker = spawn(executable, [ownFile, "prepare-worker", profile, ready], {
          env: { ...env, ELECTRON_RUN_AS_NODE: "1" },
          stdio: "inherit",
        });
        await until(() => readFile(ready, "utf8"));
        execFileSync("taskkill", ["/PID", String(worker.pid), "/T", "/F"], { stdio: "ignore" });
        await until(async () => {
          try {
            process.kill(worker.pid, 0);
            return false;
          } catch {
            return true;
          }
        });
        start();
        results.push({ stage: "killed-preparation", window: await window("killed-preparation") });
        assert.equal((await installation.store.status()).active, "baseline");
        await preserved();
        stop();
        mark("killed-preparation");
        const broken = async (stage) =>
          writeFile(
            join(stage, "node_modules", gea, "lib/host.js"),
            "throw Error('CANDIDATE_STARTUP_FAILURE');",
          );
        await installation.prepare("killed-trial", broken);
        start();
        await until(async () => (await installation.store.status()).active === "killed-trial");
        stop();
        start();
        results.push({ stage: "killed-trial", window: await window("killed-trial") });
        assert.equal((await installation.store.status()).active, "baseline");
        await preserved();
        stop();
        mark("killed-trial");
        await installation.prepare("failed-startup", broken);
        start();
        await until(async () => (await installation.store.status()).active === "failed-startup");
        const updates = join(profile, "gea/plugin-updates");
        const readTrace = async () =>
          JSON.parse(await readFile(join(updates, "startup-trial.json"), "utf8"));
        await until(async () => {
          const trace = await readTrace();
          return (
            trace.operationId === "failed-startup" &&
            trace.processes.some((row) => row.stage === "confirmation-slow")
          );
        }, 130000);
        mark("confirmation-slow");
        assert.equal((await installation.store.status()).active, "failed-startup");
        const browser = await chromium.connectOverCDP("http://127.0.0.1:" + port);
        try {
          const panel = await until(() =>
            browser
              .contexts()
              .flatMap((context) => context.pages())
              .find(
                (page) =>
                  page.url().startsWith("data:text/html") && page.url().includes("rollback"),
              ),
          );
          await panel.getByText(/不会因为等待时间长/).waitFor({ timeout: 5000 });
          await panel.screenshot({ path: join(evidence, "slow-trial.png") });
          assert.equal((await installation.store.status()).active, "failed-startup");
          await panel.getByRole("button", { name: "退回上一版插件" }).click({ noWaitAfter: true });
        } finally {
          await browser.close().catch(() => {});
        }
        await until(async () => (await installation.store.status()).active === "baseline");
        await until(async () => (await installation.verifiedMounted())?.id === "baseline");
        assert.notEqual(
          await realpath(join(profile, "node_modules")),
          await realpath(join(installation.store.baseline, "node_modules")),
        );
        const trace = JSON.parse(
          await readFile(join(profile, "gea/plugin-updates/startup-trial.json"), "utf8"),
        );
        assert.equal(trace.operationId, "failed-startup");
        const stages = trace.processes.map((row) => row.stage);
        assert.deepEqual(
          stages.filter((stage) => stage !== "page-loaded"),
          [
            "bootstrap-complete",
            "host-started",
            "host-ready",
            "confirmation-slow",
            "GEA_TRIAL_USER_ROLLBACK",
          ],
        );
        const hostReady = trace.processes.find((row) => row.stage === "host-ready");
        assert.ok(
          trace.processes.find((row) => row.stage === "confirmation-slow").elapsedMs -
            hostReady.elapsedMs >=
            90000,
        );
        const folder = join(updates, "startup-failures");
        const archived = await Promise.all(
          (await readdir(folder))
            .filter((file) => file.endsWith(".json"))
            .map(async (file) => JSON.parse(await readFile(join(folder, file)))),
        );
        assert.ok(
          archived.some(
            (row) =>
              row.operationId === "failed-startup" &&
              row.id === trace.id &&
              row.code === "GEA_TRIAL_USER_ROLLBACK",
          ),
        );
        results.push({
          stage: "user-rollback",
          stages,
          window: await window("user-rollback"),
        });
        assert.deepEqual(
          await readFile(join(profile, "node_modules", gea, "lib/host.js")),
          baseline,
        );
        await preserved();
        mark("user-rollback");
        await writeFile(
          join(evidence, "company-desktop-result.json"),
          JSON.stringify(
            {
              timings,
              input: windowsCompanyInput,
              sourceHead: process.env.GEA_WINDOWS_SOURCE_HEAD,
              results,
              interruptedInitializationRecovered: true,
              historyReadWithBundledCore: true,
              userDataPreserved: true,
              productionDataTouched: false,
            },
            null,
            2,
          ),
        );
      } finally {
        await writeFile(
          join(evidence, "company-desktop.log"),
          logs.replace(/([?&]token=)[^\s]+/g, "$1[redacted]"),
        );
        stop();
      }
    },
  );
