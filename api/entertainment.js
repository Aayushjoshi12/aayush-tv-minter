// api/entertainment.js — TV Serials episode resolver (Freezod chain).
//
// Desi Tashan episode pages embed a Freezod player. The playable video is
// reached through a short server-side chain (verified end-to-end 24 Nov 2026):
//   1. Episode page (desitashan.su) -> getlink.php URL, carrying tokens
//      v (Part 1), part2, part3, ... partN. Most episodes have 3 parts,
//      but long ones have more (Bigg Boss 20: 7 parts, KBC 17: 5 —
//      verified 25 Nov 2026). The resolver reads every partN param
//      instead of assuming 3, and returns the full parts list.
//   2. GET getlink.php with Referer: <episode URL> -> hidden `ve` token.
//      (getlink.php 403s without a desitashan.su Referer, so a direct
//      iframe embed from aayushlife.live cannot work.)
//   3. POST ve to https://go.freezod.com/published (Accept: application/json)
//      -> { target: <freezod.com article URL>, ve: <ve2> }.
//      (No further POST needed — media_meta works with just v + article URL.)
//   4. GET https://freezod.com/hls/media_meta.php?v=<part token>
//      &embed_url=<article URL>&type=player, Referer: <article URL>
//      -> { source: { file: "play.php?v=...&exp=...&sig=...", mimeType:
//      "video/mp4", title: "Part N <Show> <date>" },
//      tracks: [{ file: "subtitle.php?v=...&exp=...&sig=...", label:
//      "English", kind: "captions", srclang: "en" }] }.
//      The embed_url MUST be the article URL from step 3 — any other
//      embed_url (desitashan episode URL included) returns 403.
//   5. play.php 302-redirects to a Yandex Disk MP4 (mds.storage.yandex.net).
//      That host 403s ("Invalid Referer") on ANY Referer and serves the
//      video (206, ftypisom) only when NO Referer is sent. BUT the browser
//      cannot follow that redirect safely: play.php's 302 response carries
//      `Referrer-Policy: strict-origin-when-cross-origin` (Cloudflare),
//      which OVERRIDES the <video>'s referrerpolicy="no-referrer" for the
//      redirected request, so the browser sends `Referer: freezod.com` to
//      Yandex and gets 403 ("Unable to play media.", verified 24 Nov 2026).
//      FIX (24 Nov 2026): the resolver follows the play.php redirect
//      ITSELF (server-side, redirect:manual) and hands the browser the
//      final Yandex URL directly. The <video> then loads Yandex with
//      referrerpolicy="no-referrer" -> no Referer -> 206 -> plays.
//      (Yandex Disk signed links are shareable, not IP-bound — a URL
//      minted by one IP plays from another; verified by tap-test.)
//      The signed play URL expires in ~1h, the subtitle URL in ~24h, so
//      the page resolves fresh at click time and never caches URLs.
//
// GET /api/entertainment?url=<episode URL>&part=<n> (n = any part the source offers)
//   -> { "title": "...", "video": "https://mds.storage.yandex.net/...mp4...",
//        "playUrl": "https://freezod.com/hls/play.php?...",
//        "subtitles": [{ "label": "English", "url": "https://freezod.com/hls/subtitle.php?..." }],
//        "parts": [1,2,3], "part": 1 }   // parts = full list the source offers
//   Fallback (30 Nov 2026): Desi Tashan episode pages are now behind a
//   Cloudflare Turnstile gate, so step 1 fails with "no getlink.php" and
//   the resolver falls back to SerialHub/Bunny (see resolveViaSerialHub)
//   first, then YoDesi/MegaPlays (see resolveViaYoDesi), then
//   Vkspeed via desiserials.watch (see resolveViaVkspeed, 360p only):
//   same episode, direct video, response carries "source":
//   "serialhub", "yodesi" or "vkspeed", "quality": "720p" or "360p".
// GET /api/entertainment?sub=<encoded subtitle.php URL>
//   -> the VTT body (text/vtt), proxied because subtitle.php sends no
//      CORS header and a cross-origin <track> would be blocked.
// GET /api/entertainment?show=<category slug, e.g. star-plus/anupama>&page=<n>
//   -> { "show": "<slug>", "page": 1, "episodes": [{ "title", "url", "guid",
//        "date", "poster", "episode" }], "hasMore": true }
//      (tries the site's own ajax_posts.php API first, falls back to
//      parsing the category page server-side; the page cannot fetch
//      either directly — no CORS header. 30 episodes per page.)
// On failure: { "error": "..." } with 502.

const UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36";
const TIMEOUT_MS = 8000; // per-fetch timeout (raised 25 Nov 2026 from 5000:
// desitashan/freezod occasionally take >5s from Vercel, aborting the
// whole resolve with "This operation was aborted" — intermittent
// playback failures. 8s leaves room for one slow step while the
// 5-step chain normally stays under Vercel Hobby's 10s limit.)
const FREEZOD = "https://freezod.com";
const PUBLISHED = "https://go.freezod.com/published";

function cors(res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "*");
}

function json(res, status, obj, headers) {
  cors(res);
  res.statusCode = status;
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.setHeader("Cache-Control", "no-store");
  if (headers) for (const k in headers) res.setHeader(k, headers[k]);
  res.end(JSON.stringify(obj));
}

// ?stream= is loaded in the site player iframe, so its errors must
// never be JSON (18 Dec 2026: older episode showed raw
// {"error":"Video unavailable"} + Chrome pretty-print checkbox).
// Serve a clean in-player unavailable page instead.
function streamErrorHtml(res) {
  cors(res);
  res.statusCode = 502;
  res.setHeader("Content-Type", "text/html; charset=utf-8");
  res.setHeader("Cache-Control", "no-store");
  res.end("<!doctype html><html><head><meta charset=\"utf-8\"><meta name=\"viewport\" content=\"width=device-width,initial-scale=1\"><title>Video unavailable</title></head><body style=\"margin:0;background:#000;color:#fff;font-family:system-ui,sans-serif;display:flex;align-items:center;justify-content:center;min-height:100vh;text-align:center\"><div style=\"padding:24px\"><div style=\"font-size:20px;font-weight:700;margin-bottom:8px\">Video unavailable</div><div style=\"opacity:.75\">This episode is not available on any source right now.<br>Try another episode.</div></div><script>try{parent.postMessage({type:\"serials:unavailable\"},\"*\");}catch(e){}</script></body></html>");
}

// --- HLS relay + player (18 Dec 2026, BB20 Ep73) ---
// MegaPlays quality decides the container: 360p/192p are MP4, but
// 480p/720p (Bigg Boss 20 17 Nov: only 480p offered) are HLS — the
// proxy ?t= URL serves an #EXTM3U manifest (421 TS segments, same
// host, ?t=..&n=N), no .m3u8 in the path. The old ?stream= MP4 pipe
// rejected the manifest text as "not ftyp" -> clean unavailable in
// Chrome while check/resolve said playable. Direct browser playback
// is impossible: the manifest/segment host 403s ANY request carrying
// an Origin header (verified 18 Dec: Origin -> 403 always; no Origin
// -> 200 from a second egress, any/no Referer, CORS *), and hls.js
// fetch always sends Origin cross-origin. It is NOT IP-bound.
// Fix: ?stream= serves a small hls.js player page whose manifest is
// relayed by ?hls= below (server fetch sends no Origin, segment URLs
// rewritten back through ?hls=). Strict host allowlist, https only,
// tokens never stored — they ride the click-time resolve only.
const HLS_HOSTS = /^(proxy|vod)\.megaplays\.se$|^vz-[a-z0-9-]+\.b-cdn\.net$|^[a-z0-9-]+\.cloud[a-z0-9-]+\.(xyz|pro)$|^[a-z0-9-]+\.dramiyos-cdn\.com$/;
// Direct-MP4 hosts that must never be handed to the browser:
// streamlock 403s without a www.gillitv.live Referer (a browser
// <video> cannot send that), googlevideo is IP-bound to the
// resolving egress, vkcdn5 likewise, Yandex 403s on any Referer.
// Those bytes go through the ?stream raw Range pipe / ?video proxy
// below, with the Referer injected server-side where required.
function needsProxyHost(host) {
  return /\.vkcdn5\.com$/.test(host) || host === "mds.storage.yandex.net" ||
    /\.streamlock\.net$/.test(host) || /\.googlevideo\.com$/.test(host);
}
function upstreamHeadersFor(url, range) {
  const h = { "User-Agent": UA };
  if (range) h.Range = range;
  try {
    const host = new URL(url).hostname;
    if (/\.streamlock\.net$/.test(host)) h.Referer = "https://www.gillitv.live/";
    if (/\.cloud[a-z0-9-]+\.(xyz|pro)$/.test(host) || /\.dramiyos-cdn\.com$/.test(host))
      h.Referer = "https://morencius.com/";
  } catch (_) {}
  return h;
}
function hlsAllowed(u) {
  try {
    const x = new URL(u);
    return x.protocol === "https:" && HLS_HOSTS.test(x.hostname);
  } catch (_) { return false; }
}
function rewriteManifest(text, baseUrl, prefix) {
  const wrap = (u) => {
    try {
      const abs = new URL(u, baseUrl).href;
      return hlsAllowed(abs) ? (prefix || "") + "?hls=" + encodeURIComponent(abs) : u;
    } catch (_) { return u; }
  };
  return text.split(/\r?\n/).map((line) => {
    const t = line.trim();
    if (!t) return line;
    if (t.startsWith("#")) {
      return line.replace(/URI="([^"]+)"/g, (m, u) => 'URI="' + wrap(u) + '"');
    }
    return wrap(t);
  }).join("\n");
}
// Parallel attempts, first success wins: from Vercel egress the
// MegaPlays proxy 502s far more often than from a home IP and a
// sequential retry round took 8-30s live (18 Dec); 4-wide rounds
// cut both latency and failure rate. Losers are cancelled.
async function fetchUpstreamParallel(url, headers) {
  // 18 Dec late: Ep73 started (0:02) then flipped unavailable —
  // a segment relay round exhausted and hls.js gave up. Wider
  // rounds + more of them, bounded by a ~24s budget so the
  // function (maxDuration 30) answers before Vercel kills it.
  const deadline = Date.now() + 20000;
  for (let round = 0; round < 6 && Date.now() < deadline; round++) {
    const attempts = [];
    for (let i = 0; i < 2; i++) {
      attempts.push((async () => {
        if (i) await new Promise((r) => setTimeout(r, i * 500));
        const ctrl = new AbortController();
        const t = setTimeout(() => ctrl.abort(), 6000);
        try {
          const up = await fetch(url, { headers, signal: ctrl.signal });
          if (up.status === 429 || up.status >= 500) {
            try { await up.body.cancel(); } catch (_) {}
            throw new Error("upstream " + up.status);
          }
          return up;
        } finally { clearTimeout(t); }
      })());
    }
    try {
      const winner = await Promise.any(attempts);
      for (const a of attempts) {
        a.then((up) => { if (up !== winner) { try { up.body.cancel(); } catch (_) {} } }, () => {});
      }
      return winner;
    } catch (_) {
      await new Promise((r) => setTimeout(r, 250 + round * 250));
    }
  }
  return null;
}
// Buffer a relayed segment/manifest fully before answering: a
// truncated upstream body piped with the original Content-Length
// is a fatal hls.js network error mid-playback. Buffering lets
// us detect truncation and retry the whole fetch instead.
async function fetchRelayBuffered(url, headers) {
  for (let att = 0; att < 3; att++) {
    const up = await fetchUpstreamParallel(url, headers);
    if (!up || (!up.ok && up.status !== 206) || !up.body) continue;
    try {
      const buf = Buffer.from(await up.arrayBuffer());
      const len = Number(up.headers.get("content-length") || 0);
      if (len && buf.length !== len) continue; // truncated: retry
      if (buf.length < 188) continue; // 1-byte/error bodies seen live
      const isM3u = buf.slice(0, 7).toString() === "#EXTM3U";
      if (!isM3u && buf[0] !== 0x47) continue; // TS sync byte
      if (!buf.length) continue;
      return { up, buf };
    } catch (_) { /* truncated/aborted body: retry */ }
  }
  return null;
}

// Autoplay (18 Dec 2026 late): Watch tap -> async resolve -> iframe
// load loses user activation, so unmuted autoplay is blocked and
// Mann Sundar sat paused at 0:00. Muted autoplay is always allowed:
// start muted+playing, then try to unmute (Watch tap activation /
// MEI often allows it); if unmute pauses, revert to muted playing.
// A visible "Tap for sound" button unmutes on interaction.
const AUTOPLAY_JS = "var snd=document.getElementById('snd');"
  + "function showSnd(){if(snd&&v.muted)snd.style.display='block';}"
  + "function hideSnd(){if(snd)snd.style.display='none';}"
  + "function play(){v.muted=true;var p=v.play();if(p&&p.catch)p.catch(function(){showSnd();});}"
  + "var unmuteTried=false;"
  + "v.addEventListener('playing',function(){if(unmuteTried)return;unmuteTried=true;"
  + "setTimeout(function(){try{v.muted=false;}catch(e){}"
  + "setTimeout(function(){if(v.paused&&!v.ended){v.muted=true;var p=v.play();if(p&&p.catch)p.catch(function(){});showSnd();}else hideSnd();},400);},600);});"
  + "if(snd)snd.addEventListener('click',function(){v.muted=false;hideSnd();var p=v.play();if(p&&p.catch)p.catch(function(){});});"
  + "document.addEventListener('pointerdown',function(){if(v.muted&&!v.paused){v.muted=false;hideSnd();}},{once:true});";
const SOUND_BTN = "<button id=\"snd\" style=\"display:none;position:fixed;right:12px;bottom:52px;z-index:5;background:rgba(0,0,0,.75);color:#fff;border:1px solid rgba(255,255,255,.4);border-radius:99px;padding:8px 14px;font:600 14px system-ui;cursor:pointer\">🔊 Tap for sound</button>";
function nativePlayerHtml(res, rawUrl, startAt, fallbackUrl) {
  cors(res); res.statusCode = 200;
  res.setHeader("Content-Type", "text/html; charset=utf-8");
  res.setHeader("Cache-Control", "no-store");
  const src = JSON.stringify(rawUrl);
  const fallbackJson = JSON.stringify(fallbackUrl || "");
  const startAtJson = JSON.stringify(Math.max(0, Number(startAt) || 0));
  res.end("<!doctype html><html><head><meta charset=\"utf-8\"><meta name=\"viewport\" content=\"width=device-width,initial-scale=1\"><title>Episode player</title></head>"
    + "<body style=\"margin:0;background:#000;color:#fff;font-family:system-ui,sans-serif\">"
    + "<video id=\"v\" controls autoplay muted playsinline preload=\"auto\" referrerpolicy=\"no-referrer\" style=\"width:100%;aspect-ratio:16/9;max-height:100vh;background:#000\"></video>"
    + SOUND_BTN
    + "<div id=\"msg\" style=\"display:none;padding:24px;text-align:center\"><div style=\"font-size:20px;font-weight:700;margin-bottom:8px\">Video unavailable</div><div style=\"opacity:.75\">This episode is not available on any source right now.<br>Try another episode.</div></div>"
    + "<script>(function(){var v=document.getElementById('v'),startAt=" + startAtJson + ",fallback=" + fallbackJson + ",started=false,retried=false;"
    + AUTOPLAY_JS
    + "var lastPost=0;v.addEventListener('timeupdate',function(){var now=Date.now();if(now-lastPost>2000){lastPost=now;try{parent.postMessage({type:'serials:time',t:v.currentTime},'*');}catch(e){}}});"
    + "v.addEventListener('playing',function(){started=true;try{parent.postMessage({type:'serials:playing',t:v.currentTime},'*');}catch(e){}});v.addEventListener('ended',function(){try{parent.postMessage({type:'serials:ended'},'*');}catch(e){}});"
    + "v.addEventListener('loadedmetadata',function(){if(startAt>1){try{v.currentTime=startAt;}catch(e){}}play();});"
    + "v.addEventListener('canplay',function(){if(v.paused)play();});"
    + "v.addEventListener('error',function(){if(started)return;if(fallback){var f=fallback;fallback='';v.src=f;v.load();play();return;}if(!retried){retried=true;setTimeout(function(){v.load();play();},800);return;}"
    + "v.style.display='none';hideSnd();document.getElementById('msg').style.display='block';try{parent.postMessage({type:'serials:unavailable'},'*');}catch(e){}});"
    + "v.src=" + src + ";v.load();play();})();</script></body></html>");
}
function embedPlayerHtml(res, embedUrl) {
  cors(res); res.statusCode = 200;
  res.setHeader("Content-Type", "text/html; charset=utf-8");
  res.setHeader("Cache-Control", "no-store");
  const src = JSON.stringify(embedUrl);
  res.end("<!doctype html><html><head><meta charset=\"utf-8\"><meta name=\"viewport\" content=\"width=device-width,initial-scale=1\"><title>Episode player</title></head>"
    + "<body style=\"margin:0;background:#000;color:#fff;font-family:system-ui,sans-serif\">"
    + "<iframe id=\"f\" allow=\"autoplay; fullscreen; encrypted-media; picture-in-picture\" allowfullscreen style=\"width:100%;height:100vh;aspect-ratio:16/9;border:0;background:#000;display:block\"></iframe>"
    + "<div id=\"hint\" style=\"position:fixed;left:0;right:0;bottom:6px;text-align:center;opacity:.85;font-size:14px;pointer-events:none;text-shadow:0 1px 4px #000\">Tap ▶ Play on the video to start.</div>"
    + "<script>document.getElementById('f').src=" + src + ";</script></body></html>");
}
function hlsPlayerHtml(res, manifestUrl, embeddedManifest, startAt, altUrl) {
  cors(res);
  res.statusCode = 200;
  res.setHeader("Content-Type", "text/html; charset=utf-8");
  res.setHeader("Cache-Control", "no-store");
  const src = JSON.stringify(manifestUrl);
  const embedded = embeddedManifest ? JSON.stringify(embeddedManifest) : "null";
  const startAtJson = JSON.stringify(Math.max(0, Number(startAt) || 0));
  const altJson = JSON.stringify(altUrl || "");
  // Reliability (18 Dec late, Ep73 0:02 -> unavailable): once
  // playback has started the player must NEVER flip to the
  // unavailable slate on a transient relay/upstream failure.
  // Fatal network errors retry startLoad with backoff for
  // minutes (counter resets on every loaded fragment / playing),
  // showing only a small Reconnecting note; the slate is solely
  // for never-started after ~5 min of retries.
  res.end("<!doctype html><html><head><meta charset=\"utf-8\"><meta name=\"viewport\" content=\"width=device-width,initial-scale=1\"><title>Episode player</title>"
    + "<script src=\"https://cdn.jsdelivr.net/npm/hls.js@1.5.13/dist/hls.min.js\"></script></head>"
    + "<body style=\"margin:0;background:#000;color:#fff;font-family:system-ui,sans-serif\">"
    + "<video id=\"v\" controls autoplay muted playsinline style=\"width:100%;aspect-ratio:16/9;max-height:100vh;background:#000\"></video>"
    + SOUND_BTN
    + "<div id=\"note\" style=\"display:none;padding:10px;text-align:center;opacity:.8;font-size:14px\">Reconnecting…</div>"
    + "<div id=\"msg\" style=\"display:none;padding:24px;text-align:center\"><div style=\"font-size:20px;font-weight:700;margin-bottom:8px\">Video unavailable</div><div style=\"opacity:.75\">This episode is not available on any source right now.<br>Try another episode.</div></div>"
    + "<script>(function(){var src=" + src + ",emb=" + embedded + ",startAt=" + startAtJson + ",altUrl=" + altJson + ",v=document.getElementById('v'),note=document.getElementById('note'),tries=0,mediaTries=0,started=false,dead=false,fragFails={},skips=0;"
    + "if(emb){try{src=URL.createObjectURL(new Blob([emb],{type:'application/vnd.apple.mpegurl'}));}catch(e){}}"
    + "function fail(){if(started||dead)return;dead=true;v.style.display='none';note.style.display='none';document.getElementById('msg').style.display='block';try{parent.postMessage({type:'serials:unavailable'},'*');}catch(e){}}"
    + "var lastPost=0;v.addEventListener('timeupdate',function(){var now=Date.now();if(now-lastPost>2000){lastPost=now;try{parent.postMessage({type:'serials:time',t:v.currentTime},'*');}catch(e){}}});"
    + "v.addEventListener('playing',function(){try{parent.postMessage({type:'serials:playing',t:v.currentTime},'*');}catch(e){}});v.addEventListener('ended',function(){try{parent.postMessage({type:'serials:ended'},'*');}catch(e){}});"
    + AUTOPLAY_JS
    + "v.addEventListener('loadedmetadata',function(){if(startAt>1){try{v.currentTime=startAt;}catch(e){}}});"
    + "function goAlt(){if(!altUrl||dead)return false;dead=true;location.replace(altUrl+(altUrl.indexOf('?')<0?'?':'&')+'t='+Math.floor(v.currentTime||startAt||0));return true;}"
    + "v.addEventListener('playing',function(){started=true;tries=0;mediaTries=0;note.style.display='none';});"
    + "v.addEventListener('timeupdate',function(){if(v.currentTime>0.5)started=true;});"
    + "if(v.canPlayType('application/vnd.apple.mpegurl')){var nt=0;v.src=src;v.addEventListener('loadedmetadata',play);"
    + "v.addEventListener('error',function(){if(nt>=60){fail();return;}nt++;note.style.display='block';var t=v.currentTime;setTimeout(function(){v.src=src;v.load();v.addEventListener('loadedmetadata',function once(){v.removeEventListener('loadedmetadata',once);try{v.currentTime=t;}catch(e){}play();});},Math.min(5000,500*nt));});}"
    + "else if(window.Hls&&Hls.isSupported()){var h=new Hls({maxBufferLength:45,maxMaxBufferLength:120,maxBufferSize:60*1000*1000,startFragPrefetch:true,manifestLoadingMaxRetry:8,levelLoadingMaxRetry:8,fragLoadingMaxRetry:6,fragLoadingRetryDelay:500,levelLoadingRetryDelay:1000,manifestLoadingRetryDelay:1000,fragLoadingMaxRetryTimeout:64000,manifestLoadingTimeOut:90000,levelLoadingTimeOut:90000,fragLoadingTimeOut:25000});h.loadSource(src);h.attachMedia(v);"
    + "h.on(Hls.Events.MANIFEST_PARSED,play);"
    + "h.on(Hls.Events.FRAG_LOADED,function(){tries=0;note.style.display='none';});"
    + "h.on(Hls.Events.ERROR,function(e,d){if(dead)return;"
    + "if(d.frag&&d.details&&/fragLoad/.test(d.details)){var sn=d.frag.sn;fragFails[sn]=(fragFails[sn]||0)+1;"
    + "if(fragFails[sn]>=2&&skips<20){skips++;var nt2=(d.frag.start||v.currentTime||0)+(d.frag.duration||10)+0.1;note.textContent='Reconnecting…';note.style.display='block';try{v.currentTime=nt2;}catch(x){}try{h.startLoad(nt2);}catch(x){}return;}}"
    + "if(!d.fatal)return;"
    + "if(d.type===Hls.ErrorTypes.NETWORK_ERROR){tries++;note.style.display='block';if(tries===5&&goAlt())return;if(tries>=60){if(goAlt())return;fail();return;}setTimeout(function(){try{h.startLoad();}catch(x){}},Math.min(3000,400*tries));}"
    + "else if(d.type===Hls.ErrorTypes.MEDIA_ERROR){mediaTries++;note.style.display='block';if(mediaTries===2){try{h.swapAudioCodec();}catch(x){}}if(mediaTries>10&&!started){fail();return;}try{h.recoverMediaError();}catch(x){}}"
    + "else if(!started&&tries>=60)fail();});"
    + "var lastT=-1,stalls=0;setInterval(function(){if(dead||v.paused||v.ended)return;"
    + "if(started&&v.readyState<3&&Math.abs(v.currentTime-lastT)<0.1){stalls++;note.style.display='block';if(stalls>=2){try{h.startLoad();}catch(x){}stalls=0;}}"
    + "else stalls=0;lastT=v.currentTime;},5000);}"
    + "else fail();})();</script></body></html>");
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

async function fetchText(url, headers, timeoutMs) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), timeoutMs || TIMEOUT_MS);
  try {
    const r = await fetch(url, { headers: { "User-Agent": UA, ...headers }, signal: ctrl.signal });
    if (!r.ok) throw new Error("HTTP " + r.status + " from " + url);
    return await r.text();
  } finally {
    clearTimeout(t);
  }
}

