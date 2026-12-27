// Compatibility checks only: local in-memory mail transport and local data.
// This never sends email, notifications or requests to external monitor targets.
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {mkdtemp,writeFile,readFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
const runtime=resolve(process.argv[2]);
const require=createRequire(join(runtime,'package.json'));
const work=await mkdtemp(join(tmpdir(),'felix-kuma-compat-'));
try {
 const protobuf=require('protobufjs');
 const root=protobuf.parse('syntax="proto3"; message Sample { string name=1; int32 count=2; }').root;
 const type=root.lookupType('Sample'),decoded=type.decode(type.encode({name:'local',count:42}).finish());
 assert.equal(decoded.name,'local');assert.equal(decoded.count,42);
 const tar=require('tar');await writeFile(join(work,'sample.txt'),'archive check');
 await tar.c({cwd:work,file:join(work,'sample.tar')},['sample.txt']);
 const {mkdir}=await import('node:fs/promises');await mkdir(join(work,'out'));
 await tar.x({cwd:join(work,'out'),file:join(work,'sample.tar')});
 assert.equal(await readFile(join(work,'out/sample.txt'),'utf8'),'archive check');
 const mail=require('nodemailer').createTransport({jsonTransport:true});
 const result=await mail.sendMail({from:'local@example.invalid',to:'local@example.invalid',subject:'Local check',text:'not delivered'});
 assert.equal(JSON.parse(result.message).subject,'Local check');
 const {Liquid}=require('liquidjs');assert.equal(await new Liquid().parseAndRender('Hello {{ name }}',{name:'local'}),'Hello local');
 assert.equal(require('qs').parse('a[b]=ok').a.b,'ok');
 assert.deepEqual(require('lodash').uniq([1,1,2]),[1,2]);
 assert.ok(require('glob').sync('package.json',{cwd:runtime}).includes('package.json'));
 const pool=require('mysql2/promise').createPool({host:'127.0.0.1',port:1});await pool.end();
 assert.equal(typeof require('@grpc/grpc-js').Server,'function');
 assert.equal(typeof require('ws').WebSocketServer,'function');
 for(const file of ['server/monitor-types/grpc.js','server/notification-providers/smtp.js'])require(join(runtime,file));
 console.log('Kuma protobuf, archive, local mail, templates, parsing and monitor modules passed.');
} finally {await rm(work,{recursive:true,force:true});}
