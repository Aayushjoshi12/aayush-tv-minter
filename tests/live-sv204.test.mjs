import test from "node:test"; import assert from "node:assert/strict"; import fs from "node:fs"; import {createRequire} from "node:module";
const require=createRequire(import.meta.url); const api=require("../api/sources.js"); const T=api._test;
test("sv204 exact direct first over wrong channel",()=>{
 const out=T.sortProofRank([
  {kind:"bintv",ref:"chan",proof:2,native:true,prerollRisk:true},
  {kind:"livetv",ref:"https://livetv.sx/gowm.php?eid=1",proof:3,native:true,prerollRisk:true,exact:true}]);
 assert.equal(out[0].kind,"livetv");
});
test("sv204 finished duplicate upcoming dropped",()=>{
 const now=Math.floor(Date.now()/1000);
 const out=T.dedupeMatchList([
  {home:"Girona FC",away:"CE Sabadell",sport:"football",league:"LaLiga 2",status:"finished",startTs:now-7200,sources:[{kind:"livetv",ref:"https://livetv.sx/gowm.php?eid=1",proof:3}]},
  {home:"Girona FC",away:"CE Sabadell",sport:"football",league:"LaLiga 2",status:"upcoming",startTs:now+7200,sources:[{kind:"bintv",ref:"chan",proof:3}]}]);
 assert.equal(out.length,1); assert.notEqual(out[0].status,"upcoming");
});
test("sv204 markers",()=>{const s=fs.readFileSync(new URL("../api/sources.js",import.meta.url),"utf8");assert.match(s,/sv204 direct exact/);});
