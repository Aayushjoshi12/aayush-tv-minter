// Cloudflare Workers entry for Aayush TV minter (moved off Vercel
// 22 Dec 2026, 100% Fast Origin Transfer). Routes /api/<name> to
// the existing Vercel-style handlers in ../../api with a Node
// req/res shim: same paths, shapes, CORS and cache headers.
import entertainment from "../../api/entertainment.js";
import latent from "../../api/latent.js";
import npltest from "../../api/npltest.js";
import onexbet from "../../api/onexbet.js";
import resolveMovie from "../../api/resolve-movie.js";
import resolve from "../../api/resolve.js";
import sources from "../../api/sources.js";
import stream from "../../api/stream.js";

const HANDLERS = {
  entertainment, latent, npltest, onexbet,
  "resolve-movie": resolveMovie, resolve, sources, stream,
};
const unwrap = (h) => (typeof h === "function" ? h : h && h.default);

// CPU trim (25 Dec 2026): handlers already declare s-maxage, but
// workers.dev has no CDN cache in front, so every request re-ran
// the heavy work (serial global search ~3-6s, live list ~5-6s,
// latest ~2s, repeat identical). Honor s-maxage via Cache API +
// in-flight dedupe per isolate. Signed/streaming responses are
// never cached: no-store/private, Range, and video/stream/hls/sub
// query routes bypass entirely. Browser-facing headers unchanged.
const INFLIGHT = new Map();
function cacheKeyUrl(url) {
  const u = new URL(url);
  const params = [...u.searchParams.entries()]
    .filter(([k]) => k !== "v" && k !== "_")
    .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : a[1] < b[1] ? -1 : 1));
  u.search = new URLSearchParams(params).toString();
  return u.toString();
}
function cacheableRequest(request, url) {
  if (request.method !== "GET" || request.headers.has("range")) return false;
  // resolve/debug bypass cache AND dedupe here (signed mints,
  // debug token never in a key); sources handler dedupes
  // identical resolves server-side with a 5s minted TTL.
  for (const k of ["video", "stream", "hls", "sub", "player", "papi", "mproxy", "hls", "resolve", "debug", "debug_token"]) if (url.searchParams.has(k)) return false;
  return true;
}
async function runCached(handler, request, url, ctx) {
  if (!cacheableRequest(request, url)) return runHandler(handler, request, url, ctx);
  const key = cacheKeyUrl(url);
  const cache = caches.default;
  const hit = await cache.match(key).catch(() => null);
  if (hit) {
    const h = new Headers(hit.headers);
    // Stored copy carries internal max-age for Cache API TTL;
    // browsers must see the handler's original policy.
    h.set("cache-control", "public, max-age=0, s-maxage=10, stale-while-revalidate=20");
    h.set("x-atv-cache", "hit");
    return new Response(hit.body, { status: hit.status, headers: h });
  }
  if (INFLIGHT.has(key)) {
    const shared = await INFLIGHT.get(key).catch(() => null);
    if (shared) return shared.clone();
  }
  const work = (async () => {
    const resp = await runHandler(handler, request, url, ctx);
    const cc = resp.headers.get("cache-control") || "";
    const m = cc.match(/s-maxage=(\d+)/);
    const ttl = m ? Math.min(Number(m[1]), 3600) : 0;
    let storeOk = resp.status === 200 && ttl >= 2 && !/no-store|private/.test(cc);
    if (storeOk && url.pathname === "/api/sources") {
      // Never edge-store empty list/bintv/single payloads.
      try {
        const d = await resp.clone().json();
        if ((Array.isArray(d.matches) && !d.matches.length) ||
            (Array.isArray(d.sources) && !d.sources.length)) storeOk = false;
      } catch {}
    }
    if (storeOk) {
      const stored = resp.clone();
      const h = new Headers(stored.headers);
      h.set("cache-control", `public, max-age=${ttl}`);
      ctx.waitUntil(cache.put(key, new Response(stored.body, { status: 200, headers: h })).catch(() => {}));
    }
    return resp;
  })();
  INFLIGHT.set(key, work);
  try { return await work; } finally { if (INFLIGHT.get(key) === work) INFLIGHT.delete(key); }
}

// Static indexes live in public/ on GitHub; serve via raw with the
// same cache headers vercel.json used (too big to bundle: ~6.7MB).
const RAW = "https://raw.githubusercontent.com/Aayushjoshi12/aayush-tv-minter/main/public";
const STATIC = {
  "/modlist-index.json": "public, max-age=3600, s-maxage=604800, stale-while-revalidate=86400",
  "/modpro-archive-index.json": "public, max-age=3600, s-maxage=604800, stale-while-revalidate=86400",
  "/modlist-new.json": "public, max-age=3600, s-maxage=604800, stale-while-revalidate=86400",
  "/driveseed-index.json": "public, max-age=300, s-maxage=3600, stale-while-revalidate=86400",
};

