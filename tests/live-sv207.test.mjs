import test from "node:test"; import assert from "node:assert/strict"; import fs from "node:fs";
test("sv207 Bournemouth identity gate segment!=programme",()=>{
 const s=fs.readFileSync(new URL("../api/sources.js",import.meta.url),"utf8");
 assert.match(s,/function identityProof/); assert.match(s,/applyIdentityGate/);
 assert.match(s,/\['tvapp','footybite','pit'\]\.includes\(src\.kind\)\) return false/);
 const w=fs.readFileSync(new URL("../worker/src/index.js",import.meta.url),"utf8");
 assert.match(w,/BUILD = "sv207"/);
});
