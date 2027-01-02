import { mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { writeFileAtomic, withFileLock } from "@deepseek-ai/dsh-atomic-write";
import z from "@deepseek-ai/schemastery";
import { memoryScopeSchema, type MemoryScope } from "../shared/memory-contract.ts";

const sessionId = z.string().min(1).max(256).required();
const forkSchema = z
  .object({
    child: sessionId,
    createdAt: z.natural().required(),
    parent: sessionId,
    parentCreatedAt: z.natural().required(),
    endSeq: z.natural().min(1).required(),
    inheritedScope: z.union([memoryScopeSchema, z.const(null)]).default(null),
  })
  .required();
type ForkReceipt = ReturnType<typeof forkSchema>;

const ledgerSchema = z
  .object({
    version: z.const(1).required(),
    forks: z.array(forkSchema).max(100000).default([]),
    bindings: z
      .array(
        z
          .object({
            sessionId,
            scope: memoryScopeSchema,
            createdAt: z.natural(),
            since: z.natural(),
          })
          .required(),
      )
      .max(100000)
      .required(),
  })
  .required();
export const sameMemoryScope = (left: MemoryScope, right: MemoryScope) =>
  left.environment === right.environment &&
  left.tenantId === right.tenantId &&
  left.userId === right.userId;

export function memorySessionError(
  code:
    | "MEMORY_SESSION_UNVERIFIED"
    | "MEMORY_SESSION_SCOPE_MISMATCH"
    | "MEMORY_SESSION_LEDGER_UNAVAILABLE",
) {
  const messages = {
    MEMORY_SESSION_UNVERIFIED: "此会话含有归属未确认的个人记忆，请新建对话。",
    MEMORY_SESSION_SCOPE_MISMATCH: "此会话使用了其他账号的个人记忆，请切回原账号或新建对话。",
    MEMORY_SESSION_LEDGER_UNAVAILABLE: "无法确认此会话的个人记忆归属，请稍后重试。",
  };
  return Object.assign(Error(`${code}: ${messages[code]}`), { code });
}

export class MemorySessionLedger {
  readonly filename: string;
  private readonly profileDir: string;
  constructor(profileDir: string) {
    this.profileDir = profileDir;
    this.filename = join(profileDir, "personal-memory-sessions.json");
  }
  private async read(): Promise<ReturnType<typeof ledgerSchema>> {
    try {
      const ledger: ReturnType<typeof ledgerSchema> = z.resolve(
        JSON.parse(await readFile(this.filename, "utf8")),
        ledgerSchema,
        {},
        true,
      )[0];
      if (
        new Set(ledger.bindings.map((entry) => entry.sessionId)).size !== ledger.bindings.length ||
        new Set(ledger.forks.map((entry) => entry.child)).size !== ledger.forks.length
      )
        throw memorySessionError("MEMORY_SESSION_LEDGER_UNAVAILABLE");
      return ledger;
    } catch (error) {
      if (error instanceof Error && "code" in error && error.code === "ENOENT")
        return ledgerSchema({ version: 1, bindings: [] });
      throw memorySessionError("MEMORY_SESSION_LEDGER_UNAVAILABLE");
    }
  }
  async evidence(sessionId: string, signal: AbortSignal) {
    signal.throwIfAborted();
    const ledger = await this.read();
    signal.throwIfAborted();
    return {
      binding: ledger.bindings.find((entry) => entry.sessionId === sessionId),
      fork: ledger.forks.find((entry) => entry.child === sessionId),
    };
  }
  async scope(sessionId: string, signal: AbortSignal): Promise<MemoryScope | undefined> {
    return (await this.evidence(sessionId, signal)).binding?.scope;
  }
  async assertBound(sessionId: string, scope: MemoryScope, signal: AbortSignal) {
    const current = await this.scope(sessionId, signal);
    if (!current || !sameMemoryScope(current, scope)) throw Error("MEMORY_SOURCE_UNAVAILABLE");
  }
  async recordFork(receipt: ForkReceipt, signal: AbortSignal, since: number) {
    await this.write(signal, (ledger) => {
      const entry = forkSchema(receipt);
      if (
        ledger.forks.some((fork) => fork.child === entry.child) ||
        ledger.bindings.some((binding) => binding.sessionId === entry.child)
      )
        throw memorySessionError("MEMORY_SESSION_UNVERIFIED");
      ledger.forks.push(entry);
      if (entry.inheritedScope)
        ledger.bindings.push({
          sessionId: entry.child,
          createdAt: entry.createdAt,
          scope: entry.inheritedScope,
          since,
        });
      return true;
    });
  }
  async bind(
    sessionId: string,
    scope: MemoryScope,
    signal: AbortSignal,
    createdAt: number,
    since: number,
  ) {
    if (!sessionId || sessionId.length > 256) throw Error("MEMORY_INVALID_REQUEST");
    await this.write(signal, (ledger) => {
      const current = ledger.bindings.find((entry) => entry.sessionId === sessionId);
      if (current) {
        if (current.createdAt !== undefined && current.createdAt !== createdAt)
          throw memorySessionError("MEMORY_SESSION_UNVERIFIED");
        if (!sameMemoryScope(current.scope, scope))
          throw memorySessionError("MEMORY_SESSION_SCOPE_MISMATCH");
        return false;
      }
      ledger.bindings.push({ sessionId, scope, createdAt, since });
      return true;
    });
  }
  private async write(
    signal: AbortSignal,
    apply: (ledger: ReturnType<typeof ledgerSchema>) => boolean,
  ) {
    try {
      await mkdir(this.profileDir, { recursive: true, mode: 0o700 });
      await withFileLock(this.filename, async () => {
        signal.throwIfAborted();
        const ledger = await this.read();
        if (!apply(ledger)) return;
        signal.throwIfAborted();
        await writeFileAtomic(this.filename, JSON.stringify(ledger), {
          mode: 0o600,
          dirMode: 0o700,
        });
        signal.throwIfAborted();
      });
    } catch (error) {
      if (signal.aborted) throw error;
      if (error instanceof Error && error.message.startsWith("MEMORY_")) throw error;
      throw memorySessionError("MEMORY_SESSION_LEDGER_UNAVAILABLE");
    }
  }
}
