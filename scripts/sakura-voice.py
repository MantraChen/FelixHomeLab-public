#!/usr/bin/env python3
"""Create one requested UDP tunnel; preserve all existing tunnels and secrets."""
import json,os,urllib.request,urllib.error
from pathlib import Path
os.umask(0o077)
config=Path(os.environ.get('SAKURA_CONFIG','/opt/homelab/sakura/config.json'))
p=json.loads(config.read_text())
desired=json.loads((Path(__file__).resolve().parent.parent/'infra/voice.json').read_text())
if os.environ.get('SAKURA_NODE_ID'):desired['node']=int(os.environ['SAKURA_NODE_ID'])
if os.environ.get('SAKURA_NODE_NAME'):desired['nodeName']=os.environ['SAKURA_NODE_NAME']
if os.environ.get('SAKURA_NODE_HOST'):desired['host']=os.environ['SAKURA_NODE_HOST']
if desired.get('node',0)<=0 or desired.get('host')=='frp.example.com':
 raise RuntimeError('Configure SAKURA_NODE_ID, SAKURA_NODE_NAME and SAKURA_NODE_HOST (or update infra/voice.json) before provisioning')
homelab_root=Path(os.environ.get('HOMELAB_ROOT',str(Path.home()/'deploy/homelab')))
def api(method,path,body=None):
 request=urllib.request.Request('https://api.natfrp.com/v4/'+path,method=method,
  data=None if body is None else json.dumps(body).encode(),
  headers={'Authorization':'Bearer '+p['token'],'Content-Type':'application/json','User-Agent':'FelixHomeLab/1.0'})
 try:
  with urllib.request.urlopen(request,timeout=20) as response:
   payload=response.read()
   return json.loads(payload) if payload else None
 except urllib.error.HTTPError as error:
  result=json.loads(error.read());raise RuntimeError(str({k:result.get(k) for k in ['code','msg']})) from None
nodes=api('GET','nodes')
node=nodes.get(str(desired['node'])) if isinstance(nodes,dict) else None
if not node or node['name']!=desired['nodeName'] or node['host']!=desired['host'] or not node['flag']&(1<<5) or node['flag']&(1<<9):
 raise RuntimeError('Requested voice node unavailable or UDP unsupported')
tunnels=api('GET','tunnels')
if not isinstance(tunnels,list):raise RuntimeError('Unexpected tunnel list')
matches=[x for x in tunnels if x.get('name')==desired['name']]
if len(matches)>1:raise RuntimeError('Duplicate voice tunnel names')
if not matches:
 result=api('POST','tunnels',{'name':desired['name'],'node':desired['node'],'type':desired['type'],'local_ip':desired['localIp'],'local_port':desired['localPort'],'remote':'','note':'Felix HomeLab TeamSpeak 3'})
 tunnels=api('GET','tunnels');matches=[x for x in tunnels if x.get('name')==desired['name']]
if len(matches)!=1:raise RuntimeError('Voice tunnel creation not confirmed')
row=matches[0]
if row['type']!='udp' or row['local_ip']!='127.0.0.1' or row['local_port']!=9987:raise RuntimeError('Existing voice tunnel differs')
if row['node']!=desired['node']:
 before={x['id']:{k:x.get(k) for k in ['name','node','type','local_ip','local_port','remote','note','extra']} for x in tunnels if x['id']!=row['id']}
 backup=homelab_root/'shared/voice-tunnel-before-migration.json'
 backup.write_text(json.dumps({k:row.get(k) for k in ['id','name','node','type','remote','local_ip','local_port']},indent=2))
 api('POST','tunnel/migrate',{'id':row['id'],'node':desired['node']})
 tunnels=api('GET','tunnels');updated=[x for x in tunnels if x.get('id')==row['id']]
 after={x['id']:{k:x.get(k) for k in ['name','node','type','local_ip','local_port','remote','note','extra']} for x in tunnels if x['id']!=row['id']}
 if before!=after or len(updated)!=1 or updated[0]['node']!=desired['node']:raise RuntimeError('Migration verification failed')
 row=updated[0]
# The running service may save config, so activation happens inside the reviewed
# root proxy installer after stopping that service; never edit a live config here.
state={k:row.get(k) for k in ['id','name','node','type','remote','local_ip','local_port']}
state['host']=node['host'];state['nodeName']=node['name']
target=homelab_root/'shared/voice-tunnel.json'
target.write_text(json.dumps(state,indent=2));print(json.dumps(state))