async function fetchJson(url, headers, timeoutMs) {
  return JSON.parse(await fetchText(url, headers, timeoutMs));
}

// Like fetchText, but an HTTP 404 returns null instead of throwing.
// A 404 is a clean "this show/episode is not carried here" — the
// definitive negative checkPlayable needs — while a timeout, 5xx or
// network error still throws and counts as inconclusive there.
// (1 Dec 2026: SerialHub 404s whole shows it doesn't carry, e.g.
// /apsara/; the old code treated that 404 as inconclusive, so
// checkPlayable returned "unknown" and the page kept episodes that
// no source can play.)
async function fetchTextOr404(url, headers, timeoutMs) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), timeoutMs || TIMEOUT_MS);
  try {
    const r = await fetch(url, { headers: { "User-Agent": UA, ...headers }, signal: ctrl.signal });
    if (r.status === 404) return null;
    if (!r.ok) throw new Error("HTTP " + r.status + " from " + url);
    return await r.text();
  } finally {
    clearTimeout(t);
  }
}

// Definitive vs inconclusive (15 Dec 2026): a 404 / clean page with
// no episode link is definitive absence; timeout, 5xx, 403 or any
// other fetch failure is inconclusive and must NEVER hide an episode.
function isDefinitiveMiss(e){ return /HTTP 404/.test(String(e && e.message || e)); }
function missError(msg, inconclusive){ const e=new Error(msg); e.inconclusive=!!inconclusive; return e; }

// Follow one redirect manually and return the Location URL (or the
// original URL if there is no redirect). Used for play.php -> Yandex:
// the browser must not follow that redirect itself (see step 5 note).
async function followRedirect(url, timeoutMs) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), timeoutMs || TIMEOUT_MS);
  try {
    const r = await fetch(url, {
      headers: { "User-Agent": UA },
      redirect: "manual",
      signal: ctrl.signal,
    });
    const loc = r.headers.get("location");
    if (r.status >= 300 && r.status < 400 && loc) return loc;
    if (r.ok) return url; // no redirect — return as-is
    throw new Error("HTTP " + r.status + " from " + url);
  } finally {
    clearTimeout(t);
  }
}

// Slug aliases + normalization (6 Dec 2026 audit; widened
// 1 Jan 2027 all-shows audit: 42/107 latest episodes unplayable,
// most because the listing slug is a spelling variant of the slug
// every fallback files the show under). Verified live that day:
// lakshmi-niwas / tum-se-tum-tak / vasudha / mahadev-and-sons /
// tu-hi-re-dil-mein / ganga-mai-ki-betiyan / dilon-ki-ram-leela /
// kaun-banega-crorepati-18 / koffee-with-karan-season-9 /
// mannat-2 episodes exist for the exact failing dates under the
// corrected slug, while the listing slug (lakshmi-niwas-01,
// tumsetumtak, vasuddha, mahadev-sons, tu-hi-re-dilmein,
// gangamaikibetiyan, dilo-ki-ramleela, ...-season-18 / -s18,
// mannat-harr-khushi-paane-ki) resolves nowhere. Original slug
// stays first, so shows that already resolve are unchanged;
// every leg still requires variant + exact ordinal date in the
// episode URL, so a variant can only match the same show/date.
// Capped at 5: sequential legs stop at the first hit, parallel
// legs try variants in rounds (see desiserialsPage/wpserials).
const SHOW_ALIASES = {
  "ganga-maiya-ki-betiyan": ["ganga-mayi-ki-betiyan", "ganga-mai-ki-betiyan"],
  "ganga-mai-ki-betiyan": ["ganga-mayi-ki-betiyan"],
  "gangamaikibetiyan": ["ganga-mayi-ki-betiyan", "ganga-mai-ki-betiyan"],
  "tumsetumtak": ["tum-se-tum-tak"],
  // Mannat Harr Khushi Paane Ki is filed as Mannat 2 (and plain
  // Mannat) on current sources; the long slug is stale Oct 2026.
  "mannat-harr-khushi-paane-ki": ["mannat-2", "mannat", "mannat-har-khushi-paane-ki"],
  "mannat-har-khushi-paane-ki": ["mannat-2", "mannat"],
  "mannat-khushi-paane-ki": ["mannat-2", "mannat"],
  "dilo-ki-ram-leela": ["dilon-ki-ram-leela"],
  "dilo-ki-ramleela": ["dilon-ki-ram-leela", "dilo-ki-ram-leela"],
  "roadies-rebirth": ["mtv-roadies-rebirth"],
  "ye-fitoor-tera": ["yeh-fitoor-tera"],
  "sa-re-ga-ma-pa": ["sa-re-ga-ma-pa-2026"],
};
function slugVariants(showSlug) {
  const base = String(showSlug || "").toLowerCase();
  const out = [], seen = new Set();
  const add = (s) => {
    if (s && !seen.has(s) && out.length < 5) { seen.add(s); out.push(s); }
  };
  add(base);
  for (const a of SHOW_ALIASES[base] || []) add(a);
  // Generic listing-slug noise, each also alias-expanded one level
  // (ganga-mai-ki-betiyan-01 -> ganga-mai-ki-betiyan -> ...-mayi-...).
  const gen = [];
  const pushGen = (s) => { if (s && s !== base && !gen.includes(s)) gen.push(s); };
  pushGen(base.replace(/-0\d$/, ""));              // lakshmi-niwas-01, kapil-show-01
  pushGen(base.replace(/-hd$/, ""));               // koffee-...-season-9-hd
  pushGen(base.replace(/-season-(\d+)$/, "-$1"));  // kbc-season-18 -> kbc-18
  pushGen(base.replace(/-s(\d+)$/, "-season-$1")); // koffee-s9 -> ...-season-9
  pushGen(base.replace(/-s(\d+)$/, "-$1"));        // kbc-s18 -> kbc-18
  if (/-sons$/.test(base) && !/-and-sons$/.test(base))
    pushGen(base.replace(/-sons$/, "-and-sons"));  // mahadev-sons
  pushGen(base.replace(/dilmein/g, "dil-mein"));   // tu-hi-re-dilmein
  pushGen(base.replace(/ramleela/g, "ram-leela"));
  // Doubled-letter collapse, one run at a time (vasuddha -> vasudha,
  // lakshmi-niwass -> lakshmi-niwas, tumm-se-tum-tak, betiyaan,
  // mannat-harr-... -> mannat-har-...). Last: genuine doubles
  // (bigg-boss, mannat) only cost extra 404 rounds on a miss.
  for (const m of base.matchAll(/([a-z])\1+/g))
    pushGen(base.slice(0, m.index) + m[1] + base.slice(m.index + m[0].length));
  for (const g of gen) {
    add(g);
    for (const a of SHOW_ALIASES[g] || []) add(a);
  }
  return out;
}
// Legs that strip "-season-N" before lookup lose the season the
// sources file under (koffee-with-karan-season-9, kbc-18): try the
// raw slug's variants first, then the stripped slug's.
function epSlugVariants(rawSlug) {
  const raw = String(rawSlug || "").toLowerCase();
  const stripped = raw.replace(/-season-\d+$/, "");
  return [...new Set([...slugVariants(raw), ...slugVariants(stripped)])].slice(0, 6);
}
const escRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

// --- YoDesi / MegaPlays fallback (30 Nov 2026) ---
// Desi Tashan put its episode pages behind a Cloudflare Turnstile gate
// (stream-access.js v=20261130-1): the static page no longer carries any
// getlink.php URL, so the Freezod chain above fails at step 1 with
// "no getlink.php on episode page" for every episode. YoDesi
// (yodesi.com.co) lists the same episodes (same shows, same dates) with
// NO gate, embedding MegaPlays iframes:
//   1. YoDesi episode page -> iframe(s)
//      https://hindi.megaplays.se/embed.php?slug=<slug>&part=<N>&ap=1
//      (one iframe per part; most episodes have 3).
//   2. Embed page (Referer: YoDesi episode URL) -> `var RT = "<token>"`.
//   3. GET https://proxy.megaplays.se/?action=qualities&rt=<RT>
//      with Referer: <embed URL> (no Referer -> {"error":"forbidden"})
//      -> { "status": "ok", "qualities": { "HD": "<token>" } }.
//      Usually ~0.6s but once took ~6s on a cold start, so this step
//      uses the full 8s timeout.
//      Only one quality is offered ("HD") and it is 1280x720 (verified
//      from the MP4 tkhd box, 30 Nov 2026) — there is no 1080p serial
//      source on this site (SerialHub/Bunny Stream is 720p too).
//   4. https://proxy.megaplays.se/?t=<token> 302-redirects to
//      https://vod.megaplays.se/?t=<token>, a direct MP4 (206, Range OK,
//      Access-Control-Allow-Origin: *, works with no Referer), so the
//      browser follows the redirect itself and the <video> plays it
//      directly. No subtitles on this source.
const YODESI = "https://yodesi.com.co";
const MEGAPLAYS_PROXY = "https://proxy.megaplays.se";

async function findYoDesiEpisode(showSlug, dateSlug) {
  let inconclusive = false;
  // The episode link must carry the show slug, not just the date:
  // category/search pages list other shows' episodes in sidebars, and
  // a date-only match could resolve to the wrong show (6 Dec audit).
  for (const variant of slugVariants(showSlug)) {
    const linkRe = new RegExp(
      'href="(/' + escRe(variant) + '[^"]*' + escRe(dateSlug) + '[^"]*)"'
    );
    // 1) Category page: /category/<show>/ lists the show's episodes.
    try {
      const html = await fetchText(YODESI + "/category/" + variant + "/", {}, 5000);
      const m = html.match(linkRe);
      if (m) return YODESI + m[1].replace(/&amp;/g, "&");
    } catch (e) { if (!isDefinitiveMiss(e)) inconclusive = true; }
    // 2) Search: /search/?s=<show> — newest episodes first.
    try {
      const q = encodeURIComponent(variant.replace(/-/g, " "));
      const html = await fetchText(YODESI + "/search/?s=" + q, {}, 5000);
      const m = html.match(linkRe);
      if (m) return YODESI + m[1].replace(/&amp;/g, "&");
    } catch (e) { if (!isDefinitiveMiss(e)) inconclusive = true; }
  }
  throw missError("YoDesi: episode not found", inconclusive);
}

