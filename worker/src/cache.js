// Edge cache for the Cloudflare Worker (CPU trim, Dec 2026).
//
// Why: workers.dev has no CDN cache in front, and the previous
// layer only honoured handler s-maxage (Live list = 10s,
// scoreboard = 2s) with no stale serving, so every expiry paid a
// full heavy rebuild inline and repeat polls re-ran handlers.
//
// Design:
//  - ALLOWLIST only. A route is cacheable only if it is named in
//    policyFor() below. Signed/player/hls/mproxy/papi/resolve/
//    manifest/subtitle/video/stream/download routes are absent,
//    so they bypass cache AND dedupe even if a handler mistakenly
//    sends s-maxage (e.g. a playlist relay or channel resolver).
//  - Fresh + stale-while-revalidate + stale-if-error windows are
//    stored in internal headers; the physical Cache API entry
//    lives for fresh+swr+sie. A stale hit is served immediately
//    and ONE background refresh (single-flight per isolate) runs
//    via ctx.waitUntil. Refresh failures back off 30s so an
//    upstream outage cannot turn every poll into a rebuild.
//  - In-flight dedupe: concurrent misses for one key share one
//    handler run; the body is materialised once and each waiter
//    gets its own Response over the shared bytes.
//  - Keys are normalised (param order, cache-busters, defaults,
//    search/team casing, poster-list order) and host-independent
//    (synthetic host), so workers.dev + custom domain + peer
//    fetches share one entry per colo instead of rebuilding each.
//  - Store guards: GET only, no Range/Authorization/Cookie,
//    200 only, JSON only, no Set-Cookie, no no-store/private
//    (except named catalogue/search overrides whose payloads
//    carry no signed URLs), payload size cap, and empty/degraded
//    payloads are never stored (cheap head/tail scan, no
//    JSON.parse of a large list on the miss path).
//
// Browser-facing headers: max-age=0 (browsers revalidate, the
// Worker answers from edge), s-maxage/SWR mirror the policy.
// No UI or payload-shape change; x-atv-cache marks hit/stale.

const NEVER_PARAMS = new Set([
  // signed / player / proxy / resolve family (task list + kin)
  "player", "hls", "mproxy", "fxplay", "fx", "papi", "resolve", "video", "stream",
  "sub", "manifest", "pl", "ch", "chresolve", "servers", "check_url",
  "mu", "pref", "phost", "ppath", "u", "url", "iframe", "ref", "kind",
  "token", "sig", "signature", "signed", "key", "auth", "expires",
  "debug", "debug_token", "nopeer",
  // stream.js signed/wrapper family
  "id_stream", "ytlive", "ddmint", "ddnative", "ddredeem", "ddts",
  "ddtest", "ddwrap", "pmnative", "pmwrap", "vrwrap", "vswrap", "vsproxy", "vssw", "vfwrap", "variant",
  // resolve-movie playback/download family
  "play", "watch", "astra", "nexus", "holly", "embed", "embedcheck",
  "loklok", "lokplay", "dl", "dlall", "green", "file", "debugdl",
  "info", "detail", "series", "season", "ep",
]);
// "_r" included: client stale-retry cache-busts must NOT split
// the edge key (each _r rebuilt the list and bypassed store).
const BUSTERS = new Set(["v", "_", "_r", "cb", "cachebust", "nocache", "rand", "random"]);
const SEARCH_PARAMS = new Set(["q", "dq", "search", "aq", "hollysearch", "posterq"]);
const TEAM_PARAMS = new Set(["home", "away", "sport", "league"]);
const LIST_PARAMS = new Set(["posters"]); // comma list, order-free

const MB = 1024 * 1024;
function pol(fresh, swr, extra = {}) {
  return {
    fresh, swr, sie: extra.sie ?? swr,
    maxBytes: extra.maxBytes ?? 2 * MB,
    overrideNoStore: !!extra.overrideNoStore,
    emptyAll: extra.emptyAll || null,   // reject if ALL patterns match
    require: extra.require || null,     // reject unless pattern matches
    degradeShorten: !!extra.degradeShorten,
    restamp: !!extra.restamp,
  };
}
const RX = {
  matchesEmpty: /"matches"\s*:\s*\[\s*\]/,
  sourcesEmpty: /"sources"\s*:\s*\[\s*\]/,
  episodesEmpty: /"episodes"\s*:\s*\[\s*\]/,
  showsEmpty: /"shows"\s*:\s*\[\s*\]/,
  itemsEmpty: /"items"\s*:\s*\[\s*\]/,
  gamesEmpty: /"games"\s*:\s*\[\s*\]/,
  uefaEmpty: /"uefa"\s*:\s*\[\s*\]/,
  postersEmpty: /"posters"\s*:\s*\{\s*\}/,
  playableTrue: /"playable"\s*:\s*true/,
  staleTrue: /"(?:stale|degradedBuildDropped)"\s*:\s*true/,
};

