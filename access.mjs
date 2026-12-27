import {createPublicKey,verify} from 'node:crypto';
let keys=[],updated=0;
export async function verifyAccess(token,team=process.env.CF_ACCESS_TEAM,audience=process.env.CF_ACCESS_AUD){
 if(!team||!audience||!/^[a-z0-9-]+\.cloudflareaccess\.com$/.test(team)||typeof token!=='string'||token.length>8192)return false;
 try{
  const parts=token.split('.');if(parts.length!==3||parts.some(p=>! /^[A-Za-z0-9_-]+$/.test(p)))return false;
  const header=JSON.parse(Buffer.from(parts[0],'base64url')),claims=JSON.parse(Buffer.from(parts[1],'base64url'));
  const now=Date.now()/1000;
  if(header.alg!=='RS256'||typeof header.kid!=='string'||claims.iss!==`https://${team}`||!Array.isArray(claims.aud)||!claims.aud.includes(audience)||!(claims.exp>now)||!(claims.iat<=now+30)||(claims.nbf!==undefined&&claims.nbf>now+30))return false;
  if(Date.now()-updated>300000||!keys.some(k=>k.kid===header.kid)){
   const response=await fetch(`https://${team}/cdn-cgi/access/certs`,{signal:AbortSignal.timeout(3000),redirect:'error'});
   if(!response.ok)return false;const document=await response.json();keys=Array.isArray(document.keys)?document.keys:[];updated=Date.now();
  }
  const key=keys.find(k=>k.kid===header.kid&&k.kty==='RSA');if(!key)return false;
  return verify('RSA-SHA256',Buffer.from(parts[0]+'.'+parts[1]),createPublicKey({key,format:'jwk'}),Buffer.from(parts[2],'base64url'));
 }catch{return false;}
}
