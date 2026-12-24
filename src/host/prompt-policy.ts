import { currentShortageResource } from "./current-shortage-contract.ts";
import { AGED_INVENTORY_AGENT_CODE, AGED_OPENBKN_TOOL } from "./aged-openbkn-contract.ts";
import policy from "../../presets/execution-policy.json" with { type: "json" };

export const PROMPT_VERSION = policy.version;
export const PROMPT_BUDGET = {
  system: 2200,
  tools: 10000,
  initial: 16000,
  target: 12000,
  result: 6000,
} as const;
export type PromptProfile = {
  label: string;

  presetName?: string;
  description?: string;
  consumerCode: string;
  skills: string[];
  crossConsumers?: string[];
};
export const PROFILES: Readonly<Record<string, PromptProfile>> = policy.profiles;
export function profileFor(preset: string | undefined): PromptProfile | undefined {
  return preset ? PROFILES[preset] : undefined;
}

const mountedProfiles = new Set<string>();

export function installPromptProfile(preset: string, profile: PromptProfile): () => void {
  if (mountedProfiles.has(preset)) throw Error("PROMPT_PROFILE_ALREADY_MOUNTED");
  const previous = policy.profiles[preset as keyof typeof policy.profiles];
  if (previous && previous.consumerCode !== profile.consumerCode)
    throw Error("PROMPT_PROFILE_IDENTITY_MISMATCH");
  const profiles: Record<string, PromptProfile> = policy.profiles;
  mountedProfiles.add(preset);
  profiles[preset] = profile;
  let mounted = true;
  return () => {
    if (!mounted) return;
    mounted = false;
    mountedProfiles.delete(preset);
    if (profiles[preset] === profile) {
      if (previous) profiles[preset] = previous;
      else delete profiles[preset];
    }
  };
}

const CORE_TOOLS = ["gea_capabilities", "gea_evidence_read", "gea_visible_workbench_context"];
export function allowedTools(profile: PromptProfile, pageTool?: string): Set<string> {
  const names = new Set(CORE_TOOLS);
  if (profile.consumerCode === "aps" && profile === PROFILES["gea-html-inventory-apsplan"])
    names.add("gea_warning_read");
  if (profile.consumerCode === "aps" && profile.skills.includes("plan-operations-daily-report"))
    names.add("plan_daily_report");
  if (profile.consumerCode === AGED_INVENTORY_AGENT_CODE) names.add(AGED_OPENBKN_TOOL);
  if (currentShortageResource(profile.consumerCode)) names.add("gea_current_shortage");
  if (profile.consumerCode === "base-safety-stock") names.add("gea_base_inventory");
  if (profile.consumerCode === "branch-inventory") names.add("gea_branch_inventory");
  if (profile.consumerCode === "order") {
    names.add("gea_order_kpi");
    names.add("gea_order_amendment");
    names.add("gea_order_ontime");
  }
  for (const name of [
    "skill",
    "skill_reference_read",
    "forecast_compute",
    "render_ui",
    "validate_dsh_ui",
    "visualize",
    "sidebar_open",
  ])
    names.add(name);
  if (pageTool) names.add(pageTool);
  if (pageTool === "gea_workbench_apply") names.add("gea_page");
  if (pageTool === "gea_page") names.add("gea_plugin_page_apply");
  if (profile === PROFILES["gea-readonly"]) names.add("gea_sales_plan_read");
  return names;
}

export function promptMeasurement(system: string, tools: readonly unknown[], extras = "") {
  const definitions = JSON.stringify(tools);
  return {
    version: PROMPT_VERSION,
    systemChars: system.length,
    toolsChars: definitions.length,
    extraChars: extras.length,
    totalChars: system.length + definitions.length + extras.length,
    utf8Bytes: Buffer.byteLength(system + definitions + extras),
    tokenSource: "unavailable" as const,
  };
}

export const TOOL_DESCRIPTIONS: Readonly<Record<string, string>> = {
  gea_sales_plan_read:
    "在线销售计划只读：实时审批、日志、操作前版本或用户指定的在线数据。提报/计划结果走授权Hive Cube，不作替代。周期先periods取periodId；在线汇总用aggregate；baseName是基地。金额/ID保持精确，注明覆盖。versionSkus首次用versionId及pageSize；未读完时将返回的nextQuery原样作为query续读，直到nextQuery=null。",
  gea_visible_workbench_context:
    "读取当前销售工作台中与 focus 相关的可见证据。只用于用户引用当前页面的任务，结果不是全量。没有页面时不要重复调用；独立范围查询直接走数据工具。",
  gea_page:
    "用户问现在、当前页、翻页后用 action=snapshot 主动采集当前视图，不刷新业务。问行数时先省略 parameters，区分当前行数和分页总数。多表按名称选表号，按 readRows 取列或 fileRead 让程序处理选定范围。历史引用用 page_reference_read。Native 页仅允许 snapshot。HTML 的 context 仅为已上报摘要，focus 收窄范围。仅执行实际声明的 refresh/filter 动作；parameters 为 JSON 字符串。元素操作先读 apply 目录。",
};
