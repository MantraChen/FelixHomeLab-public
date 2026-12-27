import importlib.util
from pathlib import Path
import unittest

spec = importlib.util.spec_from_file_location('setup_teamspeak', Path(__file__).parents[1] / 'scripts/setup-teamspeak.py')
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)


class TeamSpeakSetupTests(unittest.TestCase):
    def test_query_escaping_round_trip(self):
        value = 'Felix | HomeLab \\ / 安全\nsecond\tline'
        encoded = module.escape(value)
        self.assertNotIn(' ', encoded)
        self.assertNotIn('|', encoded)
        self.assertNotIn('\n', encoded)
        self.assertEqual(module.unescape(encoded), value)
        self.assertEqual(module.fields('virtualserver_name=' + encoded), {'virtualserver_name': value})

    def test_custom_configuration_is_not_overwritten(self):
        self.assertEqual(module.default_changes({'virtualserver_name': 'My voice server', 'virtualserver_welcomemessage': 'Custom welcome'}), {})
        self.assertEqual(module.default_changes({'virtualserver_name': 'TeamSpeak ]I[ Server'}), {'virtualserver_name': 'Felix HomeLab'})


if __name__ == '__main__':
    unittest.main()
