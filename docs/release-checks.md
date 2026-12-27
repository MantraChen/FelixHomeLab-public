# HomeLab release checks

Run `sh scripts/verify-release.sh` from a Linux checkout. It uses Node,
Python and the existing Docker Compose parser. It runs the application and
deployment-mode tests and validates the five Compose manifests with fixture
settings. It does not read the production environment or start a container.
Set `KUMA_QUERY_RUNTIME` to the pinned Kuma runtime to include the
[EXAMBIA status query check](kuma-container.md#exambia-product-status).

The GitHub Actions workflow also builds a portal image tagged with the
checked-out commit and prints its image ID. The build remains on the runner.
Treat a workflow run as evidence for this source and image, and separately
verify container startup on the target host before a production change.

On X99, follow the individual [portal](portal-container.md),
[Portainer](portainer.md), [Kuma](kuma-container.md) and
[TeamSpeak](teamspeak-container.md) and [Feishu queries](feishu-ops.md) rollout procedures. Keep release
configuration, migrations and rollback records in the existing Git-based
process. Before each cutover, record the tested commit, image ID or digest,
configuration revision, operator and start time. Add final health and
rollback results and the verification time after acceptance. Keep runtime
credentials and data backups outside Git.

## Release a Compose image from a verified commit

For an existing Compose service with one running container, keep an operator-owned
JSON profile outside Git. Use absolute paths. The instance below illustrates a
portal profile. Supply the actual paths for the deployment.

```json
{
  "project": "felix-portal",
  "service": "portal",
  "portalService": "HomeLab",
  "manifest": "/path/to/compose.yaml",
  "metadataFile": "/path/to/ops-metadata.json",
  "healthURL": "http://127.0.0.1:3190/health"
}
```

If the service uses an environment file, set `envFile` to the existing
file path. For a service-specific acceptance check, set `acceptance` to an
argument array starting with an absolute local executable. It runs after
Compose readiness and must succeed before a receipt is recorded.

Build the candidate from the intended commit with the
`org.opencontainers.image.revision` OCI label. The current image needs the
same label so its Git revision can be recorded after a verified rollback.
Run from a checkout containing the candidate commit.

```sh
node scripts/compose-release.mjs check --profile "$PROFILE" --image "$CANDIDATE" --commit "$COMMIT"
node scripts/compose-release.mjs deploy --profile "$PROFILE" --image "$CANDIDATE" --commit "$COMMIT"
node scripts/compose-release.mjs rollback --profile "$PROFILE"
```

`check` compares the rendered Compose configuration before and after rewriting
the target's single literal image reference. `deploy` recreates only that
service using the verified local image. Compose health, the optional acceptance
check, and the recorder must pass before a release receipt is written.
If a deployment fails, the command restores the prior manifest and image.
`rollback` reuses the private journal next to the manifest and verifies the
restored deployment before recording it. A later deployment replaces this
one-generation rollback journal. Preserve any older release evidence separately.
Changes to volumes, databases, environment files and service configuration still
use the service-specific deployment and rollback procedure. If an interrupted
process left the lock directory, verify that no publisher is running before
removing the empty lock directory and invoking `rollback`.

## Record the verified release

After the service-specific cutover checks pass, run the recorder on X99 with
the approved Git commit, image ID and configuration revision. The example
uses the active portal container name and metadata path supplied by the
operator.

```sh
node scripts/record-release.mjs \
  --service HomeLab --container "$CONTAINER" --commit "$RELEASE_COMMIT" \
  --image "$APPROVED_IMAGE_ID" --config-revision "$CONFIG_REVISION" \
  --metadata-file "$PORTAL_DATA_DIR/ops-metadata.json"
```

The recorder requires the running container to match the approved local
image ID and have a passing Docker health check. For a service with an HTTP
health endpoint, pass `--health-url` pointing to that service. The recorder
requires HTTP 200 without a redirect, then confirms the same container is
still running. A configured Docker health check must pass in either mode.
If the container has no Docker health check, the HTTP URL must use an
explicit loopback IP and a TCP port published by that container on the same
address. Health endpoints for host-network containers require Docker health.
Service-specific functional checks still apply. TeamSpeak
requires its separate protocol checks before acceptance.

The metadata retains the latest 20 verified releases per service, including
the operating account and verification time. The portal continues to show
the latest accepted version and release time, and retains its existing backup
timestamp. Re-running verification for the same container start and release
does not create a duplicate. Record failed rollout attempts and rollback
results in the deployment log.

## Send an operations alert

Create a signed Feishu custom bot in the approved operations group. Store its
`webhook` and `signingSecret` in a JSON file outside Git with mode `0600`.
Set `FELIX_FEISHU_ALERT_CONFIG` to that file for the task runner. Keep existing
Kuma and 1Panel notification settings for their own alerts.

With that setting, a failed release receipt attempt sends one alert containing
the service, operation, time, impact and private portal link. The command
keeps the original failure exit status. For verified backup and restore jobs,
call the same notifier from the failure branch of the job. For example, a
failed EXAOS backup can generate this alert.

```sh
node scripts/notify-ops.mjs --service EXAOS --event backup --result failed
```

Use `--event restore` for recovery verification and send `--result recovered`
once a previously failed operation has actually passed. A successful notifier
exit means Feishu accepted the request. Verify failure and recovery on a phone
in the test group before enabling production delivery.

## X99 Docker and host alerts

The same signed Feishu bot can receive actual Docker and host failures. Install
metrics.mjs and scripts/{notify-ops,watch-x99-health}.mjs under
/usr/local/libexec/x99-host-alerts, keeping the scripts subdirectory. Install
infra/host-alerts/x99-host-alerts.{service,timer} in /etc/systemd/system, reload
systemd and enable x99-host-alerts.timer. The unit loads the same protected
/etc/x99-backup/feishu-alert.json credential as backup notifications. The
system unit keeps the local Docker socket; no container mount or new listener
is needed. The runner only lists containers and reads health state.

A sample runs each minute. Docker engine errors, stopped or unhealthy critical
containers, and at least two observed restarts in five minutes alert after two
consecutive bad samples. CPU or memory utilization at 90%, or root filesystem
at 90% used or 5 GiB available, alerts after five consecutive bad samples.
Recovery needs two good samples. CPU and memory recover at 85%; disk recovers
at 85% usage and at least 8 GiB available. The runner keeps one notification
per incident and retries unacknowledged deliveries. Messages contain service
names and fixed summaries. Container names and IDs, metrics and secrets stay
on X99.

Use node scripts/watch-x99-health.mjs --sample-only on X99 as an administrator
to read one sample without sending messages or writing incident state. Stop
the timer with systemctl disable --now x99-host-alerts.timer to roll back this
monitor. The backup notifier remains separate. Use the independent observer
for whole-host outages.

### Site checks, TLS, and Windows receipts

The same sampler reads the named production Kuma heartbeats and TLS metadata
via a read-only mount and sends fixed, redacted service/product/sync messages.
Unknown retry and maintenance heartbeat statuses do not close incidents.
Two failed/stale samples are required for a service alert. TLS renewal
reminders start at 14 days where Kuma has a current certificate record.
A missing monitor database is reported after three samples.

The 02:27 Beijing Windows receipt is due for alerting at 03:27. The sampler
checks the most recent due 02:17 production window, allowing 45 minutes for
the archive, checks archive size against its verification receipt, and requires
a .mirrored marker with the verified SHA-256. It sends separate warnings for
a missing X99 production archive and for a missing Windows acknowledgment.
An afternoon/manual backup does not hide a missing scheduled archive.

Install scripts/watch-x99-service-sources.mjs and scripts/record-release.mjs in
the sampler's scripts directory. Install infra/host-alerts/x99-record-release.sh
as /usr/local/sbin/x99-record-release, mode 0755. Use sudo x99-record-release
with the existing record-release flags for future releases. It shares the
signed alert configuration, deduplicates a release failure, and sends
recovery after a later successful health-verified receipt for the same
service. Delivery errors leave the existing release result intact.
