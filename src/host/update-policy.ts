import type { Context } from "@deepseek-ai/cordis";
import type {} from "@deepseek-ai/dsh-client-connection";
import type {} from "@deepseek-ai/dsh-client-modules";
import { readFile, realpath } from "node:fs/promises";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { createUpdatePolicySource } from "./update-policy-source.ts";
import { pluginUpdateProcessIdentity } from "./plugin-update-controller.ts";
import { companyPackageNames } from "../shared/plugin-release.mjs";
import {
  updatePolicyPath,
  type PolicyRuntime,
  type PolicyChannel,
} from "../shared/update-policy.ts";

const observedSchema = z
  .object({
    page: z.string().uuid(),
    nonce: z.string().uuid(),
    modules: z
      .array(
        z
          .object({
            name: z.string().max(200),
            version: z.string().max(100),
            revision: z.string().max(200),
          })
          .strict(),
      )
      .max(100),
  })
  .strict();

export function mountUpdatePolicy(ctx: Context, directory: string, channel: PolicyChannel) {
  const pages = new Map<string, { nonce: string; expires: number; modules: Map<string, string> }>();
  const roots = new Map<string, string>();
  let closed = false;
  let ready = false;
  let denial = 0;
  const runtime = async (): Promise<PolicyRuntime> => {
    const plugins: PolicyRuntime["plugins"] = [];
    for (const name of source.packageNames()) {
      const matches = [...ctx.loader.entries()].filter(
        (e) => e.options.name === name && !e.disabled,
      );
      const entry = matches.length === 1 ? matches[0] : undefined;
      let host: string | null = null;
      let installed: string | null = null;
      let requiresClient = true;
      try {
        const base = entry?.parent.tree.ctx.baseUrl;
        const resolved = base && ctx.get("pluginPackages")?.packageOf(name, base);
        if (resolved) {
          const root = await realpath(resolved.dir);
          roots.set(name, root);
          const manifest = JSON.parse(await readFile(join(root, "package.json"), "utf8"));
          installed = typeof manifest.version === "string" ? manifest.version : null;
          requiresClient = Boolean(manifest.dsh?.client);
        }
        const fiber = entry?.fiber;
        if (entry && fiber?.state === 2) {
          const namespace = await entry.parent.tree.import(name);
          if (
            entry.fiber === fiber &&
            fiber.state === 2 &&
            ctx.registry.resolve(ctx.loader.unwrapExports(namespace)) === fiber.runtime?.callback
          ) {
            const stamp = namespace.pluginPackageVersion;
            if (stamp?.name === name && typeof stamp.version === "string") host = stamp.version;
          }
        }
      } catch {}
      const clients = [...pages.values()]
        .filter((page) => page.expires > Date.now())
        .map((page) => page.modules.get(name));
      const client = requiresClient
        ? clients.length > 0 && clients.every((version) => version === host)
          ? host
          : null
        : host;
      plugins.push({ packageName: name, host, client, installed, present: matches.length > 0 });
    }
    return {
      processIdentity: pluginUpdateProcessIdentity,
      desktopVersion: process.env.GEA_DESKTOP_VERSION ?? null,
      platform: process.platform,
      plugins,
    };
  };
  const source = createUpdatePolicySource({
    channel,
    cachePath: join(directory, `update-policy-${channel}.json`),
    runtime,
  });
  const refresh = async (force = false) => {
    await source.refresh(force);
    ready = true;
  };
  const assertAllowed = (ownerSource?: string) => {
    if (!ready) throw Error("UPDATE_POLICY_PENDING");
    const restriction = source
      .snapshot()
      .restrictions.find(
        (rule) =>
          rule.kind === "desktop" ||
          (rule.packageName &&
            (companyPackageNames.some((name) => name === rule.packageName) ||
              ownerSource === rule.packageName ||
              (ownerSource &&
                roots.has(rule.packageName) &&
                ownerSource.includes(roots.get(rule.packageName)! + "/")))),
      );
    if (restriction) {
      denial++;
      throw Object.assign(Error(`${restriction.reason} 请立即更新后重试。`), {
        code: "GEA_UPDATE_REQUIRED",
      });
    }
  };
  const release = ctx.connection.fetch.register({
    path: updatePolicyPath,
    methods: ["GET", "POST"],
    requestBody: "buffered",
    fetch: async (request: Request) => {
      try {
        if (closed) throw Error("UPDATE_POLICY_CLOSED");
        for (const [id, page] of pages) if (page.expires <= Date.now()) pages.delete(id);
        if (request.method === "POST") {
          const report = observedSchema.parse(await request.json());
          const page = pages.get(report.page);
          if (!page || page.nonce !== report.nonce)
            throw Error("UPDATE_POLICY_OBSERVATION_EXPIRED");
          const graph = ctx.get("clientModules")?.graph();
          if (new Set(report.modules.map((m) => m.name)).size !== report.modules.length)
            throw Error("UPDATE_POLICY_OBSERVATION_INVALID");
          const names = source.packageNames();
          for (const module of report.modules)
            if (
              !names.includes(module.name) ||
              !graph?.entries.some((e) => e.id === module.name && e.rev === module.revision)
            )
              throw Error("UPDATE_POLICY_OBSERVATION_INVALID");
          page.modules = new Map(report.modules.map((m) => [m.name, m.version]));
          await refresh();
          return Response.json({ ok: true });
        }
        const pageId = z.string().uuid().parse(new URL(request.url).searchParams.get("page"));
        if (!pages.has(pageId) && pages.size >= 100) throw Error("UPDATE_POLICY_TOO_MANY_PAGES");
        const page = pages.get(pageId) ?? { nonce: randomUUID(), expires: 0, modules: new Map() };
        page.expires = Date.now() + 60_000;
        pages.set(pageId, page);
        await refresh(new URL(request.url).searchParams.has("refresh"));
        return Response.json(
          { ...source.snapshot(), denial, packages: source.packageNames(), nonce: page.nonce },
          { headers: { "Cache-Control": "no-store" } },
        );
      } catch {
        return Response.json({ error: "UPDATE_POLICY_UNAVAILABLE" }, { status: 503 });
      }
    },
  });
  const timer = setInterval(() => {
    void refresh().catch(() => {});
  }, 15_000);
  timer.unref();
  void refresh().catch(() => {});
  return {
    async check(ownerSource?: string) {
      await refresh();
      assertAllowed(ownerSource);
    },
    assert: assertAllowed,
    dispose() {
      closed = true;
      source.dispose();
      clearInterval(timer);
      pages.clear();
      release();
    },
  };
}
