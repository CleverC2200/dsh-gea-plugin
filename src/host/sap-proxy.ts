import type { SapFreezeAction } from "./sap-material-freeze.ts";

export async function sapRequest(
  url: string,
  auth: { token: string; tenantId?: string },
  plant: string,
  sku: string,
  signal: AbortSignal,
  request: typeof fetch,
  action?: SapFreezeAction,
) {
  signal.throwIfAborted();
  try {
    if (url !== "https://gea.synear.cn:4443/gea-warning/client" || auth.tenantId !== "0")
      throw Error();
    const response = await request(url, {
      method: "POST",
      redirect: "error",
      signal: AbortSignal.any([signal, AbortSignal.timeout(action ? 24000 : 16000)]),
      headers: {
        "X-Access-Token": auth.token,
        "X-Tenant-Id": auth.tenantId,
        "X-GEA-Environment": "production",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ operation: action ? "sap-change" : "sap-status", plant, sku, action }),
    });
    const body = await response.json();
    signal.throwIfAborted();
    const value = body?.value;
    if (
      !response.ok ||
      body?.ok !== true ||
      value?.plant !== plant ||
      value?.sku !== sku ||
      typeof value.code !== "string" ||
      !/^[A-Z0-9]{0,2}$/u.test(value.code)
    )
      throw Error();
    const code: string = value.code;
    if (action) {
      if (
        (value.kind !== "updated" && value.kind !== "unchanged") ||
        code !== (action === "freeze" ? "04" : "")
      )
        throw Error();
      return { kind: value.kind as "updated" | "unchanged", plant, sku, code };
    }
    if (value.kind !== "confirmed") throw Error();
    return {
      kind: "confirmed" as const,
      plant,
      code,
      ...(value.canChange === true && (code === "" || code === "04")
        ? { canChange: true as const }
        : {}),
    };
  } catch {
    signal.throwIfAborted();
    if (action) throw Error("SAP 未确认变更，请重新查询状态");
    return { kind: "failed" as const, plant };
  }
}

export async function requestSapDaily(
  url: string,
  auth: { token: string; tenantId?: string },
  payload: Record<string, unknown>,
  signal: AbortSignal,
  request: typeof fetch,
) {
  if (url !== "https://gea.synear.cn:4443/gea-warning/client" || auth.tenantId !== "0")
    throw Error("SAP 环境无效");
  const response = await request(url, {
    method: "POST",
    redirect: "error",
    signal: AbortSignal.any([signal, AbortSignal.timeout(28000)]),
    headers: {
      "Content-Type": "application/json",
      "X-Access-Token": auth.token,
      "X-Tenant-Id": "0",
      "X-GEA-Environment": "production",
    },
    body: JSON.stringify(payload),
  });
  const result = await response.json();
  if (!response.ok || result?.ok !== true || !result.value)
    throw Error("SAP 批次未确认，请刷新后核对");
  signal.throwIfAborted();
  return result.value;
}
