import { copyFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { ciCores } from "../ci-core-policy.mjs";
import registered from "../supported-cores.json" with { type: "json" };

export const windows04 = {
  head: "8f9cd993bccded99b4b01fe517f3823dfc61a1f5",
  version: "0.4.0-rc.1",
};

export function selectWindowsCore(input) {
  if (typeof input?.desktopVersion !== "string" || !input.desktopVersion.startsWith("0.4."))
    return ciCores("required")[0];
  const core = input.seed?.core;
  if (
    core?.head !== windows04.head ||
    core.version !== windows04.version ||
    registered.filter((row) => row.head === core.head && row.version === core.version).length !== 1
  )
    throw Error("DESKTOP_CORE_POLICY_MISMATCH");
  return windows04;
}

export async function prepareWindowsPolicy(scripts) {
  const policy = JSON.parse(await readFile(new URL("../ci-core-policy.json", import.meta.url)));
  policy.required = [windows04];
  await mkdir(scripts);
  for (const name of ["ci-core-policy.mjs", "supported-cores.json"])
    await copyFile(new URL("../" + name, import.meta.url), join(scripts, name));
  await writeFile(join(scripts, "ci-core-policy.json"), JSON.stringify(policy, null, 2) + "\n");
}

export async function windowsStrings(desktop, head) {
  if (head !== windows04.head)
    return (await readFile(join(desktop, "installer/strings.nsh"), "utf8")).replaceAll(
      "DeepSeek Harness",
      "Synear GEA",
    );
  const { renderInstallerStrings, readInstallerLocales } = await import(
    pathToFileURL(join(desktop, "scripts/installer-locales.mjs"))
  );
  return renderInstallerStrings(readInstallerLocales()).replaceAll(
    "DeepSeek Harness",
    "Synear GEA",
  );
}
