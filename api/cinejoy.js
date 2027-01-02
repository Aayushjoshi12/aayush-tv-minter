// api/cinejoy.js — CineJoy servers (Light/Nebula/Solara/Polaris)
// sealed resolve + HLS proxy (31 Dec 2026, spec: cinejoy-servers
// findings.md).
//
// GET /api/cinejoy?server=Light&tmdb=155
// GET /api/cinejoy?server=Nebula&tmdb=224377&season=1&episode=1
//   -> { ok, server, type, playlist, captions: [{url, language, label, type}], skip }
//   Resolve is sealed: fetch+cache crush.wasm, seal_request,
//   POST /g (text/plain), AES-GCM decrypt (AAD "lumen-gate-v2").
//   HTTP 404 from /g -> reload wasm (key rotation), retry once.
//   Envelope 404 (title not on that server) ->
//   { ok:false, error:"not-found" } with HTTP 200, so an FCFS
//   race leg can just check ok. Any other resolve failure is
//   also HTTP 200 { ok:false, error:<code> } — in particular
//   Cloudflare Workers may refuse runtime WASM compilation of
//   fetched bytes; then this leg returns ok:false and the Azure
//   (Node) leg carries CineJoy. Validation errors are HTTP 400.
//
// Light + Nebula playlist CDNs enforce an Origin allowlist
// (only https://cinejoy.pk; Nebula also allows no Origin, but a
// browser always sends one), so their playlist + caption URLs
// are rewritten to the same-origin proxy below. Solara +
// Polaris are open-CORS and returned direct.
//
// GET /api/cinejoy?proxy=<urlencoded https URL>
//   Fetches with Origin https://cinejoy.pk, rewrites m3u8 URI
//   lines + URI="..." attributes back through this proxy, and
//   streams segments/captions with CORS *. Host allowlist only:
//   lightspeed.st (+ subdomains) and nebula.bright67.online —
//   caption URLs from resolve were observed on those same two
//   hosts. https only, no credentials, no private/IP hosts,
//   redirects re-validated against the allowlist. Nebula
//   disguises playlists/segments as .jpg + image/jpeg, so
//   playlists are sniffed by "#EXTM3U" body prefix, never by
//   extension or Content-Type, and segment Content-Type is
//   sniffed from magic bytes (fMP4/TS/WebVTT) when disguised.
//
// No-store everywhere: playlist tokens are per-resolve.

const API_BASE = "https://api2.wing.st";
const WASM_URL = API_BASE + "/crush.wasm";
const GATE_URL = API_BASE + "/g";
const ORIGIN = "https://cinejoy.pk";
const UA = "Mozilla/5.0 (compatible; AayushTV-Cinejoy/1.0)";
const SERVERS = { light: "Light", nebula: "Nebula", solara: "Solara", polaris: "Polaris" };
const PROXY_SERVERS = new Set(["Light", "Nebula"]);
const MAX_PLAYLIST_BYTES = 16 * 1024 * 1024;

function cors(res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, HEAD, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "*");
  res.setHeader("Access-Control-Expose-Headers", "Content-Length, Content-Range, Accept-Ranges");
}
function json(res, status, obj) {
  cors(res);
  res.setHeader("Cache-Control", "no-store");
  res.statusCode = status;
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.end(JSON.stringify(obj));
}
// Timeout covers time-to-headers only; the body may stream after.
async function fetchT(url, opts, ms) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), ms || 15000);
  try {
    return await fetch(url, { ...(opts || {}), signal: ctrl.signal });
  } finally { clearTimeout(t); }
}

// ---- sealed resolve ----
let wasmPromise = null;
let wasmBlockedUntil = 0; // runtime-compile block (Workers): fail fast
function getWasm(forceReload) {
  if (!forceReload && Date.now() < wasmBlockedUntil)
    return Promise.reject(new Error("wasm compile blocked on this host"));
  if (forceReload || !wasmPromise) {
    const url = forceReload ? WASM_URL + "?t=" + Date.now() : WASM_URL;
    wasmPromise = (async () => {
      const r = await fetchT(url, { headers: { "User-Agent": UA } }, 10000);
      if (!r.ok) throw new Error("wasm fetch " + r.status);
      const bytes = await r.arrayBuffer();
      // Workers may reject compiling fetched WASM at runtime;
      // that throw is caught by the handler -> { ok:false }.
      const { instance } = await WebAssembly.instantiate(bytes, {});
      return instance.exports;
    })();
    // Never cache a failure: next request retries the fetch.
    // Except a compile block, which will not heal in-process:
    // remember it for 10 min so the Worker leg fails fast with
    // ok:false instead of refetching the wasm per request.
    wasmPromise.catch((e) => {
      wasmPromise = null;
      if (/webassembly|wasm|compile/i.test(String((e && e.message) || e)))
        wasmBlockedUntil = Date.now() + 10 * 60 * 1000;
    });
  }
  return wasmPromise;
}

