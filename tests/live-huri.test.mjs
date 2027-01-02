import test from "node:test";import assert from "node:assert/strict";
import {createRequire} from "node:module";import fs from "node:fs";
const {_test}=createRequire(import.meta.url)("../api/sources.js");

test("huri discovery shapes from 2 Jan 2027 MRET capture",()=>{
 assert.equal(_test.huriGridPath(
  '<script type="module" src="/_astro/GameGrid.astro_astro_type_script_index_0_lang.CGwWOMTd.js"></script>'),
  "/_astro/GameGrid.astro_astro_type_script_index_0_lang.CGwWOMTd.js");
 assert.equal(_test.huriDataChunk('import{a}from"./data.B9nFRfq5.js";'),
  "data.B9nFRfq5.js");
 const fc=_test.huriFeedConstants(
  "x=`/live/data.bin`,S=`"+ "A".repeat(43) + "=`,C=12");
 assert.equal(fc.path,"/live/data.bin");
 assert.equal(fc.keyB64.length,44);
});

test("sv193 huri channel-labelled link manual-only, unlabelled passes",()=>{
 const links=_test.huriLinks({zones:[{links:[
  {label:"Sky Sports HD",url:"https://embed.example/watch/123"},
  {label:"HD",url:"https://embed.example/watch/456"},
 ]}]});
 assert.equal(links[0].channel,"Sky Sports");
 const src={kind:"huri",ref:links[0].url,iframe:links[0].url,
  _channel:links[0].channel,
  _programme:"Brighton & Hove Albion vs Man United"};
 assert.equal(_test.identityOk(src,"Brighton & Hove Albion","Man United","football"),false); // sv193 named channel, plain stamp
 assert.equal(_test.identityOk({...src,_channel:""},"Brighton & Hove Albion","Man United","football"),true);
 // Wrong fixture still rejected.
 assert.equal(_test.identityOk(src,"Arsenal","Chelsea","football"),false);
 // Collector must stamp the proof, not just the test fixture.
 const be=fs.readFileSync(new URL("../api/sources.js",import.meta.url),"utf8");
 assert.match(be,/_programme: home \+ " vs " \+ away/);
});

test("huri links null until published yields no links",()=>{
 assert.deepEqual(_test.huriLinks({zones:[{id:"everest",links:null}]}),[]);
});
