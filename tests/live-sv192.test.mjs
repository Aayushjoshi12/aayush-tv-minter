import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
const { peerSource, identityOk } = require("../api/sources.js")._test;

const pm = { home: "Abahani", away: "Fortis" };

test("sv192 peer livetv event-row gets programme proof, auto eligible", () => {
  const s = peerSource({ kind: "livetv", ref: "https://livetv.sx/gowm.php?lid=1&eid=2", proof: 3, prerollRisk: true }, pm);
  assert.equal(s.manualOnly, undefined);
  assert.equal(s._programme, "Abahani vs Fortis");
  assert.equal(identityOk(s, "Abahani", "Fortis", "football", false), true);
});

test("sv192 peer-demoted copy stays manual-only", () => {
  const s = peerSource({ kind: "livetv", ref: "x", channel: true, manualOnly: true, auto: false }, pm);
  assert.equal(s.manualOnly, true);
});

test("sv192 peer channel-mapped kind stays unproven", () => {
  const s = peerSource({ kind: "cdnlivetv", ref: "Sky||GB", proof: 3 }, pm);
  assert.equal(s.manualOnly, true);
  assert.equal(s._programme, undefined);
});
