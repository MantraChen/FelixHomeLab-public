import importlib.util
from pathlib import Path
import unittest
import os
import tempfile
import stat

spec = importlib.util.spec_from_file_location('host_security', Path(__file__).parents[1] / 'scripts/apply-host-security.py')
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)


class HostSecurityTests(unittest.TestCase):
    @unittest.skipIf(os.name == 'nt', 'POSIX permission semantics')
    def test_private_archive_permissions_are_fixed_without_following_external_symlinks(self):
        with tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp);runtime = base / 'runtime';runtime.mkdir(mode=0o700)
            binary = runtime / 'node';binary.write_text('public executable');binary.chmod(0o700)
            data = runtime / 'data';data.write_text('public data');data.chmod(0o600)
            outside = base / 'outside';outside.write_text('private');outside.chmod(0o600)
            (runtime / 'outside-link').symlink_to(outside)
            module.normalize_runtime_permissions(runtime)
            self.assertEqual(stat.S_IMODE(runtime.stat().st_mode), 0o755)
            self.assertEqual(stat.S_IMODE(binary.stat().st_mode), 0o755)
            self.assertEqual(stat.S_IMODE(data.stat().st_mode), 0o644)
            self.assertEqual(stat.S_IMODE(outside.stat().st_mode), 0o600)

    def test_supervisor_migration_does_not_rewrite_env_or_unrelated_commands(self):
        old = module.OLD_NODE
        text = '[program:exambia-v6]\ncommand=' + old + ' scripts/local-service.mjs\nenvironment=OLD="' + old + '"\n[program:other]\ncommand=/bin/echo ' + old + '\n'
        updated = module.patched_command(text)
        self.assertIn('command=/usr/local/bin/node scripts/local-service.mjs', updated)
        self.assertIn('environment=OLD="' + old + '"', updated)
        self.assertIn('command=/bin/echo ' + old, updated)
        self.assertEqual(module.patched_command(updated), updated)

    def test_firewall_preserves_current_management_network_and_rejects_broad_rules(self):
        # Synthetic RFC 1918 LAN fixtures
        rules = module.management_rules('192.168.100.0/24', '192.168.100.10')
        self.assertEqual({row[-3] for row in rules}, {'22', '1337', '80', '443'})
        for network, client in [('0.0.0.0/0', '192.168.100.10'), ('192.168.0.0/16', '192.168.100.10'), ('192.168.200.0/24', '192.168.100.10')]:
            with self.assertRaises(ValueError):module.management_rules(network, client)


if __name__ == '__main__':unittest.main()
