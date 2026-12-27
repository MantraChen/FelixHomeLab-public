"""Privileged collector. Only read root-owned programs, credentials and state."""
import json
import os
from pathlib import Path
import subprocess
import time


def smart(raw):
    attrs = raw.get("ata_smart_attributes", {}).get("table", [])
    values = {item["id"]: item["raw"]["value"] for item in attrs}
    return {"pending": values[197], "uncorrectable": values[198]}


def root_readonly(mountinfo):
    for line in mountinfo.splitlines():
        fields = line.split()
        if fields[4] == "/":
            flags = fields[5].split(",")
            if "ro" in flags or "rw" in flags:
                return int("ro" in flags)
    raise ValueError("Host root mount not found")


def collect(previous):
    counts = {}
    try:
        result = subprocess.run(["/usr/sbin/smartctl", "-n", "standby", "-A", "-j", "/dev/sda"],
                                timeout=8, capture_output=True)
        counts.update(smart(json.loads(result.stdout)))
    except (KeyError, ValueError, OSError, subprocess.TimeoutExpired):
        counts["smart_unknown"] = 1
    counts["fs_errors"] = int(Path("/sys/fs/ext4/sda2/errors_count").read_text())
    counts["readonly"] = root_readonly(Path("/proc/1/mountinfo").read_text())
    fs = os.statvfs("/")
    counts["inode_percent"] = int(100 * (1 - fs.f_favail / fs.f_files))
    boot = Path("/proc/sys/kernel/random/boot_id").read_text().strip()
    if previous.get("boot") != boot:
        previous = {}
    pattern = "I/O error, dev|EXT4-fs error|Out of memory: Killed process|Memory cgroup out of memory"
    rows = subprocess.check_output(["/usr/bin/journalctl", "-b", "-k", "-q", "-n", "500",
                                    "--no-pager", "-g", pattern, "-o", "json", "--output-fields=MESSAGE"],
                                   text=True, timeout=10)
    events = [json.loads(line) for line in rows.splitlines()]
    for key, match in (("io", "I/O error, dev"), ("ext4", "EXT4-fs error"), ("oom", "out of memory")):
        group = [e for e in events if match.lower() in e["MESSAGE"].lower()]
        counts[key] = len(group)
        if group:
            counts[key + "_last_seconds"] = int(group[-1]["__REALTIME_TIMESTAMP"]) // 1000000
    stats = list(map(int, Path("/sys/block/sda/stat").read_text().split()))
    old = previous.get("stats", stats)
    total = sum(stats[i] - old[i] for i in (0, 4))
    slow = 0
    if total >= 10:
        ms = max(0, sum(stats[i] - old[i] for i in (3, 7)) // total)
        counts["await_ms"] = ms
        if ms >= 100:
            slow = previous.get("slow", 0) + 1
    counts["slow"] = int(slow >= 3)
    return dict(boot=boot, stats=stats, slow=slow, counts=counts)


def alarm(counts):
    return {key: value for key, value in counts.items()
            if value and key != "await_ms" and (key != "inode_percent" or value >= 85)}


def message(counts):
    labels = {"pending": "待处理扇区", "uncorrectable": "离线不可纠正", "fs_errors": "文件系统累计错误",
              "io": "I/O 错误记录", "ext4": "EXT4 错误记录", "oom": "内存耗尽", "readonly": "根分区只读",
              "smart_unknown": "SMART 计数未知", "inode_percent": "inode 使用率 %", "slow": "磁盘延迟持续偏高"}
    parts = [f"{label} {counts[key]}" for key, label in labels.items() if counts.get(key)]
    if not parts:
        return "[X99 运维] 当前采样无异常。历史故障仍需核查。"
    return "，".join(parts) + "。请核查异机备份和内核日志。"


def deliver(counts, correction):
    detail = message(counts)
    if correction:
        detail = "更正：宿主机根分区可写。上次误读了采集服务的只读隔离状态。\n" + detail
    subprocess.run(["/usr/local/bin/node", "/usr/local/libexec/x99-guard-export/card.mjs"],
                   input=json.dumps(dict(detail=detail, recovered=not counts, correction=correction)),
                   text=True, timeout=20, check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)


def publish(path, content, mode):
    temp = path.with_suffix(".tmp")
    temp.write_text(content)
    temp.chmod(mode)
    temp.replace(path)


def main():
    now = int(time.time())
    folder = Path("/run/x99-guard-export")
    state = folder / "state.json"
    old = json.loads(state.read_text()) if state.exists() else {}
    current = collect(old)
    counts = current["counts"]
    alert = alarm(counts)
    sent = old.get("sent", {})
    changed = alert != sent
    metrics = dict(counts, sample_timestamp_seconds=now, notification_pending=int(changed))
    path = Path("/var/lib/x99-observability/metrics/x99-guard.prom")
    publish(path, "".join(f"x99_guard_{k} {v}\n" for k, v in metrics.items()), 0o644)
    attempt = old.get("attempt", 0)
    failed = False
    correction = bool(sent.get("readonly") and not counts["readonly"] and
                      old.get("legacy_report", "legacy_report" not in old))
    if changed and (now - attempt >= 600 or (correction and "legacy_report" not in old)):
        attempt = now
        try:
            deliver(alert, correction)
        except Exception:
            failed = True
        else:
            sent = alert
            print("Feishu accepted X99 guard report")
    publish(state, json.dumps(dict(current, sent=sent, attempt=attempt, legacy_report=correction and sent != alert)), 0o600)
    if failed:
        raise SystemExit("Feishu delivery failed. Retry after cooldown.")


if __name__ == "__main__":
    main()
