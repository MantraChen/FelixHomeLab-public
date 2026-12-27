#!/usr/bin/env python3
"""Write a verified Kuma SQLite snapshot to a new private directory."""

import argparse
from contextlib import closing
import json
import os
from pathlib import Path
import sqlite3

parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument("--source", type=Path, required=True, help="Source kuma.db")
parser.add_argument("--output", type=Path, required=True, help="A new snapshot directory")
parser.add_argument("--isolated", action="store_true", help="Disable copied monitors and remove copied notifications")
args = parser.parse_args()

os.umask(0o077)
args.output.mkdir(mode=0o700, exist_ok=False)
with (
    closing(sqlite3.connect(args.source.resolve().as_uri() + "?mode=ro", uri=True)) as source,
    closing(sqlite3.connect(args.output / "kuma.db")) as snapshot,
):
    source.backup(snapshot, pages=256, sleep=0.05)
    if args.isolated:
        with snapshot:
            snapshot.execute("UPDATE monitor SET active=0")
            snapshot.execute("DELETE FROM monitor_notification")
            snapshot.execute("DELETE FROM notification")
    snapshot.execute("PRAGMA journal_mode=DELETE")
    if snapshot.execute("PRAGMA integrity_check").fetchall() != [("ok",)]:
        raise RuntimeError("Kuma snapshot failed integrity check")
    counts = {
        key: snapshot.execute(statement).fetchone()[0]
        for key, statement in (
            ("monitors", "SELECT count(*) FROM monitor"),
            ("active", "SELECT count(*) FROM monitor WHERE active=1"),
            ("notifications", "SELECT count(*) FROM notification"),
            ("status_pages", "SELECT count(*) FROM status_page"),
            ("heartbeats", "SELECT count(*) FROM heartbeat"),
        )
    }
    if args.isolated and (counts["active"] or counts["notifications"]):
        raise RuntimeError("isolated snapshot still has active probes or notifications")
print(json.dumps(counts, sort_keys=True))
