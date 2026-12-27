import importlib.util
from pathlib import Path
import unittest

spec = importlib.util.spec_from_file_location("guard", Path(__file__).resolve().parents[1] / "infra/ops-guard/guard.py")
guard = importlib.util.module_from_spec(spec)
spec.loader.exec_module(guard)


class GuardTests(unittest.TestCase):
    def test_hardware(self):
        report = guard.classify("I/O error, dev sda\nEXT4-fs error\nOut of memory: Killed process",
                                "/dev/sda [SAT], 7 Currently unreadable (pending) sectors\n"
                                "/dev/sda [SAT], 4 Offline uncorrectable sectors\n"
                                "/dev/sda [SAT], 8 Currently unreadable (pending) sectors\n"
                                "/dev/sdb [SAT], 2 Offline uncorrectable sectors")
        self.assertEqual(report, dict(io=1, ext4=1, oom=1, readonly=0, pending=8, uncorrectable=4))

    def test_missing_is_not_healthy(self):
        self.assertNotIn("pending", guard.classify("", ""))

    def test_latency(self):
        self.assertEqual(guard.latency([0]*8, [10,0,0,200,10,0,0,400]), 30)
        self.assertIsNone(guard.latency([1]*8, [0]*8))

export_spec = importlib.util.spec_from_file_location("exporter", Path(__file__).resolve().parents[1] / "infra/ops-guard/export.py")
exporter = importlib.util.module_from_spec(export_spec)
export_spec.loader.exec_module(exporter)


class ExportTests(unittest.TestCase):
    def test_thresholds(self):
        self.assertEqual(exporter.alarm(dict(await_ms=12, inode_percent=84, pending=0)), {})
        self.assertEqual(exporter.alarm(dict(inode_percent=85)), {"inode_percent": 85})

    def test_smart(self):
        raw = {"ata_smart_attributes": {"table": [{"id": k, "raw": {"value": v}} for k, v in [(197, 7), (198, 4)]]}}
        self.assertEqual(exporter.smart(raw), dict(pending=7, uncorrectable=4))
        with self.assertRaises(KeyError):
            exporter.smart({})

    def test_fixed_message(self):
        self.assertNotIn("sensitive", exporter.message(dict(pending=2, sensitive=5)))
        self.assertIn("2", exporter.message(dict(pending=2)))

    def test_host_mount(self):
        self.assertEqual(exporter.root_readonly("1 0 8:2 / / rw,relatime - ext4 /dev/sda2 rw"), 0)
        self.assertEqual(exporter.root_readonly("1 0 8:2 / / ro,relatime - ext4 /dev/sda2 rw"), 1)
        with self.assertRaises(ValueError):
            exporter.root_readonly("")
