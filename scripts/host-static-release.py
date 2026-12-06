"""Reconcile a verified static package on the hosting filesystem, without FTP or database writes."""

from datetime import date
import importlib.util
import json
import os
from pathlib import Path, PurePosixPath
import re
import shutil
import stat
from ftplib import error_perm
from zipfile import ZipFile


_spec = importlib.util.spec_from_file_location("snb_refresh", Path(__file__).with_name("refresh-production-ftps.py"))
REFRESH = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(REFRESH)
MAX_ARCHIVE_BYTES = 90_000_000
MAX_UNPACKED_BYTES = 160_000_000
PACKAGE_CONFIG = {
    "server-config/legacy-redirects.htaccess",
    "server-config/merge-production-htaccess.mjs",
    "server-config/.production-content.json",
    "production-upload-manifest.json",
}
COLLECTIONS = {"updates", "people", "courses", "events", "volunteer", "partners"}
STATIC_ROOTS = {"de", "uk", "_next", "_not-found", "404", "images", "documents", "cms-media", "snb-cutover-root", "__next.!KHJvb3Qp"}
STATIC_LEAF = {
    "404.html", "cms-publication.json", "_headers", "index.txt", "og.png", "file.svg", "globe.svg",
    "next.svg", "vercel.svg", "window.svg", "__next._full.txt", "__next._tree.txt", "__next.!KHJvb3Qp.__PAGE__.txt",
}


def managed_path(relative):
    p = REFRESH.static_path(relative)
    if str(p) != relative or (str(p) not in STATIC_LEAF and (len(p.parts) < 2 or p.parts[0] not in STATIC_ROOTS)):
        raise ValueError(f"Unmanaged automatic publication path: {relative}")
    return p


def archive_path(relative):
    if relative == ".nojekyll":
        return PurePosixPath(relative)  # Metadata only; never managed on the live host.
    return managed_path(relative)


def managed_directory(relative):
    p = PurePosixPath(relative)
    if not p.parts or p.parts[0] not in STATIC_ROOTS or str(p) != relative:
        raise ValueError(f"Unmanaged automatic publication directory: {relative}")
    managed_path(relative + "/placeholder.txt")
    return p


def unpack_release(source, destination, expected_sha):
    if (not re.fullmatch(r"[a-f0-9]{64}", expected_sha or "")
            or source.stat().st_size > MAX_ARCHIVE_BYTES or REFRESH.STAGE.sha256_file(source) != expected_sha):
        raise ValueError("Invalid archive length or SHA-256")
    destination.mkdir(mode=0o700)
    with ZipFile(source) as bundle:
        entries = bundle.infolist()
        if not entries or len(entries) > 4000 or sum(item.file_size for item in entries) > MAX_UNPACKED_BYTES:
            raise ValueError("Invalid package expansion size")
        allowed = set()
        seen = set()
        for item in entries:
            name = item.filename
            mode = stat.S_IFMT(item.external_attr >> 16)
            if item.is_dir():
                # Directories are created only as required by a validated file.
                continue
            if name.casefold() in seen or "\\" in name or mode not in (0, stat.S_IFREG):
                raise ValueError("Duplicate or unsupported archive member")
            seen.add(name.casefold())
            if name not in PACKAGE_CONFIG and name != "README.txt":
                if not name.startswith("webroot/"):
                    raise ValueError("Unexpected archive member")
                archive_path(name.removeprefix("webroot/"))
            allowed.add(name)
        if not PACKAGE_CONFIG.issubset(allowed):
            raise ValueError("Required package metadata is missing")
        for item in entries:
            if item.is_dir():
                continue
            target = destination.joinpath(*PurePosixPath(item.filename).parts)
            target.parent.mkdir(parents=True, exist_ok=True)
            with bundle.open(item) as src, target.open("xb") as dst:
                shutil.copyfileobj(src, dst, 1024 * 1024)


