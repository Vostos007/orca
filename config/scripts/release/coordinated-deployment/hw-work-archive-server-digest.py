"""Hash the packaged server or extract its application tree without running package code."""

import hashlib
import os
from pathlib import PurePosixPath
import subprocess
import sys
import tarfile

APP = PurePosixPath("opt/Orca")
ENTRY = APP / "resources/orcad-template/orcad-server.js"
MAX_ENTRY_BYTES = 64 * 1024 * 1024


def extract_app_member(payload, member, destination, seen):
    name = PurePosixPath(member.name)
    if name.is_absolute() or ".." in name.parts:
        raise ValueError("Archive member path is unsafe")
    if not name.is_relative_to(APP):
        return
    if name in seen:
        raise ValueError("Duplicate application archive member")
    seen.add(name)
    parent_path = os.path.join(destination, *name.parent.parts)
    if os.path.realpath(parent_path) != parent_path:
        raise ValueError("Application archive member is nested under a link")
    safe = tarfile.data_filter(member, destination)
    app_root = os.path.join(destination, *APP.parts)
    if safe.issym() or safe.islnk():
        parent = os.path.dirname(os.path.join(destination, safe.name)) if safe.issym() else destination
        target = os.path.realpath(os.path.join(parent, safe.linkname))
        if os.path.commonpath((app_root, target)) != app_root:
            raise ValueError("Application archive link escapes its tree")
    payload.extract(safe, destination, filter="data")


def verify_extracted_links(destination):
    """A two-entry traversal must not leave any symlink resolving outside the application tree."""
    app_root = os.path.join(destination, *APP.parts)
    for current, directories, files in os.walk(app_root):
        for name in directories + files:
            path = os.path.join(current, name)
            if os.path.islink(path):
                resolved = os.path.realpath(path)
                if os.path.commonpath((app_root, resolved)) != app_root:
                    raise ValueError("Application archive link escapes its tree")


def server_digest(archive, destination=None):
    if destination is not None:
        # Canonicalize up front so a symlinked or trailing-slash destination compares consistently.
        destination = os.path.realpath(destination)
    with subprocess.Popen(
        ["/usr/bin/dpkg-deb", "--fsys-tarfile", archive],
        stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
    ) as process:
        try:
            digest = None
            seen = set()
            with tarfile.open(fileobj=process.stdout, mode="r|") as payload:
                for member in payload:
                    if destination is not None:
                        extract_app_member(payload, member, destination, seen)
                        continue
                    if PurePosixPath(member.name) != ENTRY:
                        continue
                    if digest is not None or not member.isfile() or not 0 < member.size <= MAX_ENTRY_BYTES:
                        raise ValueError("Expected one regular packaged server entry point")
                    with payload.extractfile(member) as entry:
                        digest = hashlib.file_digest(entry, "sha256").hexdigest()
                # tarfile may stop at the end marker before dpkg finishes writing.
                while process.stdout.read(64 * 1024):
                    pass
            if process.wait() != 0 or (destination is None and digest is None):
                raise ValueError("Could not read the packaged server entry point")
            if destination is not None:
                verify_extracted_links(destination)
            return digest
        finally:
            if process.poll() is None:
                process.kill()


if __name__ == "__main__":
    try:
        paths = sys.argv[1:]
        if len(paths) not in (1, 2) or not all(PurePosixPath(path).is_absolute() for path in paths):
            raise ValueError("Expected absolute archive and optional extraction paths")
        digest = server_digest(*paths)
        if digest is not None:
            print(digest)
    except (OSError, KeyError, ValueError, tarfile.TarError):
        print("Could not verify the packaged Orca server entry point", file=sys.stderr)
        sys.exit(1)
