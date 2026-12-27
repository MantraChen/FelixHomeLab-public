import http from 'node:http';
import {readFile,mkdir} from 'node:fs/promises';
import {join,dirname} from 'node:path';
import {fileURLToPath} from 'node:url';
import {DatabaseSync} from 'node:sqlite';
import {Metrics} from './metrics.mjs';
import {verifyAccess} from './access.mjs';
import {createHistoryReader,ranges} from './history.mjs';
import { readStatus } from './status.mjs';
const root=dirname(fileURLToPath(import.meta.url)),data=process.env.DATA_DIR||join(root,'shared');
await mkdir(data,{recursive:true,mode:0o700});
const db=new DatabaseSync(join(data,'metrics.sqlite'));
db.exec('PRAGMA journal_mode=WAL; CREATE TABLE IF NOT EXISTS metrics(time INTEGER PRIMARY KEY,cpu REAL,memory REAL,disk REAL,rx REAL,tx REAL)');
const write=db.prepare('INSERT OR REPLACE INTO metrics VALUES(?,?,?,?,?,?)');
const history=createHistoryReader(db);
const metrics=new Metrics();let snapshot=null,resourceError=true,status=null,serviceError=true,servicesUpdatedAt=null;
async function sample(){try{snapshot=await metrics.sample();resourceError=false;write.run(snapshot.time,snapshot.cpu,snapshot.memory.percent,snapshot.disk.percent,snapshot.network.rx,snapshot.network.tx);db.prepare('DELETE FROM metrics WHERE time<?').run(Date.now()-7*86400000);}catch{resourceError=true;}}
async function checkServices(){try{
  const origin=new URL(process.env.KUMA_ORIGIN||'http://127.0.0.1:3001');
  if(!['127.0.0.1','localhost','[::1]'].includes(origin.hostname))throw Error('Monitoring backend must be local');
  const slug=encodeURIComponent(process.env.KUMA_SLUG||'felix');
  const [config,heartbeat]=await Promise.all([`/api/status-page/${slug}`,`/api/status-page/heartbeat/${slug}`].map(async path=>{
    const response=await fetch(new URL(path,origin),{signal:AbortSignal.timeout(5000),redirect:'error'});
    if(!response.ok)throw Error('Status unavailable');return response.json();}));
  status=readStatus(config,heartbeat);
  servicesUpdatedAt=Date.now();serviceError=false;
}catch{serviceError=true;}}
await sample();await checkServices();setInterval(sample,5000).unref();setInterval(checkServices,15000).unref();
const publicAssets=new Map([['/','status.html'],['/status','status.html'],['/status.js','status.js'],['/style.css','style.css']]);
const portalAssets=new Map([['/','index.html'],['/app.js','app.js'],['/charts.mjs','charts.mjs'],['/style.css','style.css']]);
const portalHost=process.env.PORTAL_HOST||'homelab.example.com';
const statusHost=process.env.STATUS_HOST||'status.homelab.example.com';
const loopbackHosts=new Set(['localhost','127.0.0.1','[::1]']);
const publicHosts=new Set([statusHost,...loopbackHosts]);

async function releaseRecords(){
  const file=process.env.OPS_METADATA_FILE;
  if(!file)return {};
  try{
    const entries=JSON.parse(await readFile(file,'utf8'));
    const services=['Blog','EXAMBIA','EXAOS','HomeLab','TeamSpeak'];
    return Object.fromEntries(services.flatMap(name=>{
      const value=entries[name];
      if(!value||typeof value!=='object')return [];
      const date=value=>typeof value==='string'&&Number.isFinite(Date.parse(value))?new Date(value).toISOString():null;
      return [[name,{
        version:typeof value.version==='string'?value.version.slice(0,80):null,
        deployedAt:date(value.deployedAt),
        backupAt:date(value.backupAt),
      }]];
    }));
  }catch{return {};}
}

const server=http.createServer(async(req,res)=>{try{
  res.setHeader('X-Content-Type-Options','nosniff');res.setHeader('Referrer-Policy','same-origin');
  res.setHeader('Content-Security-Policy',"default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data:; base-uri 'none'; frame-ancestors 'none'");
  if(req.method!=='GET'&&req.method!=='HEAD'){res.writeHead(405);return res.end();}
  const url=new URL(req.url,'http://localhost'),path=url.pathname;
  const host=new URL('http://'+req.headers.host).hostname;
  if(loopbackHosts.has(host)&&path==='/internal/access'){
    res.setHeader('Cache-Control','no-store');
    res.writeHead(await verifyAccess(req.headers['cf-access-jwt-assertion'])?204:401);
    return res.end();
  }
  if(loopbackHosts.has(host)&&path==='/internal/docker-access'){
    const audience=process.env.CF_DOCKER_ACCESS_AUD;
    const distinct=audience&&audience!==process.env.CF_ACCESS_AUD&&audience!==process.env.CF_PORTAL_ACCESS_AUD;
    res.setHeader('Cache-Control','no-store');
    res.writeHead(distinct&&await verifyAccess(req.headers['cf-access-jwt-assertion'],process.env.CF_ACCESS_TEAM,audience)?204:401);
    return res.end();
  }
  const portal=host===portalHost;
  if(!portal&&!publicHosts.has(host)){res.writeHead(404);return res.end('Not found');}
  if(portal){
    res.setHeader('Cache-Control','private, no-store');
    if(!await verifyAccess(req.headers['cf-access-jwt-assertion'],process.env.CF_ACCESS_TEAM,process.env.CF_PORTAL_ACCESS_AUD||'')){
      res.writeHead(401);return res.end('Access required');
    }
  }
  if(path==='/health'){
    res.setHeader('Content-Type','application/json');
    res.setHeader('Cache-Control','no-store');
    return res.end(JSON.stringify({status:'ok'}));
  }
  if(!portal&&path==='/api/status'){
    res.setHeader('Content-Type','application/json');
    res.setHeader('Cache-Control','no-store');
    return res.end(JSON.stringify({
      services:serviceError?[]:status.services,
      serviceError,servicesUpdatedAt,
      incident:status?.incident??null,maintenance:status?.maintenance??[],
    }));
  }
  if(portal&&path==='/api/ops'){
    res.setHeader('Content-Type','application/json');res.setHeader('Cache-Control','no-store');
    const range=url.searchParams.get('range')||'1h';
    if(!ranges.has(range)){res.writeHead(400);return res.end(JSON.stringify({error:'Unsupported history range'}));}
    const result=history(range);
    return res.end(JSON.stringify({resources:resourceError?null:snapshot,resourceError,services:serviceError?[]:status.services,serviceError,servicesUpdatedAt,
      history:result.points,historyWindow:result.window,releases:await releaseRecords()}));
  }
  const filename=(portal?portalAssets:publicAssets).get(path);if(!filename){res.writeHead(404);return res.end('Not found');}
  res.setHeader('Content-Type',filename.endsWith('.css')?'text/css; charset=utf-8':/\.m?js$/.test(filename)?'text/javascript; charset=utf-8':'text/html; charset=utf-8');
  if(!portal)res.setHeader('Cache-Control',filename.endsWith('.html')?'no-store':'public, max-age=300');
  res.end(req.method==='HEAD'?undefined:await readFile(join(root,'public',filename)));
}catch{res.writeHead(503);res.end('Service unavailable');}});
server.listen(Number(process.env.PORT||3190),process.env.HOST||'127.0.0.1');
for(const sig of ['SIGINT','SIGTERM'])process.on(sig,()=>server.close(()=>{db.close();process.exit(0);}));
