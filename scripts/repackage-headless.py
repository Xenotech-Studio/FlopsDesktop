#!/usr/bin/env python3
"""Repackage an existing release without recompiling its platform binaries.

Only known PyInstaller staging prefixes can be repaired. This is a recovery
path for already published bundles; normal builds use bundle-portability.cjs.
The input is immutable, and the output must be a new artifact path.
"""
import argparse
import hashlib
import json
import os
from pathlib import Path, PurePosixPath
import posixpath
import shutil
import tarfile
import tempfile


def repackage(source: Path, output: Path, version: str, changelog: Path) -> dict:
    if source.resolve() == output.resolve() or output.exists():
        raise ValueError("Output must be a new artifact path")
    if not version or any(c not in "0123456789." for c in version):
        raise ValueError("Invalid release version")
    changes = json.loads(changelog.read_text())
    if not any(row.get("version") == version for row in changes):
        raise ValueError("Changelog must include the new version")
    with tempfile.TemporaryDirectory(prefix="flops-repackage-") as temporary:
        stage = Path(temporary).resolve()
        entries = []
        names = set()
        links = {}
        repaired = 0
        binary_hashes = {}
        with tarfile.open(source, "r:gz") as archive:
            for member in archive.getmembers():
                parts = PurePosixPath(member.name).parts
                if member.name.startswith("/") or ".." in parts:
                    raise ValueError("Unsafe member: " + member.name)
                if any(p.startswith("._") or p == "__MACOSX" for p in parts):
                    continue
                name = posixpath.normpath(member.name)
                if name == "." and member.isdir():
                    continue
                if name in names:
                    raise ValueError("Duplicate member: " + name)
                names.add(name)
                entries.append((member, name))
            roots = {name.split("/")[0] for _, name in entries}
            if len(roots) != 1:
                raise ValueError("Expected one bundle root")
            root = roots.pop()
            if not root.startswith("flops-headless-"):
                raise ValueError("Unexpected bundle name")
            platform = root.removeprefix("flops-headless-").rsplit("-", 1)[0]
            for member, name in entries:
                if member.issym():
                    target = member.linkname
                    if target.startswith("/"):
                        parts = name.split("/")
                        if len(parts) < 4 or parts[1] != "bin" or parts[2] not in ("flops-core", "flops-cli"):
                            raise ValueError("Unexpected absolute symlink: " + name)
                        bundle = parts[2]
                        kind = "runtime" if bundle == "flops-core" else "cli"
                        marker = f"/build/{kind}/{platform}/{bundle}/"
                        if target.count(marker) != 1:
                            raise ValueError("Unrecognized staging prefix: " + target)
                        suffix = target.split(marker, 1)[1]
                        if ".." in PurePosixPath(suffix).parts:
                            raise ValueError("Unsafe target: " + target)
                        target = posixpath.relpath(f"{root}/bin/{bundle}/{suffix}", posixpath.dirname(name))
                        repaired += 1
                    resolved = posixpath.normpath(posixpath.join(posixpath.dirname(name), target))
                    if resolved.split("/")[0] != root:
                        raise ValueError("Escaping link: " + name)
                    links[name] = target
                elif not (member.isdir() or member.isfile()):
                    raise ValueError("Unsupported member: " + name)
            for member, name in entries:
                if any(str(p) in links for p in PurePosixPath(name).parents):
                    raise ValueError("Symlink parent: " + name)
                dest = stage / name
                dest.parent.mkdir(parents=True, exist_ok=True)
                if member.isdir():
                    dest.mkdir(exist_ok=True)
                elif member.isfile():
                    with archive.extractfile(member) as src, dest.open("xb") as dst:
                        shutil.copyfileobj(src, dst)
                    dest.chmod(member.mode & 0o777)
                    if name.endswith(("/flops-core", "/flops-cli")):
                        binary_hashes[name] = hashlib.sha256(dest.read_bytes()).hexdigest()
            for name, target in links.items():
                (stage / name).symlink_to(target)
            for name in links:
                (stage / name).resolve(strict=True).relative_to(stage / root)
        version_file = stage / root / "bin/flops-cli/_internal/cli_version.txt"
        old_version = version_file.read_text().strip()
        if old_version == version:
            raise ValueError("Must increment the release version")
        version_file.write_text(version + "\n")
        (version_file.parent / "changelog.json").write_text(json.dumps(changes, ensure_ascii=False, indent=2) + "\n")
        entry = stage / root / "bin/flops"
        if not entry.is_file() or not os.access(entry, os.X_OK):
            raise ValueError("Missing executable wrapper")
        for name, digest in binary_hashes.items():
            if hashlib.sha256((stage / name).read_bytes()).hexdigest() != digest:
                raise ValueError("Binary changed: " + name)
        if len(binary_hashes) != 2:
            raise ValueError("Expected CLI and Core binaries")
        output.parent.mkdir(parents=True, exist_ok=True)
        with tarfile.open(output, "x:gz", format=tarfile.PAX_FORMAT) as tar:
            tar.add(stage / root, arcname=root)
        return {"source_version": old_version, "version": version, "bundle": root,
                "repaired_links": repaired, "binary_sha256": binary_hashes,
                "sha256": hashlib.sha256(output.read_bytes()).hexdigest()}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("source", type=Path)
    parser.add_argument("output", type=Path)
    parser.add_argument("--version", required=True)
    parser.add_argument("--changelog", required=True, type=Path)
    args = parser.parse_args()
    print(json.dumps(repackage(args.source, args.output, args.version, args.changelog), indent=2))