function seal(ex, path, payload) {
  const plain = new TextEncoder().encode(JSON.stringify({ path, payload }));
  const rand = crypto.getRandomValues(new Uint8Array(44));
  const outCap = plain.length + 512;
  const pPtr = ex.alloc(plain.length);
  const rPtr = ex.alloc(44);
  const oPtr = ex.alloc(outCap);
  if (!pPtr || !rPtr || !oPtr) throw new Error("wasm alloc failed");
  try {
    let mem = new Uint8Array(ex.memory.buffer);
    mem.set(plain, pPtr);
    mem.set(rand, rPtr);
    const ret = ex.seal_request(pPtr, plain.length, rPtr, 44, oPtr, outCap);
    if (!(ret > 98 && ret <= outCap)) throw new Error("seal_request failed");
    mem = new Uint8Array(ex.memory.buffer); // memory may have grown
    const out = mem.slice(oPtr, oPtr + ret);
    return {
      responseKey: out.slice(0, 32),
      keyId: out[32],
      ephemeralPublic: out.slice(33, 98),
      body: out.slice(98),
    };
  } finally {
    try { ex.dealloc(pPtr, plain.length); } catch {}
    try { ex.dealloc(rPtr, 44); } catch {}
    try { ex.dealloc(oPtr, outCap); } catch {}
  }
}

async function resolveOnce(server, payload, forceReload) {
  const ex = await getWasm(forceReload);
  const path = "/" + server + "/" + (payload.season ? "series" : "movie");
  const sealed = seal(ex, path, payload);
  const r = await fetchT(GATE_URL, {
    method: "POST",
    headers: { "Content-Type": "text/plain;charset=UTF-8", "User-Agent": UA },
    body: sealed.body,
  }, 15000);
  if (r.status === 404) {
    const e = new Error("gate 404");
    e.code = "gate-404";
    throw e;
  }
  if (!r.ok) throw new Error("gate " + r.status);
  const resp = new Uint8Array(await r.arrayBuffer());
  if (resp.length <= 12) throw new Error("gate short response");
  const aadHead = new TextEncoder().encode("lumen-gate-v2");
  const aad = new Uint8Array(aadHead.length + 3 + sealed.ephemeralPublic.length);
  aad.set(aadHead, 0);
  aad[aadHead.length] = 0x00;
  aad[aadHead.length + 1] = 0x02;
  aad[aadHead.length + 2] = sealed.keyId;
  aad.set(sealed.ephemeralPublic, aadHead.length + 3);
  const key = await crypto.subtle.importKey("raw", sealed.responseKey, "AES-GCM", false, ["decrypt"]);
  const pt = await crypto.subtle.decrypt(
    { name: "AES-GCM", iv: resp.slice(0, 12), additionalData: aad }, key, resp.slice(12));
  return JSON.parse(new TextDecoder().decode(pt));
}

// One retry: 404 -> reload wasm first (key rotation, as the
// site client does); transient network failure -> plain retry.
async function resolveEnvelope(server, payload) {
  try {
    return await resolveOnce(server, payload, false);
  } catch (e) {
    if (e && e.code === "gate-404") return resolveOnce(server, payload, true);
    if (e instanceof TypeError) return resolveOnce(server, payload, false);
    throw e;
  }
}

function streamOf(env) {
  const data = (env && env.data) || {};
  if (Array.isArray(data.stream) && data.stream[0]) return data.stream[0];
  if (data.qualities && typeof data.qualities === "object") {
    const heights = Object.keys(data.qualities).filter((k) => /^\d+$/.test(k))
      .sort((a, b) => Number(b) - Number(a));
    for (const h of heights) {
      const q = data.qualities[h];
      const url = typeof q === "string" ? q : q && q.url;
      if (url) return { type: "file", playlist: url, captions: data.captions || [] };
    }
  }
  return null;
}

function proxyUrl(absUrl) {
  return "/api/cinejoy?proxy=" + encodeURIComponent(absUrl);
}