def content_metadata(package):
    manifest, _, files = REFRESH.load_package(package, fresh=False)
    for relative in files:
        archive_path(relative)
    config_entries = manifest.get("serverConfig")
    expected_config = {name.removeprefix("server-config/") for name in PACKAGE_CONFIG if name.startswith("server-config/")}
    if not isinstance(config_entries, list) or len(config_entries) != len(expected_config) or {
        entry.get("path") for entry in config_entries
    } != expected_config:
        raise ValueError("Invalid package server configuration metadata")
    for entry in config_entries:
        file = REFRESH.STAGE.local_path(package / "server-config" / entry["path"])
        if file.stat().st_size != entry.get("bytes") or REFRESH.STAGE.sha256_file(file) != entry.get("sha256"):
            raise ValueError("Package server configuration digest does not match")
    config = json.loads((package / "server-config/.production-content.json").read_text(encoding="utf-8"))
    if config.get("schema") != 1 or config.get("cmsSource") != "production" or config.get("source") != "editorial":
        raise ValueError("Candidate is not a verified production CMS build")
    registrations = config.get("registrations")
    if not isinstance(registrations, list) or len(registrations) > 200:
        raise ValueError("Invalid package registration manifest")
    slugs = set()
    for event in registrations:
        slug = event.get("slug")
        capacity = event.get("capacity")
        if (not isinstance(slug, str) or len(slug) > 120 or not re.fullmatch(r"[a-z0-9]+(?:-[a-z0-9]+)*", slug)
                or slug in slugs or type(capacity) is not int or not 1 <= capacity <= 500):
            raise ValueError("Invalid package event registration")
        starts = event.get("startsAt")
        if isinstance(starts, str) and re.fullmatch(r"\d{4}-\d{2}-\d{2}", starts):
            date.fromisoformat(starts)
        else:
            REFRESH.STAGE.parse_generated_at(starts)
        slugs.add(slug)
    receipt = json.loads((package / "webroot/cms-publication.json").read_text(encoding="utf-8"))
    hashes = receipt.get("collections")
    if receipt.get("schemaVersion") != 1 or not isinstance(hashes, dict) or set(hashes) != COLLECTIONS or not all(
        isinstance(value, str) and re.fullmatch(r"[a-f0-9]{64}", value) for value in hashes.values()
    ):
        raise ValueError("Invalid production publication receipt")
    if not re.fullmatch(r"[a-f0-9]{40}", manifest.get("sourceCommit") or ""):
        raise ValueError("Source commit is missing from package")
    return manifest, hashes, config


class HostedFilesystem:
    """Only implement the bounded filesystem operations used by StaticRefresh."""

    def __init__(self, base):
        self.base = base.resolve(strict=True)

    def path(self, remote, *, directory=False):
        p = PurePosixPath(remote)
        if p.anchor != "/" or str(p) != remote or ".." in p.parts or len(p.parts) < 2:
            raise ValueError("Unsafe host path")
        relative = p.relative_to("/")
        if p.parts[1:2] != (".ht-snb-refresh-lock",):
            (managed_directory if directory else managed_path)(str(relative))
        elif tuple(relative.parts[1:]) not in (((),) if directory else ((".ht-owner",), (".ht-pending",))):
            raise ValueError("Unexpected refresh lock path")
        target = self.base.joinpath(*relative.parts)
        if target.resolve() != target:
            raise ValueError("Symbolic links are not allowed in publication paths")
        return target

    def mkd(self, remote):
        try:
            target = self.path(remote, directory=True)
            target.mkdir(mode=0o700)
        except FileExistsError as error:
            raise error_perm("550 already exists") from error
        if target.name != ".ht-snb-refresh-lock":
            target.chmod(0o755)

    def rmd(self, remote):
        try:
            self.path(remote, directory=True).rmdir()
        except OSError as error:
            raise error_perm("550 cannot remove directory") from error

    def size(self, remote):
        target = self.path(remote)
        try:
            status = target.stat()
        except FileNotFoundError as error:
            raise error_perm("550 no file") from error
        if not stat.S_ISREG(status.st_mode):
            raise ValueError("Managed destination is not a regular file")
        return status.st_size

    def retrbinary(self, command, callback, blocksize=8192):
        with self.path(command.removeprefix("RETR ")).open("rb") as file:
            for block in iter(lambda: file.read(blocksize), b""):
                callback(block)

    def storbinary(self, command, source):
        target = self.path(command.removeprefix("STOR "))
        if target.parent.name != ".ht-snb-refresh-lock":
            raise ValueError("Direct writes are restricted to refresh staging")
        # A previous partial may exist only inside the same verified lock.
        with target.open("wb") as file:
            shutil.copyfileobj(source, file, 1024 * 1024)
            file.flush()
            os.fsync(file.fileno())

    def rename(self, source, target):
        partial = self.path(source)
        if partial.name != ".ht-pending" or partial.parent.name != ".ht-snb-refresh-lock":
            raise ValueError("Only the checked temporary file may be promoted")
        partial.chmod(0o644)
        os.replace(partial, self.path(target))

    def delete(self, target):
        self.path(target).unlink()

    def close(self):
        pass