// Returns a policy for allowlisted safe GETs, else null (bypass).
export function policyFor(url) {
  const p = url.searchParams;
  for (const k of p.keys()) {
    if (NEVER_PARAMS.has(k) || k.startsWith("pq_")) {
      // entertainment ?check=1&url=<episode page> is the one
      // allowlisted route that carries a (non-signed) page URL;
      // it is handled below and stores only playable:true.
      if (!(url.pathname === "/api/entertainment" && k === "url" && p.has("check"))) return null;
    }
  }
  const has = (k) => p.has(k) && p.get(k) !== "" && p.get(k) !== "0";
  switch (url.pathname) {
    case "/api/sources": {
      if (has("list")) {
        // Live list sv194 stale max49: 10s fresh + 25s SWR + 60s SIE (2 Jan 2027
        // audit: 45+300 served a minutes-old body claiming
        // ageSec:0/stale:false). Restamp ageSec/stale/servedAt
        // at edge serve so the body never lies about its age;
        // stale still serves instantly while ONE background
        // refresh runs. Peer nofallback = separate entry.
        return pol(10, 25, { sie: 60, emptyAll: [RX.matchesEmpty], degradeShorten: true, restamp: true });
      }
      if (has("bintv")) return pol(60, 90, { emptyAll: [RX.matchesEmpty] });
      if (p.get("home") && p.get("away")) {
        // Single match stays fresh: 12s + short SWR, empty never stored.
        return pol(12, 18, { sie: 30, emptyAll: [RX.sourcesEmpty], degradeShorten: true, restamp: true });
      }
      return null;
    }
    case "/api/onexbet": {
      const mode = p.get("mode") || "";
      if (mode === "search") {
        return (p.get("q") || "").trim().length >= 2
          ? pol(20, 60, { emptyAll: [RX.gamesEmpty] }) : null;
      }
      if (mode === "" || mode === "featured" || mode === "scoreboard") {
        // Scoreboard polls ~1s/viewer; 5s fresh + background
        // refresh keeps scores near-live without a handler run
        // per poll. Empty board never stored.
        return pol(5, 10, { sie: 15, emptyAll: [RX.gamesEmpty, RX.uefaEmpty] });
      }
      return null; // raw/debug/unknown bypass
    }
    case "/api/entertainment": {
      if (has("search")) {
        return (p.get("search") || "").trim().length >= 2
          ? pol(300, 600, { emptyAll: [RX.episodesEmpty, RX.showsEmpty] }) : null;
      }
      if (has("latest")) return pol(180, 300, { emptyAll: [RX.episodesEmpty] });
      if (has("show")) return pol(300, 600, { emptyAll: [RX.episodesEmpty] });
      if (has("posters")) return pol(3600, 86400, { sie: 86400, emptyAll: [RX.postersEmpty] });
      if (has("check")) return pol(600, 300, { require: RX.playableTrue });
      return null; // episode resolve / servers / proxies bypass
    }
    case "/api/latent":
      return has("list") ? pol(600, 1200, { emptyAll: [RX.episodesEmpty] }) : null;
    case "/api/resolve":
      return has("health") ? pol(60, 180) : null;
    case "/api/resolve-movie": {
      if (has("catalog") || has("home") || has("hero") || has("trending")) {
        return pol(3600, 3600, { sie: 7200, maxBytes: 2 * MB });
      }
      // Catalogue search / poster lookups: payloads are titles +
      // public poster URLs, no signed links. Handler sends
      // no-store by default; override only for these named routes,
      // and never store an empty result.
      // dq = Movies catalogue search (the search box): same safe
      // payload as q/aq, but it was missing here, so every repeat
      // search bypassed the edge and re-ran the handler (cold
      // isolates re-fetched the ~4MB index — seconds).
      if (has("q") || has("dq") || has("aq") || has("hollysearch")) {
        const q = p.get("q") || p.get("dq") || p.get("aq") || p.get("hollysearch") || "";
        return q.trim().length >= 2
          ? pol(300, 600, { overrideNoStore: true, emptyAll: [RX.itemsEmpty] }) : null;
      }
      if (has("posters") || has("posterq")) {
        return pol(3600, 21600, { overrideNoStore: true, emptyAll: [RX.postersEmpty] });
      }
      return null;
    }
    default:
      return null; // stream, npltest, unknown handlers bypass
  }
}

