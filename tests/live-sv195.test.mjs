import test from "node:test";import assert from "node:assert/strict";
import {createRequire} from "node:module";import fs from "node:fs";
const {_test}=createRequire(import.meta.url)("../api/sources.js");
const src=(kind,ref,extra={})=>({kind,ref,proof:3,...extra});
test("sv195 Brighton: huri in list top6, fx1 x2 does not crowd",()=>{
 const [m]=_test.dedupeMatchList([{home:"Brighton and Hove Albion",away:"Manchester United",
  league:"Premier League",sport:"football",status:"upcoming",startTs:1798893000,sources:[
   src("tvapp","34357",{native:true}),src("sf","manchester-united-vs-brighton",{prerollRisk:true}),
   src("footybite","1557550",{native:true,prerollRisk:true}),
   src("fx1","https://x.test/embed/match/1?ch=1",{native:true,prerollRisk:true}),
   src("fx1","https://x.test/embed/match/1?ch=2",{native:true,prerollRisk:true}),
   src("pit","104494",{prerollRisk:true}),src("ppv","https://x.test/embed/2027-01-02/brighton-vs-man-united/1"),
   src("reed","https://x.test/embed/brighton-vs-man-united"),
   src("huri","https://embed.test/brighton",{channel:true,manualOnly:true,auto:false,prerollRisk:true}),
  ]}]);
 assert.equal(m.sources.length,6);
 assert.ok(m.sources.some(s=>s.kind==="huri"),m.sources.map(s=>s.kind).join(","));
});
test("sv195 diverseCap round-robin + huri reserve never displaces proof0",()=>{
 const list=[src("fx1","a"),src("fx1","b"),src("sf","c"),src("pit","d"),src("ppv","e"),src("reed","f"),src("huri","g")];
 const kinds=_test.diverseCap(list,6,2).map(s=>s.kind);
 assert.ok(kinds.includes("huri")&&kinds.filter(k=>k==="fx1").length===1,kinds.join(","));
 const proven=["tvapp","sf","footybite","bintv","fx1","pit"].map((k,i)=>src(k,"p"+i,{proof:0,segmentProven:true}));
 const out=_test.diverseCap([...proven,src("huri","h")],6,2);
 assert.ok(!out.some(s=>s.kind==="huri"),"proof0 slots kept");
});
test("sv195 stale is snapshot age only, degraded separate",async()=>{
 const now=Date.now();
 const fresh=await _test.revalidateSnapshot({matches:[],degraded:true,
  fetchedAt:new Date(now).toISOString(),dataAt:new Date(now-1560000).toISOString()},true,now);
 assert.equal(fresh.stale,false);assert.equal(fresh.degraded,true);assert.equal(fresh.ageSec,0);
 const old=await _test.revalidateSnapshot({matches:[],degraded:false,
  fetchedAt:new Date(now-40000).toISOString(),dataAt:new Date(now-40000).toISOString()},true,now-40000);
 assert.equal(old.stale,true);
});
test("sv195 markers",()=>{
 const idx=fs.readFileSync(new URL("../worker/src/index.js",import.meta.url),"utf8");
 assert.match(idx,/BUILD = "sv206"/);
 const site=process.env.HOME+"/workspace/live-sv194/site/";
 assert.match(fs.readFileSync(site+"streams.html","utf8"),/__streamsSv=61/);
 assert.match(fs.readFileSync(site+"streams.html","utf8"),/sv195 huri top6/);
 assert.match(fs.readFileSync(site+"stream.html","utf8"),/20270102o/);
 assert.match(fs.readFileSync(site+"stream.html","utf8"),/case 'huri': return 5\.5/);
});
