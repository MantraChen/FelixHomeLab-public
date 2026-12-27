# X99 Kuma container migration

Preserve Uptime Kuma 2.5.9, the patched dependency lock and the current
Node 24.22.2 runtime. The build context is generated from the verified upstream
checkout, cached frontend archive and this repository's patched package files.
Production SQLite data, notification configuration and uploads remain
outside the image.

On X99, prepare a new build directory from a merged checkout.

```sh
python3 scripts/prepare-kuma-container.py \
  --runtime "$HOMELAB_ROOT/runtime" --output /path/to/new-kuma-build
sudo docker build -f /path/to/new-kuma-build/Containerfile \
  -t felix-kuma:2.5.9-patched-RELEASE /path/to/new-kuma-build
```

Replace `RELEASE` with the approved source revision. Record the image ID,
source revision and dependency lock. Keep the tested image locally.

The manifest uses host networking because two current probes depend on the
host's loopback addresses. Kuma itself continues to listen on 127.0.0.1.
There are no published Docker ports and no Docker socket mount. The initial
cutover covers the current HTTP and TCP checks. Review dependencies and
permissions before enabling other monitor types.

## Isolated validation

Use the verified restoration path and complete off-host backups before
production changes. For a rehearsal, make a new private copy of the live
SQLite database. The `--isolated` option pauses copied monitors, removes
copied notification settings and verifies the result.

```sh
python3 scripts/kuma-snapshot.py --source "$HOMELAB_ROOT/shared/kuma/kuma.db" \
  --output /path/to/new-kuma-test-data --isolated
```

Set `KUMA_IMAGE` to the tested local tag and `KUMA_UID` and `KUMA_GID`
to the owner of the snapshot. Set `KUMA_PORT` to an unused loopback
port and `KUMA_DATA_DIR` to the isolated directory. Keep the environment
file outside Git. Start the candidate under the distinct project name
`felix-kuma-test` and verify the homepage, credentials and
`/api/status-page/felix`. Exercise a loopback fixture or a separately approved
monitor before destroying the candidate. Keep notification delivery disabled
for the isolated run.

```sh
sudo docker compose --env-file /path/to/kuma-test.env \
  -p felix-kuma-test -f infra/kuma/compose.yaml up -d --wait
```

Stop the test project. Rehearsal data contains a copy of real users and
history. Keep it private and remove it when the rehearsal is complete.

## Production cutover and rollback

In the approved maintenance window, take a final non-isolated snapshot
with `scripts/kuma-snapshot.py` and preserve the existing uploads and
configuration in the backup. Stop the native `felix-kuma` user service.
Confirm port 3001 is free before starting the container. Use the original
persistent data directory and UID/GID and set `KUMA_PORT=3001` in the
production environment file.

Verify all four checks, existing history, existing Kuma login and the
HomeLab status JSON. Verify the public and management paths independently.
Once accepted, disable the native unit and record `container` in
`$HOMELAB_ROOT/shared/kuma-deployment`. The HomeLab installer
uses this marker to avoid starting the old unit or modifying its build.

On failure, stop the container and confirm the loopback listener is free.
Restore the marker to `native`, then enable and start the previous native
unit with the same persistent data. Apply a database restore only for an
explicit data recovery. Verify reachability and record the result.

## EXAMBIA product status

After validating the existing four checks and their retained history, add
`EXAMBIA 服务状态` as a new **HTTP(s) - JSON Query** monitor. Use the URL,
JSONata expression, operator, expected value and redirect limit from
[`exambia-status.mjs`](../infra/kuma/exambia-status.mjs). Set the interval to
60 seconds, the retry interval to 30 seconds and one retry. Keep the current
`EXAMBIA 网站` check and its history. First-run provisioning already includes
both checks.

The product status endpoint documents separate server, database and bot
states. Verify that the JSON check requires a fresh response and marks HTTP
200 with a degraded component as unavailable. Once verified, add the new
check to the existing `felix` status group with its monitor URL hidden.
Keep `status.app.example.com` as the component-level product page.

To check the exact query offline, set `KUMA_QUERY_RUNTIME` to the directory
containing the pinned Kuma runtime dependencies and run
`node --test tests/exambia-status-query.test.mjs`. The fixture checks the
healthy response and rejects stale, future, partial and degraded data.
