"""Regression tests for offline WordPress backup integrity validation."""

import hashlib
import importlib.util
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch


SCRIPT = Path(__file__).with_name("upload-wordpress-ftps.py")
SPEC = importlib.util.spec_from_file_location("upload_wordpress_ftps", SCRIPT)
MODULE = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(MODULE)
BACKUP_SPEC = importlib.util.spec_from_file_location(
    "backup_wordpress_ftps", SCRIPT.with_name("backup-wordpress-ftps.py")
)
BACKUP = importlib.util.module_from_spec(BACKUP_SPEC)
BACKUP_SPEC.loader.exec_module(BACKUP)


class FixtureFTPS:
    def __init__(self, *, has_config=True, retr_payload=b"<?php $wp_version = '7.1.5';"):
        self.calls = []
        self.has_config = has_config
        self.retr_payload = retr_payload

    def mlsd(self, directory):
        self.calls.append(("list", directory))
        if directory == "/sonnenblume-mg.com":
            yield from [(name, {"type": "dir"}) for name in ("wp-admin", "wp-content", "wp-includes")]
            if self.has_config:
                yield "wp-config.php", {"type": "file", "size": "30"}
        elif not directory.startswith("/sonnenblume-mg.com/"):
            raise AssertionError("Unexpected directory")

    def retrbinary(self, command, callback, *, blocksize):
        self.calls.append(("read", command))
        for offset in range(0, len(self.retr_payload), blocksize):
            callback(self.retr_payload[offset : offset + blocksize])

    def quit(self):
        self.calls.append(("quit",))


class BackupAccessTests(unittest.TestCase):
    def test_scoped_probe_reads_only_the_version_file(self):
        ftp = FixtureFTPS()
        BACKUP.probe_access("example.test", "/sonnenblume-mg.com", lambda _host: ftp)
        self.assertEqual(ftp.calls, [
            ("list", "/sonnenblume-mg.com"),
            ("read", "RETR /sonnenblume-mg.com/wp-includes/version.php"),
            ("quit",),
        ])

    def test_probe_closes_connection_even_when_the_webroot_or_download_is_wrong(self):
        for ftp, message in (
            (FixtureFTPS(has_config=False), "expected WordPress webroot"),
            (FixtureFTPS(retr_payload=b"a" * 32769), "Unexpected size"),
        ):
            with self.subTest(message=message):
                with self.assertRaisesRegex(ValueError, message):
                    BACKUP.probe_access("example.test", "/sonnenblume-mg.com", lambda _host: ftp)
                self.assertEqual(ftp.calls[-1], ("quit",))

    def test_scoped_inventory_preserves_paths_without_listing_account_root(self):
        ftp = FixtureFTPS()
        with patch.object(BACKUP, "connect", return_value=ftp):
            manifest = BACKUP.inventory("example.test", workers=1, root="/sonnenblume-mg.com")
        self.assertEqual(manifest, [{
            "path": "sonnenblume-mg.com/wp-config.php", "size": 30, "modified": None,
        }])
        self.assertNotIn(("list", "/"), ftp.calls)


class WordPressBackupValidationTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.root = Path(self.temp.name)
        self.source = self.root / "wordpress"
        self.source.mkdir()
        self.file = self.source / "wp-content" / "index.php"
        self.file.parent.mkdir()
        self.file.write_bytes(b"<?php echo 'verified';")
        content = self.file.read_bytes()
        self.manifest = {
            "host": "example.test",
            "files": [
                {
                    "path": "wp-content/index.php",
                    "size": len(content),
                    "modified": "20260925000000",
                    "sha256": hashlib.sha256(content).hexdigest(),
                }
            ],
            "total_bytes": len(content),
        }

    def tearDown(self):
        self.temp.cleanup()

    def test_accepts_intact_backup(self):
        files = MODULE.validate_manifest(self.manifest, self.source)
        self.assertEqual(files, self.manifest["files"])

    def test_rejects_tampered_file_with_same_size(self):
        self.file.write_bytes(b"<?php echo 'tampered';")
        with self.assertRaisesRegex(ValueError, "SHA-256 mismatch"):
            MODULE.validate_manifest(self.manifest, self.source)

    def test_rejects_path_traversal(self):
        self.manifest["files"][0]["path"] = "../outside.php"
        with self.assertRaisesRegex(ValueError, "Unsafe manifest path"):
            MODULE.validate_manifest(self.manifest, self.source)

    def test_rejects_noncanonical_or_windows_paths(self):
        for unsafe_path in ("wp-content//index.php", "wp-content\\index.php"):
            with self.subTest(path=unsafe_path):
                self.manifest["files"][0]["path"] = unsafe_path
                with self.assertRaisesRegex(ValueError, "Unsafe manifest path"):
                    MODULE.validate_manifest(self.manifest, self.source)

    def test_rejects_malformed_digest(self):
        self.manifest["files"][0]["sha256"] = "0" * 63
        with self.assertRaisesRegex(ValueError, "Invalid SHA-256"):
            MODULE.validate_manifest(self.manifest, self.source)

    def test_rejects_duplicate_paths(self):
        self.manifest["files"].append(dict(self.manifest["files"][0]))
        self.manifest["total_bytes"] *= 2
        with self.assertRaisesRegex(ValueError, "Duplicate manifest path"):
            MODULE.validate_manifest(self.manifest, self.source)

    def test_rejects_total_byte_mismatch(self):
        self.manifest["total_bytes"] += 1
        with self.assertRaisesRegex(ValueError, "total_bytes mismatch"):
            MODULE.validate_manifest(self.manifest, self.source)

    def test_verify_only_cli_does_not_require_credentials(self):
        manifest_path = self.root / "manifest.json"
        manifest_path.write_text(json.dumps(self.manifest), encoding="utf-8")
        result = subprocess.run(
            [
                sys.executable,
                str(SCRIPT),
                "--source",
                str(self.source),
                "--manifest",
                str(manifest_path),
                "--verify-only",
            ],
            capture_output=True,
            check=False,
            text=True,
        )
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn("Backup integrity verified: 1 files", result.stdout)


if __name__ == "__main__":
    unittest.main()
