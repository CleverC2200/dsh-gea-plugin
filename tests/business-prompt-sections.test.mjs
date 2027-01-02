import test from "node:test";
import assert from "node:assert/strict";
import { build } from "esbuild";
import { createRequire } from "node:module";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { readSupportedCore } from "../scripts/supported-cores.mjs";
const built = await build({
  stdin: {
    contents:
      "export {Business} from './src/host/business.ts'; export {mountBusinessPrompts} from './src/host/prompt-runtime.ts'",
    resolveDir: process.cwd(),
  },
  bundle: true,
  write: false,
  platform: "node",
  format: "cjs",
  packages: "external",
});
const module = { exports: {} };
new Function("require", "module", "exports", built.outputFiles[0].text)(
  createRequire(import.meta.url),
  module,
  module.exports,
);

test("business section policy preserves native UI protocol and leaves ordinary coding sections untouched", async (t) => {
  const runtimeDir = await mkdtemp(join(tmpdir(), "business-sections-"));
  t.after(() => rm(runtimeDir, { recursive: true, force: true }));
  const business = new module.exports.Business({
    geaBaseUrl: "https://gea.example.test",
    analysisAgentCode: "sales_forecast",
    runtimeDir,
    requestTimeoutMs: 1000,
  });
  t.after(() => business.dispose());
  let preset = "gea-readonly";
  const hooks = new Map();
  const agent = {
    id: "fixture-session",
    session: { snapshotEvents: () => [] },
    ctx: { effect: (f) => f(), tools: { restrict: () => () => {} } },
  };
  const ctx = {
    effect: (f) => f(),
    tools: {
      register: () => () => {},
      guard: () => () => {},
      getAll: () => [],
      getRegistration: () => undefined,
    },
    agents: { get: () => agent, list: () => [agent] },
    agentPresets: { presetForSession: () => preset },
    sessionProjections: { stateOf: () => preset },
    on: (name, fn) => {
      hooks.set(name, fn);
      return () => {};
    },
    inject: (_names, fn) => {
      fn(ctx);
      return () => {};
    },
  };
  const dispose = module.exports.mountBusinessPrompts(
    ctx,
    business,
    { readModules: () => [] },
    new Map(),
  );
  t.after(dispose);
  const core = resolve("../../official-latest-standard");
  await readSupportedCore(core);
  const nativeSections = [];
  const nativeLifetimes = [];
  const { apply } = await import(
    pathToFileURL(join(core, "packages/deliverables/deliverable-file-references/lib/index.js"))
  );
  apply({
    connection: { fetch: { register: () => () => {} } },
    effect: (fn) => nativeLifetimes.push(fn()),
    systemPrompt: {
      getSectionOrder: () => 0,
      section: (section) => nativeSections.push(section),
    },
  });
  t.after(async () => {
    for (const dispose of nativeLifetimes.reverse()) await dispose?.();
  });
  const nativeFiles = nativeSections.find(
    (section) => section.name === "ui:deliverable-file-references",
  );
  assert.ok(nativeFiles, "the admitted Core must register its native file protocol");
  const sections = [
    {
      name: "app:web-surface",
      text: "Host GUI orientation and no replacement servers",
    },
    { name: "genui:fence", text: "vendor coding presentation policy" },
    { name: "kept-native-section", text: "native section survives" },
    nativeFiles,
    {
      name: "gea:independent-extension",
      text: "independent GEA source remains authoritative",
    },
  ];
  const assembly = { sections, contexts: [], tools: [], variables: {} };
  const assemble = () =>
    hooks.get("system-prompt/assemble")(assembly, { agent }, async () => assembly);
  const businessView = await assemble();
  assert.equal(
    businessView.sections.some((section) => section.name === "app:web-surface"),
    true,
  );
  const ui = businessView.sections.find((section) => section.name === "genui:fence").text;
  assert.equal(ui, "vendor coding presentation policy");
  assert.deepEqual(businessView.sections, sections);
  assert.equal(
    businessView.sections.find((section) => section.name === "kept-native-section").text,
    "native section survives",
  );
  assert.equal(
    assembly.sections[1].text,
    "vendor coding presentation policy",
    "the source assembly was not rewritten",
  );
  const files = businessView.sections.find(
    (section) => section.name === "ui:deliverable-file-references",
  ).text;
  assert.equal(files, nativeFiles.text, "GEA must preserve Core's file-reference protocol");
  assert.match(
    files,
    /!\[Description\]\(<\/absolute\/path\/to\/image.png>\).*\[Description\]\(<\/absolute\/path\/to\/image.png>\)/,
  );
  assert.match(
    files,
    /every mention of an existing file.*repeats and tables.*to its absolute path/,
  );
  assert.match(files, /#L24.*#L24-L30/);
  assert.match(files, /image supports an explanation or comparison/);
  assert.match(files, /present to publish complete deliverables.*separate access/);
  assert.match(
    files,
    /Do not call present just to list edited source files.*run commands to check whether a diff view/,
  );
  assert.equal(assembly.sections[3].text, nativeFiles.text);
  for (const module of ["customer", "orderfulfillment", "orderworkbench"]) {
    preset = "gea-html-inventory-" + module;
    const pageView = await assemble();
    assert.deepEqual(pageView.sections.slice(0, sections.length), sections);
    assert.equal(pageView.sections.at(-1).name, "module-answer-evidence");
    assert.deepEqual(pageView.tools, assembly.tools);
    assert.equal(assembly.sections, sections);
  }
  preset = "standard";
  const ordinary = await assemble();
  assert.deepEqual(ordinary.sections, sections);
  for (const [index, section] of sections.entries())
    assert.equal(ordinary.sections[index], section);
  assert.deepEqual(ordinary.tools, assembly.tools);
  assert.equal(ordinary.contexts, assembly.contexts);
  assert.equal(ordinary.variables, assembly.variables);
  assert.equal(assembly.sections, sections, "GEA does not mutate the original Core assembly");
});
