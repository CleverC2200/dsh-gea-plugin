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

export function automaticContextWindow(route: GeaModelRoute) {
  const windows = route.models.map((id) => route.contextWindows?.[id]);
  if (!windows.length || windows.some((size) => size === undefined)) return undefined;
  return Math.min(...windows.filter((size) => size !== undefined));
}

function localPriority(config: Deployment, route: GeaModelRoute) {
  const preferred = config.analysisModelPriority?.length
    ? config.analysisModelPriority
    : [config.analysisModel];
  const available = new Set(route.models);
  available.delete(AUTO_MODEL);
  return [...new Set([...preferred, ...available])].filter((id) => available.has(id));
}

export class AutomaticModels {
  private remaining?: string[];
  private consumer?: string;
  current?: string;

  constructor(private readonly config: Deployment) {}

  select(route: GeaModelRoute, retryWithoutTools: boolean): string {
    this.consumer ??= route.agentCode;
    if (this.consumer !== route.agentCode)
      throw new LlmError("当前业务身份已变化，请重新发送。", "GEA_MODEL_CONSUMER_CHANGED");
    if (retryWithoutTools && this.current) return this.current;
    this.remaining ??= localPriority(this.config, route);
    this.remaining = this.remaining.filter((id) => route.models.includes(id));
    this.current = this.remaining.shift();
    if (!this.current) throw new LlmError("当前业务没有可用的 GEA 模型。", "MODEL_NOT_FOUND");
    return this.current;
  }

  get hasNext() {
    return Boolean(this.remaining?.length);
  }
}