async function runHandler(handler, request, url, ctx) {
  const headers = {};
  request.headers.forEach((v, k) => { headers[k.toLowerCase()] = v; });
  if (!headers["x-real-ip"]) headers["x-real-ip"] = headers["cf-connecting-ip"] || "";
  const query = {};
  url.searchParams.forEach((v, k) => { query[k] = v; });
  let body;
  if (request.method !== "GET" && request.method !== "HEAD" && request.method !== "OPTIONS") {
    const ct = headers["content-type"] || "";
    const text = await request.text().catch(() => "");
    if (ct.includes("application/json")) { try { body = JSON.parse(text); } catch { body = text; } }
    else if (ct.includes("application/x-www-form-urlencoded")) body = Object.fromEntries(new URLSearchParams(text));
    else body = text;
  }
  const req = {
    method: request.method, query, headers, body,
    url: url.pathname + url.search,
    socket: { remoteAddress: headers["cf-connecting-ip"] || "" },
  };

  const outHeaders = new Headers();
  let statusCode = 200, settled = false;
  const finishCbs = [];
  let streamCtl = null, streamResp = null;
  let resolveResp;
  const respPromise = new Promise((r) => { resolveResp = r; });
  const finish = (resp) => { if (!settled) { settled = true; resolveResp(resp); for (const cb of finishCbs) { try { cb(); } catch {} } } };
  const ensureStream = () => {
    if (!streamResp) {
      const ts = new TransformStream();
      streamCtl = ts.writable.getWriter();
      streamResp = new Response(ts.readable, { status: statusCode, headers: outHeaders });
      finish(streamResp);
    }
    return streamCtl;
  };
  const res = {
    get statusCode() { return statusCode; },
    set statusCode(v) { statusCode = v; },
    setHeader(k, v) { outHeaders.set(k, Array.isArray(v) ? v.join(", ") : String(v)); return res; },
    getHeader(k) { return outHeaders.get(k); },
    writeHead(code, hdrs) { statusCode = code; if (hdrs) for (const k in hdrs) res.setHeader(k, hdrs[k]); return res; },
    status(code) { statusCode = code; return res; },
    json(obj) {
      if (!outHeaders.has("content-type")) outHeaders.set("content-type", "application/json; charset=utf-8");
      finish(new Response(JSON.stringify(obj), { status: statusCode, headers: outHeaders }));
      return res;
    },
    send(data) {
      if (data && typeof data === "object" && !ArrayBuffer.isView(data)) return res.json(data);
      finish(new Response(data == null ? null : data, { status: statusCode, headers: outHeaders }));
      return res;
    },
    on(ev, cb) { if (ev === "finish" || ev === "close") finishCbs.push(cb); return res; },
    once(ev, cb) { return res.on(ev, cb); },
    flushHeaders() { ensureStream(); return res; },
    write(chunk) {
      const w = ensureStream();
      const bytes = typeof chunk === "string" ? new TextEncoder().encode(chunk) : chunk;
      ctx.waitUntil(w.write(bytes).catch(() => {}));
      return true;
    },
    end(data) {
      if (streamResp) {
        const w = streamCtl;
        ctx.waitUntil((async () => { if (data) await w.write(typeof data === "string" ? new TextEncoder().encode(data) : data).catch(() => {}); await w.close().catch(() => {}); })());
      } else {
        finish(new Response(data == null ? null : data, { status: statusCode, headers: outHeaders }));
      }
      return res;
    },
  };

  const run = (async () => {
    try { await handler(req, res); }
    catch (e) {
      if (!settled) finish(new Response(JSON.stringify({ error: "internal", detail: String(e && e.message || e).slice(0, 200) }),
        { status: 500, headers: { "content-type": "application/json", "access-control-allow-origin": "*" } }));
      else if (streamCtl) ctx.waitUntil(streamCtl.close().catch(() => {}));
    }
    if (!settled) res.end();
  })();
  ctx.waitUntil(run);
  return respPromise;
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (STATIC[url.pathname]) {
      const cache = caches.default;
      const hit = await cache.match(request);
      if (hit) return hit;
      const up = await fetch(RAW + url.pathname);
      const resp = new Response(up.body, { status: up.status, headers: {
        "content-type": "application/json; charset=utf-8",
        "cache-control": STATIC[url.pathname],
        "access-control-allow-origin": "*",
      }});
      if (up.ok) ctx.waitUntil(cache.put(request, resp.clone()));
      return resp;
    }
    const m = url.pathname.match(/^\/api\/([a-z-]+)\/?$/);
    if (m && HANDLERS[m[1]]) return runCached(unwrap(HANDLERS[m[1]]), request, url, ctx);
    if (url.pathname === "/" || url.pathname === "/health")
      return Response.json({ ok: true, service: "aayush-tv-minter", host: "cloudflare-workers" },
        { headers: { "access-control-allow-origin": "*", "cache-control": "no-store" } });
    return Response.json({ error: "not found" }, { status: 404, headers: { "access-control-allow-origin": "*" } });
  },
};
