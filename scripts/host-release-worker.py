"""Private host worker. Its webroot/configuration are fixed by the local installer."""

import hashlib
import json
import os
from pathlib import Path
import re
import runpy
import secrets
import shutil
import sys
from concurrent.futures import ThreadPoolExecutor
from urllib.error import HTTPError
from urllib.parse import quote, urlencode
from urllib.request import HTTPRedirectHandler, Request, build_opener


ROOT = Path(__file__).resolve().parent
HOST = runpy.run_path(str(ROOT / "host-static-release.py"))
SITE = "https://sonnenblume-mg.com"
HTTP_MAX = 2_000_000


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None


def get_public(path, *, expected=200, json_response=False):
    if not path.startswith("/") or path.startswith("//"):
        raise ValueError("Expected a site-local URL")
    request = Request(SITE + path, headers={
        "Accept": "application/json" if json_response else "*/*",
        "Cache-Control": "no-cache",
        "User-Agent": "SONNENBLUME-content-verifier/1",
    })
    try:
        response = build_opener(NoRedirect).open(request, timeout=8)
    except HTTPError as error:
        if error.code != expected:
            error.close()
            raise RuntimeError(f"Unexpected public HTTP status: {error.code}") from error
        response = error
    with response:
        if response.code != expected or (json_response and response.headers.get_content_type() != "application/json"):
            raise ValueError("Unexpected public HTTP status or content type")
        data = response.read(HTTP_MAX + 1)
        if not data or len(data) > HTTP_MAX:
            raise ValueError("Unexpected public response length")
        return data


def public_hashes():
    def fetch(name):
        data = get_public("/index.php?" + urlencode({"rest_route": f"/sonnenblume/v1/{name}/public"}), json_response=True)
        feed = json.loads(data)
        if feed.get("schemaVersion") != 1 or not isinstance(feed.get("items"), list):
            raise ValueError(f"Bad WordPress feed: {name}")
        return name, hashlib.sha256(data).hexdigest()

    with ThreadPoolExecutor(max_workers=4) as executor:
        return dict(executor.map(fetch, sorted(HOST["COLLECTIONS"])))


def public_marker():
    marker = json.loads(get_public("/cms-publication.json", json_response=True))
    if marker.get("schemaVersion") != 1:
        raise ValueError("Bad public version receipt")
    return marker.get("collections")


def verify_registrations(before, after):
    availability_path = "/wp-json/sonnenblume/v1/registrations?"
    old = {event["slug"] for event in before["registrations"]}
    new = {event["slug"]: event["capacity"] for event in after["registrations"]}

    def fetch(slug):
        data = json.loads(get_public(
            availability_path + urlencode({"event": slug}), expected=200 if slug in new else 404, json_response=True,
        ))
        if slug not in new:
            if data.get("code") != "event_unavailable":
                raise ValueError("WordPress has not confirmed that an archived registration is closed")
            return
        seats = data.get("remainingSeats")
        if (data.get("eventSlug") != slug or data.get("capacity") != new[slug]
                or type(seats) is not int or not 0 <= seats <= new[slug]):
            raise ValueError("WordPress has not confirmed event registration availability")

    with ThreadPoolExecutor(max_workers=4) as executor:
        list(executor.map(fetch, sorted(old | set(new))))


def verify_public(manifest, planned, before_config, after_config):
    if public_marker() != planned or public_hashes() != planned:
        raise ValueError("Public version or WordPress changed during the release")
    pages = {entry["path"]: entry["sha256"] for entry in manifest["webroot"]["entries"]}
    checks = [f"{locale}/{page}/index.html" for locale in ("uk", "de")
              for page in ("", "courses", "events", "team", "join")]
    checks = [relative.replace("//", "/") for relative in checks]
    checks = [relative for relative in checks if relative in pages]
    if len(checks) < 6:
        raise ValueError("Expected bilingual pages are missing")

    def check(relative):
        path = "/" + quote(relative.removesuffix("index.html"), safe="/")
        if hashlib.sha256(get_public(path)).hexdigest() != pages[relative]:
            raise ValueError(f"Public page differs from the verified release: {relative}")

    with ThreadPoolExecutor(max_workers=4) as executor:
        list(executor.map(check, checks))
    verify_registrations(before_config, after_config)


