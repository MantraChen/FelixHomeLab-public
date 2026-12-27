"""Check the dashboard, annotation and metric contracts on X99."""
import argparse
from datetime import datetime
import json
from math import isfinite
from pathlib import Path
import urllib.error
import urllib.parse
import urllib.request
from zoneinfo import ZoneInfo


GRAFANA = "http://127.0.0.1:13000"
PROMETHEUS = "http://127.0.0.1:19090"


def fetch(url, token=None):
    headers = {"Authorization": "Bearer " + token} if token else {}
    with urllib.request.urlopen(urllib.request.Request(url, headers=headers), timeout=6) as response:
        return json.load(response)


def query(expression):
    args = urllib.parse.urlencode({"query": expression})
    reply = fetch(PROMETHEUS + "/api/v1/query?" + args)
    assert reply["status"] == "success", expression
    return reply["data"]["result"]


def week_review():
    def values(expression):
        result = []
        for row in query(expression):
            number = float(row["value"][1])
            if isfinite(number):
                labels = {key: value for key, value in row["metric"].items() if key != "__name__"}
                result.append({"labels": labels, "value": number})
        return result

    def first(expression):
        rows = values(expression)
        return rows[0]["value"] if rows else None

    window_seconds = 7 * 24 * 3600
    target = 'up{job="x99"}'
    first_sample = first(f"min_over_time(timestamp({target})[15d:30s])")
    latest_sample = first(f"timestamp({target})")
    healthy = first(f"sum_over_time({target}[7d])")
    output = {"successful_scrapes": int(healthy or 0), "expected_scrapes": window_seconds // 30}
    if first_sample is None or latest_sample is None:
        return {**output, "state": "no-data"}
    if latest_sample - first_sample < window_seconds:
        ready_at = datetime.fromtimestamp(first_sample + window_seconds, ZoneInfo("Asia/Shanghai"))
        return {**output, "state": "collecting", "earliest_review_at": ready_at.isoformat()}

    metrics = {
        "root_available_min_bytes": 'min_over_time(node_filesystem_avail_bytes{mountpoint="/"}[7d])',
        "root_projected_available_bytes_in_24h": 'predict_linear(node_filesystem_avail_bytes{mountpoint="/"}[48h], 86400)',
        "disk_temperature_max_celsius": "max_over_time(x99_disk_temperature_celsius[7d])",
        "disk_smart_min": "min_over_time(x99_disk_smart_health_passed[7d])",
        "site_latency_p95_seconds": "quantile_over_time(0.95, x99_site_probe_duration_seconds[7d])",
    }
    for name, counter, operations in (
        ("read", "node_disk_read_time_seconds_total", "node_disk_reads_completed_total"),
        ("write", "node_disk_write_time_seconds_total", "node_disk_writes_completed_total"),
    ):
        device = '{device!~"loop.*|ram.*|zram.*|fd.*"}'
        metrics[f"disk_{name}_latency_p95_seconds"] = (
            f"quantile_over_time(0.95, (rate({counter}{device}[5m]) / "
            f"(rate({operations}{device}[5m]) > 0))[7d:5m])"
        )
    return {**output, "state": "review", "metrics": {name: values(expr) for name, expr in metrics.items()}}


def verify():
    token = Path("/etc/x99-observability/grafana-annotation-token").read_text().strip()
    targets = fetch(PROMETHEUS + "/api/v1/targets")["data"]["activeTargets"]
    assert len(targets) == 2 and all(target["health"] == "up" for target in targets), "Prometheus targets"
    assert fetch(GRAFANA + "/api/health")["database"] == "ok"
    for uid, count in (("x99-host", 8), ("x99-services", 5)):
        url = GRAFANA + "/api/dashboards/uid/" + uid
        try:
            fetch(url)
        except urllib.error.HTTPError as error:
            assert error.code == 401, "Anonymous Grafana denial"
        else:
            raise AssertionError("Unauthenticated dashboard query succeeded")
        dashboard = fetch(url, token)["dashboard"]
        assert {panel["id"] for panel in dashboard["panels"]} == set(range(1, count + 1))
        for panel in dashboard["panels"]:
            for target in panel["targets"]:
                expr = target["expr"].replace("$__rate_interval", "2m")
                query(expr)

    for metric in ("node_filesystem_avail_bytes", "node_cpu_seconds_total", "node_memory_MemAvailable_bytes",
                   "node_disk_reads_completed_total", "node_network_receive_drop_total",
                   "x99_container_restarts_total", "x99_site_probe_duration_seconds", "x99_release_verified_timestamp_seconds"):
        assert query(metric), metric
    source = {row["metric"]["source"]: row["value"][1] for row in query("x99_metrics_source_available")}
    assert source == {name: "1" for name in ("docker", "kuma", "backup", "release", "smart")}, "Custom source availability"
    stages = {row["metric"]["stage"] for row in query("x99_backup_verified_timestamp_seconds")}
    assert stages == {"archive", "windows", "restore"}, "Backup stage evidence"
    smart = query("x99_disk_smart_health_passed")
    if smart:
        assert query("x99_disk_temperature_celsius"), "SMART temperatures"
    events = fetch(GRAFANA + "/api/annotations?from=0&tags=x99-release&limit=500", token)
    ids = [tag for event in events for tag in event["tags"] if tag.startswith("receipt-")]
    assert ids and len(ids) == len(set(ids)) == len(events), "Verified release annotations"
    print(f"Two Grafana dashboards; {len(events)} unique release annotations; three backup stages; "
          f"five metric sources; SMART {'readable' if smart else 'no sample'}; anonymous API blocked.")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--week", action="store_true", help="Read seven-day evidence for the alert review")
    args = parser.parse_args()
    if args.week:
        print(json.dumps(week_review(), indent=2, allow_nan=False))
    else:
        verify()
