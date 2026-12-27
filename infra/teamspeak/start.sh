#!/bin/sh
# Preserve the native data owner and INI. Change only the package's SQL path.
set -eu
umask 077

if [ "$(id -u)" -eq 0 ]; then
    printf 'TeamSpeak requires the existing non-root data owner\n' >&2
    exit 1
fi
test -s ts3server.sqlitedb
test -f .ts3server_license_accepted
test -r server.ini

package_dir=${TS3_PACKAGE_DIR:-/opt/ts3server}
config=$(mktemp "${TMPDIR:-/tmp}/felix-ts3.XXXXXXXX")
if ! awk -v sql="$package_dir/sql/" '
    /^[[:space:]]*([#;]|$)/ { print; next }
    {
        key = $0
        sub(/=.*/, "", key)
        gsub(/^[[:space:]]+|[[:space:]]+$/, "", key)
        key = tolower(key)
        value = substr($0, index($0, "=") + 1)
        gsub(/^[[:space:]]+|[[:space:]]+$/, "", value)
        if (key == "voice_ip" || key == "query_ip" || key == "filetransfer_ip") {
            if (++seen[key] != 1 || value != "127.0.0.1") exit 1
        }
        if (key == "query_protocols" || key == "dbplugin") {
            if (++seen[key] != 1) exit 1
            if (key == "query_protocols" && value != "raw") exit 1
            if (key == "dbplugin" && value != "ts3db_sqlite3") exit 1
        }
        if (key == "dbsqlpath") {
            if (++seen[key] != 1) exit 1
            print "dbsqlpath=" sql
        } else {
            print
        }
    }
    END {
        if (seen["voice_ip"] != 1 || seen["query_ip"] != 1 ||
            seen["filetransfer_ip"] != 1 || seen["query_protocols"] != 1 ||
            seen["dbplugin"] != 1 || seen["dbsqlpath"] != 1) exit 1
    }
' server.ini > "$config"; then
    rm -f -- "$config"
    printf 'Unexpected TeamSpeak bind or database configuration\n' >&2
    exit 1
fi
export LD_LIBRARY_PATH="$package_dir${LD_LIBRARY_PATH:+:$LD_LIBRARY_PATH}"
exec "$package_dir/ts3server" "inifile=$config"
