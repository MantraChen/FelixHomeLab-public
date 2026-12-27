from importlib.util import module_from_spec, spec_from_file_location
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest


REPO = Path(__file__).resolve().parents[1]
SPEC = spec_from_file_location("deployment_mode", REPO / "scripts/deployment_mode.py")
MODULE = module_from_spec(SPEC)
SPEC.loader.exec_module(MODULE)


class DeploymentModeTests(unittest.TestCase):
    def test_markers_are_independent_and_invalid_values_fail_closed(self):
        with tempfile.TemporaryDirectory() as directory:
            shared = Path(directory)
            (shared / "ts3-deployment").write_text("container\n")
            (shared / "portal-deployment").write_text("native\n")
            self.assertEqual(MODULE.deployment_mode(shared, "ts3"), "container")
            self.assertEqual(MODULE.deployment_mode(shared, "portal"), "native")
            self.assertEqual(MODULE.deployment_mode(shared, "kuma"), "native")
            (shared / "kuma-deployment").write_text("unknown")
            with self.assertRaises(ValueError):
                MODULE.deployment_mode(shared, "kuma")

    def test_native_installer_exits_without_touching_container_services(self):
        with tempfile.TemporaryDirectory() as directory:
            home = Path(directory)
            shared = home / "deploy/homelab/shared"
            shared.mkdir(parents=True)
            for service in ("ts3", "kuma", "portal"):
                (shared / f"{service}-deployment").write_text("container\n")
            result = subprocess.run(
                [sys.executable, str(REPO / "scripts/install.py")],
                env=os.environ | {"HOME": directory, "USERPROFILE": directory,
                                  "PATH": str(home / "no-external-commands")},
                check=True, capture_output=True, text=True,
            )
            self.assertIn("All HomeLab services use Compose", result.stdout)
            self.assertFalse((home / "deploy/homelab/runtime").exists())
            self.assertFalse((home / ".config/systemd").exists())
