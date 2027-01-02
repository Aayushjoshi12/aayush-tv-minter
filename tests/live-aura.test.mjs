import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
const { _test } = require("../api/sources.js");
const NOW = Date.now();
const row = (id, league, home, away, mins, servers) => ({
  id: "espn-" + id, league_name: league, date: NOW + mins * 60000,
  status: mins <= 0 ? "live" : "upcoming",
  teams: { home: { name: home, badge: "" }, away: { name: away, badge: "" } },
  sources: servers.map(server => ({ server, url: "https://x/" + server })),
});
const DATA = [
  { category_name: "epl", schedule: [
    row(401879185, "Premier League", "Arsenal", "Ipswich Town", -60, ["admin", "beta", "sigma"]),
    row(401879186, "Premier League", "AFC Bournemouth", "Aston Villa", 60, ["admin"]),
    row(401879187, "Premier League", "Chelsea", "Newcastle United", 120, ["beta"]),
  ]},
  { category_name: "english-league-one", schedule: [
    row(401900001, "EFL League One", "Cambridge United", "Mansfield Town", -30, ["admin"]),
  ]},
  { category_name: "nba", schedule: [
    row(401800001, "NBA", "Charlotte Hornets", "Cleveland Cavaliers", 120, ["admin"]),
  ]},
];
test("aura schedule: all admin games sport/league, beta-only excluded", () => {
  const rows = _test.parseAuraSportsSchedule(DATA);
  assert.equal(rows.length, 4);
  const ars = rows.find(r => r.espnId === "401879185");
  assert.deepEqual([ars.home, ars.away, ars.league, ars.sport, ars.status],
    ["Arsenal", "Ipswich Town", "Premier League", "football", "live"]);
  assert.equal(rows.find(r => r.league === "EFL League One").sport, "football");
  const nba = rows.find(r => r.league === "NBA");
  assert.equal(nba.sport, "basketball"); assert.equal(nba.status, "upcoming");
});
test("aura espn ref exact-auto + identity", () => {
  const src = { kind: "aura", ref: "https://clappr.embedme.cfd/clappr/espn-401879185",
    _programme: "Arsenal vs Ipswich Town" };
  assert.equal(_test.eventRefProof(src, "Arsenal", "Ipswich Town"), true);
  assert.equal(_test.exactAutoProof(src, "Arsenal", "Ipswich Town"), true);
  assert.equal(_test.identityOk(src, "Arsenal", "Ipswich Town", "football"), true);
});
test("aura dedupes against offside aura same espn id", () => {
  const out = _test.dedupeSources([
    { kind: "aura", ref: "https://clappr.embedme.cfd/clappr/espn-401879185" },
    { kind: "offside", ref: "https://offside.st/embed/aura/espn-401879185" },
    { kind: "offside", ref: "https://offside.st/embed/ppv/34358" },
  ]);
  assert.equal(out.length, 2);
});
test("sv199 aura reserve reaches top6, never displaces proof0", () => {
  const mk = (kind, proof, segmentProven) => ({ kind, ref: kind + proof, proof, segmentProven: !!segmentProven });
  const list = [mk("tvapp",0,true), mk("reed",3), mk("footybite",3), mk("sf",3),
    mk("fx1",3), mk("pit",3), mk("aura",3)];
  const out = _test.diverseCap(list, 6, 2);
  assert.equal(out.length, 6);
  assert.ok(out.some(x => x.kind === "aura"), "aura in top6");
  assert.ok(out.some(x => x.kind === "tvapp" && x.proof === 0), "proof0 kept");
});
