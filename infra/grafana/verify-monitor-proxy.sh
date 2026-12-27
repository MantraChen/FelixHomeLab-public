#!/usr/bin/env bash
set -euo pipefail
umask 077

nginx_image=${1:?Supply the verified OpenResty image ID}
template=$(realpath -- "$(dirname -- "$0")/openresty-monitor.conf")
landing=$(realpath -- "$(dirname -- "$0")/openresty-monitor-landing.conf")
test -z "$(ss -ltnH '( sport = :13002 )')"
work=$(mktemp -d /tmp/x99-grafana-proxy-XXXXXXXX)
container=
finish() {
    if [[ -n "$container" ]]; then docker rm -f "$container" >/dev/null; fi
    rm -f -- "$work/nginx.conf"
    rmdir -- "$work"
}
trap finish EXIT
trap 'exit 130' HUP INT TERM
monitor_host=${HOMELAB_MONITOR_HOST:-monitor.homelab.example.com}
kuma_host=${HOMELAB_KUMA_HOST:-kuma.homelab.example.com}
cat >"$work/nginx.conf" <<NGINX
pid /tmp/grafana-rehearsal.pid;
error_log stderr;
events {}
http {
    access_log off;
    server {
        listen 127.0.0.1:13002;
        server_name $monitor_host;
        location = /_felix_access_check {
            internal;
            if (\$http_x_rehearsal != "ok") { return 401; }
            return 204;
        }
        include /tmp/felix-grafana-proxy.conf;
        include /tmp/felix-grafana-landing.conf;
    }
}
NGINX
container=$(docker run -d --network host --entrypoint openresty \
    -v "$work/nginx.conf:/tmp/felix-grafana-nginx.conf:ro" \
    -v "$template:/tmp/felix-grafana-proxy.conf:ro" \
    -v "$landing:/tmp/felix-grafana-landing.conf:ro" \
    "$nginx_image" -c /tmp/felix-grafana-nginx.conf -g 'daemon off;')

python3 - "$monitor_host" "$kuma_host" <<'PY'
import http.client
import json
from pathlib import Path
import re
import sys
import time
from urllib.parse import urlsplit

host, kuma_host = sys.argv[1], sys.argv[2]
token = Path("/etc/x99-observability/grafana-annotation-token").read_text().strip()

def get(path, *, approved=False, authenticated=False):
    headers = {"Host": host}
    if approved:
        headers["X-Rehearsal"] = "ok"
    if authenticated:
        headers["Authorization"] = "Bearer " + token
    conn = http.client.HTTPConnection("127.0.0.1", 13002, timeout=5)
    try:
        conn.request("GET", path, headers=headers)
        reply = conn.getresponse()
        return reply.status, reply.getheader("Location"), reply.read()
    finally:
        conn.close()

for attempt in range(20):
    try:
        assert get("/grafana/login")[0] == 401
        break
    except ConnectionRefusedError:
        if attempt == 19:
            raise
        time.sleep(.2)

for path in ("/", "/grafana", "/dashboard", "/socket.io/?EIO=4&transport=polling"):
    assert get(path)[0] == 401, path
for path in ("/", "/grafana"):
    status, redirect, _ = get(path, approved=True)
    assert status == 302 and urlsplit(redirect).path == "/grafana/", (path, status, redirect)
status, redirect, _ = get("/dashboard?view=legacy", approved=True)
assert (status, redirect) == (302, f"https://{kuma_host}/dashboard?view=legacy")

status, redirect, _ = get("/grafana/d/x99-host/x99-host?viewPanel=3", approved=True)
location = urlsplit(redirect or "")
assert status == 302 and location.path == "/grafana/login" and location.netloc in ("", host), (status, redirect)
status, _, body = get("/grafana/login?disableAutoLogin=true", approved=True)
assert status == 200 and b"/grafana/" in body
asset = re.search(rb'(?:src|href)=["\'](?:/grafana/)?(public/build/[^"\']+\.js)["\']', body)
assert asset, "Grafana login did not reference a JavaScript bundle"
assert get("/grafana/" + asset[1].decode(), approved=True)[0] == 200
for uid in ("x99-host", "x99-services"):
    path = "/grafana/api/dashboards/uid/" + uid
    assert get(path, approved=True)[0] == 401
    status, _, body = get(path, approved=True, authenticated=True)
    assert status == 200 and json.loads(body)["dashboard"]["uid"] == uid
print("Isolated proxy: private landing and legacy redirects, Grafana login, assets and dashboard queries passed.")
PY
