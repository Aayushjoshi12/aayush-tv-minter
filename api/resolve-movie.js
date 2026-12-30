// resolve-movie.js — server-side resolver for the Movies page of Aayush TV.
//
// Deploy as api/resolve-movie.js next to api/resolve.js (same Vercel-style
// serverless handler, same CORS-open pattern).
//
// THREE SOURCES, in order (per the user's instruction — primary +
// backups, all found by reverse-engineering):
//   PRIMARY — net52.cc/pv (the user's actual NetMirror link).
//     A Prime Video mirror app. Its catalogue comes from its own PHP
//     backend (homepage.php / search.php / post.php / mini-modal-info),
//     its titles use internal 27-char ids (NOT TMDB ids), and its
//     video is real HLS (.m3u8) with multi-audio and subtitles.
//   SECOND — LokLok mobile API (ga-mobile-api.loklok.tv/cms/app).
//     Found 2026-11-11 by RE'ing the NetMirror Android APK (v3.0.1,
//     com.streamhub.streamhub_app) with REA/JADX: the app's own video
//     backend is the aoneroom H5 API, which needs a per-device token
//     (not cracked), but the same catalogue is served by LokLok's
//     mobile API with NO token — only three static headers. Call shape
//     from the open-source filmhot site (phongna07/filmhot).
//     Akamai 403-blocks data-centre IPs from this VM, so reachability
//     must be verified live from Vercel/Azure (see ?loklok= / ?lokplay=).
//   BACKUP — net79.cc / net27.cc / netmirrors.vip (the Astro NetMirror).
//     Catalogue from TMDB, video via /api/embed-tmdb as direct signed
//     .mp4 streams (360p-2160p, ~9h expiry, no DRM, CORS *).
//
// WHY A SERVER IS NEEDED:
//   - The Astro API sends no Access-Control-Allow-Origin header, so a
//     browser cannot call it directly.
//   - net52's master manifest is hotlink-protected: it only answers
//     when the request carries Referer: https://net52.cc/pv/ and NO
//     Origin header (a browser on aayushlife.live always sends an
//     Origin, and gets 403/404). Everything downstream of the manifest
//     — the variant/audio manifests and segments on freecdn4.top —
//     is openly accessible and loads fine with an Origin (verified
//     2026-11-11). So this resolver fetches the master manifest
//     server-side (with the right Referer, no Origin) and serves it
//     back with CORS *; the browser's hls.js then fetches the
//     variants and segments directly from freecdn4.top. Only the tiny
//     manifest (~4KB) passes through Vercel — no video bandwidth.
//   - The video CDN for the Astro mp4s rate-limits data-centre IPs
//     (429), so mp4 links are NOT validated server-side here; the
//     visitor's browser fetches them from a residential IP.
//
// HOW NET52 WORKS (reverse-engineered 2026-11-11):
//   - GET /pv/homepage.php?p=movie|show -> {slider: [{id, title, img,
//     desc, ua, namelogo}], post: [{cate, ids: "id1,id2,..."}]}.
//   - GET /pv/search.php?s=<query> -> {searchResult: [{id, t, y, r}]}.
//   - GET /pv/mini-modal-info.php?id=<id> -> {title, ua, year, desc,
//     runtime}. (Posters need no call: https://imgcdn.kim/pv/341/<id>.jpg)
//   - GET /pv/post.php?id=<id> -> full details + episodes[] (each
//     episode has its own id) + suggest[] for TV series.
//   - GET /pv/playlist.php?id=<id>&tm=<Date.now() ms> -> [{sources:
//     [{file, label, type}], tracks: [{kind, file, label}]}]. The
//     sources are /pv/hls/<id>.m3u8[?q=1080p|720p|480p]&in=::<token>
//     ::<epoch>::su::F2 — Auto, Full HD, Mid HD (default), Low HD.
//     Subtitles are .srt files on pv.subscdn.top (CORS *).
//   - The app appends &t=<Timestamp> (a localStorage ms timestamp) to
//     most calls; the server accepts a fresh Date.now() (verified).
//
// HOW THE ASTRO BACKUP WORKS (reverse-engineered 2026-11-11):
//   - GET /api/catalog/hero, /api/catalog/trending?window=day|week,
//     /api/catalog/search-hybrid?q= -> items with real TMDB ids.
//   - GET /api/embed-tmdb/<tmdbId>?type=movie|tv&se=&ep= -> signed
//     .mp4 streams + captions (served through the mirror's proxy).
//   - The home rails (/api/catalog/aoneroom-home) carry tmdbId 0 for
//     every item, so they cannot feed the embed endpoint and are NOT
//     used. The mirror domain rotates (net77.cc was Cloudflare-
//     challenged on 11 Nov 2026); the resolver tries each in order.
//
// ENDPOINT: GET /api/resolve-movie
//   NET52 (primary):
//   ?home=movie|show          -> 200 {"ok": true, "source": "net52",
//                               "featured": [{id,title,year,poster,desc,img}],
//                               "rows": [{name, items: [{id, poster}]}]}
//                               (titles for rows come via ?info= below)
//   ?q=<query>                -> 200 {"ok": true, "source": "net52",
//                               "items": [{id,title,year,runtime,poster}]}
//   ?info=<id1>,<id2>,...     -> 200 {"ok": true, "items": [{id,title,
//                               year,runtime,type}]} (max 20 ids)
//   ?detail=<id>              -> 200 {"ok": true, ...post.php fields,
//                               "episodes": [{id,t,s,ep,time,r_date}],
//                               "suggest": [{id}]}
//   ?play=<id>&title=<title>  -> 200 {"ok": true, "source": "net52",
//                               "kind": "hls", "manifestUrl": "<resolver
//                               manifest proxy URL for the Auto stream>",
//                               "qualities": [{label,resolution,manifestUrl}],
//                               "tracks": [{label,lang,url}]}
//                               If net52 has no sources and a title was
//                               given, it falls back to the Astro backup
//                               (below) and returns kind "mp4" instead.
//   ASTRO (backup):
//   ?hero=1 | ?trending=day|week | ?aq=<query>
//                            -> 200 {"ok": true, "source": "netmirror",
//                               "items": [{tmdbId,type,title,year,poster,
//                               backdrop,rating,overview}]}
//   ?embed=<tmdbId>&type=movie|tv&se=<n>&ep=<n>
//                            -> 200 {"ok": true, "source": "netmirror",
//                               "kind": "mp4", "title", "year", "type",
//                               "streams": [{url,resolution,size}],
//                               "captions": [{lang,name,url}], "noSource",
//                               "error"}
//   SHARED:
//   ?manifest=<urlencoded net52 .m3u8 URL>
//                            -> 200 the master manifest (CORS *, m3u8
//                              content-type). Only net52 /pv/hls/ URLs.
//   ?sub=<urlencoded absolute .srt URL>
//                            -> 200 the subtitle converted SRT -> VTT
//                              (text/vtt, CORS *), so <track> can load it.
//   MOVIESMOD DOWNLOAD (one-click download link):
//   ?dq=<query>                -> 200 {"ok": true, "source": "moviesmod",
//                               "items": [{title, year, slug, pageUrl}]}
//                               (the Movies page search box searches
//                               MoviesMod only — see below)
//   ?dlall=<title>&year=<year>  -> 200 {"ok": true, "source":
//                               "moviesmod", "qualities": [{quality,
//                               downloadUrl, filename, size,
//                               pageUrl}]} — one live file per
//                               quality MoviesMod has (480p/720p/
//                               1080p/2160p, highest first). The
//                               page shows these as a quality
//                               picker. (12 Nov 2026)
//   ?dl=<title>&year=<year>&quality=<480p|720p|1080p|2160p>
//                            -> 200 {"ok": true, "source": "moviesmod",
//                               "downloadUrl": "<DriveSeed file page>",
//                               "quality": "720p", "filename": "...mkv",
//                               "pageUrl": "<moviesmod page>"}
//                               or {"ok": true, "noSource": true}.
//   -> 400 on a missing/unknown mode. 502 when every upstream fails.
//
// SAFETY: only fetches public, unauthenticated catalogue, detail,
// playlist and manifest endpoints. No secrets, no shell, no storage.
// Returned URLs are time-limited and only ever sent to the user's own
// browser.

// The catalogue is NOT bundled into the function: a 5MB static
// import crashed the Vercel function (FUNCTION_INVOCATION_FAILED
// on every endpoint — the bundler could not handle it). Instead
// the index lives as a static file (public/modlist-index.json,
// ~3.9MB) and is fetched once at runtime and cached in memory.
// The chunks (api/modlist-index-N.js) are the build artifacts;
// the loader (api/modlist-index.js) is unused by the resolver.
import crypto from "node:crypto";

let MODLIST_INDEX_CACHE = null;
let MODLIST_INDEX_PROMISE = null;
const MODLIST_INDEX_URL =
  "https://raw.githubusercontent.com/Aayushjoshi12/aayush-tv-minter/main/public/modlist-index.json";
async function loadMoviesModIndex() {
  if (MODLIST_INDEX_CACHE) return MODLIST_INDEX_CACHE;
  if (!MODLIST_INDEX_PROMISE) {
    MODLIST_INDEX_PROMISE = (async () => {
      const r = await fetchWithTimeout(
        MODLIST_INDEX_URL,
        { "User-Agent": UA },
        30000
      );
      if (!r.ok) throw new Error("index HTTP " + r.status);
      const data = await r.json();
      MODLIST_INDEX_CACHE = Array.isArray(data) ? data : [];
      return MODLIST_INDEX_CACHE;
    })().catch((e) => {
      MODLIST_INDEX_PROMISE = null;
      throw e;
    });
  }
  return MODLIST_INDEX_PROMISE;
}

const NET52_BASES = [
  "https://net52.cc/pv",
  "https://pcmirror.cc/pv",
];
const NET52_REFERER = "https://net52.cc/pv/";
const NET52_IMG = "https://imgcdn.kim/pv/341/";

const ASTRO_MIRRORS = [
  "https://net79.cc",
  "https://net27.cc",
  "https://netmirrors.vip",
];

const UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 " +
  "(KHTML, like Gecko) Chrome/126.0 Safari/537.36";

// --- SSRF / body-cap / rate-limit helpers (6 Dec 2026 fix batch) ---
// Duplicated per handler on purpose: a shared module under api/
// would itself count as a Vercel function (12-function Hobby cap).
// NOTE: hostname checks stop literal private/loopback/link-local
// targets and credential-bearing URLs; they cannot stop DNS
// rebinding (a public name resolving to a private address) —
// that needs resolver-level pinning, out of scope here.
function isPrivateHost(hostname) {
  const h = String(hostname || "").toLowerCase().replace(/^\[|\]$/g, "");
  if (!h || h === "localhost" || h.endsWith(".localhost") ||
      h.endsWith(".local") || h.endsWith(".internal")) return true;
  if (h.includes(":")) {
    // IPv6 literal: loopback, unspecified, link-local, unique-local,
    // and v4-mapped forms (the URL parser normalises
    // ::ffff:127.0.0.1 to ::ffff:7f00:1).
    return h === "::1" || h === "::" || h.startsWith("fe8") ||
      h.startsWith("fe9") || h.startsWith("fea") || h.startsWith("feb") ||
      h.startsWith("fc") || h.startsWith("fd") || h.startsWith("::ffff:");
  }
  const m = h.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (!m) return false; // a DNS name, not an IP literal
  const a = +m[1], b = +m[2];
  return a === 0 || a === 10 || a === 127 || a >= 224 ||
    (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127) ||
    (a === 198 && (b === 18 || b === 19)) ||
    (a === 192 && b === 0) || (a === 198 && b === 51) ||
    (a === 203 && b === 0);
}
function parsePublicUrl(str, httpsOnly) {
  try {
    const u = new URL(String(str || ""));
    if (httpsOnly ? u.protocol !== "https:" : !/^https?:$/.test(u.protocol)) return null;
    if (u.username || u.password) return null;
    if (isPrivateHost(u.hostname)) return null;
    return u;
  } catch {
    return null;
  }
}
async function readCapped(res, maxBytes, ctrl) {
  if (!res.body) return new Uint8Array(0);
  const reader = res.body.getReader();
  const chunks = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      try { if (ctrl) ctrl.abort(); } catch {}
      try { await reader.cancel(); } catch {}
      throw new Error("Response body too large");
    }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) { out.set(c, off); off += c.byteLength; }
  return out;
}
// Wrap a Response so body reads share the fetch deadline (the
// timer is only cleared once the body is fully read; if the body
// is never read the deadline aborts it) and are size-capped.
// Callers keep using .ok/.status/.url/.headers/.text()/.json()/
// .arrayBuffer() exactly as before.
function wrapResponse(res, ctrl, maxBytes, timer) {
  let bytesP = null;
  const bytes = () =>
    bytesP ||
    (bytesP = readCapped(res, maxBytes, ctrl).finally(() => clearTimeout(timer)));
  const decode = async () => new TextDecoder().decode(await bytes());
  return {
    ok: res.ok,
    status: res.status,
    url: res.url,
    headers: res.headers,
    text: decode,
    json: async () => JSON.parse(await decode()),
    arrayBuffer: async () => {
      const b = await bytes();
      return b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength);
    },
    // For status-only checks: drop the body instead of holding
    // the socket until the deadline aborts it.
    cancel: async () => {
      clearTimeout(timer);
      try { if (res.body) await res.body.cancel(); } catch {}
    },
  };
}
// fetch with a deadline covering headers AND body, a body size
// cap, and manual redirects re-validated hop by hop (a public URL
// must not be able to bounce the server onto a private one).
// validate(URL) -> bool is an optional extra per-hop host check.
async function fetchGuarded(url, init, timeoutMs, maxBytes, validate) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  if (timer.unref) timer.unref();
  let current = String(url);
  let method = (init && init.method) || "GET";
  let body = init && init.body;
  try {
    for (let hop = 0; hop <= 3; hop++) {
      const u = parsePublicUrl(current, false);
      if (!u || (validate && !validate(u))) throw new Error("Blocked URL host");
      const res = await fetch(u.href, {
        ...(init || {}),
        method,
        body,
        redirect: "manual",
        signal: ctrl.signal,
      });
      if ([301, 302, 303, 307, 308].includes(res.status)) {
        const loc = res.headers.get("location");
        try { if (res.body) await res.body.cancel(); } catch {}
        if (!loc || hop === 3) throw new Error("Too many redirects");
        current = new URL(loc, u).href;
        if (res.status === 303 ||
            ((res.status === 301 || res.status === 302) && method === "POST")) {
          method = "GET";
          body = undefined;
        }
        continue;
      }
      return wrapResponse(res, ctrl, maxBytes, timer);
    }
    throw new Error("Too many redirects");
  } catch (e) {
    clearTimeout(timer);
    throw e;
  }
}
// Basic per-IP token bucket. Serverless caveat: buckets live in
// this instance's memory only, so the effective limit is
// per-warm-instance, not global — it blunts bursts/abuse from one
// client, it is not a hard quota. Bucket key prefers x-real-ip
// (set by Vercel's edge to the connecting IP) over the first
// x-forwarded-for entry, which a client can spoof to mint itself
// a fresh bucket per request; XFF/socket are fallbacks only.
const RL_BUCKETS = new Map();
function rateLimited(req, limitPerMin, burst, scope) {
  const headers = req.headers || {};
  const ip =
    String(headers["x-real-ip"] || "").trim() ||
    String(headers["x-forwarded-for"] || "").split(",")[0].trim() ||
    (req.socket && req.socket.remoteAddress) ||
    "unknown";
  const key = (scope || "") + "|" + ip;
  const now = Date.now();
  let b = RL_BUCKETS.get(key);
  if (!b) {
    if (RL_BUCKETS.size > 10000) RL_BUCKETS.clear();
    b = { tokens: burst, at: now };
    RL_BUCKETS.set(key, b);
  }
  b.tokens = Math.min(burst, b.tokens + ((now - b.at) * limitPerMin) / 60000);
  b.at = now;
  if (b.tokens < 1) return true;
  b.tokens -= 1;
  return false;
}
// Debug/diagnostic modes are off unless DEBUG_TOKEN is set in the
// deployment env AND the caller presents it (x-debug-token header
// preferred; ?debug_token= for quick manual checks). Fail-closed:
// no env token, no debug output for anyone.
function debugAllowed(req) {
  const want = process.env.DEBUG_TOKEN || "";
  if (!want) return false;
  const got = String(
    (req.headers && req.headers["x-debug-token"]) ||
      (req.query && req.query.debug_token) ||
      ""
  );
  if (!got || got.length !== want.length) return false;
  let diff = 0;
  for (let i = 0; i < want.length; i++) diff |= got.charCodeAt(i) ^ want.charCodeAt(i);
  return diff === 0;
}

// Deadline covers headers AND body; bodies are size-capped and
// redirect hops re-validated as public http(s). The default cap
// is large because the modlist index JSON is ~3.9MB; manifest /
// subtitle / probe calls pass tighter caps. The old version
// cleared the timer when headers arrived, so a slow-drip body
// (e.g. a candidate mp4 ignoring Range) could hang or OOM the
// function.
function fetchWithTimeout(url, headers, timeoutMs, mode, maxBytes) {
  return fetchGuarded(
    url,
    { headers, ...(mode ? { mode } : {}) },
    timeoutMs,
    maxBytes || 16 * 1024 * 1024
  );
}

const selfUrl = () =>
  (process.env.SELF_BASE || "https://aayush-tv-minter.vercel.app") +
  "/api/resolve-movie";

// ---------- Nexus (nxsha.space) — direct resolver ----------
//
// Nexus is Skyflix's default server. Its web player is an iframe
// embed that fires clickunder ad tabs and shows a robot-check
// overlay; its API, reverse-engineered 21 Nov 2026, is fully open,
// so this resolver calls it server-side and hands the page a
// DIRECT stream instead: no iframe, no ads, and the page's own
// player (watchdog + fallback) treats it like the other direct
// servers.
//
// Scheme (verified live 21 Nov 2026 — /api/servers decrypts to
// the 34-provider roster, /api/sources returns direct links for
// Inception, Michael and Dhindora S2): CryptoJS AES, OpenSSL
// salted format, one hardcoded passphrase. Encrypt the request
// payload (plus _req_ts = Date.now() and _req_salt = 10 random
// base36 chars), URL-safe base64 it, pass as q=. Decrypt the
// reply's _hash the same way. The key is NEXUS'S OWN public key,
// published in their public JS bundle (anyone can extract it); it
// lives here server-side only and is never sent to the browser.
// If Nexus rotates it, re-extract from their JS: look for the
// module doing AES.decrypt(f, t) / AES.encrypt(r, t) with a
// 64-char hex constant just above it. process.env.NEXUS_KEY wins
// when set, so the key can move to a Vercel env var later.
const NX_BASE = "https://nxsha.space";
// v8 scheme (30 Dec 2026): CryptoJS AES gone; player loads a WASM
// XChaCha20-Poly1305 cipher, wire "v8."+base64url(nonce|ct|tag).
// Fetch+cache their wasm (filename content-hashed; env override
// NEXUS_WASM_URL on rotation), instantiate once, glue exports
// k0 alloc / w3 free / u8 outLen / f6 encrypt / d1 decrypt,
// import env.z4 random fill. Payload: no _req_ts/_req_salt,
// tmdbId string. Verified live: nitro 6, castle 15 sources Dune 2.
let nxCipherP = null;
function nxCipher() {
  if (!nxCipherP) {
    nxCipherP = (async () => {
      const url = process.env.NEXUS_WASM_URL ||
        "https://nxsha.space/24cf4298479ae452.wasm";
      const r = await fetchWithTimeout(url, { "User-Agent": UA }, 10000, null, 512 * 1024);
      if (!r.ok) throw new Error("nx wasm " + r.status);
      const buf = await r.arrayBuffer();
      let memory;
      const { instance } = await WebAssembly.instantiate(buf, {
        env: { z4(a, c) {
          const d = new Uint8Array(memory.buffer, a, c);
          for (let i = 0; i < d.length; i += 65536)
            crypto.getRandomValues(d.subarray(i, i + 65536));
        } },
      });
      const ex = instance.exports;
      memory = ex.memory;
      const enc = new TextEncoder(), dec = new TextDecoder();
      const call = (fn, str) => {
        const d = enc.encode(str), g = ex.k0(d.length);
        new Uint8Array(memory.buffer, g, d.length).set(d);
        let h = 0, j = 0;
        try {
          h = fn(g, d.length); j = ex.u8();
          if (!h || !j) return null;
          return dec.decode(new Uint8Array(memory.buffer, h, j).slice());
        } finally { ex.w3(g, d.length); if (h) ex.w3(h, j); }
      };
      return {
        encrypt: (o) => call(ex.f6, JSON.stringify(o)),
        decrypt: (str) => { const b = call(ex.d1, str); return b ? JSON.parse(b) : null; },
      };
    })().catch((e) => { nxCipherP = null; throw e; });
  }
  return nxCipherP;
}
async function nxEncrypt(obj) {
  const c = await nxCipher();
  const q = c.encrypt(obj);
  if (!q) throw new Error("nx encrypt failed");
  return q;
}
async function nxDecrypt(hash) {
  const c = await nxCipher();
  const d = c.decrypt(String(hash || ""));
  if (!d) throw new Error("nx decrypt failed");
  return d;
}

// Web providers worth asking, best first. nitro is the player's
// default but returns 0 sources for some titles (Dhindora), so
// the order is a preference, not a guarantee — every provider is
// asked in parallel and the best answering source wins.
const NX_PROVIDERS = ["nitro", "castle", "streamflix", "purstream", "awsind", "watchout", "mahalala", "hdplay", "zoko"]; // roster 30 Dec 2026

async function nxSources(provider, tmdbId, type, season, episode) {
  try {
    // imdb_id is accepted but ignored by the API (verified: an
    // empty or dummy imdb_id returns the same sources), so the
    // resolver never needs to resolve it.
    const q = await nxEncrypt({ ex_lang: true, provider, tmdbId: String(tmdbId), imdb_id: "", type, season, episode });
    const r = await fetchWithTimeout(`${NX_BASE}/api/sources?q=${encodeURIComponent(q)}`, { "User-Agent": UA, Referer: NX_BASE + "/embed/" + type + "/" + tmdbId }, 8000);
    if (!r.ok) return { sources: [], http: r.status, err: "http " + r.status };
    const d = await nxDecrypt((await r.json())._hash || "");
    const srcs = (d && d.sources) || [];
    return { sources: Array.isArray(srcs) ? srcs : [], http: r.status, err: "" };
  } catch (e) { return { sources: [], http: 0, err: String((e && e.message) || e).slice(0, 80) }; }
}

function nxQualityScore(s) {
  const t = String(s.quality || s.label || "");
  const m = /(\d{3,4})\s*p/i.exec(t);
  if (m) return parseInt(m[1], 10);
  if (/4k|2160/i.test(t)) return 2160;
  return 720; // "Auto" / unlabeled (e.g. streamflix mp4): assume HD
}
// The quality a copy REALLY plays at (4 Dec 2026): labels lie —
// purstream's "1080p" manifest holds a single 1280x720 variant.
// For an m3u8 the manifest text says the truth (max RESOLUTION
// height); for an mp4 there is nothing to read, so the label stands.
function nxActualQuality(c, r) {
  if (c.kind === "m3u8" && typeof r === "string") {
    let best = 0;
    for (const m of r.matchAll(/RESOLUTION=\d+x(\d+)/g)) best = Math.max(best, parseInt(m[1], 10));
    if (best) return best;
  }
  return nxQualityScore(c);
}
// Every probed-working copy, one per quality tier, best first —
// the Server 2 quality menu (4 Dec 2026). m3u8 entries carry their
// rewritten manifest text (the page cannot fetch the manifest URL
// itself — CORS); mp4 entries carry the direct URL.
async function nxListSources(cands) {
  const collect = (probed, out, seen) => {
    for (const w of probed) {
      if (!w) continue;
      const q = nxActualQuality(w.c, w.r);
      if (seen.has(q)) continue;
      seen.add(q);
      if (w.c.kind === "mp4") {
        out.push({ quality: q, kind: "mp4", provider: w.c.provider, label: w.c.label, url: w.c.url });
      } else {
        out.push({ quality: q, kind: "m3u8", provider: w.c.provider, label: w.c.label, manifest: rewriteManifestText(w.r, w.c.url, "") });
      }
    }
  };
  const probePool = async (pool) => {
    if (!pool.length) return [];
    return Promise.all(pool.map((c) => nxProbe(c).then((r) => (r ? { c, r } : null))));
  };
  const out = [], seen = new Set();
  collect(await probePool(cands.slice(0, 12)), out, seen);
  if (!out.length) {
    for (const kind of ["m3u8", "mp4"]) {
      collect(await probePool(cands.slice(12).filter((c) => c.kind === kind).slice(0, 6)), out, seen);
      if (out.length) break;
    }
  }
  // Sort by ACTUAL quality (collection order is label order, and a
  // mislabeled entry would otherwise sit above a true copy).
  // Stable sort, so within a tier the best provider stays first.
  out.sort((a, b) => b.quality - a.quality);
  return out;
}
function nxLangScore(s) {
  const t = String(s.quality || s.label || "");
  if (/english/i.test(t)) return 0;
  if (/hindi|tamil|telugu|bengali|malayalam|kannada|punjabi|marathi/i.test(t)) return 2;
  return 1;
}

// Collect direct (non-embed) candidates across all providers:
// org_uri is the un-proxied original — prefer it when present
// (streamflix's org_uri is the direct MKV file).
function nxCandidates(results) {
  const out = [];
  results.forEach((list, pi) => {
    for (const s of list || []) {
      if (!s || s.isEmbed) continue;
      const url = s.org_uri || s.url;
      if (!url || !/^https:\/\//.test(url)) continue;
      const kind = /\.m3u8(\?|$)/i.test(url) ? "m3u8" : /\.(mp4|mkv)(\?|$)/i.test(url) ? "mp4" : null;
      if (!kind) continue;
      out.push({ url, kind, provider: s.provider || NX_PROVIDERS[pi], label: s.label || s.quality || "", pi });
    }
  });
  // Highest quality FIRST (3 Dec 2026): the old sort put the
  // provider index first, so an early provider's 720p beat a later
  // provider's 1080p — and streamflix's "Auto" mp4 (assumed 720)
  // beat mahalala's 2160p mp4, so movies like Inception played
  // from a 720p file while 1080p/2160p copies existed. Same quality
  // still prefers the earlier provider, then English.
  out.sort((a, b) => nxQualityScore(b) - nxQualityScore(a) || a.pi - b.pi || nxLangScore(a) - nxLangScore(b));
  return out;
}

// Probe a candidate from here (Vercel): a direct stream must
// answer and look like what it claims. Returns the manifest text
// for a good m3u8, true for a good mp4, null otherwise. m3u8 is a
// plain GET expecting 200 + #EXTM3U (the manifest is served to
// the page through the blob-URL trick, so no CORS is needed on
// the manifest itself; the tap-test decides whether its segments
// play in Chrome). mp4 is a ranged GET expecting 206/200 + a
// video content-type.
async function nxProbe(c) {
  try {
    const headers = { "User-Agent": UA };
    if (c.kind === "mp4") headers.Range = "bytes=0-2047";
    const r = await fetchWithTimeout(c.url, headers, 6000, null, 1024 * 1024);
    if (!r.ok && r.status !== 206) return null;
    if (c.kind === "m3u8") {
      const text = await r.text();
      return text.startsWith("#EXTM3U") ? text : null;
    }
    const ct = (r.headers.get("content-type") || "").toLowerCase();
    return r.status === 206 || ct.includes("video") || ct.includes("octet-stream") ? true : null;
  } catch { return null; }
}

// Direct Watch cache: the Orion hash + master manifest are stable
// per title, so cache the rewritten master per (tmdbId, type,
// season, episode) and skip the embed-page fetch on repeat taps.
// The master itself has no expiry (its variant URLs are stable
// Orion paths); the variant playlists are still fetched fresh via
// ?manifest= (their segment URLs are signed and expire).
const WATCH_MASTER_CACHE = new Map();
const WATCH_MASTER_TTL_MS = 6 * 60 * 60 * 1000;
const WATCH_MASTER_MAX = 100;
function watchCacheGet(key) {
  const hit = WATCH_MASTER_CACHE.get(key);
  if (!hit) return null;
  if (Date.now() - hit.at > WATCH_MASTER_TTL_MS) {
    WATCH_MASTER_CACHE.delete(key);
    return null;
  }
  return hit.text;
}
const astraCache = new Map();
const astraInflight = new Map();
function watchCacheSet(key, text) {
  if (WATCH_MASTER_CACHE.size >= WATCH_MASTER_MAX) {
    const first = WATCH_MASTER_CACHE.keys().next().value;
    if (first) WATCH_MASTER_CACHE.delete(first);
  }
  WATCH_MASTER_CACHE.set(key, { at: Date.now(), text });
}

// ---------- net52 (primary) ----------

async function net52Get(path) {
  // Try each net52 base in order until one answers with 200 JSON.
  // One retry per base: net52 occasionally drops a request when
  // several arrive at once (transient 502s seen 2026-11-11).
  // Returns {base, data} so callers can resolve relative URLs
  // against the base that actually answered.
  let lastError = null;
  for (const base of NET52_BASES) {
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const res = await fetchWithTimeout(
          base + path,
          { "User-Agent": UA, Referer: NET52_REFERER },
          12000
        );
        if (!res.ok) {
          lastError = new Error(`${base} ${res.status}`);
          break;
        }
        return { base, data: await res.json() };
      } catch (e) {
        lastError = e;
        if (attempt === 0) {
          await new Promise((r) => setTimeout(r, 300));
        }
      }
    }
  }
  throw lastError || new Error("net52 failed");
}