export function staticPolicy(pathname) {
  if (pathname === "/driveseed-index.json") return pol(3600, 21600, { maxBytes: 8 * MB });
  if (pathname === "/modlist-index.json" || pathname === "/modpro-archive-index.json" ||
      pathname === "/modlist-new.json") {
    return pol(21600, 86400, { sie: 86400, maxBytes: 8 * MB });
  }
  return null;
}

// List route: only these params change the payload. Anything else
// (unknown/tracking/scanner params) must not split the key into a
// fresh rebuild per variant.
const LIST_KEY_PARAMS = new Set(["list", "limit", "offset", "nofallback"]);

export function normalizeCacheKey(url) {
  const isList = url.pathname === "/api/sources" && url.searchParams.has("list");
  const params = [];
  for (const [k, raw] of url.searchParams.entries()) {
    if (BUSTERS.has(k)) continue;
    if (isList && !LIST_KEY_PARAMS.has(k)) continue;
    let v = raw;
    if (SEARCH_PARAMS.has(k) || TEAM_PARAMS.has(k)) v = v.trim().toLowerCase().replace(/\s+/g, " ");
    if (LIST_PARAMS.has(k)) v = [...new Set(v.split(",").map((s) => s.trim()).filter(Boolean))].sort().join(",");
    if (k === "offset" && (v === "0" || v === "")) continue;
    // paginate() caps limit at 600: limit=600/601/9999 are one payload.
    if (k === "limit") { const n = parseInt(v, 10); v = Number.isFinite(n) && n > 0 ? String(Math.min(600, n)) : "0"; }
    if (k === "page" && (v === "1" || v === "")) continue;
    if ((k === "nofallback" || k === "debug") && v === "0") continue;
    params.push([k, v]);
  }
  params.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0));
  const path = url.pathname.replace(/\/+$/, "") || "/";
  const qs = new URLSearchParams(params).toString();
  return "https://cache.atv" + path + (qs ? "?" + qs : "");
}

function requestEligible(request, url) {
  if (request.method !== "GET") return false;
  if (url.href.length > 4096) return false;
  const h = request.headers;
  return !(h.has("range") || h.has("authorization") || h.has("cookie"));
}

function headTailText(bytes) {
  const dec = new TextDecoder();
  if (bytes.byteLength <= 256 * 1024) return dec.decode(bytes);
  const head = dec.decode(bytes.subarray(0, 8192));
  const tail = dec.decode(bytes.subarray(bytes.byteLength - 8192));
  return head + "\n" + tail;
}

// Decide store + effective fresh window from a materialised body.
export function storeDecision(resp, policy, bytes) {
  if (resp.status !== 200) return null;
  if (bytes.byteLength === 0 || bytes.byteLength > policy.maxBytes) return null;
  const h = resp.headers;
  if (h.has("set-cookie")) return null;
  const cc = (h.get("cache-control") || "").toLowerCase();
  if (!policy.overrideNoStore && /(?:no-store|private)/.test(cc)) return null;
  const vary = (h.get("vary") || "").toLowerCase();
  if (vary === "*" || /(?:cookie|authorization|range)/.test(vary)) return null;
  const ct = (h.get("content-type") || "").toLowerCase();
  if (!ct.includes("application/json")) return null;
  const text = headTailText(bytes);
  if (policy.emptyAll && policy.emptyAll.every((rx) => rx.test(text))) return null;
  if (policy.require && !policy.require.test(text)) return null;
  let fresh = policy.fresh;
  // A stale/degraded snapshot must not be pinned for the full
  // window; keep it only long enough to ride out the rebuild.
  const degraded = !!(policy.degradeShorten && RX.staleTrue.test(text));
  if (degraded) fresh = Math.min(fresh, 5);
  // snapshotAt is an ISO string in the list payload (the old
  // digits-only regex never matched, so this guard was dead).
  const snap = /"snapshotAt"\s*:\s*"?([^",}]+)"?/.exec(text);
  if (snap) { const t = Date.parse(snap[1]) || (+snap[1] > 1e12 ? +snap[1] : +snap[1] * 1000);
    // sv193 stale59: fresh window is REMAINING life from
    // snapshotAt, never reset by re-storing a handler cache
    // hit (15s edge refresh re-pinned the same body, age
    // climbed to 59s). Old body: 1s fresh, refresh again.
    if (t) { const ageS = (Date.now() - t) / 1000;
      fresh = Math.max(1, Math.min(fresh, Math.ceil(policy.fresh - ageS))); } }
  return { fresh, degraded };
}

