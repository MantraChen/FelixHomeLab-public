# Felix HomeLab

**English** | [简体中文](README.zh-CN.md)

A self-hosted Linux HomeLab operations stack designed around strict public/private isolation, lightweight observability, and verifiable disaster recovery.

It pairs a zero-dependency Node.js status & operations portal with origin-side Cloudflare Access JWT verification, Uptime Kuma, Prometheus + Grafana, TeamSpeak 3, off-host heartbeat alerting, and GPG-encrypted backups with isolated cold-restore drills.

> **Sanitized reference stack:** All domains, paths, and tunnel settings use RFC 2606 example domains (`*.example.com`) and environment-driven defaults. The `x99` prefix in service units and dashboards is a reference host alias.

---

## Highlights

- **Strict Public / Private Boundary** (`server.mjs`, `access.mjs`, `metrics.mjs`, `history.mjs`)
  - Built on Node.js 24 (`>=24.22.1 <25`) with **zero runtime npm dependencies**, using built-in `node:sqlite` for 7-day resource history (`1h`, `6h`, `24h`, `7d`) and keyboard-accessible charts that preserve sampling gaps.
  - The public status host exposes only published Uptime Kuma availability, incidents, and maintenance notices—never host metrics, internal ports, or release metadata.
  - The private operations portal and origin `auth_request` endpoints fail closed unless verified against distinct Cloudflare Access JWT audiences (`CF_PORTAL_ACCESS_AUD`, `CF_ACCESS_AUD`, `CF_DOCKER_ACCESS_AUD`).
- **Native or Containerized Deployment**
  - Every backend binds exclusively to `127.0.0.1`, exposed through OpenResty / 1Panel and optional SakuraFrp TCP/UDP tunnels (`infra/web.json`, `infra/voice.json`).
  - Start natively with rootless, lingering user `systemd` units (`scripts/install.py`), or migrate service-by-service to Docker Compose (`infra/portal`, `infra/kuma`, `infra/teamspeak`, `infra/portainer`, `infra/grafana`, `infra/feishu`).
- **Observability & Off-Host Alerting**
  - Prometheus + Grafana dashboards (`infra/grafana`), host/container/storage watchers (`scripts/watch-x99-health.mjs`, `infra/ops-guard`), and signed Feishu alert cards with deep links (`scripts/notify-ops.mjs`).
  - Independent Cloudflare Worker heartbeat relay and static incident runbooks (`infra/healthchecks-feishu`), remaining reachable even when the HomeLab host is completely offline.
- **Encrypted Backups & Cold-Restore Drills** (`infra/backup`)
  - GPG-encrypted archives for SQLite, PostgreSQL, and service configs, each paired with a SHA-256 verification receipt.
  - Windows off-site sync with CNG OAEP-wrapped recovery keys and network-isolated cold-restore verification.
- **Pinned Versions & Reproducible Checks**
  - Node.js (`24.22.2`), TeamSpeak 3 (`3.13.9`), and Uptime Kuma (`2.5.9` + audited dependency lock in `patches/kuma`) are SHA-256 pinned in [`versions.json`](versions.json).
  - `sh scripts/verify-release.sh` runs offline verification across Node tests, Python `unittest`, shell syntax checks, and all 6 Docker Compose manifests.

---

## Architecture

```mermaid
flowchart LR
    Users["Public Visitors / TS3 Clients"] --> CF["Cloudflare Edge & Access"]
    Ops["Operators"] --> CF

    CF -->|"HTTPS via Tunnel / Origin Rule"| Proxy["OpenResty / 1Panel (443)"]
    Users -->|"UDP 9987 (DNS SRV)"| TS3["TeamSpeak 3 (127.0.0.1:9987)"]

    Proxy -->|"status.* (Public)"| Portal["Portal & Status App (:3190)"]
    Proxy -->|"apex & auth_request (Access JWT)"| Portal
    Proxy -->|"kuma.* (Access + Origin JWT)"| Kuma["Uptime Kuma (:3001)"]
    Proxy -->|"monitor.* (Access + OAuth)"| Grafana["Grafana (:13000) & Prometheus"]
    Proxy -->|"docker.* (Dedicated Access)"| Portainer["Portainer (HTTPS :19443)"]
    Proxy -->|"panel.* (Access + Origin JWT)"| Panel["1Panel (:1337)"]

    Portal --> Kuma
    Watchers["Host, Container & Storage Watchers"] -->|"Metrics & Annotations"| Grafana
    Watchers -->|"Signed Cards"| Feishu["Feishu Ops Bot & Alerts"]
    Watchers -->|"Heartbeat Ping"| Worker["Healthchecks & CF Worker Runbooks"]
    Worker -->|"Host Offline Alert"| Feishu
    Backup["GPG Backup Pipeline"] -->|"SHA-256 Verified Pull"| Offsite["Off-Site Archive & Cold Restore"]
```

