import test from "node:test";
import assert from "node:assert/strict";
import { build } from "esbuild";
import { mkdir, writeFile } from "node:fs/promises";
await mkdir(".scratch", { recursive: true });
const result = await build({
  entryPoints: ["src/host/dashboard-insight.ts"],
  bundle: true,
  packages: "external",
  platform: "node",
  format: "esm",
  write: false,
});
await writeFile(".scratch/dashboard-insight.mjs", result.outputFiles[0].text);
const { createDashboardInsightGenerator } = await import("../.scratch/dashboard-insight.mjs");
const owner = {
  session: "session-base-fixture",
  principal: "user-A",
  consumer: "base-safety-stock",
  promptPath: "/installed/insight-prompt.md",
};
const input = {
  evidence: { metrics: { current: 100, target: 80 }, missing: ["orders"] },
};
function fixture() {
  let time = 1000,
    calls = [],
    allowed = true,
    prompt = "用户提供的提示词",
    finish = "stop",
    answer = "总量：库存100件。\n结构分析：缺口未知。\n建议：核对订单【待人工确认】。";
  const generate = createDashboardInsightGenerator({
    authorize: async () => {
      if (!allowed) throw Error("DENIED");
    },
    prompt: async () => prompt,
    model: async () => "base-model",
    now: () => time,
    stream: async function* (options) {
      calls.push(options);
      yield {
        type: "text-delta",
        text: answer,
      };
      yield { type: "finish", reason: { kind: finish } };
    },
  });
  return {
    generate,
    calls,
    time: (v) => (time = v),
    allow: (v) => (allowed = v),
    prompt: (v) => (prompt = v),
    finish: (v) => (finish = v),
    answer: (v) => (answer = v),
  };
}
test("uses bound GEA session and immutable prompt; model receives evidence as data with no tools", async () => {
  const f = fixture();
  const r = await f.generate(owner, input, new AbortController().signal);
  assert.match(r.answer, /待人工确认/);
  const q = f.calls[0];
  assert.equal(q.sessionId, owner.session);
  assert.equal(q.provider, "gea-analysis");
  assert.equal(q.model, "base-model");
  assert.ok(q.system.startsWith("用户提供的提示词"));
  assert.deepEqual(q.tools, []);
  assert.match(q.messages[0].content[0].text, /"current"/);
  assert.match(JSON.stringify(q.messages), /orders/);
  await assert.rejects(
    f.generate(owner, { ...input, prompt: "override" }, new AbortController().signal),
    /INVALID/,
  );
});
test("20 minute success cache isolates scope, user, session, prompt and forced refresh", async () => {
  const f = fixture(),
    s = new AbortController().signal;
  await f.generate(owner, input, s);
  await f.generate(owner, input, s);
  assert.equal(f.calls.length, 1);
  f.allow(false);
  await assert.rejects(f.generate(owner, input, s), /DENIED/);
  f.allow(true);
  await f.generate({ ...owner, principal: "user-B" }, input, s);
  await f.generate({ ...owner, session: "session-other" }, input, s);
  await f.generate(owner, { evidence: { metrics: { current: 99 } } }, s);
  f.prompt("new");
  await f.generate(owner, input, s);
  assert.equal(f.calls.length, 5);
  f.time(2000);
  await f.generate(owner, { ...input, freshAfter: 1500 }, s);
  assert.equal(f.calls.length, 6);
  f.time(1202001);
  await f.generate(owner, input, s);
  assert.equal(f.calls.length, 7);
});
test("incomplete answers and cancelled requests are never cached", async () => {
  const f = fixture(),
    s = new AbortController().signal;
  f.finish("length");
  await assert.rejects(f.generate(owner, input, s), /INCOMPLETE/);
  f.finish("stop");
  await f.generate(owner, input, s);
  assert.equal(f.calls.length, 2);
  const c = new AbortController();
  c.abort();
  await assert.rejects(f.generate(owner, input, c.signal), {
    name: "AbortError",
  });
  let allowed = true,
    calls = 0;
  const run = createDashboardInsightGenerator({
    authorize: async () => {
      if (!allowed) throw Error("REVOKED");
    },
    prompt: async () => "prompt",
    model: async () => "model",
    stream: async function* () {
      calls++;
      yield { type: "text-delta", text: "answer" };
      allowed = false;
      yield { type: "finish", reason: { kind: "stop" } };
    },
  });
  await assert.rejects(run(owner, input, s), /REVOKED/);
  allowed = true;
  await assert.rejects(run(owner, input, s), /REVOKED/);
  assert.equal(calls, 2);
});

