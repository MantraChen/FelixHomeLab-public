#!/usr/bin/env bash
set -euo pipefail
umask 077

expected_host="${HOMELAB_HOSTNAME:-homelab}"
test "$(id -u)" = 0 && test "$(hostname -s)" = "$expected_host" && test -t 0
directory=/etc/x99-observability
file="$directory/heartbeat-url"
exec 9>"$directory/.heartbeat.lock"
flock -n 9
work=$(mktemp -d "$directory/.heartbeat-XXXXXXXX")
saved=0
installed=0
completed=0
enabled_before=0
if systemctl is-enabled --quiet x99-offhost-heartbeat.timer; then enabled_before=1; fi

finish() {
    if (( installed && ! completed )); then
        if (( saved )); then
            mv -T -- "$work/before" "$file"
        else
            rm -f -- "$file"
        fi
        if (( ! enabled_before )); then systemctl disable --now x99-offhost-heartbeat.timer; fi
    fi
    rm -f -- "$work/before" "$work/candidate"
    rmdir -- "$work"
}
trap finish EXIT
trap 'exit 130' HUP INT TERM

IFS= read -rsp 'Healthchecks.io UUID Ping URL: ' candidate
printf '\n'
[[ "$candidate" =~ ^https://hc-ping\.com/[0-9A-Fa-f]{8}(-[0-9A-Fa-f]{4}){3}-[0-9A-Fa-f]{12}$ ]] || {
    printf 'Expected a Healthchecks.io UUID success URL.\n' >&2
    exit 2
}
printf '%s\n' "$candidate" > "$work/candidate"
unset candidate
if [[ -f "$file" ]]; then
    cp -p -- "$file" "$work/before"
    saved=1
fi
mv -T -- "$work/candidate" "$file"
installed=1
systemctl start x99-offhost-heartbeat.service
systemctl enable --now x99-offhost-heartbeat.timer
systemctl is-active x99-offhost-heartbeat.timer
completed=1
printf 'Healthchecks.io acknowledged the ping. Verify missed and recovered notifications on the hosted check.\n'
