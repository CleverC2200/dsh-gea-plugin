import { mountPendingRecovery } from "./pending-input-client.tsx";
import { mountCompanyFeedback } from "./company-feedback-client.tsx";
import { mountAnswerVisibility } from "./ai-answer-visibility-client.tsx";
import { mountPluginUpdatesClient } from "./plugin-detail-updates.tsx";
import { mountAnswerFeedbackStatus } from "./ai-answer-feedback-client.tsx";
import type { BusinessNavigationCatalog } from "@cleverc2200/dsh-agent-workbench/client";
import type { Context } from "@deepseek-ai/cordis";
import type {} from "@deepseek-ai/dsh-api-remotes/client";
import type {} from "@deepseek-ai/dsh-client-ui-renderer/client";
import type {} from "@deepseek-ai/dsh-client-locale/client";
import type {} from "@deepseek-ai/dsh-client-ui-theme/client";
import { provideDraftOwners } from "./draft-owners.ts";
import { createBusinessIdentityReader } from "./business-identity-client.ts";
import { IDENTITY_DIAGNOSTICS_PATH } from "./shared/identity-diagnostics.ts";

export const inject = [];

export function apply(ctx: Context): void {
  ctx.effect(() => mountPluginUpdatesClient(ctx));
  const identity = createBusinessIdentityReader(async (diagnostics) => {
    const response = await fetch(IDENTITY_DIAGNOSTICS_PATH, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(diagnostics),
      signal: AbortSignal.timeout(5000),
    });
    if (!response.ok) throw Error("IDENTITY_DIAGNOSTICS_UNAVAILABLE");
  });
  const refreshAccount = () => void identity.refreshAfterAccountChange().catch(() => {});
  ctx.provide("geaIdentity", {
    getSnapshot: identity.getSnapshot,
    subscribe: identity.subscribe,
    readScope: identity.readScope,
  });
  ctx.inject(["geaIdentity", "workspaces"], provideDraftOwners);
  ctx.effect(() => identity.start());
  ctx.effect(() => mountAnswerFeedbackStatus(ctx));
  ctx.inject(["slots", "geaIdentity"], mountCompanyFeedback);
  ctx.inject(["slots", "geaIdentity", "workspaces"], mountPendingRecovery);
  ctx.effect(() => mountAnswerVisibility(ctx));
  ctx.provide("businessNavigation", {
    read: async (signal) => {
      try {
        const catalog = await request<BusinessNavigationCatalog>("navigation/catalog", {}, signal);
        signal.throwIfAborted();
        return catalog;
      } catch (error) {
        if (!signal.aborted) await identity.refresh(signal).catch(() => {});
        throw error;
      }
    },
  });
  ctx.provide("businessAccount", {
    refreshIdentity: identity.refresh,
    getSnapshot: identity.getSnapshot,
    subscribe: identity.subscribe,
    startLogin: async (signal, environment) => {
      const challenge = await request<
        Awaited<ReturnType<Context["businessAccount"]["startLogin"]>>
      >("login/start", { environment }, AbortSignal.any([signal, AbortSignal.timeout(10000)]));
      refreshAccount();
      return challenge;
    },
    pollLogin: async (loginId, signal) => {
      const value = await request<{ status: string }>(
        "login/poll",
        { loginId },
        AbortSignal.any([signal, AbortSignal.timeout(10000)]),
      );
      if (value.status === "expired")
        throw Object.assign(Error("二维码已过期，请重新登录。"), { code: "GEA_QR_EXPIRED" });
      if (value.status === "authenticated") refreshAccount();
      return value.status === "authenticated";
    },
    preparePasswordLogin: async (signal, environment) => {
      const challenge = await request<
        Awaited<ReturnType<Context["businessAccount"]["preparePasswordLogin"]>>
      >(
        "login/password/prepare",
        { environment },
        AbortSignal.any([signal, AbortSignal.timeout(10000)]),
      );
      refreshAccount();
      return challenge;
    },
    loginWithPassword: async (input, signal) => {
      await request("login/password", input, AbortSignal.any([signal, AbortSignal.timeout(30000)]));
      refreshAccount();
    },
    manageLoginAccounts: (input, signal) =>
      request<Awaited<ReturnType<Context["businessAccount"]["manageLoginAccounts"]>>>(
        "login/password/accounts",
        input,
        signal,
      ),
    logout: async (signal, forget) => {
      const value = await request<{
        authenticated: boolean;
        remoteLogout?: string;
        forgotten?: boolean;
      }>(
        "logout",
        forget ? { forget: true } : {},
        AbortSignal.any([signal, AbortSignal.timeout(10000)]),
      );
      if (value.authenticated !== false) throw Error("LOGOUT_FAILED");
      refreshAccount();
      if (forget && value.forgotten !== true)
        throw Object.assign(Error("GEA_LOGOUT_FORGET_FAILED"), {
          code:
            value.remoteLogout === "unconfirmed"
              ? "GEA_LOGOUT_BOTH_FAILED"
              : "GEA_LOGOUT_FORGET_FAILED",
        });
      if (value.remoteLogout === "unconfirmed")
        throw Object.assign(Error("已退出本机，但服务端注销未确认。"), {
          code: "GEA_LOGOUT_UNCONFIRMED",
        });
    },
  });
}
async function request<T>(
  endpoint: string,
  payload: object = {},
  signal?: AbortSignal,
): Promise<T> {
  const response = await fetch("/api/gea-proof/" + endpoint, {
    method: "POST",
    credentials: "same-origin",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
    signal,
  });
  const result = await response.json();
  signal?.throwIfAborted();
  if (!response.ok || result.ok !== true)
    throw Object.assign(
      Error(result.error?.message ?? result.error?.code ?? "GEA_REQUEST_FAILED"),
      {
        code: result.error?.code ?? "GEA_REQUEST_FAILED",
      },
    );
  return result.value as T;
}

declare module "@deepseek-ai/cordis" {
  interface Context {
    geaIdentity: import("./business-identity-client.ts").BusinessIdentityProjection;
  }
}
export { pluginPackageVersion } from "./plugin-package-version.ts";
