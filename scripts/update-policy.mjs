import { createHmac } from "node:crypto";
import { readFile } from "node:fs/promises";
import { parseArgs } from "node:util";
import { pathToFileURL } from "node:url";
import { resolve } from "node:path";
import { tmpdir } from "node:os";
import { withFileLock } from "@deepseek-ai/dsh-atomic-write";
import { updatePolicySchema, policyUrl } from "../src/shared/update-policy.ts";
import semver from "semver";
import { parsePluginChannel } from "../src/shared/plugin-release.mjs";
import { parse as parseYaml } from "yaml";
import {
  companyWindowsUpdateUrl,
  certumWindowsUpdateUrl,
} from "./windows-complete-local/signing.mjs";
import { companyMacUpdateUrl } from "./mac-complete-local/signing.mjs";

export async function verifyPolicyTargets(policy, send = fetch) {
  const read = async (url, yaml = false) => {
    if (new URL(url).origin !== "https://synear-gea.oss-cn-hangzhou.aliyuncs.com")
      throw Error("UPDATE_POLICY_TARGET_ORIGIN_INVALID");
    const response = await send(url, {
      cache: "no-store",
      redirect: "error",
      signal: AbortSignal.timeout(15000),
    });
    if (!response.ok) throw Error("UPDATE_POLICY_TARGET_UNAVAILABLE");
    return yaml ? parseYaml(await response.text()) : response.json();
  };
  const usable = (rules, version) =>
    semver.valid(version) &&
    rules.every(
      (rule) =>
        semver.gte(version, rule.minimumVersion) && !rule.restrictedVersions.includes(version),
    );
  const desktop = policy.desktop.filter((r) => r.enabled);
  if (desktop.length) {
    for (const platform of ["win32", "darwin"]) {
      const rules = desktop.filter((rule) => rule.platform === "all" || rule.platform === platform);
      if (!rules.length) continue;
      const urls =
        platform === "win32"
          ? [
              { url: new URL("nightly.yml", companyWindowsUpdateUrl), target: false },
              { url: new URL("nightly.yml", certumWindowsUpdateUrl), target: true },
            ]
          : [{ url: new URL("nightly-mac.yml", companyMacUpdateUrl), target: true }];
      for (const { url, target } of urls) {
        const manifest = await read(url.href, true);
        if (!semver.valid(manifest?.version) || (target && !usable(rules, manifest.version)))
          throw Error("UPDATE_POLICY_DESKTOP_TARGET_UNAVAILABLE");
        if (
          !manifest.files?.some(
            (file) =>
              typeof file.url === "string" &&
              file.url.endsWith(platform === "win32" ? ".exe" : ".zip"),
          )
        )
          throw Error("UPDATE_POLICY_PLATFORM_UNAVAILABLE");
      }
    }
  }
  const plugins = policy.plugins.filter((r) => r.enabled);
  if (plugins.length) {
    const channelName = policy.channel === "stable" ? "plugin-detail-stable" : "plugin-detail-test";
    const envelope = await read(
      `https://synear-gea.oss-cn-hangzhou.aliyuncs.com/plugin-release/channels/${channelName}.json`,
    );
    const channel = parsePluginChannel(
      JSON.parse(Buffer.from(envelope.payloadBase64, "base64").toString("utf8")),
    );
    if (channel.channel !== (policy.channel === "stable" ? "stable" : "plugin-detail-test"))
      throw Error("UPDATE_POLICY_CHANNEL_MISMATCH");
    const references = [
      ...channel.releases,
      ...(channel.companionReleases ?? []),
      ...(channel.optionalReleases ?? []),
      ...(channel.managedReleases ?? []),
    ];
    for (const name of new Set(plugins.map((r) => r.packageName))) {
      const reference = references.find((r) => r.name === name);
      if (!reference) throw Error("UPDATE_POLICY_PLUGIN_TARGET_UNAVAILABLE");
      const target = await read(reference.url);
      if (
        target.name !== name ||
        !usable(
          plugins.filter((r) => r.packageName === name),
          target.version,
        )
      )
        throw Error("UPDATE_POLICY_PLUGIN_TARGET_UNAVAILABLE");
    }
  }
}

