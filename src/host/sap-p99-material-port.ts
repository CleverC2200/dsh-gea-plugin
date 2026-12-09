import {
  sapPlantStatusQuery,
  sapPlantStatusUpdate,
  type SapMaterial,
} from "./sap-material-freeze.ts";

type SapConfiguration = {
  queryUrl: string;
  updateUrl: string;
  username: string;
  password: string;
};

function endpoint(raw: string) {
  const url = new URL(raw);
  if (
    !["http:", "https:"].includes(url.protocol) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  )
    throw Error("SAP P99 接口地址无效");
  return url;
}

export function createM099SapPort(config: SapConfiguration, request: typeof fetch = fetch) {
  const query = endpoint(config.queryUrl);
  const update = endpoint(config.updateUrl);
  if (query.origin !== update.origin || query.pathname === update.pathname)
    throw Error("SAP P99 查询与更新地址配置无效");
  if (!config.username || config.username.includes(":") || !config.password)
    throw Error("SAP P99 固定鉴权配置不完整");
  const authorization =
    "Basic " + Buffer.from(config.username + ":" + config.password, "utf8").toString("base64");

  async function call(url: URL, body: ReturnType<typeof sapPlantStatusQuery>): Promise<unknown> {
    if (body.IV_WERKS !== "M099") throw Error("当前联调仅支持 M099 基地");
    let response: Response;
    try {
      response = await request(url, {
        method: "POST",
        redirect: "error",
        signal: AbortSignal.timeout(12000),
        headers: { "Content-Type": "application/json", Authorization: authorization },
        body: JSON.stringify(body),
      });
    } catch {
      throw Error("SAP P99 接口连接失败");
    }
    if (response.status === 401 || response.status === 403) throw Error("SAP P99 鉴权失败");
    if (!response.ok) throw Error("SAP P99 接口响应异常");
    return response.json().catch(() => {
      throw Error("SAP P99 接口返回格式无效");
    });
  }

  return {
    query: (material: SapMaterial) => call(query, sapPlantStatusQuery(material)),
    async update(
      material: SapMaterial,
      _expectedStatus: Parameters<typeof sapPlantStatusUpdate>[1],
      nextStatus: Parameters<typeof sapPlantStatusUpdate>[1],
    ) {
      const reply = await call(update, sapPlantStatusUpdate(material, nextStatus));
      if (typeof reply === "object" && reply !== null && "EV_SUCCESS" in reply) {
        if (reply.EV_SUCCESS === "S") return;
        if (reply.EV_SUCCESS === "E")
          return { kind: "rejected" as const, message: "SAP P99 拒绝更新 M099 物料状态" };
      }
      throw Error("SAP P99 更新结果待核实");
    },
  };
}
