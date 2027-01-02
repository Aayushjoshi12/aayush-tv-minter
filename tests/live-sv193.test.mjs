import test from "node:test";import assert from "node:assert/strict";
import {createRequire} from "node:module";import fs from "node:fs";
const {_test}=createRequire(import.meta.url)("../api/sources.js");
const H="Sydney Thunder",A="Perth Scorchers";
test("sv193 named channel plain stamp is not programme proof (Sydney wrong programme)",()=>{
 for(const kind of ["bintv","dami","cdnlivetv","huri"]){
  const src={kind,ref:kind==="cdnlivetv"?"Sky Sport 1||NZ":"https://example.com/chan.m3u8",
   _channel:"Sky Sport 1",_programme:H+" vs "+A};
  assert.equal(_test.hasProgrammeProof(src,H,A,"cricket"),false,kind);
  assert.equal(_test.identityOk(src,H,A,"cricket"),false,kind);
 }
 // event-specific refs keep proof
 assert.equal(_test.identityOk({kind:"fx1",ref:"https://matchora.pro/embed/match/2620657?ch=1",_channel:"Sky Sport 1",_programme:H+" vs "+A},H,A,"cricket"),true);
 assert.equal(_test.identityOk({kind:"livetv",ref:"https://livetv.sx/gowm.php?lid=1&eid=2",_programme:"Abahani vs Fortis"},"Abahani","Fortis","football"),true);
 // no channel named: event-row assignment still counts
 assert.equal(_test.hasProgrammeProof({kind:"dami",ref:"https://example.com/e?id=9",_programme:H+" vs "+A},H,A,"cricket"),true);
 // verified schedule proof still counts on a named channel
 const now=Math.floor(Date.now()/1000);
 assert.equal(_test.hasProgrammeProof({kind:"bintv",ref:"https://example.com/x.m3u8",_channel:"Star Sports 1",_programme:H+" vs "+A,_programmeProof:"star-cricket-event",_proofStart:now-600,_proofUntil:now+3600},H,A,"cricket"),true);
});
test("sv193 peer channel copies demote, event refs stamp",()=>{
 const pm={home:H,away:A};
 for(const kind of ["bintv","dami","huri"]){
  const s=_test.peerSource({kind,ref:"https://example.com/chan.m3u8",proof:3,...(kind==="huri"?{ck:"abc123"}:{})},pm);
  assert.equal(s.manualOnly,true,kind);assert.equal(s._programme,undefined,kind);
 }
 const ok=_test.peerSource({kind:"livetv",ref:"https://livetv.sx/gowm.php?lid=1&eid=2",proof:3},pm);
 assert.equal(ok._programme,H+" vs "+A);assert.equal(ok.manualOnly,undefined);
});
test("sv193 stale59: edge fresh is remaining life, root wrangler + build stamp",async()=>{
 const {storeDecision}=await import("../worker/src/cache.js");
 const snap=new Date(Date.now()-40000).toISOString();
 const body=new TextEncoder().encode(JSON.stringify({matches:[1],snapshotAt:snap,ageSec:40,stale:true}));
 const resp=new Response(body,{status:200,headers:{"content-type":"application/json"}});
 const d=storeDecision(resp,{fresh:15,swr:60,sie:120,maxBytes:1e6,degradeShorten:true,restamp:true},body);
 assert.equal(d.fresh,1);
 const root=fs.readFileSync(new URL("../wrangler.toml",import.meta.url),"utf8");
 assert.match(root,/main = "worker\/src\/index\.js"/);
 const idx=fs.readFileSync(new URL("../worker/src/index.js",import.meta.url),"utf8");
 assert.match(idx,/BUILD = "sv193"/);assert.match(idx,/x-atv-build/);
 const site=process.env.HOME+"/workspace/live-sv191/site/";
 assert.match(fs.readFileSync(site+"streams.html","utf8"),/__streamsSv=57/);
 assert.match(fs.readFileSync(site+"stream.html","utf8"),/20270102k/);
});