const net52Poster = (id) => `${NET52_IMG}${id}.jpg`;

async function net52Home(kind) {
  const { data } = await net52Get(
    `/homepage.php?p=${kind === "show" ? "show" : "movie"}&t=${Date.now()}`
  );
  const featured = await Promise.all(
    (data.slider || []).map(async (s) => {
      // The slider carries no text title (it shows a logo image),
      // so resolve the title the same way the app does for a card.
      let title = "";
      try {
        const { data: info } = await net52Get(
          `/mini-modal-info.php?id=${s.id}&t=${Date.now()}`
        );
        title = info.title || "";
      } catch {
        // Title stays blank; the poster still shows.
      }
      return {
        id: s.id,
        title,
        year: "",
        poster: net52Poster(s.id),
        desc: s.desc || "",
        img: s.img || "",
      };
    })
  );
  const rows = (data.post || []).map((r) => ({
    name: r.cate || "",
    items: (r.ids || "")
      .split(",")
      .map((x) => x.trim())
      .filter(Boolean)
      .map((id) => ({ id, poster: net52Poster(id) })),
  }));
  return { ok: true, source: "net52", featured, rows };
}

async function net52Search(query) {
  const { data } = await net52Get(
    `/search.php?s=${encodeURIComponent(query)}&t=${Date.now()}`
  );
  const items = (data.searchResult || []).map((r) => ({
    id: r.id,
    title: r.t || "",
    year: r.y || "",
    runtime: r.r || "",
    poster: net52Poster(r.id),
  }));
  return { ok: true, source: "net52", items };
}

async function net52Info(ids) {
  const list = ids.split(",").map((x) => x.trim()).filter(Boolean).slice(0, 20);
  const items = await Promise.all(
    list.map(async (id) => {
      try {
        const { data: d } = await net52Get(
          `/mini-modal-info.php?id=${id}&t=${Date.now()}`
        );
        return {
          id,
          title: d.title || "",
          year: d.year || "",
          runtime: d.runtime || "",
          type: "",
        };
      } catch {
        return { id, title: "", year: "", runtime: "", type: "" };
      }
    })
  );
  return { ok: true, items };
}

async function net52Detail(id) {
  const { data: d } = await net52Get(`/post.php?id=${id}&t=${Date.now()}`);
  return {
    ok: true,
    source: "net52",
    id,
    title: d.title || "",
    year: d.year || "",
    type: d.type || "",
    ua: d.ua || "",
    match: d.match || "",
    runtime: d.runtime || "",
    hdsd: d.hdsd || "",
    d_lang: d.d_lang || "",
    desc: d.desc || d.m_desc || "",
    genre: d.genre || "",
    cast: d.cast || d.short_cast || "",
    director: d.director || "",
    poster: net52Poster(id),
    episodes: (d.episodes || []).filter(Boolean).map((e) => ({
      id: e.id,
      title: e.t || "",
      season: e.s || "",
      episode: e.ep || "",
      desc: e.ep_desc || "",
      time: e.time || "",
      date: e.r_date || "",
    })),
    suggest: (d.suggest || []).filter(Boolean).map((s) => ({
      id: s.id,
      poster: net52Poster(s.id),
    })),
  };
}

async function net52Play(id) {
  // Returns null when net52 has no sources for this id.
  // playlist.php builds a .m3u8 URL for ANY id, even a bogus one
  // (verified 2026-11-11: a garbage id still got a signed URL), so
  // the answer is only trusted when the master manifest itself
  // loads — the manifest is fetched from net52.cc, which answers
  // data-centre IPs fine (unlike the Astro video CDN), so this
  // check is reliable here.
  //
  // Try each base in turn and keep the first one whose manifest is
  // actually playable. The two bases serve different CDNs:
  // net52.cc serves freecdn4.top (reachable), pcmirror.cc serves
  // nm-cdn2.top, whose hosts refuse connections (verified
  // 2026-11-11: s15.nm-cdn2.top resolves but TCP/TLS fails, HTTP
  // 000, while freecdn4.top answers 200). A pcmirror manifest is
  // therefore unusable, so it is skipped and the other base tried.
  const tm = Date.now();
  for (const base of NET52_BASES) {
    let data;
    try {
      const res = await fetchWithTimeout(
        `${base}/playlist.php?id=${id}&tm=${tm}`,
        { "User-Agent": UA, Referer: NET52_REFERER },
        12000
      );
      if (!res.ok) continue;
      data = await res.json();
    } catch {
      continue;
    }
    const first = Array.isArray(data) ? data[0] : null;
    const sources = (first && first.sources) || [];
    if (!sources.length) continue;
    // The playlist's file paths are root-relative ("/pv/hls/…"), so
    // they resolve against the base's origin, not the full base —
    // the base itself already ends in "/pv", and joining it directly
    // would double it to "/pv/pv/hls/…" (a 404).
    const origin = new URL(base).origin;
    const abs = (file) =>
      file.startsWith("http") ? file : `${origin}${file}`;
    const qualities = sources
      .map((s) => {
        const url = abs(s.file);
        const m = /[?&]q=(\d+)p/.exec(url);
        return {
          label: s.label || "",
          resolution: m ? parseInt(m[1], 10) : 0,
          manifestUrl: `${selfUrl()}?manifest=${encodeURIComponent(url)}`,
        };
      })
      .sort((a, b) => a.resolution - b.resolution);
    const auto =
      qualities.find((q) => q.resolution === 0) || qualities[0];
    // Validate the Auto manifest before trusting the answer.
    // (A garbage id still gets a manifest, but it is a template:
    // its audio URI has an empty host — "https:///files/<id>/a/…" —
    // while a real manifest points at a real CDN host and carries
    // this title's id in the audio path. So the check requires a
    // real host AND this id in the audio URI. It also requires the
    // manifest's media to sit on a reachable CDN — freecdn4.top —
    // and rejects a manifest served only from nm-cdn2.top.)
    let valid = false;
    let masterText = "";
    try {
      const target = decodeURIComponent(
        new URL(auto.manifestUrl).searchParams.get("manifest")
      );
      const host = /^https:\/\/(net52\.cc|pcmirror\.cc)\//.exec(target);
      const referer = host ? `https://${host[1]}/pv/` : NET52_REFERER;
      const r = await fetchWithTimeout(
        target,
        { "User-Agent": UA, Referer: referer },
        10000
      );
      if (!r.ok) continue;
      const text = await r.text();
      if (!text.startsWith("#EXTM3U")) continue;
      const hasRealAudio =
        text.includes("/" + id + "/a/") && !text.includes("https:///");
      if (!hasRealAudio) continue;
      const usesReachableCdn = text.includes("freecdn4.top");
      const onlyUnreachableCdn =
        text.includes("nm-cdn2.top") && !usesReachableCdn;
      if (onlyUnreachableCdn) continue;
      valid = true;
      masterText = text;
    } catch {
      continue;
    }
    if (!valid) continue;
    // Slate check (2026-11-11): when the video site is throttling, it
    // serves the SAME 10-minute "STOP — Too Many Requests" clip for
    // every title — Dune and Project Hail Mary both point at file
    // 220884, whose 720p variant is 60 segments totalling 599.7s.
    // A real film is 90+ minutes, so a default variant shorter than
    // 20 minutes is a slate, not the film: reject it so the caller
    // falls back to the Astro backup instead of playing the warning.
    // NOTE: the playlist's quality entries all point at the SAME
    // master manifest (with a ?q= hint), so the variant URL must be
    // read out of the master manifest text itself, not from the
    // qualities list.
    try {
      const lines = masterText.split("\n");
      let vTarget = "";
      for (let i = 0; i < lines.length; i++) {
        if (
          lines[i].includes("#EXT-X-STREAM-INF") &&
          lines[i].includes("1280x720")
        ) {
          vTarget = (lines[i + 1] || "").trim();
          break;
        }
      }
      if (!vTarget) {
        // Fall back to the first variant URL in the master.
        for (let i = 0; i < lines.length; i++) {
          if (lines[i].startsWith("http")) {
            vTarget = lines[i].trim();
            break;
          }
        }
      }
      if (!vTarget) continue;
      const vr = await fetchWithTimeout(
        vTarget,
        { "User-Agent": UA, Referer: NET52_REFERER },
        10000
      );
      if (!vr.ok) continue;
      const vText = await vr.text();
      if (!vText.startsWith("#EXTM3U")) continue;
      let total = 0;
      for (const m of vText.matchAll(/#EXTINF:([\d.]+)/g)) {
        total += parseFloat(m[1]);
      }
      if (total > 0 && total < 1200) continue;
    } catch {
      continue;
    }
    const tracks = ((first && first.tracks) || [])
      .filter((t) => t && t.file)
      .map((t) => {
        const file = t.file.startsWith("http")
          ? t.file
          : `https:${t.file}`;
        return {
          label: t.label || "",
          lang: "",
          url: `${selfUrl()}?sub=${encodeURIComponent(file)}`,
        };
      });
    return {
      ok: true,
      source: "net52",
      kind: "hls",
      manifestUrl: auto.manifestUrl,
      qualities,
      tracks,
    };
  }
  return null;
}

// ---------- Astro backup (net79 / net27 / netmirrors.vip) ----------

async function astroFetch(path) {
  let lastError = null;
  for (const mirror of ASTRO_MIRRORS) {
    try {
      const res = await fetchWithTimeout(
        mirror + path,
        { "User-Agent": UA, Referer: mirror + "/" },
        12000
      );
      if (!res.ok) {
        lastError = new Error(`${mirror} ${res.status}`);
        continue;
      }
      return { mirror, data: await res.json() };
    } catch (e) {
      lastError = e;
    }
  }
  throw lastError || new Error("Astro failed");
}

function cleanItems(data) {
  const items = data.items || data.results || [];
  return items
    .filter((it) => it && it.tmdbId)
    .map((it) => ({
      tmdbId: it.tmdbId,
      type: it.type || "movie",
      title: it.title || "",
      year: it.year || "",
      poster: it.poster || "",
      backdrop: it.backdrop || "",
      rating: typeof it.rating === "number" ? it.rating : null,
      overview: it.overview || "",
    }));
}

async function astroEmbed(tmdbId, type, se, ep) {
  const { mirror, data } = await astroFetch(
    `/api/embed-tmdb/${tmdbId}?type=${type}&se=${se}&ep=${ep}`
  );
  const captions = (data.captions || [])
    .filter((c) => c && c.url)
    .map((c) => {
      const abs = c.url.startsWith("http") ? c.url : mirror + c.url;
      return {
        lang: c.lang || "",
        name: c.name || c.lang || "",
        url: `${selfUrl()}?sub=${encodeURIComponent(abs)}`,
      };
    });
  return {
    ok: true,
    source: "netmirror",
    kind: "mp4",
    title: data.title || "",
    year: data.year || "",
    type: data.type || type,
    poster: data.poster || "",
    expires: data.exp || null,
    noSource: !!data.noSource,
    error: data.error || null,
    streams: (data.streams || [])
      .filter((s) => s && s.url)
      .map((s) => ({
        url: s.url,
        resolution: s.resolution || 0,
        size: s.size || 0,
      }))
      .sort((a, b) => a.resolution - b.resolution),
    captions,
  };
}

// ---------- LokLok mobile API (no-token movie source) ----------
//
// Found 2026-11-11 by reverse-engineering the NetMirror Android APK
// (v3.0.1, package com.streamhub.streamhub_app, Flutter) with REA /
// JADX. The app's own video backend is the aoneroom H5 API
// (h5-api.aoneroom.com/wefeed-h5api-bff/subject/play), which needs a
// per-device token built inside the app's compiled Dart code — not
// cracked. BUT the same catalogue is served by LokLok's mobile API
// (ga-mobile-api.loklok.tv/cms/app), which needs NO token at all: only
// three static headers (lang, versioncode, clienttype). The call shape
// is taken from the open-source filmhot site (phongna07/filmhot),
// "a rapid movie website from the LokLok API":
//   POST search/v1/searchWithKeyWord {searchKeyWord, size:50, sort:"", searchType:""}
//     -> data.data.searchResults [{id, name, domainType (0=movie, 1=TV),
//        dramaType, releaseTime, ...}]
//   GET movieDrama/get?id=&category= (0=movie, 1=TV)
//     -> data.data {episodeVo: [{id, definitionList: [{code, description}],
//        subtitlingList: [{language, languageAbbr, subtitlingUrl}]}]}
//   GET media/previewInfo?category=&contentId=&episodeId=&definition=
//     -> data.data.mediaUrl (direct .mp4 / .m3u8)
// Akamai (edgesuite) 403-blocks data-centre IPs from this VM, so the
// API could NOT be verified from here — it must be verified live from
// Vercel/Azure. If the resolver host is blocked too, these functions
// return null and the Astro fallback still runs.
const LOKLOK_BASE = "https://ga-mobile-api.loklok.tv/cms/app";
const LOKLOK_HEADERS = {
  lang: "en",
  versioncode: "11",
  clienttype: "ios_jike_default",
};

async function loklokFetch(path, opts = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 12000);
  try {
    const res = await fetch(`${LOKLOK_BASE}${path}`, {
      headers: { ...LOKLOK_HEADERS, ...(opts.headers || {}) },
      signal: controller.signal,
      ...(opts.body ? { method: "POST", body: opts.body } : {}),
    });
    if (!res.ok) {
      // Surface the upstream status so the ?loklok= debug mode can
      // tell an Akamai 403 apart from a wrong response shape.
      const body = new TextDecoder().decode(
        await readCapped(res, 64 * 1024, controller).catch(() => new Uint8Array(0))
      );
      return { __status: res.status, __body: body.slice(0, 200) };
    }
    return JSON.parse(
      new TextDecoder().decode(await readCapped(res, 4 * 1024 * 1024, controller))
    );
  } catch (e) {
    return { __status: 0, __body: String((e && e.message) || e).slice(0, 120) };
  } finally {
    clearTimeout(timer);
  }
}

async function loklokSearch(keyword) {
  const j = await loklokFetch("/search/v1/searchWithKeyWord", {
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      searchKeyWord: keyword,
      size: 50,
      sort: "",
      searchType: "",
    }),
  });
  const list =
    j && j.data && Array.isArray(j.data.searchResults)
      ? j.data.searchResults
      : [];
  return list;
}

// Raw search result (with upstream status) for the ?loklok= debug mode.
async function loklokSearchDebug(keyword) {
  const j = await loklokFetch("/search/v1/searchWithKeyWord", {
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      searchKeyWord: keyword,
      size: 50,
      sort: "",
      searchType: "",
    }),
  });
  return j;
}

async function loklokPlay(title, year) {
  // Returns a ?play=-shaped answer, or null when LokLok has nothing.
  const results = await loklokSearch(title);
  if (!results.length) return null;
  const norm = (s) => String(s || "").toLowerCase().trim();
  const yr = (r) =>
    r.releaseTime ? String(r.releaseTime).slice(0, 4) : "";
  let pick =
    results.find(
      (r) => norm(r.name) === norm(title) && (!year || yr(r) === year)
    ) ||
    results.find((r) => norm(r.name) === norm(title)) ||
    results[0];
  // If a year was given and the pick is a different year, do NOT play
  // the wrong film (same rule as the Astro fallback).
  if (year && yr(pick) && yr(pick) !== year) {
    const byYear = results.find(
      (r) => norm(r.name) === norm(title) && yr(r) === year
    );
    if (!byYear) return null;
    pick = byYear;
  }
  const category = pick.domainType === 0 ? 0 : 1;
  const detail = await loklokFetch(
    `/movieDrama/get?id=${encodeURIComponent(pick.id)}&category=${category}`
  );
  const d = detail && detail.data;
  const eps = d && Array.isArray(d.episodeVo) ? d.episodeVo : [];
  if (!eps.length) return null;
  const ep = eps[0];
  const defs = Array.isArray(ep.definitionList) ? ep.definitionList : [];
  if (!defs.length) return null;
  const sorted = [...defs].sort(
    (a, b) => (Number(b.code) || 0) - (Number(a.code) || 0)
  );
  const subs = (Array.isArray(ep.subtitlingList) ? ep.subtitlingList : [])
    .filter((s) => s && s.subtitlingUrl)
    .map((s) => ({
      language: s.language || s.languageAbbr || "",
      url: s.subtitlingUrl,
      lang: s.languageAbbr || "",
    }));
  for (const def of sorted) {
    const pv = await loklokFetch(
      `/media/previewInfo?category=${category}&contentId=${encodeURIComponent(
        pick.id
      )}&episodeId=${encodeURIComponent(ep.id)}&definition=${encodeURIComponent(
        def.code
      )}`
    );
    const url = pv && pv.data && pv.data.mediaUrl;
    if (url && /^https?:\/\//.test(url)) {
      const q = Number(String(def.description || "").replace(/[^0-9]/g, "")) || Number(def.code) || 0;
      if (/\.m3u8(\?|$)/i.test(url)) {
        return {
          ok: true,
          source: "loklok",
          kind: "hls",
          title: pick.name,
          year: yr(pick),
          manifestUrl: url,
          qualities: [{ label: def.description || String(def.code), resolution: q, manifestUrl: url }],
          captions: subs,
        };
      }
      return {
        ok: true,
        source: "loklok",
        kind: "mp4",
        title: pick.name,
        year: yr(pick),
        streams: [{ url, resolution: q }],
        captions: subs,
      };
    }
  }
  return null;
}

// ---------- MoviesMod download (one-click download link) ----------
//
// Reverse-engineered 2026-11-12. MoviesMod (moviesmod.fi) is a
// WordPress download site (Hollywood/Bollywood, 480p/720p/1080p).
// The download chain, traced hop by hop:
//   1. Movie page https://moviesmod.fi/download-<slug>/ has one
//      links.modpro.blog/archives/<id> button per quality.
//   2. The modpro page ("wait 5 seconds") lists the download servers
//      as https://en.thenaukriadda.in/?sid=<base64> links.
//   3. The sid page is a tiny auto-submitting POST form (_lp_http)
//      to https://en.thenaukriadda.in/.
//   4. That returns an "I'm Not a Robot" timer page (10s countdown,
//      NOT a real CAPTCHA) whose hidden form (lp-s1-form) POSTs
//      _lp_http2/_lp_token/_lp_chain/_lp_hop_index to a blog article.
//   5. The article page has a "Generate link" button (6s timer) and
//      a "Click here to continue" button; the page JS holds a cookie
//      (lp-<hash> = the _lp_http2 token) and a Go link /?lp_go=lp-<hash>.
//   6. GET the Go link with that cookie -> a "Please wait" page whose
//      JS window.location.replace() is the final file page
//      (driveseed.org/file/<id>) or moviesmod.wiki/report-broken-links
//      when the file is dead.
//   7. The file page is DriveSeed (title = filename, size shown);
//      the actual file download there is behind a Cloudflare
//      Turnstile check in the visitor's browser, so the resolver
//      returns the file PAGE URL — one tap from the site, one click
//      on the page, instead of the ~6-step chain with waits.
// The timers are client-side only: the server skips them by reading
// the form fields straight out of the HTML/JS. The whole chain is
// ~5 HTTP requests and takes a few seconds. Verified end-to-end
// 2026-11-12: Avengers: Age of Ultron (2015) 720p -> DriveSeed file
// "Avengers.Age.of.Ultron.2015.720p.Hindi.English.Moviesmod.in.mkv",
// 1.1GB. (The first server for that title was dead —
// report-broken-links — so the resolver tries each server in turn.)
//
// Finding the movie page: the site's own search is Cloudflare-
// challenged for data-centre IPs and the WP REST API needs a login,
// so the resolver looks the title up in a pre-built index of the
// site's sitemap (data-moviesmod-index.json, 21,704 slugs, built
// 2026-11-12 from the 22 post sitemaps). Slug-guessing is the
// fallback when the index misses. The index goes stale as new
// movies are added; rebuild it from the sitemaps when lookups
// start missing.
//
// The index now covers the WHOLE modlist network (12 Nov 2026 —
// the user asked for all sites, not just MoviesMod):
//   mm  = moviesmod.fi (Hollywood)     — ~21,705 entries
//   ml  = moviesleech.baby (Bollywood)— ~3,235 entries
//         (.help 403-challenges server fetches; .baby is the
//         same site/slugs and answers 200 server-side, verified
//         23 Dec 2026 — Dangal/Jawan/Pathaan/3 Idiots pages load
//         with their leechpro.blog quality archives, and the
//         existing archive -> sid -> DriveSeed chain resolves
//         them from Azure. No challenge is bypassed.)
//   uhd = uhdmovies.ceo (4K/UHD)    — ~5,461 entries
//   af  = animeflix.my (anime)         — ~759 entries
// (gamesleech / softwareleech are games + software, not movies.)
// Built by tools/build-modlist-index.py from each site's Yoast
// sitemaps, which also carry the poster URL (<image:loc>).
// Entry: {s: slug, site: mm|ml|uhd|af, p: poster URL}.
const MODLIST_SITES = {
  mm: { base: "https://moviesmod.fi", name: "MoviesMod" },
  ml: { base: "https://moviesleech.baby", name: "MoviesLeech" },
  uhd: { base: "https://uhdmovies.ceo", name: "UHDMovies" },
  af: { base: "https://animeflix.my", name: "AnimeFlix" },
};
const MOVIESMOD_BASE = "https://moviesmod.fi";
// Browser-facing modlist page for a title. moviesmod.fi now
// 302s to moviesmod.free, whose Cloudflare challenge clears in
// a real browser (verified in the user's Chrome 19 Dec 2026);
// moviesmod.deal is only a landing page linking back to .free
// (slug URLs 404 there), so .free is the destination. The
// other network sites keep their own bases.
const MODLIST_PAGE_BASES = {
  mm: "https://moviesmod.free",
  ml: "https://moviesleech.baby",
  uhd: "https://uhdmovies.ceo",
  af: "https://animeflix.my",
};
function modlistPageUrl(site, slug) {
  const base = MODLIST_PAGE_BASES[String(site || "").trim()];
  const sl = String(slug || "").trim().toLowerCase();
  if (!base || !/^[a-z0-9][a-z0-9-]*$/.test(sl)) return "";
  return `${base}/download-${sl}/`;
}
// "site|slug" carried on quality-tap URLs (&mod=) so the tap
// can open the title's modlist download page like weeks ago.
function parseModParam(v) {
  const m = /^(mm|ml|uhd|af)\|([a-z0-9][a-z0-9-]*)$/i.exec(String(v || "").trim());
  return m ? { site: m[1].toLowerCase(), slug: m[2].toLowerCase() } : null;
}
const MODPRO_BASE = "https://links.modpro.blog";
const NAUKRI_BASE = "https://en.thenaukriadda.in";

// ModPro archive index (19 Dec 2026): moviesmod pages are
// Cloudflare-challenged for datacenter IPs, so the resolver can
// no longer read the per-quality links.modpro.blog/archives/<id>
// buttons off the movie page. Instead a pre-built index maps
// "title year quality" (and series season/episode variants) to
// the archive id, crawled throttled from the modpro sitemap +
// archive page titles (tools/build-modpro-archive-index.py).
// Hosted like the modlist index: static file, fetched once,
// cached in memory. Quality tap -> archive lookup -> existing
// thenaukriadda chain -> DriveSeed file page, like weeks ago;
// any miss/failure falls back to the modlist download page.
let ARCHIVE_INDEX_CACHE = null;
let ARCHIVE_INDEX_PROMISE = null;
const ARCHIVE_INDEX_URL =
  "https://raw.githubusercontent.com/Aayushjoshi12/aayush-tv-minter/main/public/modpro-archive-index.json";
async function loadArchiveIndex() {
  if (ARCHIVE_INDEX_CACHE) return ARCHIVE_INDEX_CACHE;
  if (!ARCHIVE_INDEX_PROMISE) {
    ARCHIVE_INDEX_PROMISE = (async () => {
      const r = await fetchWithTimeout(
        ARCHIVE_INDEX_URL, { "User-Agent": UA }, 30000);
      if (!r.ok) throw new Error("archive index HTTP " + r.status);
      const data = await r.json();
      ARCHIVE_INDEX_CACHE =
        data && typeof data === "object" && !Array.isArray(data) ? data : {};
      return ARCHIVE_INDEX_CACHE;
    })().catch((e) => {
      ARCHIVE_INDEX_PROMISE = null;
      throw e;
    });
  }
  return ARCHIVE_INDEX_PROMISE;
}
function archiveKeys(slug, quality, season, ep) {
  const parsed = slugToMovie(slug);
  const title = normWords(String(parsed.title || "").split("—")[0]).join(" ");
  if (!title) return [];
  const year = parsed.year || "";
  const qualities = /^(480p|720p|1080p|2160p)$/.test(quality || "")
    ? [quality]
    : ["1080p", "720p", "2160p", "480p"].filter((q) =>
        slug.split("-").includes(q));
  const keys = [];
  for (const q of qualities.length ? qualities : ["1080p"]) {
    if (season > 0 && ep > 0) {
      if (year) keys.push(`${title} ${year} s${season}e${ep} ${q}`);
      keys.push(`${title} s${season}e${ep} ${q}`);
    } else if (season > 0) {
      keys.push(`${title} s${season} ${q} pack`);
      if (year) keys.push(`${title} ${year} s${season} ${q} pack`);
      keys.push(`${title} s${season} ${q}`);
    } else {
      if (year) keys.push(`${title} ${year} ${q}`);
      keys.push(`${title} ${q}`);
    }
  }
  return keys;
}
// DriveSeed id cache (19 Dec 2026): thenaukriadda's Cloudflare
// challenge blocks every datacenter egress we have (Vercel, VM,
// Azure), and the sid itself is encrypted, so the final
// driveseed.org/file/<id> cannot be derived server-side. IDs
// verified once through a real browser are cached in
// public/driveseed-index.json (same keys as the archive index);
// a hit lands directly on the file page with no mediator ads,
// a miss falls through to the browser sid chain below.
let DRIVESEED_INDEX_CACHE = null;
let DRIVESEED_INDEX_PROMISE = null;
const DRIVESEED_INDEX_URL =
  "https://raw.githubusercontent.com/Aayushjoshi12/aayush-tv-minter/main/public/driveseed-index.json";
