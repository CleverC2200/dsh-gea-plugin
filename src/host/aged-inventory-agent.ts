import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import type { Context } from "@deepseek-ai/cordis";
import type {} from "dsh-agent-manage/business-resources";
import type { CapabilityContract } from "../capability/contract.ts";
import { installPromptProfile } from "./prompt-policy.ts";

import { AGED_INVENTORY_AGENT_CODE } from "./aged-openbkn-contract.ts";

export { AGED_INVENTORY_AGENT_CODE } from "./aged-openbkn-contract.ts";

const manifest = z.object({
  schemaVersion: z.literal(1),
  prompt: z.literal("prompt.md"),
  skills: z
    .array(
      z.object({
        name: z.string().regex(/^aged-inventory-[a-z-]+$/),
        enabled: z.boolean(),
        entry: z.string(),
      }),
    )
    .min(1),
});

export async function mountAgedInventoryAgent(
  ctx: Pick<Context, "effect" | "agentResources">,
): Promise<CapabilityContract | undefined> {
  let source: URL;
  let raw: string;
  try {
    source = new URL(
      "./business-resources/aged-inventory/profile.json",
      import.meta.resolve("dsh-agent-manage/package.json"),
    );
    raw = await readFile(source, "utf8");
  } catch (error) {
    if (
      error instanceof Error &&
      "code" in error &&
      (error.code === "ENOENT" || error.code === "ERR_MODULE_NOT_FOUND")
    )
      return undefined;
    throw error;
  }

  const config = manifest.parse(JSON.parse(raw));
  const enabled = config.skills.filter((skill) => skill.enabled);
  const skills = enabled.map((skill) => skill.name);
  if (
    new Set(skills).size !== skills.length ||
    enabled.some((skill) => skill.entry !== `skills/${skill.name}/SKILL.md`)
  )
    throw Error("AGED_INVENTORY_SKILL_MANIFEST_INVALID");

  const label = "大日期库存 Agent";
  const description = "通过对话查询大日期库存，按需加载筛选、分析和分支取证 Skill。";
  const profile = { label, consumerCode: AGED_INVENTORY_AGENT_CODE, skills };
  const release = await ctx.agentResources.register([
    {
      id: AGED_INVENTORY_AGENT_CODE,
      label,
      description,
      root: fileURLToPath(new URL("./", source)),
      prompt: config.prompt,
      publishPreset: true,
      profile,
      skillFiles: Object.fromEntries(enabled.map((skill) => [skill.name, skill.entry])),
    },
  ]);
  ctx.effect(() => release);
  ctx.effect(() => installPromptProfile(AGED_INVENTORY_AGENT_CODE, profile));

  return {
    id: AGED_INVENTORY_AGENT_CODE,
    label,
    data: { consumerCode: AGED_INVENTORY_AGENT_CODE, tables: [], rules: [] },
    maxEffect: "view",
    skills,
    routing: { keywords: [], summary: description },
  };
}
