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
import kuResult from "../../api/ku-result.js";
import cinejoy from "../../api/cinejoy.js";
import xpass from "../../api/xpass.js";
import lightserv from "../../api/lightserv.js";
import vidrift from "../../api/vidrift.js";
import { createEdgeCache, policyFor, staticPolicy, cdnCacheControl } from "./cache.js";

const BUILD = "sv205"; // deploy verification: /health + x-atv-build
const HANDLERS = {
  entertainment, latent, npltest, onexbet,
  "resolve-movie": resolveMovie, resolve, sources, stream,
  "ku-result": kuResult, cinejoy, xpass, lightserv, vidrift,
};
const unwrap = (h) => (typeof h === "function" ? h : h && h.default);

// CPU trim (25 Dec 2026, extended): workers.dev has no CDN cache
// in front, so repeat polls re-ran heavy handlers. cache.js is
// an ALLOWLIST edge cache (safe catalogue/list/search GETs only)
// with fresh + stale-while-revalidate + stale-if-error serving,
// single-flight background refresh and in-flight dedupe. Every
// signed/player/hls/mproxy/papi/resolve/video/stream/sub route
// is absent from the allowlist and bypasses cache AND dedupe,
// even if its handler sends s-maxage. Live list 60s fresh + 120s SWR,
// single match 12s, scoreboard 5s; empty/degraded payloads and
// oversize bodies are never stored. No UI/shape change.
let edgeCache = null;
function edge() {
  if (!edgeCache) edgeCache = createEdgeCache({ cache: caches.default });
  return edgeCache;
}
async function runCached(handler, request, url, ctx) {
  const policy = policyFor(url);
  if (!policy) return runHandler(handler, request, url, ctx);
  const served = await edge().serve({
    request, url, ctx, policy,
    produce: () => runHandler(handler, request, url, ctx),
  });
  // serve() returns null only for ineligible requests
  // (Range/Cookie/Authorization/non-GET/overlong URL).
  return served || runHandler(handler, request, url, ctx);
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
      const body = JSON.stringify(obj);
      // Explicit length: truncated mid-string JSON must be
      // detectable/retryable, never silently accepted.
      outHeaders.set("content-length", String(new TextEncoder().encode(body).length));
      finish(new Response(body, { status: statusCode, headers: outHeaders }));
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
      const wp = w.write(bytes).catch(() => {});
      ctx.waitUntil(wp);
      return wp;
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
    const resp = await route(request, url, ctx);
    // Workers Cache gate (see cache.js cdnCacheControl): stamp
    // every response, streaming bodies pass through untouched.
    const headers = new Headers(resp.headers);
    headers.set("cloudflare-cdn-cache-control", cdnCacheControl(url, resp));
    headers.set("x-atv-build", BUILD);
    const body = resp.status === 204 || resp.status === 304 ? null : resp.body;
    return new Response(body, { status: resp.status, statusText: resp.statusText, headers });
  },
};

async function route(request, url, ctx) {
    // Cheap early returns: no handler run for preflight, favicon,
    // unsupported methods or health HEAD. Preflight answers are
    // cacheable by the browser for a day (all handlers are
    // Access-Control-Allow-Origin: * already).
    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: {
        "access-control-allow-origin": "*",
        "access-control-allow-methods": "GET, POST, OPTIONS",
        "access-control-allow-headers": "*",
        "access-control-max-age": "86400",
      }});
    }
    if (url.pathname === "/favicon.ico") {
      return new Response(null, { status: 204, headers: {
        "cache-control": "public, max-age=86400",
      }});
    }
    if (!["GET", "HEAD", "POST"].includes(request.method)) {
      return Response.json({ error: "method not allowed" },
        { status: 405, headers: { "access-control-allow-origin": "*", "cache-control": "no-store" } });
    }
    if (STATIC[url.pathname]) {
      // Same SWR/dedupe layer as the API: normalised key (query
      // cache-busters no longer split the entry), one raw fetch
      // per refresh window per colo, stale served while the
      // background refresh runs.
      const produce = async () => {
        const up = await fetch(RAW + url.pathname);
        return new Response(up.body, { status: up.status, headers: {
          "content-type": "application/json; charset=utf-8",
          "cache-control": STATIC[url.pathname],
          "access-control-allow-origin": "*",
        }});
      };
      const served = await edge().serve({
        request, url, ctx, policy: staticPolicy(url.pathname), produce,
      });
      return served || produce();
    }
    const m = url.pathname.match(/^\/api\/([a-z-]+)\/?$/);
    if (m && HANDLERS[m[1]]) return runCached(unwrap(HANDLERS[m[1]]), request, url, ctx);
    if (url.pathname === "/" || url.pathname === "/health")
      return Response.json({ ok: true, service: "aayush-tv-minter", host: "cloudflare-workers", build: BUILD },
        { headers: { "access-control-allow-origin": "*", "cache-control": "no-store" } });
    return Response.json({ error: "not found" },
      { status: 404, headers: { "access-control-allow-origin": "*", "cache-control": "public, max-age=60" } });
}
