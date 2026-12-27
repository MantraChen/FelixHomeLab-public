#!/usr/bin/env bash
set -euo pipefail
[[ "$EUID" -eq 0 ]] || { echo 'Run with sudo to restart the existing Sakura service.'; exit 1; }
ROOT="${HOMELAB_ROOT:-/opt/homelab}"
SAKURA_SERVICE="${SAKURA_SERVICE:-sakurafrp}"
SAKURA_CONFIG="${SAKURA_CONFIG:-/opt/homelab/sakura/config.json}"
EXPECTED_NODE="${SAKURA_NODE_ID:?Set SAKURA_NODE_ID to the expected SakuraFrp node ID}"
[[ -f "$ROOT/shared/voice-tunnel.json" && -f "$ROOT/shared/web-tunnel.json" ]] || { echo 'Provision both HomeLab tunnels first.'; exit 1; }
systemctl stop "$SAKURA_SERVICE"
trap 'systemctl start "$SAKURA_SERVICE"' EXIT
python3 - "$ROOT/shared" "$SAKURA_CONFIG" "$EXPECTED_NODE" <<'PY'
import json,os,sys
from pathlib import Path
root=Path(sys.argv[1])
p=Path(sys.argv[2])
expected_node=int(sys.argv[3])
desired=[json.loads((root/f).read_text()) for f in ['voice-tunnel.json','web-tunnel.json']]
if any(x['node']!=expected_node for x in desired):raise RuntimeError('Both HomeLab tunnels must use the configured SakuraFrp node')
state=json.loads(p.read_text());ids=list(state.get('auto_start_tunnels',[]))
for tunnel in desired:
 if tunnel['id'] not in ids:ids.append(tunnel['id'])
if ids!=state.get('auto_start_tunnels',[]):
 state['auto_start_tunnels']=ids
 backup=p.with_name('config.before-felix.json');backup.write_bytes(p.read_bytes());backup.chmod(0o600)
 temporary=p.with_name('config.felix.tmp');temporary.write_text(json.dumps(state,indent=2));temporary.chmod(0o600)
 owner=p.stat();os.chown(temporary,owner.st_uid,owner.st_gid);temporary.replace(p)
PY
systemctl start "$SAKURA_SERVICE"
trap - EXIT
echo 'HomeLab tunnels activated. All original tunnel IDs retained. Website configuration remains managed by 1Panel.'