---

## Entrypoints & Access Model

Replace `homelab.example.com` with your own domain and override runtime hosts via environment variables:

| Example Hostname | Purpose | Access Control | Loopback Upstream | Env Override |
| --- | --- | --- | --- | --- |
| `status.homelab.example.com` | Public availability, incidents & maintenance | Public (read-only) | `http://127.0.0.1:3190` | `STATUS_HOST` |
| `homelab.example.com` | Private ops portal, host metrics & release records | Cloudflare Access (Portal AUD) | `http://127.0.0.1:3190` | `PORTAL_HOST` |
| `monitor.homelab.example.com` | Private Grafana dashboards | Cloudflare Access + OAuth | `http://127.0.0.1:13000` | `HOMELAB_MONITOR_HOST` |
| `kuma.homelab.example.com` | Uptime Kuma administration | Cloudflare Access + Origin JWT | `http://127.0.0.1:3001` | `KUMA_ORIGIN` |
| `panel.homelab.example.com` | 1Panel management UI | Cloudflare Access + Origin JWT | `http://127.0.0.1:1337` | — |
| `docker.homelab.example.com` | Portainer administration | Dedicated Access App + OIDC | `https://127.0.0.1:19443` | `PORTAINER_TRUSTED_ORIGIN` |
| `ts.homelab.example.com` | TeamSpeak 3 voice server | UDP 9987 (DNS-only + SRV) | `UDP 127.0.0.1:9987` | `TS_ADDRESS` |

---

## Quick Start

### Prerequisites

- **Local development & verification**: Node.js `>=24.22.1 <25`, Python `3.12+` (Docker Compose v2 optional, required for manifest validation)
- **Host deployment**: Linux `x86_64`, Git, and either a lingering user `systemd` session (native mode) or Docker Engine + Compose v2 (container mode)

### 1. Verify Locally

```sh
# Node.js unit & integration tests
npm test

# Python tests
python3 -m unittest discover -s tests -p 'test*.py' -v

# Full offline check (Node + Python + shell syntax + 6 Compose manifests)
sh scripts/verify-release.sh
```

### 2. Configure Environment

Copy [`.env.example`](.env.example) to a private file outside Git (`chmod 600`) and fill in your environment:

| Variable | Description |
| --- | --- |
| `PORTAL_HOST`, `STATUS_HOST`, `TS_ADDRESS` | Private portal, public status, and TS3 hostnames |
| `NETWORK_INTERFACE` | Physical NIC sampled from `/proc/net/dev` (default: `eth0`) |
| `DATA_DIR`, `HOMELAB_ROOT`, `OPS_METADATA_FILE` | Runtime data and deployment directories outside the checkout |
| `CF_ACCESS_TEAM`, `CF_ACCESS_AUD`, `CF_PORTAL_ACCESS_AUD`, `CF_DOCKER_ACCESS_AUD` | Cloudflare Access team domain and per-application audiences |
| `HOMELAB_PORTAL_URL`, `HOMELAB_MONITOR_HOST`, `RUNBOOK_BASE_URL` | Links embedded in Feishu alert cards and off-host runbooks |
| `SAKURA_NODE_ID`, `SAKURA_NODE_NAME`, `SAKURA_NODE_HOST` | Optional SakuraFrp tunnel parameters (`infra/web.json`, `infra/voice.json`) |

### 3. Deploy

**Option A — Native user `systemd` (rootless, loopback-only):**

```sh
export HOMELAB_ROOT=/opt/homelab
export NETWORK_INTERFACE=eth0
export TS_ADDRESS=ts.homelab.example.com
python3 scripts/install.py
systemctl --user status felix-ts3 felix-kuma felix-portal
```

Forward ports over SSH to initialize and preview before exposing anything through your reverse proxy:

```sh
ssh -N -L 13001:127.0.0.1:3001 -L 13190:127.0.0.1:3190 <homelab-host>
```

- Open `http://localhost:13001` to initialize Uptime Kuma and publish a status page with slug `felix` (or bootstrap monitors via `scripts/setup-monitoring.mjs`).
- Open `http://localhost:13190/status` to preview the public status page.
- Read the initial TS3 privilege key from `$HOMELAB_ROOT/shared/ts3/startup.log`, then optionally apply server branding with `python3 scripts/setup-teamspeak.py`.

