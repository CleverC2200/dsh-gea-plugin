import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { Context, Service } from "@deepseek-ai/cordis";
import Llm, { createUserMessage } from "@deepseek-ai/dsh-llm";
import Agents from "@deepseek-ai/dsh-agent";
import { SessionId } from "@deepseek-ai/dsh-session";
import { createGeaMemoryService } from "../../src/host/memory-service.ts";
import { MemorySessionLedger } from "../../src/host/memory-session-ledger.ts";

const core = resolve("../../official-latest-standard");
export const load = (path) => import(pathToFileURL(join(core, path, "lib/index.js")).href);
const [
  { default: Projections },
  { default: Prompt },
  { default: Tools },
  { default: Loop },
  { default: Typert },
  { default: SessionController },
] = await Promise.all([
  load("packages/session/session-projection"),
  load("packages/core/system-prompt"),
  load("packages/core/tools"),
  load("packages/core/agent-loop"),
  load("packages/typert/registry"),
  load("packages/api/session-controller"),
]);
const { default: Store } = await load("packages/core/session-store");
const { default: Access } = await load("packages/api/remote-access");
export const alice = {
  environment: "production",
  tenantId: "10",
  userId: "alice",
};
export const bob = { ...alice, userId: "bob" };
export const message = (kind = "user", text = "你好") =>
  createUserMessage({
    source: kind === "user" ? { kind } : { kind, plugin: kind.slice(7), scope: alice },
    content: [{ type: "text", text }],
  });
export async function fixture(t, { storageRoot, backend = "jsonl" } = {}) {
  const dir = storageRoot ?? (await mkdtemp(join(tmpdir(), "memory-session-guard-")));
  const ctx = new Context();
  t.after(async () => {
    await ctx.fiber.dispose();
    if (!storageRoot) await rm(dir, { recursive: true, force: true });
  });
  await ctx.plugin(Typert);
  {
    const Persistence = await load("packages/session/session-persistence-" + backend);
    await ctx.plugin(Persistence, {
      root: join(dir, "sessions"),
      compression: "none",
      ...(backend === "sqlite" ? { recovery: "report", coldAfterDays: 0 } : {}),
    });
  }
  await ctx.plugin(Llm);
  await ctx.plugin(Store);
  ctx.provide("profileContext", { dir });
  await ctx.plugin((await import("../../src/memory-session-data.ts")).default);
  await ctx.plugin(Projections);
  {
    const { default: Query } = await load("packages/session-query/session-query");
    await new Query(ctx)[Service.init]();
  }
  await ctx.plugin(Prompt);
  await ctx.plugin(Tools);
  await ctx.plugin(await load("packages/core/tool-registry-native"));
  await ctx.plugin(Agents);
  await ctx.plugin(Loop, { agents: [] });
  ctx.provide("fileUploads", {
    registerAgentResolver: () => () => {},
    resolve: () => undefined,
    bindPrompt: () => ({ commit() {}, [Symbol.dispose]() {} }),
    retirePrompt() {},
  });
  ctx.provide("attachments", {
    admitPromptContent: async (content) => content,
    imageLimits: {
      maxImageBytes: 5242880,
      maxImagesPerMessage: 20,
      maxMessageImageBytes: 104857600,
      maxImagePixels: 40000000,
      maxImageDimension: 2000,
      mediaTypes: ["image/png"],
    },
  });
  new Access(ctx);
  const controller = new SessionController(ctx, {});
  await controller[Service.init]();
  let scope = alice;
  let epoch = new AbortController();
  const business = {
    pageSessionScope: () => undefined,
    memory: { state: async () => ({ scope }) },
    memoryScope: () => {
      if (!scope) throw Error("MEMORY_UNAUTHENTICATED");
      return scope;
    },
    identitySignal: () => epoch.signal,
    status: () => ({ authenticated: !!scope }),
    watchIdentity: () => () => {},
  };
  const ledger = new MemorySessionLedger(dir);
  const service = () =>
    createGeaMemoryService(business, {
      ledger: new MemorySessionLedger(dir),
      sessions: ctx.sessionQuery,
    });
  return {
    ctx,
    dir,
    ledger,
    business,
    service,
    controller,
    swap(next) {
      const previous = epoch;
      scope = next;
      epoch = new AbortController();
      previous.abort(Error("identity changed"));
    },
    async create(id) {
      const handle = await ctx.agents.create({
        sessionId: SessionId(id),
        meta: { cwd: dir },
        agentOptions: { provider: "direct", model: "fixture" },
      });
      return handle.agent;
    },
  };
}
