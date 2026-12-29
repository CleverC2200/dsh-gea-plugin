import assert from "node:assert/strict";
import {
  readFileSync,
  writeFileSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  realpathSync,
  existsSync,
  chmodSync,
  watch,
} from "node:fs";
import { join, dirname, resolve } from "node:path";
import { tmpdir } from "node:os";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
const hash = (bytes) => createHash("sha256").update(bytes).digest("hex");
const own = resolve(import.meta.dirname, "..");
const workbenchSource =
  process.env.GEA_FINAL_GROUP_WORKBENCH_SOURCE ?? resolve(own, "../dsh-agent-workbench");
const manageSource =
  process.env.GEA_FINAL_GROUP_MANAGE_SOURCE ?? resolve(own, "../dsh-agent-manage");
function fixture(
  t,
  {
    runtime = false,
    browser = false,
    withShards = false,
    concurrency = 2,
    publicQuality = false,
    actualPnpmConfig = false,
    earlyManagePlaywright = "1.58.2",
  } = {},
) {
  const testFiles = [
    "scripts/fixture.test.mjs",
    ...(publicQuality && withShards ? ["scripts/second.test.mjs"] : []),
  ];
  const coreManager = actualPnpmConfig ? "pnpm@11.7.0" : "pnpm@11.11.0";
  const pnpmConfigCli = actualPnpmConfig
    ? (process.env.GEA_TEST_PNPM_CONFIG_CLI ?? join(own, "node_modules/pnpm/bin/pnpm.cjs"))
    : null;
  if (actualPnpmConfig)
    assert.equal(
      JSON.parse(readFileSync(join(dirname(dirname(pnpmConfigCli)), "package.json"))).version,
      "11.7.0",
    );
  const platform = browser ? "linux" : process.platform;
  const root = realpathSync(mkdtempSync(join(tmpdir(), "quality-worker-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const playwrightDryRunCli = `require('node:assert/strict').deepEqual(process.argv.slice(2),['install','--dry-run','chromium']);process.stdout.write(${JSON.stringify(["chromium", "headless", "ffmpeg"].map((name) => "Install location: " + join(root, ".quality-browser", name)).join("\n") + "\n")});`;
  const gea = join(root, "candidate/dsh-gea-plugin"),
    manage = join(root, "candidate/dsh-agent-manage"),
    wb = join(root, "source/dsh-agent-workbench"),
    coreSource = join(root, "source/official-core"),
    core = join(root, "official-latest-standard");
  const put = (file, bytes) => {
    mkdirSync(dirname(join(root, file)), { recursive: true });
    writeFileSync(join(root, file), bytes);
  };
  const json = (file, value) => put(file, JSON.stringify(value, null, 2) + "\n");
  const git = (cwd, ...args) => {
    const r = spawnSync("git", ["-C", cwd, ...args], { encoding: "utf8" });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout.trim();
  };
  const commit = (cwd) => {
    git(cwd, "init", "-q");
    git(cwd, "add", ".");
    git(
      cwd,
      "-c",
      "user.name=fixture",
      "-c",
      "user.email=fixture@invalid",
      "commit",
      "-qm",
      "Fixed source",
    );
    return git(cwd, "rev-parse", "HEAD");
  };
  for (const file of [
    "quality-worker-inputs.mjs",
    "quality-runner-environment.mjs",
    "quality-system-chrome.mjs",
    "quality-prepared-inputs.mjs",
    "quality-prepared-tar.py",
    "quality-upstreams.mjs",
    "quality-workbench.mjs",
    "source-combination-integrity.mjs",
    "quality-test-execution.mjs",
    "quality-test-node-runner.mjs",
    "source-check-shards.mjs",
    "quality-test-timings.mjs",
    "quality-hosted-budget.mjs",
    "quality-hosted-run.mjs",
    "quality-worker-control.mjs",
    "quality-ci-stages.mjs",
    "build-admission.mjs",
    "development-dependencies.mjs",
    "development-repositories.mjs",
  ])
    put("candidate/dsh-gea-plugin/scripts/" + file, readFileSync(join(own, "scripts", file)));
  if (publicQuality) {
    for (const file of [
      "run-quality-ci.mjs",
      "run-quality-checks.mjs",
      "source-profile.mjs",
      "source-composition.mjs",
      "supported-cores.mjs",
      "ci-platform-tests.mjs",
      "quality-test-reporter.mjs",
      "fixtures/delivery-history/navigation-r7-setup-failure.json.raw",
    ])
      put("candidate/dsh-gea-plugin/scripts/" + file, readFileSync(join(own, "scripts", file)));
    put("candidate/dsh-gea-plugin/tests/profile.mjs", "export {};\n");
    if (withShards)
      put(
        "candidate/dsh-gea-plugin/scripts/second.test.mjs",
        "import test from 'node:test'; test('second assigned file', () => {});\n",
      );
    put(
      "candidate/dsh-gea-plugin/scripts/fixture.test.mjs",
      `${runtime ? "import '../tests/profile.mjs';" : ""}import test from 'node:test';import assert from 'node:assert/strict';import {readFileSync,writeFileSync} from 'node:fs';test('original CLI admitted all five public entries',()=>{const records=JSON.parse(readFileSync(process.env.GEA_TEST_SOURCE_INPUTS));assert.equal(records.length,5);const manage=records.find(x=>x.repo==='dsh-agent-manage');assert.equal(readFileSync(manage.source+'/client/client.js','utf8'),'fixed public client');writeFileSync(${JSON.stringify(join(root, "tests-executed"))},'actual Node test');});`,
    );
    json("candidate/dsh-gea-plugin/scripts/ci-test-policy.json", {
      schemaVersion: 1,
      required: testFiles,
      tests: testFiles,
      rules: [],
    });
  }
  if (withShards) {
    const source = process.env.GEA_QUALITY_SHARDS_SOURCE ?? join(own, "scripts/quality-shards.mjs");
    const bytes = readFileSync(source);
    put("candidate/dsh-gea-plugin/scripts/quality-shards.mjs", bytes);
    t.diagnostic(JSON.stringify({ callerSource: source, sha256: hash(bytes) }));
  }
  for (const file of ["prepare-official-sdk.mjs", "sdk-artifact-cache.mjs"])
    put(
      "candidate/dsh-agent-manage/scripts/" + file,
      readFileSync(join(manageSource, "scripts", file)),
    );
  for (const file of ["candidate-input.mjs", "ci-test-plan.mjs"])
    put(
      "source/dsh-agent-workbench/scripts/" + file,
      readFileSync(join(workbenchSource, "scripts", file)),
    );
  if (publicQuality) {
    for (const file of [
      "verify-candidate-input.mjs",
      "verify-official-input.mjs",
      "check-agent-knowledge.mjs",
    ])
      put(
        "source/dsh-agent-workbench/scripts/" + file,
        readFileSync(join(workbenchSource, "scripts", file)),
      );
    json("source/dsh-agent-workbench/agent-knowledge.json", {
      entries: [],
      paths: ["package.json", "package-lock.json"],
      scripts: [],
    });
  }
  const packages = [
    ["source/official-core", "official-core", coreManager, "pnpm-lock.yaml"],
    [
      "source/dsh-agent-workbench",
      "@cleverc2200/dsh-agent-workbench",
      "npm@11.11.0",
      "package-lock.json",
    ],
    ["candidate/dsh-agent-manage", "dsh-agent-manage", "pnpm@11.17.0", "pnpm-lock.yaml"],
    [
      "candidate/dsh-gea-plugin",
      "@cleverc2200/gea-dsh-prototype",
      "pnpm@11.27.0",
      "pnpm-lock.yaml",
    ],
  ];
  for (const [path, name, packageManager, lock] of packages) {
    json(path + "/package.json", {
      name,
      packageManager,
      type: "module",
      ...(browser && /dsh-agent-manage|dsh-gea-plugin/.test(path)
        ? {
            devDependencies: {
              "@playwright/test": path.endsWith("dsh-agent-manage")
                ? earlyManagePlaywright
                : "1.58.2",
            },
          }
        : {}),
      main: "lib/host.js",
      exports: {
        "./client": path.endsWith("dsh-agent-manage") ? "./client/client.js" : "./lib/client.js",
      },
    });
    put(path + "/cordis.patch.yml", "# fixed patch\n");
    put(path + "/" + lock, "fixed " + name + " lock\n");
    put(path + "/.gitignore", "node_modules/\nlib/\nclient/\napps/web/dist/\nnative/**/*.node\n");
  }
  json("source/official-core/packages/core/test/package.json", {
    name: "@fixture/core",
    main: "lib/index.js",
  });
  if (publicQuality)
    json("source/official-core/vendor/cordis/package.json", {
      name: "@deepseek-ai/cordis",
      types: "lib/types/index.d.ts",
    });
  json("candidate/dsh-gea-plugin/tsconfig.official.json", {
    compilerOptions: {
      paths: {
        "@fixture/core": ["../../official-latest-standard/packages/core/test/lib/index.js"],
      },
    },
  });
  json("source/dsh-agent-workbench/tsconfig.official.json", {
    compilerOptions: {
      paths: {
        "@deepseek-ai/cordis": [
          "../../official-latest-standard/vendor/cordis/lib/types/index.d.ts",
        ],
      },
    },
  });
  json("source/dsh-agent-workbench/business/inventory-apsplan/source/package.json", {
    name: "inventory",
  });
  put(
    "source/dsh-agent-workbench/business/inventory-apsplan/source/package-lock.json",
    "fixed inventory lock",
  );
  if (runtime) {
    put(
      "candidate/dsh-agent-manage/business-resources/inventory-aqkc/skills/inventory-policy/SKILL.md",
      "Only admitted inventory rows may be read.\n",
    );
  }
  const coreHead = commit(coreSource),
    wbHead = commit(wb),
    manageHead = commit(manage);
  git(wb, "remote", "add", "source", "https://github.com/CleverC2200/dsh-agent-workbench.git");
  const registry = [
    {
      head: coreHead,
      nodeMajor: 24,
      lockSha256: hash(readFileSync(join(coreSource, "pnpm-lock.yaml"))),
      packageManager: coreManager,
    },
  ];
  json("candidate/dsh-gea-plugin/scripts/supported-cores.json", registry);
  const fixed = { genui: { files: { "package.json": hash("{}\n") } }, sidebar: {} };
  for (const name of ["dsh-genui", "dsh-better-sidebar"]) {
    const original = "original/" + name;
    json(original + "/package.json", {
      name: name === "dsh-genui" ? "@changfenhuang/dsh-genui" : name,
      version: "0.16.0-company.1",
      packageManager: "pnpm@11.8.0",
      main: "lib/index.js",
      types: "lib/types/index.d.ts",
      exports: { "./client": "./lib/client.js" },
    });
    for (const file of [
      "cordis.patch.yml",
      "SKILL.md",
      "ICON-NAMES.md",
      "THIRD_PARTY_NOTICES.md",
      "assets/genui-icon.svg",
      "locale/en.json",
      "locale/zh.json",
      "icon.svg",
    ])
      put(original + "/" + file, "fixed tracked resource");
    put(original + "/pnpm-lock.yaml", "fixed sidebar lock");
    put(original + "/.gitignore", "lib/\nnode_modules/\n");
    const head = commit(join(root, original));
    const entry = name === "dsh-genui" ? fixed.genui : fixed.sidebar;
    Object.assign(entry, { repository: join(root, original), head });
    if (name === "dsh-better-sidebar")
      Object.assign(entry, {
        lockSha256: hash(readFileSync(join(root, original, "pnpm-lock.yaml"))),
        packageManager: "pnpm@11.8.0",
      });
    mkdirSync(join(root, "quality-upstreams/upstream-reference"), { recursive: true });
    git(
      join(root, "quality-upstreams/upstream-reference"),
      "clone",
      "--origin",
      "source",
      join(root, original),
      join(root, "quality-upstreams/upstream-reference", name),
    );
    if (name === "dsh-better-sidebar")
      git(
        join(root, "quality-upstreams/upstream-reference", name),
        "config",
        "--local",
        "dsh.qualityUpstream",
        "independent-fixed-sidebar",
      );
  }
  json("candidate/dsh-gea-plugin/scripts/quality-upstreams.json", fixed);
  if (publicQuality)
    json("candidate/dsh-gea-plugin/scripts/quality-peer-baseline.json", {
      repositories: [
        { repo: "dsh-agent-workbench", head: wbHead },
        { repo: "dsh-agent-manage", head: manageHead },
        { repo: "dsh-gea-plugin", head: "a".repeat(40) },
      ],
    });
  if (publicQuality) {
    for (const file of [
      "client.js",
      "invariant.js",
      "client-registry.js",
      "client-editor.js",
      "client-locale.js",
      "client-mermaid.js",
      "types/index.d.ts",
      "types/client/service.d.ts",
    ])
      put("quality-upstreams/upstream-reference/dsh-better-sidebar/lib/" + file, "fixed sidebar");
    const sourceManifest = JSON.parse(readFileSync(join(root, "original/dsh-genui/package.json")));
    const genui = {
      "package.json": JSON.stringify(sourceManifest) + "\n",
      "lib/index.js": "fixed genui",
      "lib/client.js": "fixed client",
      "cordis.patch.yml": "fixed patch",
      "SKILL.md": "fixed skill",
      "ICON-NAMES.md": "fixed tracked resource",
      "THIRD_PARTY_NOTICES.md": "fixed tracked resource",
      "assets/genui-icon.svg": "fixed tracked resource",
    };
    fixed.genui.files = {};
    for (const [file, bytes] of Object.entries(genui)) {
      put("quality-upstreams/upstream-assets/genui-0.16.0-company.1/" + file, bytes);
      fixed.genui.files[file] = hash(bytes);
    }
    json("candidate/dsh-gea-plugin/scripts/quality-upstreams.json", fixed);
  }
  const geaHead = commit(gea);
  for (const path of [manage, gea])
    git(
      path,
      "remote",
      "add",
      "source",
      "https://github.com/CleverC2200/" + path.split("/").at(-1) + ".git",
    );
  const candidate = {
    core: coreHead,
    repositories: [
      { repo: "dsh-agent-workbench", path: wb, head: wbHead },
      { repo: "dsh-agent-manage", path: manage, head: manageHead },
      { repo: "dsh-gea-plugin", path: gea, head: geaHead },
    ],
  };
  json("candidate-input.json", candidate);
  json("candidate-group.json", { groupId: "fixture" });
  let plan = { runtime, browser, files: testFiles };
  json("quality-test-plan.json", plan);
  const binding = {
    inputSha256: hash(readFileSync(join(root, "candidate-input.json"))),
    manifest: candidate,
    phase: "quality",
    coreSource,
    runId: "123",
    runAttempt: "1",
    node: process.versions.node,
    platform,
    arch: process.arch,
  };
  const contents = {
    schemaVersion: 1,
    binding,
    files: plan.files,
    selected: plan.files,
    shards: [{ id: "1", files: plan.files }],
    concurrency,
  };
  let executionPlan = { ...contents, planSha256: hash(JSON.stringify(contents)) };
  json("quality-test-execution-plan.json", executionPlan);
  for (const repo of ["dsh-gea-plugin", "dsh-agent-manage"]) {
    put("candidate/" + repo + "/lib/host.js", "fixed " + repo + " output");
    if (publicQuality && repo === "dsh-gea-plugin")
      put("candidate/" + repo + "/lib/client.js", "fixed lib client");
  }
  put("candidate/dsh-agent-manage/client/client.js", "fixed public client");
  put("candidate/dsh-agent-manage/client/client.js.map", "fixed public sourcemap");
  const stages = {
    binding: { inputSha256: binding.inputSha256, plan, executionPlan },
    stages: {
      prepare: { status: "passed" },
      build: { status: "passed" },
      checks: { status: "passed" },
    },
    checks: [],
    artifacts: Object.fromEntries(
      ["dsh-gea-plugin", "dsh-agent-manage"].map((repo) => [
        join(root, "candidate", repo, "lib"),
        { "host.js": hash("fixed " + repo + " output") },
      ]),
    ),
  };
  stages.artifacts[join(manage, "client")] = {
    "client.js": hash("fixed public client"),
    "client.js.map": hash("fixed public sourcemap"),
  };
  json("quality-stages.json", stages);
  git(root, "clone", "--no-hardlinks", coreSource, core);
  git(core, "config", "--local", "dsh.sdkPreparation", "independent-fixed-core");
  git(wb, "worktree", "add", "--detach", join(root, "candidate/dsh-agent-workbench"), wbHead);
  if (!runtime) {
    put("candidate/dsh-agent-workbench/lib/types/host.d.ts", "fixed Workbench declarations");
    stages.artifacts[join(root, "candidate/dsh-agent-workbench/lib")] = {
      "types/host.d.ts": hash("fixed Workbench declarations"),
    };
    json("quality-stages.json", stages);
  }
  put("official-latest-standard/packages/core/test/lib/index.js", "fixed SDK");
  const sdkIdentity = {
    coreCommit: coreHead,
    coreLock: registry[0].lockSha256,
    packageManager: registry[0].packageManager,
    nodeMajor: 24,
    node: process.version,
    platform,
    arch: process.arch,
    builder: hash(readFileSync(join(manage, "scripts/prepare-official-sdk.mjs"))),
  };
  json("official-latest-standard/.git/dsh-sdk-artifacts.json", {
    identity: sdkIdentity,
    artifacts: { "packages/core/test/lib/index.js": hash("fixed SDK") },
  });
  if (publicQuality) {
    put("official-latest-standard/vendor/cordis/lib/types/index.d.ts", "fixed Cordis declaration");
    const sdk = JSON.parse(readFileSync(join(core, ".git/dsh-sdk-artifacts.json")));
    sdk.artifacts["vendor/cordis/lib/types/index.d.ts"] = hash("fixed Cordis declaration");
    json("official-latest-standard/.git/dsh-sdk-artifacts.json", sdk);
  }
  if (runtime) {
    put(
      "candidate/dsh-agent-workbench/lib/business/inventory-aqkc/skills/inventory-policy/SKILL.md",
      "Only admitted inventory rows may be read.\n",
    );
    for (const file of ["host.js", "client.js", "types/host.d.ts", "types/client.d.ts"])
      put("candidate/dsh-agent-workbench/lib/" + file, "fixed Workbench");
    put("official-latest-standard/apps/web/dist/index.html", "fixed Web");
    json("official-latest-standard/.git/dsh-sdk-web.json", {
      artifacts: [{ path: "apps/web/dist/index.html", sha256: hash("fixed Web") }],
    });
    const native = "native/system/packages/" + platform + "-" + process.arch + "/flock.node";
    put("official-latest-standard/" + native, "fixed native");
    json("official-latest-standard/.git/dsh-sdk-flock.json", {
      artifact: { path: native, sha256: hash("fixed native") },
    });
  }
  if (!publicQuality)
    put("quality-upstreams/upstream-assets/genui-0.16.0-company.1/package.json", "{}\n");
  put("quality-upstreams/upstream-reference/dsh-better-sidebar/lib/index.js", "fixed sidebar");
  if (browser) {
    const directories = ["chromium", "headless", "ffmpeg"].map((name) =>
      join(root, ".quality-browser", name),
    );
    const files = {};
    for (const directory of directories) {
      const file = join(directory, "executable");
      put(file.slice(root.length + 1), "fixed browser executable");
      chmodSync(file, 0o755);
      files[file] = hash("fixed browser executable");
    }
    put("system/chrome", "producer Chrome bytes");
    chmodSync(join(root, "system/chrome"), 0o755);
    put("system/resources.pak", "Chrome resources");
    mkdirSync(join(root, "system/empty-locale"));
    chmodSync(join(root, "system"), 0o775);
    chmodSync(join(root, "system/empty-locale"), 0o770);
    json("package-files.json", [
      "/opt/google/chrome",
      "/opt/google/chrome/chrome",
      "/opt/google/chrome/resources.pak",
      "/opt/google/chrome/empty-locale",
    ]);
    json("browser-preparation.json", {
      root: join(root, ".quality-browser"),
      executable: join(directories[0], "executable"),
      directories,
      playwright: "1.58.2",
      lockSha256: hash(readFileSync(join(gea, "pnpm-lock.yaml"))),
      files,
    });
    json("candidate/dsh-gea-plugin/node_modules/@playwright/test/package.json", {
      type: "commonjs",
      version: "1.58.2",
      exports: { ".": { require: "./index.cjs", import: "./index.mjs" }, "./cli": "./cli.js" },
    });
    put(
      "fake-playwright.cjs",
      `const {appendFileSync}=require('node:fs');const chromium={executablePath:()=>${JSON.stringify(join(directories[0], "executable"))},launch:async options=>{if(process.env.FAIL_BROWSER==='1')throw Error('browser unavailable');appendFileSync(${JSON.stringify(join(root, "browser-launches.jsonl"))},JSON.stringify(options)+'\\n');return {version:()=>options.channel?'154.0.8037.97':'downloaded Chromium fixture',close:async()=>{}}}};Object.assign(module.exports,{chromium});`,
    );
  }
  if (browser)
    put(
      "candidate/dsh-gea-plugin/node_modules/@playwright/test/api.cjs",
      readFileSync(join(root, "fake-playwright.cjs")),
    );
  if (browser)
    put(
      "candidate/dsh-gea-plugin/node_modules/@playwright/test/index.cjs",
      "module.exports = require('./api.cjs');",
    );
  if (browser)
    put(
      "candidate/dsh-gea-plugin/node_modules/@playwright/test/index.mjs",
      "import api from './index.cjs';export const chromium=api.chromium;",
    );
  if (browser)
    put("candidate/dsh-gea-plugin/node_modules/@playwright/test/cli.js", playwrightDryRunCli);
  put(
    "browser-process.cjs",
    readFileSync(join(own, "scripts/fixtures/quality-browser-install.cjs")),
  );
  put(
    "install-process.mjs",
    String.raw`
import { spawn, spawnSync } from 'node:child_process';
import { appendFileSync, writeFileSync, existsSync, watch } from 'node:fs';
import { join, basename } from 'node:path';
const [command, encoded] = process.argv.slice(2), args = JSON.parse(encoded);
const root = process.env.FIXTURE_PROCESS_ROOT, cwd = process.cwd();
if(args.includes('install-deps')&&process.env.BROWSER_SCENARIO){await import(join(root,'browser-process.cjs'));if(process.env.BROWSER_SCENARIO==='hang')await new Promise(()=>{});}
const install = args.includes('ci') || args.includes('install');
const trace = event => appendFileSync(join(root,'install-processes.jsonl'),JSON.stringify({event,pid:process.pid,cwd})+'\n');
if ((install || (process.env.INSTALL_SCENARIO==='cancel-path'&&args.includes('root'))) && process.env.PROCESS_INSTALLS === '1') {
  trace('start');
  writeFileSync(join(root,'started-'+basename(cwd)),String(process.pid));
  if (process.env.FIXTURE_ASYNC_INSTALL === '1' && process.env.PAIR_BARRIER === '1' && ['official-latest-standard','dsh-better-sidebar'].includes(basename(cwd))) {
    const other = basename(cwd)==='official-latest-standard'?'dsh-better-sidebar':'official-latest-standard';
    const file=join(root,'started-'+other);
    if (!existsSync(file)) await new Promise((resolve,reject)=>{
      const timer=setTimeout(()=>{watcher.close();reject(Error('fixture pair never started'));},5000);
      const done=()=>{if(existsSync(file)){clearTimeout(timer);watcher.close();resolve();}};
      const watcher=watch(root,done);done();
    });
  }
}
process.env.FIXTURE_INSTALL_CHILD='1';
if ((install || (process.env.INSTALL_SCENARIO==='cancel-path'&&args.includes('root'))) && process.env.INSTALL_SCENARIO && basename(cwd)==='official-latest-standard') {
  process.on('SIGTERM',()=>{});
  const grandchild=spawn(process.execPath,['-e',"const fs=require('node:fs');process.on('SIGTERM',()=>{});fs.writeFileSync(process.env.FIXTURE_PROCESS_ROOT+'/grandchild-ready',String(process.pid));fs.watch(process.env.FIXTURE_PROCESS_ROOT,()=>{if(fs.existsSync(process.env.FIXTURE_PROCESS_ROOT+'/release-grandchild'))fs.writeFileSync(process.env.FIXTURE_PROCESS_ROOT+'/late-write','escaped');});"],{stdio:'inherit'});
  if(process.env.INSTALL_SCENARIO==='leader-exit') {
    const file=join(root,'grandchild-ready');
    if(!existsSync(file))await new Promise((resolve,reject)=>{const timer=setTimeout(()=>{watcher.close();reject(Error('grandchild not ready'))},5000);const done=()=>{if(existsSync(file)){clearTimeout(timer);watcher.close();resolve()}};const watcher=watch(root,done);done()});
    trace('leader-exit-zero');process.exit(0);
  }
  await new Promise(()=>{});
}
if (install && ['cancel','leader-exit'].includes(process.env.INSTALL_SCENARIO) && basename(cwd)==='dsh-better-sidebar') {writeFileSync(join(root,'second-install-ready'),'ready');watch(root,()=>{});await new Promise(()=>{});}
if (install && process.env.INSTALL_SCENARIO==='fail-second' && basename(cwd)==='dsh-better-sidebar') {
  const file=join(root,'grandchild-ready');
  if(!existsSync(file))await new Promise((resolve,reject)=>{const timer=setTimeout(()=>{watcher.close();reject(Error('grandchild not ready'))},5000);const done=()=>{if(existsSync(file)){clearTimeout(timer);watcher.close();resolve()}};const watcher=watch(root,done);done()});
  writeFileSync(join(root,'second-install-ready'),'ready');
  process.stderr.write('controlled second install failure');process.exit(23);
}
const r=spawnSync(command,args,{cwd,encoding:'utf8',env:process.env});
if (install && process.env.PROCESS_INSTALLS === '1') trace('end');
process.stdout.write(r.stdout??'');process.stderr.write(r.stderr??'');process.exitCode=r.status??1;
`,
  );
  const boundary = join(root, "commands.mjs");
  put(
    "commands.mjs",
    `import cp from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import {syncBuiltinESMExports} from 'node:module';
import {readFileSync,writeFileSync,mkdirSync,appendFileSync} from 'node:fs';
import {join,dirname,relative} from 'node:path';
const fixtureTemp=${JSON.stringify(join(root, "build-admission-tmp"))};mkdirSync(fixtureTemp,{recursive:true});os.tmpdir=()=>fixtureTemp;
const statfs=fs.statfsSync;fs.statfsSync=(path,...args)=>{const value=statfs(path,...args);return relative(${JSON.stringify(root)},String(path)).startsWith('..')?value:{...value,bavail:128*1024**3/Number(value.bsize)}};
${browser ? "Object.defineProperty(process,'platform',{value:process.env.FIXTURE_PLATFORM??'linux'});if(process.env.FIXTURE_ARCH)Object.defineProperty(process,'arch',{value:process.env.FIXTURE_ARCH});" : ""}
if(${browser}){for(const [name,key] of [['modules','FIXTURE_MODULES'],['napi','FIXTURE_NAPI']])if(process.env[key]!==undefined)Object.defineProperty(process.versions,name,{value:process.env[key]});const report=process.report.getReport.bind(process.report);process.report.getReport=()=>{const value=report();value.header.glibcVersionRuntime=process.env.FIXTURE_GLIBC??'2.39';return value};const read=fs.readFileSync;fs.readFileSync=(file,...args)=>{if(file==='/etc/os-release'){if(process.env.FIXTURE_OS_RELEASE==='MISSING')throw Object.assign(Error('missing os-release'),{code:'ENOENT'});const value=process.env.FIXTURE_OS_RELEASE??'ID=ubuntu\\nVERSION_ID="24.04"\\nPRETTY_NAME="Ubuntu 24.04.5 LTS"\\n';return args[0]==='utf8'?value:Buffer.from(value)}return read(file,...args)}}
if(process.env.FIXTURE_NODE)Object.defineProperty(process.versions,'node',{value:process.env.FIXTURE_NODE});
const realExec=cp.execFileSync;cp.execFileSync=(command,args,options={})=>{if(${publicQuality}&&command==='corepack'){if(args.includes('--dry-run'))return ${JSON.stringify(["chromium", "headless", "ffmpeg"].map((name) => "Install location: " + join(root, ".quality-browser", name)).join("\n"))};return '11.27.0\\n';}return realExec(command,args,options)};
const realSpawn=cp.spawn;
cp.spawn=(command,args,options={})=>{
 if(${JSON.stringify(pnpmConfigCli)}&&command==='corepack'&&(args.includes('config')||args.includes('root'))&&options.cwd===${JSON.stringify(core)}){
   return realSpawn(process.execPath,[${JSON.stringify(pnpmConfigCli)},...args.slice(1)],{...options,env:{...options.env,NODE_OPTIONS:''}});
 }
 if(['npm','corepack'].includes(command)){
  const child=realSpawn(process.execPath,[${JSON.stringify(join(root, "install-process.mjs"))},command,JSON.stringify(args)],{...options,env:{...options.env,FIXTURE_PROCESS_ROOT:${JSON.stringify(root)},FIXTURE_ASYNC_INSTALL:'1'}});
  if((process.env.MUTATE_AFTER_MANAGERS==='1'||process.env.MUTATE_INSTALL_CONFIG==='1')&&(args.includes('install')||args.includes('ci')))appendFileSync(${JSON.stringify(join(root, "install-created.jsonl"))},JSON.stringify({pid:child.pid,cwd:options.cwd})+'\\n');
  return child;
 }
 return realSpawn(command,args,options);
};
const real=cp.spawnSync;
const realKill=process.kill.bind(process);
if(process.env.FIXTURE_REQUIRE_SUDO==='1')process.kill=(pid,signal)=>{if(pid<0&&signal!==0)throw Object.assign(Error('controlled root-owned group'),{code:'EPERM'});return realKill(pid,signal)};
cp.spawnSync=(command,args,options={})=>{
 if(command==='sudo'){appendFileSync(${JSON.stringify(join(root, "commands.jsonl"))},JSON.stringify({command,args,cwd:options.cwd})+'\\n');try{realKill(Number(args.at(-1)),args[3]);return {status:0,stdout:'',stderr:''}}catch(error){if(error.code!=='ESRCH')throw error;return {status:1,stdout:'',stderr:'No such process'}}}
 if(${publicQuality}&&command===process.execPath&&args[0]?.endsWith('/prepare-official-sdk.mjs')&&args.includes('--with-web')){appendFileSync(${JSON.stringify(join(root, "commands.jsonl"))},JSON.stringify({command:'sdk-consumer',args})+'\\n');return {status:0,stdout:'',stderr:''};}
 if(command==='/opt/google/chrome/chrome')return {status:0,stdout:(process.env.CHROME_VERSION??'Chrome fixture 1')+'\\n',stderr:''};
 if(['npm','corepack'].includes(command)){
  if(args.includes('install-deps')&&process.env.BROWSER_SCENARIO)return real(process.execPath,[${JSON.stringify(join(root, "install-process.mjs"))},command,JSON.stringify(args)],{...options,env:{...options.env,FIXTURE_PROCESS_ROOT:${JSON.stringify(root)}}});
  if(process.env.PROCESS_INSTALLS==='1'&&!process.env.FIXTURE_INSTALL_CHILD&&(args.includes('ci')||args.includes('install')))return real(process.execPath,[${JSON.stringify(join(root, "install-process.mjs"))},command,JSON.stringify(args)],{...options,env:{...options.env,FIXTURE_PROCESS_ROOT:${JSON.stringify(root)}}});
  appendFileSync(${JSON.stringify(join(root, "commands.jsonl"))},JSON.stringify({command,args,cwd:options.cwd})+'\\n');
  if(args.includes('config')&&args.includes('get'))return {status:0,stdout:(args.includes('globalconfig')?JSON.stringify(${JSON.stringify(join(root, "fixture-global-config.yaml"))}):'undefined')+'\\n',stderr:''};
  if(args.includes('root'))return {status:0,stdout:join(options.cwd,'node_modules')+'\\n',stderr:''};
  if(args.includes('--version')){
   let at=options.cwd,definition;
   while(!definition){try{definition=JSON.parse(readFileSync(join(at,'package.json'))).packageManager}catch{}if(!definition){const parent=dirname(at);if(parent===at)throw Error('manager not found');at=parent}}
   if(process.env.MUTATE_AFTER_MANAGERS==='1'&&options.cwd===${JSON.stringify(gea)})mkdirSync(${JSON.stringify(join(root, "official-latest-standard/node_modules"))},{recursive:true});
   if(process.env.MUTATE_INSTALL_CONFIG==='1'&&options.cwd===${JSON.stringify(gea)})writeFileSync(${JSON.stringify(join(root, "candidate/dsh-agent-workbench/.npmrc"))},'prefix=/unexpected-install-target');
   if(process.env.WRONG_MANAGER==='1'&&options.cwd===${JSON.stringify(manage)})return {status:0,stdout:'99.0.0\\n',stderr:''};
   return {status:0,stdout:definition.split('@')[1]+'\\n',stderr:''};
  }
  if(args.includes('install-deps'))return {status:process.env.FAIL_SYSTEM_LIBS==='1'?1:0,stdout:'',stderr:'system libraries unavailable'};
  if(args.includes('ci')||args.includes('install')){
   if(process.env.FAIL_INSTALL==='1')return {status:1,stdout:'',stderr:'controlled install failure'};
   mkdirSync(join(options.cwd,'node_modules'),{recursive:true});writeFileSync(join(options.cwd,'node_modules/fixture'),'independent');writeFileSync(join(options.cwd,'node_modules/.modules.yaml'),'fixture install metadata');
   if(${browser}&&process.env.EARLY_BROWSER_CLOSURE==='1'&&[${JSON.stringify(gea)},${JSON.stringify(manage)}].includes(options.cwd)){
    const packageRoots=Object.fromEntries(['@playwright/test','playwright','playwright-core'].map(name=>[name,join(options.cwd,'node_modules/.pnpm',name.replace('/','+')+'@1.58.2','node_modules',name)]));
    for(const name of ['@playwright/test','playwright','playwright-core']){const target=packageRoots[name];mkdirSync(target,{recursive:true});const metadata={name,type:'commonjs',version:'1.58.2',bin:{[name==='playwright-core'?'playwright-core':'playwright']:'cli.js'},dependencies:name==='@playwright/test'?{playwright:'1.58.2'}:name==='playwright'?{'playwright-core':'1.58.2'}:{},...(name==='playwright'?{optionalDependencies:{fsevents:'2.3.2'}}:{}),...(name==='@playwright/test'?{exports:{'.':{require:'./index.cjs',import:'./index.mjs'},'./package.json':'./package.json','./cli':'./cli.js'}}:{})};writeFileSync(join(target,'package.json'),JSON.stringify(metadata));writeFileSync(join(target,'shipped.txt'),process.env.MUTATE_LATE_BROWSER==='1'&&options.cwd===${JSON.stringify(gea)}?'late changed bytes':'same shipped bytes');writeFileSync(join(target,'cli.js'),"if(process.argv.includes('--dry-run')){"+${JSON.stringify(playwrightDryRunCli)}+"}else{const fs=require('node:fs'),p=require('node:path');if(process.env.BROWSER_SCENARIO)require(process.env.GITHUB_WORKSPACE+'/browser-process.cjs');fs.writeFileSync(p.join(process.env.GITHUB_WORKSPACE,'early-apt-executed'),'actual Node CLI');if(process.env.MUTATE_EARLY_BROWSER==='1')fs.writeFileSync(p.join(__dirname,'shipped.txt'),'during CLI');if(process.env.MUTATE_EARLY_WIRING==='1')fs.writeFileSync(p.join(__dirname,'node_modules/.bin/playwright'),'mutated generated shim');if(process.env.FAIL_EARLY_APT==='1')process.exit(19);}");if(name==='@playwright/test'){writeFileSync(join(target,'index.cjs'),"module.exports = require('./api.cjs');");writeFileSync(join(target,'index.mjs'),"import api from './index.cjs';export const chromium=api.chromium;");writeFileSync(join(target,'api.cjs'),readFileSync(${JSON.stringify(join(root, "fake-playwright.cjs"))}))}}
    fs.mkdirSync(join(options.cwd,'node_modules/@playwright'),{recursive:true});
    for(const [link,target] of [[join(options.cwd,'node_modules/@playwright/test'),packageRoots['@playwright/test']],[join(dirname(dirname(packageRoots['@playwright/test'])),'playwright'),packageRoots.playwright],[join(dirname(packageRoots.playwright),'playwright-core'),packageRoots['playwright-core']]])fs.symlinkSync(relative(dirname(link),target),link);
    for(const name of ['@playwright/test','playwright','playwright-core']){const target=packageRoots[name];fs.mkdirSync(join(target,'lib/node_modules/vendor'),{recursive:true});fs.writeFileSync(join(target,'lib/node_modules/vendor/resource.js'),'shipped vendor bytes');if(name!=='playwright-core'){fs.mkdirSync(join(target,'node_modules/.bin'),{recursive:true});const bin=join(target,'node_modules/.bin',name==='@playwright/test'?'playwright':'playwright-core');fs.writeFileSync(bin,'# generated manager shim for '+options.cwd);fs.chmodSync(bin,0o755)}}
   }else if(${browser}&&options.cwd===${JSON.stringify(gea)}){const target=join(options.cwd,'node_modules/@playwright/test');mkdirSync(target,{recursive:true});writeFileSync(join(target,'package.json'),JSON.stringify({type:'commonjs',version:'1.58.2',exports:{'.':{require:'./index.cjs',import:'./index.mjs'},'./cli':'./cli.js'}}));writeFileSync(join(target,'index.cjs'),"module.exports = require('./api.cjs');");writeFileSync(join(target,'index.mjs'),"import api from './index.cjs';export const chromium=api.chromium;");writeFileSync(join(target,'api.cjs'),readFileSync(${JSON.stringify(join(root, "fake-playwright.cjs"))}));writeFileSync(join(target,'cli.js'),${JSON.stringify(playwrightDryRunCli)})}
   if(process.env.MUTATE_SOURCE==='1')writeFileSync(${JSON.stringify(join(gea, "README.md"))},'source changed during install');
   return {status:0,stdout:'',stderr:''};
  }
  throw Error('unexpected compiler/download command '+args.join(' '));
 }
 return real(command,args,options);
};syncBuiltinESMExports();if(${browser}){const {installChromeCommands}=await import(${JSON.stringify(join(own, "scripts/fixtures/quality-system-chrome-commands.mjs"))});installChromeCommands({root:${JSON.stringify(root)}})}`,
  );
  const env = {
    ...process.env,
    NODE_OPTIONS: "--import=" + boundary,
    GITHUB_WORKSPACE: root,
    GITHUB_RUN_ID: "123",
    GITHUB_RUN_ATTEMPT: "1",
    GITHUB_ACTIONS: "true",
    RUNNER_ENVIRONMENT: "github-hosted",
    RUNNER_OS: "Linux",
    ImageOS: "fixture-os",
    ImageVersion: "fixture-image",
    QUALITY_EXPECTED_SHA: geaHead,
    QUALITY_BASE_SHA: geaHead,
  };
  delete env.CI;
  delete env.NODE_TEST_CONTEXT;
  put(
    "produce.mjs",
    `import {createWorkerBinding} from ${JSON.stringify(join(gea, "scripts/quality-worker-inputs.mjs"))};import {readPreparedWorkbench} from ${JSON.stringify(join(gea, "scripts/quality-workbench.mjs"))};import {readFileSync,writeFileSync} from 'node:fs';const read=f=>JSON.parse(readFileSync(f));if(${runtime})writeFileSync(${JSON.stringify(join(root, "prepared-workbench.json"))},JSON.stringify(await readPreparedWorkbench({source:${JSON.stringify(wb)},prepared:${JSON.stringify(join(root, "candidate/dsh-agent-workbench"))},head:${JSON.stringify(wbHead)},manage:{path:${JSON.stringify(manage)},head:${JSON.stringify(manageHead)}}})));writeFileSync(${JSON.stringify(join(root, "binding.json"))},JSON.stringify(createWorkerBinding({root:${JSON.stringify(root)},executionPlan:read(${JSON.stringify(join(root, "quality-test-execution-plan.json"))}),stages:read(${JSON.stringify(join(root, "quality-stages.json"))})})));`,
  );
  const run = (file, args = [], extra = {}) =>
    spawnSync(process.execPath, [file, ...args], {
      cwd: gea,
      encoding: "utf8",
      env: { ...env, ...extra },
    });
  const quality = (stage, extraArgs = []) =>
    run("scripts/run-quality-ci.mjs", [
      "--stage",
      stage,
      "--input",
      join(root, "candidate-input.json"),
      "--final-group-sha256",
      binding.inputSha256,
      "--final-group-workbench",
      wb,
      "--core-source",
      coreSource,
      "--test-file-concurrency",
      String(concurrency),
      "--test-shards",
      withShards ? "2" : "1",
      ...extraArgs,
    ]);
  if (publicQuality) {
    const selected = quality("plan");
    assert.equal(selected.status, 0, selected.stdout + selected.stderr);
    executionPlan = JSON.parse(selected.stdout);
    json("quality-test-execution-plan.json", executionPlan);

    const selection = run("--input-type=module", [
      "-e",
      `import {selectCiTests} from ${JSON.stringify(join(wb, "scripts/ci-test-plan.mjs"))};import {selectPlatformTests} from ${JSON.stringify(join(gea, "scripts/ci-platform-tests.mjs"))};console.log(JSON.stringify(selectPlatformTests(selectCiTests({repositories:${JSON.stringify(candidate.repositories)},repo:'dsh-gea-plugin',base:${JSON.stringify(geaHead)}}))));`,
    ]);
    assert.equal(selection.status, 0, selection.stderr);
    plan = JSON.parse(selection.stdout);
    json("quality-test-plan.json", plan);
    stages.schemaVersion = 1;
    stages.binding = {
      input: join(root, "candidate-input.json"),
      inputSha256: binding.inputSha256,
      phase: "quality",
      manifest: candidate,
      plan,
      executionPlan,
      coreSource,
    };
    stages.artifacts[join(gea, "lib")] = {
      "client.js": hash("fixed lib client"),
      ...stages.artifacts[join(gea, "lib")],
    };
    json("quality-stages.json", stages);
  }
  const produce = () => {
    if (browser && !existsSync(join(root, "system-chrome-preparation.json"))) {
      const r = run("scripts/quality-system-chrome.mjs", ["prepare", "--root", root]);
      if (r.status !== 0) return r;
    }
    return run(join(root, "produce.mjs"));
  };
  const exportBundle = () =>
    run("scripts/quality-prepared-inputs.mjs", [
      "export",
      "--root",
      root,
      "--binding",
      join(root, "binding.json"),
      "--manifest",
      join(root, "transport.json"),
      "--bundle",
      join(root, "transport.tar"),
    ]);
  const clear = () => {
    for (const name of [
      "official-latest-standard",
      "quality-upstreams",
      "prepared-workbench-assets",
      ".quality-browser",
      ".quality-system-chrome",
      "system-chrome-preparation.json",
    ])
      rmSync(join(root, name), { recursive: true, force: true });
    git(wb, "worktree", "remove", "--force", join(root, "candidate/dsh-agent-workbench"));
    for (const name of ["dsh-agent-manage", "dsh-gea-plugin"])
      rmSync(join(root, "candidate", name, "lib"), { recursive: true });
    rmSync(join(manage, "client"), { recursive: true, force: true });
    rmSync(join(gea, "node_modules"), { recursive: true, force: true });
    for (const name of [
      "candidate-input.json",
      "candidate-group.json",
      "quality-stages.json",
      "quality-test-plan.json",
      "quality-test-execution-plan.json",
    ])
      rmSync(join(root, name));
    rmSync(join(root, "commands.jsonl"), { force: true });
  };
  const receive = (extra = {}) =>
    run(
      "scripts/quality-worker-inputs.mjs",
      [
        "--root",
        root,
        "--binding",
        join(root, "binding.json"),
        "--manifest",
        join(root, "transport.json"),
        "--bundle",
        join(root, "transport.tar"),
        "--manifest-sha256",
        hash(readFileSync(join(root, "transport.json"))),
      ],
      extra,
    );
  const receiveAsync = (extra = {}, earlyArgs, extraArgs = []) => {
    const child = spawn(
      process.execPath,
      [
        "scripts/quality-worker-inputs.mjs",
        ...(earlyArgs ?? [
          "--root",
          root,
          "--binding",
          join(root, "binding.json"),
          "--manifest",
          join(root, "transport.json"),
          "--bundle",
          join(root, "transport.tar"),
          "--manifest-sha256",
          hash(readFileSync(join(root, "transport.json"))),
        ]),
        ...extraArgs,
      ],
      { cwd: gea, env: { ...env, ...extra }, detached: true, stdio: ["ignore", "pipe", "pipe"] },
    );
    let stdout = "",
      stderr = "";
    child.stdout.on("data", (x) => (stdout += x));
    child.stderr.on("data", (x) => (stderr += x));
    const closed = new Promise((resolve, reject) => {
      child.once("error", reject);
      child.once("close", (code, signal) => resolve({ code, signal, stdout, stderr }));
    });
    return { child, closed };
  };
  return {
    root,
    gea,
    manage,
    wb,
    coreSource,
    put,
    json,
    git,
    commit,
    produce,
    exportBundle,
    clear,
    receive,
    receiveAsync,
    earlyReceiveAsync: (apiBase, extra = {}, extraArgs = []) =>
      receiveAsync(
        {
          GITHUB_REPOSITORY: "CleverC2200/dsh-gea-plugin",
          GITHUB_API_URL: apiBase,
          PATH: join(root, "bin") + ":" + process.env.PATH,
          ...extra,
        },
        [
          "--root",
          root,
          "--early-control",
          join(root, "early.json"),
          "--early-sha256",
          hash(readFileSync(join(root, "early.json"))),
        ],
        extraArgs,
      ),
    run,
    quality,
    bindingEnvironment: Object.fromEntries(
      ["GITHUB_WORKSPACE", "GITHUB_RUN_ID", "GITHUB_RUN_ATTEMPT", "ImageOS", "ImageVersion"].map(
        (key) => [key, env[key]],
      ),
    ),
    read: (f) => JSON.parse(readFileSync(join(root, f))),
    commands: () =>
      readFileSync(join(root, "commands.jsonl"), "utf8").trim().split("\n").map(JSON.parse),
  };
}

async function deadline(
  promise,
  message = "worker did not close after install failure",
  timeoutMs = 5000,
) {
  let timer;
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(Error(message)), timeoutMs);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}
function cleanupInstallFixture(f, child) {
  const file = join(f.root, "install-processes.jsonl");
  const events = existsSync(file)
    ? readFileSync(file, "utf8").trim().split("\n").filter(Boolean).map(JSON.parse)
    : [];
  const browserPids = ["browser-leader-ready", "browser-grandchild-ready"]
    .filter((name) => existsSync(join(f.root, name)))
    .map((name) => Number(readFileSync(join(f.root, name), "utf8")));
  for (const pid of [
    child.pid,
    ...events.filter((e) => e.event === "start").map((e) => e.pid),
    ...browserPids,
  ]) {
    try {
      process.kill(-pid, "SIGKILL");
    } catch (e) {
      if (e.code !== "ESRCH") throw e;
    }
    if (browserPids.includes(pid)) {
      try {
        process.kill(pid, "SIGKILL");
      } catch (e) {
        if (e.code !== "ESRCH") throw e;
      }
    }
  }
}
function fileReady(file, timeoutMs = 5000, signal) {
  return new Promise((resolve, reject) => {
    let timer, watcher;
    const finish = (error) => {
      clearTimeout(timer);
      watcher?.close();
      signal?.removeEventListener("abort", onAbort);
      if (error) reject(error);
      else resolve();
    };
    const onAbort = () => finish(signal.reason);
    if (signal?.aborted) return onAbort();
    timer = setTimeout(
      () => finish(Error("fixture process did not become ready: " + file)),
      timeoutMs,
    );
    const check = () => {
      if (existsSync(file)) finish();
    };
    watcher = watch(dirname(file), check);
    watcher.on("error", finish);
    signal?.addEventListener("abort", onAbort, { once: true });
    check();
  });
}

export {
  own,
  hash,
  fixture,
  workbenchSource,
  manageSource,
  deadline,
  cleanupInstallFixture,
  fileReady,
};
