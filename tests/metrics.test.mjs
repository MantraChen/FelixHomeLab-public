import test from 'node:test';import assert from 'node:assert/strict';
import { mkdtemp,rm,statfs,writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {Metrics,cpuSnapshot,cpuPercent,memorySnapshot,networkSnapshot} from '../metrics.mjs';
test('CPU excludes guest double-counting and computes interval usage',()=>{
 const a=cpuSnapshot('cpu  100 10 30 800 20 5 10 5 50 0\ncpu0 1 2');
 const b=cpuSnapshot('cpu  120 10 40 860 25 5 15 5 60 0');
 assert.equal(a.total,980);assert.equal(cpuPercent(a,b),35);assert.equal(cpuPercent(a,a),null);
});
test('memory uses available memory rather than treating cache as used',()=>{
 const m=memorySnapshot('MemTotal: 1000 kB\nMemAvailable: 600 kB\nMemFree: 200 kB');assert.equal(m.percent,40);assert.equal(m.used,409600);
 assert.throws(()=>memorySnapshot('MemFree: 10 kB'));
});
test('traffic uses only the configured physical interface and rejects missing samples',()=>{
 const source='Inter-| Receive\nlo: 99 1 0 0 0 0 0 0 99 1 0 0 0 0 0 0\nens3: 1000 1 0 0 0 0 0 0 2000 1 0 0 0 0 0 0';
 assert.deepEqual(networkSnapshot(source,'ens3'),{rx:1000,tx:2000});assert.throws(()=>networkSnapshot(source,'eth0'));assert.throws(()=>networkSnapshot(source,'; command'));
});

test('the portal samples explicit host CPU, memory and disk sources', { skip: process.platform !== 'linux' }, async t=>{
 const fixture=await mkdtemp(join(tmpdir(),'felix-host-metrics-'));
 t.after(()=>rm(fixture,{recursive:true,force:true}));
 const inputs={METRICS_PROC_DIR:fixture,METRICS_DISK_PATH:'/dev/shm',NETWORK_INTERFACE:'lo'};
 const old=Object.fromEntries(Object.keys(inputs).map(key=>[key,process.env[key]]));
 t.after(()=>{
  for(const [key,value] of Object.entries(old)){
   if(value===undefined)delete process.env[key]; else process.env[key]=value;
  }
 });
 Object.assign(process.env,inputs);
 await Promise.all([
  writeFile(join(fixture,'stat'),'cpu  100 10 30 800 20 5 10 5 50 0\n'),
  writeFile(join(fixture,'meminfo'),'MemTotal: 1000 kB\nMemAvailable: 600 kB\n'),
 ]);
 const metrics=new Metrics();
 const sample=await metrics.sample();
 const expected=await statfs('/dev/shm');
 assert.equal(sample.disk.total,expected.blocks*expected.bsize);
 assert.equal(sample.memory.total,1024000);
 await writeFile(join(fixture,'stat'),'cpu  120 10 40 860 25 5 15 5 60 0\n');
 assert.equal((await metrics.sample()).cpu,35);
});
