"""Unit tests for the packaged server archive reader's extraction safety."""

import hashlib
import importlib.util
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

SCRIPT = Path(__file__).with_name("hw-work-archive-server-digest.py").resolve()
APP = Path("opt/Orca")
SERVER = APP / "resources/orcad-template/orcad-server.js"
SERVER_BYTES = b"// inert packaged server\n"
SERVER_SHA256 = hashlib.sha256(SERVER_BYTES).hexdigest()

spec = importlib.util.spec_from_file_location("hw_work_archive_server_digest", SCRIPT)
digest_module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(digest_module)


class ArchiveDigestTest(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name).resolve()
        self.arch = subprocess.check_output(
            ["/usr/bin/dpkg", "--print-architecture"], text=True
        ).strip()

    def package(self, links=()):
        source = self.root / "input"
        control = source / "DEBIAN"
        control.mkdir(parents=True)
        control.chmod(0o755)
        (control / "control").write_text(
            f"Package: orca-ide\nVersion: 1.2.3\nArchitecture: {self.arch}\n"
            "Maintainer: Fixture <test@example.invalid>\nDescription: inert archive fixture\n"
        )
        server = source / SERVER
        server.parent.mkdir(parents=True)
        server.parent.chmod(0o755)
        server.write_bytes(SERVER_BYTES)
        server.chmod(0o644)
        for name, target in links:
            (source / APP / name).symlink_to(target)
        archive = self.root / "input.deb"
        subprocess.run(
            ["/usr/bin/dpkg-deb", "--build", "--root-owner-group", str(source), str(archive)],
            check=True, stdout=subprocess.DEVNULL, timeout=15,
        )
        return archive

    def extract(self, archive, destination):
        return subprocess.run(
            [sys.executable, "-I", str(SCRIPT), str(archive), str(destination)],
            capture_output=True, text=True, timeout=30,
        )

    def app_root(self, destination):
        return Path(destination).resolve() / APP

    def links_resolve_inside(self, destination):
        app_root = self.app_root(destination)
        problems = []
        for current, directories, files in digest_module.os.walk(app_root):
            for name in directories + files:
                path = Path(current) / name
                if path.is_symlink():
                    resolved = digest_module.os.path.realpath(path)
                    if digest_module.os.path.commonpath((str(app_root), resolved)) != str(app_root):
                        problems.append((str(path), resolved))
        return problems

    def test_reports_the_packaged_server_digest(self):
        archive = self.package()
        result = subprocess.run(
            [sys.executable, "-I", str(SCRIPT), str(archive)],
            capture_output=True, text=True, timeout=30,
        )
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(result.stdout.strip(), SERVER_SHA256)

    def test_extracts_the_application_tree_through_trailing_slash_and_symlink_destinations(self):
        archive = self.package()
        real = self.root / "real-destination"
        real.mkdir()
        linked = self.root / "linked-destination"
        linked.symlink_to(real)

        for destination in (f"{real}/", linked):
            result = self.extract(archive, destination)
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertTrue((real / SERVER).is_file())
            self.assertEqual(self.links_resolve_inside(real), [])

    def test_a_two_entry_symlink_traversal_cannot_leave_the_application_tree(self):
        # Each entry alone resolves inside; only their combination could traverse out.
        archive = self.package(links=[("x", "y/.."), ("y", ".")])
        destination = self.root / "tree"
        destination.mkdir()
        result = self.extract(archive, destination)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(self.links_resolve_inside(destination), [])

    def test_a_link_escaping_the_application_tree_is_rejected(self):
        archive = self.package(links=[("z", "../neighbor")])
        destination = self.root / "tree"
        destination.mkdir()
        result = self.extract(archive, destination)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("Could not verify", result.stderr)

    def test_the_post_extraction_walk_rejects_a_leftover_escaping_link(self):
        destination = self.root / "tree"
        app_root = destination / APP
        (app_root / "resources").mkdir(parents=True)
        outside = self.root / "outside"
        outside.mkdir()
        (app_root / "escape").symlink_to(outside)
        with self.assertRaises(ValueError):
            digest_module.verify_extracted_links(str(destination))


if __name__ == "__main__":
    unittest.main()
