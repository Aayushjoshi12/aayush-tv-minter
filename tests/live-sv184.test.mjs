import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
const { _test } = createRequire(import.meta.url)("../api/sources.js");
const { snapshotDegraded, legMemo, conflictKey, chanKey, windowsOverlap,
  identityOk, playerHtmlValid, playerFallback, applyConflictDemotion,
  revalidateSnapshot } = _test;

const list = (n, live = 0, kind = "dami") => ({
  matches: Array.from({ length: n }, (_, i) => ({
    home: "H" + i, away: "A" + i,
    status: i < live ? "live" : "upcoming",
    sources: [{ kind, ref: "r" + i }],
  })),
});

test("last-good guard 0.85/kind/live (283->157 and 283->230 rejected)", () => {
  const prev = { ts: Date.now(), data: list(283, 20) };
  assert.equal(snapshotDegraded(prev, list(157, 20)), true);
  assert.equal(snapshotDegraded(prev, list(230, 20)), true);
  assert.equal(snapshotDegraded(prev, list(270, 20)), false);
  // live collapse while total holds
  assert.equal(snapshotDegraded(prev, list(283, 5)), true);
  // kind shrink >=8 to <50%
  const prevK = { ts: Date.now(), data: list(100, 0, "offside") };
  assert.equal(snapshotDegraded(prevK, list(100, 0, "dami")), true);
  // guard expires after 30 min
  assert.equal(snapshotDegraded(
    { ts: Date.now() - 31 * 60e3, data: list(283) }, list(10)), false);
});

test("legMemo shrink guard + no restamp of stale legs", () => {
  const entries = (n, at) => Array.from({ length: n }, (_, i) => ({
    home: "H" + i, away: "A" + i, src: { kind: "dami", ref: "r" + i },
    ...(at ? { _staleAt: at } : {}),
  }));
  legMemo("sv184-leg", { ok: true, ms: 1, v: entries(100) }, true);
  const shrunk = legMemo("sv184-leg", { ok: true, ms: 1, v: entries(10) }, true);
  assert.equal(shrunk.v.length, 100);
  assert.equal(shrunk.staleLeg, true);
  const old = Date.now() - 5 * 60e3;
  const stale = legMemo("sv184-leg2",
    { ok: true, ms: 1, v: entries(50, old) }, true);
  assert.equal(stale.dataAt, old);
  assert.equal(stale.staleLeg, true);
  // stale leg was not stored as last-good (no restamp)
  const after = legMemo("sv184-leg2", { ok: false, ms: 1 }, true);
  assert.equal(after.ok, false);
});

test("channel identity: chanKey/conflictKey across kinds", () => {
  assert.equal(chanKey("ESPN HD"), chanKey("ESPN"));
  assert.equal(chanKey("beIN Sports 1 SD"), chanKey("beIN Sports 1"));
  assert.notEqual(chanKey("DAZN 1"), chanKey("DAZN 2"));
  const a = { kind: "dami", ref: "https://ondemand.st/embed/?id=1", _channel: "ESPN HD" };
  const b = { kind: "tap4", ref: "other-slug", _channel: "ESPN" };
  assert.equal(conflictKey(a), conflictKey(b));
  assert.equal(conflictKey({ kind: "fx1", ref: "x", _channelId: "9" }), "chid:fx1:9");
});

test("windowsOverlap sport slot, live always overlaps", () => {
  const t = 1_800_000_000;
  assert.equal(windowsOverlap(
    { live: false, startTs: t, sport: "basketball" },
    { live: false, startTs: t + 3600, sport: "basketball" }), true);
  assert.equal(windowsOverlap(
    { live: false, startTs: t, sport: "basketball" },
    { live: false, startTs: t + 4 * 3600, sport: "basketball" }), false);
  assert.equal(windowsOverlap(
    { live: true, startTs: t, sport: "basketball" },
    { live: false, startTs: t + 9 * 3600, sport: "basketball" }), true);
});