export async function publishUpdatePolicy(
  input,
  { store, publish = false, verify = verifyPolicyTargets },
) {
  const policy = updatePolicySchema.parse(input);
  const key = `update-policy/${policy.channel}.json`;
  const previous = await store.read(key);
  const bytes = Buffer.from(JSON.stringify(policy, null, 2) + "\n");
  if (previous) {
    const prior = updatePolicySchema.parse(JSON.parse(previous.bytes));
    if (prior.channel !== policy.channel) throw Error("UPDATE_POLICY_CHANNEL_MISMATCH");
    if (JSON.stringify(prior) === JSON.stringify(policy))
      return { status: "unchanged", channel: policy.channel, revision: policy.revision };
    if (policy.revision <= prior.revision) throw Error("UPDATE_POLICY_REVISION_MUST_INCREASE");
    if (!previous.etag) throw Error("UPDATE_POLICY_ETAG_REQUIRED");
  }
  await verify(policy);
  if (!publish)
    return {
      status: "preview",
      channel: policy.channel,
      revision: policy.revision,
      previousRevision: previous ? JSON.parse(previous.bytes).revision : null,
      enabled: [...policy.desktop, ...policy.plugins].filter((r) => r.enabled).map((r) => r.id),
    };
  await store.put(key, bytes, previous?.etag);
  const observed = await store.read(key);
  if (!observed?.bytes.equals(bytes)) throw Error("UPDATE_POLICY_PUBLICATION_UNCONFIRMED");
  return {
    status: "published",
    channel: policy.channel,
    revision: policy.revision,
    url: policyUrl(policy.channel),
  };
}

export function updatePolicyStore(environment = process.env, send = fetch) {
  async function request(method, key, body, etag) {
    if (!/^update-policy\/(stable|test)\.json$/.test(key)) throw Error("UPDATE_POLICY_KEY_INVALID");
    const headers = {};
    if (body) {
      if (!environment.OSS_ACCESS_KEY_ID || !environment.OSS_ACCESS_KEY_SECRET)
        throw Error("UPDATE_POLICY_OSS_CREDENTIALS_REQUIRED");
      headers["Content-Type"] = "application/json";
      headers["Cache-Control"] = "no-store";
      headers["x-oss-object-acl"] = "public-read";
      if (!etag) headers["x-oss-forbid-overwrite"] = "true";
    }
    if (body || (environment.OSS_ACCESS_KEY_ID && environment.OSS_ACCESS_KEY_SECRET)) {
      headers.Date = new Date().toUTCString();
      const canonical = body
        ? (etag ? "" : "x-oss-forbid-overwrite:true\n") + "x-oss-object-acl:public-read\n"
        : "";
      const signature = createHmac("sha1", environment.OSS_ACCESS_KEY_SECRET)
        .update(
          `${method}\n\n${body ? "application/json" : ""}\n${headers.Date}\n${canonical}/synear-gea/${key}`,
        )
        .digest("base64");
      headers.Authorization = `OSS ${environment.OSS_ACCESS_KEY_ID}:${signature}`;
    }
    const response = await send(`https://synear-gea.oss-cn-hangzhou.aliyuncs.com/${key}`, {
      method,
      headers,
      body,
      cache: "no-store",
      redirect: "error",
      signal: AbortSignal.timeout(15000),
    });
    if (method === "GET" && response.status === 404) return null;
    if (response.status === 403 && !headers.Authorization)
      throw Error(
        "UPDATE_POLICY_READ_FORBIDDEN: provide OSS credentials to inspect unpublished policy",
      );
    if (!response.ok) throw Error(`UPDATE_POLICY_OSS_HTTP_${response.status}`);
    return { bytes: Buffer.from(await response.arrayBuffer()), etag: response.headers.get("etag") };
  }
  return {
    read: (key) => request("GET", key),
    put: (key, bytes, etag) =>
      withFileLock(
        resolve(
          tmpdir(),
          `gea-update-policy-${process.getuid?.() ?? "user"}-${key.split("/").at(-1)}`,
        ),
        async () => {
          const current = await request("GET", key);
          if ((current?.etag ?? undefined) !== etag)
            throw Error("UPDATE_POLICY_PUBLICATION_CONFLICT");
          return request("PUT", key, bytes, etag);
        },
        { waitMs: 1000 },
      ),
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const { values } = parseArgs({
    options: {
      file: { type: "string" },
      publish: { type: "boolean", default: false },
      check: { type: "boolean", default: false },
    },
  });
  if (!values.file) throw Error("UPDATE_POLICY_FILE_REQUIRED");
  const policy = updatePolicySchema.parse(JSON.parse(await readFile(values.file, "utf8")));
  if (values.check && values.publish) throw Error("UPDATE_POLICY_COMMAND_CONFLICT");
  if (values.check)
    console.log(
      JSON.stringify({ status: "validated", channel: policy.channel, revision: policy.revision }),
    );
  else
    console.log(
      JSON.stringify(
        await publishUpdatePolicy(policy, { store: updatePolicyStore(), publish: values.publish }),
      ),
    );
}
