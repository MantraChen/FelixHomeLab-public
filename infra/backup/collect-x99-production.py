"""Collect X99's protected PostgreSQL and service configuration on the host."""

from contextlib import closing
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


PANEL = Path(os.environ.get("PANEL_ROOT", "/opt/1panel"))
DEPLOY = Path(os.environ.get("HOMELAB_DEPLOY_ROOT", "/opt/deploy"))
OPENRESTY = PANEL / "apps/openresty/openresty"
EXAMBIA_STATE = DEPLOY / "exambia/docker-v6/.data"
POSTGRES = os.environ.get("EXAMBIA_POSTGRES_CONTAINER", "exambia-v6-exambia-postgres-1")
BLOG_CONTAINER = os.environ.get("BLOG_CONTAINER", "blog-app")
OPENRESTY_CONTAINER = os.environ.get("OPENRESTY_CONTAINER", "1Panel-openresty")
PORTAINER_SNAPSHOT = Path("/var/lib/x99-backup/portainer/control-plane.tar.gz")
COMPOSE = {
    POSTGRES: (DEPLOY / "exambia/docker-v6-deployment/compose.yaml", DEPLOY / "exambia"),
    BLOG_CONTAINER: (DEPLOY / "blog/docker/compose.yaml", DEPLOY / "blog"),
    OPENRESTY_CONTAINER: (OPENRESTY / "docker-compose.yml", OPENRESTY),
}


def run_docker(*args, **kwargs):
    return subprocess.run(["/usr/bin/docker", *args], check=True, timeout=300, **kwargs)


def postgres_command(*args, **kwargs):
    setup = ('if [ -n "${POSTGRES_PASSWORD_FILE:-}" ]; then '
             'PGPASSWORD=$(cat -- "$POSTGRES_PASSWORD_FILE"); export PGPASSWORD; fi; '
             'export PGUSER="$POSTGRES_USER" PGHOST=127.0.0.1 '
             'PGPORT="${EXAMBIA_POSTGRES_PORT:?missing container port}"; exec "$@"')
    return run_docker("exec", "-i", POSTGRES, "sh", "-ec", setup, "x99-backup", *args, **kwargs)


def collect_postgres(staging):
    destination = staging / "postgres"
    destination.mkdir()
    query = ("SELECT datname FROM pg_database "
             "WHERE datallowconn AND NOT datistemplate ORDER BY datname")
    result = postgres_command("psql", "-XAt0", "--no-password", "--dbname=postgres",
                              "--set=ON_ERROR_STOP=1", "-c", query, stdout=subprocess.PIPE)
    databases = result.stdout.decode("utf-8").strip("\0").split("\0")
    if "exambia" not in databases:
        raise ValueError("EXAMBIA production database not found")
    with (destination / "globals.sql").open("xb") as globals_file:
        postgres_command("pg_dumpall", "--no-password", "--globals-only", "--quote-all-identifiers",
                         stdout=globals_file)
    dumps = {}
    for index, name in enumerate(databases):
        if not re.fullmatch(r"[a-zA-Z0-9_][a-zA-Z0-9_-]*", name):
            raise ValueError("unexpected PostgreSQL database name")
        path = destination / f"db-{index}.dump"
        with path.open("xb") as dump:
            postgres_command("pg_dump", "--no-password", "--format=custom", "--create",
                             f"--dbname={name}", stdout=dump)
        with path.open("rb") as dump:
            postgres_command("pg_restore", "--list", stdin=dump, stdout=subprocess.DEVNULL)
        dumps[name] = path.name
    return dumps


def snapshot_sqlite(source, target):
    if not source.is_file() or source.is_symlink() or source.resolve() != source:
        raise ValueError(f"invalid SQLite source: {source}")
    uri = f"{source.as_uri()}?mode=ro"
    with closing(sqlite3.connect(uri, uri=True, timeout=10)) as src, closing(sqlite3.connect(target)) as dst:
        src.backup(dst, pages=256, sleep=0.05)
        dst.execute("PRAGMA journal_mode = DELETE")
        if dst.execute("PRAGMA integrity_check").fetchall() != [("ok",)]:
            raise ValueError(f"SQLite integrity check failed: {source.name}")
        tables, = dst.execute("SELECT count(*) FROM sqlite_schema WHERE type = 'table'").fetchone()
        if not tables:
            raise ValueError(f"empty SQLite schema: {source.name}")
        return tables


def collect_panel(staging):
    destination = staging / "panel"
    destination.mkdir()
    databases = {source.name: snapshot_sqlite(source, destination / source.name)
                 for source in sorted((PANEL / "db").glob("*.db"))}
    if not databases:
        raise ValueError("no 1Panel database found")
    return databases


def copy_config(staging, source):
    if not source.is_file() or source.is_symlink() or source.resolve() != source:
        raise ValueError(f"unexpected service configuration path: {source}")
    name = source.relative_to("/")
    target = staging / "config" / name
    target.parent.mkdir(parents=True, exist_ok=True)
    shutil.copyfile(source, target)
    return name.as_posix()


