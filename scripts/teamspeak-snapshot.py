#!/usr/bin/env python3
"""Save a private TeamSpeak SQLite snapshot and its configuration and files."""

import argparse
from contextlib import closing
import hashlib
import json
import os
from pathlib import Path
import shutil
import sqlite3

parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument("--source", type=Path, required=True)
parser.add_argument("--output", type=Path, required=True, help="A new private directory")
args = parser.parse_args()
os.umask(0o077)


def inventory(directory):
    files = {}
    names = ["server.ini", ".ts3server_license_accepted", "query_ip_allowlist.txt",
             "query_ip_denylist.txt", "query_ip_blocklist.txt", "licensekey.dat",
             "ssh_host_rsa_key"]
    paths = [directory / name for name in names if (directory / name).exists()]
    paths.extend((directory / "files").rglob("*"))
    for path in paths:
        if path.is_symlink():
            raise RuntimeError("Unexpected symlink in TeamSpeak data")
        if path.is_file():
            stat = path.stat()
            files[path.relative_to(directory)] = (stat.st_ino, stat.st_size, stat.st_mtime_ns, stat.st_ctime_ns)
    return files


before = inventory(args.source)
required = {Path("server.ini"), Path(".ts3server_license_accepted")}
if not required.issubset(before):
    raise RuntimeError("TeamSpeak configuration or existing license marker missing")
args.output.mkdir(mode=0o700, exist_ok=False)
(args.output / "files").mkdir()
(args.output / "logs").mkdir()
src_db = (args.source / "ts3server.sqlitedb").resolve()
target_db = args.output / "ts3server.sqlitedb"
with (
    closing(sqlite3.connect(src_db.as_uri() + "?mode=ro", uri=True)) as source,
    closing(sqlite3.connect(target_db)) as copy,
):
    source.backup(copy, pages=256, sleep=0.05)
    copy.execute("PRAGMA journal_mode=DELETE")
    if copy.execute("PRAGMA integrity_check").fetchall() != [("ok",)]:
        raise RuntimeError("TeamSpeak snapshot failed integrity check")
    servers = copy.execute("SELECT count(*) FROM servers").fetchone()[0]
    if servers < 1:
        raise RuntimeError("TeamSpeak snapshot has no virtual servers")

for relative in before:
    original, copied = args.source / relative, args.output / relative
    copied.parent.mkdir(parents=True, exist_ok=True)
    shutil.copyfile(original, copied)
    with original.open("rb") as left, copied.open("rb") as right:
        if hashlib.file_digest(left, "sha256").digest() != hashlib.file_digest(right, "sha256").digest():
            raise RuntimeError("Snapshot file differs from its source")
if inventory(args.source) != before:
    raise RuntimeError("TeamSpeak files changed during snapshot")
print(json.dumps({"virtual_servers": servers, "files_verified": len(before)}, sort_keys=True))
