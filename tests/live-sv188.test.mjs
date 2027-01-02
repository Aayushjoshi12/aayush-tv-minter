import test from "node:test";import assert from "node:assert/strict";
import {createRequire} from "node:module";import fs from "node:fs";
const {_test}=createRequire(import.meta.url)("../api/sources.js");
const src=(k,r)=>({kind:k,ref:r,proof:1});
const m=(h,a,st="upcoming")=>({home:h,away:a,league:"Premier League",sport:"football",status:st,startTs:Math.floor(Date.now()/1000)+3600,sources:[src("fx1",h)]});
test("sv188 stabilize keeps one-build vanished card, drops finished/old",()=>{
 const prev={ts:Date.now(),data:{matches:[m("Arsenal","Chelsea"),m("Old","Gone","finished")]}};
 const out=_test.stabilizeSnapshot(prev,{matches:[m("Liverpool","Everton")]});
 assert.equal(out.matches.length,2);
 assert.ok(out.matches.some(x=>x.home==="Arsenal"));
 assert.equal(_test.LIST_TTL_MS,20000);
 const stale=_test.stabilizeSnapshot({ts:Date.now()-999999,data:prev.data},{matches:[m("Liverpool","Everton")]});
 assert.equal(stale.matches.length,1);
});
test("sv188 frontend speed markers",()=>{
 const root=process.env.HOME+"/workspace/live-sv188/site/";
 const st=fs.readFileSync(root+"stream.html","utf8");
 const ss=fs.readFileSync(root+"streams.html","utf8");
 assert.match(st,/20270102f/);assert.match(ss,/__streamsSv=52/);
 assert.match(st,/Worker\+Azure resolve race/);
 assert.match(st,/maxBufferLength: 12/);
 assert.match(st,/RACE_DEADLINE_MS = 8000/);
 assert.match(ss,/gen < 30000/);
});
