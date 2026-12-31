import registry from "./supported-cores.json" with { type: "json" };
import { execFileSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import { join } from "node:path";

export const supportedCores = registry;
const legacyCores = registry.filter((core) => core.version.startsWith("0.2."));
const rc = registry.find(
  (core) =>
    core.version === "0.4.0-rc.1" && core.head === "8f9cd993bccded99b4b01fe517f3823dfc61a1f5",
);
export const coreIdentity = ({ head, version }) => ({ head, version });
export function findSupportedCore(identity) {
  return registry.find(
    (core) => core.head === identity?.head && core.version === identity?.version,
  );
}
export function deliveryCores(identity) {
  const core = findSupportedCore(identity);
  if (!core) return [];
  if (core === rc) return [core];
  return legacyCores.includes(core) ? legacyCores : [];
}
export function sdkVersion(core, name) {
  if (core.version === rc?.version) return core.sdk[name];
  return core.sdk[name] ?? (/^@deepseek-ai\/dsh(?:-|$)/.test(name) ? core.version : undefined);
}
export function sdkPeerRange(name, identity) {
  const targets = identity === undefined ? legacyCores : deliveryCores(identity);
  const versions = targets.map((core) => sdkVersion(core, name));
  return versions.length && versions.every(Boolean)
    ? [...new Set(versions)].join(" || ")
    : undefined;
}
export function validSdkPeers(manifest, identity) {
  const peers = manifest.peerDependencies ?? {};
  const engine = manifest.engines?.dsh;
  const target = identity ?? (engine && engine === rc?.version ? rc : undefined);
  if (target && !deliveryCores(target).length) return false;
  if (engine && engine !== rc?.version && !legacyCores.some((core) => core.version === engine))
    return false;
  if (rc && (engine === rc.version || target?.version === rc.version)) {
    if (target?.head !== rc.head || engine !== rc.version || !peers["@deepseek-ai/cordis"])
      return false;
  }
  return Object.entries(peers).every(
    ([name, range]) =>
      !name.startsWith("@deepseek-ai/") ||
      (typeof range === "string" && range === sdkPeerRange(name, target)),
  );
}
export function supportsRegisteredCores(manifest) {
  const targets = manifest.supportedCores;
  const cores = deliveryCores(manifest.core);
  return Boolean(
    cores.length &&
    Array.isArray(targets) &&
    targets.length === cores.length &&
    cores.every(
      (core) =>
        targets.filter((target) => target.head === core.head && target.version === core.version)
          .length === 1,
    ),
  );
}

export async function readSupportedCore(core) {
  const head = execFileSync("git", ["-C", core, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
  const cli = JSON.parse(await readFile(join(core, "apps/cli/package.json"), "utf8"));
  const registered = findSupportedCore({ head, version: cli.version });
  if (!registered) throw Error("FIXED_OFFICIAL_INPUT_REQUIRED: unregistered Core head/version");
  const { verifyOfficialSource } =
    await import("../../dsh-agent-manage/scripts/prepare-official-sdk.mjs");
  verifyOfficialSource(core, { coreHead: head });
  return registered;
}
