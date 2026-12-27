"""Prepare encrypted copies of X99 SQLite databases and selected native files."""

import base64
import hashlib
import io
import json
import os
from pathlib import Path
import re
import shutil
import sqlite3
import subprocess
import sys
import tarfile
import tempfile
import time
from contextlib import closing, contextmanager
from datetime import UTC, datetime, timedelta
from stat import S_ISREG


HOME = Path.home()
DEPLOY = Path(os.environ.get("HOMELAB_DEPLOY_ROOT", str(HOME / "deploy")))
DATABASES = {
    "blog/content.db": "blog/data/data.db",
    "nbcalc/nbcalc.sqlite": "nbcalc/shared/data/nbcalc.sqlite",
    "kuma/kuma.db": "homelab/shared/kuma/kuma.db",
    "portal/metrics.sqlite": "homelab/shared/portal/metrics.sqlite",
    "teamspeak/ts3server.sqlitedb": "homelab/shared/ts3/ts3server.sqlitedb",
    "exaos/license-kit.sqlite": "exaos/shared/.data/license-kit.sqlite",
}
NBCALC_FILES = {
    "source.tar.gz": DEPLOY / "nbcalc/source.tar.gz",
    "native.env": DEPLOY / "nbcalc/shared/native.env",
    "runtime.env": DEPLOY / "nbcalc/shared/runtime.env",
    "nbcalc.service": HOME / ".config/systemd/user/nbcalc.service",
}
CHECKPOINT_FILES = {
    "sakurafrp/config.json": Path(os.environ.get("SAKURA_CONFIG", str(DEPLOY / "sakura/config/config.json"))),
    "systemd/sakurafrp.service": Path(os.environ.get("SAKURA_SERVICE_UNIT", "/etc/systemd/system/sakurafrp.service")),
    "nbcalc/openresty-proxy.conf": Path(os.environ.get("CALC_PROXY_CONF", "/opt/1panel/www/sites/calc.example.com/proxy/root.conf")),
    "teamspeak/server.ini": DEPLOY / "homelab/shared/ts3/server.ini",
    "teamspeak/query_ip_allowlist.txt": DEPLOY / "homelab/shared/ts3/query_ip_allowlist.txt",
    "teamspeak/query_ip_denylist.txt": DEPLOY / "homelab/shared/ts3/query_ip_denylist.txt",
    "exaos/local.json": DEPLOY / "exaos/shared/.data/local.json",
    "exaos/go.json": DEPLOY / "exaos/shared/.data/go.json",
    "exaos/kit-key.pem": DEPLOY / "exaos/shared/.data/kit-key.pem",
    "exaos/distribution-key.pem": DEPLOY / "exaos/shared/.data/distribution-key.pem",
    "exaos/client-public.json": DEPLOY / "exaos/shared/.data/client-public.json",
    "exaos/client-base.exe": DEPLOY / "exaos/shared/.data/client-base.exe",
}
for service in ("exaos-authority", "exaos-policy", "felix-kuma", "felix-portal", "felix-ts3"):
    name = f"{service}.service"
    CHECKPOINT_FILES[f"systemd/{name}"] = HOME / ".config/systemd/user" / name

CHECKPOINT_DIRECTORIES = {
    "teamspeak/files": DEPLOY / "homelab/shared/ts3/files",
    "exaos/client-bases": DEPLOY / "exaos/shared/.data/client-bases",
    "kuma/upload": DEPLOY / "homelab/shared/kuma/upload",
}

DEPLOYMENT_CONFIGS = {
    "portal": ("homelab/shared/portal-deployment",
               "homelab/compose-portal", ("compose.yaml",)),
    "kuma": ("homelab/shared/kuma-deployment",
             "homelab/compose-kuma", ("compose.yaml",)),
    "teamspeak": ("homelab/shared/ts3-deployment",
                  "homelab/compose-teamspeak", ("compose.yaml", "start.sh")),
    "exaos": ("exaos/shared/server-deployment", "exaos/compose", ("compose.yaml",)),
}


def sha256(path):
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def fingerprint(path):
    st = path.lstat()
    if not S_ISREG(st.st_mode):
        raise ValueError(f"expected a regular file: {path.name}")
    return st.st_dev, st.st_ino, st.st_size, st.st_mtime_ns, st.st_ctime_ns


