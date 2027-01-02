import test from "node:test";import assert from "node:assert/strict";
import {createRequire} from "node:module";
const {_test}=createRequire(import.meta.url)("../api/sources.js");
const src=(kind,ref)=>({kind,ref,proof:3});
test("generic BBL/D3 fold into exact, women alias dedupe",()=>{
 const now=Math.floor(Date.now()/1000);
 const out=_test.dedupeMatchList([
  {home:"Sydney Thunder",away:"Perth Scorchers",league:"Big Bash League",sport:"cricket",status:"live",startTs:now,sources:[src("fx1","a")]},
  {home:"BBL",away:"BBL",league:"Big Bash League",sport:"cricket",status:"live",startTs:now,sources:[src("bintv","b")]},
  {home:"D3 T20",away:"D3 T20",league:"D3 T20 Trophy",sport:"cricket",status:"live",startTs:now,sources:[src("bintv","c")]},
  {home:"Western Sydney Wanderers",away:"Adelaide United",league:"A-League Women",sport:"football",status:"live",startTs:now,sources:[src("bintv","d")]},
  {home:"Western Sydney (W)",away:"Adelaide United (W)",league:"",sport:"football",status:"live",startTs:now,sources:[src("livetv","e")]},
 ]);
 assert.equal(out.filter(m=>m.home==="BBL").length,0);
 assert.ok(out.find(m=>m.home==="Sydney Thunder").sources.length>=2);
 assert.equal(out.filter(m=>/Western Sydney/.test(m.home)).length,1);
 assert.ok(out.find(m=>/Western Sydney/.test(m.home)).sources.length>=2);
 // sv187: D3 generic no exact fixture: dropped, not a card
 assert.equal(out.filter(m=>m.home==="D3 T20").length,0);
});
