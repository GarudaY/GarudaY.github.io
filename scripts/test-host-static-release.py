"""Exercise automatic content transactions against an isolated public filesystem."""

from datetime import datetime, timedelta, timezone
import hashlib
import importlib.util
import json
from pathlib import Path
import shutil
import tempfile
import unittest
from zipfile import ZipFile


spec = importlib.util.spec_from_file_location("host_static", Path(__file__).with_name("host-static-release.py"))
HOST = importlib.util.module_from_spec(spec)
spec.loader.exec_module(HOST)


def entry(relative, data):
    return {"path": relative, "bytes": len(data), "sha256": hashlib.sha256(data).hexdigest()}


class HostedReleaseTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name).resolve()
        self.state = self.root / "private"
        self.public = self.root / "public"
        self.baseline = "0" * 64
        self.candidate = "1" * 64
        self.now = datetime.now(timezone.utc)
        self.previous = self.prepare(self.baseline, "0", "former", self.now - timedelta(hours=2))
        self.next = self.prepare(self.candidate, "1", "new", self.now)
        shutil.copytree(self.previous / "webroot", self.public)
        (self.public / "wp-config.php").write_bytes(b"not managed")
        HOST.write_private_json(self.state / "current.json", {"current": self.baseline})

    def prepare(self, key, revision, slug, generated_at):
        package = self.state / "packages" / key
        files = {
            "uk/index.html": revision.encode(),
            f"uk/people/{slug}/index.html": slug.encode(),
            f"de/people/{slug}/index.html": slug.encode(),
            "cms-publication.json": json.dumps({
                "schemaVersion": 1,
                "generatedAt": generated_at.isoformat(),
                "collections": {value: revision * 64 for value in HOST.COLLECTIONS},
            }).encode(),
        }
        config = {
            "legacy-redirects.htaccess": b"same rules",
            "merge-production-htaccess.mjs": b"not executed",
            ".production-content.json": b'{"schema":1,"cmsSource":"production","source":"editorial","registrations":[]}',
        }
        for folder, items in [("webroot", files), ("server-config", config)]:
            for name, value in items.items():
                file = package / folder / name
                file.parent.mkdir(parents=True, exist_ok=True)
                file.write_bytes(value)
        manifest = {
            "schema": 1,
            "siteUrl": "https://sonnenblume-mg.com",
            "generatedAt": generated_at.isoformat(),
            "sourceCommit": "f" * 40,
            "serverConfig": [entry(name, value) for name, value in config.items()],
            "webroot": {"files": len(files), "bytes": sum(map(len, files.values())),
                        "entries": [entry(name, value) for name, value in files.items()]},
        }
        (package / "production-upload-manifest.json").write_text(json.dumps(manifest), encoding="utf-8")
        return package

    def state_json(self):
        return json.loads((self.state / "current.json").read_text(encoding="utf-8"))

    def verify_public(self, _, wanted, *_config):
        value = json.loads((self.public / "cms-publication.json").read_text(encoding="utf-8"))
        self.assertEqual(value["collections"], wanted)
        self.assertEqual((self.public / "uk/index.html").read_bytes(), b"1")
        self.assertEqual((self.public / "de/people/new/index.html").read_bytes(), b"new")
        self.assertFalse((self.public / "de/people/former").exists())

    def reconcile(self, check=None, verify=None):
        return HOST.reconcile(
            self.state, self.public, self.candidate,
            require_receipt=check or (lambda *_: None), verify_public=verify or self.verify_public,
        )

    def verify_baseline(self):
        self.assertEqual((self.public / "uk/index.html").read_bytes(), b"0")
        self.assertEqual((self.public / "de/people/former/index.html").read_bytes(), b"former")
        self.assertFalse((self.public / "uk/people/new").exists())
        self.assertEqual((self.public / "wp-config.php").read_bytes(), b"not managed")
        self.assertEqual((self.public / "cms-publication.json").read_bytes(),
                         (self.previous / "webroot/cms-publication.json").read_bytes())

    def test_publishes_all_pages_and_archives_detail_with_no_effect_on_wordpress(self):
        self.assertTrue(self.reconcile())
        self.assertFalse(self.reconcile())
        self.assertEqual(self.state_json(), {"current": self.candidate, "previous": self.baseline})
        self.assertEqual((self.public / "wp-config.php").read_bytes(), b"not managed")

    def test_http_failure_rolls_back_additions_updates_and_archives(self):
        def verify(*args):
            self.verify_public(*args)
            raise RuntimeError("public check unavailable")

        with self.assertRaisesRegex(RuntimeError, "previous files preserved/restored"):
            self.reconcile(verify=verify)
        self.verify_baseline()
        self.assertEqual(self.state_json()["pending"], self.candidate)
        self.assertTrue(self.reconcile())

    def test_interruption_restores_partial_replacement_before_another_release(self):
        fs = HOST.HostedFilesystem(self.public)
        tx = HOST.REFRESH.StaticRefresh("/", self.previous, self.next, *HOST.REFRESH.build_plan(self.previous, self.next))
        tx.acquire(fs)
        HOST.write_private_json(self.state / "current.json", {"current": self.baseline, "pending": self.candidate})
        relative, prior, next_entry = tx.changes[0]
        tx.replace(fs, relative, self.next / "webroot", next_entry, tx.expected(prior))

        def check(*_):
            self.verify_baseline()
            raise RuntimeError("editor published again")

        with self.assertRaisesRegex(RuntimeError, "published again"):
            self.reconcile(check=check)
        self.assertEqual(self.state_json(), {"current": self.baseline})

    def test_tampered_config_and_unknown_public_bytes_never_overwritten(self):
        file = self.next / "server-config/legacy-redirects.htaccess"
        original = file.read_bytes()
        file.write_bytes(b"tampered")
        with self.assertRaisesRegex(ValueError, "digest does not match"):
            self.reconcile()
        file.write_bytes(original)
        (self.public / "uk/index.html").write_bytes(b"unrecognized bytes")
        with self.assertRaisesRegex(RuntimeError, "does not match the previous package"):
            self.reconcile()
        self.assertEqual((self.public / "uk/index.html").read_bytes(), b"unrecognized bytes")

    def test_sealed_zip_and_path_rules(self):
        archive = self.root / "package.zip"
        for noisy in (False, True):
            with ZipFile(archive, "w") as bundle:
                for file in self.next.rglob("*"):
                    if file.is_file():
                        bundle.write(file, file.relative_to(self.next).as_posix())
                if noisy:
                    bundle.writestr("webroot/uk/../invalid.html", "unexpected")
            sha = HOST.REFRESH.STAGE.sha256_file(archive)
            if not noisy:
                with self.assertRaisesRegex(ValueError, "SHA-256"):
                    HOST.unpack_release(archive, self.root / "invalid", "2" * 64)
                dest = self.root / "unpacked"
                HOST.unpack_release(archive, dest, sha)
                self.assertEqual(HOST.content_metadata(dest)[1], HOST.content_metadata(self.next)[1])
            else:
                with self.assertRaisesRegex(ValueError, "Unsafe manifest path"):
                    HOST.unpack_release(archive, self.root / "refused", sha)
        for filename in ("/wp-config.php", "/uk/plugin.php", "/uk/.htaccess", "/wp-content/private.json"):
            with self.assertRaises(ValueError):
                HOST.HostedFilesystem(self.public).path(filename)


if __name__ == "__main__":
    unittest.main()
