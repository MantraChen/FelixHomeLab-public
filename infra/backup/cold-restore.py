"""Rehearse the Windows archive on a blank Linux guest without reaching X99."""

import argparse
from contextlib import closing, contextmanager
import importlib.util
import json
import os
from pathlib import Path
import re
import shutil
import sqlite3
import subprocess
import sys
import tempfile
import time

def load_helper(filename):
    path = Path(__file__).with_name(filename)
    spec = importlib.util.spec_from_file_location(path.stem, path)
    helpers = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(helpers)
    return helpers


@contextmanager
def step(name, start):
    try:
        yield
    except (OSError, ValueError, KeyError, RuntimeError, sqlite3.Error, subprocess.SubprocessError) as error:
        print(json.dumps({"failed_step": name, "error": type(error).__name__,
                          "elapsed_seconds": round(time.monotonic() - start, 1)}), file=sys.stderr)
        raise SystemExit(1) from None


def verify_exaos(directory):
    db = directory / "license-kit.sqlite"
    with closing(sqlite3.connect(db.as_uri() + "?mode=ro&immutable=1", uri=True)) as authority:
        if authority.execute("PRAGMA foreign_key_check").fetchone() is not None:
            raise ValueError("EXAOS authorization references failed integrity checks")
        accounts, active, bound = authority.execute("""
            SELECT (SELECT count(*) FROM accounts),
                   (SELECT count(*) FROM entitlements WHERE edition_id = 'OS1.0' AND active = 1),
                   (SELECT count(*) FROM bindings WHERE group_id = 'ExaOS' AND enabled = 1)
        """).fetchone()
        if not accounts or not active:
            raise ValueError("EXAOS archive lacks existing accounts or active entitlements")
    public = json.loads((directory / "client-public.json").read_text(encoding="utf-8"))
    for file, field in (("kit-key.pem", "kitPublicKey"), ("distribution-key.pem", "distributionPublicKey")):
        derived = subprocess.run(
            ["openssl", "pkey", "-in", str(directory / file), "-pubout"],
            check=True, capture_output=True, timeout=10,
        ).stdout.decode("ascii")
        if derived.split() != public[field].split():
            raise ValueError("EXAOS signing key does not match the client trust root")
    return {"accounts": accounts, "active_entitlements": active, "enabled_bindings": bound,
            "signing_keys_matched": 2}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--archive", required=True, type=Path)
    parser.add_argument("--sha256", required=True)
    parser.add_argument("--postgres-image", required=True)
    parser.add_argument("--preflight", action="store_true")
    args = parser.parse_args()
    if (not args.preflight and sys.stdin.isatty()) or not re.fullmatch(r"[a-fA-F0-9]{64}", args.sha256):
        parser.error("supply an archive SHA-256 and pipe one recovery passphrase line")
    if not re.fullmatch(r"(?:[a-zA-Z0-9./:_-]+@)?sha256:[a-f0-9]{64}", args.postgres_image):
        parser.error("use a pinned PostgreSQL 18 image, preloaded in the guest")
    os.umask(0o077)
    start = time.monotonic()
    # Keep Docker operations on the guest even if an operator uses a remote context elsewhere.
    os.environ.pop("DOCKER_CONTEXT", None)
    os.environ["DOCKER_HOST"] = "unix:///var/run/docker.sock"
    with step("guest-tools", start):
        if sys.version_info < (3, 12):
            raise RuntimeError("Python 3.12 or newer is required")
        missing = [tool for tool in ("docker", "gpg", "openssl") if shutil.which(tool) is None]
        if missing:
            print(json.dumps({"missing_tools": missing}), file=sys.stderr)
            raise FileNotFoundError("Missing guest tools")
    with step("preloaded-postgresql-18-image", start):
        image_version = subprocess.run(
            ["docker", "run", "--rm", "--network", "none", "--pull", "never", "--entrypoint", "postgres",
             args.postgres_image, "--version"], check=True, capture_output=True, timeout=30,
        ).stdout
        if not re.search(rb"\bPostgreSQL\)?\s+18(?:\.|\s)", image_version):
            raise ValueError("the preloaded image does not provide PostgreSQL 18")
    helpers = load_helper("backup-x99-sqlite.py")
    collector = load_helper("collect-x99-production.py")
    with step("windows-archive-and-receipt", start):
        archive = args.archive.resolve(strict=True)
        if helpers.sha256(archive) != args.sha256.lower():
            raise ValueError("Windows receipt and guest archive SHA-256 differ")
    if args.preflight:
        print(json.dumps({"stamp": archive.name.split(".", 1)[0], "sha256": args.sha256.lower(),
                          "preflight": "ready", "elapsed_seconds": round(time.monotonic() - start, 1)}))
        return
    with step("windows-recovery-record", start):
        passphrase = sys.stdin.buffer.readline(46)
        if not re.fullmatch(rb"[A-Za-z0-9+/]{43}=\n", passphrase):
            raise ValueError("invalid sealed Windows recovery record")
    with step("complete-checkpoint", start):
        with tempfile.TemporaryDirectory(prefix="x99-cold-gnupg-") as gnupg:
            os.environ["GNUPGHOME"] = gnupg
            with helpers.unpack_checkpoint(archive, passphrase.rstrip(b"\n")) as staged:
                del passphrase
                summary = helpers.verify_checkpoint(staged)
                if "production" not in summary:
                    raise ValueError("this Windows archive lacks the complete production checkpoint")
                with step("exaos-entitlements-bindings-and-signing-keys", start):
                    exaos = verify_exaos(staged / "exaos")
                with step("exambia-postgres-archive-and-grantor", start):
                    with (staged / "production.tar.gz").open("rb") as source:
                        postgres = collector.restore_postgres(source, args.postgres_image)
    print(json.dumps({"stamp": archive.name.split(".", 1)[0], "sha256": args.sha256.lower(),
                      "exaos": exaos, "postgres": postgres, "elapsed_seconds": round(time.monotonic() - start, 1)}))


if __name__ == "__main__":
    main()
