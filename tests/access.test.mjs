import test from 'node:test';import assert from 'node:assert/strict';
import {generateKeyPairSync,sign} from 'node:crypto';
import {verifyAccess} from '../access.mjs';
test('management access fails closed and validates issuer, audience, expiry and signature',async t=>{
 const pair=generateKeyPairSync('rsa',{modulusLength:2048}),team='felix-test.cloudflareaccess.com',aud='expected-audience';
 const publicKey=pair.publicKey.export({format:'jwk'});publicKey.kid='fixture-key';
 let requests=0;t.mock.method(globalThis,'fetch',async url=>{assert.equal(url,`https://${team}/cdn-cgi/access/certs`);requests++;return Response.json({keys:[publicKey]});});
 const now=Math.floor(Date.now()/1000);
 function token(override={},privateKey=pair.privateKey){const h=Buffer.from(JSON.stringify({alg:'RS256',kid:'fixture-key'})).toString('base64url');const b=Buffer.from(JSON.stringify({iss:`https://${team}`,aud:[aud],iat:now,exp:now+120,...override})).toString('base64url');return h+'.'+b+'.'+sign('RSA-SHA256',Buffer.from(h+'.'+b),privateKey).toString('base64url');}
 assert.equal(await verifyAccess(undefined,team,aud),false);assert.equal(await verifyAccess(token(),'',aud),false);
 assert.equal(await verifyAccess(token(),team,aud),true);
 for(const change of [{iss:'https://wrong.cloudflareaccess.com'},{aud:['wrong']},{exp:now-1},{nbf:now+300}])assert.equal(await verifyAccess(token(change),team,aud),false);
 const other=generateKeyPairSync('rsa',{modulusLength:2048});assert.equal(await verifyAccess(token({},other.privateKey),team,aud),false);assert.equal(requests,1);
});
