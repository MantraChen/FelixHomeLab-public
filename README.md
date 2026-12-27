# Felix HomeLab

Open-source HomeLab operations stack for TeamSpeak 3, service monitoring,
observability, encrypted backups and the public/private portal on a Linux host
(referenced as `x99` in service units and dashboards). Public pages expose
selected read-only information.

## Addresses (example domains)

All domains below use RFC 2606 example hostnames. Replace them with your own
domain and configure runtime overrides via environment variables (see
[`.env.example`](.env.example)).

- `homelab.example.com`: private operations portal, host metrics and voice connection (`PORTAL_HOST`).
- `ts.homelab.example.com`: TS3 voice; requires a SakuraFrp UDP tunnel and DNS SRV (`TS_ADDRESS`).
- `status.homelab.example.com`: public service availability, incidents and maintenance (`STATUS_HOST`).
- `panel.homelab.example.com`: existing 1Panel, behind Access and its own login.
- `monitor.homelab.example.com`: private Grafana (`HOMELAB_MONITOR_HOST`), behind Access and its own login.
- `kuma.homelab.example.com`: Uptime Kuma administration, behind Access and its own login.
- `docker.homelab.example.com`: Portainer administration, behind its own Access app and login.

CPU, memory, root disk usage and physical-interface throughput require an
Access token for the portal at the apex.
Traffic is NIC traffic, including LAN transfers; it is not tunnel billable usage.
Resource history retains seven days. Missing data is never reported as healthy.
The private portal includes CPU, memory, disk and bidirectional throughput charts,
with 1-hour, 6-hour, 24-hour and 7-day ranges. Hover or use the left/right arrow
keys on a focused chart to inspect samples. Collection gaps remain blank;
historical points are aggregated into bounded time buckets and cached briefly.
The TS3 local query probe reports local service availability, not end-to-end
voice connectivity from every region. Monitor public endpoints separately.

## Configuration

Copy `.env.example` to a private environment file outside Git (mode `0600`) and
fill in your deployment values:

- `PORTAL_HOST`, `STATUS_HOST`, `TS_ADDRESS`: portal, public status and TS3 hostnames.
- `NETWORK_INTERFACE`: physical NIC sampled from `/proc/net/dev` (default `eth0`).
- `DATA_DIR`, `HOMELAB_ROOT`, `OPS_METADATA_FILE`: private data and deployment paths outside the checkout.
- `CF_ACCESS_TEAM`, `CF_ACCESS_AUD`, `CF_PORTAL_ACCESS_AUD`, `CF_DOCKER_ACCESS_AUD`: Cloudflare Access verification settings.
- `HOMELAB_PORTAL_URL`, `HOMELAB_MONITOR_HOST`, `RUNBOOK_BASE_URL`: links embedded in operational alert cards.

## Change workflow

1. Create `feat/...` or `fix/...` from current main.
2. Implement and run `npm test`, syntax checks and relevant service checks.
   For release candidates, run the [combined Linux verification](docs/release-checks.md).
3. Push and open a pull request. Merge after checks pass.
4. Deploy only the merged commit, verify health, then delete the merged branch.

No automatic upstream updates: bump pinned versions/hashes through a PR.
Never commit state, databases, certificates, tokens, administrator passwords or
TS3 privilege keys.

## Native deployment

Requires Linux x86_64, Python 3.12+, Git and a lingering systemd user session.
`scripts/install.py` downloads the checksum-pinned patched Node runtime, installs
without root or Docker and binds all services to localhost. Existing sites and
ports 80/443 are not modified.

Install from a merged checkout (default `HOMELAB_ROOT=/opt/homelab` or
`$HOME/deploy/homelab`):

```sh
export HOMELAB_ROOT=/opt/homelab
export NETWORK_INTERFACE=eth0
export TS_ADDRESS=ts.homelab.example.com
python3 scripts/install.py
systemctl --user status felix-ts3 felix-kuma felix-portal
```

Private data: `$HOMELAB_ROOT/shared/`.
TS3 initial privilege key and query credentials: `shared/ts3/startup.log`.
After claiming the initial administrator privilege key, run
`python3 scripts/setup-teamspeak.py` to replace the built-in server name and
welcome message with Felix HomeLab branding. This uses local ServerQuery, needs
no restart and leaves customized names, permissions and passwords intact.

For local administration, forward the loopback ports from your own terminal:

```sh
ssh -N -L 13001:127.0.0.1:3001 -L 13190:127.0.0.1:3190 <homelab-host>
```

Open `http://localhost:13001` for Kuma and `http://localhost:13190/status` for
the public page preview. Create a Kuma administrator, monitors and a published
status page with slug `felix`. Publicly selected groups supply the portal.
No notification provider is enabled automatically.

`scripts/setup-monitoring.mjs` can initialize a new local instance with five
checks, including [the EXAMBIA product status check](docs/kuma-container.md#exambia-product-status),
and a published `felix` page. It stores generated credentials outside
the repository. It never overrides another administrator's existing password.
See [manual Cloudflare setup](docs/cloudflare.md) for TLS, DNS, origin port and
Access applications. The public status site lists only Kuma's published
monitors and public incident and maintenance text.

The private portal optionally reads a local JSON file from
`OPS_METADATA_FILE`. Add this path to the portal's service environment and
use the [release recorder](docs/release-checks.md#record-the-verified-release)
after verifying a rollout. The portal also reads existing records such as
`{"Blog":{"version":"<commit>","deployedAt":"2026-01-01T00:00:00Z","backupAt":"2026-01-01T01:00:00Z"}}`.
The supported names are Blog, EXAMBIA, EXAOS, HomeLab and TeamSpeak.
Entries with missing fields display those fields as unrecorded. Keep the
metadata file on the host outside Git.

Create the reverse-proxy websites through 1Panel, following [the site inventory](docs/1panel.md). Main and status domains point to localhost:3190.
Use a TLS certificate covering this zone. TS3 voice uses UDP 9987, optional file
transfer uses TCP 30033; ServerQuery 10011 stays private on loopback.

TS3 3.13.9 is checksum-verified against the official server manifest; installation
accepts its server license as needed to run the requested service. Uptime Kuma
2.5.9 is pinned to its release source commit and prebuilt frontend digest, with
the reviewed production security lock in `patches/kuma`. See
[security maintenance](docs/security-patches.md) for validation and host activation.

Dedicated HomeLab tunnels are defined as templates in `infra/web.json` and
`infra/voice.json` and parameterized via `SAKURA_NODE_ID`, `SAKURA_NODE_NAME`,
`SAKURA_NODE_HOST`, `SAKURA_CONFIG` and `SAKURA_SERVICE`. Existing non-HomeLab
tunnels stay on their original nodes.
