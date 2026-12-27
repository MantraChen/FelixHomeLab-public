"""Read-only host sampler. Never retain raw journal lines or command arguments."""
import json
import os
from pathlib import Path
import re
import subprocess
import time

PATTERNS = {
    "io": r"I/O error, dev|Buffer I/O error|error: \{ UNC \}",
    "ext4": r"EXT4-fs error",
    "oom": r"Out of memory: Killed process|Memory cgroup out of memory",
    "readonly": r"Remounting filesystem read-only",
}
SMART = {"pending": "Currently unreadable", "uncorrectable": "Offline uncorrectable"}


def run(*args):
    return subprocess.check_output(args, text=True, timeout=10, errors="replace")


def classify(kernel, smart):
    data = {k: sum(bool(re.search(pattern, line, re.I)) for line in kernel.splitlines())
            for k, pattern in PATTERNS.items()}
    for k, name in SMART.items():
        matches = re.findall(r"/dev/sda\b.*?\b(\d+) " + name, smart, re.I)
        if matches:
            data[k] = int(matches[-1])
    return data


def latency(old, new):
    count = sum(new[i] - old[i] for i in (0, 4))
    elapsed = sum(new[i] - old[i] for i in (3, 7))
    return round(elapsed / count, 2) if count >= 10 and elapsed >= 0 else None


def sample(prev):
    now = int(time.time())
    boot = Path("/proc/sys/kernel/random/boot_id").read_text().strip()
    if prev.get("boot") != boot:
        prev = {}
    journal = ["journalctl", "-b", "-q", "-o", "cat", "--no-pager"]
    kernel = run(*journal, "-k", "-n", "500", "-g", "|".join(PATTERNS.values()))
    smart = run(*journal, "-u", "smartmontools", "--since=-90min", "-n", "40",
                "-g", "unreadable|uncorrectable")
    data = classify(kernel, smart)
    fs = os.statvfs("/")
    data["root_ro"] = int(bool(fs.f_flag & os.ST_RDONLY))
    data["inode_pct"] = int(100 * (1 - fs.f_favail / fs.f_files))
    data["ext4_lifetime"] = int(Path("/sys/fs/ext4/sda2/errors_count").read_text())
    stats = list(map(int, Path("/sys/block/sda/stat").read_text().split()))
    ms = latency(prev["stats"], stats) if "stats" in prev else None
    slow = prev.get("slow", 0) + 1 if ms is not None and ms >= 100 else 0
    issues = [k for k in (*PATTERNS, *SMART, "root_ro", "ext4_lifetime") if data.get(k)]
    if data["inode_pct"] >= 85:
        issues.append("inodes")
    if slow >= 3:
        issues.append("latency")
    for unit in ("smartmontools.service", "x99-host-alerts.timer", "x99-observability.timer",
                 "x99-backup-production.timer", "x99-offhost-heartbeat.timer"):
        if run("systemctl", "show", "-p", "ActiveState", "--value", unit).strip() != "active":
            issues.append(unit)
    metrics = Path("/var/lib/x99-observability/metrics/x99.prom")
    if now - metrics.stat().st_mtime > 300:
        issues.append("metrics_stale")
    if not all(k in data for k in SMART):
        issues.append("smart_counts_unknown")
    state = dict(boot=boot, stats=stats, slow=slow, time=now, values=data,
                 latency_ms=ms, issues=sorted(issues))
    return state


def main():
    path = Path(os.environ["XDG_RUNTIME_DIR"]) / "x99-guard"
    path.mkdir(mode=0o700, exist_ok=True)
    target = path / "status.json"
    prev = json.loads(target.read_text()) if target.exists() else {}
    state = sample(prev)
    temp = path / "next.json"
    temp.write_text(json.dumps(state))
    temp.replace(target)
    keys = (*PATTERNS, *SMART, "root_ro", "ext4_lifetime")
    if (state["issues"] != prev.get("issues") or
            any(state["values"].get(k) != prev.get("values", {}).get(k) for k in keys)):
        print("X99 guard", state["issues"], state["values"], flush=True)


if __name__ == "__main__":
    main()
