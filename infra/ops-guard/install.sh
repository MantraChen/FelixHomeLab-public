#!/bin/sh
set -eu
umask 077
cd "$(dirname "$0")"
bin="$HOME/.local/libexec/x99-guard"
units="$HOME/.config/systemd/user"
for file in "$bin" "$units/x99-guard.service" "$units/x99-guard.timer"; do
    if [ -e "$file" ] || [ -L "$file" ]; then echo "Already present: $file"; exit 1; fi
done
test "$(id -u)" != 0
systemd-analyze --user verify ./x99-guard.service ./x99-guard.timer
mkdir -p "$units" "$bin"
install -m 600 guard.py "$bin/"
install -m 600 x99-guard.service x99-guard.timer "$units/"
systemctl --user daemon-reload
systemctl --user start x99-guard.service
systemctl --user enable --now x99-guard.timer
cat "$XDG_RUNTIME_DIR/x99-guard/status.json"
