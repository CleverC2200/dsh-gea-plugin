import z from "@deepseek-ai/schemastery";

function strict<S, T>(schema: z<S, T>): z<S, T> {
  return z.transform(schema, (value) => z.resolve(value, schema, {}, true)[0]);
}
export const memoryScopeSchema = strict(
  z
    .object({
      environment: z.union(["production", "test"]).required(),
      tenantId: z.string().pattern(/^\d+$/).required(),
      userId: z.string().min(1).max(128).required(),
    })
    .required(),
);
export const memoryStateSchema = strict(
  z
    .object({
      scope: memoryScopeSchema,
      generationEnabled: z.boolean().required(),
      revision: z.natural().required(),
      bankGeneration: z.natural().required(),
      count: z.natural().required(),
      updatedAt: z.union([z.string(), z.const(null)]).default(null),
      protocolVersion: z.const(2),
      pendingCleanup: strict(
        z.object({
          operationId: z
            .string()
            .pattern(/^[A-Za-z0-9_-]{8,128}$/)
            .required(),
          kind: z.union(["settings", "delete", "clear"]).required(),
        }),
      ),
    })
    .required(),
);
export const memoryItemSchema = strict(
  z
    .object({
      id: z
        .string()
        .pattern(/^[A-Za-z0-9_-]{1,128}$/)
        .required(),
      category: z.union(["background", "preference", "habit"]).required(),
      title: z.string().min(1).max(200).required(),
      content: z.string().min(1).max(6000).required(),
      version: z.natural().min(1).required(),
      manuallyEdited: z.boolean().required(),
      source: strict(
        z
          .object({
            sessionId: z.string().required(),
            messageId: z.string().required(),
            time: z.string().required(),
          })
          .required(),
      ),
      updatedAt: z.string().required(),
    })
    .required(),
);
export const memoryListSchema = strict(
  z
    .object({
      scope: memoryScopeSchema,
      state: memoryStateSchema,
      items: z.array(memoryItemSchema).max(500).required(),
    })
    .required(),
);
export const memoryGetSchema = strict(
  z.object({ scope: memoryScopeSchema, item: memoryItemSchema }).required(),
);
export const memoryOperationSchema = strict(
  z
    .object({
      scope: memoryScopeSchema,
      operationId: z
        .string()
        .pattern(/^[A-Za-z0-9_-]{8,128}$/)
        .required(),
      status: z.union(["completed", "processing", "failed", "unknown"]).required(),
      outcome: z.union([
        "created",
        "updated",
        "unchanged",
        "no_candidate",
        "partial",
        "applied_cleanup",
      ]),
      state: memoryStateSchema,
      errorCode: z.string(),
    })
    .required(),
);
export type MemoryScope = ReturnType<typeof memoryScopeSchema>;
export type MemoryState = ReturnType<typeof memoryStateSchema>;
export type MemoryItem = ReturnType<typeof memoryItemSchema>;
export type MemoryList = ReturnType<typeof memoryListSchema>;
export type MemoryOperation = ReturnType<typeof memoryOperationSchema>;
export type MemorySettingsInput = {
  generationEnabled: boolean;
  expectedRevision: number;
  operationId: string;
};
export type MemoryListInput = {
  query?: string;
  category?: MemoryItem["category"];
};

export const memoryActivityRecallSchema = strict(
  z
    .object({
      status: z.union(["matched", "empty", "skipped", "unavailable", "partial"]).required(),
      injectedCount: z.natural().max(5).required(),
      candidateCount: z.natural(),
    })
    .required(),
);
export const memoryGenerationStatusSchema = z.union([
  "disabled",
  "skipped",
  "processing",
  "created",
  "updated",
  "unchanged",
  "no_candidate",
  "partial",
  "applied_cleanup",
  "completed",
  "failed",
  "unknown",
  "invalidated",
]);
export const memoryActivityEventSchema = strict(
  z
    .object({
      id: z
        .string()
        .pattern(/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i)
        .required(),
      recall: memoryActivityRecallSchema,
      generation: memoryGenerationStatusSchema,
    })
    .required(),
);
export type MemoryActivityEvent = ReturnType<typeof memoryActivityEventSchema>;
export type MemoryActivity = Omit<MemoryActivityEvent, "id"> & { at: string };

