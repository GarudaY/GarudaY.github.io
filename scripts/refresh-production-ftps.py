"""Refresh manifest-owned static files with a verified baseline and reversible writes."""

import argparse
from contextlib import closing
from ftplib import error_perm
import hashlib
import importlib.util
from io import BytesIO
import json
import os
from pathlib import Path, PurePosixPath
import re
import subprocess


HERE = Path(__file__).resolve().parent
SPEC = importlib.util.spec_from_file_location("snb_stage", HERE / "stage-production-ftps.py")
STAGE = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(STAGE)
MANIFEST = "production-upload-manifest.json"
DOMAIN = STAGE.EXPECTED_CONFIRMATION
ARCHIVE_PATH = re.compile(
    r"(?:de|uk)/(?:courses|events|people)/[a-z0-9]+(?:-[a-z0-9]+)*/"
    r"(?:[a-z0-9_.$-]+/)*[a-z0-9_.$-]+\.(?:html|txt|rsc)", re.I | re.ASCII,
)
ARCHIVE_IMAGE = re.compile(r"cms-media/[a-f0-9]{64}\.webp")
STATIC_SUFFIXES = set(".html .txt .rsc .css .js .map .svg .png .jpg .jpeg .avif .webp .ico .xml .pdf .mp4 .webm .woff .woff2 .json".split())


def static_path(relative):
    normalized = STAGE.normalize_relative(relative)
    # Next emits static chunks beneath literal bracketed App Router segment names.
    chunk = normalized.parts[:3] == ("_next", "static", "chunks")
    if any(
        part.startswith(".") or not (re.fullmatch(r"[\w.$!()+-]+", part)
            or (chunk and re.fullmatch(r"\[(?:\.\.\.)?[a-zA-Z0-9_-]+\]", part)))
        for part in normalized.parts
    ) or normalized.parts[0].lower().startswith("wp-"):
        raise ValueError(f"Unmanaged production path: {relative}")
    if relative != "_headers" and normalized.suffix.lower() not in STATIC_SUFFIXES:
        raise ValueError(f"Production refresh does not write this file type: {relative}")
    return normalized


def load_package(directory, *, fresh):
    raw = (directory / MANIFEST).read_bytes()
    manifest = json.loads(raw)
    files = STAGE.validate_package(
        manifest, directory / "webroot", max_age_hours=24 if fresh else float("inf")
    )
    return manifest, raw, {entry["path"]: entry for entry in files}


def build_plan(previous, target, *, fresh=True):
    prior, prior_raw, old = load_package(previous, fresh=False)
    proposed, proposed_raw, new = load_package(target, fresh=fresh)
    if STAGE.parse_generated_at(proposed["generatedAt"]) <= STAGE.parse_generated_at(prior["generatedAt"]):
        raise ValueError("The target package must be newer than the previous package")
    rules = "legacy-redirects.htaccess"
    if (previous / "server-config" / rules).read_bytes() != (target / "server-config" / rules).read_bytes():
        raise ValueError("Legacy redirect rules changed; a content refresh cannot alter server configuration")

    additions, updates, retirements = [], [], []
    for relative, entry in sorted(new.items()):
        before = old.get(relative)
        if before == entry:
            continue
        static_path(relative)
        (additions if before is None else updates).append((relative, before, entry))
    for relative, entry in sorted(old.items()):
        if relative not in new and (relative == STAGE.CMS_PUBLICATION_FILE or ARCHIVE_PATH.fullmatch(relative) or ARCHIVE_IMAGE.fullmatch(relative)):
            static_path(relative)
            retirements.append((relative, entry, None))
    # Old hashed JS/CSS stay available for visitors who opened pages before this update.
    identity = hashlib.sha256(prior_raw + b"\0" + proposed_raw).hexdigest().encode("ascii")
    content = additions + updates + retirements
    # A version marker is only credible after its pages and archival changes are in place.
    return identity, sorted(content, key=lambda change: change[0] == STAGE.CMS_PUBLICATION_FILE)