async function resolveViaYoDesi(epUrl, part) {
  const m = epUrl.match(
    /\/([a-z0-9-]+)-(\d+(?:st|nd|rd|th)-[a-z]+-\d{4})-full-episode-([a-z0-9-]+)\//i
  );
  if (!m) throw new Error("YoDesi: cannot parse show/date from episode URL");
  const showSlug = m[1];
  const dateSlug = m[2].toLowerCase();
  const yoUrl = await findYoDesiEpisode(showSlug, dateSlug);
  const page = await fetchText(yoUrl, {}, 5000);
  const title = ((page.match(/<title>([^<]+)<\/title>/) || [])[1] || "")
    .replace(/\s*\|\s*Yo Desi\s*$/i, "").trim();
  const embeds = {};
  for (const em of page.matchAll(
    /hindi\.megaplays\.se\/embed\.php\?slug=([^"&]+)(?:&amp;|&)part=(\d+)(?:&amp;|&)ap=1/g
  )) {
    embeds[Number(em[2])] =
      "https://hindi.megaplays.se/embed.php?slug=" + em[1] +
      "&part=" + em[2] + "&ap=1";
  }
  const parts = Object.keys(embeds).map(Number).sort((a, b) => a - b);
  if (!parts.length) throw missError("YoDesi: no MegaPlays player on episode page", true);
  if (!embeds[part]) {
    const e = new Error("part " + part + " not available");
    e.parts = parts;
    throw e;
  }
  const embedUrl = embeds[part];
  const embPage = await fetchText(embedUrl, { Referer: yoUrl }, TIMEOUT_MS);
  const rt = (embPage.match(/var RT = "([^"]+)"/) || [])[1];
  if (!rt) throw missError("YoDesi: no RT token in embed page", true);
  const q = await fetchJson(
    MEGAPLAYS_PROXY + "/?action=qualities&rt=" + encodeURIComponent(rt),
    { Referer: embedUrl },
    TIMEOUT_MS
  );
  if (!q || q.status !== "ok" || !q.qualities) {
    throw missError("YoDesi: qualities endpoint refused", true);
  }
  const token = q.qualities.HD || Object.values(q.qualities)[0];
  if (!token) throw missError("YoDesi: no quality token from proxy", true);
  const video = MEGAPLAYS_PROXY + "/?t=" + encodeURIComponent(token);
  return {
    title,
    video,
    playUrl: video,
    subtitles: [],
    parts,
    part,
    source: "yodesi",
    quality: "720p",
  };
}

// --- SerialHub / Bunny Stream fallback (30 Nov 2026) ---
// SerialHub (serialhub.live) lists the same daily episodes with NO gate,
// embedding Bunny Stream (player.mediadelivery.net). The embed page
// exposes a direct HLS playlist on b-cdn.net:
//   https://vz-<pullzone>.b-cdn.net/<guid>/playlist.m3u8
// Verified 30 Nov 2026: master playlist (240p/360p/480p/720p), 720p
// segments are real TS, Access-Control-Allow-Origin: *, and the CDN
// requires a Referer header (any value — the browser sends its own
// page URL, balenshah.tech, which is accepted; no Referer -> 403).
// One video per episode (no parts), 720p max, no subtitles. It is the
// first fallback because Bunny is a plain CDN HLS (no token dance),
// while MegaPlays needs the RT/qualities exchange.
//   1. Show page https://serialhub.live/<show-slug>/ -> episode link
//      for this date (slug matches Desi Tashan's for most shows;
//      a 404 falls through to YoDesi).
//   2. Episode page -> player.mediadelivery.net/embed/<lib>/<guid>.
//   3. Embed page (Referer: episode URL) -> the playlist URL.
// Apne TV was checked the same day: it embeds the SAME MegaPlays
// player as YoDesi, so it adds no independent video source.
const SERIALHUB = "https://serialhub.live";

async function resolveViaSerialHub(epUrl, part) {
  if (part > 1) { const e = missError("SerialHub: single-video source, no part " + part, false); e.parts = [1]; throw e; }
  const m = epUrl.match(
    /\/([a-z0-9-]+)-(\d+(?:st|nd|rd|th)-[a-z]+-\d{4})-full-episode-([a-z0-9-]+)\//i
  );
  if (!m) throw new Error("SerialHub: cannot parse show/date from episode URL");
  const showSlug = m[1];
  // SerialHub dates carry no ordinal: "30-november-2026".
  const dateSlug = m[2].toLowerCase().replace(/^(\d+)(st|nd|rd|th)-/, "$1-");
  const escShow = showSlug.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const escDate = dateSlug.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const linkRe = new RegExp(
    'href="(https?://serialhub\\.live/' + escShow + '-episode-[^"]*' + escDate + '[^"]*)"'
  );
  let epPageUrl = null; let inconclusive = false;
  for (const variant of slugVariants(showSlug)) {
    const vRe = new RegExp(
      'href="(https?://serialhub\\.live/' + escRe(variant) + '-episode-[^"]*' + escRe(dateSlug) + '[^"]*)"'
    );
    try {
      const showHtml = await fetchText(SERIALHUB + "/" + variant + "/", {}, 5000);
      const lm = showHtml.match(vRe);
      if (lm) { epPageUrl = lm[1].replace(/&amp;/g, "&"); break; }
    } catch (e) { if (!isDefinitiveMiss(e)) inconclusive = true; }
  }
  if (!epPageUrl) throw missError("SerialHub: episode not found", inconclusive);
  const epHtml = await fetchText(epPageUrl, {}, 5000);
  const emb = epHtml.match(/player\.mediadelivery\.net\/embed\/(\d+)\/([a-f0-9-]+)/);
  if (!emb) throw missError("SerialHub: no Bunny player on episode page", true);
  const embedUrl =
    "https://player.mediadelivery.net/embed/" + emb[1] + "/" + emb[2];
  const embHtml = await fetchText(embedUrl, { Referer: epPageUrl }, 5000);
  const pl = embHtml.match(
    /https:\/\/vz-[a-z0-9-]+\.b-cdn\.net\/[a-f0-9-]+\/playlist\.m3u8/
  );
  if (!pl) throw missError("SerialHub: no playlist in embed page", true);
  const title = ((epHtml.match(/<title>([^<]+)<\/title>/) || [])[1] || "")
    .replace(/\s*\|\s*SerialHub\s*$/i, "").trim();
  // Single full-episode video: parts is [1] whatever part was asked.
  return {
    title,
    video: pl[0],
    playUrl: pl[0],
    subtitles: [],
    parts: [1],
    part: 1,
    source: "serialhub",
    quality: "720p",
  };
}

// --- Vkspeed fallback via desiserials.watch (30 Nov 2026) ---
// desiserials.watch lists the same daily episodes (WordPress search,
// no gate) and embeds Vkspeed (vkspeed.com) + UpBolt players. Vkspeed
// is the last fallback because it is only 360p (192p also offered),
// but it covers shows the 720p sources miss — e.g. Taarak Mehta Ka
// Ooltah Chashmah 30 Nov 2026, which SerialHub does not carry at all
// and YoDesi only lists up to 25 Nov. Verified 30 Nov 2026: the
// Vkspeed 360p MP4 is a direct file on vkcdn5.com (206, ftypisom,
// plays in a plain <video> — no CORS header needed for that).
//   1. Search https://desiserials.watch/?s=<show name> -> episode link
//      for this date (URL carries the ordinal date, same as Desi Tashan).
//   2. Episode page -> vkspeed.com/embed-<id>.html iframe.
//   3. Embed page -> Dean Edwards packed JW Player setup; unpack it
//      (standard base-36 token substitution) -> sources[] with direct
//      MP4 file URLs on vkcdn5.com; take the highest label (360p).
// Mann Sundar is on NONE of SerialHub, YoDesi or desiserials.watch
// (checked 30 Nov 2026) — if it appears on one later, this chain
// picks it up automatically. deewangiserial.com is another Vkspeed
// index, not yet wired (kept in reserve).
const DESISERIALS_WATCH = "https://desiserials.watch";

function unpackPackedJs(html) {
  const m = html.match(
    /eval\(function\(p,a,c,k,e,d\)\{[\s\S]*?\}\('([\s\S]*?)',(\d+),(\d+),'([\s\S]*?)'\)\)/
  );
  if (!m) return null;
  let p = m[1];
  const a = parseInt(m[2], 10);
  const c = parseInt(m[3], 10);
  const k = m[4].split("|");
  const enc = (n) =>
    (n < a ? "" : enc(Math.floor(n / a))) +
    ((n = n % a) > 35 ? String.fromCharCode(n + 29) : n.toString(36));
  for (let i = c - 1; i >= 0; i--) {
    if (k[i]) p = p.replace(new RegExp("\\b" + enc(i) + "\\b", "g"), k[i]);
  }
  return p;
}

async function vkspeedDirect(embedId) {
  const embedUrl = "https://vkspeed.com/embed-" + embedId + ".html";
  const embHtml = await fetchText(embedUrl, {}, 4000);
  const unpacked = unpackPackedJs(embHtml);
  if (!unpacked) throw missError("Vkspeed: unpack failed", true);
  const files = [...unpacked.matchAll(/file\s*:\s*"([^"]+)"\s*,\s*label\s*:\s*"([^"]+)"/g)]
    .map((x) => ({ file: x[1], label: x[2] }));
  if (!files.length) throw missError("Vkspeed: no video file in player setup", true);
  files.sort((a,b)=>(parseInt(b.label,10)||0)-(parseInt(a.label,10)||0));
  return files[0];
}
async function desiserialsPage(epUrl) {
  const m = epUrl.match(/\/([a-z0-9-]+)-(\d+(?:st|nd|rd|th)-[a-z]+-\d{4})-full-episode-([a-z0-9-]+)\//i);
  if (!m) throw new Error("cannot parse show/date from episode URL");
  const showSlug=m[1], dateSlug=m[2].toLowerCase();
  let inconclusive=false, epPageUrl=null;
  // Variants in rounds (original first): a playable show costs the
  // same 2 fetches as before; extra spellings only load on a miss.
  for (const variant of slugVariants(showSlug)) {
    const vRe=new RegExp('href="(https?://desiserials\\.watch/'+escRe(variant)+"-"+escRe(dateSlug)+'-full-episode-[^"#]*)"');
    const q=encodeURIComponent(variant.replace(/-/g," "));
    const jobs=[DESISERIALS_WATCH+"/category/"+variant+"/",DESISERIALS_WATCH+"/?s="+q]
      .map(u=>fetchText(u,{},4000).then(html=>{const lm=html.match(vRe); if(!lm) throw missError("absent",false); return lm[1].replace(/&amp;/g,"&");}).catch(e=>{if(!isDefinitiveMiss(e)&&!(e&&e.message==="absent"))inconclusive=true; throw e;}));
    try{ epPageUrl=await Promise.any(jobs); break; }catch(_){ /* next variant */ }
  }
  if (!epPageUrl) throw missError("episode not found",inconclusive);
  const epHtml=await fetchText(epPageUrl,{},4000);
  return {epPageUrl,epHtml};
}
async function resolveViaVkspeed(epUrl, part) {
  if (part > 1) { const e = missError("Vkspeed: single-video source, no part " + part, false); e.parts = [1]; throw e; }
  const { epHtml } = await desiserialsPage(epUrl);
  const emb = epHtml.match(/vkspeed\.com\/embed-([a-z0-9]+)\.html/i);
  if (!emb) throw missError("Vkspeed: no Vkspeed player on episode page", true);
  const best = await vkspeedDirect(emb[1]);
  const title = ((epHtml.match(/<title>([^<]+)<\/title>/) || [])[1] || "")
    .replace(/\s*\|\s*Desi Serials\s*$/i, "").trim();
  // Single full-episode video: parts is [1] whatever part was asked.
  return {
    title,
    video: best.file,
    playUrl: best.file,
    subtitles: [],
    parts: [1],
    part: 1,
    source: "vkspeed",
    quality: best.label || "360p",
  };
}

// --- ApneTV-network fallback: another Desi-Tashan-like source ---
// (18 Dec 2026, user: "find another like sedi tashan")
// apnetv.com.in, gogoserial.org.in and desitashan.com.in run the
// same catalogue platform as Desi Tashan (feed.xml, /category/<show>/,
// /search.php?s=, hex-guid episode URLs, updated same-evening) but
// with NO Turnstile gate and a MegaPlays player instead of Freezod.
// Verified live 18 Dec 2026: latest feed carries 18 Dec episodes;
// Mann Sundar 17 Dec and Anupama 18 Dec resolve to playable MP4
// (720p for Anupama, 360p for Mann Sundar — quality varies by show).
// Catalogue depth is recent weeks only, so this is redundancy for
// just-aired episodes YoDesi/SerialHub lag on, not an archive.
// Rev-eng: episode page -> hindi.megaplays.se/embed.php?slug=
// <show>-<ordinal-date>-full-episode&part=N (slug is predictable,
// incl. doubled-vowel variants like anupamaa) -> var RT -> proxy
// qualities -> direct MP4, same chain as YoDesi. Resolver tries the
// direct slug first (one fetch), then each host's category/search
// catalogue with strict show+date link match, hosts in failover
// order so one domain dying does not break the source.
const APNE_HOSTS = [
  "https://apnetv.com.in",
  "https://gogoserial.org.in",
  "https://desitashan.com.in",
  // 4th skin rev-eng'd 18 Dec 2026 (user: "do rev eng 4th one"):
  // desitv.com.in feed.xml = same 50 episodes/order/timestamps as
  // apnetv (titles reworded), same hex-guid URLs, same MegaPlays
  // player, no gate. Failover vs domain death only.
  "https://desitv.com.in",
  // Fresh skins health-checked 25 Dec 2026: same MegaPlays player,
  // 24 Dec episodes, no gate. Failover vs domain death.
  "https://gogoserial.cc",
  "https://yodesitv.org.in",
];
async function megaPlaysResolve(slug, part, referer, definitiveNoRt) {
  const embedUrl =
    "https://hindi.megaplays.se/embed.php?slug=" + slug +
    "&part=" + part + "&ap=1";
  const embPage = await fetchText(embedUrl, { Referer: referer }, 5000);
  const rt = (embPage.match(/var RT = "([^"]+)"/) || [])[1];
  if (!rt) throw missError("ApneTV: no RT token in embed page", !definitiveNoRt);
  const q = await fetchJson(
    MEGAPLAYS_PROXY + "/?action=qualities&rt=" + encodeURIComponent(rt),
    { Referer: embedUrl },
    TIMEOUT_MS
  );
  if (!q || q.status !== "ok" || !q.qualities) {
    throw missError("ApneTV: qualities endpoint refused", true);
  }
  const labels = Object.keys(q.qualities).sort(
    (a, b) => (parseInt(b, 10) || 0) - (parseInt(a, 10) || 0)
  );
  const label = labels[0];
  const altLabel = labels[labels.length - 1];
  const token = q.qualities[label];
  if (!token) throw missError("ApneTV: no quality token from proxy", true);
  const video = MEGAPLAYS_PROXY + "/?t=" + encodeURIComponent(token);
  return {
    video,
    playUrl: video,
    quality: /^\d+p$/.test(label) ? label : "720p",
    altVideo: altLabel && altLabel !== label ? MEGAPLAYS_PROXY + "/?t=" + encodeURIComponent(q.qualities[altLabel]) : "",
    altQuality: altLabel || "",
  };
}
async function resolveViaApneTV(epUrl, part) {
  const m = epUrl.match(
    /\/([a-z0-9-]+)-(\d+(?:st|nd|rd|th)-[a-z]+-\d{4})-full-episode-([a-z0-9-]+)\//i
  );
  if (!m) throw new Error("ApneTV: cannot parse show/date from episode URL");
  const showSlug = m[1];
  const dateSlug = m[2].toLowerCase();
  let inconclusive = false;
  // Slug variants: aliases plus doubled trailing vowel (anupama ->
  // anupamaa on this network's player slugs, verified 18 Dec 2026).
  const variants = slugVariants(showSlug);
  for (const v of [...variants]) {
    if (/[aeiou]$/.test(v)) variants.push(v + v.slice(-1));
  }
  // 1) Direct predictable player slug — fastest, no catalogue fetch.
  // Part 1 only: the player ignores part>=2 on full-episode uploads
  // (returns the same full video), so it cannot prove extra parts.
  for (const variant of part === 1 ? variants : []) {
    const slug = variant + "-" + dateSlug + "-full-episode";
    try {
      const r = await megaPlaysResolve(slug, part, APNE_HOSTS[0] + "/", true);
      return {
        title: "", subtitles: [], parts: [part], part,
        source: "apnetv", ...r,
      };
    } catch (e) { if (e && e.inconclusive) inconclusive = true; }
  }
  // 2) Catalogue on each host in failover order: category page,
  // then search; link must carry show slug AND exact date.
  for (const host of APNE_HOSTS) {
    let epPageUrl = null;
    let hostCleanAbsent = false;
    for (const variant of slugVariants(showSlug)) {
      const linkRe = new RegExp(
        'href="(/' + escRe(variant) + '[^"]*' + escRe(dateSlug) + '[^"]*)"'
      );
      const q = encodeURIComponent(variant.replace(/-/g, " "));
      // Rev-eng 25 Dec 2026: gogoserial.cc/yodesitv.org.in are
      // WordPress skins (no feed.xml/search.php; WP REST search +
      // predictable slug, embed slug may lag post date by a day).
      const wpHost = /gogoserial\.cc|yodesitv\.org\.in/.test(host);
      for (const u of wpHost
        ? [host + "/wp-json/wp/v2/search?search=" +
             encodeURIComponent(variant.replace(/-/g, " ") + " " + dateSlug.replace(/-/g, " ")) +
             "&per_page=5&_fields=url,title"]
        : [host + "/category/" + variant + "/",
           host + "/search.php?s=" + q]) {
        try {
          const html = (await fetchText(u, {}, 4000)).replace(/\\\//g, "/");
          const lm = html.match(linkRe) ||
            html.match(new RegExp('"(?:https?://[^"/]+)?(/' + escRe(variant) + '[^"]*' + escRe(dateSlug) + '[^"]*)"'));
          if (lm) { epPageUrl = host + lm[1].replace(/&amp;/g, "&"); break; }
        } catch (e) { if (!isDefinitiveMiss(e)) inconclusive = true; }
      }
      if (epPageUrl) break;
    }
    // Same-platform skins share one catalogue, but the WP hosts at
    // the end of APNE_HOSTS carry a DIFFERENT catalogue (older /
    // wider shows). A clean absence on a skin must not skip them
    // (1 Jan 2027 audit: Bigg Boss 19 class shows never reached
    // the WP legs). Only skip remaining skins of the same family.
    if (!epPageUrl && !inconclusive && !wpHost) {
      const rest = APNE_HOSTS.slice(APNE_HOSTS.indexOf(host) + 1);
      if (!rest.some((h) => /gogoserial\.cc|yodesitv\.org\.in/.test(h))) break;
      continue;
    }
    if (!epPageUrl) continue;
    try {
      const page = await fetchText(epPageUrl, {}, 4000);
      const embeds = {};
      for (const em of page.matchAll(
        /hindi\.megaplays\.se\/embed\.php\?slug=([^"&]+)(?:(?:&amp;|&)part=(\d+))?/g
      )) embeds[Number(em[2] || 1)] = em[1];
      const parts = Object.keys(embeds).map(Number).sort((a, b) => a - b);
      if (!parts.length) { inconclusive = true; continue; }
      if (!embeds[part]) { const e = missError("ApneTV: part " + part + " not available", false); e.parts = parts; throw e; }
      const usePart = part;
      const r = await megaPlaysResolve(embeds[usePart], usePart, epPageUrl);
      const title = ((page.match(/<title>([^<]+)<\/title>/) || [])[1] || "").trim();
      return { title, subtitles: [], parts, part: usePart, source: "apnetv", ...r };
    } catch (e) { inconclusive = true; }
  }
  throw missError("ApneTV: episode not found", inconclusive);
}

// Video-site fallback REMOVED 18 Dec 2026 per user: Desi-Tashan-like
// sources only (ApneTV network/MegaPlays, YoDesi, SerialHub,
// Vkspeed, ZDK).
function normTitle(s){ return String(s||"").toLowerCase().replace(/&amp;/g,"&").replace(/[^a-z0-9]+/g," ").trim(); }
// --- ZDK Serials last-resort fallback (18 Dec 2026) ---
// Only genuinely different catalogue found: WordPress, ps_episode
// custom type, regional channels current same-day (Tamil/Telugu/
// Marathi/Bengali/Kannada/Malayalam + Hindi). Covers regional
// Bigg Boss (Tamil/Telugu Ep103 17 Dec 2026 verified in catalogue)
// that every other ungated source misses. Watch page embeds
// upbolt.to/e/<id>; returned as embed (player iframe redirects,
// embed path). Strict show-token + exact-date
// title match via WP REST search; no tokens stored.
async function resolveViaZdk(epUrl, part) {
  const m = epUrl.match(/\/([a-z0-9-]+)-(\d+)(?:st|nd|rd|th)-([a-z]+)-(\d{4})-full-episode-/i);
  if (!m) throw new Error("ZDK: cannot parse show/date from episode URL");
  const showSlug = m[1].replace(/-season-\d+$/, "");
  const day = Number(m[2]), month = m[3].toLowerCase(), year = m[4];
  const ord = day + (day % 10 === 1 && day !== 11 ? "st" : day % 10 === 2 && day !== 12 ? "nd" : day % 10 === 3 && day !== 13 ? "rd" : "th");
  const tokens = showSlug.split("-").filter((t) => t.length > 1 && !/^\d+$/.test(t));
  const q = encodeURIComponent(showSlug.replace(/-/g, " "));
  let eps;
  try {
    eps = await fetchJson(
      "https://zdkserials.site/wp-json/wp/v2/ps_episode?search=" + q +
        "&per_page=10&_fields=link,title",
      {}, 6000);
  } catch (e) { throw missError("ZDK: search failed", true); }
  if (!Array.isArray(eps)) throw missError("ZDK: bad search response", true);
  const dateForms = [ord + " " + month + " " + year, day + " " + month + " " + year];
  const hit = eps.find((e) => {
    const t = normTitle(e && e.title && e.title.rendered);
    return dateForms.some((d) => t.includes(d)) &&
      tokens.every((tok) => t.split(" ").includes(tok));
  });
  if (!hit || !hit.link) throw missError("ZDK: episode not found", false);
  let page;
  try { page = await fetchText(hit.link, {}, 6000); }
  catch (e) { throw missError("ZDK: watch page failed", true); }
  const embAll = [...new Set([...page.matchAll(/https:\/\/upbolt\.to\/e\/[a-z0-9]+/gi)].map((x) => x[0]))];
  const embs = embAll.length > 1 && /part\s*2/i.test(page) ? embAll : embAll.slice(0, 1);
  if (!embs.length) throw missError("ZDK: no embed on watch page", true);
  const zdkParts = embs.map((_, i) => i + 1);
  if (!embs[part - 1]) { const e = missError("ZDK: part " + part + " not available", false); e.parts = zdkParts; throw e; }
  const emb = [embs[part - 1]];
  // Direct stream (18 Dec 2026 late, user: BB Tamil must autoplay
  // like Mann Sundar, not sit on embed inner-play). MRET traffic
  // from his Chrome: POST /dl (Document) -> JW8 player -> Media
  // 206 on upbolt.to/<uuid>. Rev-eng that chain server-side:
  // GET embed page, submit its form if present (cookies carried),
  // parse JW sources (packed or plain) for the direct media URL.
  // Click-time only, nothing stored. Any failure -> embed fallback.
  try {
    const direct = await upboltDirect(emb[0], hit.link);
    if (direct && direct.video) {
      return { title: hit.title.rendered, video: direct.video, playUrl: direct.video,
        subtitles: [], parts: zdkParts, part, source: "zdk",
        quality: direct.quality || "HD", embed: false };
    }
  } catch (_) { /* embed fallback below */ }
  return { title: hit.title.rendered, video: emb[0], playUrl: emb[0],
    subtitles: [], parts: zdkParts, part, source: "zdk", quality: "HD", embed: true };
}
function upboltParse(html) {
  if (!html) return null;
  const texts = [html];
  const un = unpackPackedJs(html);
  if (un) texts.push(un);
  for (const t of texts) {
    const files = [...t.matchAll(/file\s*:\s*["']([^"']+)["'](?:\s*,\s*label\s*:\s*["']([^"']+)["'])?/g)]
      .map((x) => ({ file: x[1].replace(/\\\//g, "/"), label: x[2] || "" }))
      .filter((x) => /^https:\/\/upbolt\.to\//.test(x.file) && !/\/e\//.test(x.file));
    if (files.length) {
      files.sort((a, b) => (parseInt(b.label, 10) || 0) - (parseInt(a.label, 10) || 0));
      return { video: files[0].file, quality: files[0].label || "HD" };
    }
    const uuid = t.match(/https:\/\/upbolt\.to\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i);
    if (uuid) return { video: uuid[0], quality: "HD" };
  }
  return null;
}
async function upboltFetch(url, referer, cookie, body) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), 8000);
  try {
    const headers = { "User-Agent": UA, Referer: referer,
      Accept: "text/html,application/xhtml+xml" };
    if (cookie) headers.Cookie = cookie;
    if (body) headers["Content-Type"] = "application/x-www-form-urlencoded";
    const r = await fetch(url, { method: body ? "POST" : "GET", headers, body, signal: ctrl.signal });
    const setCookie = (r.headers.getSetCookie ? r.headers.getSetCookie() : [])
      .map((c) => c.split(";")[0]).join("; ");
    return { ok: r.ok, status: r.status, text: await r.text(), cookie: setCookie || cookie };
  } finally { clearTimeout(t); }
}
async function upboltDirect(embedUrl, referer) {
  let r = await upboltFetch(embedUrl, referer, "");
  if (!r.ok) return null;
  let direct = upboltParse(r.text);
  if (direct) return direct;
  // XFileSharing-style embed: page carries a form posting to /dl;
  // submitting it returns the JW player page (MRET: POST /dl).
  const form = r.text.match(/<form[^>]*action=["']([^"']+)["'][^>]*>([\s\S]*?)<\/form>/i);
  if (!form) return null;
  const action = new URL(form[1].replace(/&amp;/g, "&"), embedUrl).href;
  if (!/^https:\/\/upbolt\.to\//.test(action)) return null;
  const fields = new URLSearchParams();
  for (const inp of form[2].matchAll(/<input[^>]*>/gi)) {
    const name = (inp[0].match(/name=["']([^"']+)["']/i) || [])[1];
    const value = (inp[0].match(/value=["']([^"']*)["']/i) || [])[1] || "";
    if (name) fields.set(name, value);
  }
  if (![...fields.keys()].length) return null;
  r = await upboltFetch(action, embedUrl, r.cookie, fields.toString());
  if (!r.ok) return null;
  return upboltParse(r.text);
}


// --- DesiTVBox-network fallback (21 Dec 2026, user: find a source
// like Desi Tashan and wire it) ---
// desitvbox.blog / desiruleztv.net / apnetv.pw: one WordPress
// catalogue syndicated to 3 domains, same-evening episodes (21 Dec
// line-up verified), slug /<show>-<ordinal-date>-video-episode-
// update-online/, WP REST search public. Episode pages embed
// UpBolt (upbolt.to/emb-<id>) + Vkspeed players — an UpBolt copy
// for Hindi shows (ZDK only covers regional), independent of the
// MegaPlays/Bunny hosts. UpBolt direct MP4 via upboltDirect();
// Embed only as last resort (no Vkspeed leg: vkcdn is IP-bound
// and would proxy video bytes through Vercel). Video bytes go
// source->browser, never through Vercel.
const DTB_HOSTS = [
  "https://desitvbox.blog",
  "https://desiruleztv.net",
  "https://apnetv.pw",
];
async function resolveViaDesiTVBox(epUrl, part) {
  const m = epUrl.match(
    /\/([a-z0-9-]+)-(\d+(?:st|nd|rd|th)-[a-z]+-\d{4})-full-episode-/i
  );
  if (!m) throw new Error("DesiTVBox: cannot parse show/date from episode URL");
  const showSlug = m[1].replace(/-season-\d+$/, "");
  const dateSlug = m[2].toLowerCase();
  let inconclusive = false;
  let page = null, pageUrl = null;
  // 1) Predictable slug on each mirror host.
  for (const host of DTB_HOSTS) {
    for (const variant of epSlugVariants(m[1])) {
      const u = host + "/" + variant + "-" + dateSlug +
        "-video-episode-update-online/";
      try {
        const html = await fetchText(u, {}, 5000);
        if (/upbolt\.to\/emb-|vkspeed\.com\/embed-/i.test(html)) {
          page = html; pageUrl = u; break;
        }
        inconclusive = true;
      } catch (e) { if (!isDefinitiveMiss(e)) inconclusive = true; }
    }
    if (page) break;
    if (!inconclusive) break; // clean absence on mirror 1 = absent
  }
  // 2) WP REST search fallback (strict show+date in slug).
  if (!page) {
    const q = encodeURIComponent(showSlug.replace(/-/g, " "));
    for (const host of DTB_HOSTS) {
      try {
        const posts = await fetchJson(
          host + "/wp-json/wp/v2/posts?search=" + q +
            "&per_page=10&_fields=slug,link,title", {}, 5000);
        const hit = Array.isArray(posts) && posts.find((x) =>
          x && x.slug && x.slug.includes(dateSlug) &&
          epSlugVariants(m[1]).some((v) => x.slug.startsWith(v + "-")));
        if (hit && hit.link) {
          page = await fetchText(hit.link, {}, 5000);
          pageUrl = hit.link;
          break;
        }
      } catch (e) { if (!isDefinitiveMiss(e)) inconclusive = true; }
      if (!inconclusive) break;
    }
  }
  if (!page) throw missError("DesiTVBox: episode not found", inconclusive);
  const title = ((page.match(/<title>([^<]+)<\/title>/) || [])[1] || "").trim();
  // UpBolt first: direct MP4. Pages that split an episode carry
  // one UpBolt embed per part (Part 1/2/3 in page order); a single
  // embed is the full episode. Expose every part, never Part 1 only.
  // Stacked embeds are usually alternate servers, not parts: only
  // treat multiple UpBolt embeds as parts when the page labels them.
  const ubAll = [...new Set([...page.matchAll(/upbolt\.to\/(?:emb-|e\/)([a-z0-9]+)/gi)].map((x) => x[1]))];
  const ubIds = ubAll.length > 1 && /part\s*2/i.test(page) ? ubAll : ubAll.slice(0, 1);
  const dtbParts = ubIds.map((_, i) => i + 1);
  if (ubIds.length && !ubIds[part - 1]) {
    const e = missError("DesiTVBox: part " + part + " not available", false);
    e.parts = dtbParts; throw e;
  }
  const ub = ubIds[part - 1] ? [null, ubIds[part - 1]] : null;
  if (ub) {
    const embedUrl = "https://upbolt.to/e/" + ub[1];
    try {
      const direct = await withDeadline(upboltDirect(embedUrl, pageUrl), 6000);
      if (direct && direct.video) {
        return { title, video: direct.video, playUrl: direct.video,
          subtitles: [], parts: dtbParts, part, source: "desitvbox",
          quality: direct.quality || "HD", embed: false };
      }
    } catch (_) { /* vkspeed/embed below */ }
    // Keep embed as last resort, but try Vkspeed direct first.
    var ubEmbed = embedUrl;
  }
  if (typeof ubEmbed !== "undefined" && ubEmbed) {
    return { title, video: ubEmbed, playUrl: ubEmbed, subtitles: [],
      parts: dtbParts, part, source: "desitvbox", quality: "HD", embed: true };
  }
  throw missError("DesiTVBox: no player on episode page", true);
}

// Extra direct servers (25 Dec 2026): pages already fetched carry a
// second unused direct player. g=UpBolt on desiserials page,
// h=Vkspeed on DesiTVBox page. Opaque codes only in UI.
async function resolveViaDesiSerialsUpBolt(epUrl, part) {
  if (part > 1) { const e = missError("single-video source, no part " + part, false); e.parts = [1]; throw e; }
  const { epPageUrl, epHtml } = await desiserialsPage(epUrl);
  const ub = epHtml.match(/upbolt\.to\/(?:emb-|e\/)([a-z0-9]+)/i);
  if (!ub) throw missError("no UpBolt player on episode page", true);
  const embedUrl = "https://upbolt.to/e/" + ub[1];
  const direct = await withDeadline(upboltDirect(embedUrl, epPageUrl), 6000).catch(() => null);
  if (direct && direct.video) return { title:"", video:direct.video, playUrl:direct.video, subtitles:[], parts:[1], part:1, source:"dsupbolt", quality:direct.quality||"HD", embed:false };
  return { title:"", video:embedUrl, playUrl:embedUrl, subtitles:[], parts:[1], part:1, source:"dsupbolt", quality:"HD", embed:true };
}
// Wider source (30 Dec 2026): WP serial hosts with full daily catalog
// (categories=shows, posts=episodes, upbolt/vkspeed embeds). Slug
// patterns differ per host; try both, extract embed, direct if possible.
const WP_SERIAL_HOSTS = ["https://desiserialtv.co", "https://yodesiserial.co"];
async function resolveViaWpSerials(epUrl, part) {
  if (part > 1) { const e = missError("single-video source, no part " + part, false); e.parts = [1]; throw e; }
  const m = epUrl.match(/\/([a-z0-9-]+)-(\d+(?:st|nd|rd|th)-[a-z]+-\d{4})-full-episode-/i);
  if (!m) throw new Error("cannot parse show/date from episode URL");
  const dateSlug = m[2].toLowerCase();
  let found = null;
  // Variants in rounds (original first) so extra spellings do not
  // multiply upstream load for shows that already resolve.
  for (const variant of epSlugVariants(m[1])) {
    const jobs = [];
    for (const host of WP_SERIAL_HOSTS) {
      for (const suffix of ["watch-today-episode-online", "watch-full-episode", "watch-online"]) {
        const u = host + "/" + variant + "-" + dateSlug + "-" + suffix + "/";
        jobs.push(fetchText(u, {}, 5000).then((html) => {
          const ub = html.match(/upbolt\.to\/(?:emb-|e\/)([a-z0-9]+)/i);
          const vk = html.match(/vkspeed\.com\/embed-([a-z0-9]+)\.html/i);
          if (!ub && !vk) throw missError("absent", false);
          return { host, u, ub: ub && ub[1], vk: vk && vk[1] };
        }));
      }
    }
    try { found = await Promise.any(jobs); break; } catch (_) { /* next variant */ }
  }
  if (!found) throw missError("episode not found", true);
  if (found.vk) {
    const best = await vkspeedDirect(found.vk).catch(() => null);
    if (best && best.file) return { title:"", video:best.file, playUrl:best.file, subtitles:[], parts:[1], part:1, source:"wpserials", quality:best.label||"360p", embed:false };
  }
  if (found.ub) {
    const embedUrl = "https://upbolt.to/e/" + found.ub;
    const direct = await withDeadline(upboltDirect(embedUrl, found.u), 6000).catch(() => null);
    if (direct && direct.video) return { title:"", video:direct.video, playUrl:direct.video, subtitles:[], parts:[1], part:1, source:"wpserials", quality:direct.quality||"HD", embed:false };
    return { title:"", video:embedUrl, playUrl:embedUrl, subtitles:[], parts:[1], part:1, source:"wpserials", quality:"HD", embed:true };
  }
  throw missError("no player", true);
}
async function resolveViaDtbVkspeed(epUrl, part) {
  if (part > 1) { const e = missError("single-video source, no part " + part, false); e.parts = [1]; throw e; }
  const m = epUrl.match(/\/([a-z0-9-]+)-(\d+(?:st|nd|rd|th)-[a-z]+-\d{4})-full-episode-/i);
  if (!m) throw new Error("cannot parse show/date from episode URL");
  const dateSlug=m[2].toLowerCase(); let embedId=null;
  for (const variant of epSlugVariants(m[1])) {
    const jobs=DTB_HOSTS.map(host=>{
      const u=host+"/"+variant+"-"+dateSlug+"-video-episode-update-online/";
      return fetchText(u,{},5000).then(html=>{ const vk=html.match(/vkspeed\.com\/embed-([a-z0-9]+)\.html/i); if(!vk) throw missError("absent",false); return vk[1]; });
    });
    try{ embedId=await Promise.any(jobs); break; }catch(_){ /* next variant */ }
  }
  if (!embedId) throw missError("episode not found",true);
  const best=await vkspeedDirect(embedId);
  return { title:"", video:best.file, playUrl:best.file, subtitles:[], parts:[1], part:1, source:"dtbvkspeed", quality:best.label||"360p", embed:false };
}

// --- Wider sources (1 Jan 2027 hunt, wired same day) ---
// Three proven direct legs, generic codes j/k/l, source names in
// JSON are opaque (alt-j/alt-k/alt-l) so no provider name reaches
// the UI; provider detail lives only in these comments.
//  j: gillitv.live — episode page JSON-LD contentUrl is a direct
//     streamlock MP4 (proven BB19 finale 7 Dec 2025, Anupama
//     1 Jan 2027 + 24 Nov 2026; 206 ftyp with Referer
//     https://www.gillitv.live/, 403 without / bare-domain).
//     Site is slow and its search hangs: discovery is tvshow page
//     (latest 7, covers ended shows' finales) then playlist pages
//     (30/page, date-range guided), all serialized + cached below
//     to keep request rate low. Never iframe their player.
//  k: gogotvserial.com — episode page vidup.site iframes (one per
//     part) -> Blogger video.g token -> googlevideo MP4 itag22
//     720p / itag18 360p (proven Anupama 1 Jan 2027 both parts,
//     206 ftyp; Nov 24 2026 page exists too). vidup page carries
//     an ad script, so only the direct googlevideo URL is used;
//     it is IP-bound + expires ~8h, hence needsProxy (bytes via
//     the ?stream raw pipe from the resolving egress).
//  l: desiserialstoday.se — wp-json search by show+date, episode
//     page morencius.com embed (VidHide clone, ad player) ->
//     packed JW setup unpacked server-side -> links.hls3/hls4
//     master.txt HLS 720p on a rotating cloud*.xyz/.pro CDN
//     (proven Anupama 1 Jan 2027: master/variant/segment 200/206
//     video/MP2T). hls2 token URL 403s server-side and is never
//     offered. Playback via the ?hls relay (allowlist above).
// Match is always show slug + ordinal date, never episode number
// (numbering disagrees across sites for the same date).
const MONTHS = { january:0, february:1, march:2, april:3, may:4, june:5,
  july:6, august:7, september:8, october:9, november:10, december:11 };
function parseEpUrl(epUrl) {
  const m = String(epUrl || "").match(
    /\/([a-z0-9-]+)-(\d+)(st|nd|rd|th)-([a-z]+)-(\d{4})-full-episode-/i);
  if (!m) return null;
  const day = Number(m[2]), month = m[4].toLowerCase(), year = Number(m[5]);
  if (!(month in MONTHS)) return null;
  return { showSlug: m[1].toLowerCase().replace(/-season-\d+$/, ""),
    rawSlug: m[1].toLowerCase(),
    dateSlug: (m[2] + m[3] + "-" + month + "-" + m[5]).toLowerCase(),
    day, month, year, ord: m[2] + m[3].toLowerCase(),
    dateMs: Date.UTC(year, MONTHS[month], day) };
}
function linkDateMs(link) {
  const m = String(link).match(/-(\d+)(?:st|nd|rd|th)-([a-z]+)-(\d{4})-/i);
  if (!m || !(m[2].toLowerCase() in MONTHS)) return null;
  return Date.UTC(Number(m[3]), MONTHS[m[2].toLowerCase()], Number(m[1]));
}

// j: serialized, deduped, cached fetching (low rate: one request
// at a time, >=300ms apart; listings 30m, older playlist pages and
// episode pages 24h — contentUrl is stable).
const GILLI = "https://www.gillitv.live";
const GILLI_ALIASES = { "anupama": "anupamaa", "sayonee": "sayoneee",
  "kyunki-rishton-ke-bhi-roop-badalte-hai": "kyunki-rishton-ke-bhi-roop-badalte-hain" };
const GILLI_CACHE = new Map(); // url -> { at, ttl, html|null }
const GILLI_INFLIGHT = new Map();
let gilliQueue = Promise.resolve();
let gilliLastAt = 0;
function gilliFetch(url, ttlMs) {
  const hit = GILLI_CACHE.get(url);
  if (hit && Date.now() - hit.at < hit.ttl) return Promise.resolve(hit.html);
  if (GILLI_INFLIGHT.has(url)) return GILLI_INFLIGHT.get(url);
  const run = gilliQueue.then(async () => {
    const wait = gilliLastAt + 300 - Date.now();
    if (wait > 0) await new Promise((r) => setTimeout(r, wait));
    gilliLastAt = Date.now();
    const html = await fetchTextOr404(url, {}, 8000);
    if (GILLI_CACHE.size > 500) GILLI_CACHE.clear();
    GILLI_CACHE.set(url, { at: Date.now(), ttl: ttlMs, html });
    return html;
  });
  gilliQueue = run.catch(() => {});
  const p = run.finally(() => { if (GILLI_INFLIGHT.get(url) === p) GILLI_INFLIGHT.delete(url); });
  GILLI_INFLIGHT.set(url, p);
  return p;
}
function gilliLinks(html) {
  return [...new Set([...String(html || "").matchAll(
    /href="(https:\/\/www\.gillitv\.live\/v\/[^"]+)"/g)].map((x) => x[1]))];
}
async function resolveViaGilli(epUrl, part) {
  if (part > 1) { const e = missError("single-video source, no part " + part, false); e.parts = [1]; throw e; }
  const ep = parseEpUrl(epUrl);
  if (!ep) throw new Error("cannot parse show/date from episode URL");
  const variants = [...new Set([GILLI_ALIASES[ep.showSlug],
    ...epSlugVariants(ep.rawSlug),
    ep.showSlug.endsWith("a") ? ep.showSlug + "a" : null,
    ep.showSlug.endsWith("e") ? ep.showSlug + "e" : null].filter(Boolean))].slice(0, 6);
  // Episode slugs may carry a channel infix before the date
  // (tum-se-tum-tak-zee-tv-31st-december-2026-..., vasudha-zee-tv-...,
  // verified 1 Jan 2027). Allow Hindi channel infixes only: a
  // regional infix (lakshmi-niwas-zee-marathi-...) is a different
  // version of the show and must never match a Hindi episode.
  const infix = "(?:zee-tv-|star-plus-|colors-tv-|sony-tv-|sab-tv-|dangal-tv-|sun-neo-|star-bharat-|mtv-)?";
  const matchRes = variants.map((v) =>
    new RegExp("/v/" + escRe(v) + "-" + infix + escRe(ep.dateSlug) + "-"));
  let epPageUrl = null, inconclusive = false;
  for (const variant of variants) {
    let tvHtml;
    try { tvHtml = await gilliFetch(GILLI + "/tvshow/" + variant + "/", 30 * 60 * 1000); }
    catch (_) { inconclusive = true; break; } // slow site: do not multiply load
    if (!tvHtml) continue; // 404: try next slug variant
    const matchIn = (links) => links.find((l) => matchRes.some((re) => re.test(l)));
    epPageUrl = matchIn(gilliLinks(tvHtml)) || null;
    if (!epPageUrl) {
      // Playlist: 30 episodes/page, newest first. Start at the
      // age-estimated page, then walk by the page's date range.
      const daysAgo = Math.max(0, Math.floor((Date.now() - ep.dateMs) / 86400000));
      let page = Math.floor(daysAgo / 30) + 1;
      const tried = new Set();
      for (let attempt = 0; attempt < 4 && !epPageUrl; attempt++) {
        if (page < 1 || tried.has(page)) break;
        tried.add(page);
        let plHtml;
        try {
          plHtml = await gilliFetch(GILLI + "/playlist/" + variant + "/" +
            (page > 1 ? "page/" + page + "/" : ""),
            page === 1 ? 30 * 60 * 1000 : 24 * 60 * 60 * 1000);
        } catch (_) { inconclusive = true; break; }
        if (!plHtml) { if (page > 1 && !tried.has(1)) { page = 1; continue; } break; }
        const links = gilliLinks(plHtml);
        epPageUrl = matchIn(links) || null;
        if (epPageUrl) break;
        const dates = links.map(linkDateMs).filter((d) => d !== null);
        if (!dates.length) break;
        const newest = Math.max(...dates), oldest = Math.min(...dates);
        if (ep.dateMs > newest) { if (page === 1) break; page -= 1; }
        else if (ep.dateMs < oldest)
          page += Math.max(1, Math.ceil((oldest - ep.dateMs) / (30 * 86400000)));
        else break; // inside this page's range but absent
      }
    }
    break; // show page existed: this variant is the show, stop
  }
  if (!epPageUrl) throw missError("episode not found", inconclusive);
  let epHtml;
  try { epHtml = await gilliFetch(epPageUrl, 24 * 60 * 60 * 1000); }
  catch (_) { throw missError("episode page fetch failed", true); }
  const cu = epHtml && (epHtml.match(/"contentUrl"\s*:\s*"(https:[^"]+\.mp4)"/) || [])[1];
  if (!cu || !/\.streamlock\.net$/.test(new URL(cu).hostname))
    throw missError("no direct video on episode page", true);
  const title = ((epHtml.match(/<title>([^<]+)<\/title>/) || [])[1] || "").trim();
  return { title, video: cu, playUrl: cu, subtitles: [], parts: [1], part: 1,
    source: "alt-j", quality: "", embed: false, needsProxy: true, kind: "mp4" };
}

// k: gogotvserial vidup -> Blogger -> googlevideo (direct only).
const GOGOTV = "https://gogotvserial.com";
async function resolveViaGogoTv(epUrl, part) {
  const ep = parseEpUrl(epUrl);
  if (!ep) throw new Error("cannot parse show/date from episode URL");
  const variants = epSlugVariants(ep.rawSlug);
  let epPageUrl = null, page = null, inconclusive = false;
  for (const variant of variants) {
    const u = GOGOTV + "/" + variant + "-" + ep.dateSlug + "-full-episode/";
    try { page = await fetchTextOr404(u, {}, 6000); } catch (_) { inconclusive = true; }
    if (page) { epPageUrl = u; break; }
  }
  if (!page) {
    // Slug may carry a suffix after the date (-watch-full-episode-
    // online, episode number): wp-json search per variant (the
    // corrected spelling is what search indexes), strict
    // variant+exact-date match on the result URL.
    for (const variant of variants.slice(0, 4)) {
      try {
        const q = encodeURIComponent(variant.replace(/-/g, " ") + " " +
          ep.ord + " " + ep.month + " " + ep.year);
        const hits = await fetchJson(GOGOTV + "/wp-json/wp/v2/search?search=" + q + "&per_page=10", {}, 6000);
        const hit = Array.isArray(hits) && hits.find((h) => h && h.url &&
          variants.some((v) => h.url.includes("/" + v + "-" + ep.dateSlug + "-")));
        if (hit) { epPageUrl = hit.url; page = await fetchText(epPageUrl, {}, 6000); break; }
      } catch (_) { inconclusive = true; }
    }
  }
  if (!page) throw missError("episode not found", inconclusive);
  const vidups = [...new Set([...page.matchAll(
    /https:\/\/vidup\.site\/play\?cd=[^"'\s]+/g)].map((x) => x[0].replace(/&amp;/g, "&")))];
  if (!vidups.length) throw missError("no player on episode page", true);
  const parts = vidups.map((_, i) => i + 1);
  if (!vidups[part - 1]) { const e = missError("part " + part + " not available", false); e.parts = parts; throw e; }
  const vidPage = await fetchText(vidups[part - 1], { Referer: epPageUrl }, 8000);
  const blogger = (vidPage.match(/https:\/\/www\.blogger\.com\/video\.g\?token=[^"'&\s]+/) || [])[0];
  if (!blogger) throw missError("no blogger player in vidup page", true);
  const blogPage = await fetchText(blogger, { Referer: "https://vidup.site/" }, 6000);
  const urls = [...new Set([...blogPage.matchAll(
    /https:\/\/[^"&\s]*googlevideo\.com\/videoplayback\?[^"&\s]*(?:\\u0026[^"&\s]*)*/g)]
    .map((x) => x[0].replace(/\\u003d/g, "=").replace(/\\u0026/g, "&").replace(/\\\//g, "/")))]
    .filter((u) => { try { return new URL(u).searchParams.get("mime") === "video/mp4"; } catch (_) { return false; } });
  const ITAG_Q = { "37": "1080p", "22": "720p", "59": "480p", "18": "360p", "36": "240p" };
  urls.sort((a, b) => {
    const rank = (u) => { const i = ["37", "22", "59", "18", "36"].indexOf(new URL(u).searchParams.get("itag")); return i < 0 ? 99 : i; };
    return rank(a) - rank(b);
  });
  if (!urls.length) throw missError("no googlevideo file in blogger page", true);
  const video = urls[0];
  const title = ((page.match(/<title>([^<]+)<\/title>/) || [])[1] || "").trim();
  return { title, video, playUrl: video, subtitles: [], parts, part,
    source: "alt-k", quality: ITAG_Q[new URL(video).searchParams.get("itag")] || "",
    embed: false, needsProxy: true, kind: "mp4" };
}

// l: desiserialstoday morencius HLS (direct extraction only).
const DST = "https://desiserialstoday.se";
async function resolveViaDst(epUrl, part) {
  if (part > 1) { const e = missError("single-video source, no part " + part, false); e.parts = [1]; throw e; }
  const ep = parseEpUrl(epUrl);
  if (!ep) throw new Error("cannot parse show/date from episode URL");
  const variants = epSlugVariants(ep.rawSlug);
  let epPageUrl = null, inconclusive = false;
  // Search per variant: the listing spelling (mannat-harr-...,
  // vasuddha) returns nothing, the corrected one (mannat-2,
  // vasudha) returns the episode. Strict variant+exact-date URL
  // match; suffix after the date is free (-full-episode-352 etc).
  for (const variant of variants.slice(0, 4)) {
    try {
      const q = encodeURIComponent(variant.replace(/-/g, " ") + " " +
        ep.ord + " " + ep.month + " " + ep.year);
      const hits = await fetchJson(DST + "/wp-json/wp/v2/search?search=" + q + "&per_page=10", {}, 6000);
      const hit = Array.isArray(hits) && hits.find((h) => h && h.url &&
        variants.some((v) => h.url.includes("/" + v + "-" + ep.dateSlug + "-")));
      if (hit) { epPageUrl = hit.url; break; }
    } catch (_) { inconclusive = true; }
  }
  if (!epPageUrl) throw missError("episode not found", inconclusive);
  const page = await fetchText(epPageUrl, {}, 6000);
  const emb = page.match(/https:\/\/morencius\.com\/embed\/[a-z0-9]+/i);
  if (!emb) throw missError("no player on episode page", true);
  const embHtml = await fetchText(emb[0], { Referer: epPageUrl }, 6000);
  const unpacked = unpackPackedJs(embHtml);
  if (!unpacked) throw missError("player unpack failed", true);
  // Anti-scrape: a host token may carry a literal '.split(' insert
  // (cloudxalviro'.split('.xyz) — strip it before extracting.
  const clean = unpacked.replace(/'\.split\('/g, "");
  const links = {};
  for (const m of clean.matchAll(/"(hls\d)"\s*:\s*"(https:[^"]+)"/g)) links[m[1]] = m[2];
  // hls2 token URL 403s server-side: never offer it. But when the
  // embed omits hls3 (observed 1 Jan 2027: same embed returned
  // hls3+hls2, later hls2 only), hls3 is derivable from hls2:
  // same subdomain, srv token and path, /hls3/.../master.txt on
  // the rotating cloud CDN (both known domains serve it, 200
  // verified). Every candidate is manifest-verified below.
  const candidates = [links.hls4, links.hls3].filter(Boolean);
  if (links.hls2) {
    try {
      const u = new URL(links.hls2);
      const srv = u.searchParams.get("srv") || "";
      if (/^[a-z0-9]+$/i.test(srv) && u.pathname.includes("/hls2/")) {
        const tail = u.pathname.replace("/hls2/", "/hls3/")
          .replace("master.m3u8", "master.txt");
        for (const dom of ["cloudxalviro.xyz", "cloudravento.pro"])
          candidates.push("https://" + u.hostname.split(".")[0] + "." + dom + "/" + srv + tail);
      }
    } catch (_) {}
  }
  let master = null, mtext = "";
  for (const cand of candidates) {
    if (!hlsAllowed(cand)) continue;
    try {
      const t = await fetchText(cand, upstreamHeadersFor(cand), 6000);
      if (t.startsWith("#EXTM3U")) { master = cand; mtext = t; break; }
    } catch (_) { /* try next candidate */ }
  }
  if (!master) throw missError("no direct HLS in player setup", true);
  const resM = mtext.match(/RESOLUTION=\d+x(\d+)/);
  const title = ((page.match(/<title>([^<]+)<\/title>/) || [])[1] || "").trim();
  return { title, video: master, playUrl: master, subtitles: [], parts: [1], part: 1,
    source: "alt-l", quality: resM ? resM[1] + "p" : "720p",
    embed: false, kind: "hls" };
}

// --- Playability check (30 Nov 2026) ---
// "If a serial can't play, it should not be there" (user, 30 Nov).
// Same link-finding as the resolvers, but stops at "the episode link
// exists" — no video URL is extracted, so this is 1–4 quick fetches
// and fast enough for the page to verify a whole list in parallel.
// Returns the source name ("serialhub" | "yodesi" | "vkspeed").
// Throws when the episode is on NONE of the three fallbacks.
// IMPORTANT — false negatives hide playable episodes, so a fetch that
// errors or times out does NOT count as "not found": it sets
// `inconclusive`, and the caller then keeps the episode (assumes
// playable) instead of hiding it. Only a clean "link absent on all
// three, every fetch succeeded" is a definitive not-playable.
// Deep check (6 Dec 2026): link existence is NOT playable. BB Telugu
// Ep83-85 had a YoDesi link (check said playable) but the MegaPlays
// qualities endpoint 502s for every part, so resolve failed after
// Play-latest enabled. Check now races the SAME deep resolvers
// resolve uses (SerialHub + YoDesi at once, Vkspeed staggered 1.5s
// for quality/load), first success wins, 8s deadline. Results are
// cached per episode (positive 30 min, negative 3 min) and shared
// in-flight, so a 50-card Latest grid + show page re-checks are
// mostly cache hits instead of serial upstream probes.
const CHECK_CACHE = new Map(); // canonical ep key -> { at, src|null }
// Consistency (6 Dec 2026): same episode can arrive via Latest and
// show page with different guid/domain; cache by canonical
// show+date slug so check/resolve agree regardless of entry point.
function canonicalEpKey(epUrl) {
  const m = String(epUrl || "").match(/\/([^/]+?-\d+(?:st|nd|rd|th)-[a-z]+-\d{4})-full-episode-/i);
  return m ? m[1].toLowerCase() : String(epUrl || "");
}
function normalizeEpUrl(epUrl) {
  return String(epUrl || "").replace(/^https?:\/\/(www\.)?desitashan\.(su|com\.in|net)\//i, "https://www.desitashan.su/");
}
const CHECK_INFLIGHT = new Map();
// Resolve cache (8 Dec 2026 speed fix): check already deep-resolves
// the episode; keep that result so the Watch click returns instantly
// instead of re-running the whole source race. Play URLs live ~1h;
// 20 min is safe.
const RESOLVE_CACHE = new Map(); // canonical+part -> { at, alt }
function withDeadline(promise, ms) {
  return Promise.race([
    promise,
    new Promise((_, rej) => setTimeout(() => rej(new Error("deadline")), ms)),
  ]);
}
async function resolveFallbacksRace(epUrl, part) {
  const regional = /-(tamil|telugu|malayalam|kannada|bangla|marathi|bengali)-/.test(epUrl);
  // Staggered race: 720p sources first, 360p Vkspeed joins after
  // 1.5s if neither has answered. First success wins; if all fail,
  // rethrow YoDesi's parts error when it carried one.
  // FCFS (25 Dec 2026): all sources parallel from t0, earliest
  // clean direct wins immediately, no stagger/quality grace.
  const attempts = SOURCE_DEFS.map((d) => d.fn(epUrl, part));
  try {
    let winner = await Promise.any(attempts);
    if (winner.embed) {
      // Ad-embed grace (24 Dec 2026, Aayush: "server 3 has ads"):
      // an embed must not win first play while a clean direct source
      // is still resolving. Wait briefly for a non-embed result;
      // embed stays only when nothing direct arrives.
      const direct = await Promise.race([
        Promise.any(attempts.map((a) => a.then((r) => {
          if (r && !r.embed) return r; throw new Error("embed");
        }))).catch(() => null),
        new Promise((res) => setTimeout(() => res(null), 800)),
      ]);
      if (direct) winner = direct;
    }
    return winner;
  } catch (agg) {
    const errs = (agg && agg.errors) || [];
    const withParts = errs.find((e) => e && e.parts);
    if (withParts) throw withParts;
    // Definitive only if EVERY source cleanly said absent; any
    // timeout/5xx/403/post-find failure makes the whole check unknown.
    throw missError("not on any fallback", errs.some((e) => !e || e.inconclusive || !/episode not found/.test(e.message || "")));
  }
}
// In-flight dedupe (18 Dec 2026 BB20 Ep73 false-unavailable): the
// page gate resolve, hover prefetch and ?stream= can hit the same
// invocation together; without sharing they triple upstream load
// and one slow leg set timed out into a false "unavailable".
const RESOLVE_INFLIGHT = new Map();
function resolveFallbacks(epUrl, part) {
  const key = canonicalEpKey(epUrl) + "|" + part;
  if (RESOLVE_INFLIGHT.has(key)) return RESOLVE_INFLIGHT.get(key);
  const p = resolveFallbacksRace(epUrl, part).finally(() => {
    if (RESOLVE_INFLIGHT.get(key) === p) RESOLVE_INFLIGHT.delete(key);
  });
  RESOLVE_INFLIGHT.set(key, p);
  return p;
}
// Server buttons (18 Dec 2026, like Movies): opaque codes only in
// URLs/UI — provider names never shown. First play = race winner
// (Server 1); ?servers lists every source that resolved so the
// page can offer Server 2..N without slowing first play.
const SOURCE_DEFS = [
  { code: "a", name: "serialhub", fn: resolveViaSerialHub, delay: 0 },
  { code: "b", name: "yodesi", fn: resolveViaYoDesi, delay: 0 },
  { code: "c", name: "apnetv", fn: resolveViaApneTV, delay: 0 },
  { code: "d", name: "vkspeed", fn: resolveViaVkspeed, delay: 0 },
  { code: "e", name: "desitvbox", fn: resolveViaDesiTVBox, delay: 0 },
  { code: "f", name: "zdk", fn: resolveViaZdk, delay: 0 },
  { code: "g", name: "dsupbolt", fn: resolveViaDesiSerialsUpBolt, delay: 0 },
  { code: "h", name: "dtbvkspeed", fn: resolveViaDtbVkspeed, delay: 0 },
  { code: "i", name: "wpserials", fn: resolveViaWpSerials, delay: 0 },
  { code: "j", name: "alt-j", fn: resolveViaGilli, delay: 0 },
  { code: "k", name: "alt-k", fn: resolveViaGogoTv, delay: 0 },
  { code: "l", name: "alt-l", fn: resolveViaDst, delay: 0 },
];
function sourceCode(name){ const d=SOURCE_DEFS.find(x=>x.name===name); return d?d.code:null; }
async function resolveOneSource(code, epUrl, part) {
  const def = SOURCE_DEFS.find((x) => x.code === code);
  if (!def) throw new Error("bad server");
  const ck = canonicalEpKey(epUrl) + "|" + part + "|" + code;
  const hit = RESOLVE_CACHE.get(ck);
  if (hit && Date.now() - hit.at < 20*60*1000) return hit.alt;
  const alt = await withDeadline(def.fn(epUrl, part), 12000);
  RESOLVE_CACHE.set(ck, { at: Date.now(), alt });
  return alt;
}
async function listServers(epUrl, part) {
  const regional = /-(tamil|telugu|malayalam|kannada|bangla|marathi|bengali)-/.test(epUrl);
  const jobs = SOURCE_DEFS.map(async (def) => {
    const delay = def.name === "zdk" && regional ? 0 : def.delay;
    if (delay) await new Promise((r) => setTimeout(r, delay));
    const t0 = Date.now();
    const alt = await resolveOneSource(def.code, epUrl, part);
    return { code: def.code, quality: alt.quality || (alt.embed ? "HD" : ""), embed: !!alt.embed,
             parts: alt.parts || [1], ms: Date.now() - t0 };
  });
  // Partial list (18 Dec late): regional episodes only resolve on
  // one slow source while others hang to deadline — the old
  // allSettled+15s cap returned NO servers, so no buttons showed.
  // Return whatever resolved within 8s.
  const done = [];
  let settled = 0;
  jobs.forEach((j) => j.then((v) => { done.push(v); settled++; }, () => { settled++; }));
  await Promise.race([Promise.allSettled(jobs),
    new Promise((r) => setTimeout(r, 9000))]); // 9s: slow alt-j leg (1 Jan 2027)
  const servers = done;
  const cached = RESOLVE_CACHE.get(canonicalEpKey(epUrl) + "|" + part);
  const winner = cached && Date.now() - cached.at < 20*60*1000 ? sourceCode(cached.alt.source) : null;
  const qn = (x) => parseInt(x.quality, 10) || (x.embed ? 720 : 0);
  servers.sort((x, y) => {
    if (x.code === winner) return -1;
    if (y.code === winner) return 1;
    if (!!x.embed !== !!y.embed) return x.embed ? 1 : -1; // native before embed
    return (x.ms - y.ms) || (qn(y) - qn(x)); // FCFS order
  });
  // Ad embeds hidden when clean direct servers exist (24 Dec 2026):
  // embed players carry ad overlays, so they are not offered as a
  // Server button at all when a direct source covers the same
  // parts. An embed is kept only as sole source, or when it covers
  // parts no direct source has (multi-part safety).
  let offered = servers;
  const directServers = servers.filter((x) => !x.embed);
  if (directServers.length) {
    const directParts = new Set(directServers.flatMap((x) => x.parts || [1]));
    offered = servers.filter((x) => !x.embed ||
      (x.parts || [1]).some((pp) => !directParts.has(pp)));
  }
  const allParts = [...new Set(offered.flatMap((x) => x.parts || [1]))].sort((a, b) => a - b);
  // Honest no-source verdict (1 Jan 2027): definitive only when every
  // source answered and none resolved. A 6s partial empty list is
  // inconclusive (slow source may still land) and must not label old.
  const noSource = offered.length === 0 && settled >= jobs.length;
  return { servers: offered.map(({ms, ...rest}) => rest),
           definitive: noSource, reason: noSource ? "no-source" : null,
           winner: offered.some((x) => x.code === winner) ? winner : (offered[0] && offered[0].code) || null,
           parts: allParts };
}
async function checkPlayable(epUrl) {
  epUrl = normalizeEpUrl(epUrl);
  const cacheKey = canonicalEpKey(epUrl);
  const hit = CHECK_CACHE.get(cacheKey);
  if (hit) {
    const ttl = hit.src ? 30 * 60 * 1000 : 3 * 60 * 1000;
    if (Date.now() - hit.at < ttl) {
      if (hit.src) return hit.src;
      throw new Error("not on any fallback");
    }
    CHECK_CACHE.delete(cacheKey);
  }
  if (CHECK_INFLIGHT.has(cacheKey)) return CHECK_INFLIGHT.get(cacheKey);
  const p = (async () => {
    try {
      const alt = await withDeadline(resolveFallbacks(epUrl, 1), 12000);
      CHECK_CACHE.set(cacheKey, { at: Date.now(), src: alt.source });
      RESOLVE_CACHE.set(cacheKey + "|1", { at: Date.now(), alt });
      return alt.source;
    } catch (e) {
      if ((e && e.message === "deadline") || (e && e.inconclusive)) return "unknown";
      CHECK_CACHE.set(cacheKey, { at: Date.now(), src: null });
      throw e;
    } finally {
      CHECK_INFLIGHT.delete(cacheKey);
      if (CHECK_CACHE.size > 5000) CHECK_CACHE.clear();
    }
  })();
  CHECK_INFLIGHT.set(cacheKey, p);
  return p;
}

// Parse a category page into episode objects. The page carries the
// episode list twice: 10 featured "spotlight-item" cards (latest 10)
// and the paginated "card has-date" list (20 per page). We parse both,
// dedupe by guid, and keep page order (newest first).
function parseCategoryPage(html, host) {
  host = host || "https://www.desitashan.su";
  const eps = [];
  const seen = new Set();
  const blocks = html.match(/<article class="(?:spotlight-item|card has-date)"[^>]*>[\s\S]*?<\/article>/g) || [];
  for (const b of blocks) {
    const href = b.match(/<a href="(\/[^"]+\/([a-f0-9]{16})\/)"/);
    if (!href || seen.has(href[2])) continue;
    const epNum = b.match(/episode-number-card"[^>]*>Episode (\d+)</);
    const img = b.match(/<img src="([^"]+)"/);
    const date =
      b.match(/spotlight-date">([^<]+)</) ||
      b.match(/episode-date-card">[\s\S]*?(\d{1,2} \w+ \d{4})/);
    const title =
      b.match(/<h3>([^<]+)<\/h3>/) ||
      b.match(/<h3[^>]*><a[^>]*>([^<]+)<\/a><\/h3>/);
    if (!title) continue;
    seen.add(href[2]);
    eps.push({
      url: "https://www.desitashan.su" + href[1],
      guid: href[2],
      episode: epNum ? Number(epNum[1]) : null,
      poster: img
        ? img[1].startsWith("http")
          ? img[1]
           : host + img[1]
        : "",
      date: date ? date[1].trim() : "",
      title: title[1].trim(),
    });
  }
  return eps;
}

// Self-healing list resolver (18 Dec 2026 better round): the
// serial list had ONE upstream (desitashan.su feed/category).
// Same-platform skins carry identical feed/category shapes, so
// latest/show/posters fail over across hosts and keep last-good.
const LIST_HOSTS = [
  "https://www.desitashan.su",
  "https://www.desitv.su", // fresher regional feed (BB Telugu 18 Dec first), list only - player gated
  "https://apnetv.com.in",
  "https://desitv.com.in",
  "https://gogoserial.org.in",
  "https://desitashan.com.in",
];
let LAST_LATEST = null; // { at, payload } degraded never overwrites
function parseLatestFeed(feedXml, numbers) {
  const items = [...feedXml.matchAll(/<item>([\s\S]*?)<\/item>/g)].map((m) => m[1]);
  const episodes = [];
  for (const it of items) {
    const title = (it.match(/<title>(?:<!\[CDATA\[)?([\s\S]*?)(?:\]\]>)?<\/title>/) || [])[1] || "";
    const link = (it.match(/<link>([\s\S]*?)<\/link>/) || [])[1] || "";
    const pub = (it.match(/<pubDate>([\s\S]*?)<\/pubDate>/) || [])[1] || "";
    const thumb = (it.match(/<media:thumbnail[^>]*url="([^"]+)"/) || [])[1] || "";
    const tm = title.match(/^(.*?) (\d{1,2})(?:st|nd|rd|th) (\w+) (\d{4}) Full Episode \| (.+)$/);
    const gm = link.match(/\/([a-f0-9]{16})\/?$/);
    if (!tm || !gm) continue;
    const path = link.trim().replace(/^https?:\/\/[^/]+/i, "");
    episodes.push({
      channel: tm[5].trim(),
      date: tm[2] + " " + tm[3] + " " + tm[4],
      episode: numbers[gm[1]] != null ? numbers[gm[1]] : null,
      guid: gm[1],
      link: "https://www.desitashan.su" + path,
      poster: thumb,
      pubDate: pub.trim(),
      show: tm[1].trim(),
    });
  }
  return episodes;
}

// --- Global search: ?search=<q> (25 Dec 2026, like Movies) ---
// Parallel across every source catalogue: WP skins, DTB mirrors,
// ZDK, list-host search pages. Merged/deduped episodes+shows,
// canonical episode links so existing FCFS race plays them.
function parseSearchTitle(t){ t=String(t||"").replace(/&#\d+;/g," ").replace(/&[a-z]+;/gi," ");
  t=String(t||"").replace(/&amp;/g,"&").replace(/&#0?39;|&apos;/g,"'").trim();
  let m=t.match(/^(.*?)\s+(\d{1,2})(?:st|nd|rd|th)?\s+([A-Za-z]+)\s+(\d{4})\b.*?(?:episode\s*(\d+))?/i);
  if(m) return {show:m[1].trim(),day:m[2],mon:m[3],year:m[4],episode:m[5]?Number(m[5]):null};
  m=t.match(/^(.*?)\s+(?:watch online\s+)?episode\s*(\d+)\b/i);
  if(m) return {show:m[1].replace(/\s+\d{1,2}(?:st|nd|rd|th)?\s+[A-Za-z]+\s+\d{4}.*$/i,"").trim(),episode:Number(m[2])};
  return {show:t.replace(/\s+(full episode|watch online|video episode).*$/i,"").trim(),episode:null};
}
const MON={january:1,february:2,march:3,april:4,may:5,june:6,july:7,august:8,september:9,october:10,november:11,december:12,jan:1,feb:2,mar:3,apr:4,jun:6,jul:7,aug:8,sep:9,sept:9,oct:10,nov:11,dec:12};
function ord(n){n=+n;return n+((n%10===1&&n%100!==11)?"st":(n%10===2&&n%100!==12)?"nd":(n%10===3&&n%100!==13)?"rd":"th");}
async function globalSearch(q){
  const jobs=[];
  const wpHosts=["https://gogoserial.cc","https://yodesitv.org.in","https://desiserialtv.co","https://yodesiserial.co",...DTB_HOSTS];
  for(const host of wpHosts) jobs.push((async()=>{
    const posts=await fetchJson(host+"/wp-json/wp/v2/posts?search="+encodeURIComponent(q)+"&per_page=20&_fields=slug,link,title,date",{},6000);
    return (Array.isArray(posts)?posts:[]).map(x=>({title:(x.title&&x.title.rendered)||"",slug:x.slug||"",date:x.date||""}));
  })().catch(()=>[]));
  jobs.push((async()=>{
    const posts=await fetchJson("https://zdkserials.site/wp-json/wp/v2/ps_episode?search="+encodeURIComponent(q)+"&per_page=20&_fields=slug,title,date",{},6000);
    return (Array.isArray(posts)?posts:[]).map(x=>({title:(x.title&&x.title.rendered)||"",slug:x.slug||"",date:x.date||""}));
  })().catch(()=>[]));
  for(const host of LIST_HOSTS.slice(0,3)) jobs.push((async()=>{
    const html=await fetchText(host+"/search.php?q="+encodeURIComponent(q),{},6000);
    return parseCategoryPage(html,host).map(e=>({title:e.title,slug:"",date:e.date,poster:e.poster,link:e.url,episode:e.episode}));
  })().catch(()=>[]));
  const all=(await Promise.all(jobs)).flat();
  const eps=new Map(), shows=new Map();
  for(const it of all){
    const p=parseSearchTitle(it.title); if(!p.show||p.show.length<2) continue;
    const showSlug=p.show.toLowerCase().replace(/[^a-z0-9]+/g,"-").replace(/^-+|-+$/g,"");
    if(!shows.has(showSlug)) shows.set(showSlug,{slug:showSlug,name:p.show,channel:"Other",poster:it.poster||""});
    else if(it.poster&&!shows.get(showSlug).poster) shows.get(showSlug).poster=it.poster;
    let day=p.day,mon=p.mon,year=p.year;
    if(!day&&it.date){const d=new Date(it.date); if(!isNaN(d)){day=d.getUTCDate();mon=d.toLocaleString("en",{month:"long",timeZone:"UTC"});year=d.getUTCFullYear();}}
    if(!day||!MON[String(mon).toLowerCase()]) continue;
    const monName=String(mon)[0].toUpperCase()+String(mon).slice(1).toLowerCase();
    const dateSlug=ord(day)+"-"+monName.toLowerCase()+"-"+year;
    const key=showSlug+"|"+dateSlug;
    if(eps.has(key)){ if(it.poster&&!eps.get(key).poster)eps.get(key).poster=it.poster; continue; }
    eps.set(key,{show:p.show,channel:"Other",date:day+" "+monName+" "+year,episode:p.episode||it.episode||null,
      guid:"s"+require("crypto").createHash("sha1").update(key).digest("hex").slice(0,16),
      link:it.link&&/desitashan/.test(it.link)?it.link:"https://www.desitashan.su/"+showSlug+"-"+dateSlug+"-full-episode-other/",
      poster:it.poster||"",pubDate:it.date||""});
  }
  // Relevance (1 Jan 2027): "bigg boss 19" returned Bigg Boss 20.
  // Every query token must appear in the show name; exact-name
  // matches rank first. Honest empty beats the wrong show.
  const qTokens=String(q||"").toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
  const nameTokens=(n)=>String(n||"").toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
  const matches=(n)=>{const t=nameTokens(n);return qTokens.every((x)=>t.includes(x));};
  const exact=(n)=>nameTokens(n).join(" ")===qTokens.join(" ");
  let epList=[...eps.values()].filter((e)=>matches(e.show));
  let showList=[...shows.values()].filter((x)=>matches(x.name));
  epList.sort((a,b)=>(exact(b.show)-exact(a.show))||(Date.parse(b.date)-Date.parse(a.date)));
  showList.sort((a,b)=>(exact(b.name)-exact(a.name))||a.name.localeCompare(b.name));
  // Placeholder filter: WP skins carry generated future/after-finale
  // posts (BB19 Ep105/106 Apr 2026, finale was 7 Dec 2025). For an
  // exact-match show, cross-check its real latest episode date via
  // list-host category pages; drop search eps >45d newer than that.
  for (const sh of showList.filter((x)=>exact(x.name)).slice(0,2)) {
    try {
      const pages = await Promise.all(LIST_HOSTS.slice(0,3).map((h)=>
        fetchText(h+"/category/"+sh.slug+"/",{},6000).then((html)=>parseCategoryPage(html,h)).catch(()=>[])));
      const real = pages.flat().map((e)=>Date.parse(e.date||"")).filter((t)=>!isNaN(t));
      if (real.length) { const latestReal = Math.max(...real);
        epList = epList.filter((e)=>!(exact(e.show) && Date.parse(e.date) > latestReal + 45*86400000)); }
    } catch (_) {}
  }
  epList = epList.filter((e)=>!(Date.parse(e.date) > Date.now() + 36*3600000));
  const episodes=epList.slice(0,60);
  return {episodes,shows:showList.slice(0,60),count:episodes.length};
}

// --- Catalog dedupe (1 Jan 2027 audit: 107 entries) ---
// The wider catalog unions WP categories by slug only, so one show
// filed under spelling variants (dilo/dilon, ganga mai/mayi,
// lakshmi-niwas/-01/-niwass, tumsetumtak/tumm-se-tum-tak) appeared
// 2-4 times, and channel categories (Colors TV, Star Plus, Zee TV,
// Sony TV/Sab, MTV India, Netflix) appeared as pseudo-shows whose
// "latest episode" is some other show. dedupeCatalogShows() groups
// by normalized name, drops exact channel matches, and keeps one
// slug per show: playable first, then highest count, then most
// servers/eps, then cleanest slug. Dropped variant slugs are kept
// in `aliases` so search/episode fallback can still reach episodes
// filed only under a variant. Numbered seasons stay separate
// (Pitch To Get Rich != Pitch To Get Rich 2, Mannat != Mannat 2):
// only the word "season" before a number is dropped, so
// "Kaun Banega Crorepati 18" == "... Season 18" == "... S18".
// No fuzzy/edit-distance merging: spelling variants that
// normalization cannot prove identical go in SHOW_NAME_ALIASES,
// each observed in the audit (episode titles confirm mannat ==
// mannat-harr-khushi-paane-ki and tum-dena-saath-mera ==
// o-humnava-tum-dena-saath-mera on the same date).
const CHANNEL_SLUGS = new Set([
  "colors-tv", "colorstv", "colorstv-hd", "mtv-india", "netflix",
  "sony-sab-tv", "sony-tv", "star-plus", "zee-tv", "zeetv",
  "sab-tv", "dangal-tv", "star-bharat", "sony-liv", "zee5",
  "hotstar", "jiohotstar", "voot", "mx-player", "prime-video",
  "amazon-prime-video",
]);
const CHANNEL_NAMES = new Set([
  "colors tv", "mtv india", "netflix", "sony sab tv", "sony tv",
  "star plus", "zee tv", "sab tv", "dangal tv", "star bharat",
  "sony liv", "zee5", "hotstar", "jiohotstar", "voot",
  "mx player", "prime video", "amazon prime video",
]);
// Normalized-name -> canonical normalized-name (audit-observed).
const SHOW_NAME_ALIASES = {
  "bareilly ke bacchan": "bareilly ke bachchan",
  "dilon ki ram leela": "dilo ki ram leela",
  "ganga mayi ki betiyan": "ganga mai ki betiyan",
  "kyunki rishton ke bhi roop badalte hain":
    "kyunki rishton ke bhi roop badalte hai",
  "oh humnava tum dena saath mera": "o humnava tum dena saath mera",
  "tum dena saath mera": "o humnava tum dena saath mera",
  "roadies rebirth": "mtv roadies rebirth",
  "sayoneee": "sayonee",
  "shubh shagun shehnaiyan": "shubh shagun shahnaiyaan",
  "mannat harr khushi paane ki": "mannat",
};
// Audit seed (1 Jan 2027, ~/workspace/serials-all/audit.json).
// The catalog endpoint itself has no playable field (WP categories
// carry only name/slug/count), so without this seed the highest-
// count slug wins even when it is the dead variant: Kaun Banega
// Crorepati Season 18 (count 24, 0 servers) over ...-18 (count 1,
// 3 servers), and ye-fitoor-tera (count 32, show 503) over
// yeh-fitoor-tera (count 7, 3 servers). Seeded unplayable variants
// rank last; a group is hidden only when EVERY variant is seeded
// unplayable (a new unknown variant revives it as unverified).
// Inconclusive audit results are deliberately NOT seeded
// (vasudha, sohni-aur-nahi-koi-honi, mann-sundar: servers=0 but
// definitive=false / 503) — they stay listed, marked unverified,
// because hiding on an inconclusive probe hides playable shows.
// The seed EXPIRES: after AUDIT_SEED_UNTIL it is ignored and
// seeded groups return as unverified until re-audited, so a show
// that gains a source is never hidden forever. Re-run the audit
// and refresh this seed before the expiry date.
const AUDIT_SEED_UNTIL = Date.parse("2027-01-15T00:00:00Z");
const AUDIT_PLAYABLE_SLUGS = new Set([
  "kaun-banega-crorepati-18", "yeh-fitoor-tera",
  // Resolver slug-variant fix (same audit) makes this play again.
  "tum-se-tum-tak",
]);
const AUDIT_UNPLAYABLE_SLUGS = new Set([
  // Dead variants of shows that play under another slug.
  "dilo-ki-ramleela", "dilo-ki-ram-leela-01",
  "gangamaikibetiyan", "ganga-mai-ki-betiyan-01",
  "ganga-mai-ki-betiyaan", "kaun-banega-crorepati-season-18",
  "kaun-banega-crorepati-s18", "koffee-with-karan-s9",
  "koffee-with-karan-season-9-hd", "lakshmi-niwas-01",
  "lakshmi-niwass", "mahadev-sons", "mannat-harr-khushi-paane-ki",
  "roadies-rebirth", "sa-re-ga-ma-pa-01",
  "the-great-indian-kapil-show-01", "tu-hi-re-dilmein",
  "vasuddha", "ye-fitoor-tera",
  // Whole shows with no playable source (definitive 0 servers),
  // plus show-endpoint 502/503 with 0 episodes listed.
  "andheron-ka-devta", "bigg-boss-20", "hamari-bhabhi-number-1",
  "ishq-junooni", "ishq-sarfira", "kaisi-teri-dillagi",
  "lock-upp-season-2", "mahek-tere-ishq-ki", "mann-atisundar",
  "mera-sindoor", "pati-brahmachari", "rimjhim",
]);
function normalizeShowName(name) {
  let s = String(name || "")
    .replace(/&amp;/gi, " and ").replace(/&/g, " and ")
    .toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9]+/g, " ").trim();
  let toks = s ? s.split(" ") : [];
  toks = toks.flatMap((t) => {
    const m = t.match(/^s(\d+)$/);
    return m ? ["season", m[1]] : [t];
  });
  toks = toks.filter((t, i) => t !== "hd" &&
    !(t === "season" && /^\d+$/.test(toks[i + 1] || "")));
  if (toks.length > 1 && toks[toks.length - 1] === "01") toks.pop();
  return toks.join(" ");
}
function canonicalShowKey(name) {
  const k = normalizeShowName(name);
  return SHOW_NAME_ALIASES[k] || k;
}
function isChannelShow(show) {
  return CHANNEL_SLUGS.has(String(show.slug || "").toLowerCase()) ||
    CHANNEL_NAMES.has(normalizeShowName(show.name));
}
function cleanSlugScore(show) {
  const slug = String(show.slug || "");
  let score = 0;
  if (/-01$/.test(slug)) score -= 3;
  if (/-hd$/.test(slug)) score -= 3;
  if (!slug.includes("-") && /\s/.test(String(show.name || ""))) score -= 2;
  if (/(.)\1\1/.test(slug)) score -= 1;
  return score;
}
// Pure + offline-testable. Input entries may carry audit fields
// (playable/servers/eps/definitive/verdict); production catalog
// entries carry only slug/name/count and rely on the audit seed.
// Returns { shows, hidden, droppedChannels, dedupedFrom }.
// `shows` is the render list; `hidden` is the honest no-source
// list (never render it); unverified shows carry playable:null.
function dedupeCatalogShows(rawShows, opts) {
  const now = (opts && opts.now) || Date.now();
  const seedLive = now < AUDIT_SEED_UNTIL;
  const bySlug = new Map();
  for (const s of rawShows || []) {
    if (!s || !s.slug || !s.name) continue;
    const prev = bySlug.get(s.slug);
    if (!prev || (s.count || 0) > (prev.count || 0)) bySlug.set(s.slug, s);
  }
  const droppedChannels = [];
  const groups = new Map();
  for (const s of bySlug.values()) {
    if (isChannelShow(s)) { droppedChannels.push(s.slug); continue; }
    const key = canonicalShowKey(s.name) || s.slug;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(s);
  }
  const playScore = (s) => {
    if (s.playable === true ||
        (seedLive && AUDIT_PLAYABLE_SLUGS.has(s.slug))) return 2;
    if ((s.playable === false && s.definitive === true) ||
        /^show-error:/.test(s.verdict || "") ||
        (seedLive && AUDIT_UNPLAYABLE_SLUGS.has(s.slug))) return 0;
    return 1; // unknown / inconclusive: never rank as dead
  };
  const shows = [], hidden = [];
  for (const [key, variants] of groups) {
    const ranked = [...variants].sort((a, b) =>
      playScore(b) - playScore(a) ||
      (b.count || 0) - (a.count || 0) ||
      (b.servers || 0) - (a.servers || 0) ||
      (b.eps || 0) - (a.eps || 0) ||
      cleanSlugScore(b) - cleanSlugScore(a) ||
      a.slug.localeCompare(b.slug));
    const winner = ranked[0];
    const anyPlayable = variants.some((s) => playScore(s) === 2);
    const allDead = variants.every((s) => playScore(s) === 0);
    const entry = {
      slug: winner.slug,
      name: String(winner.name).replace(/&amp;/gi, "&").trim(),
      count: winner.count || 0,
      aliases: ranked.slice(1).map((s) => s.slug),
      playable: anyPlayable ? true : allDead ? false : null,
    };
    if (allDead) {
      entry.hidden = true;
      entry.reason = "no playable source (2027-01-01 audit)";
      hidden.push(entry);
    } else {
      if (!anyPlayable) entry.unverified = true;
      shows.push(entry);
    }
  }
  shows.sort((a, b) => a.name.localeCompare(b.name));
  hidden.sort((a, b) => a.name.localeCompare(b.name));
  droppedChannels.sort();
  return { shows, hidden, droppedChannels, dedupedFrom: bySlug.size };
}

module.exports = async (req, res) => {
  if (req.method === "OPTIONS") {
    cors(res);
    res.statusCode = 204;
    return res.end();
  }
  // ?video= serves 2MB Range chunks to a playing <video> (many
  // requests per episode + seek bursts): generous scoped bucket.
  // Resolve/list/sub calls are one-per-tap: 60/min, burst 30.
  const isVideoProxy = !!(req.query && (req.query.video || req.query.stream || req.query.hls));
  const isCheck = !!(req.query && req.query.check);
  const isPosters = !!(req.query && req.query.posters);
  // Checks: a Latest grid (50) + show page (20+) verify in one burst;
  // the old shared 60/min bucket 429'd them, and the page retried
  // into stuck Checking / wrongly hidden episodes (6 Dec 2026).
  if (isVideoProxy || isCheck || isPosters
    ? rateLimited(req, 600, 120, isVideoProxy ? "video" : isPosters ? "posters" : "check")
    : rateLimited(req, 60, 30)) {
    res.setHeader("Retry-After", "60");
    return json(res, 429, { error: "Too many requests" });
  }

  // --- Subtitle proxy: ?sub=<encoded subtitle.php URL> ---
  if (req.query.sub) {
    let subUrl = req.query.sub;
    try {
      subUrl = decodeURIComponent(subUrl);
    } catch (_) {}
    if (!/^https:\/\/freezod\.com\/hls\/subtitle\.php\?/.test(subUrl)) {
      return json(res, 400, { error: "bad sub url" });
    }
    try {
      const vtt = await fetchText(subUrl, {}, TIMEOUT_MS);
      cors(res);
      res.statusCode = 200;
      res.setHeader("Content-Type", "text/vtt; charset=utf-8");
      res.setHeader("Cache-Control", "public, max-age=86400, s-maxage=604800, stale-while-revalidate=86400");
      return res.end(vtt);
    } catch (e) {
      return json(res, 502, { error: "Subtitles unavailable" });
    }
  }

  // --- HLS relay: ?hls=<encoded manifest/segment URL> ---
  // Server-side fetch (no Origin header) + manifest rewrite; see
  // HLS relay note above. Allowlisted stream hosts only.
  if (req.query.hls) {
    let hlsUrl = req.query.hls;
    try { hlsUrl = decodeURIComponent(hlsUrl); } catch (_) {}
    if (!hlsAllowed(hlsUrl)) return json(res, 400, { error: "hls url host not allowed" });
    try {
      const hdrs = upstreamHeadersFor(hlsUrl, req.headers.range);
      const got = await fetchRelayBuffered(hlsUrl, hdrs);
      if (!got) return json(res, 502, { error: "Video unavailable" });
      const { up, buf } = got;
      const ctype = up.headers.get("content-type") || "";
      const isManifest = /mpegurl/i.test(ctype) || buf.slice(0, 7).toString() === "#EXTM3U";
      if (isManifest) {
        cors(res);
        res.statusCode = 200;
        res.setHeader("Content-Type", "application/vnd.apple.mpegurl");
        res.setHeader("Cache-Control", "no-store");
        return res.end(rewriteManifest(buf.toString("utf8"), hlsUrl));
      }
      cors(res);
      res.statusCode = up.status === 206 ? 206 : 200;
      res.setHeader("Content-Type", ctype || "video/mp2t");
      res.setHeader("Content-Length", String(buf.length));
      const cr = up.headers.get("content-range");
      if (cr) res.setHeader("Content-Range", cr);
      res.setHeader("Accept-Ranges", "bytes");
      res.setHeader("Cache-Control", "public, max-age=0, s-maxage=86400, stale-while-revalidate=604800");
      res.setHeader("Vary", "Range");
      return res.end(buf);
    } catch (e) {
      return json(res, 502, { error: "Video unavailable" });
    }
  }

  // --- Server list: ?servers=1&url=<episode url>&part=N ---
  if (req.query.servers) {
    const sUrl = normalizeEpUrl(req.query.url || "");
    if (!/^https?:\/\/(www\.)?desitashan\.(su|com\.in|net)\//.test(sUrl)) {
      return json(res, 400, { error: "Bad episode link" });
    }
    try {
      const out = await withDeadline(listServers(sUrl, Math.max(1, parseInt(req.query.part || "1", 10) || 1)), 15000);
      return json(res, 200, out, { "Cache-Control": "no-store" });
    } catch (e) {
      return json(res, 200, { servers: [], winner: null, definitive: false, reason: "timeout" }, { "Cache-Control": "no-store" });
    }
  }

  // --- Same-invocation stream: ?stream=<episode url>&part=N ---
  // vkcdn5 links are IP-bound to the resolving invocation, so resolve
  // and fetch bytes in ONE invocation per Range request.
  if (req.query.stream) {
    try {
      const epUrl2 = normalizeEpUrl(decodeURIComponent(req.query.stream));
      const part2 = Math.max(1, parseInt(req.query.part || "1", 10) || 1);
      const CHUNK2 = 4 * 1024 * 1024;
      const rm2 = (req.headers.range || req.query.range || "").match(/bytes=(\d*)-(\d*)/);
      let start2 = rm2 && rm2[1] !== "" ? Number(rm2[1]) : 0;
      const suffix2 = rm2 && rm2[1] === "" && rm2[2] !== "" ? Number(rm2[2]) : 0;
      const end2 = rm2 && rm2[2] !== "" ? Number(rm2[2]) : start2 + CHUNK2 - 1;
      const capped2 = Math.min(end2, start2 + CHUNK2 - 1);
      const upRange2 = suffix2 ? "bytes=-" + suffix2 : "bytes=" + start2 + "-" + capped2;
      // Fast path: reuse resolve cached by check/prefetch (20m). If its
      // IP-bound link fails here, fall through to one fresh resolve.
      // No probe fetch, no whole-chunk buffering: peek first bytes,
      // validate, then pipe — first byte reaches browser immediately.
      if (req.query.alt) {
        for (const fn of [resolveViaZdk]) {
          try {
            const a2 = await withDeadline(fn(epUrl2, part2), 9000);
            if (a2 && a2.embed) { let l2=a2.video; if(!/autoplay/.test(l2))l2+=(l2.includes("?")?"&":"?")+"autoplay=1&muted=1"; return embedPlayerHtml(res, l2); }
          } catch (_) {}
        }
      }
      const ck2 = canonicalEpKey(epUrl2) + "|" + part2;
      const serverCode = /^[a-l]$/.test(req.query.server || "") ? req.query.server : null;
      const cached2 = RESOLVE_CACHE.get(ck2);
      const candidates = [];
      if (serverCode) {
        const sc = RESOLVE_CACHE.get(ck2 + "|" + serverCode);
        if (sc && Date.now() - sc.at < 20*60*1000) candidates.push(sc.alt);
        candidates.push("server"); // resolve only this source
      } else {
        if (cached2 && Date.now() - cached2.at < 20*60*1000) candidates.push(cached2.alt);
        candidates.push(null); // fresh resolve marker
      }
      for (let att = 0; att < candidates.length; att++) {
        let alt = candidates[att];
        if (!alt || alt === "server") {
          alt = serverCode
            ? await resolveOneSource(serverCode, epUrl2, part2)
            : await withDeadline(resolveFallbacks(epUrl2, part2), 15000);
          if (!serverCode) RESOLVE_CACHE.set(ck2, { at: Date.now(), alt });
        }
        if (alt.embed) {
          let loc = alt.video;
          const t0 = Math.floor(Number(req.query.t) || 0);
          if (!/autoplay/.test(loc)) {
            loc += (loc.includes("?") ? "&" : "?") + "autoplay=1&muted=1&auto=1&autostart=1";
          }
          return embedPlayerHtml(res, loc);
        }
        const useAlt = req.query.alt && alt.altVideo;
        const videoUrl2 = useAlt ? alt.altVideo : alt.video;
        const altStreamUrl = !useAlt
          ? "/api/entertainment?stream=" + encodeURIComponent(epUrl2) + "&part=" + part2 + "&alt=1" : "";
        if (alt.kind === "hls" || /\.m3u8/.test(videoUrl2)) { return hlsPlayerHtml(res, "?hls=" + encodeURIComponent(videoUrl2), null, req.query.t, altStreamUrl); }
        if (!req.query.raw && !req.headers.range) {
          // Worker fetch strips Range to streamlock (seek returned
          // chunk 0, freeze); Azure node fetch honors it. Route
          // proxied MP4 raw bytes via Azure host.
          const rawBase = /\.streamlock\.net$/.test((()=>{try{return new URL(videoUrl2).hostname}catch(_){return ""}})()) ? "https://minter.balenshah.tech" : "";
          const rawUrl = rawBase + "/api/entertainment?stream=" + encodeURIComponent(epUrl2) + "&part=" + part2
            + (serverCode ? "&server=" + serverCode : "") + (req.query.alt ? "&alt=1" : "") + "&raw=1";
          // Transfer trim (21 Dec 2026, Vercel 90%): do NOT pipe
          // episode bytes through Vercel when the browser can play
          // the source directly. MegaPlays MP4 serves 206 + CORS *
          // with Origin/Referer present (verified live, 162MB ep);
          // only its HLS variant 403s on Origin and needs the relay.
          // Probe 1KB server-side to classify MP4 vs HLS manifest,
          // hand MP4 to the player as direct src (bytes flow
          // source->browser, zero Vercel transfer), keep the raw
          // proxy as automatic fallback if direct playback errors.
          // vkcdn5 is IP-bound to the resolving invocation: proxy.
          let directHost = "";
          try { directHost = new URL(videoUrl2).hostname; } catch (_) {}
          if (!needsProxyHost(directHost)) {
            try {
              const probe = await fetchUpstreamParallel(videoUrl2, upstreamHeadersFor(videoUrl2, "bytes=0-1023"));
              if (probe && (probe.ok || probe.status === 206) && probe.body) {
                const pr = probe.body.getReader();
                const pf = await pr.read();
                const phead = pf.value ? Buffer.from(pf.value) : Buffer.alloc(0);
                try { await pr.cancel(); } catch (_) {}
                if (phead.slice(0, 7).toString() === "#EXTM3U" || /mpegurl/i.test(probe.headers.get("content-type") || "")) {
                  return hlsPlayerHtml(res, "?hls=" + encodeURIComponent(videoUrl2), null, req.query.t, altStreamUrl);
                }
                if (phead.length >= 8 && phead.slice(4, 8).toString() === "ftyp") {
                  return nativePlayerHtml(res, videoUrl2, req.query.t, rawUrl);
                }
              }
            } catch (_) { /* probe failed: fall through to proxy player */ }
          }
          return nativePlayerHtml(res, rawUrl, req.query.t);
        }
        let up2 = await fetchUpstreamParallel(videoUrl2, upstreamHeadersFor(videoUrl2, upRange2));
        if (!up2 || (!up2.ok && up2.status !== 206) || !up2.body) { if (att < candidates.length-1) { if (!serverCode) RESOLVE_CACHE.delete(ck2); else RESOLVE_CACHE.delete(ck2 + "|" + serverCode); continue; } return streamErrorHtml(res); }
        const reader = up2.body.getReader();
        const first = await reader.read();
        const head = first.value ? Buffer.from(first.value) : Buffer.alloc(0);
        const crm2 = (up2.headers.get("content-range") || "").match(/bytes (\d+)-/);
        if (crm2) start2 = Number(crm2[1]);
        // HLS manifest behind a token URL (MegaPlays 480p/720p):
        // serve the hls.js player page relaying via ?hls= instead
        // of rejecting the manifest text as not-MP4 (BB20 Ep73).
        if (head.slice(0, 7).toString() === "#EXTM3U" || /mpegurl/i.test(up2.headers.get("content-type") || "")) {
          // Embed the manifest just fetched (segments rewritten to
          // absolute relay URLs) so hls.js need not re-fetch it
          // through the flaky upstream a second time.
          let mtext = head.toString("utf8");
          for (;;) { const { done, value } = await reader.read(); if (done) break; if (value) mtext += Buffer.from(value).toString("utf8"); }
          const host = String(req.headers["x-forwarded-host"] || req.headers.host || "");
          const prefix = /^[a-z0-9.-]+$/i.test(host) ? "https://" + host + "/api/entertainment" : "";
          return hlsPlayerHtml(res, "?hls=" + encodeURIComponent(videoUrl2),
            prefix ? rewriteManifest(mtext, videoUrl2, prefix) : null, req.query.t, altStreamUrl);
        }
        const isVideo = head.length >= 8 && (start2 !== 0 || head.slice(4,8).toString() === "ftyp");
        if (!isVideo) { try{await reader.cancel();}catch(_){} if (att < candidates.length-1) { if (!serverCode) RESOLVE_CACHE.delete(ck2); else RESOLVE_CACHE.delete(ck2 + "|" + serverCode); continue; } return streamErrorHtml(res); }
        const tm2 = (up2.headers.get("content-range") || "").match(/\/(\d+)\s*$/);
        const total2 = tm2 ? Number(tm2[1]) : null;
        // Upstream (streamlock) ignores Range end and returns to EOF;
        // writing it all queues hundreds of MB in the Worker shim and
        // truncates/freezes on seek. Cap to the requested chunk.
        const want2 = Math.max(0, capped2 - start2 + 1);
        cors(res); res.statusCode = 206;
        res.setHeader("Content-Type", "video/mp4");
        res.setHeader("Accept-Ranges", "bytes");
        res.setHeader("Content-Length", String(want2));
        if (total2) res.setHeader("Content-Range", "bytes " + start2 + "-" + capped2 + "/" + total2);
        // CDN-cache range chunks (20 Dec 2026 transfer trim):
        // episode bytes are identical for every viewer, so repeat
        // views/seeks skip origin transfer. Vary: Range keys each
        // chunk separately.
        res.setHeader("Cache-Control", "public, max-age=0, s-maxage=86400, stale-while-revalidate=604800");
        res.setHeader("Vary", "Range");
        let sent2 = 0;
        const writeCap = async (buf) => { if (sent2 >= want2) return; const slice = buf.subarray(0, want2 - sent2); sent2 += slice.length; const r = res.write(slice); if (r && r.then) await r; };
        await writeCap(head);
        while (sent2 < want2) { const { done, value } = await reader.read(); if (done) break; if (value) await writeCap(Buffer.from(value)); }
        try { await reader.cancel(); } catch (_) {}
        return res.end();
      }
    } catch (e) { try { return streamErrorHtml(res); } catch(_){} }
  }

  // --- Video Range proxy: ?video=<encoded Yandex MP4 URL> ---
  // The Yandex host returns `Content-Disposition: attachment` (and 403s
  // on ANY Referer), which makes a browser <video> fail with
  // "Unable to play media" even though the bytes are a valid MP4.
  // This proxy re-serves the same bytes with clean headers so the
  // <video> element can play them: Content-Type video/mp4, no
  // Content-Disposition, proper Range support. The browser's own Range
  // header is forwarded (capped to 2 MB per response so no single
  // serverless invocation streams a whole ~80 MB file). Only Yandex
  // Disk URLs are accepted, so this cannot be used as an open proxy.
  if (req.query.video) {
    let videoUrl = req.query.video;
    try {
      videoUrl = decodeURIComponent(videoUrl);
    } catch (_) {}
    let host = "";
    try {
      host = new URL(videoUrl).hostname;
    } catch (_) {}
    if (host !== "mds.storage.yandex.net" && !/\.vkcdn5\.com$/.test(host) &&
        !/\.streamlock\.net$/.test(host) && !/\.googlevideo\.com$/.test(host)) {
      return json(res, 400, { error: "video url host not allowed" });
    }
    const CHUNK = 2 * 1024 * 1024; // 2 MB max per response
    // Parse the incoming Range (e.g. "bytes=12345-" or "bytes=12345-99999").
    const inRange = req.headers.range || "";
    const rm = inRange.match(/bytes=(\d+)-(\d*)/);
    const start = rm ? Number(rm[1]) : 0;
    const end = rm && rm[2] !== "" ? Number(rm[2]) : start + CHUNK - 1;
    const cappedEnd = Math.min(end, start + CHUNK - 1);
    try {
      const ctrl = new AbortController();
      const t = setTimeout(() => ctrl.abort(), 9000);
      let up;
      try {
        up = await fetch(videoUrl, {
          headers: upstreamHeadersFor(videoUrl, "bytes=" + start + "-" + cappedEnd),
          signal: ctrl.signal,
        });
      } finally {
        clearTimeout(t);
      }
      if (!up.ok && up.status !== 206) {
        return json(res, 502, { error: "upstream HTTP " + up.status });
      }
      // Work out the total size from Content-Range ("bytes a-b/total").
      const upRange = up.headers.get("content-range") || "";
      const tm = upRange.match(/\/(\d+)\s*$/);
      const total = tm ? Number(tm[1]) : null;
      const buf = Buffer.from(await up.arrayBuffer());
      const realEnd = start + buf.length - 1;
      cors(res);
      res.statusCode = 206;
      res.setHeader("Content-Type", "video/mp4");
      res.setHeader("Accept-Ranges", "bytes");
      res.setHeader("Content-Length", String(buf.length));
      if (total !== null) {
        res.setHeader("Content-Range", "bytes " + start + "-" + realEnd + "/" + total);
      }
      res.setHeader("Cache-Control", "public, max-age=0, s-maxage=86400, stale-while-revalidate=604800");
      res.setHeader("Vary", "Range");
      return res.end(buf);
    } catch (e) {
      return json(res, 502, { error: "Video unavailable" });
    }
  }

  // --- Show posters batch: ?posters=<slug,slug,...> (max 40) ---
  // All-shows cards only had posters for shows in the latest-50
  // feed (46/215); the rest waited on per-card Cinemeta lookups
  // that miss most daily soaps (18 Dec 2026 banner fix). Every
  // show's own category page carries a poster, so resolve them
  // here in parallel batches: site ajax API first, category page
  // fallback, slug aliases included. Long CDN cache — posters
  // change rarely; a degraded batch never poisons the cache
  // (only found posters are returned, misses retry next day).
  if (req.query.posters) {
    const slugs = String(req.query.posters).split(",")
      .map((s) => s.trim().replace(/^\/+|\/+$/g, ""))
      .filter((s) => /^[a-z0-9][a-z0-9\-\/]*[a-z0-9]$/.test(s) && !s.includes(".."))
      .slice(0, 40);
    if (!slugs.length) return json(res, 400, { error: "bad posters slugs" });
    async function posterFor(slug) {
     for (const host of LIST_HOSTS.slice(0, 3)) {
      const tails = slugVariants(slug.split("/").pop());
      for (const tail of tails) {
        try {
          const api = await fetchJson(
            host + "/ajax_posts.php?category=" +
              encodeURIComponent(tail) + "&page=1", {}, 3500);
          if (api && typeof api.posts === "string" && !api.posts.includes("empty-state")) {
            const eps = parseCategoryPage(api.posts, host);
            const hit = eps.find((e) => e.poster);
            if (hit) return hit.poster;
          }
        } catch (_) { /* try category page */ }
        try {
          const html = await fetchText(
            host + "/category/" + tail + "/", {}, 4000);
          const eps = parseCategoryPage(html, host);
          const hit = eps.find((e) => e.poster);
          if (hit) return hit.poster;
        } catch (_) { /* next variant */ }
      }
      // Channel-qualified slug as given (flat tail 404s for some).
      if (slug.includes("/")) {
        try {
          const html = await fetchText(
            host + "/category/" + slug + "/", {}, 4000);
          const eps = parseCategoryPage(html, host);
          const hit = eps.find((e) => e.poster);
          if (hit) return hit.poster;
        } catch (_) {}
      }
     }
      return "";
    }
    const posters = {};
    let idx = 0;
    async function worker() {
      while (idx < slugs.length) {
        const slug = slugs[idx++];
        const p = await posterFor(slug).catch(() => "");
        if (p) posters[slug] = p;
      }
    }
    await Promise.all(Array.from({ length: Math.min(8, slugs.length) }, worker));
    return json(res, 200, { posters }, {
      "Cache-Control": "public, max-age=0, s-maxage=86400, stale-while-revalidate=604800",
    });
  }


  if (req.query.search) {
    const q=String(req.query.search).trim().slice(0,80);
    if(q.length<2) return json(res,200,{episodes:[],shows:[],count:0});
    try{ return json(res,200,await withDeadline(globalSearch(q),12000),
      {"Cache-Control":"public, max-age=0, s-maxage=300, stale-while-revalidate=600"}); }
    catch(e){ return json(res,200,{episodes:[],shows:[],count:0}); }
  }

  // --- Latest episodes: ?latest=1 ---
  // Returns the freshest 50 episodes straight from the live RSS feed,
  // so the page always shows new episodes without any scheduled job or
  // file update. The feed has no episode numbers, so they are taken
  // from the homepage's episode cards (guid -> number); the episode
  // page itself is NOT used for numbers (its first episode-number
  // belongs to a "latest episodes" sidebar, so every show would
  // inherit the newest show's number). If a number cannot be found
  // it stays null (the page handles null).
  if (req.query.latest) {
    // Self-healing: feed+homepage in parallel per host, failover
    // across same-platform skins, CDN cache 2m, last-good fallback.
    for (const host of LIST_HOSTS) {
      try {
        const [feedXml, home] = await Promise.all([
          fetchText(host + "/feed.xml", {}, 4500),
          fetchText(host + "/", {}, 4500).catch(() => ""),
        ]);
        const numbers = {};
        const blocks = home.match(/<article class="(?:spotlight-item|card has-date)"[^>]*>[\s\S]*?<\/article>/g) || [];
        for (const b of blocks) {
          const href = b.match(/<a href="\/[^"]+\/([a-f0-9]{16})\//);
          const num = b.match(/episode-number-card"[^>]*>Episode (\d+)</);
          if (href && num) numbers[href[1]] = Number(num[1]);
        }
        const episodes = parseLatestFeed(feedXml, numbers);
        if (episodes.length < 20) continue; // degraded/gated: next host
        const payload = {
          episodes: episodes.slice(0, 50),
          generated_at: new Date().toISOString(),
          source: host + "/feed.xml",
        };
        LAST_LATEST = { at: Date.now(), payload };
        return json(res, 200, payload, {
          "Cache-Control": "public, max-age=0, s-maxage=120, stale-while-revalidate=600",
        });
      } catch (_) { /* next host */ }
    }
    if (LAST_LATEST && Date.now() - LAST_LATEST.at < 6 * 3600 * 1000) {
      return json(res, 200, { ...LAST_LATEST.payload, stale: true }, {
        "Cache-Control": "public, max-age=0, s-maxage=60, stale-while-revalidate=600",
      });
    }
    return json(res, 502, { error: "Could not load latest episodes" });
  }

  // --- Wider catalog: ?catalog=1 (30 Dec 2026) ---
  // Union of show categories across every WP serial host (107 raw
  // categories 1 Jan 2027 -> 68 shows after dedupe/channel drop,
  // 55 listed + 13 hidden no-source). Frontend merges .shows
  // into All Shows; never render .hidden.
  if (req.query.showcatalog) {
    const hosts = ["https://desiserialtv.co","https://yodesiserial.co",
      "https://gogoserial.cc","https://yodesitv.org.in",...DTB_HOSTS];
    if (globalThis.__showCatalog && Date.now() - globalThis.__showCatalog.at < 3600000)
      return json(res, 200, globalThis.__showCatalog.data,
        { "Cache-Control": "public, max-age=0, s-maxage=3600, stale-while-revalidate=86400" });
    const shows = new Map();
    await Promise.all(hosts.map(async (host) => {
      // Categories paginate at 100; shows beyond page 1 were
      // missing from All Shows (1 Jan 2027 audit).
      for (let pg = 1; pg <= 3; pg++) {
        try {
          const cats = await fetchJson(host + "/wp-json/wp/v2/categories?per_page=100&page=" + pg + "&_fields=name,slug,count", {}, 6000);
          if (!Array.isArray(cats) || !cats.length) break;
          for (const c of cats) {
            if (!c || !c.slug || !(c.count > 0)) continue;
            const prev = shows.get(c.slug);
            // Same slug on several hosts: keep the highest count,
            // not whichever host answered first (dedupe ranking
            // compares counts across spelling variants).
            if (!prev || c.count > prev.count)
              shows.set(c.slug, { slug: c.slug, name: c.name, count: c.count });
          }
          if (cats.length < 100) break;
        } catch (_) { break; }
      }
    }));
    // Dedupe spelling variants + drop channel pseudo-shows +
    // hide audit-proven no-source shows (see dedupeCatalogShows).
    // Frontend renders catalogData.shows only; .hidden is the
    // honest no-source list, .droppedChannels for debugging.
    const catalogData = { catalogVersion: 2,
      ...dedupeCatalogShows([...shows.values()]) };
    // Never cache an empty catalog: one bad-egress hour poisoned
    // All Shows for an hour (live: 0 shows, 1 Jan 2027).
    if (catalogData.shows.length)
      globalThis.__showCatalog = { at: Date.now(), data: catalogData };
    return json(res, 200, catalogData,
      { "Cache-Control": "public, max-age=0, s-maxage=3600, stale-while-revalidate=86400" });
  }

  // --- Show episodes: ?show=<category slug>&page=<n> ---
  // e.g. ?show=star-plus/anupama  or  ?show=bigg-boss-19  (page 1 default)
  // Automatic (26 Nov 2026): the site's own API (ajax_posts.php) is tried
  // first — it returns a show's episode cards as JSON, no page scrape
  // needed. It only answers for channels and brand-new shows, though
  // (tested live 26 Nov: star-plus, dil-ki-bewafaiyaan and
  // kyunki-rishton-ke-bhi-roop-badalte-hai answer; anupama, kumkum-bhagya,
  // yeh-rishta-kya-kehlata-hai, jhanak come back empty), so the category
  // page is the fallback and keeps every show working.
  if (req.query.show) {
    const slug = String(req.query.show).replace(/^\/+|\/+$/g, "");
    if (!/^[a-z0-9][a-z0-9\-\/]*[a-z0-9]$/.test(slug) || slug.includes("..")) {
      return json(res, 400, { error: "bad show slug" });
    }
    const pageNum = Math.max(1, Number(req.query.page) || 1);
    const catPath =
      "/category/" + slug + (pageNum > 1 ? "/page/" + pageNum + "/" : "/");
    try {
      let episodes = [];
      let hasMore = false;
      // 1) Site's own API (last slug segment — the API's categories are
      //    flat: "star-plus", "dil-ki-bewafaiyaan", not "star-plus/anupama").
      //    Short timeout so a slow API still leaves room for the fallback
      //    inside Vercel Hobby's 10s limit.
      const apiSlug = slug.split("/").pop();
      // Race EVERY catalogue family in parallel (1 Jan 2027 audit:
      // bare slugs skipped LIST_HOSTS, so 17/24 sampled catalog
      // shows 502'd — Bigg Boss 19 exists on the listing skins but
      // not on WP hosts, and vice versa for other shows). First
      // non-empty answer wins; posters/guid links preferred when
      // both answer, so list legs get a short head start only.
      const ord = (n) => n + (n%10===1&&n%100!==11?"st":n%10===2&&n%100!==12?"nd":n%10===3&&n%100!==13?"rd":"th");
      const listJobs = LIST_HOSTS.map(async (host) => {
        for (const variant of slugVariants(apiSlug)) {
          try {
            const api = await fetchJson(
              host + "/ajax_posts.php?category=" +
                encodeURIComponent(variant) + "&page=" + pageNum, {}, 4000);
            if (api && typeof api.posts === "string" && !api.posts.includes("empty-state")) {
              const eps = parseCategoryPage(api.posts, host);
              if (eps.length) return { episodes: eps, hasMore: /\/page\/\d+\//.test(api.pagination || "") && /rel="next"|>Next</.test(api.pagination || "") };
            }
          } catch (_) {}
          try {
            const html = await fetchText(host + "/category/" + variant + (pageNum > 1 ? "/page/" + pageNum + "/" : "/"), {}, 4500);
            const eps = parseCategoryPage(html, host)
              .filter((e) => (e.link || "").includes("/" + variant + "-"));
            if (eps.length) return { episodes: eps, hasMore: /\/page\/\d+\//.test(html) && /rel="next"|>Next</.test(html) };
          } catch (_) {}
        }
        throw new Error("none");
      });
      const wpHosts = ["https://desiserialtv.co","https://yodesiserial.co",
        "https://gogoserial.cc","https://yodesitv.org.in",...DTB_HOSTS];
      const wpJobs = wpHosts.map(async (host) => {
        const eps = [];
        for (const variant of slugVariants(apiSlug)) {
          try {
            const cats = await fetchJson(host + "/wp-json/wp/v2/categories?slug=" + encodeURIComponent(variant) + "&_fields=id", {}, 5000);
            if (!Array.isArray(cats) || !cats.length) continue;
            const posts = await fetchJson(host + "/wp-json/wp/v2/posts?categories=" + cats[0].id +
              "&per_page=20&page=" + pageNum + "&_fields=slug,date,title", {}, 6000);
            for (const post of (Array.isArray(posts) ? posts : [])) {
              const dm = String(post.slug||"").match(/(\d+)(?:st|nd|rd|th)-([a-z]+)-(\d{4})/i);
              if (!dm) continue;
              const dateSlug = dm[1] + ord(Number(dm[1])).slice(String(dm[1]).length) + "-" + dm[2].toLowerCase() + "-" + dm[3];
              const d = new Date(post.date);
              eps.push({
                show: variant, channel: "Other",
                date: isNaN(d) ? "" : d.toLocaleDateString("en-GB",{day:"numeric",month:"long",year:"numeric"}),
                episode: null,
                // Unique per episode: slug.slice(0,15) collided for
                // every episode of long-named shows (guid bug).
                guid: "w" + require("crypto").createHash("sha1").update(variant + "|" + dateSlug).digest("hex").slice(0, 16),
                link: "https://www.desitashan.su/" + variant + "-" + dateSlug + "-full-episode-other/",
                url: "https://www.desitashan.su/" + variant + "-" + dateSlug + "-full-episode-other/",
                title: (post.title && post.title.rendered) || "",
              });
            }
            if (eps.length) return { episodes: eps, hasMore: eps.length >= 20 };
          } catch (_) {}
        }
        throw new Error("none");
      });
      try {
        const winner = await Promise.any([...listJobs, ...wpJobs]);
        episodes = winner.episodes; hasMore = winner.hasMore;
      } catch (_) { episodes = []; }
      if (!episodes.length) throw new Error("no episodes on any list host");
      // Newest first, whichever path supplied the episodes: the API
      // returns its cards oldest-first (Dil Ki showed 24/25/26 Nov),
      // while the category page is newest-first — the show page
      // treats episodes[0] as the latest (header + Play latest).
      episodes.sort(function (a, b) {
        const ta = Date.parse(a.date || "");
        const tb = Date.parse(b.date || "");
        return (isNaN(tb) ? -Infinity : tb) - (isNaN(ta) ? -Infinity : ta);
      });
      return json(res, 200, { show: slug, page: pageNum, episodes, hasMore }, { "Cache-Control": "public, max-age=0, s-maxage=300, stale-while-revalidate=600" });
    } catch (e) {
      return json(res, 502, { error: "Could not load episodes" });
    }
  }

  // --- Playability check: ?check=1&url=<episode URL> ---
  // Fast "does this episode exist on any fallback?" check (30 Nov
  // 2026), so the page only lists episodes that can actually play.
  // Returns { playable: true, source } or { playable: false }.
  // "unknown" means the check was inconclusive (a source fetch
  // errored/timed out) — the page keeps the episode in that case.
  if (req.query.check) {
    const checkUrl = req.query.url;
    if (!checkUrl || !/^https?:\/\/(www\.)?desitashan\.(su|com\.in|net)\//.test(checkUrl)) {
      return json(res, 400, { error: "Bad episode link" });
    }
    try {
      const src = await checkPlayable(checkUrl);
      if (src === "unknown") return json(res, 200, { playable: null }, { "Cache-Control": "no-store" });
      return json(res, 200, { playable: true, source: src },
        { "Cache-Control": "public, max-age=0, s-maxage=600, stale-while-revalidate=300" });
    } catch (e) {
      return json(res, 200, { playable: false },
        { "Cache-Control": "no-store" });
    }
  }

  // --- Episode resolve: ?url=<episode URL>&part=<1|2|3> ---
  const epUrl = normalizeEpUrl(req.query.url);
  if (!epUrl || !/^https?:\/\/(www\.)?desitashan\.(su|com\.in|net)\//.test(epUrl)) {
    return json(res, 400, { error: "Bad episode link" });
  }
  const part = Math.max(1, Number(req.query.part) || 1);

  // Speed fix (8 Dec 2026): Freezod chain is Turnstile-gated since
  // 30 Nov, so trying it first burned ~3.5s on every click before
  // the fallback race even started. Go straight to fallbacks, and
  // serve the check-warmed result instantly when present.
  // needsProxy legs (alt-j streamlock Referer, alt-k IP-bound
  // googlevideo) must not hand the raw URL to a browser: rewrite
  // to the ?video proxy. The cached alt keeps the raw URL for the
  // ?stream pipe; only the JSON copy is rewritten.
  const publicAlt = (alt) => {
    if (!alt || !alt.needsProxy) return alt;
    const host = String(req.headers["x-forwarded-host"] || req.headers.host || "");
    const prefix = /^[a-z0-9.-]+$/i.test(host) ? "https://" + host : "";
    const proxied = prefix + "/api/entertainment?video=" + encodeURIComponent(alt.video);
    const { needsProxy, kind, ...pub } = alt;
    return { ...pub, video: proxied, playUrl: proxied };
  };
  const rHit = RESOLVE_CACHE.get(canonicalEpKey(epUrl) + "|" + part);
  if (rHit && Date.now() - rHit.at < 20 * 60 * 1000) {
    return json(res, 200, publicAlt(rHit.alt), { "Cache-Control": "public, max-age=0, s-maxage=300, stale-while-revalidate=120" });
  }
  try {
    throw new Error("freezod gated");
    // 1. Episode page -> getlink.php URL with v/part2/.../partN tokens.
    const page = await fetchText(epUrl, {}, 3500);
    const glMatch = page.match(
      /freezod\.searchping\.com\/desitashan\/getlink\.php\?[^"'<>\s]+/
    );
    if (!glMatch) throw new Error("no getlink.php on episode page");
    const glUrl = "https://" + glMatch[0].replace(/&amp;/g, "&");
    const glParams = new URL(glUrl).searchParams;
    // v = Part 1; part2..partN = the rest. Read every partN param the
    // source offers (most episodes: 3; Bigg Boss 20: 7; KBC 17: 5).
    const tokens = { 1: glParams.get("v") };
    for (let n = 2; n <= 20; n++) {
      const t = glParams.get("part" + n);
      if (t) tokens[n] = t;
    }
    const parts = Object.keys(tokens).map(Number).sort((a, b) => a - b);
    if (!tokens[part]) {
      return json(res, 404, { error: "part " + part + " not available", parts });
    }

    // 2. getlink.php (desitashan Referer) -> ve token.
    const glPage = await fetchText(glUrl, { Referer: epUrl });
    const veMatch = glPage.match(/name="ve" value="([^"]+)"/);
    if (!veMatch) throw new Error("no ve token in getlink.php");
    const ve = veMatch[1];

    // 3. POST ve -> article URL.
    const pubRes = await fetch(PUBLISHED, {
      method: "POST",
      headers: {
        "User-Agent": UA,
        Accept: "application/json",
        "Content-Type": "application/x-www-form-urlencoded;charset=UTF-8",
        Referer: "https://freezod.searchping.com/",
      },
      body: "ve=" + encodeURIComponent(ve),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!pubRes.ok) throw new Error("published HTTP " + pubRes.status);
    const pub = await pubRes.json();
    if (!pub.target) throw new Error("no target in published response");
    const articleUrl = pub.target;

    // 4. media_meta.php -> signed play.php + subtitles.
    const metaUrl =
      FREEZOD +
      "/hls/media_meta.php?v=" +
      encodeURIComponent(tokens[part]) +
      "&embed_url=" +
      encodeURIComponent(articleUrl) +
      "&type=player";
    const meta = await fetchJson(metaUrl, { Referer: articleUrl });
    if (!meta.source || !meta.source.file) throw new Error("no source in media_meta");
    const playUrl = FREEZOD + "/hls/" + meta.source.file;
    const subtitles = (meta.tracks || []).map((t) => ({
      label: t.label || "English",
      lang: t.srclang || "en",
      url: FREEZOD + "/hls/" + t.file,
    }));

    // 5. Follow the play.php -> Yandex redirect server-side (see note
    // above) so the browser loads the final MP4 directly, with no
    // Referer, instead of following a redirect that would attach one.
    let video = playUrl;
    try {
      video = await followRedirect(playUrl);
    } catch (_) {
      // If the redirect read fails, fall back to the play.php URL.
    }

    return json(res, 200, {
      title: meta.source.title || "",
      video,
      playUrl,
      subtitles,
      parts,
      part,
    });
  } catch (e) {
    // Desi Tashan is gated (Turnstile) since 30 Nov 2026, so step 1
    // fails for every episode — race the fallbacks (SerialHub/Bunny
    // + YoDesi/MegaPlays 720p, Vkspeed 360p staggered) instead of
    // trying them serially, which stacked their timeouts past the
    // function limit on dead episodes (6 Dec 2026).
    try {
      const alt = await withDeadline(resolveFallbacks(epUrl, part), 15000);
      RESOLVE_CACHE.set(canonicalEpKey(epUrl) + "|" + part, { at: Date.now(), alt });
      if (part === 1) CHECK_CACHE.set(canonicalEpKey(epUrl), { at: Date.now(), src: alt.source });
      return json(res, 200, publicAlt(alt), { "Cache-Control": "public, max-age=0, s-maxage=300, stale-while-revalidate=120" });
    } catch (e2) {
      // Only a definitive all-sources-absent verdict may poison
      // the check cache; deadline/inconclusive is transient and
      // must never make a playable episode read unavailable.
      const definitive = !!(e2 && !e2.inconclusive && e2.message !== "deadline" && !e2.parts);
      if (part === 1 && definitive) CHECK_CACHE.set(canonicalEpKey(epUrl), { at: Date.now(), src: null });
      if (e2 && e2.parts) {
        return json(res, 404, { error: "part " + part + " not available", parts: e2.parts, definitive: false });
      }
      return json(res, 502, {
        error: "Could not play this episode yet. Please try again later.",
        definitive,
      }, { "Cache-Control": "no-store" });
    }
  }
};

// Offline test hooks (catalog dedupe audit).
module.exports.dedupeCatalogShows = dedupeCatalogShows;
module.exports.normalizeShowName = normalizeShowName;
