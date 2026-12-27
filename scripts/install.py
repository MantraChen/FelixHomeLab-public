#!/usr/bin/env python3
"""Install pinned services as the SSH user. Requires no Docker or sudo.
Run from a checkout of an already merged commit. Secrets stay outside it.
"""
import hashlib,json,os,subprocess,tarfile,urllib.request
from pathlib import Path
from deployment_mode import deployment_mode

repo=Path(__file__).resolve().parent.parent
base=Path(os.environ.get('HOMELAB_ROOT', str(Path.home()/'deploy/homelab')))
runtime=base/'runtime';shared=base/'shared'
portal_mode=deployment_mode(shared,'portal')
kuma_mode=deployment_mode(shared,'kuma')
ts3_mode=deployment_mode(shared,'ts3')
if portal_mode==kuma_mode==ts3_mode=='container':
 print('All HomeLab services use Compose. Native installer left their units and runtime unchanged.')
 raise SystemExit(0)
os.umask(0o077)
for p in (runtime,shared,shared/'ts3',shared/'portal',shared/'kuma'):
 p.mkdir(parents=True,exist_ok=True);p.chmod(0o700)
versions=json.loads((repo/'versions.json').read_text())
def run(args,**kwargs):subprocess.run(args,check=True,**kwargs)
def download(url,target,expected):
 if not target.exists() or hashlib.sha256(target.read_bytes()).hexdigest()!=expected:
  temporary=target.with_suffix('.partial')
  with urllib.request.urlopen(url,timeout=60) as source:temporary.write_bytes(source.read())
  if hashlib.sha256(temporary.read_bytes()).hexdigest()!=expected:raise RuntimeError('Download checksum mismatch')
  temporary.replace(target)
def extract(archive,target):
 target.mkdir(parents=True,exist_ok=True)
 with tarfile.open(archive) as tar:tar.extractall(target,filter='data')

node_version=versions['node'];node_archive=runtime/f"node-v{node_version['version']}-linux-x64.tar.xz"
download(node_version['url'],node_archive,node_version['sha256'])
nodebin=runtime/f"node-v{node_version['version']}-linux-x64/bin"
if not (nodebin/'node').exists():extract(node_archive,runtime)
if subprocess.check_output([str(nodebin/'node'),'--version'],text=True).strip()!='v'+node_version['version']:
 raise RuntimeError('Pinned Node runtime version mismatch')
os.environ['PATH']=str(nodebin)+os.pathsep+os.environ['PATH']
if ts3_mode=='native':
 ts=versions['teamspeak'];archive=runtime/f"ts3-{ts['version']}.tar.bz2"
 download(ts['url'],archive,ts['sha256'])
 tsroot=runtime/f"teamspeak-{ts['version']}"
 if not (tsroot/'teamspeak3-server_linux_amd64/ts3server').exists():extract(archive,tsroot)
 binary=tsroot/'teamspeak3-server_linux_amd64'
 config=shared/'ts3/server.ini'
 if not config.exists():config.write_text('''default_voice_port=9987
voice_ip=127.0.0.1
query_ip=127.0.0.1
query_port=10011
query_protocols=raw
filetransfer_ip=127.0.0.1
filetransfer_port=30033
logpath=logs
dbplugin=ts3db_sqlite3
dbsqlpath={sql}/
dbsqlcreatepath=create_sqlite/
license_accepted=1
'''.format(sql=binary/'sql'))
 (shared/'ts3/.ts3server_license_accepted').touch()
 (shared/'ts3/logs').mkdir(exist_ok=True)
