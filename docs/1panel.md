# 1Panel-managed websites

Create these as real **Website → Create → Reverse proxy** entries in 1Panel.
Do not write independent nginx vhost files; the sites must appear in 1Panel's
database so certificate management, start/stop, logs and backups work normally.

The exact domain/upstream inventory is in `infra/1panel-sites.json`:

- `homelab.example.com` → `http://127.0.0.1:3190`
- `status.homelab.example.com` → `http://127.0.0.1:3190`
- `panel.homelab.example.com` → `http://127.0.0.1:1337`
- `monitor.homelab.example.com/grafana/` → `http://127.0.0.1:13000/`
- `kuma.homelab.example.com` → `http://127.0.0.1:3001`

To split an existing shared monitor site, create the Kuma reverse proxy before
changing `monitor`. Use a loopback placeholder upstream until the new site has
both a matching TLS certificate and `infra/access-server.conf`. Copy the
existing Kuma proxy's Host and WebSocket settings to the new site and verify
Kuma sign-in and live updates before replacing the old site’s root proxy.
Use [the Grafana cutover and rollback steps](grafana.md#拆分-grafana-和-kuma-入口).

Keep the incoming Host header and enable WebSocket support for the admin
sites. Use HTTP port 80 and HTTPS port 443 on each virtual host; SNI selects
the correct site. The dedicated SakuraFrp TCP tunnel carries TLS to port 443.

In 1Panel's certificate manager, import the issued Cloudflare Origin certificate
and its matching server-side private key, then select a certificate that covers
the site's exact hostname. Reuse an existing wildcard certificate when valid
for the new site. Keep private keys on the server.

For panel, monitor and Kuma, add `infra/access-server.conf` inside their
`server {}` blocks using 1Panel's site configuration editor. Keep the
existing proxy location intact. The auth subrequest bypasses its own auth
check to avoid a recursive loop; the real application location remains gated.
The corresponding Access app and local team/AUD values must be configured
first. The apex uses its own Access app and validates the JWT inside the portal.
Keep the apex proxy Host and Cf-Access-Jwt-Assertion headers. Leave the status
site public.

Do not modify existing EXAMBIA, Blog or auxiliary sites. Their node/ports,
certificates and records remain unchanged. Sakura WebUI is not published.

If using 1Panel API automation, save its credentials in a mode-600 file outside
the repository; restrict allowed source addresses to the local deployment host.
An API-created website must appear in the normal 1Panel website list.