def require_current(before, after, before_config, after_config):
    if public_marker() != before:
        raise ValueError("Installed static baseline no longer matches the known package")
    if public_hashes() != after:
        raise ValueError("WordPress changed after the build; the next check must rebuild")
    verify_registrations(before_config, after_config)


def expand(archive, digest):
    if not re.fullmatch(r"[a-f0-9]{64}", digest):
        raise ValueError("Invalid GitHub artifact digest")
    if archive.resolve(strict=True) != archive or HOST["REFRESH"].STAGE.sha256_file(archive) != digest:
        raise ValueError("Invalid archive path or digest")
    package = ROOT / "packages" / digest
    if not package.exists():
        pending = package.with_name("unpacked-" + secrets.token_hex(8))
        try:
            HOST["unpack_release"](archive, pending, digest)
            HOST["content_metadata"](pending)
            pending.rename(package)
        finally:
            if pending.exists():
                shutil.rmtree(pending)
    return HOST["package_dir"](ROOT, digest)


def publish(digest, mode):
    import fcntl  # Hosting is Linux; public verification also runs on development hosts.

    if mode not in ("prod", "prod-check") or not re.fullmatch(r"[a-f0-9]{64}", digest):
        raise ValueError("Invalid GitHub delivery mode or artifact digest")
    config = json.loads((ROOT / "host.json").read_text(encoding="utf-8"))
    if (config.get("enabled") is not True and mode != "prod-check") or config.get("origin") != SITE:
        raise ValueError("Automatic production delivery is disabled")
    webroot = Path(config["webroot"]).resolve(strict=True)
    if webroot.name != "sonnenblume-mg.com" or ROOT == webroot or webroot in ROOT.parents or ROOT in webroot.parents:
        raise ValueError("Refusing a non-production or non-private hosting path")
    os.umask(0o077)
    with (ROOT / "worker.lock").open("a+b") as worker_lock:
        fcntl.flock(worker_lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        # A separate, validated public package must never be treated as executable.
        archive = ROOT / "inbox" / (digest + ".zip")
        package = expand(archive, digest)
        pointer = ROOT / "current.json"
        if not pointer.exists():
            baseline = config["baseline"]
            initial = expand(ROOT / "baseline.zip", baseline)
            manifest, hashes, before_config = HOST["content_metadata"](initial)
            verify_public(manifest, hashes, before_config, before_config)
            HOST["write_private_json"](pointer, {"current": baseline})
        if mode == "prod-check":
            state = json.loads(pointer.read_text(encoding="utf-8"))
            if "pending" in state:
                raise ValueError("Cannot run a read-only check on an interrupted release")
            initial = HOST["package_dir"](ROOT, state["current"])
            manifest, installed, before_config = HOST["content_metadata"](initial)
            _, proposed, after_config = HOST["content_metadata"](package)
            if installed != proposed:
                raise ValueError("The check cannot publish new WordPress content")
            verify_public(manifest, installed, before_config, after_config)
            archive.unlink()
            return False
        changed = HOST["reconcile"](ROOT, webroot, digest, require_receipt=require_current, verify_public=verify_public)
        archive.unlink()
        return changed


if __name__ == "__main__":
    try:
        if len(sys.argv) != 3:
            raise ValueError("Expected a verified artifact digest and release mode")
        print("published" if publish(sys.argv[1], sys.argv[2]) else "already current")
    except (ValueError, RuntimeError, OSError) as error:
        print(str(error), file=sys.stderr)
        sys.exit(1)