async function loadDriveseedIndex() {
  if (DRIVESEED_INDEX_CACHE) return DRIVESEED_INDEX_CACHE;
  if (!DRIVESEED_INDEX_PROMISE) {
    DRIVESEED_INDEX_PROMISE = (async () => {
      const r = await fetchWithTimeout(
        DRIVESEED_INDEX_URL, { "User-Agent": UA }, 15000);
      if (!r.ok) throw new Error("driveseed index HTTP " + r.status);
      const data = await r.json();
      DRIVESEED_INDEX_CACHE =
        data && typeof data === "object" && !Array.isArray(data) ? data : {};
      return DRIVESEED_INDEX_CACHE;
    })().catch((e) => {
      DRIVESEED_INDEX_PROMISE = null;
      throw e;
    });
  }
  return DRIVESEED_INDEX_PROMISE;
}
// Cached DriveSeed IDs rot: 23 of 24 harvested IDs were dead
// (404/deleted) by 22 Dec 2026, yet were returned unverified, so
// e.g. Dark Knight 1080p landed on a dead file page. Validate a
// cached ID before serving it; dead/inconclusive falls through
// to the live mediator resolve below for a fresh link.
const DRIVESEED_ALIVE_CACHE = new Map(); // id -> {ok, at}
async function driveseedAlive(dsId) {
  const hit = DRIVESEED_ALIVE_CACHE.get(dsId);
  if (hit && Date.now() - hit.at < (hit.ok ? 6 : 1) * 3600 * 1000) return hit.ok;
  let ok = false;
  try {
    const r = await fetchWithTimeout(
      `https://driveseed.org/file/${dsId}`, { "User-Agent": UA }, 6000);
    if (r.ok) {
      const html = await r.text();
      ok = !/404! Page Not Found|deleted by the user/i.test(html);
    }
  } catch { ok = false; }
  DRIVESEED_ALIVE_CACHE.set(dsId, { ok, at: Date.now() });
  return ok;
}
async function archiveDirectFilePage(mod, quality, season, ep, deadline) {
  // Returns the DriveSeed file page URL, or "" on any miss.
  // Deadline-capped and parallel (Dark Knight 31.5s fix): the
  // two index loads and the sid chains used to run strictly
  // one after another (15s + 30s index timeouts, then up to
  // 4 sids x 4 mediator hops x 12s), all BEFORE the green
  // direct path even started.
  const until = deadline || Date.now() + 10000;
  try {
    const [dsIndex, index] = await Promise.all([
      loadDriveseedIndex().catch(() => ({})),
      loadArchiveIndex().catch(() => ({})),
    ]);
    for (const key of archiveKeys(mod.slug, quality, season, ep)) {
      const dsId = dsIndex[key];
      if (dsId && /^[A-Za-z0-9]+$/.test(dsId) && await driveseedAlive(dsId)) {
        return `https://driveseed.org/file/${dsId}`;
      }
    }
    let archiveId = 0;
    for (const key of archiveKeys(mod.slug, quality, season, ep)) {
      if (index[key]) { archiveId = index[key]; break; }
    }
    if (!archiveId) {
      console.warn("[archiveDirect] no archive id for", mod.slug, quality || "");
      return "";
    }
    const r = await fetchWithTimeout(
      `${MODPRO_BASE}/archives/${archiveId}`,
      { "User-Agent": UA },
      Math.max(1000, Math.min(8000, until - Date.now())));
    if (!r.ok) {
      console.warn("[archiveDirect] modpro HTTP", r.status, "archive", archiveId);
      return "";
    }
    const html = await r.text();
    const sids = [...new Set(
      [...html.matchAll(/en\.thenaukriadda\.in\/\?sid=([A-Za-z0-9+/=]+)/g)]
        .map((m) => m[1]))];
    if (!sids.length) {
      console.warn("[archiveDirect] no sids archive", archiveId,
        "html", html.length,
        "challenge", /just a moment|attention required|cloudflare/i.test(html));
    }
    // Sids are mirrors of the same exact-quality file: race
    // them, first live DriveSeed page wins, capped by the
    // tap deadline. Never hand the browser a mediator sid
    // landing (timer/ads page) — a miss is "" and the tap
    // handler falls through to the direct file / retry page.
    const file = await firstHit(
      sids.slice(0, 4).map((sid) => resolveOneSid(
        sid, { quality: quality || "" }, "")
        .then((f) => (f && f.downloadUrl ? f : null))
        .catch(() => null)),
      until);
    return file ? file.downloadUrl : "";
  } catch (e) {
    console.warn("[archiveDirect] failed", String((e && e.message) || e).slice(0, 200));
    return "";
  }
}
// Cross-egress fallback (22 Dec 2026): the Azure VM host
// (minter.balenshah.tech) cannot complete the archive chain
// above -- every uncached quality tap fell back to the
// modlist page, which now serves the MoviesMod homepage --
// while the same tap on the Cloudflare Worker host resolves
// direct to the DriveSeed file page (verified live 22 Dec:
// Dark Knight 1080p + Inception 1080p fail on VM; Dark
// Knight 1080p resolves on Worker and Vercel). So when this host's archive resolve comes
// back empty (or only a browser sid), ask the Worker host
// for the same tap and take its DriveSeed redirect. The
// via= marker stops the Worker from falling back to itself;
// ARCHIVE_FALLBACK_BASE="" disables, or points elsewhere.
async function archiveDirectViaFallback(mod, quality, season, ep, deadline) {
  // Try each other egress in turn. Live debug 23 Dec 2026:
  // VM tap 302'd to MoviesMod homepage in ~2s while the same
  // Worker URL from outside resolved DriveSeed in ~3.5s --
  // the VM->workers.dev fetch fails fast (egress block), so
  // one fallback base is not enough. Worker, then Vercel
  // (still alive), then VM; self is skipped. ARCHIVE_FALLBACK_BASE
  // overrides as a comma list; "" disables.
  try {
    const envBase = process.env.ARCHIVE_FALLBACK_BASE;
    if (envBase === "") return "";
    const bases = (envBase ||
      "https://aayush-tv-minter.aayushjoshi592.workers.dev," +
      "https://aayush-tv-minter.vercel.app," +
      "https://minter.balenshah.tech")
      .split(",").map((b) => b.trim().replace(/\/$/, "")).filter(Boolean);
    const self = String(process.env.SELF_BASE || "").replace(/\/$/, "");
    const until = deadline || Date.now() + 10000;
    // Race the egresses in parallel under the tap deadline;
    // sequential 25s-per-base waits were a 31.5s-tap ingredient.
    const hit = await firstHit(bases
      .filter((base) => !(self && base === self))
      .map(async (base) => {
      let url = base + "/api/resolve-movie?green=x&via=archive-fallback&mod=" +
        encodeURIComponent(mod.site + "|" + mod.slug);
      if (/^(480p|720p|1080p|2160p)$/.test(quality || "")) url += "&qual=" + quality;
      if (Number.isInteger(season) && season > 0) url += "&sn=" + season;
      if (Number.isInteger(ep) && ep > 0) url += "&ep=" + ep;
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(),
        Math.max(1000, Math.min(10000, until - Date.now())));
      if (timer.unref) timer.unref();
      try {
        const r = await fetch(url, {
          headers: { "User-Agent": UA },
          redirect: "manual",
          signal: ctrl.signal,
        });
        const loc = r.headers.get("location") || "";
        try { if (r.body) await r.body.cancel(); } catch {}
        console.warn("[archiveDirect] fallback", base, "HTTP", r.status,
          "loc", loc.slice(0, 80));
        if (/^https:\/\/driveseed\.org\/file\/[A-Za-z0-9]+/.test(loc)) return loc;
        return null;
      } catch (e) {
        console.warn("[archiveDirect] fallback", base, "failed",
          String((e && e.message) || e).slice(0, 160));
      } finally {
        clearTimeout(timer);
      }
      }), until);
    return hit || "";
  } catch (e) {
    console.warn("[archiveDirect] fallback failed",
      String((e && e.message) || e).slice(0, 200));
    return "";
  }
}
const normWords = (s) =>
  String(s || "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .split(" ")
    .filter(Boolean);

// Exact title identity for download slugs. A slug only belongs
// to a title when its parsed BASE title is exactly that title
// (season suffix aside) — a prefix lookalike is a different
// work: "Harry Potter" (2026 series) must never adopt the
// "Harry Potter 20th Anniversary Return to Hogwarts" (2022
// special) slug, which sent S01E01/E02 taps to that special's
// dead download page instead of the episode file. Wrong files
// are worse than no files: every slug adoption below fails
// closed on this check. A movie slug's year is part of its
// identity too (remakes); a series slug's year is only its
// season year, so it is not held against the show year.
function baseTitleWords(title) {
  const w = normWords(String(title || "").split("—")[0]);
  while (w.length > 1) {
    const last = w[w.length - 1];
    const prev = w[w.length - 2];
    if (/^s\d{1,2}$/.test(last)) { w.pop(); continue; }
    if (prev === "season" && /^\d{1,2}$/.test(last)) { w.pop(); w.pop(); continue; }
    if (last === "season") { w.pop(); continue; }
    break;
  }
  return w;
}
function slugMatchesTitle(title, year, slug) {
  if (!slug) return false;
  const words = baseTitleWords(title);
  if (!words.length) return false;
  const parsed = slugToMovie(slug);
  const tw = baseTitleWords(parsed.title);
  if (tw.length !== words.length || !tw.every((w, i) => w === words[i])) {
    return false;
  }
  if (year && parsed.year && String(year) !== parsed.year &&
      !slugLooksSeries(slug)) return false;
  return true;
}

async function findModlistEntry(title, year, siteCode) {
  // Exact-title index entry for a title (+ optional year and
  // site). Returns {s, site, p} or null. Prefix lookalikes are
  // rejected outright (see slugMatchesTitle): "From" the series
  // vs "From Black" the movie, "Harry Potter" the series vs the
  // 20th Anniversary special.
  const entries = await loadMoviesModIndex();
  const words = baseTitleWords(title);
  if (!words.length || !entries.length) return null;
  let best = null;
  for (const e of entries) {
    if (siteCode && e.site !== siteCode) continue;
    const s = String(e.s).toLowerCase();
    if (year && !s.includes(String(year))) continue;
    if (!slugMatchesTitle(title, year, e.s)) continue;
    const score = -s.split("-").length;
    if (!best || score > best.score) best = { entry: e, score };
  }
  return best ? best.entry : null;
}

async function findMoviesModSlug(title, year) {
  // Backwards-compat wrapper: the slug of the best match (any site).
  const e = await findModlistEntry(title, year, "");
  return e ? e.s : null;
}

// Words that carry no meaning for matching a page to a title.
// Everything else in the (base) title must appear in the page
// <title>, or the page is not the title it claims to be.
const TITLE_STOPWORDS = new Set([
  "the", "a", "an", "of", "and", "to", "in", "on", "for", "with",
]);

// A fetched movie/series page must actually be ABOUT the
// requested title. Slugs go stale — a site renames a post, or a
// sitemap entry points at a reused URL — and the server still
// answers 200. "Campus Beats" once resolved to a Bandish Bandits
// page (0 mentions of Campus Beats, 28 of Bandish Bandits) and
// the resolver happily returned Bandish Bandits files as Campus
// Beats downloads. Wrong files are worse than no files: reject
// a page whose <title> does not contain the title's content
// words, so the caller falls through to another site — or to
// noSource — instead of serving the wrong show.
function pageMatchesTitle(pageHtml, title) {
  const base = String(title || "").split("—")[0].trim();
  const words = normWords(base).filter(
    (w) => w.length > 1 && !TITLE_STOPWORDS.has(w)
  );
  if (!words.length) return true;
  const pageTitle = (pageHtml.match(/<title>([^<]*)<\/title>/) || [])[1] || "";
  const have = new Set(normWords(pageTitle));
  return words.every((w) => have.has(w));
}

// All network sites carrying a title, preferred site first.
// Used for failover: when the tapped site's page is blocked
// (MoviesMod is Cloudflare-hardened since 13 Nov 2026) or its
// content does not match (stale slug), the same title is tried
// on the other sites before giving up — one site going down
// must not kill the download.
async function sitesForTitle(title, year, preferSite, preferSlug) {
  const out = [];
  const seen = new Set();
  const push = (site, slug) => {
    if (!site || !slug) return;
    const k = site + "|" + slug;
    if (seen.has(k)) return;
    seen.add(k);
    out.push({ site, slug });
  };
  // The caller-supplied slug is adopted ONLY when it is exactly
  // this title — a stale/wrong slug (the 20th Anniversary
  // special carried onto the Harry Potter series) is dropped,
  // never tried first and never attached to hub episode taps.
  if (slugMatchesTitle(title, year, preferSlug)) push(preferSite, preferSlug);
  const entries = await loadMoviesModIndex().catch(() => []);
  const words = baseTitleWords(title);
  if (!words.length) return out;
  for (const e of entries) {
    if (year && !String(e.s).includes(String(year))) continue;
    if (!slugMatchesTitle(title, year, e.s)) continue;
    push(e.site, e.s);
  }
  return out.slice(0, 3);
}

function guessMoviesModSlug(title, year) {
  // Fallback when the index misses: try the most common slug shapes.
  // e.g. "Avengers Age of Ultron" (2015) ->
  // download-avengers-age-of-ultron-2015-hindi-480p-720p-1080p
  const base = normWords(title).join("-");
  const y = year ? `-${year}` : "";
  const langs = ["hindi", "english", "dual-audio", "hindi-english"];
  const quals = ["480p-720p-1080p", "480p-720p", "720p-1080p", "480p-720p-1080p-2160p"];
  const tries = [];
  for (const lang of langs) {
    for (const q of quals) {
      tries.push(`${base}${y}-${lang}-${q}`);
    }
  }
  return tries;
}

// ---------- MoviesMod catalogue search (?dq=) ----------
//
// The Movies page search now searches MoviesMod only (the user's
// request, 12 Nov 2026 — the old ?q= searched the streaming site).
// Titles come from the sitemap index slugs: the slug is
// "<title-words>-<year>-<lang>-<quality>..." (TV adds season info),
// so the title is the words before the year token and the year is
// the last 4-digit year-like token.
const MOVIESMOD_STOP = new Set([
  "hindi", "english", "dual", "audio", "multi", "korean", "chinese",
  "japanese", "tamil", "telugu", "malayalam", "kannada", "bengali",
  "punjabi", "marathi", "urdu", "thai", "french", "german", "italian",
  "spanish", "portuguese", "russian", "turkish", "arabic", "persian",
  "indonesian", "malay", "vietnamese", "filipino", "season",
  "480p", "720p", "1080p", "2160p", "4k", "hevc", "10bit", "x264",
  "x265", "web", "bluray", "hdrip", "hdcam", "esub", "uncut",
  "extended", "directors", "cut",
]);
const SMALL_WORDS = new Set([
  "of", "the", "a", "an", "and", "in", "on", "at", "to", "for", "with",
]);

// Resolve an IMDb code (tt1160419) to a title via the free
// Cinemeta API (no key; Stremio's metadata source). Tries the
// movie endpoint and the series endpoint in parallel and returns
// {name, year, type} or null. This is what lets a user paste an
// IMDb code into the search box and get the title.
async function imdbLookup(imdbId) {
  const id = String(imdbId || "").trim();
  if (!/^tt\d{7,8}$/.test(id)) return null;
  const urls = [
    `https://v3-cinemeta.strem.io/meta/movie/${id}.json`,
    `https://v3-cinemeta.strem.io/meta/series/${id}.json`,
  ];
  const results = await Promise.all(
    urls.map(async (u) => {
      try {
        const r = await fetchWithTimeout(u, {}, 8000);
        if (!r.ok) return null;
        const j = await r.json();
        return j && j.meta ? j.meta : null;
      } catch {
        return null;
      }
    })
  );
  // A wrong-type lookup returns either an empty body or a stale
  // fallback entry (e.g. the movie endpoint answers a series id
  // with a "Mirror" record that has no year). Only accept a
  // result with a real name AND a year.
  const meta = results.find(
    (m) => m && m.name && m.year && String(m.year).trim()
  );
  if (!meta) return null;
  // Series years come as a range ("2008–2013"); keep the first
  // year for matching the index.
  const yearM = /(\d{4})/.exec(String(meta.year));
  return {
    name: meta.name,
    year: yearM ? yearM[1] : "",
    type: meta.type || "",
  };
}
// A slug is a series when it names a season ("season-2",
// "s01") — or when it carries NO year at all. Movies almost
// always carry a year ("avengers-endgame-2019-..."); series
// pages like "stranger-things-hindi-480p-720p-1080p" do not.
// This is a badge hint only — the download path re-checks by
// looking at the page itself (?series= first, then ?dlall=).
function slugLooksSeries(slug) {
  const s = String(slug || "").toLowerCase();
  if (/season/.test(s) || /\bs\d{1,2}\b/.test(s)) return true;
  if (/\b(19|20)\d{2}\b/.test(s)) return false;
  return true;
}

// Slugs drop apostrophes and can repeat words, so a few titles
// come out wrong ("Wheres Wanda", "The Lord of the Rings the
// Rings of Power"). Fix the known ones; everything else passes
// through unchanged.
const TITLE_FIXES = {
  "wheres wanda": "Where's Wanda",
  "the devils plan": "The Devil's Plan",
  "the lord of the rings the rings of power": "The Lord of the Rings: The Rings of Power",
};
function fixTitle(title) {
  const fixed = TITLE_FIXES[String(title || "").toLowerCase()];
  return fixed || title;
}

function slugToMovie(slug) {
  const parts = String(slug).split("-").filter(Boolean);
  let yearIdx = -1;
  let year = "";
  for (let i = 0; i < parts.length; i++) {
    if (/^(19|20)\d{2}$/.test(parts[i])) {
      const y = parseInt(parts[i], 10);
      if (y >= 1900 && y <= 2030) {
        // FIRST year wins — a range like "2017-2020" is the
        // 2017 series, not 2020.
        yearIdx = i;
        year = parts[i];
        break;
      }
    }
  }
  let end = yearIdx >= 0 ? yearIdx : parts.length;
  if (yearIdx < 0) {
    for (let i = 0; i < parts.length; i++) {
      if (MOVIESMOD_STOP.has(parts[i])) {
        end = i;
        break;
      }
    }
  }
  // Title words exclude season markers (s01, s03, season) — they
  // belong in the season suffix, not the title. So
  // "dark-s01-s03-2017-..." is just "Dark", not
  // "Dark S01 S03 2017".
  const rawWords = parts.slice(0, end);
  const words = rawWords.filter((w, i) => {
    const lw = w.toLowerCase();
    if (/^s\d{1,2}$/i.test(w) || lw === "season") return false;
    // The season NUMBER is not a title word either:
    // "harry-potter-season-1-2026-..." is "Harry Potter", not
    // "Harry Potter 1" (the stray number broke exact matching
    // and let prefix lookalikes win). Same for a range's second
    // number ("season-1-3").
    if (/^\d{1,2}$/.test(w) && i > 0 &&
        rawWords[i - 1].toLowerCase() === "season") return false;
    if (/^\d{1,2}$/.test(w) && i > 1 &&
        /^\d{1,2}$/.test(rawWords[i - 1]) &&
        rawWords[i - 2].toLowerCase() === "season") return false;
    return true;
  });
  if (!words.length) return { title: "", year };
  let title = words
    .map((w, i) =>
      i > 0 && SMALL_WORDS.has(w)
        ? w
        : w.charAt(0).toUpperCase() + w.slice(1)
    )
    .join(" ");
  // Slugs lose apostrophes and sometimes repeat words ("the Rings"
  // twice in the Rings of Power slug). Fix the known titles.
  title = fixTitle(title);
  // Series: keep the season in the title so "From Season 1-3"
  // does not look identical to a single-season "From".
  // e.g. "from-season-1-3-..." -> "From — Season 1-3",
  // "loki-season-2-..." -> "Loki — Season 2",
  // "dark-s01-s03-..." -> "Dark — Season 1-3".
  // A range only counts when the second number is a plausible
  // season (small, larger than the first) — "season-3-20" is just
  // Season 3, not a range to 20.
  const seasonM = /season-(\d{1,2})(?:-(\d{1,2}))?/.exec(String(slug).toLowerCase());
  if (seasonM) {
    const first = parseInt(seasonM[1], 10);
    const second = seasonM[2] ? parseInt(seasonM[2], 10) : null;
    const range = second != null && second > first && second <= 12
      ? `${first}-${second}`
      : `${first}`;
    return { title: `${title} — Season ${range}`, year, season: range };
  }
  const rangeM = /\bs(\d{1,2})-s(\d{1,2})\b/.exec(String(slug).toLowerCase());
  if (rangeM) {
    const first = parseInt(rangeM[1], 10);
    const second = parseInt(rangeM[2], 10);
    const range = second > first && second <= 12
      ? `${first}-${second}`
      : `${first}`;
    return { title: `${title} — Season ${range}`, year, season: range };
  }
  const sM = /\bs(\d{1,2})\b/.exec(String(slug).toLowerCase());
  if (sM) {
    return { title: `${title} — Season ${sM[1]}`, year, season: sM[1] };
  }
  return { title, year };
}

async function moviesModSearch(query) {
  // Searches the WHOLE modlist network index (moviesmod +
  // moviesleech + uhdmovies + animeflix), not just MoviesMod.
  const words = normWords(query);
  if (!words.length) return [];
  const qNorm = words.join(" ");
  const results = [];
  const seen = new Set();
  const index = await loadMoviesModIndex();
  for (const e of index) {
    const s = String(e.s).toLowerCase();
    if (!words.every((w) => s.includes(w))) continue;
    const { title, year, season } = slugToMovie(e.s);
    if (!title) continue;
    // Same title+year can appear on several network sites (e.g. a
    // Bollywood film on both MoviesMod and MoviesLeech) — keep one
    // entry per site so the user sees which site carries it.
    // Series with different seasons are different entries too.
    const key = title.toLowerCase() + "|" + year + "|" + e.site + "|" + (season || "");
    if (seen.has(key)) continue;
    seen.add(key);
    const site = MODLIST_SITES[e.site] || MODLIST_SITES.mm;
    // Poster paths in the index are usually relative to
    // <site>/wp-content/uploads/ — but MoviesMod's sitemap
    // carries ABSOLUTE image URLs (21,754 of 31,285 entries),
    // so a blind prepend doubles the URL
    // (.../uploads/https://moviesmod.free/...) and the
    // poster 404s (Vision Quest 1985 was one of them). An
    // absolute URL is used as-is — it is the URL the site
    // itself publishes — and only a relative path is rebuilt
    // on the site's live domain.
    const poster = !e.p ? "" : /^https?:\/\//i.test(e.p)
      ? e.p
      : `${site.base}/wp-content/uploads/${e.p}`;
    results.push({
      title,
      year,
      season: season || "",
      series: slugLooksSeries(e.s),
      slug: e.s,
      site: e.site,
      siteName: site.name,
      poster,
      pageUrl: `${site.base}/download-${e.s}/`,
    });
    // Scan the WHOLE index — do not stop early. The index is
    // ordered by site (MoviesMod first), so stopping at 80 matches
    // would fill up on one site's titles and never reach the other
    // sites (e.g. "Dark" filled 80 from MoviesMod alone and never
    // reached the UHDMovies "Dark — Season 1-3" entry).
  }
  // Relevance: exact title first, then title starts with the query,
  // then newest year first. A series title carries a " — Season N"
  // suffix; the EXACT check uses the base title before that
  // suffix, so "Dark — Season 1-3" counts as an exact match for
  // the query "Dark" (and for an IMDb lookup of "Dark").
  const baseTitle = (t) => t.toLowerCase().split(" — season")[0].trim();
  results.sort((a, b) => {
    const aExact = baseTitle(a.title) === qNorm ? 0 : 1;
    const bExact = baseTitle(b.title) === qNorm ? 0 : 1;
    if (aExact !== bExact) return aExact - bExact;
    const aStart = a.title.toLowerCase().startsWith(qNorm) ? 0 : 1;
    const bStart = b.title.toLowerCase().startsWith(qNorm) ? 0 : 1;
    if (aStart !== bStart) return aStart - bStart;
    return (parseInt(b.year, 10) || 0) - (parseInt(a.year, 10) || 0);
  });
  return results.slice(0, 40);
}

async function postForm(url, fields, timeoutMs = 12000) {
  // The form action can come from a fetched page (lp-s1-form), so
  // the target is validated as public http(s) on every redirect
  // hop, with the deadline covering the body and a 2MB cap.
  return fetchGuarded(
    url,
    {
      method: "POST",
      headers: {
        "User-Agent": UA,
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: new URLSearchParams(fields).toString(),
    },
    timeoutMs,
    2 * 1024 * 1024
  );
}

async function followNaukriSid(sid) {
  // Follow one thenaukriadda sid to its final URL.
  // Returns the final URL string, or null when the chain breaks
  // or the file is dead (report-broken-links).
  try {
    // B: GET the sid page -> lp-land form (_lp_http). The
    // &generate_time=6000 param the archive links carry is
    // REQUIRED: without it Cloudflare 403s the request
    // (verified 20 Dec 2026 — the mediator never hard-
    // blocked datacenter IPs; stripping this param was
    // the whole break). Same for google_ads_rewards on
    // the Go link in step E.
    const b = await fetchWithTimeout(
      `${NAUKRI_BASE}/?sid=${encodeURIComponent(sid)}&generate_time=6000`,
      { "User-Agent": UA },
      12000
    );
    if (!b.ok) return null;
    const bHtml = await b.text();
    const lpHttp = (bHtml.match(/name="_lp_http" value="([^"]+)"/) || [])[1];
    if (!lpHttp) return null;
    // C: POST _lp_http -> timer page with the lp-s1-form.
    const c = await postForm(NAUKRI_BASE + "/", { _lp_http: lpHttp });
    if (!c.ok) return null;
    const cHtml = await c.text();
    const s1 = cHtml.match(
      /<form id="lp-s1-form"[^>]*action="([^"]+)"/
    );
    if (!s1) return null;
    const fields = {};
    for (const m of cHtml.matchAll(
      /name="(_lp_[a-z0-9_]+)"\s+value="([^"]*)"/g
    )) {
      fields[m[1]] = m[2];
    }
    if (!Object.keys(fields).length) return null;
    // D: POST the s1 form -> generate page (cookie + Go link in JS).
    const d = await postForm(s1[1], fields);
    if (!d.ok) return null;
    const dHtml = await d.text();
    const go = dHtml.match(/lp_go=(lp-[a-z0-9]+(?:&(?:amp;)?google_ads_rewards=\d+)?)/);
    const ck = dHtml.match(/sc\("(lp-[a-z0-9]+)",(?:encodeURIComponent\()?"([^"]+)"/);
    if (!go || !ck) return null;
    // E: GET the Go link with the cookie -> window.location.replace().
    const e = await fetchWithTimeout(
      `${NAUKRI_BASE}/?lp_go=${go[1].replace(/&amp;/g, "&")}`,
      {
        "User-Agent": UA,
        Cookie: `${ck[1]}=${encodeURIComponent(ck[2])}`,
      },
      12000
    );
    if (!e.ok) return null;
    const eHtml = await e.text();
    const redir = eHtml.match(
      /(?:window\.)?location\.replace\("([^"]+)"\)/
    );
    if (!redir) return null;
    const final = redir[1].replace(/\\\//g, "/");
    if (/report-broken-links/.test(final)) return null;
    return final;
  } catch {
    return null;
  }
}

