import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { pathToFileURL } from "node:url";
export function sourceTreeSha256(root, head) {
  const git = (...args) =>
    execFileSync("git", ["-C", root, ...args], { maxBuffer: 64 * 1024 * 1024 });
  const rows = git("ls-tree", "-r", "-z", "--full-tree", head)
    .toString("utf8")
    .split("\0")
    .filter(Boolean)
    .map((line) => {
      const match = /^(\d{6}) (blob|commit) ([a-f0-9]{40})\t([\s\S]+)$/.exec(line);
      if (!match) throw Error("SOURCE_TREE_ENTRY_INVALID");
      const [, mode, type, oid, path] = match;
      if (type === "commit") return { path, mode, kind: "gitlink", oid };
      return {
        path,
        mode,
        kind: mode === "120000" ? "symlink" : "blob",
        contentSha256: createHash("sha256")
          .update(git("cat-file", "blob", oid))
          .digest("hex"),
      };
    })
    .sort((left, right) =>
      Buffer.compare(Buffer.from(left.path, "utf8"), Buffer.from(right.path, "utf8")),
    );
  return createHash("sha256").update(JSON.stringify(rows), "utf8").digest("hex");
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  console.log(sourceTreeSha256(process.argv[2], process.argv[3]));
