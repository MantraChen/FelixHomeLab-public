#!/usr/bin/env bash
set -euo pipefail
umask 077

expected_host="${HOMELAB_HOSTNAME:-homelab}"
monitor_host="${HOMELAB_MONITOR_HOST:-monitor.homelab.example.com}"
test "$(id -u)" = 0 && test "$(hostname -s)" = "$expected_host"
revision=${1:?Supply the verified Git commit}
url=${2:?Supply the private Grafana URL}
[[ "$revision" =~ ^[0-9a-f]{40}$ ]]
[[ "$url" =~ ^https://[a-z0-9-]+\.[a-z0-9-]+\.ts\.net:8443/?$ ||
   "$url" == "https://${monitor_host}" || "$url" == "https://${monitor_host}/" ||
   "$url" == "https://${monitor_host}/grafana" || "$url" == "https://${monitor_host}/grafana/" ]]
source=$(cd -- "$(dirname -- "$0")/../.." && pwd)
releases=/opt/x99-observability/releases
release="$releases/$revision"
config=/etc/x99-observability
metrics=/var/lib/x99-observability/metrics
runtime=/usr/local/libexec/x99-observability
manifest="$release/infra/grafana/compose.yaml"
install -d -m 0755 "$releases" "$metrics" "$runtime/scripts"
install -d -m 0700 "$config"
test ! -e "$release"
install -d -m 0755 "$release/infra/grafana"
cp -R -- "$source/infra/grafana/." "$release/infra/grafana/"
chmod -R a+rX -- "$release"

if ! test -s "$config/grafana-admin"; then
    openssl rand -hex 24 > "$config/grafana-admin"
fi
chown 472:0 "$config/grafana-admin"
chmod 0400 "$config/grafana-admin"
printf '%s\n' "X99_GRAFANA_URL=${url%/}/" "X99_GRAFANA_ADMIN_FILE=$config/grafana-admin" \
    "X99_METRICS_DIR=$metrics" > "$config/compose.env"
compose=(docker compose --ansi never --env-file "$config/compose.env" -f "$manifest")
"${compose[@]}" config --quiet
if [[ -n "$("${compose[@]}" config --images | while read -r image; do
    docker image inspect "$image" >/dev/null 2>&1 || printf '%s\n' "$image"
done)" ]]; then
    "${compose[@]}" pull
fi
prometheus=$("${compose[@]}" config --images | grep '^prom/prometheus:')
docker run --rm --network none --entrypoint /bin/promtool \
    -v "$release/infra/grafana/prometheus.yml:/etc/prometheus/prometheus.yml:ro" \
    "$prometheus" check config /etc/prometheus/prometheus.yml

"${compose[@]}" up -d --no-build --pull never
ready=0
for attempt in {1..18}; do
    if curl -fsS --max-time 3 http://127.0.0.1:13000/api/health >/dev/null 2>&1 &&
        curl -fsS --max-time 3 http://127.0.0.1:19090/-/ready >/dev/null 2>&1 &&
        curl -fsS --max-time 3 http://127.0.0.1:19100/metrics >/dev/null 2>&1; then
        ready=1
        break
    fi
    sleep 3
done
test "$ready" = 1

install -m 0644 "$source/scripts/"{collect-x99-observability,watch-x99-service-sources,notify-ops,send-x99-heartbeat}.mjs "$runtime/scripts/"
install -m 0644 "$source/infra/grafana/"x99-*.{service,timer} /etc/systemd/system/
install -m 0700 "$source/infra/grafana/configure-heartbeat.sh" /usr/local/sbin/x99-configure-offhost-heartbeat
systemd-analyze verify /etc/systemd/system/x99-{observability,offhost-heartbeat}.{service,timer}
ln -sfn -- "$release" /opt/x99-observability/current
systemctl daemon-reload
systemctl start x99-observability.service
systemctl enable --now x99-observability.timer
printf 'The Grafana stack is ready at loopback; source %s.\n' "$revision"