// Shared step for the download chain: find the movie page and read
// its download links. Each network site links its files a little
// differently, but they all end at the same thenaukriadda sid chain:
//   moviesmod.fi     -> links.modpro.blog/archives/<id> per quality
//   moviesleech.help-> leechpro.blog/archives/<id> per quality
//   uhdmovies.ceo -> direct en.thenaukriadda.in/?sid= links
//                        (no blog step; quality is in the page title)
//   animeflix.my     -> episodes.animeflix.my/archives/<id>, whose
//                        chain is a different shortener (ronracepub)
//                        — NOT yet supported; those titles show in
//                        search but return noSource for download.
// Returns {pageUrl, archives: [{archiveId, blogBase, quality, sids}]}
// or null. For direct sids, archiveId/blogBase are "" and the
// quality comes from the movie page title.
async function moviesModArchives(title, year, siteCode, slug) {
  // 1. Find the movie page.
  let pageUrl = null;
  const site = MODLIST_SITES[siteCode] || null;
  if (siteCode && slug && site && /^[a-z0-9][a-z0-9-]*$/i.test(slug) &&
      slugMatchesTitle(title, year, slug)) {
    pageUrl = `${site.base}/download-${slug}/`;
  } else {
    const entry = await findModlistEntry(title, year, siteCode || "");
    if (entry) {
      const s = MODLIST_SITES[entry.site] || MODLIST_SITES.mm;
      pageUrl = `${s.base}/download-${entry.s}/`;
    }
  }
  if (!pageUrl) {
    // Slug-guessing fallback: try likely URLs until one answers 200.
    for (const guess of guessMoviesModSlug(title, year)) {
      try {
        const r = await fetchWithTimeout(
          `${MOVIESMOD_BASE}/download-${guess}/`,
          { "User-Agent": UA },
          10000
        );
        if (r.ok) {
          pageUrl = `${MOVIESMOD_BASE}/download-${guess}/`;
          break;
        }
      } catch {
        // Try the next guess.
      }
    }
  }
  if (!pageUrl) return null;
  // 2. Movie page -> download links.
  let pageHtml = "";
  try {
    const r = await fetchWithTimeout(pageUrl, { "User-Agent": UA }, 12000);
    if (!r.ok) return null;
    pageHtml = await r.text();
  } catch {
    return null;
  }
  // The page must be about this title (see pageMatchesTitle) —
  // a stale slug can 200-serve a different show entirely.
  if (!pageMatchesTitle(pageHtml, title)) return null;
  // Quality hint from the movie page title (uhdmovies names its
  // qualities there, e.g. "1080p 10Bit || 2160p 4k").
  const pageTitle = (pageHtml.match(/<title>([^<]*)<\/title>/) || [])[1] || "";
  const archives = [];
  // (a) Blog archive links: any *.blog/archives/<id> (modpro,
  // leechpro, ...). Each is one quality; fetch it for its sids.
  // Skip episodes.*.blog links — those are series downloads, not
  // movie qualities (a series page must go through ?series=).
  const blogLinks = [
    ...new Set(
      [...pageHtml.matchAll(
        /https?:\/\/([a-z0-9.-]+\.blog)\/archives\/(\d+)/g
      )].map((m) => `${m[1]}|${m[2]}`)
    ),
  ].filter((link) => !link.startsWith("episodes."));
  // Fetch archives in parallel (order preserved): a Hindi page
  // lists up to 8 quality archives and sequential fetches made
  // dlall take ~40s (23 Dec 2026).
  const fetchedArchives = await Promise.all(blogLinks.map(async (link) => {
    const [blogBase, archiveId] = link.split("|");
    try {
      const r = await fetchWithTimeout(
        `https://${blogBase}/archives/${archiveId}`,
        { "User-Agent": UA },
        12000
      );
      if (!r.ok) return null;
      const modHtml = await r.text();
      // The page has two <title> tags: the blog name and the post
      // title ("... 720p – ..."). Use the one that names a quality.
      const titles = [...modHtml.matchAll(/<title>([^<]*)<\/title>/g)].map(
        (m) => m[1]
      );
      const modTitle =
        titles.find((t) => /\d{3,4}p/.test(t)) || titles[1] || titles[0] || "";
      const qInTitle = /(\d{3,4})p/.exec(modTitle);
      const sids = [
        ...new Set(
          [...modHtml.matchAll(/en\.thenaukriadda\.in\/\?sid=([A-Za-z0-9+/=]+)/g)].map(
            (m) => m[1]
          )
        ),
      ];
      if (!sids.length) return null;
      return {
        archiveId,
        blogBase,
        quality: qInTitle ? `${qInTitle[1]}p` : "",
        sids,
      };
    } catch {
      return null;
    }
  }));
  archives.push(...fetchedArchives.filter(Boolean));
  // (b) Direct thenaukriadda sids on the movie page itself
  // (uhdmovies). These are servers for the page's quality set;
  // the quality is read from the file name after resolving.
  const directSids = [
    ...new Set(
      [...pageHtml.matchAll(/en\.thenaukriadda\.in\/\?sid=([A-Za-z0-9+/=]+)/g)].map(
        (m) => m[1]
      )
    ),
  ];
  if (directSids.length) {
    const qInPage = /(\d{3,4})p/.exec(pageTitle);
    archives.push({
      archiveId: "",
      blogBase: "",
      quality: qInPage ? `${qInPage[1]}p` : "",
      sids: directSids,
    });
  }
  if (!archives.length) return null;
  return { pageUrl, archives };
}

// Resolve ONE archive (one quality) to its live file page:
// try each of its servers' sids until one lands on a live file.
// Returns {downloadUrl, quality, filename, size, pageUrl} or null.
// Resolve ONE sid to its file (or null). Shared by the
// first-wins movie path and the resolve-all series path.
async function resolveOneSid(sid, arch, pageUrl) {
  const final = await followNaukriSid(sid);
  if (!final) return null;
  // The final URL is the DriveSeed file page (or a short link to
  // it). Follow any JS redirect once to reach the file page,
  // then read its filename/size.
  let filename = "";
  let size = "";
  let fileUrl = final;
  try {
    for (let hop = 0; hop < 2; hop++) {
      const fr = await fetchWithTimeout(fileUrl, { "User-Agent": UA }, 12000, null, 2 * 1024 * 1024);
      if (!fr.ok) break;
      const fHtml = await fr.text();
      const redir = fHtml.match(
        /(?:window\.)?location\.replace\("([^"]+)"\)/
      );
      if (redir) {
        const next = redir[1].replace(/\\\//g, "/");
        fileUrl = new URL(next, fileUrl).href;
        continue;
      }
      const t = (fHtml.match(/<title>([^<]*)<\/title>/) || [])[1] || "";
      if (t && !/report-broken/i.test(t)) filename = t.trim();
      const sz = fHtml.match(/Size\s*:\s*([0-9.]+ ?[KMG]B)/i);
      if (sz) size = sz[1];
      break;
    }
  } catch {
    // Keep the URL anyway; the page itself is the proof.
  }
  // Validate: a real download is a DriveSeed file page (or a page
  // whose title is a media file name). A sid that lands back on
  // the movie site itself (e.g. uhdmovies.mov/4k-movies/) is a
  // dead server, not a file — skip it.
  const isFilePage = /driveseed\.org\/file\/[A-Za-z0-9]+/i.test(fileUrl);
  const isMediaName = /\.(mkv|mp4|avi|mov|webm)\s*$/i.test(filename);
  if (!isFilePage && !isMediaName) return null;
  return {
    downloadUrl: fileUrl,
    // Prefer the quality named in the actual file name (e.g.
    // "...2160p..." on a uhdmovies file); fall back to the
    // archive's quality label.
    quality: fileQuality(filename) || arch.quality || "",
    filename,
    size,
    pageUrl,
  };
}

// First working sid wins — right for MOVIES and season PACKS,
// where the sids are mirrors/servers of the SAME file.
async function resolveMoviesModArchive(arch, pageUrl) {
  for (const sid of arch.sids) {
    const file = await resolveOneSid(sid, arch, pageUrl).catch(() => null);
    if (file) return file;
  }
  return null;
}

// Run async jobs with at most `limit` in flight at once.
async function mapLimit(items, limit, fn) {
  const out = new Array(items.length);
  let next = 0;
  const workers = Array.from(
    { length: Math.min(limit, items.length) },
    async () => {
      while (next < items.length) {
        const i = next++;
        out[i] = await fn(items[i], i).catch(() => null);
      }
    }
  );
  await Promise.all(workers);
  return out;
}

// Resolve EVERY sid of a series "Episode Links" archive. Those
// sids are NOT mirrors — one archive holds a whole season's
// episodes (E01..E10 in one quality), so returning only the first
// sid showed just Ep 1. Returns all files that resolve.
async function resolveSeriesArchiveAll(arch, pageUrl) {
  const files = await mapLimit(arch.sids, 10, (sid) =>
    resolveOneSid(sid, arch, pageUrl)
  );
  return files.filter(Boolean);
}

// Quality named in a file name, e.g. "Movie.2021.2160p.HDR.mkv"
// -> "2160p". Used so direct-sid titles (uhdmovies) get the right
// label from the file itself.
function fileQuality(filename) {
  const m = /(\d{3,4})p/i.exec(String(filename || ""));
  return m ? `${m[1]}p` : "";
}

async function moviesModDownload(title, year, quality, siteCode, slug) {
  // Returns {downloadUrl, quality, filename, pageUrl} or null.
  // Tries the wanted quality first, then the others.
  const wantQ = /^(480p|720p|1080p|2160p)$/.test(quality || "")
    ? quality
    : "720p";
  const found = await moviesModArchives(title, year, siteCode, slug);
  if (!found) return null;
  const { pageUrl, archives } = found;
  archives.sort((a, b) => {
    const aW = a.quality === wantQ ? 0 : 1;
    const bW = b.quality === wantQ ? 0 : 1;
    if (aW !== bW) return aW - bW;
    // Among the rest, prefer higher quality first.
    return (
      (parseInt(b.quality, 10) || 0) - (parseInt(a.quality, 10) || 0)
    );
  });
  for (const arch of archives) {
    const result = await resolveMoviesModArchive(arch, pageUrl);
    if (result) {
      if (!result.quality) result.quality = wantQ;
      return result;
    }
  }
  return null;
}

async function moviesModAllQualities(title, year, siteCode, slug) {
  // Returns one live file per quality the network has for the title
  // (480p/720p/1080p/2160p, highest first). Blog archives give one
  // file each (first working server); a direct-sid page (uhdmovies)
  // is tried across several servers so both its qualities surface.
  const found = await moviesModArchives(title, year, siteCode, slug);
  if (!found) return [];
  const { pageUrl, archives } = found;
  // Group blog archives by quality (a title can list the same
  // quality twice — e.g. Hindi + Multi-Audio + UHD variants;
  // page order keeps the plain Hindi one first) and sort
  // highest first. If the first archive for a quality is dead,
  // try its alternates instead of dropping the quality
  // (Jawan 480p, 23 Dec 2026).
  const byQuality = new Map();
  for (const arch of archives) {
    if (!arch.archiveId) continue; // direct sids handled below
    const key = arch.quality || "unknown";
    if (!byQuality.has(key)) byQuality.set(key, []);
    byQuality.get(key).push(arch);
  }
  const groups = [...byQuality.values()].sort(
    (a, b) =>
      (parseInt(b[0].quality, 10) || 0) - (parseInt(a[0].quality, 10) || 0)
  );
  const results = (
    await Promise.all(
      groups.map(async (group) => {
        for (const arch of group) {
          const file = await resolveMoviesModArchive(arch, pageUrl)
            .catch(() => null);
          if (file) return file;
        }
        return null;
      })
    )
  ).filter(Boolean);
  // Direct sids (uhdmovies): resolve up to 8 servers in parallel
  // and keep one file per distinct quality named in the file names.
  const direct = archives.find((a) => !a.archiveId);
  if (direct) {
    const seenQ = new Set(results.map((x) => x.quality));
    const settled = await Promise.all(
      direct.sids.slice(0, 8).map((sid) =>
        resolveMoviesModArchive({ ...direct, sids: [sid] }, pageUrl)
      )
    );
    for (const r of settled) {
      if (!r) continue;
      if (r.quality && seenQ.has(r.quality)) continue;
      if (r.quality) seenQ.add(r.quality);
      if (!results.some((x) => x.downloadUrl === r.downloadUrl)) {
        results.push(r);
      }
    }
  }
  results.sort(
    (a, b) => (parseInt(b.quality, 10) || 0) - (parseInt(a.quality, 10) || 0)
  );
  return results;
}


// ---------- 4KHDHub download fallback (19 Dec 2026) ----------
// Modlist sites moved behind Cloudflare challenge for datacenter
// IPs (moviesmod.fi -> moviesmod.free "Just a moment" 403 from
// Vercel + VM), so ?dlall= returned noSource for every title and
// the Download button was dead. 4KHDHub pages are reachable
// server-side: search ?s=<title> -> /<slug>/ page with quality
// blocks, each linking greenmotors.club/?id=<b64>. That redirect
// page stores localStorage 'o'; decoding it (b64, b64, ROT13,
// b64 -> JSON, then b64 of .o) yields the HubDrive/HubCloud file
// page directly — no mediator timers/ads for the user.
const HUB_BASES = ["https://4khdhub.lol", "https://4khdhub.one"];
function rot13(s) {
  return String(s).replace(/[a-zA-Z]/g, (c) => {
    const b = c <= "Z" ? 65 : 97;
    return String.fromCharCode(((c.charCodeAt(0) - b + 13) % 26) + b);
  });
}
// Green -> file page is stable; caching it saves ~2s of
// mediator decode on every repeat tap (Harry S01E01 measured
// 1.8s per green, 29 Dec) and avoids re-hitting the mediator.
const filePageCache = new Map();
async function hubFilePage(greenUrl) {
  const hit = filePageCache.get(greenUrl);
  if (hit && Date.now() - hit.at < 10 * 60 * 1000) return hit.file;
  try {
    const r = await fetchWithTimeout(greenUrl, { "User-Agent": UA }, 6000);
    if (!r.ok) return null;
    const html = await r.text();
    const m = html.match(/s\('o','([^']+)'/);
    if (!m) return null;
    const a = Buffer.from(m[1], "base64").toString("utf8");
    const b = Buffer.from(a, "base64").toString("utf8");
    const j = JSON.parse(Buffer.from(rot13(b), "base64").toString("utf8"));
    if (!j || !j.o) return null;
    const file = Buffer.from(j.o, "base64").toString("utf8");
    if (!/^https:\/\/(hubdrive|hubcloud)\.[a-z]+\//i.test(file)) return null;
    if (filePageCache.size > 2000) filePageCache.clear();
    filePageCache.set(greenUrl, { file, at: Date.now() });
    return file;
  } catch { return null; }
}
// Direct-file generation (19 Dec 2026): HubCloud file page ->
// "Generate Direct Download Link" (gamerxyt hubcloud.php?host=&id=
// &token=) -> "Download File" anchor on a workers.dev / pixeldrain
// host. Each generate mints a different worker; some are Google
// Drive quota-dead (403), so loop generate+Range-probe until a
// live 200/206 file, then 302 the browser straight to it — no
// mediator page, no gambling ads. HubDrive: POST /ajax.php?
// ajax=download id=<file id> -> {code:"200", file:<direct>}.
// Quota-dead workers answer 403 with a JSON error body but a
// text/html content-type (measured 19 Dec), and quota flips per
// request — so status/content-type alone chose dead candidates.
// The body itself must be inspected: a real file range is binary
// and huge; an error body is small JSON/text starting {, [ or <.
function errorBody(bytes) {
  const head = Buffer.from(bytes.subarray(0, 512)).toString("latin1");
  const t = head.replace(/^[\s\ufeff]+/, "");
  return !t || t[0] === "{" || t[0] === "[" || t[0] === "<" ||
    /download quota|quota.*exceeded|forbidden|"error"\s*:/i.test(head);
}
const directCooldown = new Map();
function directKey(url){try{const u=new URL(url);return u.hostname.toLowerCase()+u.pathname;}catch{return String(url);}}
function directCooled(url){const k=directKey(url),until=directCooldown.get(k)||0;if(until>Date.now())return true;if(until)directCooldown.delete(k);return false;}
function coolDirect(url,retryAfterSec){const wait=Math.min(120,Math.max(30,parseInt(retryAfterSec,10)||60));if(directCooldown.size>5000)directCooldown.clear();directCooldown.set(directKey(url),Date.now()+wait*1000);}
const directHost=(url)=>{try{return new URL(url).hostname.toLowerCase();}catch{return "";}};
const isR2Dev=(url)=>/\.r2\.dev$/.test(directHost(url));
const isSignedR2=(url)=>/\.r2\.cloudflarestorage\.com$/.test(directHost(url));
async function probeDirectInfo(url, need, timeoutMs) {
  // Verify LIVE before redirect. Workers load-balance Drive
  // accounts per request, so one 206 can flip to quota-403 on
  // the very next hit (measured). Require consecutive
  // browser-like Range probes to succeed — stable workers pass,
  // flaky/quota ones are rejected and the loop tries the NEXT
  // candidate. Accept only 206 (huge total when stated) or 200
  // with huge content-length (host ignoring Range), binary
  // content-type, and a non-error body. 401/403/429, html, json
  // and text are always rejected.
  const u = parsePublicUrl(url, true);
  if (!u) return { ok: false, status: 0 };
  const ranges = ["bytes=0-1023", "bytes=1048576-1049599", "bytes=0-1023"];
  const probeOnce = async (range) => {
    try {
      const r = await fetchGuarded(encodeURI(u.href),
        { headers: { "User-Agent": UA, Range: range, Accept: "*/*" } },
        timeoutMs || 8000, 8192);
      const retryAfter = r.headers.get("retry-after");
      const ct = String(r.headers.get("content-type") || "");
      const cl = parseInt(r.headers.get("content-length") || "0", 10);
      const total = parseInt(
        (String(r.headers.get("content-range") || "").match(/\/(\d+)\s*$/) || [])[1] || "0", 10);
      const binary = !/^(text\/|application\/(json|xml|xhtml))/i.test(ct);
      const sized = r.status === 206
        ? (!total || total > 10 * 1024 * 1024)
        : (r.status === 200 && cl > 10 * 1024 * 1024);
      if (!binary || !sized) { await r.cancel().catch(() => {}); return { ok: false, status: r.status, retryAfter }; }
      try {
        const bytes = new Uint8Array(await r.arrayBuffer());
        return { ok: bytes.length > 0 && !errorBody(bytes), status: r.status, retryAfter };
      } catch (e) {
        // Range-ignoring host streaming the whole huge file:
        // headers already proved binary + huge; a quota JSON
        // body is ~295 bytes and never trips the size cap.
        return { ok: /too large/i.test(String((e && e.message) || e)) &&
          (cl > 10 * 1024 * 1024 || total > 10 * 1024 * 1024), status: r.status, retryAfter };
      }
    } catch { return { ok: false, status: 0 }; }
  };
  // Sequential, not parallel: each hit re-rolls the Drive
  // account, so back-to-back passes are the stability proof.
  for (const range of ranges.slice(0, Math.min(3, Math.max(1, need || 3)))) {
    const r = await probeOnce(range);
    // 401 too: a fresh signed R2 answered 401 Unauthorized
    // (revoked credential, Harry S01E01) — without cooling,
    // every re-mint round retried the same dead mirror.
    if (!r.ok) { if (r.status === 429 || r.status === 401) coolDirect(url, r.retryAfter); return r; }
  }
  return { ok: true, status: 206 };
}
async function probeDirect(url, need) { return (await probeDirectInfo(url, need)).ok; }
function directCandidate(href) {
  const u = parsePublicUrl(href, true);
  if (!u) return null;
  if (/pixeldrain\./i.test(u.hostname)) {
    const m = u.pathname.match(/\/u\/([A-Za-z0-9]+)/);
    if (m) return `https://pixeldrain.dev/api/file/${m[1]}?download`;
  }
  return encodeURI(u.href);
}
// Every download anchor on a generate page, best host first:
// PixelDrain / non-worker direct hosts before workers.dev
// (Drive-quota roulette), telegram excluded.
function directCandidates(html) {
  const out = [];
  for (const m of String(html).matchAll(/<a[^>]+href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi)) {
    const text = m[2].replace(/<[^>]+>/g, " ");
    const href = m[1].replace(/&amp;/g, "&");
    if (/telegram/i.test(text) || /telegram/i.test(href)) continue;
    // Mediator/file pages are HTML, never the file itself —
    // including them wastes a download attempt on a web page.
    // Exception: HubCloud TBOX (/drive/zd/<token>) carries a
    // ready direct-file link in its page state; expandTbox()
    // unwraps it below. Dropping it left Harry S01E01 with
    // only dead mirrors (signed R2 401, PixelDrain 404,
    // r2.dev 403) and the busy page, while the TBOX zip
    // Range-probed live 206 at the exact quality.
    const hrefHost = (() => { try { return new URL(href).hostname; } catch { return ""; } })();
    const isTbox = /^hubcloud\./i.test(hrefHost) &&
      /\/drive\/zd\/[^/?#]+/.test(href);
    if (!isTbox && /^(hubcloud|hubdrive|gamerxyt|greenmotors)\./i.test(hrefHost)) continue;
    const host = (() => { try { return new URL(href).hostname; } catch { return ""; } })();
    if (!/download/i.test(text) &&
        !/pixeldrain\.|workers\.dev/i.test(host)) continue;
    const cand = directCandidate(href);
    if (cand && !out.includes(cand)) out.push(cand);
  }
  return out.sort((a, b) => directRank(a) - directRank(b));
}
// Unwrap HubCloud TBOX candidates to their ready direct file.
// The TBOX page embeds var S = {name,size,state,link,links};
// state "ready" + a single link is the exact-quality file
// (a .zip wrapping it, Range/resume supported, live-probed
// 206 for Harry S01E01 1080p). Multi-part zips are skipped —
// part 1 alone is not the file — and a still-preparing zip
// is skipped rather than holding the tap. The unwrapped
// link then races/probes like every other mirror, so a dead
// TBOX link can never be 302'd unprobed.
const tboxCache = new Map();
async function expandTbox(cands) {
  const out = [];
  for (const c of cands || []) {
    if (!/\/drive\/zd\/[^/?#]+/.test(c) ||
        !/^hubcloud\./i.test(directHost(c))) { out.push(c); continue; }
    const hit = tboxCache.get(c);
    if (hit && Date.now() - hit.at < 5 * 60 * 1000) {
      if (hit.link && !out.includes(hit.link)) out.push(hit.link);
      continue;
    }
    let link = "";
    try {
      const r = await fetchWithTimeout(c, { "User-Agent": UA }, 6000);
      if (r.ok) {
        const m = (await r.text()).match(
          /var T = "[^"]+", S = (\{[\s\S]*?\});/);
        const s = m ? JSON.parse(m[1]) : null;
        const links = s && Array.isArray(s.links) && s.links.length
          ? s.links : (s && s.link ? [s.link] : []);
        if (s && s.state === "ready" && links.length === 1 &&
            !(s.size > 0 && s.size <= 10 * 1024 * 1024)) {
          const cand = directCandidate(links[0]);
          if (cand && !/^(hubcloud|hubdrive|gamerxyt|greenmotors)\./i
              .test(directHost(cand))) link = cand;
        }
      }
    } catch {}
    if (tboxCache.size > 2000) tboxCache.clear();
    tboxCache.set(c, { link, at: Date.now() });
    if (link && !out.includes(link)) out.push(link);
  }
  return out.sort((a, b) => directRank(a) - directRank(b));
}
// Candidate host rank: signed R2 first (the exact file, no
// Drive quota; range-proxied below so the browser never sees
// its 429), then PixelDrain, other direct hosts, workers.dev
// (Drive-quota roulette), r2.dev (429-prone) last. PixelDrain
// led before and its dead 404 (~2s, Harry S01E01) delayed the
// live signed-R2 mirror behind it.
function directRank(c) {
  const h = directHost(c);
  if (/\.r2\.cloudflarestorage\.com$/.test(h)) return 0;
  if (/pixeldrain\./.test(h)) return 1;
  if (/workers\.dev$/.test(h)) return 3;
  if (/\.r2\.dev$/.test(h)) return 4;
  return 2;
}
// First non-null wins immediately — a round must not wait for
// its slowest attempt (that made quality taps hang ~40s).
function firstHit(promises, until) {
  return new Promise((resolve) => {
    let left = promises.length;
    if (!left) return resolve(null);
    const timer = setTimeout(() => resolve(null),
      Math.max(0, until - Date.now()));
    for (const p of promises) {
      Promise.resolve(p).catch(() => null).then((v) => {
        if (v) { clearTimeout(timer); resolve(v); }
        else if (--left === 0) { clearTimeout(timer); resolve(null); }
      });
    }
  });
}
async function hubDirect(filePage, deadline, need) {
  const u = parsePublicUrl(filePage, true);
  if (!u) return null;
  const until = deadline || Date.now() + 45000;
  if (/^hubdrive\./i.test(u.hostname)) {
    while (Date.now() < until) {
      const hit0 = await firstHit(Array.from({ length: 8 }, async () => {
        try {
          const cands = await hubCandidate(u.href).catch(() => []);
          for (const cand of cands) { if (directCooled(cand)) continue;
            if (await probeDirect(cand, need)) return cand; }
        } catch {}
        return null;
      }), until);
      if (hit0) return hit0;
    }
    return null;
  }
  if (!/^hubcloud\./i.test(u.hostname)) return null;
  // Each generate mints a worker on a random Drive account;
  // many are quota-dead (403) and windows flip, so run wide
  // parallel rounds until the deadline and take the first
  // candidate that Range-probes live. NEVER return unprobed.
  const attempt = async () => {
    const pr = await fetchWithTimeout(u.href, { "User-Agent": UA }, 12000);
    if (!pr.ok) return null;
    const html = await pr.text();
    const gen = (html.match(/href="(https:\/\/gamerxyt\.[a-z]+\/hubcloud\.php[^"]+)"/i) || [])[1];
    if (!gen) return null;
    const gr = await fetchWithTimeout(gen.replace(/&amp;/g, "&"),
      { "User-Agent": UA, Referer: u.href }, 15000);
    if (!gr.ok) return null;
    const cands = await expandTbox(directCandidates(await gr.text()));
    for (const cand of cands) { if (directCooled(cand)) continue;
      if (await probeDirect(cand, need)) return cand; }
    return null;
  };
  while (Date.now() < until) {
    const hit = await firstHit(
      Array.from({ length: 10 }, () => attempt().catch(() => null)), until);
    if (hit) return hit;
  }
  return null;
}

// Collect generated direct candidates. Selection is done
// server-side in directDownload() below and the browser is
// 302-redirected straight to the file — no intermediate
// "preparing" page (added 19 Dec, removed at user's request:
// weeks-ago flow was quality tap -> file starts directly, and
// browser-side probing proved unreliable in real Chrome).
// The generate link for a file page is cached briefly so a
// batch of parallel generates does not refetch the file page
// (and get rate-limited) once per attempt.
const genLinkCache = new Map();
async function hubGenLink(filePage) {
  const hit = genLinkCache.get(filePage);
  if (hit && Date.now() - hit.at < 5 * 60 * 1000) return hit.gen;
  const pr = await fetchWithTimeout(filePage, { "User-Agent": UA }, 7000);
  if (!pr.ok) return null;
  const gen = ((await pr.text()).match(
    /href="(https:\/\/gamerxyt\.[a-z]+\/hubcloud\.php[^"]+)"/i) || [])[1];
  const clean = gen ? gen.replace(/&amp;/g, "&") : null;
  if (clean) genLinkCache.set(filePage, { gen: clean, at: Date.now() });
  return clean;
}
async function hubCandidate(filePage) {
  const u = parsePublicUrl(filePage, true);
  if (!u) return [];
  try {
    if (/^hubdrive\./i.test(u.hostname)) {
      const id = (u.pathname.match(/\/file\/(\d+)/) || [])[1];
      if (!id) return [];
      // ajax=download returns an empty body; the page's own
      // "Direct/Instant Download" button uses
      // ajax=direct-download and REQUIRES the X-Tz header its
      // JS sends (without it: empty response, measured
      // 19 Dec). Code 200 -> /dl/ page whose "Download Here"
      // anchor is a fresh workers.dev candidate each time
      // (5/5 Range-206 for Inception vs ~50% for HubCloud
      // generates). Code 408 = direct unavailable for that
      // file; other file pages/qualities may still answer.
      const r = await fetchGuarded(
        `${u.origin}/ajax.php?ajax=direct-download`,
        { method: "POST", headers: { "User-Agent": UA, Referer: u.href,
          "Content-Type": "application/x-www-form-urlencoded",
          "X-Requested-With": "XMLHttpRequest", "X-Tz": "+5.45" },
          body: "id=" + encodeURIComponent(id) }, 6000, 65536);
      const j = await r.json().catch(() => null);
      if (!j || String(j.code) !== "200" || !j.file) return [];
      const dl = new URL(j.file, u.origin);
      if (dl.hostname !== u.hostname) return [];
      // The /dl/ URL itself carries gd=<b64 direct file>
      // (Harry S01E01: an r2.dev mirror). Keep it as a
      // candidate even when the /dl/ page fetch dies
      // (IncompleteRead measured) — it ranks last and is
      // only ever used after a live Range probe / stream.
      const out = [];
      try {
        const gd = dl.searchParams.get("gd") || "";
        const raw = gd ? Buffer.from(gd, "base64").toString("utf8") : "";
        const cand = raw ? directCandidate(raw) : null;
        if (cand && !/^(hubcloud|hubdrive|gamerxyt|greenmotors)\./i
            .test(directHost(cand))) out.push(cand);
      } catch {}
      const pr = await fetchWithTimeout(dl.href,
        { "User-Agent": UA, Referer: u.href }, 6000).catch(() => null);
      if (pr && pr.ok) {
        for (const c of directCandidates(await pr.text()))
          if (!out.includes(c)) out.push(c);
      }
      return out.sort((a, b) => directRank(a) - directRank(b));
    }
    if (!/^hubcloud\./i.test(u.hostname)) return [];
    const gen = await hubGenLink(u.href);
    if (!gen) return [];
    const gr = await fetchWithTimeout(gen,
      { "User-Agent": UA, Referer: u.href }, 4500);
    if (!gr.ok) return [];
    return expandTbox(directCandidates(await gr.text()));
  } catch { return []; }
}
async function hubCandidates(filePages, want, deadline) {
  const pages = [...new Set(filePages.filter(Boolean))].slice(0, 8);
  if (!pages.length) return [];
  // Priority matters: filePages[0] is the quality the user
  // tapped; later pages are alternate sources/qualities.
  // Generate in parallel but RETURN in page order — the old
  // early-return race mixed 2160p alternates into a 1080p tap
  // and filled the batch from whichever page answered first.
  // Extra attempts on the primary page mint fresh workers.
  // Generate evenly across ALL file pages, not 6x primary:
  // each page is a different Drive file, and quota is
  // per-file/per-account — measured 19 Dec, one block's
  // candidates were 0/3 live while another block's were
  // 3/3. Diversity across files beats re-minting the same
  // quota-dead primary.
  // Wide parallel minting (Dark Knight fix): one mint per
  // page gave ONE candidate per batch for an own=2 tap
  // (HubCloud mint + HubDrive 408), and a workers.dev
  // candidate is only ~1-in-4 live (measured 29 Dec: 1/4
  // Range-206, rest quota-403), so 3 batches usually minted
  // zero live files and burned the full deadline. Mint
  // ~10 candidates round-robin across the exact-quality
  // pages instead; each generate rolls a fresh worker.
  const MINTS = 10;
  const jobs = Array.from({ length: MINTS },
    (_, i) => ({ page: i % pages.length }));
  const byPage = pages.map(() => []);
  // Early exit: as soon as any mint yields a signed-R2 mirror
  // (the fast direct file), stop waiting for the remaining
  // mints. Waiting for all 10 (slowest HubDrive mint up to its
  // 6s timeout) while signed R2 was ready in ~1.4s was half
  // the Harry S01E01 busy/no-start. No-R2 titles (Dark Knight)
  // still mint wide until every job settles or the deadline.
  await new Promise((resolve) => {
    let left = jobs.length, done = false, grace = null;
    const finish = () => {
      if (!done) {
        done = true; clearTimeout(timer);
        if (grace) clearTimeout(grace);
        resolve();
      }
    };
    const timer = setTimeout(finish, Math.max(0, deadline - Date.now()));
    if (timer.unref) timer.unref();
    if (!left) return finish();
    for (const { page } of jobs) {
      hubCandidate(pages[page]).catch(() => []).then((list) => {
        for (const c of list)
          if (c && !byPage[page].includes(c)) byPage[page].push(c);
        // 1s grace after signed R2 appears so slower mints
        // (HubDrive workers) still land in the same batch as
        // fallback mirrors if the R2 stream itself 429s.
        if (list.some((c) => isSignedR2(c) && !directCooled(c))) {
          if (!grace) {
            grace = setTimeout(finish, 1000);
            if (grace.unref) grace.unref();
          }
          if (--left === 0) finish();
        } else if (--left === 0) finish();
      });
    }
  });
  // Interleave round-robin by page (primary first each
  // round) so probing/selection sees every file early
  // instead of a batch filled from one quota-dead file.
  const out = [];
  for (let round = 0; out.length < want; round++) {
    let added = false;
    for (const list of byPage) {
      const c = list[round];
      if (c && !out.includes(c)) { out.push(c); added = true; }
      if (out.length >= want) break;
    }
    if (!added) break;
  }
  return out.slice(0, want);
}
// Ranked, deduped (host+path: re-mints of the same signed R2
// file differ only by signature), cooled mirrors removed.
function rankedDirect(cands) {
  const seen = new Set(), out = [];
  for (const c of [...cands].sort((a, b) => directRank(a) - directRank(b))) {
    const k = directKey(c);
    if (seen.has(k) || directCooled(c)) continue;
    seen.add(k); out.push(c);
    if (out.length >= 12) break;
  }
  return out;
}
// FCFS race over non-R2 mirrors: every candidate probes in
// parallel and the FIRST confirmed live one wins immediately
// (workers.dev needs a second consecutive probe inside its
// own leg — quota flips per hit). The old Promise.all waited
// for the slowest dead mirror (buzz/gofile/workers, up to 4s
// each) even when a live file was already known.
async function raceFirstLive(cands, deadline) {
  const list = cands.filter((c) => !isR2Host(c));
  if (!list.length || Date.now() >= deadline) return null;
  const probeMs = Math.max(800, Math.min(3000, deadline - Date.now()));
  return firstHit(list.map(async (c) => {
    const r = await probeDirectInfo(c, 1, probeMs)
      .catch(() => ({ ok: false, status: 0 }));
    if (!r.ok) return null;
    if (/workers\.dev$/i.test(directHost(c))) {
      const r2 = await probeDirectInfo(c, 1, probeMs)
        .catch(() => ({ ok: false, status: 0 }));
      if (!r2.ok) return null;
    }
    return c;
  }), deadline);
}
// Server-side selection for a quality tap. Signed R2 is
// returned UNPROBED and first: proxyDirectRange streams it
// straight to the browser, and that fetch is the validation.
// Probing it first was a second hit on a rate-limited host —
// a probe 429 cooled the best mirror for minutes and the tap
// fell to quota-dead workers or the busy page (Harry S01E01,
// 29 Dec: signed R2 live 206/2.33GB, tap still busy/workers).
// Without signed R2, non-R2 mirrors race FCFS; r2.dev is the
// unprobed last resort (also range-proxied, never 302'd).
async function directDownloadList(filePages, deadline) {
  const pages = [...new Set(filePages.filter(Boolean))].slice(0, 8);
  if (!pages.length) return [];
  for (let batch = 0; batch < 2 && Date.now() < deadline; batch++) {
    const batchUntil = Math.min(deadline, Date.now() + 6000);
    const cands = rankedDirect(await hubCandidates(pages, 16, batchUntil)
      .catch(() => []));
    const signed = cands.filter(isSignedR2);
    if (signed.length) return signed;
    const winner = await raceFirstLive(cands, deadline).catch(() => null);
    if (winner) return [winner];
    const r2dev = cands.filter(isR2Dev);
    if (r2dev.length) return r2dev.slice(0, 1);
    for (const p of pages) genLinkCache.delete(p);
    if (Date.now() < deadline)
      await new Promise((r) => setTimeout(r, 300));
  }
  return [];
}
async function directDownload(filePages, deadline) {
  return (await directDownloadList(filePages, deadline))[0] || null;
}
const isR2Host = (url) => /\.(r2\.dev|r2\.cloudflarestorage\.com)$/.test(directHost(url));
// Range proxy (29 Dec): R2 answered 429 to the browser even after
// a live probe (rate limit trips between probe and redirect).
// Never 302 to R2 again: stream the client's Range through here,
// trying each alternate mirror in order; a 429/403/5xx before any
// byte cools that mirror and falls to the next, then re-mints.
// Non-R2 mirrors keep the fast direct 302.
async function fetchDirectStream(url, range, until) {
  let current = url;
  for (let hop = 0; hop <= 3; hop++) {
    const u = parsePublicUrl(current, true);
    if (!u) throw new Error("blocked");
    const ctl = new AbortController();
    // First-byte deadline: a mirror that sends no headers in
    // 8s (or by the tap deadline) is skipped for the next
    // mirror instead of leaving the download never starting.
    const waitMs = Math.max(1000,
      Math.min(8000, (until || Date.now() + 8000) - Date.now()));
    const to = setTimeout(() => ctl.abort(), waitMs);
    if (to.unref) to.unref();
    let r;
    try {
      r = await fetch(u.href, { redirect: "manual", signal: ctl.signal,
        headers: { "User-Agent": UA, Accept: "*/*",
          ...(range ? { Range: range } : {}) } });
    } finally { clearTimeout(to); }
    if ([301,302,303,307,308].includes(r.status)) {
      const loc = r.headers.get("location");
      try { if (r.body) await r.body.cancel(); } catch {}
      if (!loc) throw new Error("redirect");
      current = new URL(loc, u).href;
      continue;
    }
    return r;
  }
  throw new Error("redirects");
}
// Stream one R2 mirror to the browser. Returns true once
// bytes/headers are committed; false (before any byte) lets
// the caller fall to the next mirror. Never 302s to R2.
async function streamDirectCandidate(req, res, c, safeRange, until) {
  try {
    const up = await fetchDirectStream(c, safeRange, until);
    const ct = String(up.headers.get("content-type") || "");
    const total = parseInt(
      (String(up.headers.get("content-range") || "")
        .match(/\/(\d+)\s*$/) || [])[1] || "0", 10);
    const cl = parseInt(up.headers.get("content-length") || "0", 10);
    const badBody = /^(text\/|application\/(json|xml|xhtml))/i.test(ct) ||
      (total > 0 && total <= 10 * 1024 * 1024) ||
      (up.status === 200 && cl > 0 && cl <= 10 * 1024 * 1024);
    if (up.status === 401 || up.status === 404 ||
        up.status === 429 || up.status === 403 || up.status >= 500) {
      coolDirect(c, up.headers.get("retry-after"));
      try { if (up.body) await up.body.cancel(); } catch {}
      return false;
    }
    if ((up.status !== 200 && up.status !== 206) || badBody) {
      try { if (up.body) await up.body.cancel(); } catch {}
      return false;
    }
    let name = "download";
    try {
      name = decodeURIComponent(
        c.split("/").pop().split("?")[0] || "download");
    } catch {}
    res.status(up.status);
    for (const h of ["content-type", "content-length", "content-range",
      "accept-ranges", "etag", "last-modified"]) {
      const v = up.headers.get(h); if (v) res.setHeader(h, v);
    }
    if (!up.headers.get("accept-ranges")) res.setHeader("accept-ranges", "bytes");
    res.setHeader("Content-Disposition",
      "attachment; filename*=UTF-8''" + encodeURIComponent(name));
    res.setHeader("Cache-Control", "no-store");
    if (req.method === "HEAD" || !up.body) {
      try { if (up.body) await up.body.cancel(); } catch {}
      res.end(); return true;
    }
    const reader = up.body.getReader();
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value && value.byteLength) res.write(Buffer.from(value));
      }
    } catch { /* headers already sent; end what we have */ }
    res.end();
    return true;
  } catch { coolDirect(c, 30); return false; }
}
async function proxyDirectRange(req, res, filePages, deadline) {
  const range = String((req.headers && req.headers.range) || "").trim();
  const safeRange = /^bytes=\d*-\d*(,\s*bytes=\d*-\d*)*$/.test(range) ? range : "";
  const pages = [...new Set(filePages.filter(Boolean))].slice(0, 8);
  if (!pages.length) return null;
  // Rounds re-mint fresh mirrors inside the tap deadline
  // (+4s grace for the R2 first byte). Per round, in order:
  // signed R2 streamed immediately (no probe hit), then the
  // same batch's non-R2 mirrors raced FCFS for a direct 302,
  // then r2.dev streamed as last resort. Exact quality is
  // preserved: candidates only come from the tap's own
  // (own=) file pages, never alternate-quality greens.
  for (let round = 0; round < 3 && Date.now() < deadline; round++) {
    const batchUntil = Math.min(deadline, Date.now() + 6000);
    const cands = rankedDirect(await hubCandidates(pages, 16, batchUntil)
      .catch(() => []));
    for (const c of cands.filter(isSignedR2)) {
      if (await streamDirectCandidate(req, res, c, safeRange, deadline + 4000))
        return "proxied";
    }
    const winner = await raceFirstLive(
      cands, Math.min(deadline + 4000, Date.now() + 6000)).catch(() => null);
    if (winner) return winner; // caller 302s non-R2 direct file
    for (const c of cands.filter(isR2Dev)) {
      if (await streamDirectCandidate(req, res, c, safeRange, deadline + 4000))
        return "proxied";
    }
    for (const fp of pages) genLinkCache.delete(fp);
    if (Date.now() < deadline)
      await new Promise((r) => setTimeout(r, 300));
  }
  return null;
}
// Race several file pages (primary + alternate source/quality)
// in parallel; first verified-live direct wins. Phases keep
// quality preference: first group gets the first window, the
// rest only if that group is quota-dead everywhere.
const AZURE_RESOLVER =
  "https://aayush-tv-movies-geesc6d8g6fchvfk.koreacentral-01.azurewebsites.net/api/resolve-movie";
