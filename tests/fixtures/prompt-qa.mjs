import { selectBusinessResource, fixtureRequest, readPluginAgent } from "./business-session.mjs";
import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { parseDocument } from "yaml";
import { readSession, readToolResults, until } from "../profile.mjs";
import { catalogSceneProfile, qaFixtureSkillNames } from "./catalog-scene.mjs";

export const out = new URL("../../.runtime/prompt-qa-regression/", import.meta.url);
await mkdir(out, { recursive: true });
export const input = (count = 2) => ({
  schema_version: 1,
  data_mode: "mock",
  snapshot_at: "2026-09-25T12:00:00+08:00",
  base_month: "2026-09",
  target_month: "2026-10",
  prior_base_month: "2025-09",
  prior_target_month: "2025-10",
  period_mapping_confirmation: "fixture-only",
  candidate_policy_confirmation: "fixture-only",
  records: Array.from({ length: count }, (_, i) => ({
    customer_id: "mock-c",
    sku_id: "mock-s-" + i,
    unit: "件",
    source_ref: "user-provided-fixture",
    eligible: true,
    product_kind: "regular",
    seasonal: false,
    quality_issues: [],
    base_plan_qty: "1000",
    base_actual_to_cutoff_qty: "800",
    prior_base_actual_qty: "800",
    prior_target_actual_qty: "1200",
    target_yoy_growth: "0.1",
    target_mom_growth: "0.2",
  })),
});
export const action = (name, args) => ({ name, args });
const decode = readToolResults;
export const resultObject = (e) => {
  try {
    return JSON.parse(e.text);
  } catch {
    return undefined;
  }
};

export async function promptQaFixture(t, report) {
  const findings = [];
  const observations = [];
  const app = await catalogSceneProfile(
    t,
    {
      config: (base) => ({
        geaEnvironments: { production: base + "/production", test: base + "/test" },
        analysis: {
          mode: "model",
          baseUrl: base + "/v1",
          model: "fixture",
          apiKeyEnv: "GEA_QA_MODEL_KEY",
          agentCode: "sales_forecast",
          contextWindow: 32768,
          maxTokens: 2048,
        },
      }),
      env: { GEA_QA_MODEL_KEY: "fixture-only" },
    },
    "promptQa",
  );
  const fixtureSkills = qaFixtureSkillNames.map((name) => ({
    kind: "personal",
    name,
    description: "local regression fixture",
    content: "Explicit domain rule fixture.",
    enabled: true,
  }));
  async function directoryAction(action, body) {
    const result = await fixtureRequest(
      app,
      "/api/agent-manage/agents/skills/directory/" + action,
      body,
    );
    assert.equal(result.ok, true, JSON.stringify(result));
    return result.value;
  }
  async function writeFixtureSkill(skill) {
    const target = { id: "gea-readonly", name: skill.name };
    const view = await directoryAction("open", target);
    const path = view.entry === "." ? "SKILL.md" : view.entry + "/SKILL.md";
    const file = await directoryAction("read", { ...target, path });
    const frontmatter = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(file.data);
    assert.ok(frontmatter, skill.name);
    const metadata = parseDocument(frontmatter[1]);
    assert.equal(metadata.get("name"), skill.name);
    metadata.set("description", skill.description);
    const written = await directoryAction("write", {
      ...target,
      revision: view.revision,
      path,
      fileVersion: file.fileVersion,
      encoding: "utf8",
      data: "---\n" + metadata.toString() + "---\n" + skill.content,
    });
    await directoryAction("apply", { ...target, revision: written.revision });
  }
  async function saveFixtureSkills() {
    const current = await readPluginAgent(app, "gea-readonly");
    const saved = await fixtureRequest(app, "/api/agent-manage/agents/plugin/skills", {
      id: "gea-readonly",
      skills: fixtureSkills.map((skill) => ({
        ...(current.skills.find((row) => row.name === skill.name) ?? skill),
        enabled: skill.enabled,
      })),
    });
    assert.equal(saved.ok, true, JSON.stringify(saved));
    for (const skill of fixtureSkills) await writeFixtureSkill(skill);
  }
  async function updateFixtureSkill(name, changes) {
    const skill = fixtureSkills.find((skill) => skill.name === name);
    assert.ok(skill);
    Object.assign(skill, changes);
    if (changes.content !== undefined || changes.description !== undefined)
      await writeFixtureSkill(skill);
    if (changes.enabled !== undefined) {
      const current = await readPluginAgent(app, "gea-readonly");
      const saved = await fixtureRequest(app, "/api/agent-manage/agents/plugin/skills", {
        id: "gea-readonly",
        skills: current.skills.map((row) =>
          row.name === name ? { ...row, enabled: skill.enabled } : row,
        ),
      });
      assert.equal(saved.ok, true, JSON.stringify(saved));
    }
  }
  await saveFixtureSkills();
  let script = [],
    captured = [];
  app.route(async (req, res) => {
    if (req.url.pathname !== "/v1/chat/completions") return false;
    const body = JSON.parse(req.body);
    captured.push(body);
    const step = script.shift();
    await step?.before?.(body);
    res.setHeader("Content-Type", "text/event-stream");
    const delta = step
      ? {
          tool_calls: [
            {
              index: 0,
              id: "qa-" + randomUUID(),
              type: "function",
              function: {
                name: step.name,
                arguments: JSON.stringify(
                  typeof step.args === "function" ? step.args(body) : step.args,
                ),
              },
            },
          ],
        }
      : { content: "已完成本地测试步骤。" };
    res.end(
      "data: " +
        JSON.stringify({
          choices: [{ index: 0, delta, finish_reason: step ? "tool_calls" : "stop" }],
        }) +
        "\n\ndata: [DONE]\n\n",
    );
    return true;
  });
  await app.login();
  async function create() {
    await selectBusinessResource(app, "gea-readonly");
    const made = await app.remote("session/create", {
      cwd: app.runtime + "/workspace",
      agentPreset: "gea-readonly",
    });
    assert.equal(made.ok, true, JSON.stringify(made));
    const id = made.value.sessionId;
    await app.remote("session/selectModel", {
      sessionId: id,
      provider: "gea-analysis",
      model: "fixture",
    });
    return id;
  }
  async function run(id, steps, label) {
    script = [...steps];
    captured = [];
    const prior = await readSession(app.runtime, id);
    const before = prior.filter((e) => e.type === "turn/end").length;
    const sent = await app.remote("session/prompt", {
      requestId: randomUUID(),
      sessionId: id,
      mode: "queue",
      content: [{ type: "text", text: label }],
    });
    assert.equal(sent.ok, true, JSON.stringify(sent));
    const rows = await until(
      () => readSession(app.runtime, id),
      (r) => r.filter((e) => e.type === "turn/end").length > before,
      25000,
    );
    const fresh = rows.slice(prior.length);
    return { rows: fresh, tools: decode(fresh), requests: [...captured] };
  }
  async function check(name, fn) {
    await t.test(name, async () => {
      try {
        const detail = await fn();
        observations.push({ name, status: "pass", detail });
      } catch (error) {
        findings.push({ name, status: "fail", message: error.message });
        throw error;
      }
    });
  }
  t.after(async () => {
    await writeFile(
      new URL(report, out),
      JSON.stringify({ kind: "regression", findings, observations }, null, 2),
    );
  });

  return { app, create, run, check, updateFixtureSkill };
}