def checkpoint_inputs():
    inputs = dict(CHECKPOINT_FILES)
    optional_files = {
        "portal/compose.yaml": DEPLOY / "homelab/compose-portal/compose.yaml",
        "portal/access.env": DEPLOY / "homelab/shared/access.env",
        "teamspeak/.ts3server_license_accepted": DEPLOY / "homelab/shared/ts3/.ts3server_license_accepted",
    }
    inputs.update((name, path) for name, path in optional_files.items()
                  if path.exists() or path.is_symlink())
    for name, (marker_path, directory, filenames) in DEPLOYMENT_CONFIGS.items():
        marker = DEPLOY / marker_path
        if not marker.exists() and not marker.is_symlink():
            continue
        fingerprint(marker)
        mode = marker.read_text(encoding="utf-8").strip()
        if mode not in ("native", "container"):
            raise ValueError(f"unexpected deployment mode for {name}")
        inputs[f"{name}/deployment"] = marker
        if mode == "container":
            inputs.update((f"{name}/{file}", DEPLOY / directory / file) for file in filenames)
            if name == "teamspeak":
                license_name = "teamspeak/.ts3server_license_accepted"
                inputs[license_name] = optional_files[license_name]
    for name, directory in CHECKPOINT_DIRECTORIES.items():
        if not directory.is_dir() or directory.is_symlink():
            raise ValueError(f"unexpected checkpoint directory: {name}")
        for path in directory.rglob("*"):
            if path.is_dir() and not path.is_symlink():
                continue
            inputs[f"{name}/{path.relative_to(directory)}"] = path
    return {name: (path, fingerprint(path)) for name, path in inputs.items()}


def verify_database(path):
    with closing(sqlite3.connect(f"{path.as_uri()}?mode=ro", uri=True)) as db:
        if db.execute("PRAGMA integrity_check").fetchall() != [("ok",)]:
            raise ValueError(f"integrity check failed for {path.name}")
        tables, = db.execute(
            "SELECT count(*) FROM sqlite_schema WHERE type = 'table'"
        ).fetchone()
        if not tables:
            raise ValueError(f"empty schema in {path.name}")
        return tables


def verify_production(archive):
    with tempfile.TemporaryDirectory(prefix="x99-production-verify-") as folder:
        staging = Path(folder)
        with tarfile.open(archive, "r:gz") as packed:
            packed.extractall(staging, filter="data")
        metadata = json.loads((staging / "production.json").read_text(encoding="utf-8"))
        postgres = metadata["postgres_databases"]
        if "exambia" not in postgres or not (staging / "postgres/globals.sql").stat().st_size:
            raise ValueError("missing EXAMBIA database or PostgreSQL roles")
        for dump in postgres.values():
            if not re.fullmatch(r"db-[0-9]+\.dump", dump):
                raise ValueError("invalid PostgreSQL dump name")
            with (staging / "postgres" / dump).open("rb") as stream:
                if stream.read(5) != b"PGDMP":
                    raise ValueError("invalid PostgreSQL custom archive")
        panel = metadata["panel_databases"]
        if not panel:
            raise ValueError("missing 1Panel databases")
        for name, tables in panel.items():
            if Path(name).name != name or verify_database(staging / "panel" / name) != tables:
                raise ValueError("1Panel database verification failed")
        service = metadata.get("service_databases", {})
        for name, tables in service.items():
            if Path(name).name != name or verify_database(staging / "service" / name) != tables:
                raise ValueError("production service database verification failed")
        for name in metadata["compose_files"]:
            relative = Path(name)
            if relative.is_absolute() or ".." in relative.parts or not (staging / "config" / relative).stat().st_size:
                raise ValueError("missing Compose configuration")
        if len(metadata["compose_files"]) < 3:
            raise ValueError("expected EXAMBIA, Blog, and OpenResty Compose files")
        return {"postgres_databases": sorted(postgres), "panel_databases": len(panel),
                "compose_files": len(metadata["compose_files"]), "service_databases": sorted(service),
                "unavailable_compose_labels": len(metadata.get("unavailable_compose_labels", []))}


