#!/bin/sh
# Validate a HomeLab checkout without production credentials or a Docker daemon.
set -eu
cd "$(dirname "$0")/.."

node --test tests/*.test.mjs
python3 -m unittest discover -s tests -p 'test*.py'
sh -n infra/teamspeak/start.sh
sh -n scripts/portainer-inventory.sh

umask 077
scratch=$(mktemp -d)
trap 'rm -f -- "$scratch/access.env"; rmdir -- "$scratch"' EXIT
: > "$scratch/access.env"
uid=$(id -u)
gid=$(id -g)

PORTAL_IMAGE=felix-portal:verify PORTAL_UID=$uid PORTAL_GID=$gid \
  PORTAL_BIND_PORT=13190 PORTAL_ACCESS_ENV="$scratch/access.env" PORTAL_DATA_DIR="$scratch" \
  docker compose -f infra/portal/compose.yaml config --quiet
PORTAINER_TLS_DIR="$scratch" docker compose -f infra/portainer/compose.yaml config --quiet
KUMA_IMAGE=felix-kuma:verify KUMA_UID=$uid KUMA_GID=$gid KUMA_PORT=13001 KUMA_DATA_DIR="$scratch" \
  docker compose -f infra/kuma/compose.yaml config --quiet
TS3_UID=$uid TS3_GID=$gid TS3_DATA_DIR="$scratch" \
  docker compose -f infra/teamspeak/compose.yaml config --quiet
FEISHU_OPS_IMAGE=felix-feishu-ops:verify FEISHU_OPS_ENV="$scratch/access.env" \
  docker compose -f infra/feishu/compose.yaml config --quiet
X99_METRICS_DIR="$scratch" X99_GRAFANA_ADMIN_FILE="$scratch/access.env" \
  X99_GRAFANA_URL=https://monitor.homelab.example.com/ \
  docker compose -f infra/grafana/compose.yaml config --quiet

printf 'HomeLab tests and six Compose manifests passed verification.\n'
