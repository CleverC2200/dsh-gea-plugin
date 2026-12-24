exports.requestPluginExit = async function requestPluginExit(takeover, stopped, quit) {
  const operation = takeover.operation;
  if (!operation || operation.request.kind === "desktop" || !takeover.paused || takeover.recovery)
    return false;
  const current = () => takeover.operation === operation && takeover.paused;
  const exit = async () => {
    await operation.promise.catch(() => undefined);
    if (!current()) return false;
    if (!stopped() || !operation.operationId) {
      const host = takeover.dependencies.host();
      if (!host || (operation.request.kind === "plugins" && !operation.operationId)) return false;
      if (await host.updateTasks("lock")) return false;
      if (!current() || host !== takeover.dependencies.host()) return false;
      const result = await host.updateOperation({
        action: "plugins-status",
        ...(operation.operationId ? { operationId: operation.operationId } : {}),
      });
      if (
        !current() ||
        host !== takeover.dependencies.host() ||
        !result.ok ||
        !["ready", "failed", "idle"].includes(result.value?.state) ||
        (operation.operationId && operation.operationId !== result.value.operationId) ||
        (result.value.state === "ready" && !result.value.operationId)
      )
        return false;
    }
    quit();
    return true;
  };
  const attempt = exit();
  takeover.recovery = attempt;
  try {
    return await attempt;
  } catch {
    return false;
  } finally {
    if (takeover.recovery === attempt) takeover.recovery = undefined;
  }
};
