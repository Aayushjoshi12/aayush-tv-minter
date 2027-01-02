import test from "node:test";
import assert from "node:assert/strict";
import { policyFor, staticPolicy, normalizeCacheKey, createEdgeCache } from "../worker/src/cache.js";

const U = (s) => new URL(s, "https://worker.example");

test("allowlist: safe routes cached, signed/player/proxy never", () => {
  assert.equal(policyFor(U("/api/sources?list=1")).fresh, 15);
  assert.equal(policyFor(U("/api/sources?home=A&away=B")).fresh, 12);
  assert.equal(policyFor(U("/api/onexbet?mode=scoreboard")).fresh, 5);
  assert.ok(policyFor(U("/api/entertainment?latest=1")));
  assert.ok(policyFor(U("/api/entertainment?check=1&url=https://desitashan.su/x")));
  assert.ok(policyFor(U("/api/resolve-movie?q=dune")));
  assert.ok(policyFor(U("/api/resolve-movie?dq=harry")));
  assert.equal(policyFor(U("/api/resolve-movie?dq=h")), null);
  assert.equal(policyFor(U("/api/resolve-movie?dq=harry&play=123")), null);
  assert.ok(staticPolicy("/modlist-index.json"));
  for (const bad of [
    "/api/sources?resolve=1&kind=dami&ref=x",
    "/api/sources?player=1&u=https://x",
    "/api/sources?hls=1&mu=https://x",
    "/api/sources?mproxy=1&mu=https://x",
    "/api/sources?fxplay=1&host=matchora.pro&fx=1&ch=2",
    "/api/sources?list=1&fxplay=1",
    "/api/sources?papi=1&phost=x&ppath=/y",
    "/api/sources?list=1&debug=1",
    "/api/entertainment?video=https://x",
    "/api/entertainment?stream=https://x",
    "/api/entertainment?hls=https://x",
    "/api/entertainment?sub=https://x",
    "/api/entertainment?url=https://desitashan.su/ep",
    "/api/entertainment?servers=1&url=https://desitashan.su/ep",
    "/api/resolve?ch=bein1",
    "/api/resolve?pl=1&u=abc",
    "/api/resolve-movie?play=123",
    "/api/resolve-movie?watch=tt1",
    "/api/resolve-movie?dl=tt1",
    "/api/resolve-movie?manifest=https://x",
    "/api/stream?id=12",
    "/api/stream?chresolve=https://jmp2.uk/stvp-1",
    "/api/stream?pmnative=bein",
    "/api/latent?id=abcdef012345",
    "/api/onexbet?mode=raw",
    "/api/npltest?id=1412",
  ]) assert.equal(policyFor(U(bad)), null, bad);
});

test("key normalisation: order, busters, casing, defaults, poster order", () => {
  assert.equal(
    normalizeCacheKey(U("/api/sources?list=1&v=9&offset=0&_x=1".replace("_x", "_"))),
    normalizeCacheKey(U("/api/sources?list=1")));
  assert.equal(
    normalizeCacheKey(U("/api/sources?away=Real%20Madrid&home=Barcelona")),
    normalizeCacheKey(U("/api/sources?home=barcelona&away=real+madrid")));
  assert.equal(
    normalizeCacheKey(U("/api/resolve-movie?posters=tt2,tt1,tt2")),
    normalizeCacheKey(U("/api/resolve-movie?posters=tt1,tt2")));
  assert.notEqual(
    normalizeCacheKey(U("/api/sources?list=1")),
    normalizeCacheKey(U("/api/sources?list=1&nofallback=1")));
  assert.equal(
    normalizeCacheKey(U("/api/resolve-movie?dq=Harry%20%20Potter")),
    normalizeCacheKey(U("/api/resolve-movie?dq=harry+potter")));
});

function fakeCache() {
  const store = new Map();
  return {
    store,
    async match(key) {
      const hit = store.get(key);
      return hit ? hit.clone() : null;
    },
    async put(key, resp) { store.set(key, resp.clone()); },
  };
}
const jsonResp = (obj, cc = "public, max-age=0, s-maxage=10") =>
  new Response(JSON.stringify(obj), { headers: { "content-type": "application/json", "cache-control": cc } });

test("miss stores, hit serves without produce, dedupe shares one run", async () => {
  const cache = fakeCache();
  const edge = createEdgeCache({ cache, now: () => 1_000_000 });
  const url = U("/api/sources?list=1");
  let runs = 0;
  const produce = async () => { runs++; return jsonResp({ matches: [{ home: "A" }] }); };
  const req = () => new Request(url);
  const [a, b] = await Promise.all([
    edge.serve({ request: req(), url, ctx: null, produce }),
    edge.serve({ request: req(), url, ctx: null, produce }),
  ]);
  assert.equal(runs, 1);
  assert.equal((await a.json()).matches.length, 1);
  assert.equal((await b.json()).matches.length, 1);
  const c = await edge.serve({ request: req(), url, ctx: null, produce });
  assert.equal(runs, 1);
  assert.equal(c.headers.get("x-atv-cache"), "hit");
  assert.match(c.headers.get("cache-control"), /s-maxage=15/);
});

