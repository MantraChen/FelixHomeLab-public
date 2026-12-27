import { readFile,statfs } from 'node:fs/promises';
import { join } from 'node:path';
export function cpuSnapshot(text) {
  const values=text.split('\n').find(x=>/^cpu\s/.test(x))?.trim().split(/\s+/).slice(1,9).map(Number);
  if(!values||values.length!==8||values.some(x=>!Number.isFinite(x)||x<0))throw Error('CPU sample unavailable');
  return {total:values.reduce((a,b)=>a+b,0),idle:values[3]+values[4]};
}
export function cpuPercent(before,after) {
  const delta=after.total-before.total,idle=after.idle-before.idle;
  return delta>0&&idle>=0?Math.max(0,Math.min(100,100*(delta-idle)/delta)):null;
}
export function memorySnapshot(text) {
  const fields=Object.fromEntries(text.split('\n').map(x=>/^([A-Za-z_]+):\s+(\d+)/.exec(x)).filter(Boolean).map(x=>[x[1],Number(x[2])*1024]));
  if(!(fields.MemTotal>0)||!Number.isFinite(fields.MemAvailable))throw Error('Memory sample unavailable');
  return {total:fields.MemTotal,used:fields.MemTotal-fields.MemAvailable,percent:100*(fields.MemTotal-fields.MemAvailable)/fields.MemTotal};
}
export function networkSnapshot(text,iface) {
  if(!/^[a-zA-Z0-9_.:-]{1,32}$/.test(iface))throw Error('Invalid network interface');
  const line=text.split('\n').find(x=>x.trim().startsWith(iface+':'));
  if(!line)throw Error('Network sample unavailable');
  const fields=line.slice(line.indexOf(':')+1).trim().split(/\s+/).map(Number);
  if(fields.length!==16||fields.some(x=>!Number.isFinite(x)||x<0))throw Error('Invalid network sample');
  return {rx:fields[0],tx:fields[8]};
}
export class Metrics {
  previous;
  async sample() {
    const procPath=process.env.METRICS_PROC_DIR||'/proc';
    const diskPath=process.env.METRICS_DISK_PATH||'/';
    const [cpu,memory,network,disk]=await Promise.all([
      readFile(join(procPath,'stat'),'utf8'),readFile(join(procPath,'meminfo'),'utf8'),
      readFile('/proc/net/dev','utf8'),statfs(diskPath)]);
    if(disk.blocks<=0||disk.bsize<=0)throw Error('Disk sample unavailable');
    const current={cpu:cpuSnapshot(cpu),network:networkSnapshot(network,process.env.NETWORK_INTERFACE||'eth0'),time:performance.now()};
    const elapsed=this.previous?(current.time-this.previous.time)/1000:0;
    const result={time:Date.now(),cpu:this.previous?cpuPercent(this.previous.cpu,current.cpu):null,
      memory:memorySnapshot(memory),disk:{total:disk.blocks*disk.bsize,used:(disk.blocks-disk.bfree)*disk.bsize,percent:100*(disk.blocks-disk.bfree)/disk.blocks},
      network:{rx:elapsed>0?Math.max(0,current.network.rx-this.previous.network.rx)/elapsed:null,
        tx:elapsed>0?Math.max(0,current.network.tx-this.previous.network.tx)/elapsed:null}};
    this.previous=current;return result;
  }
}