// sv184 §1d edge count/kind guard: cheap regex counts on the
// materialised bytes, no full JSON.parse on the miss path.
export function payloadCount(bytes) {
  const t = new TextDecoder().decode(bytes.subarray(0, 65536));
  const m = /"total"\s*:\s*(\d+)/.exec(t);
  if (m) return +m[1];
  const homes = (t.match(/"home"\s*:/g) || []).length;
  if (homes) return homes;
  return (t.match(/"kind"\s*:/g) || []).length;
}
export function payloadKindCounts(bytes) {
  const t = new TextDecoder().decode(bytes);
  const counts = {};
  for (const m of t.matchAll(/"kind"\s*:\s*"([a-z0-9]+)"/g))
    counts[m[1]] = (counts[m[1]] || 0) + 1;
  return counts;
}
function payloadDegraded(bytes, existing) {
  if (!existing || !(existing.count > 0)) return false;
  if (payloadCount(bytes) < existing.count * 0.85) return true;
  const nk = payloadKindCounts(bytes);
  for (const k of Object.keys(existing.kinds || {}))
    if (existing.kinds[k] >= 8 && (nk[k] || 0) < existing.kinds[k] * 0.5)
      return true;
  return false;
}

const INFLIGHT_MAX = 200;
const REFRESH_BACKOFF_MS = 10000; // sv193: 30s backoff pinned stale59

