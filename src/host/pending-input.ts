import type { Context } from "@deepseek-ai/cordis";
import type { Agent } from "@deepseek-ai/dsh-agent";
import type { SessionId, UserMessage } from "@deepseek-ai/dsh-session";
import type {} from "@deepseek-ai/dsh-workspace";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import type { Business } from "./business.ts";
import type { GeaMemoryService } from "./memory-service.ts";

const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const fail = (): never => {
  throw Error("GEA_RECOVERY_UNAVAILABLE");
};
function plain(message: UserMessage) {
  const source = message.source;
  if (
    source.kind !== "user" ||
    !("rpcId" in source) ||
    typeof source.rpcId !== "string" ||
    !source.rpcId ||
    "principal" in source
  )
    return;
  if (message.content.length !== 1) return;
  const part = message.content[0];
  if (
    part?.type !== "text" ||
    !part.text.trim() ||
    part.text.length > 65536 ||
    part.text.trimStart().startsWith("/")
  )
    return;
  return part.text;
}
export function createPendingRecovery(ctx: Context, business: Business, memory: GeaMemoryService) {
  const directory = (agent: Agent) =>
    join(
      ctx.profileContext.dir,
      "pending-input-v1",
      hash([agent.id, agent.session.header.createdAt]),
    );
  const owner = (agent: Agent) => {
    const { id, createdAt, cwd, agentPreset } = agent.session.header;
    const registry = ctx.get("workspaceRegistry");
    if (!registry || registry.archivedSessionIds.includes(id)) return fail();
    const members = registry.list().filter((w) => w.sessionIds.includes(id));
    if (members.length !== 1 || !members[0]?.id) return fail();
    const scope = business.memoryScope();
    const base = business.base;
    if (!base || !scope.userId || !scope.tenantId) return fail();
    return hash([
      base,
      scope.environment,
      scope.tenantId,
      scope.userId,
      id,
      createdAt,
      cwd,
      agentPreset,
      members[0].id,
    ]);
  };
  const files = (agent: Agent, id: string) => {
    const dir = directory(agent),
      key = hash(id);
    return { dir, waiting: join(dir, key + ".wait"), held: join(dir, key + ".held") };
  };
  const attempt = (fn: () => void) => {
    try {
      fn();
    } catch {
      console.warn("GEA_PENDING_RECEIPT_UNAVAILABLE");
    }
  };
  const record = (agent: Agent, message: UserMessage) => {
    if (!plain(message) || ctx.agents.get(agent.id) !== agent || !business.pageSessionScope())
      return;
    const path = files(agent, message.id);
    const key = owner(agent);
    if (existsSync(path.held) || existsSync(path.waiting)) return;
    mkdirSync(path.dir, { mode: 0o700, recursive: true });
    const seq = agent.session.seq - 1;
    writeFileSync(
      path.waiting,
      JSON.stringify({ seq, proof: hash([key, seq, message.id, message.source, message.content]) }),
      { mode: 0o600, flag: "wx", flush: true },
    );
  };
  const clear = (agent: Agent, message: UserMessage) => {
    if (!plain(message)) return;
    const path = files(agent, message.id);
    if (existsSync(path.waiting)) rmSync(path.waiting);
  };
  ctx.on("agent/inbox/inserted", ({ agent, message }) => attempt(() => record(agent, message)));
  ctx.on("agent/inbox/discarded", ({ agent, message }) => attempt(() => clear(agent, message)));
  ctx.on("session/event", (session, event) => {
    if (event.type !== "user/message") return;
    const agent = ctx.agents.get(session.id);
    if (agent?.session === session) attempt(() => clear(agent, event.data));
  });
  return {
    hold(agent: Agent, message: UserMessage) {
      attempt(() => {
        if (!plain(message)) return;
        const path = files(agent, message.id);
        if (existsSync(path.waiting) && !existsSync(path.held)) renameSync(path.waiting, path.held);
      });
    },
    async read(id: SessionId, scope: string, signal: AbortSignal) {
      const agent = ctx.agents.get(id);
      if (!agent || !scope || scope !== business.pageSessionScope()) return fail();
      const key = owner(agent);
      const active = AbortSignal.any([signal, business.identitySignal()]);
      const check = () => {
        active.throwIfAborted();
        if (
          ctx.agents.get(id) !== agent ||
          business.pageSessionScope() !== scope ||
          owner(agent) !== key
        )
          return fail();
      };
      check();
      await memory.assertSession(id, active);
      check();
      const dir = directory(agent);
      if (!existsSync(dir)) return [];
      const receipts = readdirSync(dir).filter((f) => /^[a-f0-9]{64}\.held$/.test(f));
      if (!receipts.length) return [];
      const snapshot = await ctx.sessionQuery.readSession(id);
      check();
      if (
        snapshot.session.id !== agent.id ||
        snapshot.session.createdAt !== agent.session.header.createdAt
      )
        return fail();
      const consumed = new Set<string>();
      const submitted = new Set<string>();
      for (const e of snapshot.events)
        if (e.type === "user/message") {
          consumed.add(e.data.id);
          const source = e.data.source;
          if ("rpcId" in source && typeof source.rpcId === "string") submitted.add(source.rpcId);
        }
      for (const m of [...agent.inbox.nextTurn, ...agent.inbox.nextStep]) consumed.add(m.id);
      const rows: { seq: number; text: string }[] = [];
      for (const name of receipts) {
        let r: unknown;
        try {
          r = JSON.parse(readFileSync(join(dir, name), "utf8"));
        } catch {
          continue;
        }
        if (
          !r ||
          typeof r !== "object" ||
          !("seq" in r) ||
          !("proof" in r) ||
          typeof r.seq !== "number" ||
          !Number.isSafeInteger(r.seq) ||
          r.seq < snapshot.inheritedEventCount
        )
          continue;
        const event = snapshot.events[r.seq];
        if (event?.type !== "agent/inbox/spliced" || event.seq !== r.seq) continue;
        for (const msg of event.data.inserted) {
          if (
            consumed.has(msg.id) ||
            name !== hash(msg.id) + ".held" ||
            !("rpcId" in msg.source) ||
            typeof msg.source.rpcId !== "string" ||
            submitted.has(msg.source.rpcId)
          )
            continue;
          const text = plain(msg);
          if (!text || r.proof !== hash([key, r.seq, msg.id, msg.source, msg.content])) continue;
          rows.push({ seq: r.seq, text });
        }
      }
      check();
      return rows.sort((a, b) => a.seq - b.seq);
    },
  };
}
