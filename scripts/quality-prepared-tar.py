"""Tar transport for generated files only; the Node caller owns source admission."""
import hashlib
import json
import os
from pathlib import Path
import sys
import tarfile
import tempfile

action, root_arg, manifest_arg, bundle = sys.argv[1:]
root = Path(root_arg)
manifest = json.loads(Path(manifest_arg).read_text())
entries = {entry["path"]: entry for entry in manifest["entries"]}

def check_output_parents(target):
    for parent in target.parents:
        if parent == root:
            break
        if parent.is_symlink() or (parent.exists() and not parent.is_dir()):
            raise ValueError("output parent refuses symlink traversal")

if action == "export":
    with tarfile.open(bundle, "x") as archive:
        for name in entries:
            archive.add(root / name, arcname=name, recursive=False)
else:
    with tarfile.open(bundle, "r") as archive, tempfile.TemporaryDirectory(prefix=".quality-transport-", dir=root) as temporary:
        members = archive.getmembers()
        if len(members) != len(entries) or {m.name for m in members} != set(entries):
            raise ValueError("archive inventory changed")
        for source in manifest["binding"]["manifest"]["repositories"]:
            checkout = root / "candidate" / source["repo"]
            for directory in (["lib", "client"] if source["repo"] == "dsh-agent-manage" else ["lib"]):
                output = checkout / directory
                check_output_parents(output)
                if output.is_symlink() or (output.exists() and (not output.is_dir() or any(output.iterdir()))):
                    raise ValueError("generated output directory must be empty")
        for member in members:
            entry = entries[member.name]
            if member.mode != entry["mode"]:
                raise ValueError("archive file metadata changed")
            staged = Path(temporary) / member.name
            if entry["type"] == "symlink":
                if not member.issym() or member.linkname != entry["target"]:
                    raise ValueError("archive symlink changed")
                continue
            if not member.isfile() or member.size != entry["size"]:
                raise ValueError("archive file metadata changed")
            staged.parent.mkdir(parents=True, exist_ok=True)
            digest = hashlib.sha256()
            with archive.extractfile(member) as source, staged.open("xb") as output:
                while chunk := source.read(64 * 1024):
                    digest.update(chunk)
                    output.write(chunk)
            if digest.hexdigest() != entry["sha256"]:
                raise ValueError("archive bytes changed")
            os.chmod(staged, member.mode)

        for member in members:
            entry = entries[member.name]
            target = root / member.name
            check_output_parents(target)
            if target.exists() or target.is_symlink():
                if (
                    not entry["control"]
                    or target.is_symlink()
                    or not target.is_file()
                    or target.read_bytes() != (Path(temporary) / member.name).read_bytes()
                    or target.stat().st_mode & 0o777 != entry["mode"]
                ):
                    raise ValueError("existing output refuses overwrite")
        for member in members:
            entry = entries[member.name]
            target = root / member.name
            if entry["control"] and target.exists():
                continue
            target.parent.mkdir(parents=True, exist_ok=True)
            if entry["type"] == "symlink":
                os.symlink(entry["target"], target)
            else:
                os.link(Path(temporary) / member.name, target)
