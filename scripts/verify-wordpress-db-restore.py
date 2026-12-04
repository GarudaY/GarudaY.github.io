"""Verify an approved production SQL backup in disposable, pipe-only MariaDB."""

import argparse
from contextlib import contextmanager
from datetime import datetime, timezone
import gzip
import hashlib
import json
import os
from pathlib import Path
import re
import secrets
import shutil
import subprocess
import sys
import tempfile
import time


WORKSPACE = Path(__file__).resolve().parents[1]


def exe(runtime, name):
    p = runtime / (name + ".exe")
    if not p.is_file():
        raise RuntimeError("Missing previously verified MariaDB runtime")
    return str(p)


def run(args, *, data=None, password=None, timeout=60):
    env = {**os.environ}
    for key in ("MYSQL_PWD", "MYSQL_TCP_PORT", "MYSQL_HOST", "MYSQL_HOME"):
        env.pop(key, None)
    if password is not None:
        env["MYSQL_PWD"] = password
    return subprocess.run(
        args, input=data, capture_output=True, env=env, timeout=timeout,
        creationflags=subprocess.CREATE_NO_WINDOW,
    )


def checked(result, operation):
    if result.returncode:
        codes = sorted(set(re.findall(rb"(?:ERROR|Error)\s+(\d{3,5})", result.stderr)))
        suffix = " (" + ", ".join(code.decode() for code in codes) + ")" if codes else ""
        raise RuntimeError(operation + " failed" + suffix)
    return result.stdout


def inventory(sql):
    tables = set(re.findall(rb"(?im)^CREATE TABLE\s+`([a-z0-9_]+)`", sql))
    routines = len(re.findall(rb"(?im)^CREATE\b[^\r\n]*\b(?:FUNCTION|PROCEDURE)\s+`", sql))
    prefix, = [n[:-7] for n in tables if n.endswith(b"_options") and n[:-7]+b"usermeta" in tables]
    return tables, routines, prefix


@contextmanager
def isolated_import(sql, expected_routines, scratch_parent, runtime):
    ident = "snb_restore_" + secrets.token_hex(8)
    rootpass, importpass = secrets.token_hex(24), secrets.token_hex(24)
    instance_root = Path(tempfile.mkdtemp(prefix="snb-db-restore-check-", dir=scratch_parent)).resolve()
    instance = instance_root / "data"
    process = None
    try:
        checked(run([exe(runtime, "mariadb-install-db"), "--datadir=" + str(instance),
                     "--socket=" + ident, "--skip-networking", "--password=" + rootpass]),
                "Initialize private database")
        # A Windows named pipe is the sole transport; no service or network listener.
        with (instance_root / "maria.log").open("xb") as log:
            process = subprocess.Popen(
                [exe(runtime, "mariadbd"), "--defaults-file=" + str(instance / "my.ini"),
                 "--skip-networking", "--skip-name-resolve", "--enable-named-pipe",
                 "--socket=" + ident, "--event-scheduler=DISABLED",
                 "--skip-slave-start", "--local-infile=0", "--console"],
                stdout=log, stderr=log, creationflags=subprocess.CREATE_NO_WINDOW,
            )
        pipe = ["--no-defaults", "--protocol=pipe", "--socket=" + ident]
        client = [exe(runtime, "mariadb"), *pipe, "--batch", "--skip-column-names", "--binary-mode", "--local-infile=0"]

        def db(data, *, importer=False, database=None):
            user, password = ("restore_user", importpass) if importer else ("root", rootpass)
            return checked(run([*client, "--user=" + user, *([database] if database else [])],
                               data=data, password=password, timeout=120), "Private database query")

        for _ in range(60):
            probe = run([*client, "--user=root", "--execute=SELECT @@skip_networking, @@event_scheduler, @@version"],
                        password=rootpass, timeout=5)
            if probe.returncode == 0:
                break
            if process.poll() is not None:
                raise RuntimeError("Private database stopped before startup")
            time.sleep(.25)
        else:
            raise RuntimeError("Private named pipe did not start")
        isolation = probe.stdout.strip().split(b"\t")
        if isolation[:2] != [b"1", b"DISABLED"] or len(isolation) != 3:
            raise RuntimeError("Refusing to import without TCP and scheduled events disabled")
        db((f"CREATE DATABASE `{ident}` DEFAULT CHARACTER SET utf8mb4; "
            f"CREATE USER 'restore_user'@'localhost' IDENTIFIED BY '{importpass}'; "
            f"GRANT ALL ON `{ident}`.* TO 'restore_user'@'localhost';").encode())
        # Preserve the dump's stored function DEFINER, but never execute any routine.
        if expected_routines:
            db(b"GRANT SET USER ON *.* TO 'restore_user'@'localhost';")
        db(sql, importer=True, database=ident)
        del sql
        yield lambda query: db(query, database=ident), isolation[2].decode("ascii")
        checked(run([exe(runtime, "mariadb-admin"), *pipe, "--user=root", "shutdown"], password=rootpass, timeout=20),
                "Stop private database")
        if process.wait(timeout=20) != 0:
            raise RuntimeError("Private database did not shut down normally")
    finally:
        if process and process.poll() is None:
            process.terminate()
            process.wait(timeout=20)
        if instance_root.parent != scratch_parent or instance_root.resolve() != instance_root or not instance_root.name.startswith("snb-db-restore-check-"):
            raise RuntimeError("Unsafe temporary database path; automatic cleanup refused")
        shutil.rmtree(instance_root)