def collect_portainer_config(staging):
    directory = DEPLOY / "homelab/compose-portainer"
    if not directory.exists() and not directory.is_symlink():
        return []
    compose = copy_config(staging, directory / "compose.yaml")
    for name in ("portainer.env", "portainer-upstream.pem", "tls/server.pem", "tls/server-key.pem"):
        copy_config(staging, directory / name)
    if PORTAINER_SNAPSHOT.exists() or PORTAINER_SNAPSHOT.is_symlink():
        copy_config(staging, PORTAINER_SNAPSHOT)
    return [compose]


def collect_config(staging):
    containers = json.loads(run_docker("inspect", *COMPOSE, stdout=subprocess.PIPE).stdout)
    compose_files = []
    projects = {"felix-portal", "felix-kuma", "felix-teamspeak", "exaos"}
    unavailable_labels = []
    for container in containers:
        name = container["Name"].removeprefix("/")
        canonical, allowed_root = COMPOSE[name]
        compose_files.append(copy_config(staging, canonical))
        labels = container["Config"]["Labels"]
        projects.add(labels["com.docker.compose.project"])
        declared = labels.get("com.docker.compose.project.config_files", "").split(",")
        for filename in filter(None, declared):
            source = Path(filename)
            if (source.is_relative_to(allowed_root) and source.suffix in {".yaml", ".yml"}
                    and source.is_file() and source.resolve() == source):
                if source != canonical:
                    compose_files.append(copy_config(staging, source))
            else:
                unavailable_labels.append({"container": name, "config_file": filename})
        for filename in (".env", "DEPLOYED_COMMIT"):
            source = canonical.parent / filename
            if source.is_file():
                copy_config(staging, source)
    if len(set(compose_files)) < len(COMPOSE):
        raise ValueError("missing a production Compose project")
    portainer_files = collect_portainer_config(staging)
    if portainer_files:
        compose_files.extend(portainer_files)
        projects.add("felix-portainer")

    for source in (
        DEPLOY / "exambia/docker-v6.postgres-admin-password",
        DEPLOY / "exambia/docker-v6-deployment/redis.conf",
        DEPLOY / "exambia/docker-v6/dispatch.env",
        DEPLOY / "exambia/docker-v6/redis-password",
        DEPLOY / "exambia/docker-v6/postgres-app-password",
        EXAMBIA_STATE / "bot-state.key",
        EXAMBIA_STATE / "recovery-password.key",
        EXAMBIA_STATE / "server-secrets.json",
        EXAMBIA_STATE / "signing.pem",
        EXAMBIA_STATE / "signing-public.pem",
        EXAMBIA_STATE / "product-postgres.json",
        Path("/etc/docker/daemon.json"),
        Path("/etc/systemd/system/1panel-agent.service"),
        Path("/etc/systemd/system/1panel-core.service"),
    ):
        copy_config(staging, source)

    sites = PANEL / "www/sites"
    config_dirs = [PANEL / "www/conf.d", PANEL / "www/stream.d", OPENRESTY / "conf"]
    for site in sorted(sites.iterdir()):
        if not site.is_symlink() and site.is_dir():
            config_dirs.extend((site / "proxy", site / "ssl"))
    for directory in config_dirs:
        if directory.is_dir() and not directory.is_symlink():
            for source in sorted(directory.rglob("*")):
                if source.is_file() and not source.is_symlink():
                    copy_config(staging, source)
    for source in sorted((EXAMBIA_STATE / "ticket-archives").glob("*.sealed")):
        copy_config(staging, source)
    ids = set()
    for project in sorted(projects):
        listing = run_docker("ps", "--quiet", "--filter", f"label=com.docker.compose.project={project}",
                             stdout=subprocess.PIPE).stdout.decode()
        ids.update(listing.splitlines())
    if not ids:
        raise ValueError("no live containers found for production Compose projects")
    runtime = json.loads(run_docker("inspect", *sorted(ids), stdout=subprocess.PIPE).stdout)
    (staging / "config/docker-runtime.json").write_text(json.dumps(runtime), encoding="utf-8")
    return sorted(set(compose_files)), unavailable_labels


def main():
    os.umask(0o077)
    if os.geteuid() != 0 or sys.stdout.isatty():
        raise SystemExit("Run as root and pipe the archive to the X99 checkpoint receiver.")
    with tempfile.TemporaryDirectory(prefix="x99-production-") as folder:
        staging = Path(folder)
        service = staging / "service"
        service.mkdir()
        metadata = {"postgres_databases": collect_postgres(staging),
                    "panel_databases": collect_panel(staging),
                    "service_databases": {
                        "exambia-bot.sqlite": snapshot_sqlite(EXAMBIA_STATE / "bot.sqlite",
                                                              service / "exambia-bot.sqlite"),
                    }}
        metadata["compose_files"], metadata["unavailable_compose_labels"] = collect_config(staging)
        (staging / "production.json").write_text(json.dumps(metadata), encoding="utf-8")
        # Build the archive completely before publishing any output to the receiver.
        archive = staging / "verified.tar.gz"
        with tarfile.open(archive, "x:gz", compresslevel=1) as packed:
            for name in ("config", "panel", "postgres", "service", "production.json"):
                packed.add(staging / name, arcname=name)
        with archive.open("rb") as stream:
            shutil.copyfileobj(stream, sys.stdout.buffer)


