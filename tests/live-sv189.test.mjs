import test from "node:test";import assert from "node:assert/strict";
import {createRequire} from "node:module";import fs from "node:fs";
const {_test}=createRequire(import.meta.url)("../api/sources.js");
const rows=(kind,n,extra=[])=>Array.from({length:n},(_,i)=>({home:"H"+kind+i,away:"A"+i,status:"upcoming",sources:[{kind,ref:"r"+i}]} )).concat(extra);
test("sv189 degraded guard: stale prev never blocks, kind flap with total held ok",()=>{
 const prev={ts:Date.now()-319000,data:{matches:rows("ppv",35,rows("fx1",241))}};
 assert.equal(_test.snapshotDegraded(prev,{matches:rows("ppv",10,rows("fx1",271))}),false);
 const fresh={ts:Date.now(),data:{matches:rows("ppv",35,rows("fx1",241))}};
 assert.equal(_test.snapshotDegraded(fresh,{matches:rows("ppv",10,rows("fx1",271))}),false); // total held
 assert.equal(_test.snapshotDegraded(fresh,{matches:rows("fx1",100)}),true); // real collapse
});
test("sv189 footybite shell prerollRisk, segmentProven clean",()=>{
 assert.equal(_test.annotateProof({kind:"footybite",ref:"x"},3,false).prerollRisk,true);
 assert.equal(_test.annotateProof({kind:"tvapp",ref:"x"},0,true).prerollRisk,undefined);
 assert.equal(_test.annotateProof({kind:"tvapp",ref:"x"},0,true).segmentProven,true);
});
test("sv189 frontend markers",()=>{
 const root=process.env.HOME+"/workspace/live-sv189/site/";
 const st=fs.readFileSync(root+"stream.html","utf8"),ss=fs.readFileSync(root+"streams.html","utf8"),ix=fs.readFileSync(root+"index.html","utf8");
 assert.match(st,/20270102g/);assert.match(ss,/__streamsSv=53/);assert.match(ix,/__streamsSv!==53/);
 assert.match(ss,/sv189 watchdog/);assert.match(st,/hard cap 12s/);
 assert.match(st,/sv189 Adelaide/);assert.match(st,/ad channel never locks/);
});