def publish_files(previous, candidate, webroot, *, require_receipt, verify_public):
    _, before, before_config = content_metadata(previous)
    after_manifest, after, after_config = content_metadata(candidate)
    if before == after:
        return False
    require_receipt(before, after, before_config, after_config)
    transaction = REFRESH.StaticRefresh("/", previous, candidate, *REFRESH.build_plan(previous, candidate))
    for relative, _, _ in transaction.changes:
        managed_path(relative)
    transaction.apply(lambda: HostedFilesystem(webroot), lambda: verify_public(after_manifest, after, before_config, after_config))
    return True


def write_private_json(file, value):
    partial = file.with_name(file.name + ".tmp")
    with partial.open("w", encoding="utf-8") as handle:
        json.dump(value, handle)
        handle.flush()
        os.fsync(handle.fileno())
    os.replace(partial, file)
    if os.name == "posix":
        directory = os.open(file.parent, os.O_RDONLY | os.O_DIRECTORY)
        try:
            os.fsync(directory)
        finally:
            os.close(directory)


def package_dir(state_dir, bundle):
    if not isinstance(bundle, str) or not re.fullmatch(r"[a-f0-9]{64}", bundle):
        raise ValueError("Invalid private archive reference")
    directory = state_dir / "packages" / bundle
    if directory.resolve(strict=True) != directory:
        raise ValueError("Private package directory must not be a symlink")
    return directory


def recover_pending(state_dir, webroot, state):
    """Roll back only files matching one of the two known packages after interruption."""
    previous = package_dir(state_dir, state["current"])
    candidate = package_dir(state_dir, state["pending"])
    content_metadata(previous)
    content_metadata(candidate)
    transaction = REFRESH.StaticRefresh("/", previous, candidate, *REFRESH.build_plan(previous, candidate, fresh=False))
    for relative, _, _ in transaction.changes:
        managed_path(relative)
    fs = HostedFilesystem(webroot)
    if not fs.path(transaction.lock, directory=True).exists():
        # A normal rollback, or a successful apply interrupted before committing its
        # private pointer, can leave no lock. Reacquire and restore using checked bytes.
        transaction.acquire(fs)
    transaction.restore(fs)
    transaction.verify_baseline(fs)
    transaction.release(fs)
    write_private_json(state_dir / "current.json", {"current": state["current"]})


def reconcile(state_dir, webroot, bundle, *, require_receipt, verify_public):
    """Caller holds exclusive access to this private state and passes checked callbacks."""
    state_dir = state_dir.resolve(strict=True)
    webroot = webroot.resolve(strict=True)
    if state_dir == webroot or webroot in state_dir.parents or state_dir in webroot.parents:
        raise ValueError("The rollback store and public webroot must be separate")
    state_file = state_dir / "current.json"
    state = json.loads(state_file.read_text(encoding="utf-8"))
    if "pending" in state:
        recover_pending(state_dir, webroot, state)
    previous, candidate = [package_dir(state_dir, key) for key in (state["current"], bundle)]
    _, before, before_config = content_metadata(previous)
    _, after, after_config = content_metadata(candidate)
    if before == after:
        return False
    require_receipt(before, after, before_config, after_config)
    REFRESH.build_plan(previous, candidate)
    fs = HostedFilesystem(webroot)
    if fs.path("/.ht-snb-refresh-lock", directory=True).exists():
        raise RuntimeError("Another refresh owns the public webroot")
    write_private_json(state_file, {"current": state["current"], "pending": bundle})
    # Keep the pending pointer even when apply raises; a retry first verifies that
    # all affected public files were restored, before considering another package.
    publish_files(previous, candidate, webroot, require_receipt=lambda *_: None, verify_public=verify_public)
    write_private_json(state_file, {"current": bundle, "previous": state["current"]})
    return True