// Normalise whatever skip/chapter metadata the stream carries
// (intro-skip / chapters shapes vary per server) into the site's
// {intro:{start_sec,end_sec}, outro:{start_sec,end_sec}} form.
function num(v) { const n = Number(v); return Number.isFinite(n) && n >= 0 ? n : null; }
function segOf(o) {
  if (!o || typeof o !== "object") return null;
  const start = num(o.start_sec ?? o.start ?? o.from ?? o.begin);
  const end = num(o.end_sec ?? o.end ?? o.to ?? o.finish);
  if (start == null || end == null || end <= start) return null;
  return { start_sec: start, end_sec: end };
}
function skipOf(stream, data) {
  const srcs = [stream, data].filter((x) => x && typeof x === "object");
  let intro = null, outro = null;
  for (const src of srcs) {
    intro = intro || segOf(src["intro-skip"]) || segOf(src.introSkip) || segOf(src.intro) || segOf(src.skip_intro);
    outro = outro || segOf(src["outro-skip"]) || segOf(src.outroSkip) || segOf(src.outro) || segOf(src.credits) || segOf(src.skip_outro);
    const chapters = Array.isArray(src.chapters) ? src.chapters : [];
    for (const ch of chapters) {
      const title = String((ch && (ch.title || ch.name || ch.type)) || "").toLowerCase();
      if (!intro && /intro|opening/.test(title)) intro = segOf(ch);
      if (!outro && /outro|ending|credits/.test(title)) outro = segOf(ch);
    }
  }
  return intro || outro ? { intro, outro } : null;
}
async function handleResolve(req, res) {
  const q = req.query || {};
  const server = SERVERS[String(q.server || "").trim().toLowerCase()];
  if (!server)
    return json(res, 400, { ok: false, error: "server must be Light, Nebula, Solara or Polaris" });
  const tmdb = String(q.tmdb || "").trim();
  if (!/^\d{1,10}$/.test(tmdb) || Number(tmdb) <= 0)
    return json(res, 400, { ok: false, error: "tmdb must be a positive number" });
  const hasSeason = q.season != null && String(q.season).trim() !== "";
  const hasEpisode = q.episode != null && String(q.episode).trim() !== "";
  if (hasSeason !== hasEpisode)
    return json(res, 400, { ok: false, error: "season and episode must be given together" });
  const payload = { tmdb: String(Number(tmdb)) };
  if (hasSeason) {
    const season = String(q.season).trim(), episode = String(q.episode).trim();
    if (!/^\d{1,3}$/.test(season) || !/^\d{1,5}$/.test(episode))
      return json(res, 400, { ok: false, error: "season/episode must be numbers" });
    payload.season = String(Number(season));
    payload.episode = String(Number(episode));
  }
  try {
    let env = await resolveEnvelope(server, payload);
    if (env && env.status === 404)
      return json(res, 200, { ok: false, server, error: "not-found" });
    let stream = streamOf(env);
    // Embed hop (in the site code, not seen in samples): a
    // non-URL playlist is an embed id; re-resolve with it once.
    if (stream && stream.playlist && !/^https?:\/\//i.test(String(stream.playlist))) {
      env = await resolveEnvelope(server, { ...payload, embed: String(stream.playlist) });
      if (env && env.status === 404)
        return json(res, 200, { ok: false, server, error: "not-found" });
      stream = streamOf(env);
    }
    if (!stream || !/^https?:\/\//i.test(String(stream.playlist || "")))
      return json(res, 200, { ok: false, server, error: "no-stream" });
    const viaProxy = PROXY_SERVERS.has(server);
    const captions = (Array.isArray(stream.captions) ? stream.captions : [])
      .filter((c) => c && /^https?:\/\//i.test(String(c.url || "")))
      .map((c) => ({
        url: viaProxy ? proxyUrl(String(c.url)) : String(c.url),
        language: String(c.language || c.lang || ""),
        label: String(c.label || c.name || ""),
        type: /caption/i.test(String(c.type || "")) ? "captions" : "subtitles",
      }));
    // Internal lanes: every stream entry the envelope carries
    // (samples carry one; picker honestly shows one then).
    const allStreams = (env && env.data && Array.isArray(env.data.stream)) ? env.data.stream : [stream];
    const lanes = allStreams.filter((st) => st && /^https?:\/\//i.test(String(st.playlist || "")))
      .map((st, i) => ({
        id: "lane-" + (i + 1),
        label: "Server · " + (i + 1),
        playlist: viaProxy ? proxyUrl(String(st.playlist)) : String(st.playlist),
        qualities: [], audios: [],
        captions: (Array.isArray(st.captions) ? st.captions : []).filter((c) => c && /^https?:\/\//i.test(String(c.url || "")))
          .map((c) => ({ url: viaProxy ? proxyUrl(String(c.url)) : String(c.url),
            language: String(c.language || c.lang || ""), label: String(c.label || c.name || ""),
            type: /caption/i.test(String(c.type || "")) ? "captions" : "subtitles" })),
      }));
    return json(res, 200, {
      ok: true,
      server,
      type: String(stream.type || "hls"),
      playlist: viaProxy ? proxyUrl(String(stream.playlist)) : String(stream.playlist),
      captions,
      lanes: lanes.length ? lanes : null,
      skip: skipOf(stream, env && env.data),
    });
  } catch (e) {
    const msg = String((e && e.message) || e);
    const wasmBlocked = /webassembly|wasm|compile/i.test(msg);
    return json(res, 200, {
      ok: false, server,
      error: wasmBlocked ? "wasm-unavailable" : "resolve-failed",
    });
  }
}

// ---- HLS proxy (Light/Nebula) ----
function isPrivateHost(hostname) {
  const h = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (h === "localhost" || h.endsWith(".local") || h.endsWith(".internal")) return true;
  const v4 = h.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (v4) {
    const [a, b] = [Number(v4[1]), Number(v4[2])];
    return a === 0 || a === 10 || a === 127 || a >= 224 ||
      (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127);
  }
  if (h.includes(":")) // IPv6 literal: only public unicast could pass, allowlist rejects anyway
    return h === "::1" || h === "::" || /^fe[89ab]/.test(h) || /^f[cd]/.test(h);
  return false;
}
function allowedProxyUrl(raw) {
  let u;
  try { u = new URL(raw); } catch { return null; }
  if (u.protocol !== "https:") return null;
  if (u.username || u.password) return null;
  if (u.port && u.port !== "443") return null;
  const h = u.hostname.toLowerCase();
  if (isPrivateHost(h)) return null;
  if (h === "lightspeed.st" || h.endsWith(".lightspeed.st")) return u;
  if (h === "nebula.bright67.online") return u;
  return null;
}
function rewritePlaylist(text, baseUrl) {
  const rewrite = (uri) => {
    let abs;
    try { abs = new URL(uri, baseUrl).href; } catch { return uri; }
    // Only allowlisted hosts go through the proxy; anything
    // else is left direct (open-CORS hosts still play, and the
    // proxy never becomes an open relay).
    return allowedProxyUrl(abs) ? proxyUrl(abs) : abs;
  };
  return text.split(/\r?\n/).map((line) => {
    const trimmed = line.trim();
    if (!trimmed) return line;
    if (trimmed.startsWith("#"))
      return line.replace(/URI="([^"]*)"/g, (m, u) => 'URI="' + rewrite(u) + '"')
                 .replace(/URI='([^']*)'/g, (m, u) => "URI='" + rewrite(u) + "'");
    return rewrite(trimmed);
  }).join("\n");
}
function sniffContentType(head, upstreamCt) {
  const text = new TextDecoder().decode(head.slice(0, 16)).replace(/^\uFEFF/, "");
  if (text.startsWith("WEBVTT")) return "text/vtt; charset=utf-8";
  if (head.length >= 8) {
    const box = new TextDecoder().decode(head.slice(4, 8));
    if (["ftyp", "styp", "moov", "moof", "sidx"].includes(box)) return "video/mp4";
  }
  if (head[0] === 0x47) return "video/mp2t"; // TS sync byte
  return upstreamCt || "application/octet-stream";
}
function concatChunks(chunks) {
  const total = chunks.reduce((n, c) => n + c.length, 0);
  const out = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) { out.set(c, off); off += c.length; }
  return out;
}
async function writeChunk(res, chunk) {
  const ok = res.write(chunk);
  if (ok === false && typeof res.once === "function") {
    await Promise.race([
      new Promise((r) => res.once("drain", r)),
      new Promise((r) => res.once("close", r)),
    ]);
  }
}

async function handleProxy(req, res, raw) {
  const target = allowedProxyUrl(raw);
  if (!target)
    return json(res, 403, { ok: false, error: "proxy-host-not-allowed" });
  const headers = {
    "Origin": ORIGIN,
    "Referer": ORIGIN + "/",
    "User-Agent": UA,
    "Accept": "*/*",
    // Identity so Content-Length stays truthful while streaming
    // (fetch would otherwise transparently decode gzip).
    "Accept-Encoding": "identity",
  };
  if (req.headers && req.headers.range) headers["Range"] = req.headers.range;

  let url = target.href, upstream = null;
  for (let hop = 0; hop <= 3; hop++) {
    try {
      upstream = await fetchT(url, { headers, redirect: "manual" }, 20000);
    } catch {
      return json(res, 502, { ok: false, error: "proxy-upstream-unreachable" });
    }
    if ([301, 302, 303, 307, 308].includes(upstream.status)) {
      const loc = upstream.headers.get("location");
      try { if (upstream.body) await upstream.body.cancel(); } catch {}
      const next = loc && allowedProxyUrl(new URL(loc, url).href);
      if (!next) return json(res, 502, { ok: false, error: "proxy-redirect-not-allowed" });
      url = next.href;
      continue;
    }
    break;
  }
  if (!upstream || (upstream.status !== 200 && upstream.status !== 206)) {
    const status = upstream ? upstream.status : 502;
    try { if (upstream && upstream.body) await upstream.body.cancel(); } catch {}
    return json(res, status >= 400 && status < 600 ? status : 502,
      { ok: false, error: "proxy-upstream-" + status });
  }

  const headOnly = req.method === "HEAD";
  cors(res);
  res.setHeader("Cache-Control", "no-store");
  res.statusCode = upstream.status;
  if (!upstream.body) return res.end();

  const reader = upstream.body.getReader();
  const prefix = [];
  let prefixLen = 0, done = false;
  try {
    while (prefixLen < 16 && !done) {
      const r = await reader.read();
      if (r.done) { done = true; break; }
      if (r.value && r.value.length) { prefix.push(r.value); prefixLen += r.value.length; }
    }
  } catch {
    try { await reader.cancel(); } catch {}
    if (!res.headersSent) return json(res, 502, { ok: false, error: "proxy-upstream-unreachable" });
    return res.end();
  }
  const head = concatChunks(prefix);
  const headText = new TextDecoder().decode(head.slice(0, 16)).replace(/^\uFEFF/, "").trimStart();

  if (headText.startsWith("#EXTM3U")) {
    // Playlist (possibly disguised .jpg/image/jpeg): buffer,
    // rewrite every URI back through this proxy, send as m3u8.
    const chunks = [...prefix];
    let total = prefixLen;
    try {
      while (!done) {
        const r = await reader.read();
        if (r.done) break;
        total += r.value.length;
        if (total > MAX_PLAYLIST_BYTES) {
          try { await reader.cancel(); } catch {}
          return json(res, 502, { ok: false, error: "proxy-playlist-too-large" });
        }
        chunks.push(r.value);
      }
    } catch {
      return json(res, 502, { ok: false, error: "proxy-upstream-unreachable" });
    }
    const rewritten = rewritePlaylist(new TextDecoder().decode(concatChunks(chunks)), url);
    const bytes = new TextEncoder().encode(rewritten);
    res.setHeader("Content-Type", "application/vnd.apple.mpegurl");
    res.setHeader("Content-Length", String(bytes.length));
    return res.end(headOnly ? undefined : bytes);
  }

  // Segment / caption / init: stream through untouched.
  res.setHeader("Content-Type", sniffContentType(head, upstream.headers.get("content-type")));
  for (const h of ["content-length", "content-range", "accept-ranges"]) {
    const v = upstream.headers.get(h);
    if (v) res.setHeader(h, v);
  }
  if (headOnly) {
    try { await reader.cancel(); } catch {}
    return res.end();
  }
  try {
    for (const c of prefix) await writeChunk(res, c);
    while (!done) {
      const r = await reader.read();
      if (r.done) break;
      if (r.value && r.value.length) await writeChunk(res, r.value);
    }
  } catch {
    try { await reader.cancel(); } catch {}
  }
  return res.end();
}

module.exports = async function handler(req, res) {
  if (req.method === "OPTIONS") {
    cors(res);
    res.setHeader("Cache-Control", "no-store");
    res.statusCode = 204;
    return res.end();
  }
  if (req.method !== "GET" && req.method !== "HEAD")
    return json(res, 405, { ok: false, error: "method not allowed" });
  const q = req.query || {};
  if (q.proxy != null && String(q.proxy) !== "")
    return handleProxy(req, res, String(q.proxy));
  return handleResolve(req, res);
};
module.exports._test = { allowedProxyUrl, isPrivateHost, rewritePlaylist, sniffContentType, streamOf, skipOf };