test("stale hit serves immediately and refreshes once in background", async () => {
  const cache = fakeCache();
  let now = 1_000_000;
  const edge = createEdgeCache({ cache, now: () => now });
  const url = U("/api/sources?list=1");
  let runs = 0;
  const produce = async () => { runs++; return jsonResp({ matches: [{ home: "A" + runs }] }); };
  const waits = [];
  const ctx = { waitUntil: (p) => waits.push(p) };
  await edge.serve({ request: new Request(url), url, ctx, produce });
  await Promise.all(waits.splice(0));
  now += 20_000; // past 15s fresh, inside 60s SWR
  const stale = await edge.serve({ request: new Request(url), url, ctx, produce });
  assert.equal(stale.headers.get("x-atv-cache"), "stale");
  assert.equal((await stale.json()).matches[0].home, "A1");
  await Promise.all(waits.splice(0));
  assert.equal(runs, 2);
  const fresh = await edge.serve({ request: new Request(url), url, ctx, produce });
  assert.equal((await fresh.json()).matches[0].home, "A2");
  assert.equal(runs, 2);
});

test("empty / no-store / non-json / oversize never stored", async () => {
  const cache = fakeCache();
  const edge = createEdgeCache({ cache, now: () => 1_000_000 });
  const url = U("/api/sources?list=1");
  let runs = 0;
  const empty = async () => { runs++; return jsonResp({ matches: [] }); };
  const r1 = await edge.serve({ request: new Request(url), url, ctx: null, produce: empty });
  assert.equal(r1.headers.get("x-atv-cache"), "bypass-store");
  assert.equal(cache.store.size, 0);
  const noStore = async () => { runs++; return jsonResp({ matches: [1] }, "no-store"); };
  await edge.serve({ request: new Request(url), url, ctx: null, produce: noStore });
  assert.equal(cache.store.size, 0);
  const html = async () => new Response("<html>player</html>",
    { headers: { "content-type": "text/html", "cache-control": "public, s-maxage=600" } });
  await edge.serve({ request: new Request(url), url, ctx: null, produce: html });
  assert.equal(cache.store.size, 0);
  assert.equal(runs, 2);
});

test("range / cookie / POST bypass entirely (serve returns null)", async () => {
  const edge = createEdgeCache({ cache: fakeCache() });
  const url = U("/api/sources?list=1");
  const produce = async () => jsonResp({ matches: [1] });
  assert.equal(await edge.serve({ request: new Request(url, { headers: { range: "bytes=0-1" } }), url, ctx: null, produce }), null);
  assert.equal(await edge.serve({ request: new Request(url, { headers: { cookie: "a=b" } }), url, ctx: null, produce }), null);
  assert.equal(await edge.serve({ request: new Request(url, { method: "POST" }), url, ctx: null, produce }), null);
});

test("stale-if-error: failed refresh serves stale, backoff stops rebuilds", async () => {
  const cache = fakeCache();
  let now = 1_000_000;
  const edge = createEdgeCache({ cache, now: () => now });
  const url = U("/api/sources?home=A&away=B");
  let runs = 0;
  const ok = async () => { runs++; return jsonResp({ sources: [{ kind: "dami" }] }); };
  await edge.serve({ request: new Request(url), url, ctx: null, produce: ok });
  now += 40_000; // past fresh12+swr18, inside sie30
  const fail = async () => { runs++; throw new Error("upstream down"); };
  const r = await edge.serve({ request: new Request(url), url, ctx: null, produce: fail });
  assert.equal(r.headers.get("x-atv-cache"), "stale-error");
  assert.equal((await r.json()).sources.length, 1);
  const runsAfterFail = runs;
  const r2 = await edge.serve({ request: new Request(url), url, ctx: null, produce: fail });
  assert.equal(r2.headers.get("x-atv-cache"), "stale-error");
  assert.equal(runs, runsAfterFail); // backoff: no second rebuild
});

test("degraded snapshot stored with shortened fresh window", async () => {
  const cache = fakeCache();
  const edge = createEdgeCache({ cache, now: () => 1_000_000 });
  const url = U("/api/sources?list=1");
  const produce = async () => jsonResp({ matches: [{ home: "A" }], stale: true });
  await edge.serve({ request: new Request(url), url, ctx: null, produce });
  const stored = [...cache.store.values()][0];
  assert.equal(stored.headers.get("x-atv-fresh"), "5");
});

// --- 30 Dec: per-colo cold-miss fix ---
import { cdnCacheControl, storeDecision } from "../worker/src/cache.js";

test("list window: 15 fresh + 60 SWR + 120 SIE (2 Jan audit, was 45/300/300)", () => {
  const p = policyFor(U("/api/sources?list=1&limit=600"));
  assert.deepEqual([p.fresh, p.swr, p.sie], [15, 60, 120]);
});

