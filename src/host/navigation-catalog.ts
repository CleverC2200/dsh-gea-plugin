import z from "@deepseek-ai/schemastery";
import type { Context } from "@deepseek-ai/cordis";
import type { CapabilityRegistry } from "../capability/registry.ts";
import { PROFILES } from "./prompt-policy.ts";
import type {
  BusinessNavigationCatalog,
  BusinessNavigationAgent,
  BusinessNavigationDomain,
} from "@cleverc2200/dsh-agent-workbench/client";

const agents = z
  .array(
    z
      .object({
        id: z.string().required(),
        agentCode: z.string(),
        agentName: z.string(),
        businessDomain: z.string(),
      })
      .required(),
  )
  .required();
const domains = z
  .array(
    z
      .object({
        value: z.string().required(),
        text: z.string().required(),
        description: z.string(),
      })
      .required(),
  )
  .required();

export function navigationAgents(value: unknown): BusinessNavigationAgent[] {
  try {
    const parsed: ReturnType<typeof agents> = z.resolve(value, agents, {})[0];
    return parsed.map((item) => ({
      id: item.id,
      agentCode: item.agentCode ?? null,
      agentName: item.agentName ?? null,
      businessDomain: item.businessDomain ?? null,
    }));
  } catch {
    throw Error("NAVIGATION_INVALID_RESPONSE");
  }
}

export function navigationDomains(value: unknown): BusinessNavigationDomain[] {
  try {
    const parsed: ReturnType<typeof domains> = z.resolve(value, domains, {})[0];
    return parsed.map((item) => ({
      value: item.value,
      text: item.text,
      description: item.description ?? null,
    }));
  } catch {
    throw Error("NAVIGATION_INVALID_RESPONSE");
  }
}

export async function withConversationPresets(
  ctx: Pick<Context, "agentResources" | "get" | "logger">,
  registry: CapabilityRegistry,
  catalog: BusinessNavigationCatalog,
  signal: AbortSignal,
): Promise<BusinessNavigationCatalog> {
  signal.throwIfAborted();
  const consumers = new Set(catalog.agents.map((agent) => agent.agentCode));
  const candidates = Object.entries(PROFILES).filter(([, profile]) => {
    if (!consumers.has(profile.consumerCode)) return false;
    const contract = registry.byConsumer(profile.consumerCode);
    return contract && !contract.view && !contract.data?.mock;
  });
  if (!candidates.length) return catalog;
  const registryPresets:
    | { resolve(id: string): Promise<{ id: string; broken?: string }> }
    | undefined = ctx.get("agentPresets");
  if (!registryPresets) return catalog;
  const resources = await ctx.agentResources.list({ signal }).catch(() => {
    signal.throwIfAborted();
    ctx.logger.warn("GEA_NAVIGATION_PRESETS_UNAVAILABLE");
    return [];
  });
  signal.throwIfAborted();
  const ready = new Set(
    resources
      .filter(
        (resource) =>
          resource.kind === "prompt" && resource.installed && resource.enabled && !resource.error,
      )
      .map((resource) => resource.id),
  );
  const published = await Promise.all(
    candidates.map(async ([id, profile]) => {
      if (!ready.has(id)) return;
      const preset = await registryPresets.resolve(id).catch(() => undefined);
      if (preset?.id === id && !preset.broken && PROFILES[id] === profile)
        return { id, code: profile.consumerCode };
    }),
  );
  signal.throwIfAborted();
  const byConsumer = new Map<string, string | null>();
  for (const item of published) {
    if (item) byConsumer.set(item.code, byConsumer.has(item.code) ? null : item.id);
  }
  return {
    ...catalog,
    agents: catalog.agents.map((agent) => {
      const conversationPreset = agent.agentCode && byConsumer.get(agent.agentCode);
      return conversationPreset ? { ...agent, conversationPreset } : agent;
    }),
  };
}