// Second egress (Azure Korea): its resolver generates from a
// different IP pool where quota windows differ. Its redirect
// is only accepted after OUR probe verifies it live.
async function azureDirect(green, deadline, need) {
  while (Date.now() < deadline) {
    try {
      const r = await fetchGuarded(
        AZURE_RESOLVER + "?green=" + encodeURIComponent(green),
        { headers: { "User-Agent": UA }, redirect: "manual" },
        Math.max(5000, Math.min(55000, deadline - Date.now())), 65536);
      const loc = r.headers.get("location");
      await r.cancel().catch(() => {});
      if (loc) {
        const cand = directCandidate(loc);
        if (cand && await probeDirect(cand, need)) return cand;
      }
    } catch {}
  }
  return null;
}
const directCache = new Map();
async function hubDirectRace(filePages, deadline, greens) {
  const cacheKey = (greens && greens[0]) || filePages[0] || "";
  const cached = directCache.get(cacheKey);
  if (cached && Date.now() - cached.at < 10 * 60 * 1000 &&
      !directCooled(cached.url) &&
      await probeDirect(cached.url, 1)) return cached.url;
  if (cached) directCache.delete(cacheKey);
  const pages = [...new Set(filePages.filter(Boolean))].slice(0, 6);
  if (!pages.length) return null;
  const race = async (group, until, need) => {
    if (!group.length || Date.now() >= until) return null;
    return Promise.race([
      ...group.map((fp) => hubDirect(fp, until, need).catch(() => null)
        .then((v) => v || new Promise(() => {}))),
      new Promise((r) => setTimeout(() => r(null),
        Math.max(0, until - Date.now()))),
    ]);
  };
  const azure = (need) => (greens || []).slice(0, 2).map((g) =>
    azureDirect(g, deadline, need).catch(() => null)
      .then((v) => v || new Promise(() => {})));
  const firstUntil = Math.min(deadline, Date.now() + 9000);
  const hit = await Promise.race([
    race(pages.slice(0, 3), firstUntil, 1).then((v) => v || new Promise(() => {})),
    ...azure(1),
    new Promise((r) => setTimeout(() => r(null),
      Math.max(0, firstUntil - Date.now()))),
  ]);
  if (hit) { directCache.set(cacheKey, { url: hit, at: Date.now() }); return hit; }
  // Last tier: single-probe-verified candidate (still never
  // unprobed) — Vercel egress flips quota far more than a
  // residential browser, so a 1x206 candidate usually plays
  // for the user even when 3x-stable is unreachable here.
  return Promise.race([
    race(pages, deadline, 1)
      .then((v) => v || new Promise(() => {})),

    new Promise((r) => setTimeout(() => r(null),
      Math.max(0, deadline - Date.now()))),
  ]);
}
// Parse a 4KHDHub title page into download blocks: file-title,
// quality, size, season/episode from the filename, green links
// (HubCloud first — its generate flow is the reliable one).
async function hubBlocks(title, year) {
  const words = normWords(String(title).split("—")[0]);
  if (!words.length) return null;
  for (const base of HUB_BASES) {
    try {
      const sr = await fetchWithTimeout(
        `${base}/?s=${encodeURIComponent(title)}`, { "User-Agent": UA }, 12000);
      if (!sr.ok) continue;
      const sHtml = await sr.text();
      const links = [...new Set(
        [...sHtml.matchAll(/href="\/([a-z0-9][a-z0-9-]*)\/"/gi)].map((m) => m[1])
      )].filter((x) => words.every((w) => x.includes(w)));
      links.sort((x, y) =>
        ((year && y.includes(year)) - (year && x.includes(year))) || x.length - y.length);
      for (const slug of links.slice(0, 3)) {
        const pageUrl = `${base}/${slug}/`;
        const pr = await fetchWithTimeout(pageUrl, { "User-Agent": UA }, 15000, null, 4 * 1024 * 1024);
        if (!pr.ok) continue;
        const html = await pr.text();
        if (!pageMatchesTitle(html, title)) continue;
        const blocks = [];
        for (const part of html.split(/class="(?:download-item|episode-download-item)[ "]/).slice(1)) {
          const ft = ((part.match(/class="(?:episode-)?file-title">\s*([^<]+)/) || [])[1] || "").trim();
          const greens = [...part.matchAll(/href="(https:\/\/greenmotors\.[a-z]+\/\?id=[^"]+)"[^>]*>(?:\s*<span>)?([^<]*)/gi)]
            .map((m) => ({ green: m[1], label: m[2] }));
          if (!greens.length) continue;
          greens.sort((a, b) => /hubcloud/i.test(b.label) - /hubcloud/i.test(a.label));
          const text = part.replace(/<[^>]+>/g, " ");
          const q = (ft.match(/(\d{3,4})p/) || text.match(/(\d{3,4})p/) || [])[1];
          if (!q) continue;
          const sz = text.match(/([0-9.]+)\s*(GB|MB)/i);
          // Explicit "Season 02" wins over S-tokens, and an
          // S<digit> preceded by a letter is not a season:
          // "Wednesday Season 02 1080p DS4K ..." was grouped as
          // phantom Season 4 from the S4 inside DS4K.
          const explicitSeason = ft.match(/\bSeason\s*0?(\d{1,2})\b/i);
          const se = ft.match(/(?<![A-Za-z])S(\d{1,2})E(\d{1,3})/i);
          const sn = ft.match(/(?<![A-Za-z])S(\d{1,2})(?![0-9E])/i);
          blocks.push({
            quality: q + "p",
            size: sz ? sz[1] + " " + sz[2].toUpperCase() : "",
            sizeMB: sz ? parseFloat(sz[1]) * (/GB/i.test(sz[2]) ? 1024 : 1) : 1e9,
            filename: ft.trim(),
            season: se ? +se[1] : (explicitSeason ? +explicitSeason[1] : (sn ? +sn[1] : 0)),
            ep: se ? +se[2] : null,
            green: greens[0].green,
          greens: greens.map((g) => g.green),
          });
        }
        if (blocks.length) return { pageUrl, blocks };
      }
    } catch { continue; }
  }
  return null;
}
// One URL carrying primary + alternate greens (other source
// mirrors of the same file, same-quality other files, then
// other qualities) so the tap handler can fall through when
// every worker for the primary is Drive-quota-dead.
// Quality-tap host: the archive chain resolves from the
// Worker egress but not the VM's, and VM->Worker server-side
// fetch is blocked, so mod taps go browser->Worker directly
// (dlall itself stays on the VM; only downloadUrl host moves).
// Worker tap failure still falls back server-side to
// Vercel/VM via archiveDirectViaFallback. ARCHIVE_TAP_BASE=""
// keeps taps on self.
const tapUrl = (mod) => {
  const env = process.env.ARCHIVE_TAP_BASE;
  if (env === "" || !(mod && mod.site && mod.slug)) return selfUrl();
  return (env || "https://aayush-tv-minter.aayushjoshi592.workers.dev")
    .replace(/\/$/, "") + "/api/resolve-movie";
};
const greenDlUrl = (greens, mod, extra) =>
  tapUrl(mod) + "?green=" + encodeURIComponent(
    (Array.isArray(greens) ? greens : [greens]).filter(Boolean)
      .slice(0, 8).join("|")) +
  (mod && mod.site && mod.slug
    ? "&mod=" + encodeURIComponent(mod.site + "|" + mod.slug)
    : "") +
  (extra && /^(480p|720p|1080p|2160p)$/.test(extra.q || "")
    ? "&qual=" + extra.q : "") +
  (extra && Number.isInteger(extra.sn) && extra.sn > 0
    ? "&sn=" + extra.sn : "") +
  (extra && Number.isInteger(extra.ep) && extra.ep > 0
    ? "&ep=" + extra.ep : "") +
  (extra && Number.isInteger(extra.own) && extra.own > 0
    ? "&own=" + extra.own : "");
// Greens for the tapped quality only. hubDownload packs
// own-quality greens first, then same-quality, then OTHER
// qualities; own= says where the tapped quality ends.
// Without a valid own, take only the first green (the
// tapped block's own) — never widen into other qualities.
function exactGreens(greens, own, qual) {
  const list = (greens || []).filter(Boolean);
  if (own > 0 && own <= list.length) return list.slice(0, own);
  if (/^(480p|720p|1080p|2160p)$/.test(qual || ""))
    return list.slice(0, 1);
  return list;
}
// Cross-egress direct (Dark Knight fix): greenmotors decode
// fails from the Worker egress (green-only tap 502 in
// ~1.1s, filePages empty) while the archive chain fails
// from the VM egress — each host can do only half the tap.
// When local decode yields no file pages, ask the other
// egress for the same exact-quality green tap and take its
// direct redirect after our own Range probe. A 200/206
// there means it is range-proxying signed R2, so send the
// browser to that URL (it re-mints and proxies there).
// via=direct-fallback stops recursion. DIRECT_FALLBACK_BASE
// overrides (comma list); "" disables.
async function directViaFallback(greenList, own, qual, deadline) {
  try {
    const envBase = process.env.DIRECT_FALLBACK_BASE;
    if (envBase === "") return null;
    const bases = (envBase || "https://minter.balenshah.tech")
      .split(",").map((b) => b.trim().replace(/\/$/, ""))
      .filter(Boolean);
    const self = String(process.env.SELF_BASE || "").replace(/\/$/, "");
    const until = deadline || Date.now() + 12000;
    return await firstHit(bases
      .filter((base) => !(self && base === self))
      .map(async (base) => {
        let url = base + "/api/resolve-movie?via=direct-fallback&green=" +
          encodeURIComponent(greenList.join("|"));
        if (own > 0) url += "&own=" + own;
        if (/^(480p|720p|1080p|2160p)$/.test(qual || ""))
          url += "&qual=" + qual;
        const ctrl = new AbortController();
        const timer = setTimeout(() => ctrl.abort(),
          Math.max(1000, until - Date.now()));
        if (timer.unref) timer.unref();
        try {
          const r = await fetch(url, {
            headers: { "User-Agent": UA },
            redirect: "manual",
            signal: ctrl.signal,
          });
          const loc = r.headers.get("location") || "";
          try { if (r.body) await r.body.cancel(); } catch {}
          if (r.status === 200 || r.status === 206) return url;
          if (!loc) return null;
          const cand = directCandidate(loc);
          if (!cand || /^(hubcloud|hubdrive|gamerxyt|greenmotors|driveseed)\./i
              .test(directHost(cand))) return null;
          return await probeDirect(cand, 1) ? cand : null;
        } catch { return null; } finally { clearTimeout(timer); }
      }), until);
  } catch { return null; }
}
async function hubDownload(title, year, mod) {
  // Only an exact-title slug may ride on the tap URL; a wrong
  // slug hijacks the tap to that title's page (see above).
  if (mod && !slugMatchesTitle(title, year, mod.slug)) mod = null;
  const got = await hubBlocks(title, year);
  if (!got) return [];
  const movieBlocks = got.blocks.filter((x) => x.ep === null);
  const byQ = new Map();
  for (const b of movieBlocks) {
    if (!byQ.has(b.quality) || b.sizeMB < byQ.get(b.quality).sizeMB) byQ.set(b.quality, b);
  }
  return [...byQ.values()].sort((x, y) => x.sizeMB - y.sizeMB).slice(0, 4)
    .map((b) => {
      const sameQ = movieBlocks.filter((x) => x !== b && x.quality === b.quality)
        .sort((x, y) => x.sizeMB - y.sizeMB);
      const otherQ = movieBlocks.filter((x) => x.quality !== b.quality)
        .sort((x, y) => x.sizeMB - y.sizeMB);
      const greens = [...(b.greens || [b.green]),
        ...sameQ.flatMap((x) => x.greens || [x.green]),
        ...otherQ.flatMap((x) => x.greens || [x.green])];
      return { quality: b.quality, size: b.size, filename: b.filename || title,
        downloadUrl: greenDlUrl(greens, mod, { q: b.quality, own: (b.greens || [b.green]).length }), pageUrl: got.pageUrl };
    });
}
// Series: seasons with packs + single episodes (episode files
// exist on the page; the old fallback collapsed them into one
// season-0 pack list, so "Show single episodes" was empty).
async function hubSeries(title, year, mod) {
  if (mod && !slugMatchesTitle(title, year, mod.slug)) mod = null;
  const got = await hubBlocks(title, year);
  if (!got) return null;
  const seasons = new Map();
  const ensure = (n) => {
    if (!seasons.has(n)) seasons.set(n, { season: n, packsByQ: new Map(), eps: new Map() });
    return seasons.get(n);
  };
  for (const b of got.blocks) {
    const s = ensure(b.season || 0);
    const item = { quality: b.quality, size: b.size, filename: b.filename,
      greens: b.greens || [b.green], pageUrl: got.pageUrl };
    if (b.ep === null) {
      const cur = s.packsByQ.get(b.quality);
      if (!cur || b.sizeMB < cur.sizeMB) s.packsByQ.set(b.quality, { ...item, sizeMB: b.sizeMB });
    } else {
      if (!s.eps.has(b.ep)) s.eps.set(b.ep, { ep: b.ep, label: "Episode " + b.ep, byQ: new Map() });
      const e = s.eps.get(b.ep);
      const cur = e.byQ.get(b.quality);
      if (!cur || b.sizeMB < cur.sizeMB) e.byQ.set(b.quality, { ...item, sizeMB: b.sizeMB });
    }
  }
  const out = [...seasons.values()]
    .filter((s) => s.packsByQ.size || s.eps.size)
    .sort((a, b) => a.season - b.season)
    .map((s) => ({
      season: s.season,
      packs: [...s.packsByQ.values()].sort((x, y) => x.sizeMB - y.sizeMB)
        .map(({ sizeMB, greens, ...rest }) => ({
          ...rest,
          downloadUrl: greenDlUrl([...greens,
            ...[...s.packsByQ.values()].filter((x) => x.quality !== rest.quality)
              .flatMap((x) => x.greens)], mod,
            { q: rest.quality, sn: s.season, own: greens.length }),
        })),
      episodes: [...s.eps.values()].sort((a, b) => a.ep - b.ep).map((e) => ({
        ep: e.ep, label: e.label,
        qualities: [...e.byQ.values()].sort((x, y) => x.sizeMB - y.sizeMB)
          .map(({ sizeMB, greens, ...rest }) => ({
            ...rest,
            downloadUrl: greenDlUrl([...greens,
              ...[...e.byQ.values()].filter((x) => x.quality !== rest.quality)
                .flatMap((x) => x.greens)], mod,
              { q: rest.quality, sn: s.season, ep: e.ep, own: greens.length }),
          })),
      })),
    }));
  return out.length ? { pageUrl: got.pageUrl, seasons: out } : null;
}

// ---------- TV series downloads (?series= / ?ep=) ----------
//
// A series page links its files through blog archives, but unlike
// a movie it has TWO kinds:
//   * [ZIP/PACK] archives — the WHOLE SEASON in one zip, one per
//     quality (e.g. "#1 Happy Family USA S01 480p – [ZIP/PACK]").
//   * single-episode archives — one episode in one quality
//     (e.g. "#1 Happy Family USA S01 480p x264"), where "#1" is
//     the episode number.
// Some series have neither marker: their archives are one season
// pack per quality/host (e.g. "Got S01 Hindi 480p – OneDrive").
// Those are returned as season downloads.
// The ?series= mode resolves the PACKS eagerly (few, fast) and
// returns single episodes as metadata (episode + quality +
// archive id); tapping one calls ?ep= to resolve just that file.

