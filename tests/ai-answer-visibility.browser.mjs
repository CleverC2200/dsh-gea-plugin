import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import test from "node:test";
import { build } from "esbuild";
import { chromium } from "@playwright/test";
import { answerVisibilityRoute } from "../src/host/ai-answer-visibility.ts";

const require = createRequire(import.meta.url);
const sdk = resolve(process.env.GEA_PLUGIN_UPDATE_SDK ?? "../../official-latest-standard");

test("real chat markdown reports visible text once and only supplements the matching settled answer", async (t) => {
  const result = await build({
    stdin: {
      resolveDir: process.cwd(),
      loader: "tsx",
      contents: `
  import {createRoot} from "react-dom/client";
  import {flushSync} from "react-dom";
  import {SlotCore} from "@sdk/ui-slots/src/client/index.ts";
  import {AssistantNodeView} from "@sdk/ui-chat/src/client/chat/AssistantNodeView.tsx";
  import {mountAnswerVisibility} from "./src/ai-answer-visibility-client.tsx";
  const slots=new SlotCore();
  const name="conversation.chat.node";
  slots.register({name:"root",children:{[name]:{kind:"keyed",scope:"session"}}},()=>null);
  const cleanup=[];
  slots.inject=(key,fn)=>cleanup.push(fn());
  let scope="login-1";
  const ctx={slots,inject(_,fn){fn(ctx);return {dispose:()=>cleanup.reverse().forEach(f=>f())}},effect(fn){cleanup.push(fn())},geaIdentity:{getSnapshot:()=>({scope}),subscribe:()=>()=>{}}};
  const stop=mountAnswerVisibility(ctx);
  const presentation={getSnapshot:()=>({settledReasoningPreview:true}),subscribe:()=>()=>{}};
  slots.register({name,key:"assistant-step",locale:"chat",inject:()=>({hooks:{presentation}})},AssistantNodeView);
  const root=createRoot(document.getElementById("root"));
  const start={seq:30,time:Date.now(),data:{turn:3}};
  window.show=({text,reasoning,final,hidden,history,groupPart,tool})=>{
    const entry=slots.entriesOfSlot(name)[0];
    const Renderer=entry.component;
    const props={sessionId:"test-session",t:key=>key,useDisclosure:()=>({expanded:false,toggle(){}}),usePresentation:fn=>fn(entry.inject().hooks.presentation.getSnapshot()),useTurnData:()=>undefined,groupPart,
    node:{visibility:"visible",location:{kind:"step",turn:{start:history?{...start,time:1}:start}},data:{turn:3,step:1,status:final?"settled":"running",finalNode:final?{messageId:"m1"}:undefined,blocks:[...(reasoning?[{kind:"reasoning",text:reasoning}]:[]),{kind:"text",text},...(tool?[{kind:"tool-call"}]:[])]}}};
    document.getElementById("root").hidden=!!hidden;
    flushSync(()=>root.render(<Renderer {...props}/>));
  };
  window.stopTest=()=>{root.unmount();stop();return slots.entriesOfSlot(name)[0].component===AssistantNodeView};
  `,
    },
    bundle: true,
    write: false,
    outfile: "app.js",
    platform: "browser",
    jsx: "automatic",
    target: "es2022",
    loader: {
      ".woff": "dataurl",
      ".woff2": "dataurl",
      ".ttf": "dataurl",
      ".module.css": "local-css",
    },
    alias: {
      "@sdk": resolve(sdk, "packages/client"),
      "@deepseek-ai/dsh-client-ui-primitives/client": resolve(
        sdk,
        "packages/client/ui-primitives/src/client/index.ts",
      ),
      "@deepseek-ai/dsh-client-ui-primitives": resolve(
        sdk,
        "packages/client/ui-primitives/src/client/index.ts",
      ),
    },
    plugins: [
      {
        name: "shared-react",
        setup(b) {
          b.onResolve({ filter: /^(react|react-dom)(\/.*)?$/ }, ({ path }) => ({
            path: require.resolve(path),
          }));
        },
      },
    ],
    define: { "process.env.NODE_ENV": '"production"' },
  });
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage();
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  const observed = [];
  const route = answerVisibilityRoute(
    () => "login-1",
    (value) => observed.push(value),
  );
  await page.route("**/*", async (item) => {
    const request = item.request();
    if (request.url() === "https://fixture.test/")
      return item.fulfill({
        contentType: "text/html",
        body: '<!doctype html><main id="root"></main>',
      });
    if (request.url() !== "https://fixture.test" + route.path) return item.abort();
    const response = await route.fetch(
      new Request(request.url(), { method: "POST", body: request.postData() }),
    );
    return item.fulfill({ status: response.status });
  });
  await page.goto("https://fixture.test/");
  for (const file of result.outputFiles) {
    if (file.path.endsWith(".css")) await page.addStyleTag({ content: file.text });
    else await page.addScriptTag({ content: file.text });
  }
  const show = async (props) => {
    await page.evaluate((args) => window.show(args), props);
    await page.evaluate(
      () =>
        new Promise((done) =>
          requestAnimationFrame(() =>
            requestAnimationFrame(() => requestAnimationFrame(() => done())),
          ),
        ),
    );
  };
  assert.deepEqual(errors, []);
  await show({ text: "old", history: true, final: true });
  await show({ text: "  ", reasoning: "thinking" });
  await show({ text: "hidden", reasoning: "thinking", groupPart: "reasoning" });
  await show({ text: "", tool: true });
  await show({ text: "waiting", hidden: true });
  assert.equal(observed.length, 0);
  await show({ text: "**answer**" });
  assert.equal(await page.locator("strong").innerText(), "answer");
  assert.equal(observed.length, 1);
  await show({ text: "answer more" });
  await show({ text: "answer complete", final: true });
  await show({ text: "answer complete", final: true });
  assert.equal(observed.length, 2);
  assert.equal(observed[0].firstVisibleAt, observed[1].firstVisibleAt);
  assert.ok(observed[1].finalVisibleAt > observed[0].firstVisibleAt);
  assert.equal(observed[1].messageId, "m1");
  assert.equal(observed[0].finalVisibleAt, undefined);
  assert.equal(await page.evaluate(() => window.stopTest()), true);
  assert.deepEqual(errors, []);
});
