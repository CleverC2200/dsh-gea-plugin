import type {} from "@deepseek-ai/dsh-app-boot";
import type { Context } from "@deepseek-ai/cordis";
import type {} from "@deepseek-ai/dsh-api-session-controller";

declare module "@deepseek-ai/cordis" {
  interface Context {
    geaInputApproval: Context["sessionInputPolicy"];
  }
}
import type { SessionHeader } from "@deepseek-ai/dsh-session";
import type { SessionDataCreateOptions } from "@deepseek-ai/dsh-session-data";
import { PersistedSessionDataService } from "@deepseek-ai/dsh-session-data-persisted";
import { MemorySessionLedger } from "./host/memory-session-ledger.ts";
import { verifyPrefix, verifySession } from "./host/memory-lineage.ts";

export default class GeaSessionData extends PersistedSessionDataService {
  constructor(ctx: Context) {
    super(ctx);
    ctx.provide("sessionInputPolicy", {
      capture(id) {
        const approval = ctx.get("geaInputApproval");
        if (approval) return approval.capture(id);
        return {
          signal: AbortSignal.abort(),
          async verify() {
            throw Error("GEA_INPUT_NOT_READY");
          },
        };
      },
    });
    ctx.on(
      "agent/pre-step",
      async (_, next) => {
        if (!ctx.get("geaInputApproval")) return { kind: "reject" as const };
        return next();
      },
      { prepend: true },
    );
  }

  protected override async createData(header: SessionHeader, options: SessionDataCreateOptions) {
    if (!options.parentSource) return super.createData(header, options);
    const { sessionId, endSeq } = options.parentSource;
    const signal = options.signal ?? new AbortController().signal;
    const profile = this.ctx.get("profileContext");
    const sessions = this.ctx.get("sessionQuery");
    if (!sessions || !profile) throw Error("MEMORY_SESSION_UNVERIFIED");
    const ledger = new MemorySessionLedger(profile.dir);
    const { log, binding } = await verifySession({ ledger, sessions }, sessionId, signal, endSeq);
    const since = binding?.since ?? 0;
    const inheritedScope = binding && since < endSeq ? binding.scope : null;
    const data = await super.createData(header, options);
    try {
      const child = await sessions.readSession(header.id);
      verifyPrefix(child, log, endSeq);
      await ledger.recordFork(
        {
          child: header.id,
          createdAt: header.createdAt,
          parent: sessionId,
          parentCreatedAt: log.session.createdAt,
          endSeq,
          inheritedScope,
        },
        signal,
        since,
      );
      return data;
    } catch (error) {
      await data.close();
      throw error;
    }
  }
}