if kuma_mode=='native':
 kuma=versions['kuma'];kumaroot=runtime/kuma['runtimeDirectory']
 if not (kumaroot/'.git').exists():run(['git','clone','--depth','1','--branch',kuma['version'],'https://github.com/louislam/uptime-kuma.git',str(kumaroot)])
 actual=subprocess.check_output(['git','rev-parse','HEAD'],cwd=kumaroot,text=True).strip()
 if actual!=kuma['commit']:raise RuntimeError('Kuma source revision mismatch')
 profile=repo/kuma['dependencyProfile']
 for name in ['package.json','package-lock.json']:
  (kumaroot/name).write_bytes((profile/name).read_bytes())
 lock_digest=hashlib.sha256(json.dumps(json.loads((kumaroot/'package-lock.json').read_text()),sort_keys=True,separators=(',',':')).encode()).hexdigest()
 marker=kumaroot/'node_modules/.felix-installed'
 if not marker.exists() or marker.read_text().strip()!=lock_digest:
  with (shared/'install-kuma.log').open('a') as output:
   # Security hotfixes use the reviewed lock. Override the upstream delay for this install only.
   run(['npm','ci','--omit=dev','--no-audit','--no-fund','--min-release-age=0'],cwd=kumaroot,stdout=output,stderr=subprocess.STDOUT)
  marker.write_text(lock_digest+'\n')
 dist=runtime/f"kuma-{kuma['version']}-dist.tar.gz"
 download(kuma['distUrl'],dist,kuma['distSha256'])
 if not (kumaroot/'dist/index.html').exists():extract(dist,kumaroot)
units=Path.home()/'.config/systemd/user';units.mkdir(parents=True,exist_ok=True)
node=str(nodebin/'node')
common='Restart=on-failure\nRestartSec=5\nUMask=0077\nNoNewPrivileges=true\n'
changed=[]
def unit(name,description,work,command,env,private_output=False):
 content=f'[Unit]\nDescription={description}\nAfter=network-online.target\n\n[Service]\nWorkingDirectory={work}\nExecStart={command}\n{common}'
 content+=''.join(f'Environment="{k}={v}"\n' for k,v in env.items())
 if name=='portal':content+=f'EnvironmentFile=-{shared}/access.env\n'
 if private_output:content+=f'StandardOutput=append:{shared}/ts3/startup.log\nStandardError=append:{shared}/ts3/startup.log\n'
 content+='\n[Install]\nWantedBy=default.target\n'
 target=units/f'felix-{name}.service'
 if not target.exists() or target.read_text()!=content:
  target.write_text(content);changed.append('felix-'+name)
services=[]
if ts3_mode=='native':
 unit('ts3','Felix TeamSpeak 3',shared/'ts3',f'{binary}/ts3server inifile={config}',{'LD_LIBRARY_PATH':str(binary),'TS3SERVER_LICENSE':'accept'},True)
 services.append('felix-ts3')
if kuma_mode=='native':
 unit('kuma','Felix Uptime Kuma',kumaroot,f'{node} server/server.js',{'NODE_ENV':'production','UPTIME_KUMA_HOST':'127.0.0.1','UPTIME_KUMA_PORT':'3001','UPTIME_KUMA_DB_TYPE':'sqlite','DATA_DIR':str(shared/'kuma')})
 services.append('felix-kuma')
if portal_mode=='native':
 unit('portal','Felix HomeLab portal and public status',repo,f'{node} server.mjs',{'HOST':'127.0.0.1','PORT':'3190','DATA_DIR':str(shared/'portal'),'NETWORK_INTERFACE':os.environ.get('NETWORK_INTERFACE','eth0'),'KUMA_SLUG':'felix','PORTAL_HOST':os.environ.get('PORTAL_HOST','homelab.example.com'),'STATUS_HOST':os.environ.get('STATUS_HOST','status.homelab.example.com'),'TS_ADDRESS':os.environ.get('TS_ADDRESS','ts.homelab.example.com')})
 services.append('felix-portal')
run(['systemctl','--user','daemon-reload'])
run(['systemctl','--user','enable',*services])
for name in services:
 active=subprocess.run(['systemctl','--user','is-active','--quiet',name]).returncode==0
 if name=='felix-portal' or name in changed or not active:run(['systemctl','--user','restart',name])
print('Services installed. Private data and TS3 initial credentials are under '+str(shared)+'.')
