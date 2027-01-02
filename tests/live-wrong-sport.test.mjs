import test from "node:test";import assert from "node:assert/strict";
import {createRequire} from "node:module";
const {_test}=createRequire(import.meta.url)("../api/sources.js");
test("ski channel never identity/demotable on A-League football",()=>{
 const src={kind:"bintv",ref:"https://x/live.mpd",_channel:"Eurosport Ski Jumping"};
 assert.equal(_test.identityOk(src,"Western Sydney Wanderers","Adelaide United","football"),false);
 assert.equal(_test.identityDemotable(src,"Western Sydney Wanderers","Adelaide United","football"),false);
});
test("generic channel demoted manual-only fields via conflict demotion",()=>{
 const out=_test.applyConflictDemotion([
  {home:"Western Sydney Wanderers",away:"Adelaide United",sport:"football",status:"live",startTs:1,sources:[{kind:"bintv",ref:"a",ck:"same",proof:3,channel:true}]},
  {home:"Ski Jumping",away:"World Cup",sport:"winter-sports",status:"live",startTs:1,sources:[{kind:"bintv",ref:"b",ck:"same",proof:3,channel:true}]},
 ]);
 const w=out.find(m=>m.home.includes("Western"));
 assert.equal(w.sources[0].manualOnly,true);assert.equal(w.sources[0].auto,false);
});
