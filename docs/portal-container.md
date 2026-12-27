# X99 HomeLab portal container

The portal and public status run as one Node 24.22.2 service. The image
contains the application code only. Keep the existing metrics database,
Access settings and optional release metadata outside the built image.

## Build and rehearse

From the approved HomeLab checkout, build with the pinned base image and
tag the result with the approved repository revision.

```sh
sudo docker build -f infra/portal/Containerfile -t felix-portal:RELEASE .
```

Set `PORTAL_IMAGE` to the tested local tag, `PORTAL_UID` and `PORTAL_GID`
to the current non-root data owner, and `PORTAL_ACCESS_ENV` to the existing
private Access environment file. Ensure it contains the correct portal,
management and Docker audiences for the routes being deployed. Verify
the Cloudflare Access policies before enabling the public reverse proxy paths.

Set `PORTAL_DATA_DIR` to an isolated SQLite copy for rehearsal. Prepare it
using SQLite's online backup API. Keep copied metrics and Access configuration
private. Set `PORTAL_BIND_PORT` to an unused loopback port and use a distinct
Compose project name. Retain the existing Kuma upstream on X99 loopback.

```sh
sudo docker compose --env-file /path/to/portal-test.env \
  -p felix-portal-test -f infra/portal/compose.yaml up -d --wait
```

Verify the public status hostname returns service checks and notices,
and receives 404 for the private API. Verify the private hostname rejects
unauthenticated requests and shows current metrics, backup metadata and
history for an approved Access identity. Stop the test project after use.

## Host metrics

The CPU and memory inputs are individual read-only mounts of the host's
`/proc/stat` and `/proc/meminfo`. Host network mode preserves the loopback
connection to Kuma and exposes the host counters for the configured
physical network interface. The portal binds only to the host loopback.

The root disk gauge comes from the existing data volume. Confirm the portal
data and host root are on the same filesystem before enabling the gauge.

```sh
test "$(stat -c %d /)" = "$(stat -c %d "$PORTAL_DATA_DIR")"
```

On X99 both currently use the root filesystem. Compare the candidate's
reported filesystem size and memory capacity against the host. Check a
historical chart, two consecutive CPU samples, and network input/output.
If the data directory moves to another filesystem, review the disk source
before deployment. Store verified release metadata in `ops-metadata.json`
inside the data volume.

## Cutover and rollback

In the maintenance window, take a final verified metrics snapshot. Stop the
native portal and confirm 3190 is free. Start the production Compose project
on 3190 with the original data directory. Use the existing 1Panel origin
and separate public and private hostnames. Verify the status view, portal
Access, panel and monitor Access, and any configured Portainer access.

After acceptance, disable the native portal unit and put `container` in
`$HOMELAB_ROOT/shared/portal-deployment`. The HomeLab installer
will then skip that unit. Updating Access settings in container mode requires
recreating the portal container so it picks up the new environment.

On failure, stop the container, restore the deployment marker to
`native`, and start the old native unit against the same data directory.
Restore data only if the rollback also requires recovery of data changes.


## Refresh the Access audiences

Use the current checkout's `scripts/set-access.py` when updating Access after
the portal container cutover. To apply the update in the same maintenance
window, add `--apply-container` to the existing audience arguments. On X99
this uses the saved `compose-portal/compose.yaml` under the deployment
directory. It verifies that the Compose project already has a running portal,
recreates that service with the existing local image, and checks Docker
health. If recreation fails, the helper restores the Access settings of the
original running container and recreates the portal with them. Without the
flag, container mode stages the settings for the next approved recreation.

After the update, check that the original administrator can reach the private
portal and that anonymous requests remain rejected. For a new Docker audience,
verify the separate Access application and its origin gate before publishing
the Portainer route.
