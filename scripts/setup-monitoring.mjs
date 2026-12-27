// Local-only first-run provisioning. Passwords never appear in CLI args or output.
import {createRequire} from 'node:module';
import {readFile,writeFile,mkdir} from 'node:fs/promises';
import {randomBytes} from 'node:crypto';
import {homedir} from 'node:os';
import {join} from 'node:path';
import {exambiaStatusMonitor} from '../infra/kuma/exambia-status.mjs';
const root=process.env.HOMELAB_ROOT||join(homedir(),'deploy/homelab'),shared=join(root,'shared');
const versions=JSON.parse(await readFile(join(root,'app/versions.json'),'utf8'));
const require=createRequire(join(root,'runtime',versions.kuma.runtimeDirectory,'package.json'));
const {io}=require('socket.io-client');
const path=join(shared,'monitor-admin.json');
let credentials;
try{credentials=JSON.parse(await readFile(path,'utf8'));}catch(error){
 if(error.code!=='ENOENT')throw error;
 credentials={username:process.env.KUMA_ADMIN_USER||'admin',password:randomBytes(32).toString('base64url')};
 await writeFile(path,JSON.stringify(credentials,null,2),{mode:0o600,flag:'wx'});
}
// First startup may still be migrating SQLite after systemd reports active.
let ready=false;
for(let attempt=0;attempt<40&&!ready;attempt++){
 try{const response=await fetch('http://127.0.0.1:3001/setup-database-info',{signal:AbortSignal.timeout(1000)});ready=response.ok&&(await response.json()).runningSetup===false;}catch{}
 if(!ready)await new Promise(resolve=>setTimeout(resolve,500));
}
if(!ready)throw new Error('Monitoring backend did not become ready');
const socket=io('http://127.0.0.1:3001',{transports:['websocket'],reconnection:false,timeout:10000,autoConnect:false});
let monitors={};socket.on('monitorList',value=>{monitors=value;});
const call=(event,...args)=>new Promise((resolve,reject)=>socket.timeout(15000).emit(event,...args,(error,result)=>{
 if(error)reject(new Error(`${event}: ${error.message}`));else if(result?.ok===false)reject(new Error(`${event}: ${result.msg}`));else resolve(result);
}));
try{
 // Kuma awaits sendInfo before registering RPC handlers. Sending on bare
 // transport connect can race that registration and silently lose the RPC.
 await new Promise((resolve,reject)=>{socket.once('info',resolve);socket.once('connect_error',reject);socket.connect();});
 if(await call('needSetup'))await call('setup',credentials.username,credentials.password);
 await call('login',{...credentials,token:''});await call('getMonitorList');
 const definitions=[
  {name:'TeamSpeak 3（本机服务）',type:'port',hostname:'127.0.0.1',port:10011},
  {name:'HomeLab 门户与指标',type:'http',url:'http://127.0.0.1:3190/health'},
  {name:'EXAMBIA 网站',type:'http',url:process.env.EXAMBIA_HEALTH_URL||'https://app.example.com/health'},
  {name:'Blog 站点',type:'http',url:process.env.BLOG_URL||'https://blog.example.com/'},
  exambiaStatusMonitor,
 ];
 const ids=[];
 for(const definition of definitions){
  const existing=Object.values(monitors).find(x=>x.name===definition.name);
  if(existing){ids.push(existing.id);continue;}
  const result=await call('add',{interval:60,retryInterval:30,resendInterval:0,maxretries:1,
   active:true,timeout:10,maxredirects:5,method:'GET',accepted_statuscodes:['200-299'],notificationIDList:{},
   upsideDown:false,ignoreTls:false,expiryNotification:false,conditions:[],...definition});
  ids.push(result.monitorID);
 }
 let result;
 try{result=await call('getStatusPage','felix');}catch{await call('addStatusPage','Felix HomeLab','felix');result=await call('getStatusPage','felix');}
 const config={...result.config,slug:'felix',title:'Felix HomeLab',description:'服务可用性监控',theme:'dark',
  autoRefreshInterval:60,showTags:false,showPoweredBy:true,footerText:'Felix HomeLab',customCSS:'',
  domainNameList:[],analyticsId:null,analyticsType:null,analyticsScriptUrl:null};
 await call('saveStatusPage','felix',config,'',[{name:'服务',monitorList:ids.map(id=>({id,sendUrl:false}))}]);
 console.log(`Monitoring administrator and ${ids.length} checks ready. Credentials: ${path}`);
}finally{socket.disconnect();}
