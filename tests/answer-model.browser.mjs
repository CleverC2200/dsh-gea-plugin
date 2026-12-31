import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import test from "node:test";
import { build } from "esbuild";
import { chromium } from "@playwright/test";

const require = createRequire(import.meta.url);
const sdk = resolve(process.env.GEA_PLUGIN_UPDATE_SDK ?? "../../official-latest-standard");

test("the answer action uses the completed message's model across live updates, paging and replacement", async (t) => {
  const bundle = await build({
    stdin: {
      resolveDir: process.cwd(),
      loader: "tsx",
      contents: `
        import {createRoot} from "react-dom/client";
        import {flushSync} from "react-dom";
        import {SlotCore} from "@sdk/client/ui-slots/src/index.ts";
        import {MutableSessionEventSource} from "@sdk/api/session-controller/src/client/contract/events.ts";
        import {MessageIconActions} from "@sdk/client/ui-chat/src/client/chat/MessageIconActions.tsx";
        import {mountAnswerModel} from "./src/answer-model-client.tsx";
        const slots = new SlotCore();
        const slot = "conversation.chat.assistant-actions";
        slots.register({name:"root",children:{[slot]:{kind:"list",scope:"session"}}},()=>null);
        const cleanup=[];
        slots.inject=(name,fn)=>cleanup.push(fn());
        const feed = new MutableSessionEventSource();
        const ctx = {slots, sessions:{binding:()=>({eventSource:feed})},
          inject(_,fn){fn(ctx);return {dispose:()=>cleanup.reverse().forEach(f=>f())}},
          effect(fn){cleanup.push(fn())},locale:{register(){return ()=>{}}}};
        const unmount = mountAnswerModel(ctx);
        const entry = slots.entriesOfSlot(slot)[0];
        const Model = entry.component;
        const root = createRoot(document.getElementById("root"));
        const render=()=>flushSync(()=>root.render(<>{["a","b","c"].map(id=>
          <div key={id} id={id}><MessageIconActions text="Answer text" clock="end" t={k=>k} onBranch={()=>{}}
            extraActions={<Model {...entry.inject("session")} t={()=>"回答模型"} messageId={id}/>}/></div>)}</>));
        const assistant = (id, name, model="gea-auto")=>({type:"event",event:{type:"assistant/message",seq:1,data:{
          message:{id,source:{kind:"model",provider:"gea-analysis",model,replayState:name ? {response:{geaModel:{id:"actual",name}}}:undefined}}}}});
        feed.replace([assistant("a"),assistant("b","Qwen3.8 Flash")], true);
        render();
        window.complete=()=>feed.settleAssistant("turn",assistant("c","GLM-5.3 Flash"));
        window.reopen=()=>{feed.replace([assistant("c","deepseek-flash","actual")], true);render()};
        window.older=()=>feed.prepend([assistant("a","Manual model","actual"),assistant("b","wrong","other")],false);
        window.clear=()=>{feed.replace([],false)};
        window.stop=()=>{root.unmount();unmount()};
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
      "@sdk": resolve(sdk, "packages"),
      "@deepseek-ai/dsh-client-ui-primitives": resolve(
        sdk,
        "packages/client/ui-primitives/src/index.ts",
      ),
    },
    plugins: [
      {
        name: "shared-react",
        setup(builder) {
          builder.onResolve({ filter: /^(react|react-dom)(\/.*)?$/ }, ({ path }) => ({
            path: require.resolve(path),
          }));
        },
      },
    ],
    define: { "process.env.NODE_ENV": '"production"' },
  });
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 320, height: 400 } });
  page.setDefaultTimeout(3500);
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  await page.setContent('<main id="root"></main>');
  for (const file of bundle.outputFiles) {
    if (file.path.endsWith(".css")) await page.addStyleTag({ content: file.text });
    else await page.addScriptTag({ content: file.text });
  }
  const labels = page.locator('button[aria-label^="回答模型"]');
  assert.deepEqual(errors, []);
  assert.deepEqual(await labels.allTextContents(), ["Qwen3.8 Flash"]);
  await page.evaluate(() => window.complete());
  await page.locator("#c").getByText("GLM-5.3 Flash").waitFor();
  assert.deepEqual(await labels.allTextContents(), ["Qwen3.8 Flash", "GLM-5.3 Flash"]);
  await page.evaluate(() => window.reopen());
  await page.evaluate(() => window.older());
  await page.locator("#a").getByText("Manual model").waitFor();
  assert.deepEqual(await labels.allTextContents(), ["Manual model", "deepseek-flash"]);
  await labels.last().focus();
  await page.getByText("回答模型 deepseek-flash", { exact: true }).waitFor();
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  await page.evaluate(() => window.clear());
  await labels.first().waitFor({ state: "detached" });
  await page.evaluate(() => window.stop());
  assert.deepEqual(errors, []);
});
