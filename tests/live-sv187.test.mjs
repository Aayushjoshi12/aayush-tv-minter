import test from "node:test";import assert from "node:assert/strict";
import {createRequire} from "node:module";import fs from "node:fs";
const {_test}=createRequire(import.meta.url)("../api/sources.js");
const src=(kind,ref)=>({kind,ref,proof:3});
test("sv187 generic D3/Live-event no exact dropped, exact kept",()=>{
 const now=Math.floor(Date.now()/1000);
 const out=_test.dedupeMatchList([
  {home:"D3 T20 Trophy",away:"Live event",league:"D3 T20 Trophy",sport:"cricket",status:"live",startTs:now,sources:[src("bintv","c")]},
  {home:"Sydney Thunder",away:"Perth Scorchers",league:"Big Bash League",sport:"cricket",status:"live",startTs:now,sources:[src("fx1","a")]},
 ]);
 assert.equal(out.length,1);assert.equal(out[0].home,"Sydney Thunder");
});
test("sv187 age from build not oldest leg; frontend labels",()=>{
 const be=fs.readFileSync(new URL("../api/sources.js",import.meta.url),"utf8");
 assert.match(be,/generatedAt: new Date\(builtMs\)/);
 assert.match(be,/dataAgeSec/);
 const fe=fs.readFileSync(process.env.HOME+"/workspace/live-redesign-20270102/site/streams.html","utf8");
 assert.match(fe,/Try unverified server/);
 assert.match(fe,/lvAllManualOnly/);
 assert.match(fe,/heroLive = settledTotal \? settledLive/);
 assert.match(fe,/aggGenAt > 60000/);
 assert.match(fe,/__streamsSv=51/);
});
