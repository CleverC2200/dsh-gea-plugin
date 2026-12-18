import { readFile, writeFile } from "node:fs/promises";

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
