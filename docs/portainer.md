# X99 Portainer rollout

The candidate uses [Portainer CE 2.45.4 LTS](https://github.com/portainer/portainer/releases/tag/2.45.4)
with the image digest locked in `infra/portainer/compose.yaml`. CE is the
initial choice for one administrator. Granular roles and native activity
auditing are Business Edition decisions for a later multi-user rollout.

## Before starting

Complete the X99 backup and restore gates and verify the Tailscale SSH
recovery path. The container deliberately has write access to the local
Docker socket. Give access to the Portainer account only to Docker
administrators. The Compose file publishes only TCP 19443 on loopback.
The HTTP port and Edge Agent tunnel are outside this installation.

Create a separate Cloudflare Access app restricted to the authorized
administrator identities for `docker.homelab.example.com`. Set its audience
using `scripts/set-access.py --docker-aud` along with the existing team and
management values. The portal release providing `/internal/docker-access`
must be live before this vhost goes live. The gate denies missing or reused
audiences. Configure the proxied DNS record and include the host in the
existing HomeLab web tunnel's Origin Rule after verifying the tunnel mapping.

## Private installation and validation

From the merged HomeLab checkout, record the running container identities and
mounts to a private directory. The inventory helper reads only the fields
needed for comparison.

```sh
sudo sh scripts/portainer-inventory.sh
```

Provision a root-owned directory readable by the Portainer container with
`server.pem` and `server-key.pem`. Issue a server certificate with SAN
`DNS:portainer.x99.internal`; optionally include `DNS:localhost` for SSH
recovery. Use mode 0600 for the private key. Use a local signing CA or a
self-signed certificate and keep the corresponding trust certificate
available for OpenResty. Keep the key and certificates outside Git, and
set `PORTAINER_TLS_DIR` in the protected Compose environment file.

```sh
sudo docker compose --env-file /path/to/portainer.env \
  -f infra/portainer/compose.yaml config --quiet
sudo docker compose --env-file /path/to/portainer.env \
  -f infra/portainer/compose.yaml pull
sudo docker compose --env-file /path/to/portainer.env \
  -f infra/portainer/compose.yaml up -d
```

Initialize the Portainer administrator over the verified SSH/Tailscale
connection to loopback. Verify the server certificate before entering the
setup token and administrator password. Read the one-time `setup_token` in
the container startup logs from your own administrative terminal:

```sh
sudo docker compose --env-file /path/to/portainer.env \
  -f infra/portainer/compose.yaml logs portainer
```

Enter that token in Portainer's initial setup screen. Keep the setup token
out of shared logs and screenshots. Save the administrator credentials in
the authorized password manager. After restarting Portainer, sign in again
to confirm that the dedicated volume preserved the administrator account.
Publish the management vhost once this check passes.

In 1Panel create `docker.homelab.example.com` as an HTTPS reverse proxy with
the matching Cloudflare origin certificate. Place the Portainer upstream's
trust certificate at `/www/sites/docker.homelab.example.com/ssl/portainer-upstream.pem`
inside OpenResty. Install the two snippets from `infra/portainer` in the
HTTPS server block, preserving the other websites. Validate the OpenResty
configuration before reload. Verify the Access login at the edge, the
401 from the origin without a valid JWT, the distinct Portainer login,
and the WebSocket connection after authentication. Keep private data
out of screenshots and logs used for acceptance.

## Configuration ownership

- 1Panel owns its OpenResty, PostgreSQL and Redis applications and the
  infrastructure website and certificate settings.
- The existing Git-tracked Compose release process owns Blog, EXAMBIA and
  migrated business stacks. Portainer provides inventory, status and logs.
- Validate management first with a disposable Stack and its own network and
  no production mounts. A future stack managed by Portainer should use its
  Git deployment mode and have one release entry. An existing external
  Stack has limited control in Portainer. Keep its original deployment path
  until that Stack has a separately verified takeover and rollback.

Re-run the inventory and compare the original container IDs and data mounts.
Confirm Blog and EXAMBIA health, PostgreSQL and Redis availability, and
OpenResty routing. The only new management workload should be Portainer.
Back up its data volume after verification. Portainer's configuration
backup is separate from the backups of the applications it manages.

To roll back the management introduction, disable the Portainer vhost and
stop this Compose project. Retain its data volume and the pre-change
configuration until the agreed recovery window ends.
