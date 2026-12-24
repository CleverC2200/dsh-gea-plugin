import type { ToolSchema } from "@deepseek-ai/dsh-llm";

const DECIMAL_DESCRIPTION = "精确十进制字符串；null 或省略表示缺失，不补零。不传 JSON 浮点数。";
const DISPLAY_DESCRIPTIONS: Readonly<Record<string, string>> = {
  render_ui:
    "独立卡片用本工具，正文内联用 dsh-ui 围栏。表格、图表、排程、多条件筛选、透视或可编辑试算，先用 skill 加载 genui，按当前版本选择组件，同一内容只展示一次。客户端 action 返回 [genui-action]，按交互重新渲染。本地试算不提交，业务操作仍须授权和确认。",
  validate_dsh_ui:
    "输出 dsh-ui 围栏前校验复杂 spec（≥3 节点或含表格）。传 JSON 字符串或对象。按 next 执行：emit_fence 原样复制 native_fence_json 或 validated_json，emit_repaired_fence 原样复制 repaired_json，fix_and_revalidate 按诊断修正后重验。校验不核实业务数据和公式。",
};

export function businessToolDisplay(tool: ToolSchema, nativePage = false): ToolSchema {
  if (nativePage && tool.name === "gea_page") {
    const parameters = structuredClone(tool.parameters);
    const properties = parameters.properties as Record<string, unknown>;
    parameters.properties = {
      action: { type: "string", enum: ["snapshot"] },
      parameters: properties.parameters,
    };
    return {
      ...tool,
      description:
        "只读当前 Native 页面。action=snapshot 主动采集，先读摘要的行数和分页总数，按表名选择明细。历史引用用 page_reference_read。",
      parameters,
    };
  }
  if (tool.name !== "forecast_compute" && !DISPLAY_DESCRIPTIONS[tool.name]) return tool;
  const parameters = structuredClone(tool.parameters);
  if (tool.name === "forecast_compute") {
    const shorten = (value: unknown): void => {
      if (Array.isArray(value)) {
        value.forEach(shorten);
      } else if (value && typeof value === "object") {
        const record = value as Record<string, unknown>;
        if (record.description === DECIMAL_DESCRIPTION)
          record.description = "十进制字符串；null/省略为缺失，不补零，不传浮点。";
        Object.values(record).forEach(shorten);
      }
    };
    shorten(parameters);
  }
  if (tool.name === "render_ui") {
    const spec = (parameters.properties as Record<string, Record<string, unknown>>).spec;
    spec.description =
      "白名单组件树，传含 items 的 JSON 对象，不传序列化字符串。简单事实或明确要求纯文字时直接用正文。";
  }
  return {
    ...tool,
    description: DISPLAY_DESCRIPTIONS[tool.name] ?? tool.description,
    parameters,
  };
}