test("list key: unknown params dropped, limit clamped to paginate cap", () => {
  assert.equal(normalizeCacheKey(U("/api/sources?list=1&limit=600&x=1&utm_source=a")),
               normalizeCacheKey(U("/api/sources?list=1&limit=9999")));
  assert.notEqual(normalizeCacheKey(U("/api/sources?list=1&limit=120")),
                  normalizeCacheKey(U("/api/sources?list=1&limit=600")));
  assert.notEqual(normalizeCacheKey(U("/api/sources?list=1&limit=600&offset=120")),
                  normalizeCacheKey(U("/api/sources?list=1&limit=600")));
});

test("workers-cache gate: public only for stored allowlist hit/miss", () => {
  const r = (mark, status = 200) => new Response("{}", { status,
    headers: mark ? { "x-atv-cache": mark } : {} });
  // sv184 §2: Live list/single always no-store in upper tier
  // (it cannot restamp body age); other allowlist routes public.
  assert.equal(cdnCacheControl(U("/api/sources?list=1&limit=600"), r("miss")), "no-store");
  assert.equal(cdnCacheControl(U("/api/sources?list=1"), r("hit")), "no-store");
  assert.equal(cdnCacheControl(U("/api/sources?home=A&away=B"), r("miss")), "no-store");
  assert.match(cdnCacheControl(U("/api/onexbet?mode=scoreboard"), r("miss")),
               /^public, max-age=5, stale-while-revalidate=10, stale-if-error=15$/);
  for (const [url, resp] of [
    ["/api/sources?list=1", r("bypass-store")],   // empty/degraded/error
    ["/api/sources?list=1", r("stale")],          // old copy not re-pinned
    ["/api/sources?list=1", r("miss", 502)],
    ["/api/sources?player=1&u=https://x", r("miss")],
    ["/api/sources?hls=1&mu=https://x", r("hit")],
    ["/api/stream?id=12", r("miss")],             // manifest s-maxage=600 handler
    ["/api/entertainment?video=https://x", r("miss")],
    ["/api/entertainment?sub=https://x", r("miss")],
    ["/api/resolve?ch=bein1", r("miss")],
    ["/health", r(null)],
  ]) assert.equal(cdnCacheControl(U(url), resp), "no-store", url);
});

test("ISO snapshotAt older than 30s shortens fresh (guard was dead)", () => {
  const p = policyFor(U("/api/sources?list=1"));
  const body = (iso) => new TextEncoder().encode(JSON.stringify(
    { matches: [{ home: "A" }], snapshotAt: iso, stale: false }));
  const resp = new Response("{}", { headers: { "content-type": "application/json" } });
  assert.equal(storeDecision(resp, p, body(new Date().toISOString())).fresh, 15);
  assert.equal(storeDecision(resp, p,
    body(new Date(Date.now() - 120000).toISOString())).fresh, 5);
});

// --- sv184 edge guard / age truth ---
import { payloadCount } from "../worker/src/cache.js";

test("payloadCount: total wins, home/kind fallbacks", () => {
  const enc = (o) => new TextEncoder().encode(JSON.stringify(o));
  assert.equal(payloadCount(enc({ total: 283, matches: [] })), 283);
  assert.equal(payloadCount(enc({ matches: [{ home: "A" }, { home: "B" }] })), 2);
  assert.equal(payloadCount(enc({ sources: [{ kind: "dami" }] })), 1);
});

test("edge count guard: shrunk fresh build never overwrites good entry", async () => {
  const cache = fakeCache();
  let now = 1_000_000;
  const edge = createEdgeCache({ cache, now: () => now });
  const url = U("/api/sources?list=1");
  const good = async () => jsonResp({ total: 283,
    matches: Array.from({ length: 3 }, (_, i) => ({ home: "A" + i })) });
  await edge.serve({ request: new Request(url), url, ctx: null, produce: good });
  now += 20_000; // SWR: background refresh with shrunk build
  const waits = [];
  const ctx = { waitUntil: (p) => waits.push(p) };
  const shrunk = async () => jsonResp({ total: 157,
    matches: [{ home: "X" }] });
  const stale = await edge.serve({ request: new Request(url), url, ctx, produce: shrunk });
  assert.equal((await stale.json()).total, 283);
  await Promise.all(waits.splice(0));
  const after = await edge.serve({ request: new Request(url), url, ctx, produce: shrunk });
  assert.equal((await after.json()).total, 283); // good entry kept
});

test("restamp age truth: ageSec/Age from snapshotAt, not stored-at", async () => {
  const cache = fakeCache();
  const t0 = Date.now();
  let now = t0;
  const edge = createEdgeCache({ cache, now: () => now });
  const url = U("/api/sources?list=1");
  const snap = new Date(t0 - 52_000).toISOString();
  const produce = async () => jsonResp({ matches: [{ home: "A" }],
    snapshotAt: snap, dataAt: snap, ageSec: 0, stale: false,
    servedAt: snap });
  const miss = await edge.serve({ request: new Request(url), url, ctx: null, produce });
  assert.equal(miss.headers.get("x-atv-cache"), "miss");
  const hit = await edge.serve({ request: new Request(url), url, ctx: null, produce });
  const body = await hit.json();
  assert.ok(body.ageSec >= 50, "ageSec truthful, got " + body.ageSec);
  assert.equal(body.stale, true);
  assert.ok(Number(hit.headers.get("age")) >= 50);
});
