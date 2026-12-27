#!/bin/sh
set -eu
umask 077
test "$(id -u)" = 0
dir=/usr/local/libexec/x99-guard-export
units=/etc/systemd/system
metrics=/var/lib/x99-observability/metrics
test -f /etc/x99-backup/feishu-alert.json
test -d "$metrics"
for path in "$dir" "$units/x99-guard-export.service" "$units/x99-guard-export.timer" "$metrics/x99-guard.prom"; do
  if [ -e "$path" ] || [ -L "$path" ]; then echo "Already present: $path"; exit 1; fi
done
install -d -m 700 "$dir"
install -m 600 export.py card.mjs "$dir/"
test ! -e /opt/x99-observability/current/infra/grafana/dashboards/x99-storage-guard.json
install -m 644 x99-storage-guard.json /opt/x99-observability/current/infra/grafana/dashboards/
systemd-analyze verify ./x99-guard-export.service ./x99-guard-export.timer
install -m 644 x99-guard-export.service x99-guard-export.timer "$units/"
systemctl daemon-reload
systemctl enable --now x99-guard-export.timer
systemctl start x99-guard-export.service
cat "$metrics/x99-guard.prom"
