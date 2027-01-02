import test from "node:test"; import assert from "node:assert/strict"; import fs from "node:fs";
const src=fs.readFileSync(new URL("../api/sources.js",import.meta.url),"utf8");
test("sv203 aura mirror race",()=>{assert.match(src,/AURASPORTS_API_MIRROR/);assert.match(src,/Promise\.any\(\[_auraFetch/);});
