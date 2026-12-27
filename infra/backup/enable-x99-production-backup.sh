#!/usr/bin/bash
set -euo pipefail
umask 077

stamp=${1:?Pass the timestamp of the locally received backup}
if [[ ! $stamp =~ ^[0-9]{8}T[0-9]{6}Z$ ]]; then
    exit 2
fi

helper="$HOME/.local/libexec/x99-backups"
state="$HOME/.local/state"
archive="$state/x99-offsite-restore/$stamp.tar.gz.gpg"
receipt="$state/x99-precutover/$stamp.mirrored"
key="$state/x99-precutover-keys/$stamp.key"
cd "$helper/production-candidate"

printf '%s  %s\n' "$(<"$receipt")" "$archive" | sha256sum --check --status
sudo -v
/usr/bin/python3 -I backup-x99-sqlite.py stream-production "$archive" < "$key" |
    sudo -n /usr/bin/python3 -I collect-x99-production.py rehearse-postgres

old_timer=x99-backup-checkpoint.timer
new_timer=x99-backup-production.timer
systemctl --user is-active --quiet "$old_timer"
if sudo systemctl is-enabled --quiet "$new_timer" || sudo systemctl is-active --quiet "$new_timer"; then
    echo "The production timer is already configured." >&2
    exit 1
fi

sudo install -d -m 755 /usr/local/libexec/x99-backup
sudo install -m 600 collect-x99-production.py /usr/local/libexec/x99-backup/collect-x99-production.py
sudo install -m 644 x99-backup-production.service x99-backup-production.timer /etc/systemd/system/
sudo systemctl daemon-reload

work=$(mktemp -d "$helper/.backup-cutover.XXXXXX")
helper_changed=0
timer_switch=0
finish() {
    local status=$?
    trap - EXIT
    if (( status != 0 )); then
        if (( timer_switch )); then
            sudo systemctl disable --now "$new_timer" ||
                echo "Could not disable the candidate timer." >&2
        fi
        if (( helper_changed )) && ! mv -- "$work/previous.py" "$helper/backup-x99-sqlite.py"; then
            echo "Could not restore the previous helper from $work/previous.py." >&2
            exit "$status"
        fi
        if (( timer_switch )); then
            systemctl --user enable --now "$old_timer" ||
                echo "Could not restart the previous timer." >&2
        fi
    fi
    rm -f -- "$work/candidate.py" "$work/previous.py"
    rmdir -- "$work"
    exit "$status"
}
trap finish EXIT
cp -p -- "$helper/backup-x99-sqlite.py" "$work/previous.py"
install -m 600 backup-x99-sqlite.py "$work/candidate.py"
mv -- "$work/candidate.py" "$helper/backup-x99-sqlite.py"
helper_changed=1
sudo systemctl start x99-backup-production.service

timer_switch=1
systemctl --user disable --now "$old_timer"
sudo systemctl enable --now "$new_timer"
sudo systemctl is-active --quiet "$new_timer"
systemctl list-timers "$new_timer" --no-pager