def backup(output, passphrase, checkpoint=False, production=None):
    with tempfile.TemporaryDirectory(prefix="x99-sqlite-backup-") as folder:
        staging = Path(folder)
        inputs = checkpoint_inputs() if checkpoint else {}
        files = {}
        if production is not None:
            name = "production.tar.gz"
            with (staging / name).open("xb") as archive:
                shutil.copyfileobj(production, archive)
            if not (staging / name).stat().st_size:
                raise ValueError("production collector returned no archive")
            files[name] = sha256(staging / name)
        records = {}
        for name, source in DATABASES.items():
            target = staging / name
            target.parent.mkdir(parents=True, exist_ok=True)
            uri = f"{(DEPLOY / source).as_uri()}?mode=ro"
            with (
                closing(sqlite3.connect(uri, uri=True, timeout=10)) as src,
                closing(sqlite3.connect(target)) as dst,
            ):
                src.backup(dst, pages=256, sleep=0.05)
                dst.execute("PRAGMA journal_mode = DELETE")
            records[name] = verify_database(target)
        for name, source in NBCALC_FILES.items():
            shutil.copyfile(source, staging / "nbcalc" / name)
        for name, (source, _) in inputs.items():
            destination = staging / name
            destination.parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(source, destination)
            files[name] = sha256(destination)
        if checkpoint and inputs != checkpoint_inputs():
            raise ValueError("checkpoint files changed during snapshot")
        (staging / "manifest.json").write_text(
            json.dumps({"database_tables": records,
                        "nbcalc_release": (DEPLOY / "nbcalc/current").resolve().name,
                        "file_sha256": files}),
            encoding="utf-8",
        )

        command = [
            "gpg", "--batch", "--no-tty", "--pinentry-mode", "loopback",
            "--passphrase-fd", "0", "--no-symkey-cache", "--cipher-algo", "AES256",
            "--s2k-digest-algo", "SHA512", "--compress-algo", "none",
            "--output", str(output), "--symmetric",
        ]
        # GPG reads the passphrase line followed by the tar stream from stdin.
        with subprocess.Popen(command, stdin=subprocess.PIPE) as gpg:
            gpg.stdin.write(passphrase + b"\n")
            with tarfile.open(fileobj=gpg.stdin, mode="w|gz", compresslevel=1 if checkpoint else 6) as tar:
                for item in sorted(staging.iterdir()):
                    tar.add(item, arcname=item.name)
            gpg.stdin.close()
            if gpg.wait():
                raise RuntimeError("GPG encryption failed")
    print(json.dumps(records, sort_keys=True))


@contextmanager
def unpack_checkpoint(archive, passphrase):
    command = [
        "gpg", "--batch", "--no-tty", "--pinentry-mode", "loopback",
        "--passphrase-fd", "0", "--no-symkey-cache", "--decrypt", str(archive),
    ]
    with tempfile.TemporaryDirectory(prefix="x99-sqlite-restore-") as folder:
        staging = Path(folder)
        with subprocess.Popen(command, stdin=subprocess.PIPE, stdout=subprocess.PIPE) as gpg:
            gpg.stdin.write(passphrase + b"\n")
            gpg.stdin.close()
            with tarfile.open(fileobj=gpg.stdout, mode="r|gz") as tar:
                tar.extractall(staging, filter="data")
            while gpg.stdout.read(io.DEFAULT_BUFFER_SIZE):
                pass
            if gpg.wait():
                raise RuntimeError("GPG authentication failed")
        yield staging


def verify_checkpoint(staging):
    manifest = json.loads((staging / "manifest.json").read_text(encoding="utf-8"))
    records = {name: verify_database(staging / name) for name in DATABASES}
    if records != manifest["database_tables"]:
        raise ValueError("restored database schema counts differ")
    for name in NBCALC_FILES:
        if not (staging / "nbcalc" / name).stat().st_size:
            raise ValueError(f"empty restored NBCALC file: {name}")
    with tarfile.open(staging / "nbcalc/source.tar.gz", "r:gz") as source:
        if not source.getmembers():
            raise ValueError("empty NBCALC source archive")
    files = manifest.get("file_sha256", {})
    for name, digest in files.items():
        relative = Path(name)
        if relative.is_absolute() or ".." in relative.parts or sha256(staging / relative) != digest:
            raise ValueError(f"restored file verification failed: {relative.name}")
    summary = {"database_tables": records, "nbcalc_release": manifest["nbcalc_release"],
               "additional_files_verified": len(files)}
    if "production.tar.gz" in files:
        summary["production"] = verify_production(staging / "production.tar.gz")
    return summary


