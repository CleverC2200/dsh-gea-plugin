import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseInventory, verifyInstalledFiles } from "./360-msi.mjs";

export async function verifyCoordinatorRetryFiles(directory, manifest) {
  return verifyDraftFiles(
    directory,
    manifest,
    "coordinator-loss-draft.txt",
    createHash("sha256").update("original coordinator draft").digest("hex"),
  );
}

export async function verifyDamageRetryFiles(directory, manifest) {
  return verifyDraftFiles(
    directory,
    manifest,
    "t6-damage-preserved-draft.txt",
    "499769ee4e2312cc8d34b670b0e513e5755cd2663660bef023301d4bfbe7ef43",
  );
}

async function verifyDraftFiles(directory, manifest, name, hash) {
  const bytes = await readFile(manifest);
  parseInventory(bytes);
  const lines = bytes.toString("utf16le").split("\r\n");
  let position = lines.length - 2;
  for (let i = 1; i < lines.length - 2; i += 2) {
    const root = lines[i + 1].split("\\")[0];
    if (root.toLowerCase() === name) throw Error("FIXTURE_DRAFT_ALREADY_MANAGED");
    if (position === lines.length - 2 && root > name) position = i;
  }
  lines.splice(position, 0, "F" + hash, name);
  const temp = await mkdtemp(join(tmpdir(), "gea-coordinator-inventory-"));
  try {
    const expected = join(temp, "expected.txt");
    await writeFile(expected, Buffer.from(lines.join("\r\n"), "utf16le"));
    return await verifyInstalledFiles(directory, expected);
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
}

export async function pauseCommittedWrapper(path, version) {
  const source = (await readFile(path, "utf8")).replaceAll("\r\n", "\n");
  const point = "  SetErrorLevel 0\nSectionEnd";
  if (source.split(point).length !== 2) throw Error("FIXTURE_COMMIT_HOOK_DRIFT");
  const pause = [
    "  System::Call 'kernel32::GetCurrentProcessId() i.r2'",
    `  FileOpen $0 "$TEMP\\Synear-GEA-${version}-committed.ready" w`,
    '  FileWrite $0 "$2"',
    "  FileClose $0",
    "  Sleep 15000",
    point,
  ].join("\n");
  await writeFile(path, source.replace(point, pause));
}

export async function prepareRebootWrapper(path, code) {
  if (![3010, 1641].includes(code)) throw Error("FIXTURE_REBOOT_CODE_INVALID");
  const source = (await readFile(path, "utf8")).replaceAll("\r\n", "\n");
  const point = "  ${Loop}\n  ${If} $1 == 0\n  ${OrIf} $1 == 3010";
  if (source.split(point).length !== 2) throw Error("FIXTURE_REBOOT_HOOK_DRIFT");
  const replacement = `  \${Loop}\n  \${If} $1 == 0\n    StrCpy $1 ${code}\n  \${EndIf}\n  \${If} $1 == 0\n  \${OrIf} $1 == 3010`;
  await writeFile(path, source.replace(point, replacement));
}

export async function controlledBootSource(source, path) {
  const point = "        static string BootIdentity() {";
  if (source.split(point).length !== 2) throw Error("FIXTURE_BOOT_HOOK_DRIFT");
  return source.replace(
    point,
    `${point}\n            return File.ReadAllText(@"${path.replaceAll('"', '""')}").Trim();\n        }\n\n        static string UnusedSystemBootIdentity() {`,
  );
}

export async function verifyRebootSystemFiles(directory, manifest) {
  const bytes = await readFile(manifest);
  const expected = parseInventory(bytes);
  const compiler =
    "Fa05f99734f7c4822fefc12b367af21fd0976ed6608752fb1e1e80b6ece7ecbbb d3dcompiler_47.dll";
  if (expected.filter((entry) => entry === compiler).length !== 1)
    throw Error("FIXTURE_COMPILER_IDENTITY_REQUIRED");
  const lines = bytes.toString("utf16le").split("\r\n");
  const position = lines.indexOf("d3dcompiler_47.dll");
  if (position < 2 || lines[position - 1] !== compiler.slice(0, 65))
    throw Error("FIXTURE_COMPILER_INVENTORY_INVALID");
  lines.splice(position - 1, 2);
  const folder = await mkdtemp(join(tmpdir(), "gea-reboot-system-"));
  try {
    const path = join(folder, "manifest.txt");
    await writeFile(path, Buffer.from(lines.join("\r\n"), "utf16le"));
    return await verifyInstalledFiles(directory, path);
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
}

export function recoverySourceIndex(args) {
  const matches = args.flatMap((value, index) => {
    if (typeof value !== "string" || /^\/[a-z]+:/i.test(value)) return [];
    return value.replaceAll("\\", "/").split("/").at(-1) === "UpdateRecovery.cs" ? [index] : [];
  });
  if (matches.length !== 1) throw Error("FIXTURE_RECOVERY_SOURCE_MISSING_OR_AMBIGUOUS");
  return matches[0];
}

export function controlledProgressSource(source, prefix) {
  const point = "        static void Progress(RegistryKey pending, string phase) {";
  if (source.split(point).length !== 2) throw Error("FIXTURE_PROGRESS_HOOK_DRIFT");
  const path = prefix.replaceAll('"', '""');
  return source.replace(
    point,
    `${point}
            string trigger = @"${path}" + phase;
            if (File.Exists(trigger)) {
                File.Delete(trigger);
                File.WriteAllText(trigger + ".ready", Process.GetCurrentProcess().Id.ToString());
                Thread.Sleep(15000);
            }`,
  );
}
