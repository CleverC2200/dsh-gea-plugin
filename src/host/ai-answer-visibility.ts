import { z } from "zod";
import { answerVisibilityPath, type AnswerVisibility } from "../shared/ai-answer-visibility.ts";

const id = z.string().min(1).max(512);
const observation = z.strictObject({
  scope: id,
  sessionId: id,
  turn: z.int().nonnegative(),
  startSeq: z.int().nonnegative(),
  startedAt: z.int().positive(),
  firstVisibleAt: z.int().positive().optional(),
  messageId: id.optional(),
  finalVisibleAt: z.int().positive().optional(),
});

export function answerVisibilityRoute(
  currentScope: () => string | null | undefined,
  report: (value: AnswerVisibility) => void,
) {
  return {
    path: answerVisibilityPath,
    methods: ["POST"] as const,
    requestBody: "buffered" as const,
    async fetch(request: Request) {
      const parsed = observation.safeParse(await request.json().catch(() => undefined));
      if (!parsed.success) return new Response(null, { status: 400 });
      const { scope, ...value } = parsed.data;
      if (currentScope() !== scope) return new Response(null, { status: 409 });
      report(value);
      return new Response(null, { status: 204 });
    },
  };
}
