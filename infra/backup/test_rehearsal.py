"""Isolated archive tests. Set X99_TEST_POSTGRES_IMAGE to a local PostgreSQL 18 image."""

from contextlib import closing, redirect_stdout
from datetime import UTC, datetime, timedelta
import base64
import importlib.util
import io
import json
import os
from pathlib import Path
import shutil
import sqlite3
import subprocess
import tarfile
import tempfile
import time
from types import SimpleNamespace
import unittest
from unittest.mock import patch


def load_script(filename):
    spec = importlib.util.spec_from_file_location(filename, Path(__file__).with_name(filename))
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


backup = load_script("backup-x99-sqlite.py")
collector = load_script("collect-x99-production.py")
PASSPHRASE = b"Synthetic testing only"


def sqlite_fixture(path):
    path.parent.mkdir(parents=True, exist_ok=True)
    with closing(sqlite3.connect(path)) as db:
        db.execute("CREATE TABLE demo (name TEXT)")
        db.execute("INSERT INTO demo VALUES ('fixture')")
        db.commit()


class BackupRehearsal(unittest.TestCase):
    def setUp(self):
        self.folder = tempfile.TemporaryDirectory()
        self.addCleanup(self.folder.cleanup)
        self.root = Path(self.folder.name)
        self.deploy = self.root / "deploy"
        nbcalc = self.deploy / "nbcalc"
        nbcalc.mkdir(parents=True)
        for source in backup.DATABASES.values():
            sqlite_fixture(self.deploy / source)
        native = nbcalc / "fixture.txt"
        native.write_text("synthetic provisioned file", encoding="utf-8")
        source = nbcalc / "source.tar.gz"
        with tarfile.open(source, "w:gz") as tar:
            tar.add(native, arcname="fixture.txt")
        paths = {name: native for name in backup.NBCALC_FILES}
        paths[source.name] = source
        context = patch.multiple(backup, HOME=self.root, DEPLOY=self.deploy, NBCALC_FILES=paths,
                                 CHECKPOINT_DIRECTORIES={}, CHECKPOINT_FILES={})
        context.start()
        self.addCleanup(context.stop)
        keyring = self.root / "keyring"
        keyring.mkdir(mode=0o700)
        environment = patch.dict(os.environ, GNUPGHOME=str(keyring))
        environment.start()
        self.addCleanup(environment.stop)

    def write_config(self, relative, contents):
        path = self.deploy / relative
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(contents, encoding="utf-8")
        return path

    def test_container_deployment_files_are_verified_in_the_archive(self):
        config = {
            "portal/deployment": "homelab/shared/portal-deployment",
            "portal/compose.yaml": "homelab/compose-portal/compose.yaml",
            "kuma/deployment": "homelab/shared/kuma-deployment",
            "kuma/compose.yaml": "homelab/compose-kuma/compose.yaml",
            "teamspeak/deployment": "homelab/shared/ts3-deployment",
            "teamspeak/compose.yaml": "homelab/compose-teamspeak/compose.yaml",
            "teamspeak/start.sh": "homelab/compose-teamspeak/start.sh",
            "teamspeak/.ts3server_license_accepted": "homelab/shared/ts3/.ts3server_license_accepted",
            "exaos/deployment": "exaos/shared/server-deployment",
            "exaos/compose.yaml": "exaos/compose/compose.yaml",
        }
        for name, relative in config.items():
            if name.endswith("/deployment"):
                contents = "container\n"
            elif name.endswith(".ts3server_license_accepted"):
                contents = ""
            else:
                contents = f"fixture {name}\n"
            self.write_config(relative, contents)
        archive = self.root / "container-checkpoint.gpg"
        with redirect_stdout(io.StringIO()):
            backup.backup(archive, PASSPHRASE, checkpoint=True)
            self.assertEqual(backup.restore(archive, PASSPHRASE)["additional_files_verified"], len(config))
        with backup.unpack_checkpoint(archive, PASSPHRASE) as restored:
            for name, relative in config.items():
                self.assertEqual((restored / name).read_bytes(), (self.deploy / relative).read_bytes())

    def test_incomplete_active_deployment_is_rejected(self):
        self.write_config("homelab/shared/ts3-deployment", "container\n")
        self.write_config("homelab/compose-teamspeak/compose.yaml", "fixture Compose\n")
        with self.assertRaises(FileNotFoundError) as error:
            backup.checkpoint_inputs()
        self.assertTrue(error.exception.filename.endswith("start.sh"))

    @unittest.skipUnless(os.name == "posix", "requires the Linux production paths")
    def test_portainer_configuration_includes_protected_tls_files(self):
        config = "homelab/compose-portainer"
        staging = self.root / "portainer"
        snapshot = self.root / "private" / "control-plane.tar.gz"
        with patch.multiple(collector, DEPLOY=self.deploy, PORTAINER_SNAPSHOT=snapshot):
            self.assertEqual(collector.collect_portainer_config(staging), [])
            names = ("compose.yaml", "portainer.env", "portainer-upstream.pem",
                     "tls/server.pem", "tls/server-key.pem")
            for name in names[:-1]:
                self.write_config(f"{config}/{name}", f"fixture {name}\n")
            with self.assertRaisesRegex(ValueError, "unexpected service configuration path"):
                collector.collect_portainer_config(staging)
            self.write_config(f"{config}/{names[-1]}", "fixture private key\n")
            compose, = collector.collect_portainer_config(staging)
            self.assertTrue(compose.endswith(f"{config}/compose.yaml"))
            for name in names:
                source = self.deploy / config / name
                saved = staging / "config" / source.relative_to("/")
                self.assertEqual(saved.read_bytes(), source.read_bytes())
            snapshot.parent.mkdir()
            snapshot.write_bytes(b"synthetic cold snapshot")
            collector.collect_portainer_config(staging)
            self.assertEqual((staging / "config" / snapshot.relative_to("/")).read_bytes(), snapshot.read_bytes())

    def inner_archive(self, staging, dumps=None, missing_dump=False, runtime=None):
        panel = staging / "panel"
        service = staging / "service"
        config = staging / "config"
        if dumps is None:
            postgres = staging / "postgres"
            postgres.mkdir()
            (postgres / "globals.sql").write_text("-- fixture only", encoding="utf-8")
            dumps = {"exambia": "db-0.dump"}
            if not missing_dump:
                (postgres / dumps["exambia"]).write_bytes(b"PGDMP")
        sqlite_fixture(panel / "panel.db")
        sqlite_fixture(service / "bot.sqlite")
        config.mkdir()
        if runtime is not None:
            (config / "docker-runtime.json").write_text(json.dumps(runtime), encoding="utf-8")
        compose = ["exambia.yaml", "blog.yaml", "proxy.yaml"]
        for name in compose:
            (config / name).write_text("services: {}", encoding="utf-8")
        (staging / "production.json").write_text(json.dumps({
            "postgres_databases": dumps,
            "panel_databases": {"panel.db": 1},
            "service_databases": {"bot.sqlite": 1},
            "compose_files": compose,
        }), encoding="utf-8")
        result = io.BytesIO()
        with tarfile.open(fileobj=result, mode="w:gz") as tar:
            for item in staging.iterdir():
                tar.add(item, arcname=item.name)
        result.seek(0)
        return result

    def test_legacy_and_full_encrypted_checkpoints(self):
        staging = self.root / "inner"
        staging.mkdir()
        legacy = self.root / "legacy.gpg"
        full = self.root / "full.gpg"
        dumps = json.dumps

        def legacy_manifest(value, *args, **kwargs):
            return dumps({name: content for name, content in value.items() if name != "file_sha256"},
                         *args, **kwargs)

        with redirect_stdout(io.StringIO()):
            with patch.object(backup.json, "dumps", legacy_manifest):
                backup.backup(legacy, PASSPHRASE)
            self.assertNotIn("production", backup.restore(legacy, PASSPHRASE))
            with self.assertRaisesRegex(ValueError, "no verified production archive"):
                backup.stream_production(legacy, PASSPHRASE)
            packed = self.inner_archive(staging)
            backup.backup(full, PASSPHRASE, production=packed)
            self.assertEqual(backup.restore(full, PASSPHRASE)["production"]["postgres_databases"], ["exambia"])
        output = SimpleNamespace(buffer=io.BytesIO(), isatty=lambda: False)
        with patch.object(backup.sys, "stdout", output):
            backup.stream_production(full, PASSPHRASE)
        self.assertEqual(output.buffer.getvalue(), packed.getvalue())

    def test_reject_missing_or_corrupt_files_before_acceptance(self):
        staging = self.root / "missing"
        staging.mkdir()
        invalid = self.root / "invalid.gpg"
        with redirect_stdout(io.StringIO()):
            backup.backup(invalid, PASSPHRASE, production=self.inner_archive(staging, missing_dump=True))
            with self.assertRaises(FileNotFoundError):
                backup.restore(invalid, PASSPHRASE)
            with self.assertRaisesRegex(ValueError, "returned no archive"):
                backup.backup(self.root / "empty.gpg", PASSPHRASE, production=io.BytesIO())
        with self.assertRaises(FileNotFoundError):
            backup.verify_checkpoint(self.root / "no-manifest")
        raw = invalid.read_bytes()
        invalid.write_bytes(raw[:len(raw) // 2])
        with self.assertRaises((EOFError, OSError, RuntimeError, tarfile.TarError)):
            backup.restore(invalid, PASSPHRASE)
        damaged = self.root / "broken.db"
        damaged.write_bytes(b"invalid database fixture")
        with self.assertRaises(sqlite3.DatabaseError):
            backup.verify_database(damaged)

    @unittest.skipUnless(hasattr(os, "getuid"), "requires Unix private archive directories")
    def test_offline_queue_wrong_receipt_and_retention(self):
        now = datetime(2026, 11, 24, 0, 0, tzinfo=UTC)
        archives = backup.private_directory(self.root / ".local/state/x99-precutover")

        def write(hours, confirmed, malformed=False):
            stamp = (now - timedelta(hours=hours)).strftime("%Y%m%dT%H%M%SZ")
            archive = archives / f"{stamp}.tar.gz.gpg"
            archive.write_bytes(b"synthetic archive")
            receipt = archives / f"{stamp}.verification.json"
            receipt.write_text("{" if malformed else json.dumps({
                "archive_sha256": backup.sha256(archive), "archive_bytes": archive.stat().st_size,
            }), encoding="utf-8")
            if confirmed:
                backup.acknowledge(stamp, backup.sha256(archive))
            return stamp, archive

        newest, queued = write(12, False)
        with self.assertRaisesRegex(ValueError, "checksum"):
            backup.acknowledge(newest, "f" * 64)
        output = io.StringIO()
        with redirect_stdout(output):
            backup.queue()
        self.assertEqual(output.getvalue().splitlines(), [queued.name])
        digest = backup.sha256(queued)
        queued.write_bytes(b"synthetic archivE")
        with self.assertRaisesRegex(ValueError, "source archive"):
            backup.acknowledge(newest, digest)
        queued.write_bytes(b"synthetic archive")
        backup.acknowledge(newest, digest)
        backup.acknowledge(newest, digest)
        _, boundary = write(72, True)
        _, third = write(96, True)
        _, older = write(110, True)
        _, offline = write(130, False)
        _, invalid = write(1, False, malformed=True)
        with redirect_stdout(io.StringIO()):
            backup.prune(now)
        self.assertFalse(older.exists())
        self.assertTrue(all(p.exists() for p in (queued, boundary, third, offline, invalid)))
        more_recent = [write(hours, True)[1] for hours in (24, 36, 48)]
        with redirect_stdout(io.StringIO()):
            backup.prune(now)
        self.assertFalse(third.exists())
        self.assertTrue(all(p.exists() for p in (queued, boundary, *more_recent)))

    @unittest.skipUnless(hasattr(os, "getuid") and shutil.which("openssl"), "requires Unix and OpenSSL")
    def test_wrapped_recovery_key_is_oaep_sha256(self):
        stamp = "20261124T001700Z"
        state = self.root / ".local/state"
        archives = backup.private_directory(state / "x99-precutover")
        keys = backup.private_directory(state / "x99-precutover-keys")
        key = self.root / "fixture-private.pem"
        public = state / "x99-backup-recipient.pem"
        subprocess.run(["openssl", "genpkey", "-algorithm", "RSA", "-out", key],
                       check=True, stderr=subprocess.DEVNULL)
        subprocess.run(["openssl", "pkey", "-in", key, "-pubout", "-out", public], check=True)
        secret = base64.b64encode(b"a" * 32) + b"\n"
        (keys / f"{stamp}.key").write_bytes(secret)
        (archives / f"{stamp}.verification.json").write_text("{}")
        ciphertext = io.StringIO()
        with redirect_stdout(ciphertext):
            backup.wrapped_key(stamp)
        restored = subprocess.check_output(
            ["openssl", "pkeyutl", "-decrypt", "-inkey", key, "-pkeyopt", "rsa_padding_mode:oaep",
             "-pkeyopt", "rsa_oaep_md:sha256"], input=base64.b64decode(ciphertext.getvalue()))
        self.assertEqual(restored, secret)

    @unittest.skipUnless(Path("/usr/bin/bash").exists() and Path("/usr/bin/python3").exists(),
                         "requires Linux command paths")
    def test_cutover_failure_restores_previous_helper_and_timer(self):
        stamp = "20261124T001700Z"
        helper = self.root / "helper"
        candidate = helper / "production-candidate"
        candidate.mkdir(parents=True)
        previous = helper / "backup-x99-sqlite.py"
        previous.write_text("old helper")
        (candidate / previous.name).write_text("print('fixture stream')")
        (candidate / "collect-x99-production.py").write_text(
            "import sys\nassert sys.stdin.read() == 'fixture stream\\n'\n")
        state = self.root / "state"
        archive = state / f"x99-offsite-restore/{stamp}.tar.gz.gpg"
        archive.parent.mkdir(parents=True)
        archive.write_bytes(b"fixture")
        receipt = state / f"x99-precutover/{stamp}.mirrored"
        receipt.parent.mkdir()
        receipt.write_text(backup.sha256(archive))
        key = state / f"x99-precutover-keys/{stamp}.key"
        key.parent.mkdir()
        key.write_text("fixture key")
        text = Path(__file__).with_name("enable-x99-production-backup.sh").read_text()
        text = text.replace("$HOME/.local/libexec/x99-backups", str(helper))
        text = text.replace("$HOME/.local/state", str(state))
        script = self.root / "fixture-cutover.sh"
        script.write_text(text)
        commands = self.root / "bin"
        commands.mkdir()

        def executable(name, content):
            path = commands / name
            path.write_text("#!/usr/bin/bash\nset -eu\n" + content)
            path.chmod(0o700)

        executable("sudo", """
case "$1" in
  -v|install) exit 0 ;;
  -n) shift ;;
esac
exec "$@"
""")
        executable("systemctl", """
case "$*" in
  '--user is-active --quiet x99-backup-checkpoint.timer')
    test -f "$X99_FIXTURE_DIR/old-timer" ;;
  'is-enabled --quiet x99-backup-production.timer'|'is-active --quiet x99-backup-production.timer')
    test -f "$X99_FIXTURE_DIR/new-timer" ;;
  'start x99-backup-production.service')
    test "$X99_FIXTURE_FAILURE" != service ;;
  '--user disable --now x99-backup-checkpoint.timer')
    rm -- "$X99_FIXTURE_DIR/old-timer" ;;
  'enable --now x99-backup-production.timer')
    touch "$X99_FIXTURE_DIR/new-timer"
    test "$X99_FIXTURE_FAILURE" != timer ;;
  'disable --now x99-backup-production.timer')
    rm -- "$X99_FIXTURE_DIR/new-timer" ;;
  '--user enable --now x99-backup-checkpoint.timer')
    touch "$X99_FIXTURE_DIR/old-timer" ;;
  'daemon-reload') exit 0 ;;
  *) exit 2 ;;
esac
""")
        old, new = (self.root / f"{version}-timer" for version in ("old", "new"))
        old.touch()
        for failure in ("service", "timer"):
            env = dict(os.environ, PATH=f"{commands}:{os.environ['PATH']}",
                       X99_FIXTURE_DIR=str(self.root), X99_FIXTURE_FAILURE=failure)
            result = subprocess.run(["/usr/bin/bash", str(script), stamp], env=env, capture_output=True)
            self.assertEqual(result.returncode, 1, result.stderr)
            self.assertEqual(previous.read_text(), "old helper")
            self.assertTrue(old.is_file())
            self.assertFalse(new.exists())

    @unittest.skipUnless(os.getenv("X99_TEST_POSTGRES_IMAGE"), "requires local PG18 Docker image")
    def test_postgresql18_database_roles_membership_and_grant(self):
        docker = collector.run_docker
        image = os.environ["X99_TEST_POSTGRES_IMAGE"]
        name = docker("run", "--detach", "--rm", "--network", "none", "--pull", "never",
                      "--tmpfs", "/var/lib/postgresql", "-e", "POSTGRES_USER=fixture_admin",
                      "-e", "POSTGRES_DB=exambia", "-e", "POSTGRES_HOST_AUTH_METHOD=trust",
                      "-e", "EXAMBIA_POSTGRES_PORT=5432", image, stdout=subprocess.PIPE).stdout.decode().strip()
        self.addCleanup(docker, "stop", "--time", "5", name, stdout=subprocess.DEVNULL)
        for _ in range(45):
            ready = subprocess.run(["/usr/bin/docker", "exec", name, "pg_isready", "-q", "-h",
                                    "127.0.0.1", "-U", "fixture_admin", "-d", "exambia"], check=False)
            if ready.returncode == 0:
                break
            time.sleep(1)
        else:
            self.fail("fixture PostgreSQL did not become ready")

        def sql(container, database, query):
            return docker("exec", container, "psql", "-XAtqw", "-U", "fixture_admin", "-d", database,
                          "-v", "ON_ERROR_STOP=1", "-c", query, stdout=subprocess.PIPE).stdout.decode().strip()

        self.assertTrue(sql(name, "exambia", "SHOW server_version_num").startswith("18"))
        sql(name, "exambia", "CREATE ROLE fixture_reader; CREATE ROLE fixture_user LOGIN; "
            "GRANT fixture_reader TO fixture_user; CREATE TABLE fixture_row(id integer); "
            "INSERT INTO fixture_row VALUES (42); GRANT SELECT ON fixture_row TO fixture_reader")
        sql(name, "exambia", "CREATE DATABASE fixture_secondary")
        staging = self.root / "pg"
        staging.mkdir()
        with patch.object(collector, "POSTGRES", name):
            dumps = collector.collect_postgres(staging)
        archive = self.root / "postgres-checkpoint.gpg"
        with redirect_stdout(io.StringIO()):
            backup.backup(archive, PASSPHRASE, production=self.inner_archive(staging, dumps=dumps, runtime=[
                {"Name": "/" + collector.POSTGRES, "Config": {"Env": ["POSTGRES_USER=fixture_admin"]}},
            ]))
        recovered = SimpleNamespace(buffer=io.BytesIO(), isatty=lambda: False)
        with patch.object(backup.sys, "stdout", recovered):
            backup.stream_production(archive, PASSPHRASE)
        recovered.buffer.seek(0)
        checked = []

        def inspect_before_stop(action, *args, **kwargs):
            if action == "stop":
                target = args[-1]
                self.assertEqual(sql(target, "exambia", "SET ROLE fixture_user; SELECT id FROM fixture_row"), "42")
                self.assertEqual(sql(target, "fixture_secondary", "SELECT current_database()"), "fixture_secondary")
                self.assertEqual(sql(target, "exambia",
                                     "SELECT pg_has_role('fixture_user','fixture_reader','member')"), "t")
                checked.append(target)
            return docker(action, *args, **kwargs)

        with (patch.object(collector, "POSTGRES", name),
              patch.object(collector, "run_docker", inspect_before_stop),
              patch.object(collector, "os", SimpleNamespace(geteuid=lambda: 0, umask=os.umask)),
              patch.object(collector.sys, "stdin", SimpleNamespace(isatty=lambda: False, buffer=recovered.buffer)),
              redirect_stdout(io.StringIO()) as result):
            collector.rehearse_postgres()
        self.assertEqual(len(checked), 1)
        self.assertEqual(json.loads(result.getvalue())["isolated_postgres_databases_restored"],
                         ["exambia", "fixture_secondary", "postgres"])

        prefix = self.deploy / backup.DATABASES["exaos/license-kit.sqlite"]
        with closing(sqlite3.connect(prefix)) as authority:
            authority.executescript("""
                CREATE TABLE accounts (id TEXT PRIMARY KEY);
                CREATE TABLE entitlements (edition_id TEXT, active INTEGER);
                CREATE TABLE bindings (group_id TEXT, enabled INTEGER);
                INSERT INTO accounts VALUES ('fixture');
                INSERT INTO entitlements VALUES ('OS1.0', 1);
                INSERT INTO bindings VALUES ('ExaOS', 1);
            """)
        trust, keys = {}, {}
        for name, field in (("kit-key.pem", "kitPublicKey"), ("distribution-key.pem", "distributionPublicKey")):
            key_file = self.root / name
            subprocess.run(["openssl", "genpkey", "-algorithm", "ED25519", "-out", key_file], check=True)
            trust[field] = subprocess.check_output(["openssl", "pkey", "-in", key_file, "-pubout"], text=True)
            keys[f"exaos/{name}"] = key_file
        keys["exaos/client-public.json"] = self.write_config("fixture/client-public.json", json.dumps(trust))
        cold_archive = self.root / "20261124T181700Z.tar.gz.gpg"
        cold_secret = base64.b64encode(b"s" * 32)
        recovered.buffer.seek(0)
        with patch.object(backup, "CHECKPOINT_FILES", keys), redirect_stdout(io.StringIO()):
            backup.backup(cold_archive, cold_secret, checkpoint=True, production=recovered.buffer)
        image_id = docker("image", "inspect", "--format", "{{.Id}}", image, stdout=subprocess.PIPE).stdout.decode().strip()
        command = [os.sys.executable, Path(__file__).with_name("cold-restore.py"), "--archive", cold_archive,
                   "--sha256", backup.sha256(cold_archive), "--postgres-image", image_id]
        environment = dict(os.environ, DOCKER_HOST="tcp://127.0.0.1:1", DOCKER_CONTEXT="not-the-guest")
        preflight = subprocess.run(command + ["--preflight"], input=b"", capture_output=True,
                                   timeout=45, env=environment)
        self.assertEqual(preflight.returncode, 0, preflight.stderr.decode())
        ready = json.loads(preflight.stdout)
        self.assertEqual(ready["preflight"], "ready")
        self.assertNotIn("postgres", ready)
        report = subprocess.run(
            command,
            input=cold_secret + b"\n", capture_output=True, timeout=160, env=environment,
        )
        self.assertEqual(report.returncode, 0, report.stderr.decode())
        receipt = json.loads(report.stdout)
        self.assertEqual(receipt["exaos"], {"accounts": 1, "active_entitlements": 1, "enabled_bindings": 1,
                                             "signing_keys_matched": 2})
        self.assertEqual(receipt["postgres"]["isolated_postgres_databases_restored"],
                         ["exambia", "fixture_secondary", "postgres"])


if __name__ == "__main__":
    unittest.main()
