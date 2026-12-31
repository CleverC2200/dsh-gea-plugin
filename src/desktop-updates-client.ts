import type {
  DesktopUpdateBridge,
  DesktopUpdatePresentation,
} from "@deepseek-ai/dsh-client-ui-settings-general/types";

export type RestartUpdateRequest =
  | { kind: "desktop"; version: string }
  | { kind: "plugins-restart" };

export function desktopRestartTarget(presentation?: DesktopUpdatePresentation): string | undefined {
  if (!presentation?.version) return;
  if (presentation.phase === "available" || presentation.phase === "ready")
    return presentation.version;
  if (
    presentation.phase === "error" &&
    presentation.failure &&
    !["check", "check-network"].includes(presentation.failure)
  )
    return presentation.version;
}

type Carrier = {
  protocolVersion: number;
  appVersion?: () => Promise<string>;
  updates?: DesktopUpdateBridge & {
    check?: () => Promise<DesktopUpdatePresentation>;
    open(version?: string): Promise<void>;
    restartPlugins?: (operationId: string) => Promise<void | "deferred">;
    restartUpdate?: (request: RestartUpdateRequest) => Promise<void>;
  };
};

export function createDesktopUpdates() {
  const carrier = (globalThis as typeof globalThis & { dshDesktop?: Carrier }).dshDesktop;
  const bridge = carrier?.protocolVersion === 1 ? carrier.updates : undefined;
  let snapshot: {
    supported: boolean;
    canCheck: boolean;
    canRestartUpdate: boolean;
    canRestartDesktop: boolean;
    canOpen: boolean;
    current?: string;
    versionFailed: boolean;
    presentation?: DesktopUpdatePresentation;
    failed: boolean;
    opening: boolean;
    checked: boolean;
  } = {
    supported: bridge !== undefined,
    canCheck: typeof bridge?.check === "function",
    canRestartDesktop: typeof bridge?.restartUpdate === "function",
    canRestartUpdate:
      typeof bridge?.restartPlugins === "function" || typeof bridge?.restartUpdate === "function",
    canOpen: typeof bridge?.open === "function",
    versionFailed: false,
    failed: false,
    opening: false,
    checked: false,
  };
  const listeners = new Set<() => void>();
  let opening: Promise<void> | undefined;
  let live = true,
    received = false;
  const publish = (patch: Partial<typeof snapshot>) => {
    if (!live) return;
    snapshot = { ...snapshot, ...patch };
    for (const listener of listeners) listener();
  };
  const off = bridge?.subscribe((presentation) => {
    received = true;
    publish({ presentation, failed: false });
  });
  void bridge?.status().then(
    (presentation) => {
      if (!received) publish({ presentation });
    },
    () => {
      if (!received) publish({ failed: true });
    },
  );
  if (carrier?.protocolVersion === 1 && carrier.appVersion) {
    void carrier.appVersion().then(
      (current) => {
        publish(
          typeof current === "string" && current.trim() ? { current } : { versionFailed: true },
        );
      },
      () => publish({ versionFailed: true }),
    );
  } else publish({ versionFailed: true });
  return {
    getSnapshot: () => snapshot,
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    check: async () => {
      if (!bridge?.check) throw Error("UPDATE_CHECK_UNAVAILABLE");
      try {
        const presentation = await bridge.check();
        publish({
          presentation,
          failed: false,
          checked: presentation.phase !== "error",
        });
        return presentation;
      } catch (error) {
        publish({ failed: true, checked: false });
        throw error;
      }
    },
    open: (version?: string) => {
      if (opening) return opening;
      if (!bridge?.open) return Promise.reject(Error("UPDATE_OPEN_UNAVAILABLE"));
      opening = Promise.resolve()
        .then(() => bridge.open(version))
        .catch((error) => {
          publish({ failed: true });
          throw error;
        })
        .finally(() => {
          opening = undefined;
          publish({ opening: false });
        });
      publish({ opening: true, failed: false });
      return opening;
    },
    restartUpdate: async (request: RestartUpdateRequest, operationId?: string | null) => {
      if (request.kind === "plugins-restart" && bridge?.restartPlugins) {
        if (!operationId) throw Error("UPDATE_PENDING_CHANGED");
        return bridge.restartPlugins(operationId);
      }
      publish({ opening: true, failed: false });
      try {
        if (bridge?.restartUpdate) await bridge.restartUpdate(request);
        else throw Error("UPDATE_TAKEOVER_UNSUPPORTED");
      } catch (error) {
        publish({ failed: true });
        throw error;
      } finally {
        publish({ opening: false });
      }
    },
    dispose: () => {
      live = false;
      off?.();
      listeners.clear();
    },
  };
}