class StaticRefresh:
    def __init__(self, remote_root, previous, target, identity, changes):
        if remote_root not in ("/", f"/{DOMAIN}"):
            raise ValueError("Refresh is limited to the approved production webroot")
        self.root = PurePosixPath(remote_root)
        self.previous = previous / "webroot"
        self.target = target / "webroot"
        self.changes = changes
        self.identity = identity
        self.lock = str(self.root / ".ht-snb-refresh-lock")
        self.owner = self.lock + "/.ht-owner"
        self.partial = self.lock + "/.ht-pending"

    def acquire(self, ftp):
        try:
            ftp.mkd(self.lock)
        except error_perm as error:
            raise RuntimeError("Cannot acquire production refresh lock; check for an interrupted or concurrent refresh") from error
        ftp.storbinary(f"STOR {self.owner}", BytesIO(self.identity))
        self.require_owner(ftp)

    def require_owner(self, ftp):
        if STAGE.remote_size(ftp, self.owner) != len(self.identity) or STAGE.remote_sha256(ftp, self.owner) != hashlib.sha256(self.identity).hexdigest():
            raise RuntimeError("Refresh lock is not owned by these two manifests")

    def release(self, ftp):
        self.require_owner(ftp)
        if STAGE.remote_size(ftp, self.partial) is not None:
            ftp.delete(self.partial)
        ftp.delete(self.owner)
        ftp.rmd(self.lock)

    def remote(self, relative):
        return str(self.root / static_path(relative))

    @staticmethod
    def state(ftp, remote):
        size = STAGE.remote_size(ftp, remote)
        return None if size is None else (size, STAGE.remote_sha256(ftp, remote))

    @staticmethod
    def expected(entry):
        return None if entry is None else (entry["bytes"], entry["sha256"])

    def verify_baseline(self, ftp):
        for relative, before, _ in self.changes:
            if self.state(ftp, self.remote(relative)) != self.expected(before):
                raise RuntimeError(f"Production file does not match the previous package: {relative}")

    def ensure_parents(self, ftp, remote):
        parents = PurePosixPath(remote).parents
        for parent in reversed(parents):
            if parent == self.root or self.root not in parent.parents:
                continue
            try:
                ftp.mkd(str(parent))
            except error_perm as error:
                if not str(error).startswith("550"):
                    raise

    def prune_archived_directories(self, ftp, paths):
        directories = set()
        for relative in paths:
            if not ARCHIVE_PATH.fullmatch(relative):
                continue
            for parent in PurePosixPath(relative).parents:
                if len(parent.parts) >= 3:
                    directories.add(self.root / parent)
        for directory in sorted(directories, key=lambda value: (-len(value.parts), str(value))):
            try:
                ftp.rmd(str(directory))
            except error_perm as error:
                # Non-empty directories can belong to surviving routes or other files.
                if not str(error).startswith("550"):
                    raise

    def replace(self, ftp, relative, source, desired, expected):
        remote = self.remote(relative)
        if desired is not None:
            local = STAGE.local_path(source / Path(*static_path(relative).parts))
            expected_local = self.expected(desired)
            if (local.stat().st_size, STAGE.sha256_file(local)) != expected_local:
                raise RuntimeError(f"Local file changed after package validation: {relative}")
            self.ensure_parents(ftp, remote)
            with local.open("rb") as handle:
                ftp.storbinary(f"STOR {self.partial}", handle)
            if self.state(ftp, self.partial) != expected_local:
                raise RuntimeError(f"Upload staging checksum mismatch: {relative}")
        if self.state(ftp, remote) != expected:
            raise RuntimeError(f"Production file changed during refresh: {relative}")
        if desired is None:
            ftp.delete(remote)
        else:
            # Require an atomic RNTO. Never delete a live file to make an overwrite work.
            ftp.rename(self.partial, remote)
        if self.state(ftp, remote) != self.expected(desired):
            raise RuntimeError(f"Production checksum mismatch after applying: {relative}")

    def restore(self, ftp, attempted=None):
        self.require_owner(ftp)
        changes = self.changes if attempted is None else attempted
        # Read all affected states before attempting any rollback. Refuse third-party changes.
        pending = []
        for relative, before, after in reversed(changes):
            live = self.state(ftp, self.remote(relative))
            if live == self.expected(before):
                continue
            if live != self.expected(after):
                raise RuntimeError(f"Unrecognized production bytes; recovery stopped: {relative}")
            pending.append((relative, before, live))
        for relative, before, live in sorted(pending, key=lambda change: change[0] == STAGE.CMS_PUBLICATION_FILE):
            self.replace(ftp, relative, self.previous, before, live)
        self.prune_archived_directories(ftp, [relative for relative, before, _ in pending if before is None])

    def apply(self, connect, verify_http):
        attempted = []
        acquired = False
        try:
            with closing(connect()) as ftp:
                self.acquire(ftp)
                acquired = True
                self.verify_baseline(ftp)
                for relative, before, after in self.changes:
                    if relative == STAGE.CMS_PUBLICATION_FILE:
                        continue
                    attempted.append((relative, before, after))
                    self.replace(ftp, relative, self.target, after, self.expected(before))
                self.prune_archived_directories(ftp, [relative for relative, _, after in self.changes if after is None])
                for relative, before, after in self.changes:
                    if relative == STAGE.CMS_PUBLICATION_FILE:
                        attempted.append((relative, before, after))
                        self.replace(ftp, relative, self.target, after, self.expected(before))
            # Do not keep an FTPS session idle while fetching all public URLs.
            verify_http()
        except (Exception, KeyboardInterrupt) as failure:
            if not acquired:
                raise
            try:
                with closing(connect()) as rollback:
                    self.restore(rollback, attempted)
                    self.release(rollback)
            except Exception as error:
                raise RuntimeError(f"Refresh failed ({failure}); rollback incomplete: {error}. Keep both packages and run explicit recovery.") from error
            raise RuntimeError(f"Refresh failed; previous files preserved/restored: {failure}") from failure
        with closing(connect()) as ftp:
            self.release(ftp)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--previous", required=True, type=Path)
    parser.add_argument("--next", required=True, type=Path)
    parser.add_argument("--remote-root", default="/")
    parser.add_argument("--node", required=True)
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--apply", action="store_true")
    mode.add_argument("--recover", action="store_true")
    args = parser.parse_args()
    previous, target = args.previous.resolve(), args.next.resolve()
    refresh = StaticRefresh(args.remote_root, previous, target, *build_plan(previous, target, fresh=not args.recover))
    counts = [sum(predicate(old, new) for _, old, new in refresh.changes) for predicate in (
        lambda old, new: old is None, lambda old, new: old is not None and new is not None,
        lambda old, new: new is None,
    )]
    print(f"Refresh plan: {counts[0]} additions, {counts[1]} updates, {counts[2]} archived files", flush=True)
    if not args.apply and not args.recover:
        return
    if os.environ.get("SNB_PRODUCTION_DEPLOY_CONFIRM") != DOMAIN:
        raise RuntimeError("Explicit production confirmation is required")
    host = os.environ.get("SNB_FTPS_HOST", "w01e41a4.kasserver.com")
    if host != "w01e41a4.kasserver.com":
        raise ValueError("Refresh is limited to the registered production FTPS host")
    connect = lambda: STAGE.connect(host)
    if args.recover:
        with closing(connect()) as ftp:
            refresh.restore(ftp)
            refresh.release(ftp)
        print("Previous production files restored and rechecked by FTPS.")
    else:
        refresh.apply(connect, lambda: subprocess.run([
            args.node, str(HERE / "refresh-production.mjs"), "--previous", str(previous),
            "--next", str(target), "--verify-published",
        ], check=True))
        print("Production refresh and archived URLs verified.")


if __name__ == "__main__":
    try:
        main()
    except (OSError, ValueError, RuntimeError, error_perm) as error:
        raise SystemExit(f"Production refresh stopped: {error}") from error
