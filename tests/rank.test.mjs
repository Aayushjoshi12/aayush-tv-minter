import assert from 'node:assert';
import fs from 'node:fs';
const s=fs.readFileSync(new URL('../api/sources.js',import.meta.url),'utf8');
// direct proof/soft tiers before embed shell tiers
assert.match(s,/fx1: 3\.6/); assert.match(s,/hls: 3\.8/); assert.match(s,/dash: 3\.9/);
assert.match(s,/native:true,tier:0/); // fx1 playing direct
assert.ok(!/tier:r\.v==='good'\?1:2/.test(s),'no embed tier1');
assert.match(s,/annotateProof\(x\.s,\s*x\.tier/); // proof via annotateProof (segmentProven/prerollRisk)
assert.match(s,/prerollRisk/); assert.ok(!/tier:nativeGuess\?1:3/.test(s),'cap/timeout never proof1');
console.log('rank tests ok');
