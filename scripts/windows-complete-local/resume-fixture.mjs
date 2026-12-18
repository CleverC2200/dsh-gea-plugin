import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseInventory, verifyInstalledFiles } from "./360-msi.mjs";

export async function verifyCoordinatorRetryFiles(directory, manifest) {
  const bytes = await readFile(manifest);
  parseInventory(bytes);
  const lines = bytes.toString("utf16le").split("\r\n");
  const name = "coordinator-loss-draft.txt";
  let position = lines.length - 2;
  for (let i = 1; i < lines.length - 2; i += 2) {
    const root = lines[i + 1].split("\\")[0];
    if (root.toLowerCase() === name) throw Error("FIXTURE_DRAFT_ALREADY_MANAGED");
    if (position === lines.length - 2 && root > name) position = i;
  }
  const hash = createHash("sha256").update("original coordinator draft").digest("hex");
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
