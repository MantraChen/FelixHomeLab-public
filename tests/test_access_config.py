import json
import os
import stat
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path


SCRIPT = Path(__file__).resolve().parents[1] / 'scripts' / 'set-access.py'
TEAM = 'example.cloudflareaccess.com'
MANAGEMENT = 'a' * 64
PORTAL = 'b' * 64
DOCKER = 'c' * 64
PREVIOUS = f'CF_ACCESS_TEAM={TEAM}\nCF_ACCESS_AUD={MANAGEMENT}\nCF_PORTAL_ACCESS_AUD={PORTAL}\n'


@unittest.skipUnless(os.name == 'posix', 'requires POSIX sudo and systemctl stubs')
class AccessConfigurationTests(unittest.TestCase):
    def setUp(self):
        scratch = tempfile.TemporaryDirectory()
        self.addCleanup(scratch.cleanup)
        self.home = Path(scratch.name)
        base = self.home / 'deploy/homelab'
        shared = base / 'shared'
        shared.mkdir(parents=True)
        self.file = shared / 'access.env'
        self.file.write_text(PREVIOUS)
        (shared / 'portal-deployment').write_text('container\n')
        self.compose = base / 'compose-portal/compose.yaml'
        self.compose.parent.mkdir()
        self.compose.touch()
        bindir = self.home / 'bin'
        bindir.mkdir()
        self.commands = self.home / 'commands'
        self.env = dict(os.environ, HOME=str(self.home), ACCESS_FIXTURE=str(self.file),
                        COMMANDS=str(self.commands), PATH=f"{bindir}:{os.environ['PATH']}",
                        RUNNING_ACCESS=json.dumps(PREVIOUS.splitlines()))
        self.stub(bindir / 'sudo', '''#!/bin/sh
printf '%s\n' "$*" >> "$COMMANDS"
case " $* " in
  *" ps "*) printf 'fixture-container\n' ;;
  *" inspect "*) printf '%s\n' "$RUNNING_ACCESS" ;;
  *" up "*)
    if [ "${FAIL_RELOAD_FIRST:-0}" = 1 ] && [ ! -e "$HOME/failed" ]; then
      cp "$ACCESS_FIXTURE" "$HOME/attempted"
      touch "$HOME/failed"
      exit 37
    fi
    cp "$ACCESS_FIXTURE" "$HOME/applied"
    ;;
esac
''')
        self.stub(bindir / 'systemctl', '''#!/bin/sh
printf 'systemctl %s\n' "$*" >> "$COMMANDS"
''')

    def stub(self, path, source):
        path.write_text(source)
        path.chmod(0o700)

    def call_script(self, *extra):
        return subprocess.run(
            [sys.executable, str(SCRIPT), '--team', TEAM, '--aud', MANAGEMENT,
             '--docker-aud', DOCKER, *extra],
            env=self.env, capture_output=True, text=True, check=False,
        )

    def test_container_default_stages_without_restarting(self):
        self.assertEqual(self.call_script().returncode, 0)
        self.assertFalse(self.commands.exists())
        self.assertEqual(self.file.read_text(), PREVIOUS + f'CF_DOCKER_ACCESS_AUD={DOCKER}\n')
        self.assertEqual(stat.S_IMODE(self.file.stat().st_mode), 0o600)

    def test_container_apply_only_recreates_the_running_portal(self):
        result = self.call_script('--apply-container')
        self.assertEqual(result.returncode, 0, result.stderr)
        commands = self.commands.read_text().splitlines()
        self.assertEqual(commands[0], '-v')
        self.assertEqual(len(commands), 5)
        self.assertTrue(commands[1].endswith('config --quiet'))
        self.assertTrue(commands[2].endswith('ps --status running --quiet portal'))
        self.assertIn('inspect --type container', commands[3])
        self.assertTrue(commands[4].endswith(
            'up -d --no-deps --no-build --pull never --force-recreate --wait --wait-timeout 90 portal'))
        self.assertEqual((self.home / 'applied').read_text(), self.file.read_text())
        self.assertIn(f'CF_PORTAL_ACCESS_AUD={PORTAL}', self.file.read_text())

    def test_failed_container_apply_restores_the_previous_file(self):
        self.env['FAIL_RELOAD_FIRST'] = '1'
        result = self.call_script('--apply-container')
        self.assertEqual(result.returncode, 37)
        self.assertIn('Previous Access configuration restored', result.stderr)
        self.assertIn(f'CF_DOCKER_ACCESS_AUD={DOCKER}', (self.home / 'attempted').read_text())
        self.assertEqual(self.file.read_text(), PREVIOUS)
        self.assertEqual((self.home / 'applied').read_text(), PREVIOUS)
        self.assertEqual(sum(' --force-recreate ' in s for s in self.commands.read_text().splitlines()), 2)

    def test_failed_container_apply_restores_running_settings_after_staging(self):
        self.file.write_text(PREVIOUS + f'CF_DOCKER_ACCESS_AUD={DOCKER}\n')
        self.env['FAIL_RELOAD_FIRST'] = '1'
        result = self.call_script('--apply-container')
        self.assertEqual(result.returncode, 37)
        self.assertIn(f'CF_DOCKER_ACCESS_AUD={DOCKER}', (self.home / 'attempted').read_text())
        self.assertEqual(self.file.read_text(), PREVIOUS)
        self.assertEqual((self.home / 'applied').read_text(), PREVIOUS)

    def test_native_restart_remains_available(self):
        self.file.with_name('portal-deployment').unlink()
        result = self.call_script()
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(self.commands.read_text().splitlines(), ['systemctl --user restart felix-portal'])


if __name__ == '__main__':
    unittest.main()
