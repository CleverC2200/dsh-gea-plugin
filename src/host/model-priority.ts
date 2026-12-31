import companyDefaults from "../../desktop/company.config.json" with { type: "json" };
import { LlmError } from "@deepseek-ai/dsh-llm";
import type { Deployment, GeaModelRoute } from "./business.ts";

export const AUTO_MODEL = "gea-auto";
export const AUTO_MODEL_NAME = "自动";

type ModelMenu = Pick<GeaModelRoute, "models" | "names">;

export function modelMenu(route: ModelMenu): ModelMenu {
  return {
    models: [AUTO_MODEL, ...route.models.filter((id) => id !== AUTO_MODEL)],
    names: { ...route.names, [AUTO_MODEL]: AUTO_MODEL_NAME },
  };
}

function localPriority(config: Deployment, route: GeaModelRoute) {
  const priority = config.analysisModelPriority ?? companyDefaults.analysis.modelPriority;
  const available = new Set(route.models);
  available.delete(AUTO_MODEL);
  return [...new Set(priority)].filter((id) => available.has(id));
}

export function automaticContextWindow(config: Deployment, route: GeaModelRoute) {
  let minimum: number | undefined;
  for (const id of localPriority(config, route)) {
    const size = route.contextWindows?.[id];
    if (size === undefined) return undefined;
    minimum = minimum === undefined ? size : Math.min(minimum, size);
  }
  return minimum;
}

const cooldownMs = 5 * 60 * 1000;

export class ModelCooldowns {
  private readonly failures = new Map<string, "once" | number>();

  available(consumer: string, model: string) {
    const key = JSON.stringify([consumer, model]);
    const until = this.failures.get(key);
    if (typeof until !== "number") return true;
    if (Date.now() < until) return false;
    this.failures.delete(key);
    return true;
  }

  fail(consumer: string, model: string) {
    const key = JSON.stringify([consumer, model]);
    if (!this.available(consumer, model)) return;
    this.failures.set(key, this.failures.has(key) ? Date.now() + cooldownMs : "once");
  }

  succeed(consumer: string, model: string) {
    this.failures.delete(JSON.stringify([consumer, model]));
  }
}

export class AutomaticModels {
  private remaining?: string[];
  private consumer?: string;
  current?: string;

  constructor(
    private readonly config: Deployment,
    private readonly cooldowns: ModelCooldowns,
  ) {}

  failed() {
    if (this.consumer && this.current) this.cooldowns.fail(this.consumer, this.current);
  }

  succeeded() {
    if (this.consumer && this.current) this.cooldowns.succeed(this.consumer, this.current);
  }

  select(route: GeaModelRoute, retryWithoutTools: boolean): string {
    this.consumer ??= route.agentCode;
    if (this.consumer !== route.agentCode)
      throw new LlmError("当前业务身份已变化，请重新发送。", "GEA_MODEL_CONSUMER_CHANGED");
    if (retryWithoutTools && this.current) return this.current;
    this.remaining ??= localPriority(this.config, route);
    this.remaining = this.remaining.filter((id) => route.models.includes(id));
    const authorized = this.remaining.length;
    this.remaining = this.remaining.filter((id) => this.cooldowns.available(route.agentCode, id));
    if (authorized && !this.remaining.length)
      throw new LlmError(
        "自动候选模型连续请求失败，正在冷却。请稍后重试或手动选择模型。",
        "GEA_AUTO_MODELS_COOLING",
      );
    this.current = this.remaining.shift();
    if (!this.current)
      throw new LlmError(
        "当前业务没有可用的自动候选模型，请手动选择已授权的模型。",
        "MODEL_NOT_FOUND",
      );
    return this.current;
  }

  get hasNext() {
    return Boolean(this.remaining?.length);
  }
}
