import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Context } from "@deepseek-ai/cordis";
import { SkillRegistry } from "@deepseek-ai/dsh-skill";
import { BusinessResources } from "dsh-agent-manage/business-resources";
import { mountAgedInventoryAgent } from "../src/host/aged-inventory-agent.ts";
import { assertBusinessResourceAvailable, sessionConsumer } from "../src/host/business-identity.ts";

test("aged inventory opens a chat preset with its packaged persona and all eight callable skills", async (t) => {
  const home = await mkdtemp(join(tmpdir(), "aged-inventory-preset-"));
  const core = new Context();
  const skills = new SkillRegistry(core);
  const presets = new Map();
  const releases = [];
  const agentResources = new BusinessResources(
    {
      skills,
      agentPresets: {
        readDocument: async () => ({ content: '- name: "@deepseek-ai/dsh-persona"\n' }),
        register: async (entry) => {
          presets.set(entry.id, entry);
          return async () => presets.delete(entry.id);
        },
        resolve: async (id) => ({ id }),
      },
    },
    join(home, "selected.json"),
  );
  t.after(async () => {
    for (const release of releases.reverse()) await release();
    await agentResources.dispose();
    await core.fiber.dispose();
    await rm(home, { recursive: true, force: true });
  });
  const ctx = {
    agentResources,
    effect: (setup) => releases.push(setup()),
    agents: { get: () => ({ session: {} }) },
    sessionProjections: { stateOf: () => "aged-inventory" },
  };
  const contract = await mountAgedInventoryAgent(ctx);
  const expectedSkills = [
    "analysis",
    "base",
    "filter",
    "management",
    "product",
    "report",
    "sales",
    "warehouse",
  ].map((name) => "aged-inventory-" + name);
  assert.equal(contract.id, "aged-inventory");
  assert.equal(contract.view, undefined);
  assert.equal(contract.maxEffect, "view");
  assert.equal(sessionConsumer(ctx, { config: {} }, "aged-session"), "aged-inventory");
  assert.equal(agentResources.cubeSource("aged-inventory"), undefined);
  await assertBusinessResourceAvailable(ctx, "aged-inventory");

  const preset = presets.get("aged-inventory");
  const prompt = await readFile(
    new URL(
      "business-resources/aged-inventory/prompt.md",
      import.meta.resolve("dsh-agent-manage/package.json"),
    ),
    "utf8",
  );
  assert.equal(preset.name, "大日期库存 Agent");
  assert.ok(
    preset.plugins
      .find(({ name }) => name === "@deepseek-ai/dsh-persona")
      .config.prefix.endsWith(prompt),
  );
  const selection = preset.plugins.find(({ id }) => id === "user-agent-skills").config.skills;
  assert.deepEqual(selection.map(({ name }) => name).sort(), expectedSkills);
  for (const selected of selection) {
    assert.equal(selected.enabled, true);
    const skill = await skills.get(selected.name, { cwd: home });
    assert.equal(skill.invocation.modelInvocable, true);
    assert.ok(skill.content.trim());
  }
  await releases[0]();
  await assert.rejects(assertBusinessResourceAvailable(ctx, "aged-inventory"), {
    code: "GEA_AGENT_RESOURCE_MISSING",
  });
});