**Option B — Docker Compose:**

Each service ships with its own Compose manifest and migration guide under `infra/` and `docs/`—see [`docs/portal-container.md`](docs/portal-container.md), [`docs/kuma-container.md`](docs/kuma-container.md), [`docs/teamspeak-container.md`](docs/teamspeak-container.md), [`docs/grafana.md`](docs/grafana.md), and [`docs/portainer.md`](docs/portainer.md).

---

## Repository Layout

| Path | Description |
| --- | --- |
| `server.mjs`, `access.mjs`, `metrics.mjs`, `history.mjs`, `status.mjs` | Zero-dependency Node.js portal, Cloudflare Access JWT verifier, host metrics sampler, SQLite history store, and Kuma status adapter |
| `public/` | Static assets for the private operations portal (`index.html`, `app.js`, `charts.mjs`) and public status page (`status.html`, `status.js`) |
| `scripts/` | Host installer, Compose release recorder, health/service watchers, Feishu notifier, SakuraFrp templates, and `verify-release.sh` |
| `infra/portal`, `kuma`, `teamspeak`, `portainer`, `grafana`, `feishu` | Docker Compose manifests, Containerfiles, and OpenResty reverse-proxy snippets |
| `infra/healthchecks-feishu/` | Cloudflare Worker heartbeat relay and static off-host incident runbooks |
| `infra/backup/` | GPG-encrypted backup pipeline, Windows off-site receiver, and isolated cold-restore harness |
| `infra/ops-guard/` | Disk/SMART/kernel anomaly guard and scheduled off-site archive verification drill |
| `infra/external-monitor/` | External read-only ingress probe configs and systemd timer |
| `patches/kuma/` | Audited production dependency lock for Uptime Kuma |
| `docs/` | Deployment runbooks, security maintenance notes, and acceptance checklists |
| `tests/` | Node (`node:test`) and Python (`unittest`) test suites |

---

## Documentation

| Guide | Topic |
| --- | --- |
| [`docs/cloudflare.md`](docs/cloudflare.md) | Origin TLS CSR, DNS/SRV records, Origin Rules, and Cloudflare Access apps |
| [`docs/1panel.md`](docs/1panel.md) | 1Panel / OpenResty reverse-proxy site inventory and header forwarding |
| [`docs/portal-container.md`](docs/portal-container.md) | Containerized portal deployment and Access config updates |
| [`docs/kuma-container.md`](docs/kuma-container.md) | Containerized Uptime Kuma deployment and JSONata status checks |
| [`docs/teamspeak-container.md`](docs/teamspeak-container.md) | Containerized TeamSpeak 3 migration and snapshot backups |
| [`docs/grafana.md`](docs/grafana.md) | Prometheus + Grafana observability, OAuth proxy, and Cloudflare Worker heartbeat |
| [`docs/portainer.md`](docs/portainer.md) | Hardened Portainer deployment behind dedicated Cloudflare Access + OIDC |
| [`docs/feishu-ops.md`](docs/feishu-ops.md) | Interactive Feishu operations query bot |
| [`docs/security-patches.md`](docs/security-patches.md) | Pinned runtime security patches, UFW management LAN rules, and validation |
| [`docs/release-checks.md`](docs/release-checks.md) | Combined Linux release verification and verified release receipts |
| [`docs/x99-domain-acceptance.md`](docs/x99-domain-acceptance.md) | Multi-domain acceptance checklist and external read-only observer |
| [`infra/backup/README.md`](infra/backup/README.md) | Encrypted backup architecture, Windows receiver, and cold-restore drills |
| [`infra/ops-guard/README.md`](infra/ops-guard/README.md) | Disk/SMART/kernel guard and scheduled archive verification |

---

## Security & Change Discipline

- **No secrets in Git**: Never commit `.env` files, databases, private keys, webhook URLs, signing secrets, or TS3 privilege keys. Keep runtime state outside the checkout with `0600` permissions.
- **Fail-closed origin auth**: Origin endpoints reject missing, expired, or mismatched-audience Cloudflare Access JWTs and never share a single audience across unrelated management apps.
- **Minimal public surface**: Public status endpoints expose only aggregate availability and public notices—never host metrics, internal ports, release records, or upstream errors.
- **Verified releases only**: Make changes on `feat/...` or `fix/...` branches, run `sh scripts/verify-release.sh`, bump pinned checksums explicitly in [`versions.json`](versions.json), and deploy only merged, verified commits.

---

## License

Licensed under the [MIT License](LICENSE).
