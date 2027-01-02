import test from "node:test";import assert from "node:assert/strict";
import {createRequire} from "node:module";import fs from "node:fs";
const {_test}=createRequire(import.meta.url)("../api/sources.js");
const H="Sydney Thunder",A="Perth Scorchers";
test("sv191/193 event-row proof: fx1 event ref only, named channel manual",()=>{
 assert.equal(_test.identityOk({kind:"fx1",ref:"https://matchora.pro/embed/match/2620657?ch=636918",_channel:"Sky Sport 1",_programme:H+" vs "+A},H,A,"cricket"),true);
 for(const kind of ["bintv","dami"]){
  const src={kind,ref:"https://example.com/x.m3u8",_channel:"Sky Sport 1",_programme:H+" vs "+A};
  assert.equal(_test.identityOk(src,H,A,"cricket"),false,kind); // sv193 Sydney wrong programme
 }
 // no programme stamp: generic channel still manual-only identity fail
 assert.equal(_test.identityOk({kind:"bintv",ref:"https://example.com/x.m3u8",_channel:"Sky Sport 1"},H,A,"cricket"),false);
});
test("sv191 shared channel still conflicts despite programme stamp",()=>{
 const src={kind:"dami",ref:"https://ondemand.st/embed/?id=1",_channel:"Sky Sport 1",_programme:H+" vs "+A};
 const claims=new Map([["chan:sky sport 1",[{id:"other|fixture",live:true,startTs:0,sport:"cricket"}]]]);
 // conflictKey shape may differ; use exported key for the claim map
 const key=_test.conflictKey(src);
 claims.set(key,[{id:"other|fixture",live:true,startTs:0,sport:"cricket"}]);
 assert.equal(_test.conflictClash(claims,key,"mine|fixture",{live:true,startTs:0,sport:"cricket"},src,H,A,"cricket"),true);
 // verified schedule proof still bypasses
 const verified={...src,_programmeProof:"star-cricket-event",_proofStart:0,_proofUntil:Math.floor(Date.now()/1000)+3600};
 assert.equal(_test.conflictClash(claims,key,"mine|fixture",{live:true,startTs:0,sport:"cricket"},verified,H,A,"cricket"),false);
});
test("sv191 tvapp playlist rewrite + TS strip + allowlist",()=>{
 const seg="https://p19-common-sign.tiktokcdn-eu.com/x/y.image?sig=1";
 const out=_test.rewriteTvappPlaylist("#EXTM3U\n#EXTINF:6.7,\n"+seg+"\nhttps://evil.example.com/z.image\n");
 assert.match(out,/tvseg=1&mu=/);assert.match(out,/evil\.example\.com\/z\.image/);
 assert.equal(_test.tvSegUrlOk(new URL(seg)),true);
 assert.equal(_test.tvSegUrlOk(new URL("https://evil.example.com/z.image")),false);
 const ts=Buffer.alloc(188*3,0);ts[0]=0x47;ts[188]=0x47;ts[376]=0x47;
 const stripped=_test.stripTsPrefix(Buffer.concat([Buffer.from([0x89,0x50,0x4e,0x47,1,2,3]),ts]));
 assert.equal(stripped[0],0x47);assert.equal(stripped.length,ts.length);
});
test("sv191 frontend markers",()=>{
 const root=process.env.HOME+"/workspace/live-sv194/site/";
 const st=fs.readFileSync(root+"stream.html","utf8"),ss=fs.readFileSync(root+"streams.html","utf8"),ix=fs.readFileSync(root+"index.html","utf8");
 assert.match(st,/20270102o/);assert.match(ss,/__streamsSv=61/);assert.match(ix,/__streamsSv!==61/);
 assert.match(st,/sv191 Adelaide/);assert.match(st,/segmentProven \? 18000/);
});
