import test from "node:test";import assert from "node:assert/strict";
import {createRequire} from "node:module";import fs from "node:fs";
const {_test}=createRequire(import.meta.url)("../api/sources.js");

test("sv197 daddy sport mapping never defaults to football",()=>{
  assert.equal(_test.daddySportForTitle("🏉 england - premiership rugby : a vs b",""),"rugby");
  assert.equal(_test.daddySportForTitle("🏐 italy - superlega : a vs b",""),"volleyball");
  assert.equal(_test.daddySportForTitle("🏈 nfl : a vs b",""),"american-football");
  assert.equal(_test.daddySportForTitle("🤾 handball : a vs b",""),"handball");
  assert.equal(_test.daddySportForTitle("🥊 boxing : a vs b",""),"fighting");
  assert.equal(_test.daddySportForTitle("⚽ england - premier league : a vs b",""),"football");
  assert.equal(_test.daddySportForTitle("🎭 mystery : a vs b",""),"");
});

test("sv197 daddy title parse colon + dash forms, flags stripped",()=>{
  const a=_test.parseDaddyTitle("🏉 england - premiership rugby : Saracens vs Bath Rugby 23:59");
  assert.equal(a.sport,"rugby");assert.equal(a.home,"Saracens");assert.equal(a.away,"Bath Rugby");
  const b=_test.parseDaddyTitle("⚽ australia - a-league men – Sydney FC vs Brisbane Roar 23:59");
  assert.equal(b.sport,"football");assert.equal(b.home,"Sydney FC");assert.equal(b.away,"Brisbane Roar");
  assert.match(b.league,/a-league/i);
});

test("sv197 daddy schedule final origin + channel names",()=>{
  const html='<div data-title="🏉 england - premiership rugby : Saracens vs Bath Rugby 23:59">'
    +'<div class="schedule__channels">'
    +'<a href="/watch.php?id=15" title="Hub Premier 2">x</a>'
    +'<a href="/watch.php?id=0" title="Placeholder">x</a>'
    +'<a href="/watch.php?id=109" title="Peacock USA">x</a></div></div>';
  const rows=_test.parseDaddySchedule(html,"https://dlstreams.pk/");
  assert.equal(rows.length,1);
  assert.equal(rows[0].origin,"https://dlstreams.pk");
  assert.deepEqual(rows[0].channels.map(c=>c.name),["Hub Premier 2","Peacock USA"]);
  assert.equal(_test.isDaddy({kind:"iframe",ref:"https://dlstreams.pk/stream/stream-15.php"}),true);
});

test("sv197 ppv mirror reconstructs iframe from uri_name only",()=>{
  const now=Math.floor(Date.now()/1000);
  const data={streams:[{category:"Football",streams:[
    {name:"Arsenal vs. Ipswich Town",tag:"Premier League",uri_name:"laliga/2027-01-02/lev-val",
     iframe:"/",starts_at:now-600,ends_at:now+3600},
    {name:"Bad vs Row",tag:"X",uri_name:"../evil",iframe:"/",starts_at:now-600,ends_at:now+3600},
    {name:"Chan vs Nel",tag:"24/7",uri_name:"247-x",iframe:"/",always_live:true,starts_at:now-600},
  ]}]};
  const out=_test.ppvEntries(data,true);
  assert.equal(out.length,1);
  assert.equal(out[0].src.ref,"https://streamer.st/embed/laliga/2027-01-02/lev-val");
  assert.equal(_test.ppvEntries(data,false).length,0);
});

test("sv197 listed live must play gate",()=>{
  const manual={home:"A",away:"B",status:"live",sources:[{kind:"dami",manualOnly:true,channel:true,auto:false}]};
  const auto={home:"C",away:"D",status:"live",sources:[{kind:"fx1",proof:3}]};
  const soon={home:"E",away:"F",status:"upcoming",sources:[{kind:"dami",manualOnly:true}]};
  const proven={home:"G",away:"H",status:"live",sources:[{kind:"cdnlivetv",programmeProven:true}]};
  const out=_test.listedLivePlayable([manual,auto,soon,proven]);
  assert.deepEqual(out.map(m=>m.home),["C","E","G"]);
});

test("sv197 schedule proof window + exact auto",()=>{
  const now=Math.floor(Date.now()/1000);
  const src={kind:"cdnlivetv",ref:"Sky||",_channel:"Sky",
    _programme:"Arsenal vs Ipswich Town",_programmeProof:"daddy-schedule",
    _proofStart:now-600,_proofUntil:now+3600,programmeProven:true};
  assert.equal(_test.hasProgrammeProof(src,"Arsenal","Ipswich Town","football"),true);
  assert.equal(_test.exactAutoProof(src,"Arsenal","Ipswich Town"),true);
  const stale={...src,_proofUntil:now-7200};
  assert.equal(_test.hasProgrammeProof(stale,"Arsenal","Ipswich Town","football"),false);
  const peer=_test.peerSource({kind:"cdnlivetv",ref:"Sky||",programmeProven:true,proof:3},
    {home:"Arsenal",away:"Ipswich Town"});
  assert.equal(peer.manualOnly,undefined);
});

test("sv197 markers",()=>{
  const idx=fs.readFileSync(new URL("../worker/src/index.js",import.meta.url),"utf8");
  assert.match(idx,/BUILD = "sv200"/);
  const site=process.env.HOME+"/workspace/live-sv194/site/";
  assert.match(fs.readFileSync(site+"streams.html","utf8"),/__streamsSv=61/);
  assert.match(fs.readFileSync(site+"streams.html","utf8"),/listed-live-must-play/);
  assert.match(fs.readFileSync(site+"stream.html","utf8"),/20270102o/);
  assert.match(fs.readFileSync(site+"index.html","utf8"),/__streamsSv!==61/);
});