test("identity: named channel needs programme proof, sport channel demotes", () => {
  const src = { kind: "dami", ref: "https://ondemand.st/embed/?id=1",
    _channel: "ESPN" };
  assert.equal(identityOk(src, "Illawarra Hawks", "Cairns Taipans", "basketball"), false);
  const prog = { ...src, _programme: "Illawarra Hawks vs Cairns Taipans" };
  // sv194: event-id ref + programme assignment is exact auto;
  // plain stamp on a named generic channel ref is not proof
  assert.equal(identityOk(prog, "Illawarra Hawks", "Cairns Taipans", "basketball"), true);
  assert.equal(identityOk({kind:"dami",ref:"https://ondemand.st/player/hls/?v=1&name=ESPN",
    _channel:"ESPN",_programme:"Illawarra Hawks vs Cairns Taipans"},
    "Illawarra Hawks", "Cairns Taipans", "basketball"), false);
  const sportCh = { kind: "bintv", ref: "https://x.test/a.m3u8",
    _channel: "NBA TV" };
  assert.equal(identityOk(sportCh, "Illawarra Hawks", "Cairns Taipans", "basketball"), false);
  // peer channel copy: no blanket trust
  const peer = { kind: "dami", ref: "https://ondemand.st/embed/?id=2",
    ck: "abcd1234", _peerChannel: true };
  assert.equal(identityOk(peer, "Illawarra Hawks", "Cairns Taipans", "basketball"), false);
  // unique ref, no channel name: assignment proof kept
  const uniq = { kind: "tap4", ref: "illawarra-hawks-vs-cairns-taipans" };
  assert.equal(identityOk(uniq, "Illawarra Hawks", "Cairns Taipans", "basketball"), true);
});

test("conflict demotion: shared channel omitted with proven, manual without", () => {
  const ck = "deadbeef";
  const matches = [
    { home: "Illawarra Hawks", away: "Cairns Taipans", status: "live",
      startTs: 1, sport: "basketball",
      sources: [{ kind: "tvapp", ref: "1", proof: 0 },
        { kind: "dami", ref: "x", proof: 3, ck }] },
    { home: "Adelaide 36ers", away: "South East Melbourne Phoenix",
      status: "live", startTs: 1, sport: "basketball",
      sources: [{ kind: "dami", ref: "y", proof: 3, ck }] },
  ];
  const out = applyConflictDemotion(matches);
  assert.equal(out.length, 2);
  assert.deepEqual(out[0].sources.map((x) => x.kind), ["tvapp"]);
  assert.equal(out[1].sources[0].channel, true);
  assert.equal(out[1].sources[0].proof, 3);
});

test("player validation + fallback never raw JSON", () => {
  assert.equal(playerHtmlValid('{"error":"x"}', "application/json"), false);
  assert.equal(playerHtmlValid("<html><body>verify you are human</body></html>" +
    "x".repeat(2000), "text/html"), false);
  assert.equal(playerHtmlValid("<!DOCTYPE html><html><body><video></video>" +
    "x".repeat(2000) + "</body></html>", "text/html"), true);
  let body = ""; const headers = {};
  const res = { statusCode: 0,
    setHeader(k, v) { headers[k.toLowerCase()] = v; },
    end(b) { body = b; } };
  playerFallback(res, 502, "player-fetch-failed");
  assert.equal(res.statusCode, 200);
  assert.match(headers["content-type"], /text\/html/);
  assert.equal(headers["x-atv-player-error"], "player-fetch-failed");
  assert.match(body, /postMessage/);
  assert.match(body, /player-error/);
  assert.doesNotMatch(body.trimStart(), /^\{/);
});

test("revalidate age truth sv187 build vs dataAt", async () => {
  const old = new Date(Date.now() - 120e3).toISOString();
  const out = await revalidateSnapshot(
    { matches: [], dataAt: old, fetchedAt: new Date().toISOString() },
    true, Date.now());
  assert.equal(out.dataAt, old);
  assert.ok(out.dataAgeSec >= 118);
  assert.ok(out.ageSec < 10); // fresh build resets refresh age
  assert.notEqual(out.snapshotAt, old);
});
