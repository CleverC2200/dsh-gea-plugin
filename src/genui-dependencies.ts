import { updatablePackageNames } from "./shared/plugin-release.mjs";

export function companionsReady(
  items: readonly {
    packageName: string;
    runningHostVersion: string | null;
    installedVersion: string | null;
  }[],
  modules: readonly { stamp: { name: string; version: string } }[],
) {
  return updatablePackageNames.every((name) => {
    if (name === "@changfenhuang/dsh-genui") return true;
    const rows = items.filter((row) => row.packageName === name);
    const row = rows[0];
    if (
      rows.length !== 1 ||
      !row?.installedVersion ||
      row.runningHostVersion !== row.installedVersion
    )
      return false;
    const active = modules.filter((item) => item.stamp.name === name);
    return active.length === 1 && active[0]?.stamp.version === row.installedVersion;
  });
}