def verify(backup, runtime):
    if os.name != "nt":
        raise RuntimeError("This restore verifier requires Windows and a trusted MariaDB runtime")
    if not backup.is_dir() or backup.is_relative_to(WORKSPACE) or WORKSPACE.is_relative_to(backup):
        raise RuntimeError("Source must be a private production backup outside the repository")
    if runtime.is_relative_to(backup):
        raise RuntimeError("Use a trusted MariaDB runtime outside the backup")
    output = backup / "database-restore-proof.json"
    if output.exists() or (backup / "INCOMPLETE.txt").exists():
        raise RuntimeError("Expected complete backup and a new private restore receipt")
    summary = json.loads((backup / "backup-summary.json").read_text(encoding="utf-8"))
    name = summary["database"]
    if not re.fullmatch(r"database-\d{4}-\d{2}-\d{2}\.sql\.gz", name):
        raise RuntimeError("Unexpected database name")
    compressed = (backup / name).read_bytes()
    digest = hashlib.sha256(compressed).hexdigest()
    if digest != summary["databaseSha256"] or len(compressed) != summary["databaseBytes"]:
        raise RuntimeError("The SQL export does not match the backup manifest")
    sql = gzip.decompress(compressed)
    expected, expected_routines, prefix = inventory(sql)
    if len(expected) != summary["databaseTables"]:
        raise RuntimeError("SQL table inventory does not match the manifest")
    del compressed
    with isolated_import(sql, expected_routines, backup, runtime) as (db, engine):
        rows = [row.split(b"\t") for row in db(b"SHOW FULL TABLES;").splitlines()]
        if any(len(row) != 2 or row[1] != b"BASE TABLE" for row in rows) or {row[0] for row in rows} != expected:
            raise RuntimeError("Restored database has a different table inventory")

        def table_ident(name):
            return b"`" + name + b"`"

        checks = db(b"CHECK TABLE " + b",".join(table_ident(n) for n in sorted(expected)) + b";")
        valid = {row[0].split(b".", 1)[-1] for line in checks.splitlines()
                 if len(row := line.split(b"\t")) == 4 and row[2:] == [b"status", b"OK"]}
        if valid != expected:
            raise RuntimeError("At least one restored table did not pass CHECK TABLE")
        restored_routines = int(db(b"SELECT COUNT(*) FROM information_schema.ROUTINES WHERE ROUTINE_SCHEMA=DATABASE();"))
        if restored_routines != expected_routines:
            raise RuntimeError("Restored database has a different stored routine inventory")
        core = [prefix + name for name in (b"options", b"users", b"usermeta", b"posts", b"postmeta")]
        counts = db(b" ".join(b"SELECT COUNT(*) FROM " + table_ident(n) + b";" for n in core))
        if len(values := counts.splitlines()) != len(core) or any(int(v) < 1 for v in values):
            raise RuntimeError("A restored core WordPress table is unexpectedly empty")
        canonical = db(b"SELECT COUNT(*) FROM " + table_ident(prefix + b"options") +
                       b" WHERE option_name IN ('home','siteurl') AND TRIM(TRAILING '/' FROM option_value)='https://sonnenblume-mg.com';")
        if canonical.strip() != b"2":
            raise RuntimeError("Restored WordPress does not identify the production domain")
        verified = {
            "verifiedAt": datetime.now(timezone.utc).isoformat(),
            "sourceDatabase": name, "sha256": digest, "tablesRestored": len(expected),
            "tablesPassedCheck": len(valid), "nonemptyCoreTables": len(core),
            "storedRoutinesRestored": restored_routines,
            "canonicalOptionsMatched": 2, "engine": engine,
            "isolation": "private Windows named pipe, TCP and events disabled",
            "serverStopped": True, "applicationRun": False, "mailSent": False,
        }
    with output.open("x", encoding="utf-8") as file:
        json.dump(verified, file, indent=2)
        file.write("\n")
    print(f"Restored and checked {len(expected)} production tables over a private pipe; TCP disabled.")


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--backup", required=True, type=Path)
    parser.add_argument("--mariadb-bin", required=True, type=Path, help="Trusted MariaDB Windows bin directory")
    args = parser.parse_args()
    try:
        verify(args.backup.resolve(), args.mariadb_bin.resolve())
    except Exception as error:
        print(str(error) if type(error) is RuntimeError else type(error).__name__, file=sys.stderr)
        sys.exit(1)
