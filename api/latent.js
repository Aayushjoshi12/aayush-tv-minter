// api/latent.js — India's Got Latent episode resolver (general, not per-episode).
//
// The fan archive's player resolves each episode through a Cloudflare
// Worker that mints signed OK.ru MP4 links (144p-1080p). That worker
// only answers requests that present as the fan site itself (it 403s
// any other Origin/Referer — verified 20 Nov 2026), and the signed
// links it returns expire in ~5 days, so they cannot be pasted into a
// page. This endpoint mints fresh links server-side on every play, the
// same pattern as api/kick.js: the site's player gets a fresh signed
// URL and plays it natively in a <video> tag.
//
// The worker URL has rotated before (moivies -> uppcldirect, per the
// fan site's /config.json), so both are tried in order.
//
// GET /api/latent?id=<episode hex id>
//   -> { "streams": [{ "type": "1080p", "url": "..." }, ...], "best": { "type": "1080p", "url": "..." } }
// On failure: { "error": "..." } with 502.

const UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36";
const FAN_ORIGIN = "https://igl-8wky.freeforall.dev";
const FAN_REFERER = "https://igl-8wky.freeforall.dev/";
const WORKERS = [
  "https://okcdn.uppcldirect.workers.dev",
  "https://okcdn.moivies.workers.dev",
];
const TIMEOUT_MS = 4000;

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

async function fetchJson(url) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), TIMEOUT_MS);
  try {
    const r = await fetch(url, {
      headers: {
        "User-Agent": UA,
        Origin: FAN_ORIGIN,
        Referer: FAN_REFERER,
      },
      signal: ctrl.signal,
    });
    if (!r.ok) throw new Error("HTTP " + r.status);
    return await r.json();
  } finally {
    clearTimeout(t);
  }
}

function qualityOf(type) {
  const m = String(type || "").match(/(\d+)p/);
  return m ? parseInt(m[1], 10) : 0;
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

export default async function handler(req, res) {
  if (req.method === "OPTIONS") {
    cors(res);
    res.statusCode = 204;
    res.end();
    return;
  }
  // One mint per episode play: 60/min/IP, burst 30.
  if (rateLimited(req, 60, 30)) {
    res.setHeader("Retry-After", "60");
    json(res, 429, { error: "Too many requests" });
    return;
  }

  const id = req.query && req.query.id;
  if (!id || !/^[0-9a-f]{12,64}$/i.test(id)) {
    json(res, 400, { error: "missing or bad id" });
    return;
  }

  let data = null;
  let lastErr = "";
  for (const worker of WORKERS) {
    try {
      data = await fetchJson(worker + "/?id=" + encodeURIComponent(id));
      if (data && data.status === "success" && Array.isArray(data.streams) && data.streams.length) break;
      lastErr = (data && (data.error || data.message)) || "no streams";
      data = null;
    } catch (e) {
      lastErr = String((e && e.message) || e);
      data = null;
    }
  }
  if (!data) {
    json(res, 502, { error: "latent worker failed", detail: lastErr });
    return;
  }

  const streams = data.streams
    .filter((s) => s && s.url)
    .map((s) => ({ type: s.type || "", url: s.url }))
    .sort((a, b) => qualityOf(b.type) - qualityOf(a.type));
  if (!streams.length) {
    json(res, 502, { error: "no streams in worker reply" });
    return;
  }
  json(res, 200, { streams, best: streams[0] });
}
