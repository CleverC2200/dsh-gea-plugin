import type { ContextFormed } from "@deepseek-ai/dsh-llm/message";

declare module "@deepseek-ai/dsh-llm/message" {
  interface MessageSourceMap {
    "gea-retired-recall": { kind: "gea-retired-recall" };
    "gea-proof": { kind: "gea-proof" } & ContextFormed;
    "gea-turn-anchor": { kind: "gea-turn-anchor" } & ContextFormed;
    "gea-query-scope": { kind: "gea-query-scope" } & ContextFormed;
  }
}
