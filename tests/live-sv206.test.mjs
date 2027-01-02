import test from "node:test"; import assert from "node:assert/strict"; import fs from "node:fs";
test("sv206 live window not short loop, heartbeat live, mpd static nodur probes",()=>{
 const s=fs.readFileSync(new URL("../api/sources.js",import.meta.url),"utf8");
 assert.match(s,/live:live\?1:0/); assert.match(s,/sv206 static no-duration/);
 assert.match(s,/shortFinite\(mediaBody\)/); // ENDLIST/VOD loop still dead
 const w=fs.readFileSync(new URL("../worker/src/index.js",import.meta.url),"utf8");
 assert.match(w,/BUILD = "sv207"/);
});
