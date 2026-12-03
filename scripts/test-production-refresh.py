"""Exercise the FTPS refresh, verification and recovery against an isolated fake server."""

from datetime import datetime, timedelta, timezone
import hashlib
import importlib.util
import json
from pathlib import Path, PurePosixPath
import tempfile
import unittest


SCRIPT = Path(__file__).with_name("refresh-production-ftps.py")
SPEC = importlib.util.spec_from_file_location("snb_refresh", SCRIPT)
MODULE = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(MODULE)
MISSING = MODULE.error_perm("550 missing")
RETIRE = "de/people/archived-name/index.html"
PAYLOAD = "de/people/archived-name/__next.$d$locale/people/$d$slug/__PAGE__.txt"
NEW = "uk/events/new-event/index.html"
HOME = "de/index.html"
ASSET = "_next/static/chunks/last-release.js"
PHOTO = "cms-media/" + "a" * 64 + ".webp"
RECEIPT = MODULE.STAGE.CMS_PUBLICATION_FILE


class FakeServer:
    def __init__(self, files):
        self.files = {"/" + path: content for path, content in files.items()}
        self.directories = {str(parent) for name in self.files for parent in PurePosixPath(name).parents}
        self.renames = []
        self.reject_overwrite = False

    def mkd(self, name):
        if name in self.directories or str(PurePosixPath(name).parent) not in self.directories:
            raise MISSING
        self.directories.add(name)

    def rmd(self, name):
        if name not in self.directories or any(item.startswith(name + "/") for item in {*self.files, *self.directories}):
            raise MISSING
        self.directories.remove(name)

    def size(self, name):
        if name not in self.files:
            raise MISSING
        return len(self.files[name])

    def retrbinary(self, command, callback, blocksize=8192):
        name = command.removeprefix("RETR ")
        if name not in self.files:
            raise MISSING
        callback(self.files[name])

    def storbinary(self, command, source):
        name = command.removeprefix("STOR ")
        if str(PurePosixPath(name).parent) not in self.directories:
            raise MISSING
        self.files[name] = source.read()

    def rename(self, source, target):
        if source not in self.files or (self.reject_overwrite and target in self.files):
            raise MISSING
        self.files[target] = self.files.pop(source)
        self.renames.append(target)

    def delete(self, name):
        if name not in self.files:
            raise MISSING
        del self.files[name]

    def close(self):
        pass


def package(root, files, *, older=False):
    entries = []
    for name, content in files.items():
        filename = root / "webroot" / Path(name)
        filename.parent.mkdir(parents=True, exist_ok=True)
        filename.write_bytes(content)
        entries.append({"path": name, "bytes": len(content), "sha256": hashlib.sha256(content).hexdigest()})
    (root / "server-config").mkdir()
    (root / "server-config" / "legacy-redirects.htaccess").write_bytes(b"rules")
    now = datetime.now(timezone.utc) - timedelta(days=10 if older else 0)
    manifest = {"schema": 1, "siteUrl": MODULE.STAGE.EXPECTED_SITE, "generatedAt": now.isoformat(), "webroot": {"entries": entries, "files": len(entries), "bytes": sum(len(data) for data in files.values())}}
    (root / MODULE.MANIFEST).write_text(json.dumps(manifest), encoding="utf8")


class RefreshTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.previous = Path(temp.name) / "previous"
        self.target = Path(temp.name) / "target"
        old = {HOME: b"old homepage", RETIRE: b"archived", PAYLOAD: b"archived payload", ASSET: b"js", PHOTO: b"image", RECEIPT: b"prior receipt"}
        new = {HOME: b"new homepage", NEW: b"new event", RECEIPT: b"target receipt"}
        package(self.previous, old, older=True)
        package(self.target, new)
        self.fake = FakeServer({**old, "wp-content/uploads/untouched.png": b"unrelated"})
        self.baseline = self.fake.files.copy()
        self.transaction = MODULE.StaticRefresh("/", self.previous, self.target, *MODULE.build_plan(self.previous, self.target))

    def apply(self, verifier=lambda: None):
        self.transaction.apply(lambda: self.fake, verifier)

    def test_success_updates_and_archives_but_retains_wp_and_old_chunks(self):
        expected = {"/" + HOME: b"new homepage", "/" + NEW: b"new event", "/" + ASSET: b"js", "/" + RECEIPT: b"target receipt", "/wp-content/uploads/untouched.png": b"unrelated"}

        def verify_http():
            self.assertNotIn("/de/people/archived-name", self.fake.directories)
            self.assertEqual({name: data for name, data in self.fake.files.items() if not name.startswith(self.transaction.lock)}, expected)

        self.apply(verify_http)
        self.assertEqual(self.fake.files, expected)
        self.assertNotIn(self.transaction.lock, self.fake.directories)
        self.assertEqual(self.fake.renames, ["/" + NEW, "/" + HOME, "/" + RECEIPT])

    def test_http_failure_restores_every_file_and_removes_new_route(self):
        def verify_http():
            raise RuntimeError("archived route still responds")

        with self.assertRaisesRegex(RuntimeError, "previous files preserved/restored"):
            self.apply(verify_http)
        self.assertEqual(self.fake.files, self.baseline)
        self.assertNotIn("/uk/events/new-event", self.fake.directories)
        self.assertEqual(self.fake.renames[-1], "/" + RECEIPT)

    def test_missing_baseline_or_refused_atomic_overwrite_preserves_live_bytes(self):
        self.fake.files["/" + NEW] = b"not owned by this release"
        with self.assertRaisesRegex(RuntimeError, "does not match the previous package"):
            self.apply()
        self.assertEqual(self.fake.renames, [])
        self.fake.delete("/" + NEW)
        self.fake.reject_overwrite = True
        with self.assertRaisesRegex(RuntimeError, "previous files preserved/restored"):
            self.apply()
        self.assertEqual(self.fake.files, self.baseline)

    def test_recover_from_interrupt_with_same_manifests_only(self):
        self.transaction.acquire(self.fake)
        for relative, before, after in self.transaction.changes[:2]:
            self.transaction.replace(self.fake, relative, self.target / "webroot", after, self.transaction.expected(before))
        with self.assertRaisesRegex(RuntimeError, "concurrent refresh"):
            self.apply()
        with self.assertRaisesRegex(RuntimeError, "not owned"):
            MODULE.StaticRefresh("/", self.previous, self.target, b"X" * 64, self.transaction.changes).restore(self.fake)
        self.fake.files["/" + HOME] = b"unknown page"
        with self.assertRaisesRegex(RuntimeError, "Unrecognized production bytes"):
            self.transaction.restore(self.fake)
        self.assertIn("/" + NEW, self.fake.files)
        self.fake.files["/" + HOME] = b"new homepage"
        self.transaction.restore(self.fake)
        self.transaction.release(self.fake)
        self.assertEqual(self.fake.files, self.baseline)

    def test_critical_paths_and_rule_changes_are_refused(self):
        for value in ("wp-content/index.html", "de/evil.php", "de/.htaccess", "de/line\nfeed.html", "de/../outside.txt"):
            with self.subTest(value=value), self.assertRaises(ValueError):
                MODULE.static_path(value)
        (self.target / "server-config" / "legacy-redirects.htaccess").write_bytes(b"other rules")
        with self.assertRaisesRegex(ValueError, "rules changed"):
            MODULE.build_plan(self.previous, self.target)


if __name__ == "__main__":
    unittest.main()