def restore(archive, passphrase):
    with unpack_checkpoint(archive, passphrase) as staging:
        summary = verify_checkpoint(staging)
        print(json.dumps(summary, sort_keys=True))
        return summary


def stream_production(archive, passphrase):
    if sys.stdout.isatty():
        raise ValueError("production archive must be piped to the restore rehearsal")
    with unpack_checkpoint(archive, passphrase) as staging:
        summary = verify_checkpoint(staging)
        if "production" not in summary:
            raise ValueError("checkpoint has no verified production archive")
        with (staging / "production.tar.gz").open("rb") as packed:
            shutil.copyfileobj(packed, sys.stdout.buffer)


def private_directory(path):
    path.mkdir(mode=0o700, parents=True, exist_ok=True)
    if path.is_symlink() or path.stat().st_uid != os.getuid() or path.stat().st_mode & 0o077:
        raise ValueError(f"unexpected owner or mode for {path.name}")
    return path


def checkpoint(production=None):
    started = time.monotonic()
    state = HOME / ".local" / "state"
    archives = private_directory(state / "x99-precutover")
    keys = private_directory(state / "x99-precutover-keys")
    for directory in archives, keys:
        if not directory.resolve().is_relative_to(HOME.resolve()) or directory.stat().st_dev != DEPLOY.stat().st_dev:
            raise ValueError("checkpoint and key must stay on the existing X99 filesystem")
    stamp = datetime.now(UTC).strftime("%Y%m%dT%H%M%SZ")
    password = base64.b64encode(os.urandom(32))
    key = keys / f"{stamp}.key"
    archive = archives / f"{stamp}.tar.gz.gpg"
    receipt = archives / f"{stamp}.verification.json"
    with tempfile.TemporaryDirectory(prefix=f".{stamp}-", dir=archives) as folder:
        candidate = Path(folder) / archive.name
        backup(candidate, password, checkpoint=True, production=production)
        summary = restore(candidate, password)
        summary.update({"archive_sha256": sha256(candidate), "archive_bytes": candidate.stat().st_size,
                        "verified_seconds": round(time.monotonic() - started, 1)})
        with key.open("xb") as handle:
            handle.write(password + b"\n")
        candidate.rename(archive)
        candidate_receipt = Path(folder) / receipt.name
        with candidate_receipt.open("x", encoding="utf-8") as handle:
            json.dump(summary, handle, sort_keys=True)
        candidate_receipt.rename(receipt)
    print(json.dumps({"checkpoint": str(archive), **summary}, sort_keys=True))


def queue():
    archives = private_directory(HOME / ".local/state/x99-precutover")
    for receipt in sorted(archives.glob("*.verification.json")):
        stamp = receipt.name.removesuffix(".verification.json")
        if re.fullmatch(r"[0-9]{8}T[0-9]{6}Z", stamp):
            archive = archives / f"{stamp}.tar.gz.gpg"
            if archive.is_file() and not (archives / f"{stamp}.mirrored").is_file():
                print(archive.name)


def acknowledge(stamp, digest):
    if not re.fullmatch(r"[0-9]{8}T[0-9]{6}Z", stamp) or not re.fullmatch(r"[a-fA-F0-9]{64}", digest):
        raise ValueError("invalid backup receipt arguments")
    archives = private_directory(HOME / ".local/state/x99-precutover")
    receipt = json.loads((archives / f"{stamp}.verification.json").read_text(encoding="utf-8"))
    if receipt["archive_sha256"].lower() != digest.lower():
        raise ValueError("remote checksum did not match the backup receipt")
    archive = archives / f"{stamp}.tar.gz.gpg"
    if fingerprint(archive)[2] != receipt["archive_bytes"] or sha256(archive) != digest.lower():
        raise ValueError("source archive no longer matches the backup receipt")
    marker = archives / f"{stamp}.mirrored"
    try:
        with marker.open("x", encoding="utf-8") as handle:
            handle.write(digest.lower() + "\n")
    except FileExistsError:
        if marker.read_text(encoding="utf-8").strip() != digest.lower():
            raise ValueError("existing backup acknowledgment differs")