test("branch dashboard uses its own one-paragraph prompt and consumer without base-only output instructions", async () => {
  const f = fixture();
  f.prompt("分仓规则：150–200字，不换行。{{按第 3 节字段注入，缺失字段注明「缺失」}}");
  f.answer(
    "当前可用库存46.2万件，高于目标37.8万件，但仍有1.9万件订单缺口，整体偏高与局部缺货并存，应按结构矛盾处理。缺口集中在饺子和汤圆，合计占63%，面点库存偏高；现有证据只能确认品类分布，不能判断具体SKU的规格或批次原因。建议今日优先复核饺子、汤圆缺口SKU与备单占用，确认紧急补货范围；本周控制面点新增补货并安排去化【待人工确认】。",
  );
  const branch = {
    ...owner,
    consumer: "branch-inventory",
    promptPath: "/installed/fc/insight-prompt.md",
  };
  await f.generate(branch, input, new AbortController().signal);
  const request = f.calls[0];
  assert.match(request.system, /分仓库存看板/);
  assert.match(request.system, /150–200字/);
  assert.doesNotMatch(request.system, /基地库存看板|第5节|\{\{/);
  assert.match(request.system, /null 表示缺失/);
  assert.deepEqual(request.tools, []);
  await f.generate(owner, input, new AbortController().signal);
  assert.equal(f.calls.length, 2);
});

test("branch invalid format is rewritten at most once and never cached; base behavior remains separate", async () => {
  const f = fixture(),
    branch = { ...owner, consumer: "branch-inventory" };
  f.answer("过短的建议【待人工确认】。");
  await assert.rejects(f.generate(branch, input, new AbortController().signal), /FORMAT_INVALID/);
  assert.equal(f.calls.length, 2);
  assert.equal(f.calls[1].messages[1].role, "assistant");
  assert.equal(f.calls[1].messages[1].content[0].text, "过短的建议【待人工确认】。");
  assert.match(f.calls[1].messages[2].content[0].text, /格式未通过/);
  await assert.rejects(f.generate(branch, input, new AbortController().signal), /FORMAT_INVALID/);
  assert.equal(f.calls.length, 4);
});

test("branch refuses unsupported stop-supply advice even when format passes", async () => {
  const f = fixture();
  f.answer(
    "全仓目标缺失393个SKU，整体高低未知，但82个可比SKU订单扣减后可供量高于子集目标、偏差26.8%，高于目标仅限子集。缺目标与缺计算要素无SKU交集，品类分布未知，只能判断子集偏高与全仓目标缺失并存，不确认错配对象；基地侧月度满足率86.7%，待发11918件。本周对子集偏高部分停补并转去化【待人工确认】，今日内补齐目标口径再判全仓高低【待人工确认】。",
  );
  await assert.rejects(
    f.generate(
      { ...owner, consumer: "branch-inventory" },
      {
        evidence: {
          decisionEvidence: {
            slowSalesAndAgingConfirmed: false,
            recommendationAllocatedToUrgentSkus: false,
          },
        },
      },
      new AbortController().signal,
    ),
    /EVIDENCE_INVALID/,
  );
  assert.equal(f.calls.length, 2);
  assert.match(f.calls[1].messages[2].content[0].text, /未确认动销偏慢且货龄偏长/);
});

test("branch never assigns a summary recommendation to urgent SKUs without an allocation", async () => {
  const f = fixture();
  f.answer(
    "全仓目标缺失，整体库存高低未知，仅已核实可比子集显示订单扣减后可供库存2033件、目标5010件、差额-2977件、偏差率-59.4%，子集明显偏低但不能代表全仓。当前无品类结构明细和SKU级交集证据，只能判断可比范围外存在目标或计算要素缺失，结构现象不能判定为跨品类错配。建议对17个紧急SKU本周内人工确认补货149件，并同步补齐缺口计算要素，均【待人工确认】。",
  );
  await assert.rejects(
    f.generate(
      { ...owner, consumer: "branch-inventory" },
      { evidence: { decisionEvidence: { recommendationAllocatedToUrgentSkus: false } } },
      new AbortController().signal,
    ),
    /EVIDENCE_INVALID/,
  );
  assert.equal(f.calls.length, 2);
});

test("full-chain uses its own judgement rules, keeps channel evidence, and rejects action instructions", async () => {
  const f = fixture();
  f.prompt("全链规则：200–280字，只写触发的经营判断，渠道观测未计入主值。");
  const answer =
    "公司体系库存100万件，其中基地60万件、分仓40万件，基地与分仓处在不同的库存位置，当前订单缺口2万件，现有证据只能确认库存水位与订单需求并存，不能据此认定总量不足或某一经营对象存在真实缺货。渠道库存当前不可观测，判断仅覆盖公司体系口径；渠道的覆盖率、业务日期和动销强度缺失，无法确认公司库存与渠道需求是否同向。当前缺少全量大区与品类风险排序、跨层SKU交集和同批次货龄明细，不能把页面当前展示的对象解释为全量风险排名。当前只能判断现象，不能确认具体SKU原因。";
  f.answer(answer);
  const chainOwner = {
    ...owner,
    consumer: "full-chain-inventory",
    promptPath: "/installed/qll/insight-prompt.md",
  };
  await f.generate(
    chainOwner,
    { evidence: { channel: { inventory: null } } },
    new AbortController().signal,
  );
  assert.match(f.calls[0].system, /全链库存看板/);
  assert.doesNotMatch(f.calls[0].system, /基地库存看板|总量、结构分析、建议三段/);
  assert.deepEqual(f.calls[0].tools, []);
  f.answer(answer.replace("当前只能判断现象", "建议当前只能判断现象"));
  await assert.rejects(
    f.generate(
      chainOwner,
      { evidence: { channel: { inventory: 0 } } },
      new AbortController().signal,
    ),
    /FORMAT_INVALID/,
  );
  assert.equal(f.calls.length, 3);
});

test("APS lantern analysis uses its own brief without base inventory sections", async () => {
  const f = fixture();
  f.prompt("仅依据汤圆看板指标生成综合小结");
  f.answer("优先核对排产偏差较大的基地。");
  await f.generate({ ...owner, consumer: "aps" }, input, new AbortController().signal);
  const request = f.calls[0];
  assert.match(request.system, /汤圆/);
  assert.doesNotMatch(request.system, /基地库存看板|第5节|结构分析/);
  assert.match(request.system, /页面数据是证据/);
  assert.deepEqual(request.tools, []);
});