export function createEdgeCache({ cache, now = Date.now } = {}) {
  const inflight = new Map();      // key -> Promise<materialised|null>
  const refreshFailAt = new Map(); // key -> ts of last failed refresh

  function browserHeaders(stored, policy, mark, ageSec) {
    const h = new Headers(stored.headers);
    h.delete("x-atv-stored-at");
    h.delete("x-atv-fresh");
    h.set("cache-control",
      `public, max-age=0, s-maxage=${policy.fresh}, stale-while-revalidate=${policy.swr}`);
    h.set("x-atv-cache", mark);
    if (ageSec != null) h.set("age", String(Math.max(0, Math.floor(ageSec))));
    return h;
  }

  // Run produce() once per key, materialise, maybe store.
  // Resolves {status, headers, bytes, stored} or null on throw.
  function runOnce(key, policy, produce, ctx, hasExisting, existing) {
    if (inflight.has(key)) return inflight.get(key);
    if (inflight.size >= INFLIGHT_MAX) {
      // Bound memory under a key-spray: run uncached, unshared.
      return (async () => {
        const resp = await produce();
        return { status: resp.status, headers: new Headers(resp.headers),
                 bytes: new Uint8Array(await resp.arrayBuffer()), stored: false, direct: resp };
      })().catch((error) => ({ error }));
    }
    const work = (async () => {
      const resp = await produce();
      const bytes = new Uint8Array(await resp.arrayBuffer());
      const decision = storeDecision(resp, policy, bytes);
      let stored = false;
      let putError = null;
      // Degraded guard: a stale/degraded rebuild must never
      // overwrite a good edge entry (counts flip, then pin).
      // Keep the existing entry; caller serves it / backs off.
      // Count/kind guard mirrors sources.js §1a at the edge:
      // a fresh-but-shrunk build never overwrites a good entry.
      const degradedCount = !!(decision && hasExisting && policy.restamp &&
        payloadDegraded(bytes, existing));
      // sv194 stale max49: degraded/shrunk guard must not pin
      // an old entry forever: existing older than 35s
      // yields to a fresh build, mirroring handler sv189.
      const existingOld = !!(existing && existing.age > 35);
      const degradedKept = !!(!existingOld &&
        ((decision && decision.degraded && hasExisting) ||
        degradedCount));
      if (decision && cache && !degradedKept) {
        const h = new Headers(resp.headers);
        const total = decision.fresh + policy.swr + policy.sie;
        h.set("cache-control", `public, max-age=${total}`);
        h.set("x-atv-stored-at", String(Math.floor(now() / 1000)));
        h.set("x-atv-fresh", String(decision.fresh));
        h.delete("set-cookie");
        // Stored optimistic: mark stored BEFORE put settles so
        // the miss response carries policy cache headers (was:
        // waitUntil put -> stored=false -> bypass-store on every
        // build, repeat polls rebuilt). Await put so a quota/
        // store failure is surfaced (x-atv-cache-put-error) and
        // a repeat poll is a real hit, not a race with put.
        stored = true;
        try {
          await cache.put(key, new Response(bytes, { status: 200, headers: h }));
        } catch (e) {
          stored = false;
          putError = String((e && e.message) || e || "put failed").slice(0, 120);
        }
      }
      return { status: resp.status, headers: new Headers(resp.headers), bytes, stored, putError, degradedKept };
    })().catch((error) => ({ error }));
    inflight.set(key, work);
    work.finally(() => { if (inflight.get(key) === work) inflight.delete(key); });
    return work;
  }

  // Truthful age at edge serve: cached body carries ageSec/
  // stale/servedAt computed at build; rewrite them from the
  // stored-at age so a stale copy never claims ageSec:0.
  async function restamped(resp, policy, mark, age) {
    if (!policy.restamp) {
      const headers = browserHeaders(resp, policy, mark, age);
      return new Response(resp.body, { status: resp.status, headers });
    }
    let text = "";
    try { text = await resp.text(); }
    catch {
      return new Response(null, { status: resp.status,
        headers: browserHeaders(resp, policy, mark, age) });
    }
    // Age truth (§2): ageSec/stale/Age derive from the body's
    // snapshotAt (oldest data time), never stored-at. Stored-at
    // only drives fresh/SWR window decisions in serve().
    const snap = /"snapshotAt"\s*:\s*"([^"]+)"/.exec(text) ||
      /"dataAt"\s*:\s*"([^"]+)"/.exec(text);
    const snapMs = snap ? Date.parse(snap[1]) : NaN;
    const ageSec = Number.isFinite(snapMs)
      ? Math.max(0, Math.round((now() - snapMs) / 1000))
      : Math.max(0, Math.round(age));
    const headers = browserHeaders(resp, policy, mark, ageSec);
    text = text
      .replace(/"ageSec"\s*:\s*\d+/, '"ageSec":' + ageSec)
      .replace(/"stale"\s*:\s*(true|false)/,
        '"stale":' + (ageSec >= policy.fresh ? "true" : "false"))
      .replace(/"servedAt"\s*:\s*"[^"]*"/,
        '"servedAt":"' + new Date(now()).toISOString() + '"');
    headers.delete("content-length");
    headers.delete("etag");
    return new Response(text, { status: resp.status, headers });
  }
  function materialisedResponse(mat, policy, mark) {
    const h = new Headers(mat.headers);
    // Only stored responses get the policy cache headers; an
    // unstoreable (empty/degraded/error/no-store) response keeps
    // the handler's own headers exactly.
    if (mat.stored) h.set("cache-control",
      `public, max-age=0, s-maxage=${policy.fresh}, stale-while-revalidate=${policy.swr}`);
    if (mat.putError) h.set("x-atv-cache-put-error", mat.putError);
    if (mat.degradedKept) h.set("x-atv-cache-degraded", "kept-existing");
    h.set("x-atv-cache", mark);
    return new Response(mat.bytes, { status: mat.status, headers: h });
  }

  function refreshInBackground(key, policy, produce, ctx, existing) {
    if (inflight.has(key)) return;
    const lastFail = refreshFailAt.get(key) || 0;
    if (now() - lastFail < REFRESH_BACKOFF_MS) return;
    const p = runOnce(key, policy, produce, ctx, true, existing).then((mat) => {
      if (!mat || mat.error || !mat.stored) refreshFailAt.set(key, now());
      else refreshFailAt.delete(key);
    });
    if (ctx && ctx.waitUntil) ctx.waitUntil(p);
  }

  // Returns a Response, or null when the caller should produce
  // directly (not cacheable / not eligible).
  async function serve({ request, url, ctx, produce, policy }) {
    policy = policy || policyFor(url);
    if (!policy || !cache || !requestEligible(request, url)) return null;
    const key = normalizeCacheKey(url);

    const hit = await cache.match(key).catch(() => null);
    if (hit) {
      const storedAt = Number(hit.headers.get("x-atv-stored-at") || 0);
      const fresh = Number(hit.headers.get("x-atv-fresh") || policy.fresh);
      const age = storedAt ? now() / 1000 - storedAt : Infinity;
      // Existing-entry stats for the count/kind guard, read
      // from a clone only when a refresh may run (age>=fresh,
      // restamp routes) so fresh hits stay cheap.
      let existing = null;
      if (policy.restamp && age >= fresh) {
        try {
          const bytes = new Uint8Array(await hit.clone().arrayBuffer());
          existing = { count: payloadCount(bytes),
            kinds: payloadKindCounts(bytes), age };
        } catch { existing = null; }
      }
      const etag = hit.headers.get("etag");
      const inm = request.headers.get("if-none-match");
      if (etag && inm && inm === etag && age < fresh + policy.swr) {
        if (age >= fresh) refreshInBackground(key, policy, produce, ctx, existing);
        return new Response(null, { status: 304, headers: browserHeaders(hit, policy, "hit", age) });
      }
      if (age < fresh) return restamped(hit, policy, "hit", age);
      if (age < fresh + policy.swr) {
        refreshInBackground(key, policy, produce, ctx, existing);
        return restamped(hit, policy, "stale", age);
      }
      // Stale-if-error window: refresh inline once; on failure
      // (or recent failure backoff) serve the stale copy.
      const lastFail = refreshFailAt.get(key) || 0;
      if (now() - lastFail >= REFRESH_BACKOFF_MS) {
        const mat = await runOnce(key, policy, produce, ctx, true, existing);
        if (mat && mat.stored) return materialisedResponse(mat, policy, "miss");
        refreshFailAt.set(key, now());
        // §1d: fresh-but-unstoreable (empty/degraded/shrunk)
        // never replaces the stale good copy in SIE either.
        if (mat && mat.degradedKept) { /* fall through to stale */ }
      }
      const staleHit = await cache.match(key).catch(() => null);
      if (staleHit) return restamped(staleHit, policy, "stale-error", age);
      // Entry expired between match and re-match: fall through.
    }

    const mat = await runOnce(key, policy, produce, ctx);
    if (!mat || mat.error) throw (mat && mat.error) || new Error("produce failed");
    return materialisedResponse(mat, policy, mat.stored ? "miss" : "bypass-store");
  }

  return { serve, _inflight: inflight };
}

