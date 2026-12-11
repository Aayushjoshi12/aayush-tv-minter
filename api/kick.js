// api/kick.js — Kick (Amazon IVS) master -> variant resolver.
//
// The Kick API gives a master playlist URL (an Amazon IVS .m3u8).
// That master does NOT send Access-Control-Allow-Origin, so a
// browser on another site cannot read it (hls.js hangs on
// buffering). But the variant playlists inside it, and the .ts
// segments, DO send Access-Control-Allow-Origin: *.
//
// This endpoint fetches the master server-side, picks the best
// variant playlist, and returns its address. The site's player
// (hls.js) then loads that variant directly — variant + segments
// both allow this site, so it plays natively.
//
// GET /api/kick?url=<encoded IVS master .m3u8 URL>
//   -> { "variant": "https://....playlist.live-video.net/...",
//        "variants": [{url, bandwidth, resolution}, ...] }
//
// SSRF guard (6 Dec 2026): the site passes Kick's playback_url,
// which is an Amazon IVS master on *.live-video.net — NOT a
// kick.com URL — so the allowlist is kick.com + *.live-video.net,
// https only, .m3u8 path only, redirects re-validated per hop.
// The old &debug=1 mode echoed the fetched body (an SSRF read
// oracle); it is removed — debug=1 now behaves like a normal call.

const UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36";
const TIMEOUT_MS = 15000;

function cors(res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "*");
}

function json(res, status, obj) {
  cors(res);
  // Signed stream URLs / live playback URLs: never cached.
  res.setHeader("Cache-Control", "no-store");
  res.statusCode = status;
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.end(JSON.stringify(obj));
}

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

// Only Kick itself and Amazon IVS (Kick's playback CDN) may be
// fetched; the master must be an https .m3u8.
function kickHostOk(u) {
  const h = u.hostname.toLowerCase();
  return (
    u.protocol === "https:" &&
    (h === "kick.com" || h.endsWith(".kick.com") || h.endsWith(".live-video.net")) &&
    /\.m3u8$/i.test(u.pathname)
  );
}

async function fetchText(url, ms) {
  // Deadline covers the body too and the playlist is size-capped
  // (a master playlist is a few KB; 512KB is generous). The old
  // header-only timeout let a slow-drip body hang 16-46s.
  const r = await fetchGuarded(
    url,
    { headers: { "User-Agent": UA } },
    ms || TIMEOUT_MS,
    512 * 1024,
    kickHostOk
  );
  if (!r.ok) throw new Error("HTTP " + r.status);
  return r.text();
}

// Parse a master playlist: return [{ bandwidth, resolution, url }, ...].
// resolution is like "1920x1080" when the master lists it.
function parseVariants(text, base) {
  const lines = text.split(/\r?\n/);
  const out = [];
  for (let i = 0; i < lines.length; i++) {
    const t = lines[i].trim();
    if (!t.startsWith("#EXT-X-STREAM-INF")) continue;
    const bw = parseInt((t.match(/BANDWIDTH=(\d+)/) || [])[1] || "0", 10);
    const res = (t.match(/RESOLUTION=(\d+x\d+)/) || [])[1] || "";
    const next = (lines[i + 1] || "").trim();
    if (!next || next.startsWith("#")) continue;
    const url = /^https?:\/\//i.test(next)
      ? next
      : new URL(next, base).toString();
    out.push({ bandwidth: bw, resolution: res, url });
  }
  return out;
}

export default async function handler(req, res) {
  if (req.method === "OPTIONS") {
    cors(res);
    res.statusCode = 204;
    res.end();
    return;
  }

  // Legit use is one call per Kick play; 60/min/IP is far above it.
  if (rateLimited(req, 60, 20)) {
    res.setHeader("Retry-After", "60");
    json(res, 429, { error: "Too many requests" });
    return;
  }

  const master = req.query && req.query.url;
  const masterUrl = master ? parsePublicUrl(master, true) : null;
  if (!masterUrl || !kickHostOk(masterUrl)) {
    json(res, 400, { error: "missing or bad url" });
    return;
  }

  let masterText;
  try {
    masterText = await fetchText(master);
  } catch (e) {
    json(res, 502, { error: "master fetch failed", detail: String((e && e.message) || e) });
    return;
  }

  // Variant URLs come from the fetched playlist: only hand back
  // public https ones, never a private/loopback target.
  const variants = parseVariants(masterText, master).filter((v) =>
    parsePublicUrl(v.url, true)
  );
  if (!variants.length) {
    json(res, 502, { error: "no variants in master" });
    return;
  }

  // Best (highest-bandwidth) variant.
  variants.sort((a, b) => b.bandwidth - a.bandwidth);
  const best = variants[0];
  // The full list (best first) so the site can offer a quality
  // menu — the player itself only gets one variant at a time.
  const list = variants.map((v) => ({
    url: v.url,
    bandwidth: v.bandwidth,
    resolution: v.resolution,
  }));
  json(res, 200, { variant: best.url, variants: list });
}