// Episode number from an archive title: "#1", "E01", "S01E01",
// "Episode 1" — the first such marker wins. "Vol 1" is a VOLUME
// (a batch of episodes, e.g. Stranger Things S05 Vol 1), NOT an
// episode — never match the number after "Vol".
function seriesEpisode(title) {
  const t = String(title || "");
  let m = /S\d{1,2}E(\d{1,3})/i.exec(t);
  if (m) return parseInt(m[1], 10);
  m = /Episode\s*(\d{1,3})/i.exec(t);
  if (m) return parseInt(m[1], 10);
  m = /E(\d{1,3})\b/i.exec(t);
  if (m) return parseInt(m[1], 10);
  // A bare "#N" or leading number — but not after "Vol".
  m = /(?:^|[#\s])(\d{1,3})\s*(?:$|[\s\-–])/ .exec(t.replace(/Vol\s*\d{1,3}/gi, ""));
  if (m) return parseInt(m[1], 10);
  return null;
}

// Volume number from an archive title: "Stranger Things S05
// Vol 1" -> 1, "S05 Vol2" -> 2. Volumes are the pickable unit
// when a season is split into parts instead of episodes.
function seriesVolume(title) {
  const m = /\bVol\.?\s*(\d{1,3})/i.exec(String(title || ""));
  return m ? parseInt(m[1], 10) : null;
}

// Season number from an archive title: "From S02 720p" -> 2,
// "Got S01 Hindi 480p" -> 1, "#1 Happy Family USA S01" -> 1,
// and the spelled-out form MoviesLeech uses: "Campus Beats
// (2024) (Season 2) Hindi 480p" -> 2. Without the spelled-out
// form, every MoviesLeech series archive parsed as season-less
// and the series filter dropped it.
function seriesSeason(title) {
  const t = String(title || "");
  let m = /\bS(\d{1,2})\b/i.exec(t);
  if (m) return parseInt(m[1], 10);
  m = /\bSeason\s*(\d{1,2})\b/i.exec(t);
  return m ? parseInt(m[1], 10) : null;
}

// Episode + season from a FILE name: "From.S02E05.1080p..." ->
// {season: 2, ep: 5}. The archive title only names the season;
// the file name is what carries the episode.
function fileSeasonEpisode(filename) {
  const m = /S(\d{1,2})E(\d{1,3})/i.exec(String(filename || ""));
  if (!m) return null;
  return { season: parseInt(m[1], 10), ep: parseInt(m[2], 10) };
}

function parseSeriesArchive(title) {
  const t = String(title || "");
  const q = /(\d{3,4})p/.exec(t);
  return {
    season: seriesSeason(t),
    ep: seriesEpisode(t),
    vol: seriesVolume(t),
    quality: q ? `${q[1]}p` : "",
    isPack: /\[?\s*ZIP\s*\/\s*PACK\s*\]?/i.test(t) || /\bPACK\b/i.test(t),
  };
}

// Fetch one blog archive page: its post title + its sids.
async function fetchBlogArchive(blogBase, archiveId) {
  // blogBase/archiveId can be caller-supplied (?ep=&blog=). Legit
  // values come from extractBlogLinks: a *.blog host + numeric id.
  if (!/^[a-z0-9-]+(\.[a-z0-9-]+)*\.blog$/i.test(String(blogBase || ""))) return null;
  if (!/^\d+$/.test(String(archiveId || ""))) return null;
  try {
    const r = await fetchWithTimeout(
      `https://${blogBase}/archives/${archiveId}`,
      { "User-Agent": UA },
      12000
    );
    if (!r.ok) return null;
    const html = await r.text();
    const titles = [...html.matchAll(/<title>([^<]*)<\/title>/g)].map(
      (m) => m[1]
    );
    const title =
      titles.find((x) => /\d{3,4}p/.test(x)) || titles[1] || titles[0] || "";
    const sids = [
      ...new Set(
        [...html.matchAll(/en\.thenaukriadda\.in\/\?sid=([A-Za-z0-9+/=]+)/g)].map(
          (m) => m[1]
        )
      ),
    ];
    if (!sids.length) return null;
    return { title, sids };
  } catch {
    return null;
  }
}

// Blog archive links on a series page, with the BUTTON text that
// names each one. MoviesLeech marks its whole-season zips
// "Batch/Zip" on the button — the archive title alone never says
// PACK, so without this every MoviesLeech season pack looked like
// a plain archive and the Download view showed no whole-season
// zip (3 Dec 2026: Panchayat S2 opened with no download links at
// all, only the "Show single episodes" button).
function extractBlogLinks(pageHtml) {
  const out = [];
  const seen = new Set();
  const anchorRe = /<a[^>]*href="https?:\/\/([a-z0-9.-]+\.blog)\/archives\/(\d+)"[^>]*>([\s\S]{0,300}?)<\/a>/gi;
  for (const m of pageHtml.matchAll(anchorRe)) {
    const key = `${m[1]}|${m[2]}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const label = (m[3] || "").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
    out.push({ blogBase: m[1], archiveId: m[2], isPack: /zip|pack|batch/i.test(label) });
  }
  // Archive URLs outside anchors (same as the old bare regex).
  for (const m of pageHtml.matchAll(/https?:\/\/([a-z0-9.-]+\.blog)\/archives\/(\d+)/g)) {
    const key = `${m[1]}|${m[2]}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ blogBase: m[1], archiveId: m[2], isPack: false });
  }
  return out;
}

// Find a series page URL (same lookup as moviesModArchives).
async function findSeriesPage(title, year, siteCode, slug) {
  const site = MODLIST_SITES[siteCode] || null;
  if (siteCode && slug && site && /^[a-z0-9][a-z0-9-]*$/i.test(slug) &&
      slugMatchesTitle(title, year, slug)) {
    return `${site.base}/download-${slug}/`;
  }
  const entry = await findModlistEntry(title, year, siteCode || "");
  if (entry) {
    const s = MODLIST_SITES[entry.site] || MODLIST_SITES.mm;
    return `${s.base}/download-${entry.s}/`;
  }
  for (const guess of guessMoviesModSlug(title, year)) {
    try {
      const r = await fetchWithTimeout(
        `${MOVIESMOD_BASE}/download-${guess}/`,
        { "User-Agent": UA },
        10000
      );
      if (r.ok) return `${MOVIESMOD_BASE}/download-${guess}/`;
    } catch {
      // Try the next guess.
    }
  }
  return null;
}

// Series structure, grouped by SEASON: {pageUrl, seasons: [
//   {season: 1, packs: [whole-season zip files, one/quality],
//    archives: [{archiveId, blogBase, quality, season, ep}]} ]}
// The archive title names the season ("From S02 720p") and,
// when present, the episode ("#1 ... S01 480p"). When the title
// only names a season, the episode lives in the FILE name
// ("From.S02E05..."), so episodes are resolved on demand by
// ?season= (which reads the episode from each file name).
// Packs ([ZIP/PACK]) are resolved eagerly — there are only a few.
async function seriesInfo(title, year, siteCode, slug) {
  const pageUrl = await findSeriesPage(title, year, siteCode, slug);
  if (!pageUrl) return null;
  let pageHtml = "";
  try {
    const r = await fetchWithTimeout(pageUrl, { "User-Agent": UA }, 12000);
    if (!r.ok) return null;
    pageHtml = await r.text();
  } catch {
    return null;
  }
  // The page must be about this title (see pageMatchesTitle).
  if (!pageMatchesTitle(pageHtml, title)) return null;
  // A series page lists its downloads as blog archives — but the
  // host varies by site: episodes.*.blog (MoviesMod),
  // leechpro.blog (MoviesLeech), links.*.blog (others). The old
  // regex only matched episodes.*.blog, so every non-MoviesMod
  // series returned noSource. Match ANY *.blog archive; the
  // archive TITLE decides below whether it is series material.
  // The button text (extractBlogLinks) marks MoviesLeech
  // Batch/Zip packs, which no title ever names.
  const blogLinks = extractBlogLinks(pageHtml);
  // Read every archive's title + sids in parallel.
  const fetched = (
    await Promise.all(
      blogLinks.map(async (link) => {
        const got = await fetchBlogArchive(link.blogBase, link.archiveId);
        if (!got) return null;
        return { ...link, ...got };
      })
    )
  ).filter(Boolean);
  if (!fetched.length) return await seriesInfoFromDirectSids(pageHtml, pageUrl);
  // Group by season (from the archive title). Archives with no
  // season marker go to season 0 ("all seasons").
  const bySeason = new Map(); // season -> {packs: [], archives: []}
  for (const f of fetched) {
    const info = parseSeriesArchive(f.title);
    const isPack = info.isPack || f.isPack;
    // Movie-style quality archives ("720p") carry no season,
    // episode, volume or pack marker — they are not series
    // material. Dropping them keeps a movie page from ever
    // looking like a series page now that any *.blog host matches.
    if (info.season == null && info.ep == null && info.vol == null && !isPack) continue;
    const season = info.season != null ? info.season : 0;
    if (!bySeason.has(season)) bySeason.set(season, { packs: [], archives: [] });
    const g = bySeason.get(season);
    const arch = {
      archiveId: f.archiveId,
      blogBase: f.blogBase,
      quality: info.quality,
      sids: f.sids,
    };
    if (isPack) {
      g.packs.push(arch);
    } else {
      g.archives.push({ ...arch, ep: info.ep });
    }
  }
  const seasons = [];
  for (const [season, g] of [...bySeason.entries()].sort((a, b) => a[0] - b[0])) {
    // Resolve this season's whole-season packs in parallel, one
    // per quality (720p 10bit and 720p x264 collapse to one).
    const packFiles = (
      await Promise.all(
        g.packs.map((arch) => resolveMoviesModArchive(arch, pageUrl))
      )
    ).filter(Boolean);
    const packs = [];
    const seenQ = new Set();
    for (const file of packFiles.sort(
      (a, b) => (parseInt(b.quality, 10) || 0) - (parseInt(a.quality, 10) || 0)
    )) {
      if (file.quality && seenQ.has(file.quality)) continue;
      if (file.quality) seenQ.add(file.quality);
      packs.push(file);
    }
    seasons.push({
      season,
      packs,
      archives: g.archives.map(({ archiveId, blogBase, quality, ep }) => ({
        archiveId,
        blogBase,
        quality,
        ep,
      })),
    });
  }
  if (seasons.length) return { pageUrl, seasons };
  // No series archives survived (a movie page, or a page whose
  // archives are all plain quality links) — try the direct-sid
  // path before giving up.
  return await seriesInfoFromDirectSids(pageHtml, pageUrl);
}

// Series pages with no blog archives (uhdmovies links its files
// straight to thenaukriadda sids on the page): resolve the sids,
// read season/episode from the file names, and report the seasons
// found. The episodes themselves are resolved on demand by
// ?season=, which uses the same direct-sid path — so this only
// needs the season list.
async function seriesInfoFromDirectSids(pageHtml, pageUrl) {
  const sids = [
    ...new Set(
      [...pageHtml.matchAll(/en\.thenaukriadda\.in\/\?sid=([A-Za-z0-9+/=]+)/g)].map(
        (m) => m[1]
      )
    ),
  ];
  if (!sids.length) return null;
  const files = (
    await mapLimit(sids, 10, (sid) =>
      resolveOneSid(sid, { quality: "" }, pageUrl).catch(() => null)
    )
  ).filter(Boolean);
  const seasons = new Set();
  const packs = [];
  const seenPack = new Set();
  for (const f of files) {
    const se = fileSeasonEpisode(f.filename);
    if (se) { seasons.add(se.season); continue; }
    // Whole-season file ("Show.S02.2160p..."): a season marker
    // with NO episode marker. Before this, these files were
    // invisible — ?series= returned bare season shells and the
    // Download view showed nothing until "Show single episodes"
    // (3 Dec 2026: every UHDMovies series opened empty).
    const sm = /\bS(\d{1,2})\b(?!E\d)/i.exec(f.filename || "")
      || /\bSeason\s*(\d{1,2})\b/i.exec(f.filename || "");
    if (!sm) continue;
    const season = parseInt(sm[1], 10);
    seasons.add(season);
    const key = season + "|" + (f.quality || "");
    if (seenPack.has(key)) continue;
    seenPack.add(key);
    packs.push({ season, quality: f.quality || "", downloadUrl: f.downloadUrl, filename: f.filename, size: f.size || "", pageUrl });
  }
  if (!seasons.size) return null;
  return {
    pageUrl,
    seasons: [...seasons]
      .sort((a, b) => a - b)
      .map((season) => ({ season, packs: packs.filter((p) => p.season === season), archives: [] })),
  };
}

// One season's episodes from a direct-sid page (uhdmovies):
// resolve the sids on the page, keep this season's files, and
// return them as [{file, info}] with the episode read from the
// file name — the same shape the blog path produces, so the
// grouping in seasonEpisodes is shared.
async function seasonEpisodesFromDirectSids(pageHtml, pageUrl, seasonNum) {
  const sids = [
    ...new Set(
      [...pageHtml.matchAll(/en\.thenaukriadda\.in\/\?sid=([A-Za-z0-9+/=]+)/g)].map(
        (m) => m[1]
      )
    ),
  ];
  if (!sids.length) return [];
  const files = (
    await mapLimit(sids, 10, (sid) =>
      resolveOneSid(sid, { quality: "" }, pageUrl).catch(() => null)
    )
  ).filter(Boolean);
  const out = [];
  for (const file of files) {
    const se = fileSeasonEpisode(file.filename);
    if (!se || se.season !== seasonNum) continue;
    out.push({
      file,
      info: { ep: se.ep, vol: null, quality: file.quality || "" },
    });
  }
  return out;
}

// One season's episodes, resolved: for the requested season,
// resolves each archive to its file and groups the files into
// pickable units. The unit is the EPISODE when the file name
// carries one ("From.S02E05..."), the VOLUME when the archive
// title names one ("Stranger Things S05 Vol 2"), or the episode
// marker in the title ("#1 ..."). Returns {pageUrl, episodes:
// [{label: "Ep 5" | "Vol 2", kind: "ep"|"vol", qualities: [
// {quality, downloadUrl, filename, size}]}]}.
async function seasonEpisodes(title, year, siteCode, slug, seasonNum) {
  const pageUrl = await findSeriesPage(title, year, siteCode, slug);
  if (!pageUrl) return null;
  let pageHtml = "";
  try {
    const r = await fetchWithTimeout(pageUrl, { "User-Agent": UA }, 12000);
    if (!r.ok) return null;
    pageHtml = await r.text();
  } catch {
    return null;
  }
  // The page must be about this title (see pageMatchesTitle).
  if (!pageMatchesTitle(pageHtml, title)) return null;
  // Any *.blog host, not just episodes.*.blog (see seriesInfo).
  // The button text (extractBlogLinks) marks MoviesLeech
  // Batch/Zip packs, which no title ever names.
  const blogLinks = extractBlogLinks(pageHtml);
  // Blog archives first; direct sids on the page (uhdmovies)
  // second. Both produce the same [{file, info}] shape for the
  // grouping below.
  let resolved = [];
  if (blogLinks.length) {
    // Read every archive's title + sids in parallel, keep only this
    // season's non-pack archives.
    const fetched = (
      await Promise.all(
        blogLinks.map(async (link) => {
          const got = await fetchBlogArchive(link.blogBase, link.archiveId);
          if (!got) return null;
          return { ...link, ...got };
        })
      )
    ).filter(Boolean);
    const mine = fetched.filter((f) => {
      const info = parseSeriesArchive(f.title);
      if (info.isPack || f.isPack) return false;
      // Keep archives of this season, or archives with an episode
      // number when the page has no season markers at all.
      return info.season === seasonNum || (info.season == null && seasonNum === 0);
    });
    if (mine.length) {
      // Resolve each archive to ALL its files (parallel), keeping
      // each file tied to its own archive's title so the unit is
      // never guessed from a different archive. A series "Episode
      // Links" archive holds a whole season's episodes in one
      // quality (its sids are E01..E10, not mirrors), so every sid
      // is resolved — resolving only the first sid showed just Ep 1.
      resolved = (
        await Promise.all(
          mine.map(async (f) => {
            const info = parseSeriesArchive(f.title);
            const files = await resolveSeriesArchiveAll(
              { archiveId: f.archiveId, blogBase: f.blogBase, quality: info.quality, sids: f.sids },
              pageUrl
            ).catch(() => []);
            return files.map((file) => ({ file, info }));
          })
        )
      ).flat().filter(Boolean);
    }
  }
  if (!resolved.length) {
    resolved = await seasonEpisodesFromDirectSids(pageHtml, pageUrl, seasonNum);
  }
  if (!resolved.length) return null;
  const unitMap = new Map(); // key -> {label, kind, files}
  for (const { file, info } of resolved) {
    // 1) Episode from the FILE name is the most reliable
    //    ("From.S02E05...").
    const se = fileSeasonEpisode(file.filename);
    if (se) {
      const key = `ep${se.ep}`;
      if (!unitMap.has(key)) unitMap.set(key, { label: `Ep ${se.ep}`, kind: "ep", files: [] });
      unitMap.get(key).files.push(file);
      continue;
    }
    // 2) Episode marker in the archive title ("#1 ...").
    if (info.ep != null) {
      const key = `ep${info.ep}`;
      if (!unitMap.has(key)) unitMap.set(key, { label: `Ep ${info.ep}`, kind: "ep", files: [] });
      unitMap.get(key).files.push(file);
      continue;
    }
    // 3) Volume in the archive title ("S05 Vol 2").
    if (info.vol != null) {
      const key = `vol${info.vol}`;
      if (!unitMap.has(key)) unitMap.set(key, { label: `Vol ${info.vol}`, kind: "vol", files: [] });
      unitMap.get(key).files.push(file);
      continue;
    }
    // 4) No episode or volume anywhere — a single file for the
    //    whole season in one quality; skip it here (the season
    //    zip in ?series= already covers it).
  }
  const episodes = [...unitMap.entries()]
    .sort((a, b) => {
      const na = parseInt(a[0].replace(/^(ep|vol)/, ""), 10) || 0;
      const nb = parseInt(b[0].replace(/^(ep|vol)/, ""), 10) || 0;
      return na - nb;
    })
    .map(([, unit]) => {
      const seen = new Set();
      const uniq = [];
      for (const q of unit.files.sort(
        (a, b) => (parseInt(b.quality, 10) || 0) - (parseInt(a.quality, 10) || 0)
      )) {
        if (q.quality && seen.has(q.quality)) continue;
        if (q.quality) seen.add(q.quality);
        uniq.push(q);
      }
      return { label: unit.label, kind: unit.kind, qualities: uniq };
    });
  return { pageUrl, episodes };
}

// Resolve ONE episode archive to its file (used by ?ep=).
async function resolveEpisodeArchive(blogBase, archiveId, pageUrl) {
  const got = await fetchBlogArchive(blogBase, archiveId);
  if (!got) return null;
  const info = parseSeriesArchive(got.title);
  const file = await resolveMoviesModArchive(
    { archiveId, blogBase, quality: info.quality, sids: got.sids },
    pageUrl || ""
  );
  return file;
}

// ---------- subtitles ----------

function srtToVtt(srt) {
  const body = String(srt)
    .replace(/\r\n/g, "\n")
    .replace(/(\d{2}:\d{2}:\d{2}),(\d{3})/g, "$1.$2")
    .trim();
  return "WEBVTT\n\n" + body + "\n";
}

// Rewrite a fetched manifest so the browser can play it: nested
// .m3u8 links (variant + audio playlists) go back through this
// resolver (they need a Referer the browser cannot send), while
// segment names are made absolute against the manifest's own host
// (the large segments still load straight from the CDN — only the
// tiny manifests, a few KB each, pass through Vercel; no video
// bandwidth). embedRef is the embed page URL whose Referer the
// upstream requires (VidRift Orion); "" for the net52/CDN case,
// where the Referer is fixed per host. Also strips the
// non-standard TYPE attribute some CDNs inject into STREAM-INF
// lines (an IPv6-like value that can trip strict parsers).
function rewriteManifestText(text, target, embedRef) {
  let clean = text.replace(
    /^(#EXT-X-STREAM-INF:[^\n]*),TYPE=[^,\n]+/gm,
    "$1"
  );
  const self = selfUrl();
  const base = new URL(target);
  const toProxy = (u) =>
    `${self}?manifest=${encodeURIComponent(u)}` +
    (embedRef ? `&ref=${encodeURIComponent(embedRef)}` : "");
  // BigBang (VidRift's baked H.264 copy, 30 Dec 2026): master +
  // variants on *.darkbright6.top, segments/init on
  // *.vyrnex836.site, ALL referer-gated to embed.vidrift.net
  // (403 no-referer, 404 site referer — verified 30 Dec). So
  // nested manifests go through ?manifest= AND segments through
  // ?bbseg=, both re-adding the embed Referer server-side.
  const bigbang = !!embedRef &&
    /(^|\.)(darkbright6\.top|vyrnex836\.site)$/.test(base.hostname);
  const toSegProxy = (u) =>
    `${self}?bbseg=${encodeURIComponent(u)}&ref=${encodeURIComponent(embedRef)}`;
  const needsProxy = (u) =>
    /^https:\/\/[a-z0-9.-]+\.(freecdn4\.top|nm-cdn2\.top)\/.+\.m3u8/.test(u) ||
    (embedRef &&
      /^https:\/\/embed\.vidrift\.net\/api\/orion\/.+\.m3u8/.test(u)) ||
    (bigbang && /^https:\/\/[a-z0-9.-]+\.darkbright6\.top\/.+\.m3u8/.test(u));
  clean = clean
    .split("\n")
    .map((line) => {
      const t = line.trim();
      if (!t) return line;
      // URI="..." attributes (EXT-X-MEDIA audio links, EXT-X-KEY).
      if (t.startsWith("#") && t.includes('URI="')) {
        return line.replace(/URI="([^"]+)"/g, (m, u) => {
          const abs = /^https?:\/\//.test(u) ? u : new URL(u, base).href;
          if (/\.m3u8(\?|$)/.test(abs))
            return needsProxy(abs) ? `URI="${toProxy(abs)}"` : `URI="${abs}"`;
          // EXT-X-MAP init segment / EXT-X-KEY: BigBang's are
          // referer-gated like its segments.
          return bigbang ? `URI="${toSegProxy(abs)}"` : m;
        });
      }
      if (t.startsWith("#")) return line;
      // Bare URI line: a variant manifest or a segment.
      if (/\.m3u8(\?|$)/.test(t)) {
        const abs = new URL(t, base).href;
        return needsProxy(abs) ? toProxy(abs) : abs;
      }
      // A segment: BigBang's must proxy (referer gate above);
      // others just make relative names absolute on the CDN host.
      const absSeg = /^https?:\/\//.test(t) ? t : new URL(t, base).href;
      return bigbang ? toSegProxy(absSeg) : absSeg;
    })
    .join("\n");
  return clean;
}


// ---------- Server 8 (HollyMovieHD) — 17 Dec 2026 ----------
// Public WordPress site, reverse-engineered in the user's Chrome
// + MRET: wp-json search by title, title page carries
// data-streamkey + data-wpnonce + data-imdbid, then POST
// admin-ajax action=ajax_getlinkstream returns
// servers_iframe.streamsvr (goodstream embed). Exact title+year
// match only; IMDb id verified against the page when supplied.
async function embedUnframeable(url) {
  try {
    const r = await fetchWithTimeout(url, { "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/140 Safari/537.36", Referer: "https://balenshah.tech/", "Sec-Fetch-Dest": "iframe", "Sec-Fetch-Mode": "navigate", "Sec-Fetch-Site": "cross-site" }, 8000, null, 65536);
    const xfo = String(r.headers.get("x-frame-options") || "").toLowerCase();
    const csp = String(r.headers.get("content-security-policy") || "").toLowerCase();
    try { if (r.body) await r.body.cancel(); } catch {}
    if (/deny|sameorigin/.test(xfo)) return true;
    const fa = csp.match(/frame-ancestors([^;]*)/);
    if (fa && !/\*|balenshah\.tech|aayushlife\.live/.test(fa[1])) return true;
    return false;
  } catch { return false; } // unknown != blocked; fail open
}
async function hollyResolve(title, year, imdb) {
  const norm = (t) => String(t || "").toLowerCase().replace(/&amp;/g, "&").replace(/[^a-z0-9]/g, "");
  const H = { "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36", Accept: "application/json,text/html,*/*", "Accept-Language": "en-US,en;q=0.9", Referer: "https://hollymoviehd.cc/" };
  const sr = await fetchWithTimeout(
    "https://hollymoviehd.cc/wp-json/wp/v2/search?per_page=20&search=" + encodeURIComponent(title),
    H, 9000, null, 512 * 1024);
  if (!sr.ok) return null;
  const results = await sr.json().catch(() => null);
  if (!Array.isArray(results)) return null;
  const want = norm(title);
  const hit = results.find((r) => {
    if (!r || r.subtype !== "post" || !/^https:\/\/hollymoviehd\.cc\/[a-z0-9-]+\/$/.test(r.url || "")) return false;
    const m = String(r.title || "").match(/^(.*?)\s*\((\d{4})\)\s*$/);
    if (!m) return false;
    return norm(m[1]) === want && (!year || m[2] === String(year));
  });
  if (!hit) return null;
  const pr = await fetchWithTimeout(hit.url, { ...H, Referer: "https://hollymoviehd.cc/" }, 9000, null, 1024 * 1024);
  if (!pr.ok) return null;
  const html = await pr.text();
  const streamkey = (html.match(/data-streamkey="([^"]+)"/) || [])[1];
  const nonce = (html.match(/data-wpnonce="([^"]+)"/) || html.match(/data-nonce="([^"]+)"/) || [])[1];
  const pageImdb = (html.match(/data-imdbid="(tt\d+)"/) || [])[1] || "";
  if (!streamkey || !nonce) return null;
  if (imdb && pageImdb && imdb !== pageImdb) return null;
  const body = new URLSearchParams({
    action: "ajax_getlinkstream", streamkey, nonce,
    imdbid: pageImdb || imdb || "", tmdbid: "",
  }).toString();
  const ar = await fetchGuarded("https://hollymoviehd.cc/wp-admin/admin-ajax.php", {
    method: "POST", body,
    headers: { "User-Agent": H["User-Agent"], Referer: hit.url, "Content-Type": "application/x-www-form-urlencoded" },
  }, 9000, 512 * 1024);
  if (!ar.ok) return null;
  const d = await ar.json().catch(() => null);
  if (!d) return null;
  const cands = [];
  if (Array.isArray(d.mq)) d.mq.forEach((m) => { if (m && m.servers_iframe) cands.push(m.servers_iframe.streamsvr); });
  if (d.servers_iframe) cands.push(d.servers_iframe.streamsvr);
  for (const u of cands) {
    const m = String(u || "").match(/^https:\/\/goodstream\.cc\/embed\/([A-Za-z0-9]{6,20})(\?e=[A-Za-z0-9_-]+)?/);
    if (!m) continue;
    const embed = "https://goodstream.cc/embed/" + m[1] + (m[2] || "");
    // Frameability (24 Dec, Avengers CAM): this embed answered
    // 403 + X-Frame-Options SAMEORIGIN, so Chrome refused to
    // frame it and showed a grey broken iframe. Never hand the
    // site an embed proven unframeable; try next candidate/base.
    if (await embedUnframeable(embed)) continue;
    return { embed, title: hit.title };
  }
  return null;
}

