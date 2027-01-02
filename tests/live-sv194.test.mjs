import test from "node:test";import assert from "node:assert/strict";
import {createRequire} from "node:module";import fs from "node:fs";
const {_test}=createRequire(import.meta.url)("../api/sources.js");
const H="Adelaide 36ers",A="South East Melbourne Phoenix";
test("sv194 exact auto only event-ref/segment/schedule",()=>{
 // event-id refs restored (sv193 made every live card Try unverified)
 for(const src of [
  {kind:"dami",ref:"https://ondemand.st/embed/?id=nbl%2F2027-01-02%2Fadl-pnx_1"},
  {kind:"dami",ref:"https://ondemand.st/embed/?id=tsdb-123"},
  {kind:"livetv",ref:"https://livetv.sx/gowm.php?lid=1&eid=2"},
  {kind:"fx1",ref:"https://x.test/embed/match/123?ch=1"},
  {kind:"ppv",ref:"https://x.test/embed/2027-01-02/adelaide-vs-phoenix/1"},
  {kind:"pit",ref:"12345"},{kind:"tvapp",ref:"12345"},
  {kind:"bintv",ref:"https://x.test/chan.m3u8",segmentProven:true,proof:0},
 ]) assert.equal(_test.exactAutoProof(src,H,A),true,src.kind+" "+src.ref);
 // named generic channel / shell proof is NOT exact auto
 for(const src of [
  {kind:"bintv",ref:"https://x.test/chan.m3u8",_channel:"Sky Sport 1",_programme:H+" vs "+A,proof:3},
  {kind:"dami",ref:"https://ondemand.st/player/hls/?v=1&name=HT+Spor",_channel:"HT Spor",proof:2},
  {kind:"cdnlivetv",ref:"Tennis Channel HD US||",proof:2},
  {kind:"bintv",ref:"https://x.test/chan.m3u8",segmentProven:true,_conflict:true},
 ]) assert.equal(_test.exactAutoProof(src,H,A),false,src.kind+" "+src.ref);
});
test("sv194 dedupe: event-ref/segment clears demotion, shell does not",()=>{
 const ev=_test.dedupeSources([
  {kind:"dami",ref:"https://ondemand.st/embed/?id=adl-pnx_1",proof:3,channel:true,manualOnly:true,auto:false},
  {kind:"dami",ref:"https://ondemand.st/embed/?id=adl-pnx_1",proof:3}]);
 assert.equal(ev[0].manualOnly,undefined);
 const seg=_test.dedupeSources([
  {kind:"bintv",ref:"https://x.test/chan.m3u8",proof:3,channel:true,manualOnly:true,auto:false},
  {kind:"bintv",ref:"https://x.test/chan.m3u8",proof:0,segmentProven:true}]);
 assert.equal(seg[0].manualOnly,undefined);assert.equal(seg[0].segmentProven,true);
 const shell=_test.dedupeSources([
  {kind:"cdnlivetv",ref:"Tennis Channel HD US||",proof:3,channel:true,manualOnly:true,auto:false},
  {kind:"cdnlivetv",ref:"Tennis Channel HD US||",proof:2}]);
 assert.equal(shell[0].manualOnly,true);
});
test("sv194 peer event-id stamps programme, channel demotes",()=>{
 const pm={home:H,away:A};
 const ok=_test.peerSource({kind:"dami",ref:"https://ondemand.st/embed/?id=adl-pnx_1",proof:3},pm);
 assert.equal(ok._programme,H+" vs "+A);assert.equal(ok.manualOnly,undefined);
 const no=_test.peerSource({kind:"bintv",ref:"https://x.test/chan.m3u8",proof:3,ck:"abc"},pm);
 assert.equal(no.manualOnly,true);
});
test("sv194 stale max49 + markers",async()=>{
 assert.equal(_test.LIST_TTL_MS,20000);
 const {policyFor}=await import("../worker/src/cache.js");
 const pol=policyFor(new URL("https://x.test/api/sources?list=1"));
 assert.ok(pol.fresh+pol.swr<=35,JSON.stringify(pol));
 const idx=fs.readFileSync(new URL("../worker/src/index.js",import.meta.url),"utf8");
 assert.match(idx,/BUILD = "sv194"/);
 const site=process.env.HOME+"/workspace/live-sv194/site/";
 assert.match(fs.readFileSync(site+"streams.html","utf8"),/__streamsSv=58/);
 assert.match(fs.readFileSync(site+"stream.html","utf8"),/20270102l/);
 assert.match(fs.readFileSync(site+"streams.html","utf8"),/sv194 segment clears demotion/);
});
