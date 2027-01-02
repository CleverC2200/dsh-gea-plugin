import type { Context } from "@deepseek-ai/cordis";
import type {} from "@deepseek-ai/dsh-api-workspace-controller/client";
import type { IdentitySnapshot } from "./business-identity-client.ts";

export function draftOwner(
  snapshot: IdentitySnapshot,
  workspace: string | undefined,
  session: string,
) {
  const status = snapshot.status;
  if (snapshot.state !== "confirmed" || snapshot.error || !status || !workspace || !session)
    return null;
  if (status.authenticated) {
    if (!snapshot.scope || !status.user?.id || !status.user.tenantId || !snapshot.subject)
      return null;
    return JSON.stringify([
      status.environment,
      status.user.tenantId,
      status.user.id,
      workspace,
      session,
    ]);
  }
  return status.loginState === "signed-out" && !snapshot.subject && !snapshot.scope
    ? JSON.stringify([status.environment, null, null, workspace, session])
    : null;
}

export function provideDraftOwners(ctx: Context) {
  const identity = ctx.geaIdentity;
  const workspaces = ctx.workspaces.list;
  ctx.provide("conversationDraftOwners", {
    key(session: string) {
      const state = workspaces.getSnapshot();
      if (state.phase !== "ready" || state.archivedSessionIds.some((id) => id === session))
        return null;
      const matches = state.items.filter((item) => item.sessionIds.some((id) => id === session));
      return draftOwner(
        identity.getSnapshot(),
        matches.length === 1 ? matches[0]?.workspaceId : undefined,
        session,
      );
    },
    subscribe(listener: () => void) {
      const a = identity.subscribe(listener);
      const b = workspaces.subscribe(listener);
      return () => {
        a();
        b();
      };
    },
  });
}

declare module "@deepseek-ai/cordis" {
  interface Context {
    conversationDraftOwners: {
      key(session: string): string | null;
      subscribe(listener: () => void): () => void;
    };
  }
}
