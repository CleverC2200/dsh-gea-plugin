import { readFile, mkdir, writeFile, rename, rm } from "node:fs/promises";
import { dirname } from "node:path";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import {
  policyUrl,
  updatePolicySchema,
  evaluateUpdatePolicy,
  type PolicyRuntime,
  type PolicyChannel,
} from "../shared/update-policy.ts";

const cacheSchema = z
  .object({
    policy: updatePolicySchema,
    required: z.array(z.string()).max(200),
    lockedBy: z.record(z.string(), z.string()),
  })
  .strict();

export function createUpdatePolicySource(options: {
  channel: PolicyChannel;
  cachePath: string;
  runtime: () => Promise<PolicyRuntime>;
  fetch?: typeof fetch;
  now?: () => number;
}) {
  const now = options.now ?? Date.now;
  const lifetime = new AbortController();
  let cache: z.infer<typeof cacheSchema> | undefined;
  let initialized = false;
  let refreshAfter = 0;
  let active: Promise<ReturnType<typeof evaluateUpdatePolicy>> | undefined;
  let current: ReturnType<typeof evaluateUpdatePolicy> = { restrictions: [], required: [] };
  let error: string | null = null;
  let cached = false;
  let saved = "";
  let notPublished = false;
  const save = async () => {
    lifetime.signal.throwIfAborted();
    await mkdir(dirname(options.cachePath), { recursive: true, mode: 0o700 });
    const path = options.cachePath + "." + randomUUID() + ".tmp";
    try {
      await writeFile(path, JSON.stringify(cache) + "\n", { mode: 0o600 });
      lifetime.signal.throwIfAborted();
      await rename(path, options.cachePath);
    } finally {
      await rm(path, { force: true });
    }
  };
  async function refresh(force = false) {
    lifetime.signal.throwIfAborted();
    if (active) return active;
    active = (async () => {
      if (!initialized) {
        try {
          cache = cacheSchema.parse(JSON.parse(await readFile(options.cachePath, "utf8")));
          saved = JSON.stringify(cache);
          if (cache.policy.channel !== options.channel)
            throw Error("UPDATE_POLICY_CHANNEL_MISMATCH");
        } catch (failure) {
          if (!(failure instanceof Error && "code" in failure && failure.code === "ENOENT"))
            throw failure;
        }
        initialized = true;
      }
      if (force || now() >= refreshAfter) {
        try {
          const response = await (options.fetch ?? fetch)(policyUrl(options.channel), {
            cache: "no-store",
            redirect: "error",
            signal: AbortSignal.any([lifetime.signal, AbortSignal.timeout(5000)]),
          });
          let policy;
          if (response.status === 404 && !cache) {
            notPublished = true;
            error = null;
            refreshAfter = now() + 5000;
            return current;
          } else {
            if (!response.ok) throw Error("UPDATE_POLICY_FETCH_FAILED");
            const content = await response.text();
            if (content.length > 256 * 1024) throw Error("UPDATE_POLICY_TOO_LARGE");
            policy = updatePolicySchema.parse(JSON.parse(content));
          }
          if (policy.channel !== options.channel) throw Error("UPDATE_POLICY_CHANNEL_MISMATCH");
          if (
            cache &&
            (policy.revision < cache.policy.revision ||
              (policy.revision === cache.policy.revision &&
                JSON.stringify(policy) !== JSON.stringify(cache.policy)))
          )
            throw Error("UPDATE_POLICY_REVISION_INVALID");
          cache = { policy, required: cache?.required ?? [], lockedBy: cache?.lockedBy ?? {} };
          notPublished = false;
          error = null;
          cached = false;
          refreshAfter = now() + 15_000;
        } catch {
          lifetime.signal.throwIfAborted();
          error = "UPDATE_POLICY_UNAVAILABLE";
          cached = true;
          refreshAfter = now() + 5000;
          if (!cache) throw Error(error);
        }
      }
      if (!cache && notPublished && error === null) return current;
      if (!cache) throw Error("UPDATE_POLICY_UNAVAILABLE");
      const approved = cache;
      const runtime = await options.runtime();
      const awaitingRestart = runtime.processIdentity
        ? approved.required.filter((id) => approved.lockedBy[id] === runtime.processIdentity)
        : [];
      current = evaluateUpdatePolicy(approved.policy, runtime, approved.required, awaitingRestart);
      const lockedBy = Object.fromEntries(
        current.required.map((id) => [
          id,
          approved.lockedBy[id] ?? runtime.processIdentity ?? "unknown",
        ]),
      );
      const next = { policy: approved.policy, required: current.required, lockedBy };
      if (JSON.stringify(next) !== saved) {
        cache = next;
        await save();
        saved = JSON.stringify(next);
      }
      return current;
    })().finally(() => {
      active = undefined;
    });
    return active;
  }
  return {
    dispose: () => lifetime.abort(),
    refresh,
    snapshot: () => ({
      ...current,
      channel: options.channel,
      revision: cache?.policy.revision ?? null,
      cached,
      error,
    }),
    packageNames: () => [
      ...new Set(cache?.policy.plugins.filter((r) => r.enabled).map((r) => r.packageName) ?? []),
    ],
  };
}
