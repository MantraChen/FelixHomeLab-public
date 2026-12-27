#!/usr/bin/env bash
set -Eeuo pipefail
umask 077

expected_host="${HOMELAB_HOSTNAME:-homelab}"
test "$(id -u)" = 0 && test "$(hostname -s)" = "$expected_host"
host="${HOMELAB_MONITOR_HOST:-monitor.homelab.example.com}"
config=/etc/x99-observability
environment="$config/compose.env"
manifest=/opt/x99-observability/current/infra/grafana/compose.yaml
www=/opt/1panel/www
site="$www/conf.d/$host.conf"
proxy="$www/sites/$host/proxy"
fragment="$proxy/grafana.conf"
template="$(dirname -- "$0")/openresty-monitor.conf"
public="https://$host"
compose=(docker compose --ansi never --env-file "$environment" -f "$manifest")
exec 9>"$config/.monitor-route.lock"
flock -n 9

test -f "$environment" && test -f "$manifest"
test ! -e "$fragment" && test ! -L "$fragment"
grep -Fq "include /www/sites/$host/proxy/*.conf;" "$site"
grep -Fq 'auth_request /_felix_access_check;' "$site"
grep -Fq 'proxy_pass http://127.0.0.1:3001;' "$proxy/root.conf"
mapfile -t proxies < <(docker ps --filter 'name=1Panel-openresty-' --format '{{.Names}}')
test "${#proxies[@]}" = 1
nginx=${proxies[0]}

origin_status() {
    curl -ksS --max-time 6 --resolve "$host:443:127.0.0.1" -o /dev/null -w '%{http_code}' "$@"
}

edge_is_private() {
    local result
    result=$(curl -fsS --max-time 8 -o /dev/null -w '%{http_code} %{redirect_url}' "$1")
    [[ "$result" =~ ^302\ https://[^/]+/cdn-cgi/access/login/ ]]
}

recreate_grafana() {
    "${compose[@]}" up -d --no-deps --no-build --pull never --force-recreate grafana
}

nginx_reload() {
    docker exec "$nginx" openresty -t && docker exec "$nginx" openresty -s reload
}

test "$(origin_status "$public/")" = 401
edge_is_private "$public/"
work=$(mktemp -d /var/backups/x99-grafana-route-XXXXXXXX)
cp -p -- "$environment" "$work/compose.before.env"
printf 'Grafana route rollback files: %s\n' "$work"
temporary=$(mktemp "$config/.compose-grafana-XXXXXXXX")
python3 - "$environment" "$temporary" "$public/grafana/" <<'PY'
from pathlib import Path
import sys

original, candidate, url = sys.argv[1:]
lines = Path(original).read_text().splitlines()
assert sum(line.startswith("X99_GRAFANA_URL=") for line in lines) == 1
Path(candidate).write_text("\n".join(
    "X99_GRAFANA_URL=" + url if line.startswith("X99_GRAFANA_URL=") else line for line in lines
) + "\n")
PY
docker compose --ansi never --env-file "$temporary" -f "$manifest" config --quiet

rollback() {
    local result=$? restore
    trap - EXIT
    rm -f -- "$fragment" "$temporary"
    restore=$(mktemp "$config/.compose-restore-XXXXXXXX")
    if install -m 0600 "$work/compose.before.env" "$restore" &&
        mv -T -- "$restore" "$environment" && nginx_reload && recreate_grafana; then
        printf 'Restored the former Grafana configuration and monitor route.\n' >&2
    else
        printf 'Restore the configuration in %s and retest the monitor route.\n' "$work" >&2
    fi
    exit "$result"
}
trap rollback EXIT
trap 'exit 130' HUP INT TERM
mv -T -- "$temporary" "$environment"
recreate_grafana
ready=0
for attempt in {1..18}; do
    if curl -fsS --max-time 3 http://127.0.0.1:13000/api/health >/dev/null 2>&1; then
        ready=1
        break
    fi
    sleep 2
done
test "$ready" = 1
curl -fsS --max-time 6 -H "Host: $host" http://127.0.0.1:13000/login -o "$work/login.html"
grep -Fq '/grafana/' "$work/login.html"
bash "$(dirname -- "$0")/verify-monitor-proxy.sh" "$(docker inspect --format '{{.Image}}' "$nginx")"

route_tmp=$(mktemp "$proxy/.grafana-XXXXXXXX")
install -m 0644 "$template" "$route_tmp"
mv -T -- "$route_tmp" "$fragment"
nginx_reload
test "$(origin_status "$public/")" = 401
test "$(origin_status "$public/grafana/login")" = 401
test "$(origin_status "$public/grafana/api/dashboards/uid/x99-host")" = 401
test "$(origin_status -H 'Cf-Access-Jwt-Assertion: invalid-fixture' "$public/grafana/api/dashboards/uid/x99-services")" = 401
edge_is_private "$public/"
edge_is_private "$public/grafana/d/x99-host/x99-host?viewPanel=3"
trap - EXIT
printf 'Grafana proxy is protected by the existing Access policy. Kuma retains the root route.\n'
