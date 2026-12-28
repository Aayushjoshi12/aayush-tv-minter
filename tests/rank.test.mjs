import assert from 'node:assert';
import fs from 'node:fs';
const s=fs.readFileSync(new URL('../api/sources.js',import.meta.url),'utf8');
// direct proof/soft tiers before embed shell tiers
assert.match(s,/fx1: 3\.6/); assert.match(s,/hls: 3\.8/); assert.match(s,/dash: 3\.9/);
assert.match(s,/native:true,tier:0/); // fx1 playing direct
assert.ok(!/tier:r\.v==='good'\?1:2/.test(s),'no embed tier1');
assert.match(s,/proof:x\.tier/);
console.log('rank tests ok');
