import type { Context } from "@deepseek-ai/cordis";
import { withFileLock, writeFileAtomic } from "@deepseek-ai/dsh-atomic-write";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import {
  IDENTITY_DIAGNOSTICS_BATCH_LIMIT,
  IDENTITY_DIAGNOSTICS_PATH,
} from "../shared/identity-diagnostics.ts";

const RETAINED_DIAGNOSTICS = 200;
const diagnosticsSchema = z
  .array(
    z.strictObject({
      code: z
        .string()
        .regex(
          /^IDENTITY_(?:HTTP_(?:0|[1-5]\d{2})|TIMEOUT|STARTUP_TIMEOUT|INVALID_RESPONSE|TRANSPORT_ERROR|READ_FAILED)$/,
        ),
      observedAt: z.number().int().nonnegative(),
      consecutiveFailures: z.number().int().nonnegative(),
      warningVisible: z.boolean(),
    }),
  )
  .min(1)
  .max(IDENTITY_DIAGNOSTICS_BATCH_LIMIT);

export function mountIdentityDiagnostics(
  ctx: Pick<Context, "effect" | "connection">,
  runtimeDir: string,
) {
  const file = join(runtimeDir, "identity-diagnostics.jsonl");
  ctx.effect(() =>
    ctx.connection.fetch.register({
      path: IDENTITY_DIAGNOSTICS_PATH,
      methods: ["POST"],
      requestBody: "buffered",
      fetch: async (request: Request) => {
        const body = await request.text();
        if (body.length > 4096) return new Response(null, { status: 413 });
        let input: unknown;
        try {
          input = JSON.parse(body);
        } catch {
          return new Response(null, { status: 400 });
        }
        const diagnostics = diagnosticsSchema.safeParse(input);
        if (!diagnostics.success) return new Response(null, { status: 400 });
        const receivedAt = Date.now();
        try {
          await withFileLock(file, async () => {
            const previous = await readFile(file, "utf8").catch((error: NodeJS.ErrnoException) => {
              if (error.code === "ENOENT") return "";
              throw error;
            });
            const lines = previous.split("\n").filter(Boolean);
            for (const diagnostic of diagnostics.data)
              lines.push(
                JSON.stringify({ event: "GEA_IDENTITY_READ_FAILED", ...diagnostic, receivedAt }),
              );
            await writeFileAtomic(file, lines.slice(-RETAINED_DIAGNOSTICS).join("\n") + "\n", {
              mode: 0o600,
            });
          });
        } catch {
          return new Response(null, { status: 503 });
        }
        return new Response(null, { status: 204 });
      },
    }),
  );
}