// Workers Cache (tiered, in front of the Worker) gate. It caches
// by response headers for EVERY route and heuristically caches a
// header-less 200 for ~2h, so index.js stamps this on every
// response: public ONLY for a stored allowlist hit/miss (the same
// allowlist as above — signed/player/manifest/video/subtitle/
// resolve routes can never be stored, whatever s-maxage their
// handler sent), no-store for everything else including
// bypass-store (empty/degraded/error) and stale serves (an old
// copy must not be re-pinned as fresh in the upper tier; the
// tiered SWR revalidation re-runs the Worker, which serves stale
// cheaply until its background refresh lands, then hit/miss).
// max-age (not s-maxage: s-maxage disables SWR in Workers Cache)
// in the CDN-only header; browser Cache-Control is untouched.
export function cdnCacheControl(url, resp) {
  // §2: upper tier cannot restamp body age (Age:52 + ageSec:0
  // measured), so Live list/single are always no-store there;
  // the Worker edge cache below still serves/restamps them.
  if (url.pathname === "/api/sources" &&
      (url.searchParams.has("list") ||
       (url.searchParams.get("home") && url.searchParams.get("away"))))
    return "no-store";
  const policy = policyFor(url) || staticPolicy(url.pathname);
  const mark = resp.headers.get("x-atv-cache");
  if (!policy || resp.status !== 200 || (mark !== "hit" && mark !== "miss"))
    return "no-store";
  return `public, max-age=${policy.fresh}, stale-while-revalidate=${policy.swr}, stale-if-error=${policy.sie}`;
}
