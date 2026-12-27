# Manual Cloudflare configuration

These changes affect only `homelab.example.com` (replace with your own zone). Existing application/blog records and
origin rules must remain unchanged.

## 1. Origin TLS

The server creates its own private key with `HOMELAB_DOMAIN=homelab.example.com bash scripts/prepare-tls.sh`.
Only the public CSR is copied out (`shared/tls/origin.csr`).

In `homelab.example.com` → SSL/TLS → Origin Server → Create Certificate, select
"Use my private key and CSR" and paste that CSR. Include `homelab.example.com`
and `*.homelab.example.com`. Save the returned PEM certificate to your local
deployment staging path (for example `<local-workspace>/fullchain.pem`). No private key needs to leave the host.

Import the certificate and its matching server-side key through 1Panel's certificate manager. See [1Panel setup](1panel.md).
Set SSL/TLS encryption mode to **Full (strict)**. Enable **Always Use HTTPS**.

## 2. DNS records

Use CNAME records with automatic TTL:

- `@` → `frp.example.com` (your configured SakuraFrp node host), proxied / orange cloud.
- `status` → `homelab.example.com`, proxied.
- `panel` → `homelab.example.com`, proxied.
- `monitor` → `homelab.example.com`, proxied.
- `kuma` → `homelab.example.com`, proxied.
- `ts` → `frp.example.com`, **DNS only / grey cloud** (your configured UDP-capable SakuraFrp node).

For TS3 add SRV: service `_ts3`, protocol `_udp`, name `ts`, priority 0,
weight 0, target `frp.example.com`, port from `shared/voice-tunnel.json` (`remote`).
The resulting SRV name is `_ts3._udp.ts.homelab.example.com`.
This enables the TS3 client to connect by hostname without typing the port.

## 3. Origin Rule (not Redirect Rule)

In Rules → Origin Rules create `Felix HomeLab origin port`, expression:

```text
(http.host in {"homelab.example.com" "status.homelab.example.com" "panel.homelab.example.com" "monitor.homelab.example.com" "docker.homelab.example.com" "kuma.homelab.example.com"})
```

Set destination port override to the `remote` port in `shared/web-tunnel.json`. Retain the request Host and SNI.
This uses the dedicated `felix_web` SakuraFrp TCP ingress to OpenResty port 443. It does not
redirect the visitor to a node URL, change the browser's port, or carry UDP.

## 4. Management authentication

In Cloudflare Zero Trust → Access → Applications add a self-hosted app with
three public hostnames: `panel.homelab.example.com`,
`monitor.homelab.example.com` and `kuma.homelab.example.com`. Use one app/audience for these, allowing only
your chosen administrator email identities. Do not cover apex, status or ts.

Copy its team domain (`TEAM.cloudflareaccess.com`) and Application Audience
(AUD) tag. Configure on the host:

```sh
python3 "$HOMELAB_ROOT/app/scripts/set-access.py" --team TEAM.cloudflareaccess.com --aud APPLICATION_AUDIENCE_TAG
```

Paste `infra/access-server.conf` into those management sites using 1Panel's
configuration editor, as described in [1Panel setup](1panel.md).
Only after this snippet is installed does the origin enforce JWT signature,
issuer, audience and expiry checks. With the snippet installed but team/AUD
missing, management hosts fail closed; public availability remains readable.
Creating the DNS records and reverse proxies alone does not enable Access.
The existing 1Panel password is unchanged. Sakura WebUI remains private on localhost. Keep 1Panel's original
security-entry path when opening its new hostname if you use one.

Create a separate self-hosted Access application for `homelab.example.com` with
the intended operators. Pass the separate audience to `scripts/set-access.py`
with `--portal-aud`, in addition to the management app's `--aud`.
Apply Access at the edge before
switching the portal over. The apex proxy passes the original Host and Access
assertion to the portal, which verifies the audience independently. Keep
`status.homelab.example.com` outside this Access application.

For Portainer, keep the `docker.homelab.example.com` self-hosted Access application
and its independent origin audience. Create a separate SaaS OIDC application
for Portainer with the exact redirect `https://docker.homelab.example.com/`,
`openid email` scopes and an allow policy for the intended operator identity.
Use the Cloudflare OIDC client's own Client ID. In Portainer Custom OAuth, use
the authorization, token and UserInfo endpoints from that client's discovery
document and set `email` as the user identifier. Leave automatic user
provisioning disabled. With the existing administrator session still open,
create the explicitly allowed OAuth user and give it the intended role.

Enable Use SSO and verify `Login with OAuth` reuses the Access session and
returns to Portainer with the expected role. Keep the original administrator
and verify the fallback at `https://docker.homelab.example.com/#!/internal-auth`.
To roll back, log in as the original administrator and switch the Portainer
authentication method to Internal. Leave the origin Access checks in place.

## 5. Activate on x99

For an initial installation, after creating the websites in 1Panel and configuring Access, run:

```sh
ssh -t <homelab-host> 'sudo SAKURA_NODE_ID=<node-id> HOMELAB_ROOT=/opt/homelab bash /opt/homelab/app/scripts/activate-tunnels.sh'
```

This leaves all website configuration in 1Panel and adds both HomeLab tunnel IDs to Sakura's
existing startup list. Sakura restarts once, briefly reconnecting its tunnels.
Its original password, access key and other tunnel IDs are preserved.

Kuma administrator credentials are generated locally at
`shared/monitor-admin.json`. Read them in your own SSH session and change the
password in the admin UI. TS3's initial privilege key is in
`shared/ts3/startup.log`. Neither file is committed or printed into chat.

TS3 voice is the initial public service. File transfer port 30033 stays private
until a separate TCP mapping is configured. ServerQuery 10011 stays private.

## 6. Final verification

- Dedicated web tunnel: `frp.example.com:<web-tunnel-port>` → localhost TCP 443.
- TS3 voice: `frp.example.com:<voice-tunnel-port>` → localhost UDP 9987.
- The status host must return HTTPS 200 without Access and expose availability,
  incidents and maintenance. Confirm the status host returns 404 for `/api/ops`.
- The apex must prompt for Access and deny direct requests without a portal
  token. Verify the authenticated apex shows metrics and release records.
- An unauthenticated browser opening panel, monitor or Kuma must show the Access login.
  An application login page by itself does not prove the Access gate is active.
- In 1Panel, those management vhosts must contain `auth_request` and their
  existing WebSocket proxy settings. The public status vhost should not contain it.
- A direct origin request to each of those management vhosts without a valid Access JWT
  must be denied. Keep the original LAN 1Panel entry for recovery.
- Connect a real TS3 client by `ts.homelab.example.com`, then test two-way audio
  between two clients. The local port monitor does not verify audio quality.
- Once logged into Kuma, change the generated administrator password. Do not
  rerun first-run provisioning after changing it; configure monitors in its UI.