def rehearse_postgres():
    if os.geteuid() != 0 or sys.stdin.isatty():
        raise SystemExit("Run as root with the extracted production archive on stdin.")
    os.umask(0o077)
    inspection = json.loads(run_docker("inspect", POSTGRES, stdout=subprocess.PIPE).stdout)[0]
    print(json.dumps(restore_postgres(sys.stdin.buffer, inspection["Image"], bootstrap_role(inspection))))


def bootstrap_role(inspection):
    environment = dict(value.split("=", 1) for value in inspection["Config"]["Env"])
    role = environment["POSTGRES_USER"]
    if not re.fullmatch(r"[a-zA-Z_][a-zA-Z0-9_]*", role):
        raise ValueError("unexpected PostgreSQL bootstrap role")
    return role


def restore_postgres(source, image, role=None):
    with tempfile.TemporaryDirectory(prefix="x99-pg-rehearsal-") as folder:
        staging = Path(folder)
        with tarfile.open(fileobj=source, mode="r|gz") as archive:
            archive.extractall(staging, filter="data")
        if role is None:
            # Restoring an original role as an ordinary role can lose its grantor privileges.
            inventory = json.loads((staging / "config/docker-runtime.json").read_text(encoding="utf-8"))
            recorded, = [entry for entry in inventory if entry.get("Name") == "/" + POSTGRES]
            role = bootstrap_role(recorded)
        record = json.loads((staging / "production.json").read_text(encoding="utf-8"))
        dumps = record["postgres_databases"]
        if "exambia" not in dumps:
            raise ValueError("production database dump missing")
        control = "x99_restore_control"
        if control in dumps:
            raise ValueError("restore control database collides with a backed-up database")
        name = run_docker("run", "--detach", "--rm", "--network", "none", "--pull", "never",
                          "--tmpfs", "/var/lib/postgresql", "--log-driver", "none", "--env", f"POSTGRES_USER={role}",
                          "--env", f"POSTGRES_DB={control}", "--env", "POSTGRES_HOST_AUTH_METHOD=trust",
                          image, stdout=subprocess.PIPE).stdout.decode().strip()
        psql = ("psql", "-Xqw", "--set=ON_ERROR_STOP=1", f"--username={role}", f"--dbname={control}")
        try:
            for _ in range(60):
                result = subprocess.run(
                    ["/usr/bin/docker", "exec", name, "pg_isready", "-q", "-h", "127.0.0.1", "-U", role, "-d", control],
                    stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=5, check=False)
                if result.returncode == 0:
                    break
                time.sleep(1)
            else:
                raise RuntimeError("isolated PostgreSQL did not start")
            globals_sql = (staging / "postgres/globals.sql").read_bytes()
            duplicate = f'CREATE ROLE "{role}";\n'.encode()
            if globals_sql.count(duplicate) != 1:
                raise ValueError("unexpected bootstrap role definition")
            run_docker("exec", "-i", name, *psql, input=globals_sql.replace(duplicate, b"", 1),
                       stdout=subprocess.DEVNULL)
            if "postgres" in dumps:
                run_docker("exec", name, *psql, "-c", "DROP DATABASE postgres")
            for db, filename in dumps.items():
                if not re.fullmatch(r"db-[0-9]+\.dump", filename):
                    raise ValueError("invalid PostgreSQL dump name")
                with (staging / "postgres" / filename).open("rb") as dump:
                    run_docker("exec", "-i", name, "pg_restore", "--exit-on-error", "--create",
                               f"--username={role}", f"--dbname={control}", stdin=dump)
            result = run_docker("exec", name, "psql", "-XAtqw", f"--username={role}", "--dbname=exambia",
                                "-c", "SELECT count(*) FROM pg_tables WHERE schemaname NOT IN ('pg_catalog', 'information_schema')",
                                stdout=subprocess.PIPE)
            tables = int(result.stdout)
            if not tables:
                raise ValueError("restored EXAMBIA database has no application tables")
            return {"isolated_postgres_databases_restored": sorted(dumps), "exambia_tables": tables}
        finally:
            run_docker("stop", "--time", "5", name, stdout=subprocess.DEVNULL)


if __name__ == "__main__":
    if sys.argv[1:] == ["rehearse-postgres"]:
        rehearse_postgres()
    elif not sys.argv[1:]:
        main()
    else:
        raise SystemExit("unexpected backup collector arguments")
