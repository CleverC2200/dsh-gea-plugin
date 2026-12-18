import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { sourceTreeSha256 } from "./source-tree.mjs";
test("source digest binds committed bytes and modes using the frozen compact UTF8 format", (t) => {
  const root = mkdtempSync(join(tmpdir(), "win11-source-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const git = (...args) =>
    execFileSync("git", ["-C", root, ...args], { stdio: ["ignore", "pipe", "pipe"] })
      .toString()
      .trim();
  git("init", "-q");
  git("config", "user.name", "Fixture");
  git("config", "user.email", "fixture@example.invalid");
  writeFileSync(join(root, "hello"), "abc");
  git("add", "hello");
  git("commit", "-qm", "fixture");
  assert.equal(
    sourceTreeSha256(root, "HEAD"),
    "a242cd4f58fb02a1c5ae7180335e5bb8200f13c69a9d0cd11b50ab249bba1148",
  );
  writeFileSync(join(root, "hello"), "abd");
  assert.equal(
    sourceTreeSha256(root, "HEAD"),
    "a242cd4f58fb02a1c5ae7180335e5bb8200f13c69a9d0cd11b50ab249bba1148",
  );
  git("add", "hello");
  git("commit", "-qm", "changed");
  assert.notEqual(
    sourceTreeSha256(root, "HEAD"),
    "a242cd4f58fb02a1c5ae7180335e5bb8200f13c69a9d0cd11b50ab249bba1148",
  );
});
