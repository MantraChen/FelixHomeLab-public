"""Local-only inventory for change review. Do not collect secrets or raw logs."""
from pathlib import Path
import json
import os
import stat
import subprocess
import time


def lines(*args):
    return subprocess.check_output(args, text=True, timeout=30).splitlines()


def inventory():
    units = lines("systemctl", "list-unit-files", "--state=enabled", "--no-legend", "--no-pager")
    packages = lines("dpkg-query", "-W", "-f=${binary:Package} ${Version} ${db:Status-Status}\n")
    timers = lines("systemctl", "--user", "list-unit-files", "--state=enabled", "--no-legend", "--no-pager")
    ssh = Path.home() / ".ssh"
    permissions = {p.name: oct(stat.S_IMODE(p.stat().st_mode)) for p in (ssh, ssh / "authorized_keys")}
    metrics = Path("/var/lib/x99-observability/metrics/x99.prom").read_text().splitlines()
    return dict(kernel=os.uname().release, timestamp=int(time.time()), ssh_modes=permissions,
                system_units=sorted(line.split()[0] for line in units),
                user_units=sorted(line.split()[0] for line in timers),
                packages=sorted(line.rsplit(" ", 1)[0] for line in packages if line.endswith(" installed")),
                reboot_required=Path("/run/reboot-required").exists(),
                containers=sorted(line.split('"')[1] for line in metrics if line.startswith('x99_container_restarts_total{target="')),
                pending_updates=sorted(line.split()[1] for line in lines("apt-get", "-s", "-o", "Debug::NoLocking=1", "upgrade") if line.startswith("Inst ")))


if __name__ == "__main__":
    print(json.dumps(inventory(), sort_keys=True))