const memoryRecallResultSchema = strict(
  z
    .object({
      scope: memoryScopeSchema,
      manual: strict(
        z.object({
          content: z.string().min(1).max(6000).required(),
          updatedAt: z.string().required(),
        }),
      ),
      memories: z.array(memoryItemSchema).max(5).required(),
      candidateCount: z.natural(),
      partial: z.boolean(),
      skipped: z.boolean(),
    })
    .required(),
);
export const memoryRecallSchema = z.transform(z.any<unknown>(), (value) => {
  if (
    value &&
    typeof value === "object" &&
    "skipped" in value &&
    value.skipped !== undefined &&
    typeof value.skipped !== "boolean"
  )
    throw Error("MEMORY_INVALID_RESPONSE");
  return z.resolve(value, memoryRecallResultSchema, {}, true)[0];
});
export type MemoryGenerateInput = {
  operationId: string;
  expectedRevision: number;
  bankGeneration: number;
  source: MemoryItem["source"];
  text: string;
};
export const memoryUpdateInputSchema = strict(
  z
    .object({
      operationId: z
        .string()
        .pattern(/^[A-Za-z0-9_-]{8,128}$/)
        .required(),
      id: z
        .string()
        .pattern(/^[A-Za-z0-9_-]{1,128}$/)
        .required(),
      expectedVersion: z.natural().min(1).required(),
      expectedRevision: z.natural().required(),
      bankGeneration: z.natural().required(),
      category: z.union(["background", "preference", "habit"]).required(),
      content: z.string().min(1).max(6000).required(),
    })
    .required(),
);
export type MemoryUpdateInput = ReturnType<typeof memoryUpdateInputSchema>;

export const memoryDeleteInputSchema = strict(
  z
    .object({
      operationId: z
        .string()
        .pattern(/^[A-Za-z0-9_-]{8,128}$/)
        .required(),
      id: z
        .string()
        .pattern(/^[A-Za-z0-9_-]{1,128}$/)
        .required(),
      expectedVersion: z.natural().min(1).required(),
      expectedRevision: z.natural().required(),
      bankGeneration: z.natural().required(),
    })
    .required(),
);
export const memoryClearInputSchema = strict(
  z
    .object({
      operationId: z
        .string()
        .pattern(/^[A-Za-z0-9_-]{8,128}$/)
        .required(),
      expectedRevision: z.natural().required(),
      bankGeneration: z.natural().required(),
      confirmation: z.const("清空").required(),
    })
    .required(),
);
export type MemoryDeleteInput = ReturnType<typeof memoryDeleteInputSchema>;
export type MemoryClearInput = ReturnType<typeof memoryClearInputSchema>;

const profileChoices = z.union([z.array(z.string().min(1).max(60)).min(1).max(64).required()]);
const profileNotes = z.union([z.array(z.string().min(1).max(200)).min(1).max(64).required()]);
const profileValuesSchema = strict(
  z
    .object({
      region: profileChoices,
      province: profileChoices,
      base: profileChoices,
      branch: profileChoices,
      category: profileChoices,
      metrics: profileChoices,
      workNotes: profileNotes,
      style: z.union([
        z
          .array(z.union(["简洁概括", "适中说明", "详细展开"]))
          .min(1)
          .max(1)
          .required(),
      ]),
      format: profileChoices,
      styleNotes: profileNotes,
      order: z.union([
        z
          .array(z.union(["先看整体再看明细", "先看异常再看原因", "先看进度再看差距"]))
          .min(1)
          .max(1)
          .required(),
      ]),
      steps: profileChoices,
      habitNotes: profileNotes,
    })
    .required(),
);
const profileBinding = z
  .string()
  .pattern(/^[a-f0-9]{64}$/)
  .required();
export const memoryProfileSchema = strict(
  z
    .object({
      scope: memoryScopeSchema,
      state: memoryStateSchema,
      binding: profileBinding,
      version: z.natural().required(),
      status: z.union(["new", "done", "skipped", "later"]).required(),
      pendingId: z.string().pattern(/^[A-Za-z0-9_-]{8,128}$/),
      values: profileValuesSchema,
    })
    .required(),
);
export const memoryProfileInputSchema = strict(
  z
    .object({
      mode: z.union(["saved", "skipped", "later", "clear"]).required(),
      binding: profileBinding,
      expectedRevision: z.natural().required(),
      expectedVersion: z.natural().required(),
      bankGeneration: z.natural().required(),
      operationId: z
        .string()
        .pattern(/^[A-Za-z0-9_-]{8,128}$/)
        .required(),
      values: profileValuesSchema,
    })
    .required(),
);
export type MemoryProfileInput = ReturnType<typeof memoryProfileInputSchema>;