export default async function handler(req, res) {
  // Monitoring (18 Dec): structured timing log + Server-Timing +
  // request id on every response. No query values/secrets logged,
  // only the route key name. Additive headers, contract unchanged.
  const __t0 = Date.now();
  const __rid = Math.random().toString(36).slice(2, 10);
  res.setHeader("X-Request-Id", __rid);
  const __json = res.json.bind(res);
  res.json = (body) => { try { res.setHeader("Server-Timing", "total;dur=" + (Date.now() - __t0)); } catch {} return __json(body); };
  res.on("finish", () => {
    console.log(JSON.stringify({ svc: "resolve-movie", rid: __rid, route: Object.keys(req.query || {})[0] || "root", status: res.statusCode, ms: Date.now() - __t0, cold: !globalThis.__rmWarm }));
    globalThis.__rmWarm = true;
  });
  // Responses carry signed/time-limited stream URLs (or live
  // manifests): never stored by browser/CDN caches. Without
  // this Vercel sent "public, max-age=0, must-revalidate".
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, OPTIONS");
  if (req.method === "OPTIONS") {
    return res.status(204).end();
  }
  // Legit use bursts: opening a title fires the server race
  // (watch/astra/nexus/embedcheck xN/sub tracks/manifests) and
  // browsing fires search/home calls — easily dozens a minute.
  // 300/min/IP with a 120 burst stays comfortably above that.
  if (rateLimited(req, 300, 120)) {
    res.setHeader("Retry-After", "60");
    return res.status(429).json({ error: "Too many requests" });
  }
  const q = req.query;

  // --- Health (?health=1): uptime/cold/deps, no secrets ---
  if (q.health) {
    const dep = async (name, url) => { const s = Date.now(); try { const r = await fetchWithTimeout(url, { "User-Agent": "Mozilla/5.0" }, 6000, null, 65536); return { name, status: r ? r.status : 0, ms: Date.now() - s }; } catch { return { name, status: 0, ms: Date.now() - s }; } };
    const deps = await Promise.all([
      dep("cinemeta", "https://v3-cinemeta.strem.io/catalog/movie/top/search=Inception.json"),
      dep("holly-worker", "https://holly-resolver.aayushjoshi592.workers.dev/"),
      dep("imdb-suggest", "https://v3.sg.media-imdb.com/suggestion/x/tt1375666.json"),
    ]);
    return res.status(200).json({ ok: deps.every((d) => d.status >= 200 && d.status < 400), service: "resolve-movie", cold: !globalThis.__rmWarm, uptimeMs: Math.round(process.uptime() * 1000), deps, ts: new Date().toISOString() });
  }

  // --- Slim browse catalogs (?catalog=popular|series-top|movie-top) ---
  // 18 Dec audit: the 3 raw Cinemeta catalogs the Movies home page
  // fetched on every load totalled ~971KB decoded / ~179KB wire
  // (series-top alone 596KB, 84% of it per-episode `videos` the page
  // never reads; links/trailers/cast likewise unused), median ~1.6s,
  // and browse rendering waited on them. This proxy keeps only the
  // fields the page uses (~77KB decoded / ~11KB gzip total, -92%),
  // caches in-instance for 1h, and lets the CDN cache it
  // (s-maxage + stale-while-revalidate) so repeat loads skip both
  // Cinemeta and this function. IDs/fields the race/search use are
  // untouched; detail/hero still fetch full meta by title as before.
  // Upstream failure serves the stale copy if one exists, else 502
  // so the page falls back to fetching Cinemeta directly.
  if (q.catalog) {
    const CATALOGS = {
      "popular": "https://v3-cinemeta.strem.io/catalog/movie/popular.json",
      "series-top": "https://v3-cinemeta.strem.io/catalog/series/top.json",
      "movie-top": "https://v3-cinemeta.strem.io/catalog/movie/top.json",
    };
    const key = String(q.catalog);
    if (!CATALOGS[key]) return res.status(400).json({ error: "Bad catalog" });
    const cache = globalThis.__catalogCache || (globalThis.__catalogCache = {});
    const hit = cache[key];
    res.setHeader("Cache-Control", "public, max-age=300, s-maxage=3600, stale-while-revalidate=86400");
    if (hit && Date.now() - hit.at < 3600 * 1000) return res.status(200).json(hit.body);
    try {
      const r = await fetchWithTimeout(CATALOGS[key], { "User-Agent": "Mozilla/5.0", Accept: "application/json" }, 9000, null, 4 * 1024 * 1024);
      if (!r || !r.ok) throw new Error("upstream " + (r && r.status));
      const d = await r.json();
      const metas = (Array.isArray(d && d.metas) ? d.metas : []).map((m) => {
        const o = {};
        for (const f of ["imdb_id", "id", "name", "type", "year", "releaseInfo", "poster", "background", "imdbRating", "genres", "popularity"]) {
          if (m && m[f] !== undefined) o[f] = m[f];
        }
        if (m && m.popularities && m.popularities.moviedb !== undefined) o.popularities = { moviedb: m.popularities.moviedb };
        return o;
      });
      if (!metas.length) throw new Error("empty catalog");
      const body = { metas };
      cache[key] = { at: Date.now(), body };
      return res.status(200).json(body);
    } catch {
      if (hit) return res.status(200).json(hit.body); // stale beats empty
      res.setHeader("Cache-Control", "no-store");
      return res.status(502).json({ error: "Catalog fetch failed" });
    }
  }

  // --- Real posters (?posters=tt..,tt.. | ?posterq=title) ---
  // Cinemeta/metahub poster URLs 404 for obscure titles (18 Dec
  // screenshot: rows of initials placeholders). IMDb's public
  // suggestion API carries a real Amazon poster when one exists,
  // but sends no CORS header, so proxy it here. Batch by IMDb id
  // (one suggestion call per id, parallel, capped) or one title
  // search. Returns {ok, posters:{tt..:url}, items:[{id,title,year,poster,qid}]}.
  if (q.posters || q.posterq) {
    try {
      const H = { "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/140 Safari/537.36", Accept: "application/json" };
      const sug = async (term) => {
        const r = await fetchWithTimeout("https://v3.sg.media-imdb.com/suggestion/x/" + encodeURIComponent(term) + ".json", H, 7000, null, 256 * 1024).catch(() => null);
        if (!r || !r.ok) return [];
        const d = await r.json().catch(() => null);
        return (d && Array.isArray(d.d)) ? d.d : [];
      };
      const imgOf = (x) => (x && x.i && x.i.imageUrl) ? x.i.imageUrl.replace(/\._V1_.*\.jpg$/, "._V1_UX300_.jpg") : "";
      if (q.posterq) {
        const rows = await sug(String(q.posterq).slice(0, 120));
        const items = rows.filter((x) => /^tt\d+$/.test(x.id || "")).map((x) => ({ id: x.id, title: x.l || "", year: x.y || "", poster: imgOf(x), qid: x.qid || "" }));
        const posters = {}; items.forEach((x) => { if (x.poster) posters[x.id] = x.poster; });
        return res.status(200).json({ ok: true, posters, items });
      }
      const ids = [...new Set(String(q.posters).split(",").map((s) => s.trim()).filter((s) => /^tt\d{7,9}$/.test(s)))].slice(0, 40);
      const posters = {};
      // Cap fan-out: 40 parallel suggestion fetches in one
      // request burns subrequests/CPU; 10 at a time is as fast
      // in practice and the edge cache holds the batch for 1h.
      let posterIdx = 0;
      await Promise.all(Array.from(
        { length: Math.min(10, ids.length) },
        async () => {
          while (posterIdx < ids.length) {
            const id = ids[posterIdx++];
            const rows = await sug(id);
            const hit = rows.find((x) => x.id === id) || rows[0];
            const u = imgOf(hit);
            if (u) posters[id] = u;
          }
        }));
      return res.status(200).json({ ok: true, posters });
    } catch { return res.status(200).json({ ok: false, posters: {} }); }
  }

  if (q.hollysearch) {
    try {
      const query=String(q.hollysearch).slice(0,120);
      const H={"User-Agent":"Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/140 Safari/537.36",Accept:"application/json",Referer:"https://hollymoviehd.cc/"};
      const sr=await fetchWithTimeout("https://hollymoviehd.cc/wp-json/wp/v2/search?per_page=20&search="+encodeURIComponent(query),H,9000,null,512*1024);
      const results=sr.ok?await sr.json().catch(()=>null):null;
      const items=(Array.isArray(results)?results:[]).filter(r=>r&&r.subtype==="post").map(r=>{const m=String(r.title||"").match(/^(.*?)\s*\((\d{4})\)\s*$/);return m?{title:m[1],year:m[2],series:false,siteName:"Server 8",onlyServer:"holly"}:null}).filter(Boolean);
      return res.status(200).json({ok:true,items});
    } catch { return res.status(200).json({ok:false,items:[]}); }
  }
  // --- Server 8: ?holly=<title>&year=<year>&imdb=<tt...> ---
  if (q.holly) {
    try {
      const title = String(q.holly).slice(0, 120);
      const year = /^\d{4}$/.test(String(q.year || "")) ? String(q.year) : "";
      const imdb = /^tt\d{7,9}$/.test(String(q.imdb || "")) ? String(q.imdb) : "";
      const got = title ? await hollyResolve(title, year, imdb) : null;
      if (!got) return res.status(200).json({ ok: false, noSource: true });
      return res.status(200).json({ ok: true, kind: "embed", embed: got.embed, title: got.title });
    } catch {
      return res.status(200).json({ ok: false, noSource: true });
    }
  }

  // --- Manifest proxy: fetch with the Referer the hotlink
  // protection requires and no Origin header, then serve the
  // manifest back with CORS * so hls.js can load it.
  //
  // The whole net52 chain is Referer-locked, not just the master
  // manifest: the variant (level) and audio manifests on
  // freecdn4.top / nm-cdn2.top ALSO require Referer net52.cc/pv/
  // (a browser on aayushlife.live gets 404, and the 404 carries
  // no CORS header, so hls.js sees a bare networkError with no
  // HTTP code — levelLoadError / audioTrackLoadError). The video
  // and audio SEGMENTS, by contrast, load fine (200, CORS *) with
  // the site's own Referer. So this proxy serves the master,
  // variant and audio manifests, and rewrites their URIs: nested
  // .m3u8 links become proxy URLs (so hls.js fetches them here,
  // with the right Referer), while segment names are made absolute
  // against the manifest's own CDN host (so the large segments
  // still load straight from the CDN — only the tiny manifests,
  // a few KB each, pass through Vercel; no video bandwidth).
  if (q.manifest) {
    try {
      const target = decodeURIComponent(q.manifest);
      const net52 = /^https:\/\/(net52\.cc|pcmirror\.cc)\/pv\/hls\/[A-Za-z0-9]+\.m3u8/.exec(target);
      const cdn = /^https:\/\/[a-z0-9.-]+\.(freecdn4\.top|nm-cdn2\.top)\/.+\.m3u8/.exec(target);
      // VidRift Orion manifests: the Referer must be the embed page
      // the manifest was baked for (?watch= passes it as &ref=).
      const orion = /^https:\/\/embed\.vidrift\.net\/api\/orion\/[A-Za-z0-9]+\/.+\.m3u8/.exec(target);
      // BigBang nested manifests (30 Dec 2026): same embed-referer
      // gate as Orion, different CDN family.
      const bigbang = /^https:\/\/[a-z0-9.-]+\.darkbright6\.top\/.+\.m3u8/.exec(target);
      const embedRef =
        (orion || bigbang) &&
        /^https:\/\/embed\.vidrift\.net\/embed\/(movie\/\d+|tv\/\d+\/\d+\/\d+)$/.test(
          String(q.ref || "")
        )
          ? String(q.ref)
          : "";
      if (!net52 && !cdn && !orion && !bigbang) {
        return res.status(400).json({ error: "Bad manifest URL" });
      }
      if ((orion || bigbang) && !embedRef) {
        return res.status(400).json({ error: "Missing embed referer" });
      }
      const referer = (orion || bigbang)
        ? embedRef
        : net52
          ? `https://${net52[1]}/pv/`
          : "https://net52.cc/pv/";
      const r = await fetchWithTimeout(
        target,
        { "User-Agent": UA, Referer: referer },
        8000,
        null,
        1024 * 1024
      );
      if (!r.ok) {
        return res
          .status(502)
          .json({ error: "Manifest fetch failed", upstream: r.status });
      }
      const text = await r.text();
      if (!text.startsWith("#EXTM3U")) {
        return res.status(502).json({ error: "Not a manifest" });
      }
      res.setHeader("Content-Type", "application/vnd.apple.mpegurl");
      return res
        .status(200)
        .send(rewriteManifestText(text, target, embedRef));
    } catch {
      return res.status(502).json({ error: "Manifest fetch failed" });
    }
  }

  // --- BigBang segment proxy (30 Dec 2026): segments/init/subtitle
  // files are referer-gated to embed.vidrift.net, which a browser
  // on the site cannot send. Stream them through here with the
  // embed Referer re-added. Allowlisted CDN family + media
  // extensions only; Range passed through for hls.js seeks.
  if (q.bbseg) {
    try {
      const target = String(q.bbseg);
      const u = parsePublicUrl(target, true);
      const ref = String(q.ref || "");
      // Segment hosts rotate per title (vyrnex836.site,
      // getupindo.top, t6ks2wz.top seen 30 Dec), so the allowlist
      // is the path shape: /hls/<hash>/<ver>/<track>/<file> with a
      // media extension (often disguised .m4s.jpg/.png).
      if (!u ||
          !/^[a-z0-9-]+\.[a-z0-9-]+\.(top|site)$/.test(u.hostname) ||
          !/^\/hls\/[0-9a-f]+\/[^/]+\/[^/]+\/[A-Za-z0-9._-]+\.(m4s|mp4|ts|m4a|aac|vtt)(\.(jpe?g|png))?$/i.test(u.pathname) ||
          !/^https:\/\/embed\.vidrift\.net\/embed\/(movie\/\d+|tv\/\d+\/\d+\/\d+)$/.test(ref)) {
        return res.status(400).json({ error: "Bad segment URL" });
      }
      const range = String((req.headers && req.headers.range) || "").trim();
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 30000);
      if (timer.unref) timer.unref();
      const up = await fetch(u.href, {
        headers: { "User-Agent": UA, Referer: ref,
          ...(range && /^bytes=\d*-\d*$/.test(range) ? { Range: range } : {}) },
        redirect: "follow",
        signal: ctrl.signal,
      });
      if (up.status !== 200 && up.status !== 206) {
        clearTimeout(timer);
        try { if (up.body) await up.body.cancel(); } catch {}
        return res.status(502).json({ error: "Segment fetch failed", upstream: up.status });
      }
      res.status(up.status);
      for (const h of ["content-type", "content-length", "content-range", "accept-ranges"]) {
        const v = up.headers.get(h); if (v) res.setHeader(h, v);
      }
      res.setHeader("Cache-Control", "public, max-age=3600");
      if (req.method === "HEAD" || !up.body) {
        clearTimeout(timer);
        try { if (up.body) await up.body.cancel(); } catch {}
        return res.end();
      }
      const reader = up.body.getReader();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value && value.byteLength) res.write(Buffer.from(value));
      }
      clearTimeout(timer);
      return res.end();
    } catch {
      return res.status(502).json({ error: "Segment fetch failed" });
    }
  }

  // --- Subtitle proxy: fetch an SRT and serve VTT (<track> needs VTT).
  if (q.sub) {
    try {
      const target = decodeURIComponent(q.sub);
      if (
        !/^https:\/\/pv\.subscdn\.top\//.test(target) &&
        !/^https:\/\/(cacdn|bcdnxw)\.hakunaymatata\.com\//.test(target) &&
        !/^https:\/\/(net79|net27)\.cc\/api\/proxy\/video\?url=/.test(target) &&
        !/^https:\/\/netmirrors\.vip\/api\/proxy\/video\?url=/.test(target) &&
        !/^https:\/\/subs[0-9]*\.strem\.io\//.test(target)
      ) {
        return res.status(400).json({ error: "Bad subtitle URL" });
      }
      // The mirror proxy form nests the real caption URL in ?url=.
      // Validate the nested target too (6 Dec 2026): public https
      // only — no private/loopback literal, no credentials, no
      // proxy-in-proxy chain — and it must look like a subtitle
      // (known subtitle host, or a .srt/.vtt/.ass path), so this
      // endpoint cannot be used as a general fetch oracle through
      // the mirror. Legit nested URLs are the Astro captions
      // astroEmbed() wraps; direct frontend subs are the
      // subs*.strem.io form above.
      const targetUrl = parsePublicUrl(target, true);
      if (!targetUrl) {
        return res.status(400).json({ error: "Bad subtitle URL" });
      }
      if (targetUrl.pathname === "/api/proxy/video") {
        const nested = parsePublicUrl(targetUrl.searchParams.get("url") || "", true);
        const nestedHost = nested ? nested.hostname.toLowerCase() : "";
        const knownSubHost =
          nestedHost.endsWith(".subscdn.top") || nestedHost === "subscdn.top" ||
          nestedHost.endsWith(".hakunaymatata.com") ||
          /^subs[0-9]*\.strem\.io$/.test(nestedHost);
        if (
          !nested ||
          nested.pathname === "/api/proxy/video" ||
          (!knownSubHost && !/\.(srt|vtt|ass)$/i.test(nested.pathname))
        ) {
          return res.status(400).json({ error: "Bad subtitle URL" });
        }
      }
      const r = await fetchWithTimeout(
        target,
        { "User-Agent": UA },
        10000,
        null,
        2 * 1024 * 1024
      );
      if (!r.ok) return res.status(502).json({ error: "Subtitle fetch failed" });
      const srt = await r.text();
      res.setHeader("Content-Type", "text/vtt; charset=utf-8");
      return res.status(200).send(srtToVtt(srt));
    } catch {
      return res.status(502).json({ error: "Subtitle fetch failed" });
    }
  }

  // --- Embed liveness check (21 Nov 2026): the Movies page's
  // parallel probes used to fetch each embed page with no-cors,
  // which cannot see the HTTP status — so a 404 embed page (Nexus
  // has no copy of Dhindora, S1 or S2) looked "alive" and the
  // player sat on its 404 page instead of falling back. The page
  // asks here instead: this fetches the embed page server-side
  // and reports its real status. Allowlisted to the embed hosts
  // the page uses; anything else is a 400. Only the status
  // is returned (the page is never proxied through here). A fetch
  // failure returns status 0 so the page falls back to its own
  // no-cors reachability check instead of skipping the host.
  if (q.embedcheck) {
    try {
      const target = decodeURIComponent(q.embedcheck);
      if (
        !/^https:\/\/nxsha\.space\/embed\/(movie\/\d+|tv\/\d+\/\d+\/\d+)(\?.*)?$/.test(target) &&
        !/^https:\/\/embedwave\.cc\/embed\/(movie\/\d+|tv\/\d+\/\d+\/\d+)(\?.*)?$/.test(target) &&
        !/^https:\/\/(player\.)?vidfast\.vc\/(movie\/\d+|tv\/\d+\/\d+\/\d+)(\?.*)?$/.test(target) &&
        !/^https:\/\/cinesrc\.st\/embed\/(movie\/\d+|tv\/\d+)(\?.*)?$/.test(target) &&
        !/^https:\/\/embed\.vidrift\.net\/embed\/(movie\/\d+|tv\/\d+\/\d+\/\d+)(\?.*)?$/.test(target) &&
        !/^https:\/\/vidgod\.site\/(movie\/\d+|tv\/\d+\/\d+\/\d+)(\?.*)?$/.test(target) &&
        !/^https:\/\/player-4aq\.pages\.dev\/embed\/(movie\/\d+|tv\/\d+\/\d+\/\d+)(\?.*)?$/.test(target) &&
        !/^https:\/\/nhdapi\.com\/(movie\/\d+|tv\/\d+\/\d+\/\d+)(\?.*)?$/.test(target) &&
        !/^https:\/\/goodstream\.cc\/embed\/[A-Za-z0-9]{6,20}(\?.*)?$/.test(target) &&
        !/^https:\/\/vidsrc\.me\/embed\/(movie\/\d+|tv\/\d+\/\d+\/\d+)(\?.*)?$/.test(target)
      ) {
        return res.status(400).json({ error: "Bad embed URL" });
      }
      const r = await fetchWithTimeout(
        target,
        {
          "User-Agent": UA,
          // Send the embed's own parent site as Referer, plus
          // browser-like headers: some hosts gate on them, and
          // without them Vercel gets a 403 instead of the page's
          // real status (Nexus 404s Dhindora in a browser but
          // 403s Vercel).
          Referer: {
            "nxsha.space": "https://skyflix.me/",
            "embedwave.cc": "https://embedwave.cc/",
            "vidfast.vc": "https://vidfast.vc/",
            "player.vidfast.vc": "https://player.vidfast.vc/",
            "cinesrc.st": "https://cinesrc.st/",
            "embed.vidrift.net": "https://embed.vidrift.net/",
            "vidgod.site": "https://skyflix.me/",
            "player-4aq.pages.dev": "https://skyflix.me/",
            "nhdapi.com": "https://skyflix.me/",
            "goodstream.cc": "https://balenshah.tech/",
            "vidsrc.me": "https://balenshah.tech/",
          }[new URL(target).hostname] || "https://aayushlife.live/",
          Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
          "Accept-Language": "en-US,en;q=0.9",
          "Sec-Fetch-Dest": "iframe",
          "Sec-Fetch-Mode": "navigate",
          "Sec-Fetch-Site": "cross-site",
        },
        8000,
        null,
        512 * 1024
      );
      const status = r.status;
      const xfo = String(r.headers.get("x-frame-options") || "").toLowerCase();
      const csp = String(r.headers.get("content-security-policy") || "").toLowerCase();
      const fa = csp.match(/frame-ancestors([^;]*)/);
      const frameable = !(/deny|sameorigin/.test(xfo) || (fa && !/\*|balenshah\.tech|aayushlife\.live/.test(fa[1])));
      await r.cancel(); // status-only check; body not needed
      return res.status(200).json({ status, frameable });
    } catch {
      return res.status(200).json({ status: 0 });
    }
  }

  // --- Nexus direct: a native, ad-free stream from Skyflix's
  // default server (nxsha.space), via its own API instead of the
  // iframe embed. The page's Server 2 calls this instead of
  // framing the embed — no clickunder ads, no robot-check overlay,
  // and the page's watchdog + fallback treat it like the other
  // direct servers. Returns the rewritten master manifest (m3u8)
  // like ?watch=, or {url, kind:"mp4"} for a direct file, or
  // {noSource:true} when no provider has a copy. Links are signed
  // and expire (~2h) — resolve fresh per play, never cache the
  // result.
  if (q.nexus) {
    try {
      const tmdbId = String(q.nexus).trim();
      const type = q.type === "tv" ? "tv" : "movie";
      const season = Math.max(1, parseInt(String(q.se || "1"), 10) || 1);
      const episode = Math.max(1, parseInt(String(q.ep || "1"), 10) || 1);
      if (!/^\d+$/.test(tmdbId)) {
        return res.status(400).json({ error: "Bad TMDB id" });
      }
      const results = await Promise.all(
        NX_PROVIDERS.map((p) => nxSources(p, parseInt(tmdbId, 10), type, season, episode))
      );
      // &debug=1: report what each provider's call returned from
      // Vercel (status + source count) — no key material, no
      // payloads. Diagnostic only, for understanding Vercel-side
      // blocks (Nexus's embed pages already 403 datacentre IPs).
      // Gated: DEBUG_TOKEN env + x-debug-token / ?debug_token=;
      // without it debug=1 behaves like a normal call.
      if (q.debug && debugAllowed(req)) {
        return res.status(200).json({
          debug: true,
          providers: results.map((r, i) => ({ provider: NX_PROVIDERS[i], http: r.http, sources: r.sources.length, err: r.err })),
        });
      }
      const cands = nxCandidates(results.map((r) => r.sources));
      if (!cands.length) return res.status(200).json({ noSource: true });
      // Single winner = the best entry of the quality list (4 Dec
      // 2026): quality is judged by what a copy REALLY plays at,
      // across m3u8 and mp4 alike — a 720p m3u8 no longer beats a
      // 2160p mp4. With ?list=1 the whole list is returned instead,
      // for the Server 2 quality menu.
      const srcs = await nxListSources(cands);
      if (q.list) return res.status(200).json({ sources: srcs });
      const winner = srcs[0];
      if (winner) {
        if (winner.kind === "mp4") {
          return res.status(200).json({ url: winner.url, kind: "mp4", provider: winner.provider, label: winner.label });
        }
        res.setHeader("Content-Type", "application/vnd.apple.mpegurl");
        return res.status(200).send(winner.manifest);
      }
      return res.status(200).json({ noSource: true });
    } catch {
      return res.status(200).json({ noSource: true });
    }
  }

  // --- Astra (Nova's direct API, 21 Nov 2026): Nova's player is
  // not just an embed — its Astra API returns direct signed HLS
  // links (hscow/fcxmb, CORS *), so Server 6 is a native player
  // now. The API needs Referer/Origin of the Nova player page
  // (Cloudflare 403s without them), and a browser cannot set
  // those headers (they are forbidden), so the page asks here.
  // Only the source list is returned; the page picks the best
  // source and plays its direct link (no proxy in the play path).
  if (q.astra) {
    try {
      // 30 Dec 2026: upstream answers Cloudflare Error 1027
      // ("website temporarily rate limited" — the zone's plan
      // quota, not our headers/IP; bare request 403s, correct
      // Referer/Origin gets 429/1027 from every egress incl.
      // api.* mirror). Hammering it only burns the quota when it
      // resets, so: cache successes 10 min, dedupe in-flight,
      // negative-cache 429 for 5 min and answer {sources:[]}
      // fast (page falls back at once instead of eating a 502).
      const astraKey = [q.astra, q.type, q.se, q.ep].join("|");
      const astraHit = astraCache.get(astraKey);
      if (astraHit && Date.now() - astraHit.at < astraHit.ttl) {
        return res.status(200).json({ sources: astraHit.sources });
      }
      const tmdbId = String(q.astra).trim();
      const type = q.type === "tv" ? "tv" : "movie";
      const season = Math.max(1, parseInt(String(q.se || "1"), 10) || 1);
      const episode = Math.max(1, parseInt(String(q.ep || "1"), 10) || 1);
      if (!/^\d+$/.test(tmdbId)) {
        return res.status(400).json({ error: "Bad TMDB id" });
      }
      const url =
        "https://astra0.thatis3word.dev/api/resolve?type=" + type + "&id=" + tmdbId +
        (type === "tv" ? "&season=" + season + "&episode=" + episode + "&s=" + season + "&e=" + episode : "");
      let pending = astraInflight.get(astraKey);
      if (!pending) {
        pending = (async () => {
          const r = await fetchWithTimeout(
            url,
            { "User-Agent": UA, Referer: "https://player-4aq.pages.dev/", Origin: "https://player-4aq.pages.dev", Accept: "application/json" },
            8000
          );
          if (r.status === 429) return { limited: true, sources: [] };
          if (!r.ok) return { error: r.status, sources: [] };
          const d = await r.json().catch(() => null);
          const srcs = ((d && d.success && Array.isArray(d.sources)) ? d.sources : [])
            .filter((s) => s && s.url && /\.m3u8(\?|$)/i.test(s.url))
            .map((s) => ({ quality: String(s.quality || ""), url: s.url, provider: String(s.provider || "") }));
          return { sources: srcs };
        })().finally(() => astraInflight.delete(astraKey));
        astraInflight.set(astraKey, pending);
      }
      const out = await pending;
      if (out.error) {
        return res.status(502).json({ error: "Astra fetch failed", upstream: out.error });
      }
      if (astraCache.size > 200) astraCache.clear();
      astraCache.set(astraKey, {
        at: Date.now(),
        ttl: out.limited ? 5 * 60 * 1000 : 10 * 60 * 1000,
        sources: out.sources,
      });
      return res.status(200).json({ sources: out.sources });
    } catch {
      return res.status(502).json({ error: "Astra fetch failed" });
    }
  }

  // --- Direct Watch: a native, ad-free stream for the site's own
  // player. Two paths, chosen by the page's &hevc= flag (the page
  // reports whether the browser can decode HEVC):
  //  * hevc=0 (H.264 — plays everywhere, incl. Chrome on Windows
  //    without the HEVC extension): VidRift's Titan provider via
  //    /api/source/ (hevc=0). Its stream is a direct signed .m3u8
  //    (img1.hscow.com, H.264+AAC, CORS *, no Referer gate) — the
  //    resolver fetches the manifest and hands the text to the page.
  //  * hevc=1 (HEVC-capable browsers): VidRift's own "Orion" copy,
  //    baked into the embed page (1080p HEVC). The master comes from
  //    the page's warmManifests (no second upstream fetch); variant
  //    / audio playlists go back through ?manifest= (same Referer
  //    gate); segments are absolute CloudFront URLs. Only playlist
  //    text passes through Vercel; no video bandwidth. The rewritten
  //    master is cached per title (the Orion hash is stable), so
  //    repeat taps return at once. If Titan has no stream, the
  //    resolver falls through to Orion. Returns { noSource: true }
  //    when neither path has a copy, so the page falls back to the
  //    embed players.
  if (q.watch) {
    try {
      const tmdbId = String(q.watch).trim();
      const type = q.type === "tv" ? "tv" : "movie";
      const season = Math.max(1, parseInt(String(q.se || "1"), 10) || 1);
      const episode = Math.max(1, parseInt(String(q.ep || "1"), 10) || 1);
      const hevc = String(q.hevc || "0") === "1";
      if (!/^\d+$/.test(tmdbId)) {
        return res.status(400).json({ error: "Bad TMDB id" });
      }
      const cacheKey = ["w2", tmdbId, type, season, episode, hevc ? "hevc" : "h264"].join("|");
      const cached = watchCacheGet(cacheKey);
      if (cached) {
        res.setHeader("Content-Type", "application/vnd.apple.mpegurl");
        return res.status(200).send(cached);
      }
      const embedUrl =
        type === "tv"
          ? `https://embed.vidrift.net/embed/tv/${tmdbId}/${season}/${episode}`
          : `https://embed.vidrift.net/embed/movie/${tmdbId}`;
      const page = await fetchWithTimeout(
        embedUrl,
        // Embed page gates on fetch metadata (30 Dec 2026): plain
        // script fetch 403s from worker AND VM egress; browser
        // iframe navigation headers pass (verified).
        { "User-Agent": UA, Referer: "https://balenshah.tech/",
          "Sec-Fetch-Dest": "iframe", "Sec-Fetch-Mode": "navigate",
          "Sec-Fetch-Site": "cross-site",
          Accept: "text/html,application/xhtml+xml" },
        8000,
        // VidRift's embed page 403s script fetches ("Embed this page
        // in an iframe"): undici sends sec-fetch-mode: cors, which
        // the page rejects. mode "no-cors" gets the page (200).
        "no-cors",
        2 * 1024 * 1024
      );
      if (!page.ok) {
        if (q.debug) return res.status(200).json({ debug: "page", status: page.status });
        return res.status(200).json({ noSource: true });
      }
      const html = await page.text();
      const m = /var embedMeta = (\{[\s\S]*?\});/.exec(html);
      if (!m) {
        if (q.debug) return res.status(200).json({ debug: "meta", htmlLen: html.length, head: html.slice(0, 80) });
        return res.status(200).json({ noSource: true });
      }
      let meta;
      try {
        meta = JSON.parse(m[1]);
      } catch {
        return res.status(200).json({ noSource: true });
      }
      const typePath =
        type === "tv"
          ? `tv/${tmdbId}/${season}/${episode}`
          : `movie/${tmdbId}`;
      // BigBang lead (30 Dec 2026): the embed page now bakes a
      // direct H.264 copy (meta.bigbangUrl, multi-audio + subs,
      // 1080p) — the same copy the embed player itself plays.
      // Titan's /api/source/ is Cloudflare-bot-checked from every
      // datacentre egress (403 from this VM and the worker) and
      // the browser-side titanUrl hand-off no longer plays, which
      // is why Server 1 returned noSource/fallback for every
      // title in the 30 Dec census. BigBang's manifests/segments
      // are referer-gated to the embed page, so the master is
      // rewritten through ?manifest=/?bbseg= (see
      // rewriteManifestText). Not cached: the baked URL is signed.
      // Falls through to Titan/Orion when BigBang has no copy or
      // its codec needs HEVC the browser lacks.
      const bbUrl = typeof meta.bigbangUrl === "string" ? meta.bigbangUrl : "";
      if (q.debug) return res.status(200).json({ debug: "meta-ok", keys: Object.keys(meta), codec: meta.bigbangCodec || null, hasBb: !!bbUrl, bbHost: bbUrl ? new URL(bbUrl).hostname : null });
      const bbOk = bbUrl && (hevc || meta.bigbangCodec === "h264") &&
        /^https:\/\/[a-z0-9.-]+\.darkbright6\.top\/.+\.m3u8/.test(bbUrl);
      if (bbOk) {
        for (const cand of [bbUrl, meta.bigbangFallback, meta.bigbangLast]) {
          if (typeof cand !== "string" ||
              !/^https:\/\/[a-z0-9.-]+\.darkbright6\.top\/.+\.m3u8/.test(cand)) continue;
          try {
            const mr = await fetchWithTimeout(
              cand, { "User-Agent": UA, Referer: embedUrl }, 8000, null, 1024 * 1024);
            if (!mr.ok) continue;
            const mtext = await mr.text();
            if (!mtext.startsWith("#EXTM3U")) continue;
            res.setHeader("Content-Type", "application/vnd.apple.mpegurl");
            return res.status(200).send(rewriteManifestText(mtext, cand, embedUrl));
          } catch { /* next BigBang route, then Titan/Orion */ }
        }
      }
      // H.264 path (Titan): a direct signed .m3u8, no Referer gate,
      // CORS * — the resolver fetches the manifest text and hands it
      // to the page (its segment URLs are already absolute).
      if (!hevc) {
        const token = meta.playbackToken || "";
        if (token) {
          try {
            const srcUrl =
              `https://embed.vidrift.net/api/source/${typePath}` +
              `?token=${encodeURIComponent(token)}` +
              `&provider=titan&parent=aayushlife.live&hevc=0`;
            const sr = await fetchWithTimeout(
              srcUrl,
              {
                "User-Agent": UA,
                Referer: embedUrl,
                "x-embed-parent": "https://aayushlife.live",
              },
              8000
            );
            if (sr.ok) {
              const sj = await sr.json().catch(() => null);
              const sstreams =
                sj && Array.isArray(sj.streams) ? sj.streams : [];
              const surl =
                (sstreams[0] && sstreams[0].url) ||
                (sstreams[1] && sstreams[1].url) ||
                "";
              if (surl) {
                const mr = await fetchWithTimeout(
                  surl,
                  { "User-Agent": UA, Referer: embedUrl },
                  8000,
                  null,
                  1024 * 1024
                );
                if (mr.ok) {
                  const mtext = await mr.text();
                  if (mtext.startsWith("#EXTM3U")) {
                    watchCacheSet(cacheKey, mtext);
                    res.setHeader(
                      "Content-Type",
                      "application/vnd.apple.mpegurl"
                    );
                    return res.status(200).send(mtext);
                  }
                }
              }
            }
          } catch {
            // fall through to the browser attempt below
          }
          // Titan could not be fetched from this server: VidRift's
          // /api/source/ now answers data-centre IPs with a
          // Cloudflare bot check (verified 17 Nov 2026), while a
          // real browser gets the JSON fine. So hand the browser
          // the exact Titan URL to try itself. If the answer is
          // readable from the page (CORS), the page plays Titan
          // natively; if not, it falls back to the next source.
          // The token is short-lived, so this answer is never
          // cached. (Before this change the code fell through to
          // Orion HEVC here, which Chrome on Windows cannot
          // decode — and that HEVC master was cached under the
          // H.264 key, so repeat taps never retried Titan.)
          const titanUrl =
            `https://embed.vidrift.net/api/source/${typePath}` +
            `?token=${encodeURIComponent(token)}` +
            `&provider=titan&parent=aayushlife.live&hevc=0`;
          res.setHeader("Content-Type", "application/json");
          return res.status(200).json({ titanUrl });
        }
        return res.status(200).json({ noSource: true });
      }
      // Orion path (HEVC, or Titan fallback): the embed page bakes
      // its own "Orion" copy; the master comes from warmManifests.
      const streams = Array.isArray(meta.orionStreams)
        ? meta.orionStreams
        : [];
      const stream =
        streams.find((s) => /original/i.test(String(s.name || ""))) ||
        streams[0];
      if (!stream || !stream.url) {
        return res.status(200).json({ noSource: true });
      }
      const manifestUrl = "https://embed.vidrift.net" + stream.url;
      // The page bakes the master manifest itself (warmManifests);
      // use it directly and skip the /api/orion/ fetch.
      let text = "";
      const warm =
        meta.warmManifests && typeof meta.warmManifests === "object"
          ? meta.warmManifests[stream.url]
          : null;
      if (typeof warm === "string" && warm.startsWith("#EXTM3U")) {
        text = warm;
      } else {
        const r = await fetchWithTimeout(
          manifestUrl,
          { "User-Agent": UA, Referer: embedUrl },
          8000
        );
        if (!r.ok) return res.status(200).json({ noSource: true });
        text = await r.text();
        if (!text.startsWith("#EXTM3U")) {
          return res.status(200).json({ noSource: true });
        }
      }
      const clean = rewriteManifestText(text, manifestUrl, embedUrl);
      watchCacheSet(cacheKey, clean);
      res.setHeader("Content-Type", "application/vnd.apple.mpegurl");
      return res.status(200).send(clean);
    } catch {
      return res.status(502).json({ error: "Watch resolve failed" });
    }
  }

  try {
    // --- net52 (primary) catalogue ---
    if (q.home) {
      const body = await net52Home(q.home);
      // Transfer trim 21 Dec: home payload ~38KB was no-store on
      // every Movies load. CDN-cache success only, 1h + SWR.
      if (body && body.ok) res.setHeader("Cache-Control", "public, max-age=300, s-maxage=3600, stale-while-revalidate=86400");
      return res.status(200).json(body);
    }
    if (q.q) {
      const query = String(q.q).trim();
      if (query.length < 2) {
        return res.status(400).json({ error: "Query too short" });
      }
      return res.status(200).json(await net52Search(query));
    }
    if (q.info) {
      return res.status(200).json(await net52Info(String(q.info)));
    }
    if (q.detail) {
      return res.status(200).json(await net52Detail(String(q.detail)));
    }

    // --- net52 (primary) playback, with Astro fallback ---
    if (q.play) {
      const id = String(q.play).trim();
      if (!/^[A-Za-z0-9]+$/.test(id)) {
        return res.status(400).json({ error: "Bad id" });
      }
      // id "none" (5 Dec 2026): the page could not resolve a net52
      // id for this title (net52 search returns nothing for Fight
      // Club), so it asks by title only — skip net52 and run the
      // LokLok / Astro title chain below.
      const primary =
        id === "none" ? null : await net52Play(id).catch(() => null);
      if (primary) return res.status(200).json(primary);
      // Primary had no source (or failed): try LokLok next — the
      // no-token mobile API found by reverse-engineering the
      // NetMirror APK. Same catalogue as the app, direct video URLs.
      const title = String(q.title || "").trim();
      const year = String(q.year || "").trim();
      if (title.length >= 2) {
        const lok = await loklokPlay(title, year).catch(() => null);
        if (lok) return res.status(200).json(lok);
      }
      // Then fall back to the Astro backup by title. The Astro
      // catalogue is searched by the title the page passes, then
      // the first match is embedded.
      if (title.length >= 2) {
        try {
          const { data } = await astroFetch(
            `/api/catalog/search-hybrid?q=${encodeURIComponent(title)}`
          );
          const items = cleanItems(data);
          if (items.length) {
            // Prefer an exact title match (the search can return
            // a similarly-named show first, e.g. "Dune: Prophecy"
            // for "Dune"); otherwise take the first result. When
            // the page also passes a year, prefer the exact
            // title+year match — otherwise "Dune" can return the
            // 1984 film when the user tapped the 2021 one.
            let first = items.find(
              (it) => it.title.toLowerCase() === title.toLowerCase()
            ) || items[0];
            if (year) {
              const byYear = items.find(
                (it) =>
                  it.title.toLowerCase() === title.toLowerCase() &&
                  String(it.year) === year
              );
              // If the user tapped a specific year and the backup does
              // not carry that exact title+year, do NOT play a
              // different year's film (e.g. Dune 1984 for Dune 2021):
              // report no source instead of silently playing the
              // wrong movie.
              if (!byYear) {
                return res.status(200).json({
                  ok: true,
                  source: null,
                  kind: null,
                  noSource: true,
                  error: "No source found for this title.",
                });
              }
              first = byYear;
            }
            // Season/episode from the page (5 Dec 2026): a series
            // fallback must play the tapped episode, not S1E1.
            const se = Math.max(1, parseInt(String(q.se || "1"), 10) || 1);
            const ep = Math.max(1, parseInt(String(q.ep || "1"), 10) || 1);
            const emb = await astroEmbed(first.tmdbId, first.type, se, ep);
            if (!emb.noSource && emb.streams.length) {
              return res.status(200).json(emb);
            }
          }
        } catch {
          // Fall through to the no-source answer below.
        }
      }
      return res.status(200).json({
        ok: true,
        source: null,
        kind: null,
        noSource: true,
        error: "No source found for this title.",
      });
    }

    // --- Astro (backup) catalogue ---
    if (q.hero) {
      const { data } = await astroFetch("/api/catalog/hero");
      const items = cleanItems(data);
      if (items.length) res.setHeader("Cache-Control", "public, max-age=300, s-maxage=3600, stale-while-revalidate=86400");
      return res.status(200).json({ ok: true, source: "netmirror", items });
    }
    if (q.trending) {
      const window = q.trending === "week" ? "week" : "day";
      const { data } = await astroFetch(`/api/catalog/trending?window=${window}`);
      const items = cleanItems(data);
      if (items.length) res.setHeader("Cache-Control", "public, max-age=300, s-maxage=3600, stale-while-revalidate=86400");
      return res.status(200).json({ ok: true, source: "netmirror", items });
    }
    if (q.aq) {
      const query = String(q.aq).trim();
      if (query.length < 2) {
        return res.status(400).json({ error: "Query too short" });
      }
      const { data } = await astroFetch(
        `/api/catalog/search-hybrid?q=${encodeURIComponent(query)}`
      );
      return res.status(200).json({ ok: true, source: "netmirror", items: cleanItems(data) });
    }
    if (q.embed) {
      const id = String(q.embed).trim();
      if (!/^\d+$/.test(id)) {
        return res.status(400).json({ error: "Bad id" });
      }
      const type = q.type === "tv" ? "tv" : "movie";
      const se = parseInt(q.se, 10) || 1;
      const ep = parseInt(q.ep, 10) || 1;
      return res.status(200).json(await astroEmbed(id, type, se, ep));
    }
    // --- LokLok (no-token) debug: search the LokLok catalogue ---
    // Raw upstream body/keys leak: token-gated like ?debug (the
    // site never calls this; it is a manual diagnostic only).
    if (q.loklok && !debugAllowed(req)) {
      return res.status(404).json({ error: "Not found" });
    }
    if (q.loklok) {
      const query = String(q.loklok).trim();
      if (query.length < 2) {
        return res.status(400).json({ error: "Query too short" });
      }
      const raw = await loklokSearchDebug(query);
      const items =
        raw && raw.data && Array.isArray(raw.data.searchResults)
          ? raw.data.searchResults
          : [];
      return res.status(200).json({
        ok: true,
        source: "loklok",
        items,
        upstream: raw && raw.__status ? { status: raw.__status, body: raw.__body } : null,
        rawKeys: raw && typeof raw === "object" ? Object.keys(raw).slice(0, 8) : null,
      });
    }
    // --- LokLok (no-token) debug: full play chain for a title ---
    if (q.lokplay && !debugAllowed(req)) {
      return res.status(404).json({ error: "Not found" });
    }
    if (q.lokplay) {
      const title = String(q.lokplay).trim();
      const year = String(q.year || "").trim();
      if (title.length < 2) {
        return res.status(400).json({ error: "Title too short" });
      }
      const ans = await loklokPlay(title, year);
      if (ans) return res.status(200).json(ans);
      return res.status(200).json({
        ok: true,
        source: null,
        kind: null,
        noSource: true,
        error: "No LokLok source found for this title.",
      });
    }

    // --- MoviesMod catalogue search (the Movies page search box) ---
    if (q.dq) {
      const query = String(q.dq).trim();
      if (query.length < 2) {
        return res.status(400).json({ error: "Query too short" });
      }
      // IMDb code: "tt1160419" (or bare digits "1160419") — resolve
      // it to a title first, then search the index by that title.
      // The response carries resolvedTitle so the page can show
      // what the code meant.
      const imdbM = /^(?:tt)?(\d{7,8})$/.exec(query);
      if (imdbM) {
        const meta = await imdbLookup(`tt${imdbM[1]}`).catch(() => null);
        if (!meta) {
          return res.status(200).json({
            ok: true,
            source: "moviesmod",
            items: [],
            imdb: query,
            error: "That IMDb code did not resolve to a title.",
          });
        }
        const items = await moviesModSearch(meta.name);
        // Prefer the exact year when the index has several films
        // with the same name (e.g. Dune 1984 vs Dune 2021).
        const exact = meta.year
          ? items.filter((i) => i.year === meta.year)
          : [];
        return res.status(200).json({
          ok: true,
          source: "moviesmod",
          items: exact.length ? exact : items,
          resolvedTitle: meta.name,
          resolvedYear: meta.year,
          resolvedType: meta.type,
        });
      }
      return res.status(200).json({
        ok: true,
        source: "moviesmod",
        items: await moviesModSearch(query),
      });
    }

    // --- TV series: whole season at once, or one episode ---
    // ?series=<title>&year=&site=&slug= returns:
    //   packs: whole-season zips, resolved to files (one/quality)
    //   episodes: [{ep, qualities:[{quality, archiveId, blogBase}]}]
    //   seasons: per-quality season files when no episode numbers
    // Single episodes are resolved on demand via ?ep= (below).
    if (q.series) {
      const title = String(q.series).trim();
      if (!title) {
        return res.status(400).json({ error: "Missing title" });
      }
      const year = String(q.year || "").trim();
      const siteCode = String(q.site || "").trim();
      const slug = String(q.slug || "").trim();
      // Try the tapped site first, then the same title on the
      // other network sites (see sitesForTitle) — one site being
      // down or serving the wrong page must not kill the download.
      const candidates = await sitesForTitle(title, year, siteCode, slug);
      const tries = candidates.length ? candidates : [{ site: "", slug: "" }];
      let info = null;
      for (const c of tries) {
        info = await seriesInfo(title, year, c.site, c.slug).catch(() => null);
        if (info && info.seasons.length) break;
        info = null;
      }
      if (!info || !info.seasons.length) {
        const hub = await hubSeries(title, year, candidates[0]).catch(() => null);
        if (hub) {
          return res.status(200).json({
            ok: true, source: "moviesmod", pageUrl: hub.pageUrl,
            seasons: hub.seasons,
          });
        }
        return res.status(200).json({
          ok: true,
          source: null,
          noSource: true,
          error: "No series download found for this title.",
        });
      }
      return res.status(200).json({
        ok: true,
        source: "moviesmod",
        pageUrl: info.pageUrl,
        seasons: info.seasons,
      });
    }

    // --- One season's episodes: resolve them and read the episode
    // number from each file name, so the user can pick S2E5.
    // ?season=<title>&season=2&year=&site=&slug=
    if (q.season) {
      const title = String(q.season).trim();
      const seasonNum = parseInt(String(q.sn || q.seasonNum || "0"), 10);
      if (!title || !seasonNum) {
        return res.status(400).json({ error: "Missing season" });
      }
      const year = String(q.year || "").trim();
      const siteCode = String(q.site || "").trim();
      const slug = String(q.slug || "").trim();
      const candidates = await sitesForTitle(title, year, siteCode, slug);
      const tries = candidates.length ? candidates : [{ site: "", slug: "" }];
      let got = null;
      for (const c of tries) {
        got = await seasonEpisodes(title, year, c.site, c.slug, seasonNum).catch(
          () => null
        );
        if (got && got.episodes.length) break;
        got = null;
      }
      if (!got || !got.episodes.length) {
        return res.status(200).json({
          ok: true,
          source: null,
          noSource: true,
          error: "No episodes found for that season.",
        });
      }
      return res.status(200).json({
        ok: true,
        source: "moviesmod",
        pageUrl: got.pageUrl,
        season: seasonNum,
        episodes: got.episodes,
      });
    }

    // --- One episode: resolve a single archive to its file ---
    // ?ep=<archiveId>&blog=<host>&page=<series page url>
    if (q.ep && !q.green && !q.file) { // green taps carry ep=<episode no>
      const archiveId = String(q.ep).trim();
      const blogBase = String(q.blog || "").trim();
      // page is only echoed back as pageUrl; keep it only when it
      // is a public https URL on a known modlist/blog host.
      const pageRaw = String(q.page || "").trim();
      const pageParsed = parsePublicUrl(pageRaw, true);
      const pageHost = pageParsed ? pageParsed.hostname.toLowerCase() : "";
      const pageUrl =
        pageParsed &&
        (pageHost.endsWith(".blog") ||
          Object.values(MODLIST_SITES).some(
            (s) => new URL(s.base).hostname === pageHost
          ))
          ? pageRaw
          : "";
      if (!archiveId || !blogBase) {
        return res.status(400).json({ error: "Missing episode" });
      }
      // Legit values come from ?series= (extractBlogLinks):
      // archiveId is numeric, blog is a *.blog host. Anything
      // else would make the server fetch an arbitrary host.
      if (
        !/^\d+$/.test(archiveId) ||
        !/^[a-z0-9-]+(\.[a-z0-9-]+)*\.blog$/i.test(blogBase)
      ) {
        return res.status(400).json({ error: "Bad episode archive" });
      }
      const file = await resolveEpisodeArchive(blogBase, archiveId, pageUrl).catch(
        () => null
      );
      if (!file) {
        return res.status(200).json({
          ok: true,
          source: null,
          noSource: true,
          error: "That episode is not available right now.",
        });
      }
      return res.status(200).json({ ok: true, source: "moviesmod", ...file });
    }

    // --- Debug: candidate hosts + probe status only ---
    if (q.debugdl && debugAllowed(req)) {
      const greens = String(q.debugdl).split("|").slice(0, 8)
        .map((g) => parsePublicUrl(g.trim(), true))
        .filter((g) => g && /^greenmotors\./i.test(g.hostname));
      const filePages = (await Promise.all(greens.map((g) =>
        hubFilePage(g.href).catch(() => null)))).filter(Boolean);
      const t0 = Date.now();
      const cands = await hubCandidates(filePages, 16, Date.now() + 8000)
        .catch(() => []);
      const genMs = Date.now() - t0;
      const probes = await Promise.all(cands.map(async (c) => ({
        host: (() => { try { return new URL(c).hostname; } catch { return "?"; } })(),
        live: await probeDirect(c, 1).catch(() => false),
      })));
      const t1 = Date.now();
      const direct = await directDownload(filePages, Date.now() + 12000)
        .catch(() => null);
      return res.status(200).json({
        filePageHosts: filePages.map((p) => new URL(p).hostname),
        genMs, candidates: probes,
        directHost: direct ? new URL(direct).hostname : null,
        directMs: Date.now() - t1,
      });
    }

    // --- Direct file: quality tap -> file download starts ---
    // ?green=<greenmotors url> decodes to the HubCloud/HubDrive
    // file page, generates + probes a live direct link, 302s to
    // it. ?file=<hubcloud/hubdrive file page> same from the page.
    if (q.green || q.file) {
      // Weeks-ago flow restored (19 Dec 2026): quality tap
      // opens the title's modlist download page in the new
      // tab, where the user picks quality/server there. The
      // hub direct-file candidates are Drive-quota-dead even
      // from the user's own connection, while the modlist
      // page loads fine in a real browser. No slug carried
      // (old cached links / unknown title) -> direct logic.
      let mod = parseModParam(q.mod);
      const tapSeason = parseInt(q.sn, 10) || 0;
      const tapEp = parseInt(q.ep, 10) || 0;
      // An episode/season tap carrying a MOVIE slug (year, no
      // season marker) is a wrong identity — the Harry Potter
      // S01E01 tap carried the 20th Anniversary special's slug
      // and dead-ended on its download page. Drop the slug and
      // resolve the episode's own green links to the direct
      // (signed R2) file instead.
      if (mod && (tapSeason > 0 || tapEp > 0) && !slugLooksSeries(mod.slug)) {
        mod = null;
      }
      // One deadline for the WHOLE tap (Dark Knight 31.5s
      // fix). Before: archive chain ran to completion first
      // (indexes + modpro + sequential mediator sids, then
      // sequential 25s-per-egress fallback), and only then
      // did the green direct path start with a FRESH 12s
      // (+12s proxy re-mint) — 31.5s to a mediator landing.
      // Now archive and direct race in parallel under one
      // 15s deadline; the direct file wins, the exact-
      // quality DriveSeed page is only the last resort, and
      // mediator/modlist landings are never returned.
      const deadline = Date.now() + 15000;
      const qual = String(q.qual || "").trim();
      let archiveP = Promise.resolve("");
      if (mod) {
        archiveP = (async () => {
          let page = await archiveDirectFilePage(
            mod, qual, tapSeason, tapEp, deadline).catch(() => "");
          if (!page && String(q.via || "") !== "archive-fallback" &&
              Date.now() < deadline) {
            page = await archiveDirectViaFallback(
              mod, qual, tapSeason, tapEp, deadline).catch(() => "");
          }
          return /^https:\/\/driveseed\.org\/file\/[A-Za-z0-9]+/.test(page)
            ? page : "";
        })();
      }
      let filePages = [];
      let greenList = [];
      let own = 0;
      if (q.green) {
        const greens = String(q.green).split("|").slice(0, 8)
          .map((g) => parsePublicUrl(g.trim(), true))
          .filter((g) => g && /^greenmotors\./i.test(g.hostname));
        if (!greens.length && !mod) {
          return res.status(400).json({ error: "Bad download link" });
        }
        own = parseInt(q.own, 10) || 0;
        const exact = exactGreens(greens, own, qual);
        greenList = exact.map((g) => g.href);
        filePages = (await Promise.all(exact.map((g) =>
          hubFilePage(g.href).catch(() => null)))).filter(Boolean);
      } else if (q.file) {
        const f = parsePublicUrl(String(q.file), true);
        if (!f || !/^(hubcloud|hubdrive)\./i.test(f.hostname)) {
          if (!mod)
            return res.status(400).json({ error: "Bad download link" });
        } else {
          filePages = [f.href];
        }
      }
      // Direct file first: local mint/probe, or — when this
      // egress cannot decode greenmotors (Worker) — the
      // other egress's direct tap, raced against archive.
      let direct = null;
      if (filePages.length) {
        direct = await proxyDirectRange(req, res, filePages, deadline)
          .catch(() => null);
        if (direct === "proxied") return;
      }
      if (!direct && greenList.length &&
          String(q.via || "") !== "direct-fallback" &&
          Date.now() < deadline) {
        direct = await directViaFallback(
          greenList, own, qual, deadline).catch(() => null);
      }
      if (!direct) {
        // Last resort: exact-quality DriveSeed file page
        // from the parallel archive race (already running
        // since tap start, so this wait is short). Never a
        // mediator sid or modlist landing page.
        const archivePage = await Promise.race([
          archiveP,
          new Promise((r) => setTimeout(() => r(""),
            Math.max(0, deadline + 3000 - Date.now()))),
        ]).catch(() => "");
        if (archivePage) {
          res.setHeader("Location", archivePage);
          return res.status(302).end();
        }
        res.setHeader("Content-Type", "text/html; charset=utf-8");
        return res.status(502).send(
          "<!doctype html><title>Download unavailable</title>" +
          "<body style='font-family:sans-serif;background:#0b0b12;color:#eee;" +
          "display:grid;place-items:center;height:100vh;margin:0;text-align:center'>" +
          "<div><h2>Download servers busy right now</h2>" +
          "<p>Every file server for this quality is at its limit. " +
          "Tap retry — a fresh server is picked each time.</p>" +
          "<p><a href='' style='color:#8ab4ff;font-size:20px'>Retry download</a></p>" +
          "<p>Or go back and pick another quality.</p></div>");
      }
      const name = decodeURIComponent(direct.split("/").pop().split("?")[0] || "download");
      res.setHeader("Content-Disposition",
        "attachment; filename*=UTF-8''" + encodeURIComponent(name));
      res.setHeader("Location", direct);
      return res.status(302).end();
    }

    // --- MoviesMod one-click download: ALL qualities ---
    // ?dlall=<title>&year=<year> -> 200 {"ok": true,
    // "source": "moviesmod", "qualities": [{quality, downloadUrl,
    // filename, size, pageUrl}]} — one live file per quality
    // MoviesMod has for the title (480p/720p/1080p/2160p,
    // highest first). The page shows these as a quality picker.
    // (The single-quality ?dl= stays for backwards compat.)
    if (q.dlall) {
      const title = String(q.dlall).trim();
      if (!title) {
        return res.status(400).json({ error: "Missing title" });
      }
      const year = String(q.year || "").trim();
      // Exact page when the search result gave it (site + slug);
      // otherwise the title is looked up in the whole network index.
      const siteCode = String(q.site || "").trim();
      const slug = String(q.slug || "").trim();
      const candidates = await sitesForTitle(title, year, siteCode, slug);
      const tries = candidates.length ? candidates : [{ site: "", slug: "" }];
      let qualities = [];
      for (const c of tries) {
        qualities = await moviesModAllQualities(title, year, c.site, c.slug).catch(
          () => []
        );
        if (qualities.length) break;
      }
      if (!qualities.length) qualities = await hubDownload(title, year, candidates[0]).catch(() => []);
      if (!qualities.length) {
        return res.status(200).json({
          ok: true,
          source: null,
          noSource: true,
          error: "No download found for this title.",
        });
      }
      // Qualities for a title are stable; CDN-cache 1h so repeat
      // title opens skip origin (20 Dec 2026 transfer trim).
      res.setHeader("Cache-Control", "public, max-age=300, s-maxage=3600, stale-while-revalidate=86400");
      return res.status(200).json({
        ok: true,
        source: "moviesmod",
        qualities,
      });
    }

    // --- MoviesMod one-click download ---
    if (q.dl) {
      const title = String(q.dl).trim();
      const year = String(q.year || "").trim();
      const quality = String(q.quality || "").trim();
      const siteCode = String(q.site || "").trim();
      const slug = String(q.slug || "").trim();
      if (title.length < 2) {
        return res.status(400).json({ error: "Title too short" });
      }
      const candidates = await sitesForTitle(title, year, siteCode, slug);
      const tries = candidates.length ? candidates : [{ site: "", slug: "" }];
      let dl = null;
      for (const c of tries) {
        dl = await moviesModDownload(title, year, quality, c.site, c.slug).catch(
          () => null
        );
        if (dl) break;
      }
      if (!dl) {
        const hub = await hubDownload(title, year, candidates[0]).catch(() => []);
        if (hub.length) dl = hub[0];
      }
      if (dl) {
        return res.status(200).json({
          ok: true,
          source: "moviesmod",
          downloadUrl: dl.downloadUrl,
          quality: dl.quality,
          filename: dl.filename,
          size: dl.size,
          pageUrl: dl.pageUrl,
        });
      }
      return res.status(200).json({
        ok: true,
        source: null,
        noSource: true,
        error: "No download found for this title.",
      });
    }

    return res.status(400).json({ error: "Unknown mode" });
  } catch (e) {
    return res.status(502).json({ error: "Upstream failed" });
  }
}

export { exactGreens, directRank };
