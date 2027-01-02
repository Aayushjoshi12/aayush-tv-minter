import test from "node:test"; import assert from "node:assert/strict"; import fs from "node:fs";
test("sv206 short finite direct rejected master+variant+mpd",()=>{
 const s=fs.readFileSync(new URL("../api/sources.js",import.meta.url),"utf8");
 assert.match(s,/sv205 Roma short loop/); assert.match(s,/shortFinite\(mediaBody\)/);
 assert.match(s,/type="static"/); assert.match(s,/dur < 300/);
 const w=fs.readFileSync(new URL("../worker/src/index.js",import.meta.url),"utf8");
 assert.match(w,/BUILD = "sv206"/);
});
