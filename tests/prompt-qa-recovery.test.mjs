import test from "./fixtures/source-test.mjs";
import assert from "node:assert/strict";
import { promptQaFixture, action, input, resultObject, out } from "./fixtures/prompt-qa.mjs";
import { writeFile } from "node:fs/promises";

test(
  "prompt evidence, rendering and revocation survive isolated restarts",
  { timeout: 150000 },
  async (t) => {
    const { app, create, run, check, updateFixtureSkill } = await promptQaFixture(
      t,
      "recovery-results.json",
    );
    await check(
      "provided computations restore after restart but never cross sessions",
      async () => {
        const id = await create(),
          data = input(24);
        data.data_mode = "provided";
        const r = await run(
          id,
          [action("gea_capabilities", {}), action("forecast_compute", data)],
          "输入：\n" + JSON.stringify(data, null, 2),
        );
        const evidenceId = resultObject(r.tools[1]).evidenceId;
        await app.stop();
        await app.start();
        await app.login();
        const next = await run(
          id,
          [action("gea_evidence_read", { evidenceId, limit: 1000 })],
          "重启后读取结果",
        );
        assert.equal(next.tools[0].isError, false, next.tools[0].text);
        const other = await run(
          await create(),
          [action("gea_evidence_read", { evidenceId })],
          "尝试另一个会话引用",
        );
        assert.equal(other.tools[0].isError, true);
        assert.match(other.tools[0].text, /UNAVAILABLE/);
      },
    );
    await check("same-turn control can read the complete computed draft", async () => {
      const r = await run(
        await create(),
        [
          action("gea_capabilities", {}),
          action("forecast_compute", input(24)),
          action("gea_evidence_read", (body) => {
            const values = body.messages
              .filter((m) => m.role === "tool")
              .map((m) => {
                try {
                  return JSON.parse(m.content);
                } catch {
                  return {};
                }
              });
            const found = values.find((v) => v.evidenceId);
            return {
              evidenceId: found.evidenceId,
              format: "raw",
              offset: 0,
              limit: 1000,
            };
          }),
        ],
        "计算后在同轮读取明细",
      );
      assert.equal(r.tools[2].isError, false, r.tools[2].text);
      return {
        sameTurn: true,
        readChars: resultObject(r.tools[2]).content.length,
      };
    });
    await check("ASCII signed table cells reach the native renderer", async () => {
      const r = await run(
        await create(),
        [
          action("gea_capabilities", {}),
          action("render_ui", {
            spec: {
              items: [{ type: "table", columns: ["计划差额"], rows: [["+10"]] }],
            },
          }),
        ],
        "检验业务差额颜色",
      );
      assert.equal(r.tools[1].isError, false, r.tools[1].text);
      assert.match(r.tools[1].text, /status=rendered/);
      return { rendered: true };
    });
    await check("signed text and hero delta retain native rendering semantics", async () => {
      const variants = [
        {
          name: "leading whitespace",
          node: { type: "table", columns: ["计划差额"], rows: [[" +10"]] },
        },
        {
          name: "Unicode minus",
          node: { type: "table", columns: ["计划差额"], rows: [["−10"]] },
        },
        {
          name: "hero delta",
          node: {
            type: "hero",
            title: "计划差额",
            value: "10",
            delta: "+10",
          },
        },
      ];
      const results = [];
      for (const item of variants) {
        const r = await run(
          await create(),
          [action("gea_capabilities", {}), action("render_ui", { spec: { items: [item.node] } })],
          "检验业务差额颜色边界",
        );
        assert.match(r.tools[1].text, /status=rendered/, r.tools[1].text);
        results.push({
          name: item.name,
          isError: r.tools[1].isError,
          text: r.tools[1].text.slice(0, 900),
        });
      }
      await writeFile(new URL("ui-render-variants.json", out), JSON.stringify(results, null, 2));
      assert.ok(
        results.every((item) => !item.isError && /status=rendered/.test(item.text)),
        JSON.stringify(results.map(({ name, isError }) => ({ name, isError }))),
      );
    });
    await check(
      "selected resource and native renderer restore after stopping and starting the Harness process",
      async () => {
        const id = await create();
        const rendered = await run(
          id,
          [
            action("render_ui", {
              spec: {
                title: "Fixture UI",
                items: [{ type: "text", content: "Fixture business result" }],
              },
            }),
          ],
          "显示本地只读测试结果",
        );
        assert.equal(rendered.tools[0].isError, false, rendered.tools[0].text);
        assert.match(rendered.tools[0].text, /status=rendered/);
        assert.match(rendered.tools[0].text, /title="Fixture UI"/);
        assert.match(
          JSON.stringify(rendered.rows),
          /Fixture business result/,
          "native render spec is preserved in the persisted presentation metadata",
        );
        assert.ok(
          rendered.rows.some((row) => row.type === "tool/result"),
          "native renderer receipt is persisted",
        );
        await app.stop();
        await app.start();
        await app.login();
        const r = await run(id, [], "恢复同一会话继续");
        const names = r.requests[0]?.tools.map((t) => t.function.name) ?? [];
        assert.ok(names.includes("render_ui"), JSON.stringify(names));
        return { restored: names };
      },
    );
    await check(
      "local calculations retain their Agent revision, new Sessions honor Skill revocation and a different GEA identity cannot reuse evidence",
      async () => {
        const id = await create(),
          data = input(24);
        data.data_mode = "provided";
        const first = await run(
          id,
          [action("forecast_compute", data)],
          "用户原始输入：" + JSON.stringify(data),
        );
        const oldId = resultObject(first.tools[0]).evidenceId;
        assert.ok(oldId);
        await updateFixtureSkill("sinian-demand-baseline", {
          description: "changed baseline fixture",
          content: "Changed current baseline body.",
        });
        const retained = await run(
          id,
          [action("gea_evidence_read", { evidenceId: oldId })],
          "旧会话继续读取原版本计算稿",
        );
        assert.equal(retained.tools[0].isError, false, retained.tools[0].text);
        const currentSession = await create();
        const current = await run(
          currentSession,
          [action("forecast_compute", data)],
          "用户原始输入：" + JSON.stringify(data),
        );
        const currentResult = resultObject(current.tools[0]);
        const currentId = currentResult.evidenceId;
        assert.ok(currentId);
        assert.notEqual(
          currentResult.source.baselineHash,
          resultObject(first.tools[0]).source.baselineHash,
        );
        await updateFixtureSkill("sinian-demand-baseline", { enabled: false });
        const revoked = await run(
          await create(),
          [action("forecast_compute", data)],
          "用户原始输入：" + JSON.stringify(data),
        );
        assert.equal(revoked.tools[0].isError, true);
        assert.match(revoked.tools[0].text, /FORECAST_CAPABILITY_DISABLED/);
        await updateFixtureSkill("sinian-demand-baseline", { enabled: true });
        assert.equal((await app.rpc("environment/select", { environment: "test" })).ok, true);
        await app.login();
        const otherIdentity = await run(
          currentSession,
          [action("gea_evidence_read", { evidenceId: currentId })],
          "不同GEA环境不得继承旧私有稿",
        );
        assert.equal(otherIdentity.tools[0].isError, true);
        assert.match(otherIdentity.tools[0].text, /GEA_EVIDENCE_IDENTITY_CHANGED/);
      },
    );
  },
);