def wrapped_key(stamp):
    if not re.fullmatch(r"[0-9]{8}T[0-9]{6}Z", stamp):
        raise ValueError("invalid backup timestamp")
    state = HOME / ".local/state"
    archives = private_directory(state / "x99-precutover")
    keys = private_directory(state / "x99-precutover-keys")
    if not (archives / f"{stamp}.verification.json").is_file():
        raise ValueError("backup has no verification receipt")
    public_key = state / "x99-backup-recipient.pem"
    key = keys / f"{stamp}.key"
    fingerprint(key)
    fingerprint(public_key)
    wrapped = subprocess.check_output([
        "openssl", "pkeyutl", "-encrypt", "-pubin", "-inkey", str(public_key),
        "-pkeyopt", "rsa_padding_mode:oaep", "-pkeyopt", "rsa_oaep_md:sha256", "-in", str(key),
    ], timeout=10)
    print(base64.b64encode(wrapped).decode("ascii"))


def prune(now=None):
    archives = private_directory(HOME / ".local/state/x99-precutover")
    cutoff = (now or datetime.now(UTC)) - timedelta(days=3)
    candidates = []
    for receipt in sorted(archives.glob("*.verification.json"), reverse=True):
        stamp = receipt.name.removesuffix(".verification.json")
        if not re.fullmatch(r"[0-9]{8}T[0-9]{6}Z", stamp):
            continue
        try:
            when = datetime.strptime(stamp, "%Y%m%dT%H%M%SZ").replace(tzinfo=UTC)
        except ValueError:
            continue
        archive = archives / f"{stamp}.tar.gz.gpg"
        if not archive.is_file() or archive.is_symlink() or receipt.is_symlink():
            continue
        try:
            verified = json.loads(receipt.read_text(encoding="utf-8"))
            digest = verified["archive_sha256"]
            if not re.fullmatch(r"[0-9a-f]{64}", digest) or fingerprint(archive)[2] != verified["archive_bytes"]:
                continue
        except (OSError, ValueError, KeyError, TypeError):
            continue
        candidates.append((when, archive, receipt, archives / f"{stamp}.mirrored", digest))
    for when, archive, receipt, marker, digest in candidates[3:]:
        if when >= cutoff or not marker.is_file() or marker.is_symlink():
            continue
        if marker.read_text(encoding="utf-8").strip() != digest:
            continue
        archive.unlink()
        receipt.unlink()
        marker.unlink()
        print(f"Pruned confirmed checkpoint {archive.name}")


if __name__ == "__main__":
    os.umask(0o077)
    if sys.argv[1:] == ["queue"]:
        queue()
        sys.exit(0)
    if len(sys.argv) == 4 and sys.argv[1] == "acknowledge":
        acknowledge(*sys.argv[2:])
        sys.exit(0)
    if len(sys.argv) == 3 and sys.argv[1] == "wrapped-key":
        wrapped_key(sys.argv[2])
        sys.exit(0)
    if sys.argv[1:] == ["prune"]:
        prune()
        sys.exit(0)
    with tempfile.TemporaryDirectory(prefix="x99-gpg-") as keyring:
        os.environ["GNUPGHOME"] = keyring
        if sys.argv[1:] == ["rehearse"]:
            password = base64.b64encode(os.urandom(32))
            with tempfile.TemporaryDirectory(prefix="x99-restore-test-") as folder:
                archive = Path(folder, "snapshot.tar.gz.gpg")
                backup(archive, password)
                restore(archive, password)
        elif sys.argv[1:] == ["checkpoint"]:
            checkpoint()
        elif sys.argv[1:] == ["checkpoint-with-production"]:
            checkpoint(sys.stdin.buffer)
        else:
            action, filename = sys.argv[1:]
            password = sys.stdin.buffer.readline().rstrip(b"\r\n")
            if len(password) != 44:
                raise ValueError("expected 32 random bytes encoded in base64")
            actions = {"backup": backup, "restore": restore, "stream-production": stream_production}
            actions[action](Path(filename), password)
