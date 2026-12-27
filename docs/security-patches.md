# x99 security maintenance, 2026-11-11

All source changes follow branch → PR → merge → merged-commit deployment.
Credentials and all audit/activation plans remain outside this checkout.

## Pinned runtime and Kuma profile

`versions.json` pins official Node 24.22.2 with its SHA256. This includes the
October security fixes; the November 11 security release was still only an
advance announcement when this patch was prepared. Recheck it after release.

Kuma stays on official 2.5.9 source commit `df601c5`. Its reviewed dependency
profile is `patches/kuma/{package.json,package-lock.json}`. It updates the
affected direct/transitive dependencies without downgrading SQLite or replacing
redbean's database layer. The runtime directory is separate from the unpatched
installation. The installer uses the pinned Node binary and a canonical lock
digest marker, so a future deployment cannot silently restore vulnerable pins.

Upstream's 14-day package delay is overridden for the integrity-pinned security
lock installation only. No global npm setting is changed. Do not replace this
profile with a rolling `npm audit fix --force`.

Run `node scripts/check-kuma-security.mjs /absolute/kuma/runtime` for API
compatibility checks. It creates only temporary local data; mail uses the
in-memory JSON transport, and no notifications or email are delivered.

Before activation, back up the Kuma SQLite database with SQLite's online backup
API and check a separate loopback instance with a cloned DB. Validate login and
monitor creation separately in an empty test database, preserving real users,
monitor IDs, settings and historical data in production.

## Host activation

`scripts/apply-host-security.py --plan /private/plan.json` is a root-only helper
for the prepared x99 plan. It installs verified Node under `/opt/nodejs`, changes
the host Node symlinks, migrates EXAMBIA's Supervisor command from the old
version-specific Node path, restarts NBCALC, and activates the separately
validated/merged blog dependency build. Blog configuration, content databases,
uploads and passwords are preserved. Changed source/assets and databases have
private rollback copies under `/var/backups/felix-security-*`.

The helper enables IPv4 and IPv6 UFW input filtering. It keeps loopback and
outbound traffic, allows SSH and management/web TCP ports from the trusted
configured private management LAN CIDR (for example, 192.168.100.0/24), and rejects unsolicited traffic from elsewhere.
Sakura's outbound tunnels continue to reach loopback backends. LAN access to
1Panel intentionally still uses its own authentication rather than Access;
this trusted-LAN exception is not a claim of complete network isolation.

A root-owned systemd timer disables the firewall after five minutes unless a
new SSH connection creates the user-owned private `firewall-confirmed` file.
The timer never executes a writable deployment script. Preserve the existing
SSH session until fresh SSH and public management-domain checks succeed.

Separate service Unix users are an architectural migration, not solved by this
dependency patch. They remain a tracked isolation limitation; do not describe
same-user 0600 permissions as service-to-service isolation.
