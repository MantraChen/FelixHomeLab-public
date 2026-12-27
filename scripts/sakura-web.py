#!/usr/bin/env python3
"""Create only the dedicated HomeLab TLS ingress. Existing sites are untouched."""
import json,os,urllib.request,urllib.error
from pathlib import Path
os.umask(0o077)
root=Path(__file__).resolve().parent.parent
desired=json.loads((root/'infra/web.json').read_text())
if os.environ.get('SAKURA_NODE_ID'):desired['node']=int(os.environ['SAKURA_NODE_ID'])
if os.environ.get('SAKURA_NODE_NAME'):desired['nodeName']=os.environ['SAKURA_NODE_NAME']
if os.environ.get('SAKURA_NODE_HOST'):desired['host']=os.environ['SAKURA_NODE_HOST']
if desired.get('node',0)<=0 or desired.get('host')=='frp.example.com':
 raise RuntimeError('Configure SAKURA_NODE_ID, SAKURA_NODE_NAME and SAKURA_NODE_HOST (or update infra/web.json) before provisioning')
sakura_config=Path(os.environ.get('SAKURA_CONFIG','/opt/homelab/sakura/config.json'))
config=json.loads(sakura_config.read_text())
homelab_root=Path(os.environ.get('HOMELAB_ROOT',str(Path.home()/'deploy/homelab')))
def api(method,path,body=None):
 request=urllib.request.Request('https://api.natfrp.com/v4/'+path,method=method,
  data=None if body is None else json.dumps(body).encode(),
  headers={'Authorization':'Bearer '+config['token'],'Content-Type':'application/json','User-Agent':'FelixHomeLab/1.0'})
 try:
  with urllib.request.urlopen(request,timeout=20) as response:
   payload=response.read();return json.loads(payload) if payload else None
 except urllib.error.HTTPError as error:
  result=json.loads(error.read());raise RuntimeError(str({k:result.get(k) for k in ['code','msg']})) from None
nodes=api('GET','nodes');node=nodes.get(str(desired['node'])) if isinstance(nodes,dict) else None
if not node or node['name']!=desired['nodeName'] or node['host']!=desired['host'] or node['flag']&(1<<9):raise RuntimeError('Requested web node unavailable')
before=api('GET','tunnels')
if not isinstance(before,list):raise RuntimeError('Unexpected tunnel list')
matches=[x for x in before if x.get('name')==desired['name']]
if len(matches)>1:raise RuntimeError('Duplicate web tunnel names')
if not matches:
 api('POST','tunnels',{'name':desired['name'],'node':desired['node'],'type':desired['type'],'local_ip':desired['localIp'],'local_port':desired['localPort'],'remote':'','note':'Felix HomeLab 1Panel HTTPS ingress'})
after=api('GET','tunnels');matches=[x for x in after if x.get('name')==desired['name']]
if len(matches)!=1:raise RuntimeError('Web ingress not confirmed')
row=matches[0]
if row['node']!=desired['node'] or row['type']!='tcp' or row['local_ip']!='127.0.0.1' or row['local_port']!=443:raise RuntimeError('Existing web ingress differs')
fields=['name','node','type','local_ip','local_port','remote','note','extra']
old={x['id']:{k:x.get(k) for k in fields} for x in before if x.get('name')!=desired['name']}
new={x['id']:{k:x.get(k) for k in fields} for x in after if x.get('name')!=desired['name']}
if old!=new:raise RuntimeError('Unrelated tunnel configuration changed')
state={k:row.get(k) for k in ['id','name','node','type','remote','local_ip','local_port']}
state.update(host=node['host'],nodeName=node['name'])
target=homelab_root/'shared/web-tunnel.json';target.write_text(json.dumps(state,indent=2));print(json.dumps(state))
