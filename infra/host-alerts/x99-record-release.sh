#!/usr/bin/env bash
set -euo pipefail
umask 077
if (( EUID != 0 )); then
    printf '%s\n' 'Run the release recorder through sudo on X99.' >&2
    exit 1
fi
export FELIX_FEISHU_ALERT_CONFIG=/etc/x99-backup/feishu-alert.json
export X99_RELEASE_ALERT_STATE=/var/lib/x99-release-alerts
install -d -m 0700 "$X99_RELEASE_ALERT_STATE"
exec /usr/bin/flock -w 30 "$X99_RELEASE_ALERT_STATE/dispatch.lock" \
    /usr/local/bin/node /usr/local/libexec/x99-host-alerts/scripts/record-release.mjs "$@"
