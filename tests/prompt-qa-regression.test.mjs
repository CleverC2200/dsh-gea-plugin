import test from "./fixtures/source-test.mjs";
import assert from "node:assert/strict";
import { promptQaFixture, action, input, resultObject, out } from "./fixtures/prompt-qa.mjs";
import { readFile, writeFile } from "node:fs/promises";
import { assertCatalogScene } from "./fixtures/catalog-scene.mjs";

const nativeConstraints = JSON.parse(
  await readFile(
    new URL("./fixtures/native-business-tool-constraints.json", import.meta.url),
    "utf8",
  ),
);
const fixedNativeTools = [
  "forecast_compute",
  "gea_capabilities",
  "gea_evidence_read",
  "gea_sales_plan_read",
  "mcp__gea-gateway__inspect_cube_model",
  "mcp__gea-gateway__query_business_data",
  "render_ui",
  "skill",
  "skill_reference_read",
  "validate_dsh_ui",
];
function schemaConstraints(value) {
  if (Array.isArray(value)) return value.map(schemaConstraints);
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.entries(value)
      .filter(([key]) => key !== "description")
      .map(([key, item]) => [key, schemaConstraints(item)]),
  );
}
test("independent acceptance, no production writes", { timeout: 150000 }, async (t) => {
  const { app, create, run, check, updateFixtureSkill } = await promptQaFixture(t, "results.json");
  await check(
    "fixed native 10-tool prompt with four fixture forecast Skills preserves constraints and reports actual length",
    async () => {
      const r = await run(await create(), [], "本月提报情况");
      const b = r.requests[0];
      const system = b.messages
        .filter((m) => m.role === "system")
        .map((m) => m.content)
        .join("\n");
      const catalog = b.messages
        .filter(
          (message) =>
            message.role === "user" && String(message.content).includes("<available_skills>"),
        )
        .map((message) => message.content)
        .join("\n");
      const total = system.length + catalog.length + JSON.stringify(b.tools).length;
      assert.match(catalog, /sinian-demand-dialogue/);
      assert.match(catalog, /sinian-forecast-review/);
      assertCatalogScene(app, b, r.rows);
      const businessSchemas = fixedNativeTools.map((name) => {
        const matches = b.tools.filter((tool) => tool.function.name === name);
        assert.equal(matches.length, 1, `frozen business schema must be unique: ${name}`);
        return matches[0];
      });
      assert.deepEqual(
        schemaConstraints(businessSchemas),
        nativeConstraints,
        "display compression must preserve every original field, required/enums/ranges/union constraint",
      );
      return {
        system: system.length,
        nativeCatalog: catalog.length,
        tools: JSON.stringify(b.tools).length,
        total,
        names: b.tools.map((t) => t.function.name),
      };
    },
  );
  await check(
    "invalid tool schema cannot change configured tools or introduce a turn budget",
    async () => {
      const r = await run(
        await create(),
        [
          action("gea_evidence_read", {
            evidenceId: 12,
          }),
          action("gea_capabilities", {}),
        ],
        "尝试一个无效能力组合后检查状态",
      );
      assert.equal(r.tools[0].isError, true);
      const state = resultObject(r.tools[1]);
      await writeFile(
        new URL("failed-capability-state.json", out),
        JSON.stringify(
          {
            firstError: r.tools[0].text,
            modulesAreConfiguredNotAuthorized: state.modulesAreConfiguredNotAuthorized,
            callLimit: state.callLimit,
            secondRequestTools: r.requests[1].tools.map((t) => t.function.name),
            afterInspectionTools: r.requests[2].tools.map((t) => t.function.name),
          },
          null,
          2,
        ),
      );
      assert.ok(
        state.modulesAreConfiguredNotAuthorized === true && state.callLimit === undefined,
        `failed call changed budget=${state.callLimit}`,
      );
    },
  );
  await check("capability inspection exposes no turn allowance", async () => {
    const id = await create();
    const a = await run(id, [action("gea_capabilities", {})], "本轮是复杂任务");
    assert.equal(resultObject(a.tools[0]).callLimit, undefined);
    const b = await run(id, [action("gea_capabilities", {})], "新一轮简单查询");
    assert.equal(resultObject(b.tools[0]).callLimit, undefined);
    return { callLimitDeclared: false };
  });
  await check(
    "native Skill instructions retain their Session revision and new Sessions read the updated Agent",
    async () => {
      const changed = action("skill", { name: "sinian-demand-dialogue" });
      changed.before = async () => {
        await updateFixtureSkill("sinian-demand-dialogue", {
          description: "changed fixture",
          content: "Updated original domain rule fixture.",
        });
      };
      const r = await run(
        await create(),
        [
          action("skill", { name: "sinian-demand-dialogue" }),
          action("skill", { name: "sinian-demand-dialogue" }),
          changed,
        ],
        "核对原生业务规则",
      );
      assert.ok(
        r.tools.every((tool) => !tool.isError),
        JSON.stringify(r.tools),
      );
      assert.match(r.tools[0].text, /<skill_content/);
      assert.match(r.tools[0].text, /Explicit domain rule fixture/);
      assert.match(
        JSON.stringify(r.requests[1].messages.filter((message) => message.role === "tool")),
        /Explicit domain rule fixture/,
      );
      assert.match(
        r.tools[1].text,
        /Explicit domain rule fixture/,
        "the current native contract returns the full validated body again",
      );
      assert.match(
        r.tools[2].text,
        /Explicit domain rule fixture/,
        "an existing Session retains its Skill revision",
      );
      const other = await run(
        await create(),
        [action("skill", { name: "sinian-demand-dialogue" })],
        "另一会话按当前原资源读取",
      );
      assert.match(other.tools[0].text, /Updated original domain rule fixture/);
      assert.equal(other.tools[0].isError, false);
    },
  );
  await check(
    "explicit null growth should mark only that row partial, not the valid row in the same forecast batch",
    async () => {
      const data = input();
      data.records[0].target_mom_growth = null;
      const r = await run(
        await create(),
        [action("gea_capabilities", {}), action("forecast_compute", data)],
        "两行输入，一行增长规划缺失，继续计算另一行",
      );
      await writeFile(
        new URL("null-growth-result.json", out),
        JSON.stringify({ isError: r.tools[1].isError, text: r.tools[1].text }, null, 2),
      );
      assert.equal(r.tools[1].isError, false, r.tools[1].text);
      const result = resultObject(r.tools[1]);
      assert.equal(result.coverage.calculated, 1);
      assert.equal(result.coverage.partial, 1);
    },
  );
  await check("omitted growth control preserves the independent valid row", async () => {
    const data = input();
    delete data.records[0].target_mom_growth;
    const r = await run(
      await create(),
      [action("gea_capabilities", {}), action("forecast_compute", data)],
      "缺失规划字段省略，其余一行继续",
    );
    const result = resultObject(r.tools[1]);
    assert.equal(r.tools[1].isError, false, r.tools[1].text);
    assert.equal(result.coverage.calculated, 1);
    assert.equal(result.coverage.partial, 1);
    return result.coverage;
  });
  await check(
    "a same-user follow-up can read the rest of an already computed large provided draft without recalculation",
    async () => {
      const id = await create();
      const supplied = input(24);
      supplied.data_mode = "provided";
      const r = await run(
        id,
        [action("gea_capabilities", {}), action("forecast_compute", supplied)],
        "按我提供的以下输入计算24行：" + JSON.stringify(supplied),
      );
      const projected = resultObject(r.tools[1]);
      assert.equal(projected.projection, "partial");
      assert.ok(projected.evidenceId);
      const next = await run(
        id,
        [
          action("gea_evidence_read", {
            evidenceId: projected.evidenceId,
            offset: 0,
            limit: 1000,
          }),
        ],
        "只补充展示刚才结果的明细，不重新计算",
      );
      await writeFile(
        new URL("followup-evidence.json", out),
        JSON.stringify(
          {
            evidenceId: projected.evidenceId,
            firstProjection: projected.projection,
            dataMode: "provided",
            nextError: next.tools[0].text,
            isError: next.tools[0].isError,
          },
          null,
          2,
        ),
      );
      assert.equal(next.tools[0].isError, false, next.tools[0].text);
    },
  );
  await check(
    "model-only provided and live inputs never gain a cross-turn source grant",
    async () => {
      for (const mode of ["provided", "live"]) {
        const id = await create();
        const data = input(24);
        data.data_mode = mode;
        const first = await run(
          id,
          [action("gea_capabilities", {}), action("forecast_compute", data)],
          mode === "live"
            ? "以下是 live 输入：" + JSON.stringify(data)
            : "执行计算，未提供任何输入正文",
        );
        const evidenceId = resultObject(first.tools[1]).evidenceId;
        const next = await run(id, [action("gea_evidence_read", { evidenceId })], "读取上轮结果");
        assert.equal(next.tools[0].isError, true);
        assert.match(next.tools[0].text, /GEA_EVIDENCE_STALE/);
      }
    },
  );
  await check("null quantities and eligibility block only their own row", async () => {
    const data = input(3);
    data.records[0].base_plan_qty = null;
    data.records[1].eligible = null;
    const r = await run(
      await create(),
      [action("gea_capabilities", {}), action("forecast_compute", data)],
      "检查缺失行与正常行",
    );
    assert.equal(r.tools[1].isError, false, r.tools[1].text);
    assert.equal(resultObject(r.tools[1]).coverage.blocked, 2);
    assert.equal(resultObject(r.tools[1]).coverage.calculated, 1);
  });
  await check(
    "failed budget changes preserve the selected resource capabilities across restart",
    async () => {
      const id = await create();
      const r = await run(
        id,
        [
          action("gea_capabilities", {}),
          action("gea_evidence_read", {
            evidenceId: 12,
          }),
          action("gea_capabilities", {}),
        ],
        "检查已有能力的失败升级",
      );
      assert.equal(r.tools[1].isError, true);
      assert.equal(resultObject(r.tools[2]).modulesAreConfiguredNotAuthorized, true);
      assert.deepEqual(
        r.requests.at(-1).tools.map((tool) => tool.function.name),
        r.requests[0].tools.map((tool) => tool.function.name),
        "a rejected budget change does not change configured tools",
      );
      assert.equal(resultObject(r.tools[2]).callLimit, undefined);
      assert.equal(
        r.requests.at(-1).tools.some((t) => t.function.name === "render_ui"),
        r.requests[0].tools.some((t) => t.function.name === "render_ui"),
      );
      await app.stop();
      await app.start();
      await app.login();
      const restored = await run(id, [], "重启后检查失败加载没有恢复");
      const names = restored.requests[0].tools.map((t) => t.function.name);
      assert.ok(names.includes("forecast_compute"));
      assert.equal(
        names.includes("render_ui"),
        r.requests[0].tools.some((t) => t.function.name === "render_ui"),
        "restart restores the configured resource tools, never the rejected change",
      );
    },
  );
});
