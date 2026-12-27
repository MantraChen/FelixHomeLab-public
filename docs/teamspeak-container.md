# X99 TeamSpeak container migration

The candidate pins the official TeamSpeak 3.13.9 amd64 image. It runs
under the existing non-root data owner and reuses the original TeamSpeak
directory. The entry point reads the native `server.ini` and substitutes
the image's SQL path in a private temporary copy. The database, server
identity, access settings, license marker and stored files remain in the
persistent directory. It leaves the original INI and runtime in place
for rollback.

The current Sakura voice mapping sends UDP to 127.0.0.1:9987 on X99.
The container uses host networking and requires all three service bindings
to stay on 127.0.0.1. Keep the SRV and voice tunnel mapping. Query TCP
10011 and file transfer TCP 30033 remain private unless separately
authorized for exposure.

## Rehearsal

Set `TS3_UID` and `TS3_GID` to the data owner and keep the environment
file outside Git. Use a disposable TeamSpeak data directory initialized
with a separate test identity and ports. Supply `TS3_DATA_DIR` pointing to
that directory and use a different Compose project name. The app INI sets
loopback addresses for voice, query and file transfer. On X99, TeamSpeak
accounting rejects a second unlicensed process. Run the rehearsal on a
separate test host or in an approved window with the native unit stopped.

```sh
sudo docker compose --env-file /path/to/teamspeak-test.env \
  -p felix-teamspeak-test -f infra/teamspeak/compose.yaml config --quiet
sudo docker compose --env-file /path/to/teamspeak-test.env \
  -p felix-teamspeak-test -f infra/teamspeak/compose.yaml up -d
```

From X99, verify the UDP listener, raw ServerQuery banner and file
transfer TCP connection on the test ports. Exercise two-way audio and
a file upload/download from test clients with access to those endpoints.
Shut down the test project and remove its disposable data after verification.

## Production cutover

After backup approval and in the maintenance window, stop the native
service and save a private consistent snapshot.

```sh
systemctl --user stop felix-ts3
python3 scripts/teamspeak-snapshot.py \
  --source "$HOMELAB_ROOT/shared/ts3" \
  --output /path/to/new-private-teamspeak-backup
```

Confirm ports 9987/UDP, 10011/TCP and 30033/TCP are free. Use the **original**
data directory in the production Compose environment file. Start the
container and verify the three loopback listeners. Verify the same virtual
server, channels, permissions and a sample stored file. Confirm clients
can connect through the published SRV and exchange audio. File transfer
is tested privately over its existing access path.

After acceptance, disable the native unit and record `container` in
`$HOMELAB_ROOT/shared/ts3-deployment` so the normal HomeLab
installer leaves the old runtime and unit inactive. On failure, stop
the Compose project, restore the marker to `native`, confirm the ports
are free, then re-enable and start the original service against the
same data directory. Restore a database snapshot only for an explicit
data recovery.
