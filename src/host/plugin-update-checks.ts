export const pluginUpdateCheckIntervalMs = 2 * 60 * 60 * 1000;

export function startPluginUpdateChecks(check: () => Promise<void>) {
  let pending: Promise<void> | undefined;
  let disposed = false;
  const run = () => {
    if (disposed) return Promise.resolve();
    return (pending ??= Promise.resolve()
      .then(check)
      .catch(() => {})
      .finally(() => {
        pending = undefined;
      }));
  };
  const timer = setInterval(() => void run(), pluginUpdateCheckIntervalMs);
  timer.unref?.();
  void run();
  return {
    check: run,
    dispose() {
      disposed = true;
      clearInterval(timer);
    },
  };
}

type StartupRow = {
  packageName: string;
  state: string;
  diagnostic?: string | null;
  installedVersion: string | null;
};

export function startupReadinessCheck() {
  let first = true;
  let waiting = false;
  return {
    begin() {
      const startup = first;
      first = false;
      waiting = false;
      return (items: readonly StartupRow[]) => {
        waiting = startup && items.some((item) => item.diagnostic === "UPDATE_PACKAGE_INACTIVE");
      };
    },
    confirmed(
      items: readonly StartupRow[],
      modules: readonly { stamp: { name: string; version: string } }[],
    ) {
      if (!waiting) return false;
      const inactive = items.filter((item) => item.diagnostic === "UPDATE_PACKAGE_INACTIVE");
      if (
        !inactive.length ||
        items.some(
          (item) =>
            item.state !== "blocked" ||
            (item.diagnostic !== "UPDATE_PACKAGE_INACTIVE" &&
              item.diagnostic !== "UPDATE_SUITE_BLOCKED"),
        )
      ) {
        waiting = false;
        return false;
      }
      if (
        !inactive.every((item) =>
          modules.some(
            (module) =>
              module.stamp.name === item.packageName &&
              module.stamp.version === item.installedVersion,
          ),
        )
      )
        return false;
      waiting = false;
      return true;
    },
  };
}
