import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";

export function isCompanySourceUpgrade(previous, next) {
  const origin = "https://synear-gea.oss-cn-hangzhou.aliyuncs.com";
  const test = previous?.channel === "plugin-detail-test";
  const source = (pathPrefix) => ({
    channel: test ? "plugin-detail-test" : "stable",
    channelUrl:
      origin + pathPrefix + "channels/plugin-detail-" + (test ? "test" : "stable") + ".json",
    authenticationRef: "anonymous",
    allowed: [{ origin, pathPrefix }],
  });
  return (
    isDeepStrictEqual(previous, source("/plugin-release/")) &&
    isDeepStrictEqual(next, source("/plugin-release/0.4/"))
  );
}

export const previousWorkspaceBindings = ["geaEnvironments", "testPluginDistribution"];

export function companyWorkspaceConfig(workspace, profile, source, endpoints) {
  if (!["production", "test"].includes(workspace)) throw Error("GEA_WORKSPACE_INVALID");
  const channel = workspace === "test" ? "plugin-detail-test" : "stable";
  const channelUrl = new URL(source.channelUrl);
  if (!/\/plugin-detail-(stable|test)\.json$/.test(channelUrl.pathname))
    throw Error("GEA_WORKSPACE_SOURCE_INVALID");
  channelUrl.pathname = channelUrl.pathname.replace(
    /\/[^/]+$/,
    workspace === "test" ? "/plugin-detail-test.json" : "/plugin-detail-stable.json",
  );
  return {
    runtimeDir: join(profile, "gea"),
    environment: workspace,
    geaBaseUrl: endpoints[workspace] + "/",
    source: { ...source, channel, channelUrl: channelUrl.href },
  };
}
