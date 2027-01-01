// vercel-stream.js — Vercel serverless minter for Aayush TV (free Hobby tier).
//
// Deploy as api/stream.js in a Vercel project (imported from a Git repo).
// WHY: GitHub Pages has no server, so it cannot call techjail's
// getlink.php itself (no CORS headers on getlink.php). This function
// runs on Vercel's free tier, calls getlink.php from Vercel's network,
// and returns the stream URL as JSON with CORS open, so the Pages
// site can call it from the browser.
//
// ENDPOINT: GET https://<project>.vercel.app/api/stream?id=<techjail id>
//   -> 200 {"url": "http://202.166.192.x/.../playlist.m3u8"} on success
//   -> 400 on invalid id, 502 if getlink.php fails or is blocked
//
// SAFETY: only calls getlink.php (a public, unauthenticated endpoint
// the Android app itself calls). No secrets, no shell, no storage.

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

const DDMINT = new Map(); // slug -> {at, token, k, manifest}
export default async function handler(req, res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  if (req.method !== "GET" && req.method !== "OPTIONS" && !(req.method === "POST" && (req.query.ddredeem || req.query.ddmint || req.query.vsproxy || req.query.nxapi || req.query.vrproxy))) return res.status(405).json({error:"method not allowed"});
  if (req.method === "OPTIONS") {
    return res.status(204).end();
  }
  // One mint per channel tap (plus player retries): generous
  // 180/min/IP, burst 60.
  if (rateLimited(req, 180, 60)) {
    res.setHeader("Retry-After", "60");
    return res.status(429).json({ error: "Too many requests" });
  }
  // Official YouTube live resolver (13 Dec 2026): techjail shut down,
  // Nepali channels stream live on their official YouTube channels.
  // Channel live_stream embeds fail when multiple lives exist, so
  // resolve the current live video id from @handle/live.
  if (req.query.ytlive) {
    // kantipurtvhd verified official 18 Dec 2026: vanity
    // @KantipurTVHD, channel "Kantipur TV HD", ekantipur links.
    // 19 Dec 2026: +10 official Nepali handles (News24,
    // Sagarmatha, Janata, NTV News/Plus, Galaxy 4K, Kantipur
    // Max, Yoho, Business Plus, Global), oEmbed-author verified
    // on their own videos; programme-live only, none live at
    // the 00:55 NPT probe. Author check below still applies.
    const HANDLES = { ap1hdtelevision:1, himalayatvnepal:1, nepaltelevision:1, primetelevisionhd:1, imagetvchannel:1, avenueskhabar:1, mountaintvofficial:1, kantipurtvhd:1, news24tvchannel:1, sagarmathatvnepal:1, janatatelevisionn:1, ntvnewsnepal:1, ntvplusnepal:1, galaxy4k:1, kantipurmaxhd:1, yohotv:1, businessplustelevision3224:1, globaltvhd:1 };
    const h = String(req.query.ytlive).toLowerCase();
    if (!HANDLES[h]) return res.status(400).json({ error: "Unknown handle" });
    res.setHeader("Cache-Control", "no-store");
    try {
      const r = await fetch("https://www.youtube.com/@" + h + "/live", { headers: { "User-Agent": "Mozilla/5.0" } });
      const html = await r.text();
      // ONLY the channel's own canonical live video: the watch id
      // YouTube itself marks current for @handle/live (canonical
      // link, or currentVideoEndpoint in ytInitialData). Never the
      // first "videoId" in the page — that is a recommendation and
      // returned other channels' videos for Avenues TV (18 Dec
      // 2026: a BBC Nepali re-upload instead of its own live).
      // Not live => canonical is the channel URL and there is no
      // currentVideoEndpoint, so this stays honest offline.
      const m = html.match(/<link rel="canonical" href="https:\/\/www\.youtube\.com\/watch\?v=([A-Za-z0-9_-]{11})"/) ||
        html.match(/"currentVideoEndpoint":\{[^}]{0,500}?"url":"\/watch\?v=([A-Za-z0-9_-]{11})"/);
      const live = /"isLive":true/.test(html) || /"isLiveNow":true/.test(html);
      if (!live || !m) return res.status(200).json({ live: false });
      // Author-verify server-side too (client checks as well):
      // oEmbed must name this exact handle as the owner, else the
      // id is not this channel's live and must never play as it.
      const o = await fetch("https://www.youtube.com/oembed?url=" +
        encodeURIComponent("https://www.youtube.com/watch?v=" + m[1]) + "&format=json",
        { headers: { "User-Agent": "Mozilla/5.0" } });
      if (!o.ok) return res.status(200).json({ live: false });
      const od = await o.json().catch(() => null);
      const author = String((od && od.author_url) || "").toLowerCase();
      if (!author.endsWith("/@" + h)) return res.status(200).json({ live: false, mismatch: true });
      return res.status(200).json({ live: true, videoId: m[1], author: od.author_url });
    } catch { return res.status(502).json({ error: "YouTube check failed" }); }
  }
  // Channel mint relay (8 Dec 2026): extension in owner's Chrome
  // captures playlist token/key/manifest; server serves decrypted
  // native playlist so site plays ad-free for everyone.
  if (req.query.ddmint && req.method === "POST") {
    const b = req.body || {};
    const slug = b.mint && b.mint.slug;
    if (!slug || !b.mint.token || !b.manifest) return res.status(400).json({ error: "bad mint" });
    DDMINT.set(String(slug), { at: Date.now(), token: b.mint.token, k: b.mint.k, manifest: b.manifest });
    return res.status(200).json({ ok: true });
  }
  if (req.query.ddnative) {
    const slug = "premium" + String(req.query.ddnative).replace(/\D/g, "");
    const m = DDMINT.get(slug);
    if (!m || Date.now() - m.at > 110000) return res.status(404).json({ error: "no mint" });
    try {
      const r = await fetch(m.manifest, { headers: { "User-Agent": "Mozilla/5.0" } });
      if (!r.ok) return res.status(502).json({ error: "manifest " + r.status });
      let text = await r.text();
      if (m.k && !text.includes("://")) {
        const crypto = await import("node:crypto");
        const key = Buffer.from(String(m.k).replace(/-/g, "+").replace(/_/g, "/"), "base64");
        let seq = 0; const out = [];
        for (const line of text.split("\n")) {
          const t = line.trim(); if (!t) continue;
          if (t.startsWith("#")) {
            const mm = t.match(/^#EXT-X-MEDIA-SEQUENCE:\s*(\d+)/); if (mm) seq = Number(mm[1]);
            out.push(t); continue;
          }
          const iv = Buffer.alloc(16); iv.writeBigUInt64BE(BigInt(seq), 8);
          const decipher = crypto.createDecipheriv("aes-256-ctr", key, iv);
          const dec = Buffer.concat([decipher.update(Buffer.from(t.replace(/-/g, "+").replace(/_/g, "/"), "base64")), decipher.final()]);
          out.push(dec.toString()); seq++;
        }
        text = out.join("\n") + "\n";
      }
      res.setHeader("Content-Type", "application/vnd.apple.mpegurl");
      res.setHeader("Cache-Control", "no-store");
      return res.status(200).send(text);
    } catch (e) { return res.status(502).json({ error: "ddnative failed" }); }
  }
  // Server 4 wrapper rotation (6 Dec 2026): VidRift gates playback
  // on the PARENT host. balenshah.tech was flagged, then the
  // vr-wrap Cloudflare Worker host accumulated probes and began
  // showing "Remove sandboxing to enable playback" too. This
  // 1 Jan 2027 root cause (probed player bundle): on first real
  // click the player runs window.open('','_blank','width=1...') as
  // a popup-capability gate; sandboxed-without-allow-popups returns
  // null -> it destroys playback and shows "Remove sandboxing...".
  // That probe is the bundle's only window.open (no popunder code).
  // So: UNSANDBOXED iframe, NO click shield (shield ate first
  // pause/seek click). First click pauses/seeks, probe blank opens
  // and self-closes, sustained playback has no sandbox message.
  // Usage: /api/stream?vrwrap=<url-encoded embed.vidrift.net/embed/...>

  // Server 4 API proxy: srcdoc player origin is this wrapper host,
  // so its same-origin /api/* calls (source/boot/subtitles) would
  // hit embed host cross-origin with wrong Referer/credentials and
  // the player stayed black with no controls (1 Jan 2027). Guard
  // rewrites those to here; we fetch embed .in mirror server-side
  // with fresh-parent Referer and return CORS-open.
  if (req.query.vrproxy) {
    const path = String(req.query.vrproxy);
    if (!/^\/api\/(source|boot|episodes|subtitles|downloads|gate|telemetry|proxy\/hls|orion)\b/.test(path) || path.includes(".."))
      return res.status(400).json({ error: "bad vrproxy path" });
    try {
      const hdrs = { "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131.0 Safari/537.36",
        Referer: "https://aayush-tv-minter.aayushjoshi592.workers.dev/" };
      if (req.headers["x-embed-parent"]) hdrs["x-embed-parent"] = String(req.headers["x-embed-parent"]);
      if (req.headers["content-type"]) hdrs["Content-Type"] = String(req.headers["content-type"]);
      let body;
      if (req.method === "POST") body = typeof req.body === "string" ? req.body : JSON.stringify(req.body || {});
      const r = await fetch("https://embed.vidrift.in" + path,
        { method: req.method, headers: hdrs, body, signal: AbortSignal.timeout(20000) });
      const buf = Buffer.from(await r.arrayBuffer());
      res.setHeader("Content-Type", r.headers.get("content-type") || "application/octet-stream");
      res.setHeader("Cache-Control", "no-store");
      res.setHeader("X-Vrproxy", String(r.status));
      return res.status(r.status).send(buf);
    } catch { return res.status(502).json({ error: "vrproxy failed" }); }
  }
  if (req.query.vrwrap) {
    let target = "";
    try {
      const t = new URL(String(req.query.vrwrap));
      if (t.protocol==="https:" && !t.username && !t.password && !t.port && t.hostname === "embed.vidrift.net" && t.pathname.startsWith("/embed/")) target = t.href;
    } catch { /* bad url below */ }
    if (!target) return res.status(400).json({ error: "bad vrwrap param" });
    // Ad-strip proxy (1 Jan 2027, Aayush: unsandboxed S4 has ads).
    // Probed embed page (movie 155 + TV): ONE ad script in head,
    // <script data-ssr onerror=fallback src=as.attrammed.rest/...>
    // with onerror fallback vq.tubulesrecage.com — that script is
    // the clickunder/banner layer. Player bundle has no ad domains.
    // gateBlock is decided by the Referer of the embed fetch:
    // CF Worker referer=false, balenshah/minter=true (measured).
    // So fetch the embed HERE with the fresh-parent Referer, strip
    // the ad script (and any external script not on the player
    // host), inject a first-script window.open guard: the gate
    // probe (''/about:blank) gets a dummy window with close() so
    // the gate passes with NO real popup; every real ad open
    // returns null. CSP script-src allowlist blocks re-injection.
    // No sandbox anywhere, no shield: pause/seek first click works.
    const vrEsc = target.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;");
    const vrFallback = () => {
      // Client-side ad-strip (Worker egress fetch gets 403 "Embed
      // this page in an iframe", measured X-Vrwrap fallback): the
      // viewer's browser fetches the embed itself (CORS *, Referer
      // = this fresh-parent Worker host => gateBlock:false), strips
      // the attrammed/tubules ad script, injects base + window.open
      // guard (dummy for gate probe, null for real ad opens), and
      // plays it in an unsandboxed srcdoc iframe. Fetch failure
      // falls back to the direct embed iframe (picture beats ads).
      const guard = "(function(){"
        +"var OF=window.fetch;function PX(u){try{var x=new URL(u,document.baseURI);if(x.hostname==='embed.vidrift.net'&&x.pathname.indexOf('/api/')===0)return location.origin+'/api/stream?vrproxy='+encodeURIComponent(x.pathname+x.search);}catch(e){}return null}"
        +"if(OF)window.fetch=function(u,o){var q=(typeof u==='string'||u instanceof URL)?PX(u):null;if(q){var abs=new URL(u,document.baseURI).href;o=Object.assign({},o||{});o.credentials='omit';o.referrer=location.origin+'/';return OF(abs,o).then(function(r){return r.ok?r:OF(q,Object.assign({},o,{referrer:undefined}))}).catch(function(){return OF(q,o)});}return OF.apply(this,arguments)};"
        +"try{var XO=XMLHttpRequest.prototype.open;XMLHttpRequest.prototype.open=function(m,u){var q=PX(u);if(q)arguments[1]=q;return XO.apply(this,arguments)};}catch(e){}"
        +"try{var SB=navigator.sendBeacon&&navigator.sendBeacon.bind(navigator);if(SB)navigator.sendBeacon=function(u,d){var q=PX(u);return SB(q||u,d)};}catch(e){}"
                + "function dummy(){var w={closed:false,close:function(){w.closed=true},focus:function(){},blur:function(){},postMessage:function(){},document:{write:function(){},writeln:function(){},close:function(){},open:function(){}},location:{href:'about:blank',replace:function(){},assign:function(){}}};return w}"
        + "var NO=function(u){u=String(u||'');return (u===''||u==='about:blank')?dummy():null};"
        + "try{Object.defineProperty(window,'open',{value:NO,writable:false,configurable:false})}catch(e){try{window.open=NO}catch(x){}}"
        + "function ext(u){try{var x=new URL(u,location.href);return (x.protocol==='http:'||x.protocol==='https:')&&x.hostname!==location.hostname&&x.hostname!=='embed.vidrift.net'}catch(e){return false}}"
        + "try{var ac=HTMLAnchorElement.prototype.click;HTMLAnchorElement.prototype.click=function(){if(this.target==='_blank'||ext(this.href))return;return ac.apply(this,arguments)};}catch(e){}"
        + "try{var fs=HTMLFormElement.prototype.submit;HTMLFormElement.prototype.submit=function(){if(this.target==='_blank'||ext(this.action||location.href))return;return fs.apply(this,arguments)};}catch(e){}"
        + "['click','auxclick'].forEach(function(t){document.addEventListener(t,function(e){var a=e.target&&e.target.closest?e.target.closest('a[href]'):null;if(a&&(a.target==='_blank'||ext(a.href))){e.preventDefault();e.stopPropagation();}},true)});"
        + "var AD=/attrammed|tubulesrecage|aclib|adcash|popunder|clickunder/i;"
        + "function guard(n){if(!n||n.nodeType!==1)return;"
        + "if(n.tagName==='SCRIPT'&&n.src){try{var u=new URL(n.src,location.href);if(u.hostname!=='embed.vidrift.net'&&u.hostname!==location.hostname){n.remove();return;}}catch(e){n.remove();return;}}"
        + "if(n.tagName==='IFRAME'&&n.src&&AD.test(n.src)){n.remove();return;}"
        + "if(n.querySelectorAll)n.querySelectorAll('script[src],iframe').forEach(guard);}"
        + "try{new MutationObserver(function(ms){ms.forEach(function(m){m.addedNodes.forEach(guard)})}).observe(document.documentElement,{childList:true,subtree:true});}catch(e){}"
        + "})();";
      const html = "<!DOCTYPE html><html><head><meta charset=\"UTF-8\"><meta name=\"viewport\" content=\"width=device-width, initial-scale=1.0\"><title>Player</title><style>html,body{margin:0;padding:0;height:100%;background:#000;overflow:hidden}iframe{border:0;width:100%;height:100%;display:block}</style></head><body>"
        + "<iframe id=\"p\" allow=\"autoplay; encrypted-media; fullscreen; picture-in-picture\" allowfullscreen></iframe>"
        + "<script>var T=" + JSON.stringify(target) + ",G=" + JSON.stringify(guard) + ",p=document.getElementById('p');"
        + "var fell=false;function shield(){var sh=document.createElement('div');sh.style.cssText='position:absolute;inset:0;z-index:6;background:transparent;cursor:pointer';sh.addEventListener('pointerdown',function(e){e.preventDefault();e.stopPropagation();sh.remove();},true);document.body.appendChild(sh);setTimeout(function(){sh.remove()},12000);}"
        + "function direct(){if(fell)return;fell=true;p.removeAttribute('srcdoc');p.src=T;shield();}"
        + "function ready(){try{var d=p.contentDocument;if(!d)return false;var v=d.querySelector('video');if(v&&(v.readyState>=2||v.currentTime>0))return true;var c=d.querySelector('[class*=control],[id*=control],button');return !!(v&&c&&d.body&&d.body.innerText&&d.body.innerText.length>20);}catch(e){return false}}"
        + "function arm(){var t0=Date.now();var iv=setInterval(function(){if(fell){clearInterval(iv);return;}if(ready()){clearInterval(iv);return;}if(Date.now()-t0>6000){clearInterval(iv);direct();}},500);}"
        + "fetch(T,{credentials:'omit'}).then(function(r){if(!r.ok)throw 0;return r.text()}).then(function(h){"
        + "if(!/<video/i.test(h)||h.length<5000)throw 0;"
        + "h=h.replace(/<script[^>]*>[\s\S]*?<\/script>/gi,function(m){var sm=m.match(/\ssrc=[\"']([^\"']+)[\"']/i);if(/data-ssr|attrammed|tubulesrecage/i.test(m))return '';if(!sm)return m;try{return new URL(sm[1],'https://embed.vidrift.net/').hostname==='embed.vidrift.net'?m:''}catch(e){return ''}});"
        + "h=h.replace(/\/api\/subtitles\//g,'https://aayush-tv-minter.aayushjoshi592.workers.dev/api/stream?vrproxy='+encodeURIComponent('/api/subtitles/'));"
        + "h=h.replace(/<head[^>]*>/i,function(m){return m+'<base href=\"https://embed.vidrift.net/\"><script>'+G+'<\/script>'});"
        + "p.srcdoc=h;arm();}).catch(direct);"
        + "</" + "script></body></html>";
      res.setHeader("Content-Type", "text/html; charset=UTF-8");
      res.setHeader("Cache-Control", "no-store");
      res.setHeader("X-Vrwrap", "client-strip");
      return res.status(200).send(html);
    };
    try {
      const r = await fetch(target.replace("embed.vidrift.net","embed.vidrift.in"), {
        headers: { "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131.0 Safari/537.36",
          Referer: "https://aayush-tv-minter.aayushjoshi592.workers.dev/" },
        signal: AbortSignal.timeout(8000) });
      let html = r.ok ? await r.text() : "";
      if (!/<video/i.test(html) || html.length < 5000) return vrFallback();
      html = html
        // ad script + any external script not on the player host
        .replace(/<script[^>]*>[\s\S]*?<\/script>/gi, (m) => {
          const sm = m.match(/\ssrc=["']([^"']+)["']/i);
          if (/data-ssr|attrammed|tubulesrecage/i.test(m)) return "";
          if (!sm) return m; // inline player config
          try { const u = new URL(sm[1], "https://embed.vidrift.net/");
            return u.hostname === "embed.vidrift.net" ? m : ""; } catch { return ""; }
        })
        .replace(/<link[^>]*(?:attrammed|tubulesrecage)[^>]*>/gi, "");
      const vrGuard = "<script>(function(){"
        +"var OF=window.fetch;function PX(u){try{var x=new URL(u,document.baseURI);if(x.hostname==='embed.vidrift.net'&&x.pathname.indexOf('/api/')===0)return location.origin+'/api/stream?vrproxy='+encodeURIComponent(x.pathname+x.search);}catch(e){}return null}"
        +"if(OF)window.fetch=function(u,o){var q=(typeof u==='string'||u instanceof URL)?PX(u):null;if(q){var abs=new URL(u,document.baseURI).href;o=Object.assign({},o||{});o.credentials='omit';o.referrer=location.origin+'/';return OF(abs,o).then(function(r){return r.ok?r:OF(q,Object.assign({},o,{referrer:undefined}))}).catch(function(){return OF(q,o)});}return OF.apply(this,arguments)};"
        +"try{var XO=XMLHttpRequest.prototype.open;XMLHttpRequest.prototype.open=function(m,u){var q=PX(u);if(q)arguments[1]=q;return XO.apply(this,arguments)};}catch(e){}"
        +"try{var SB=navigator.sendBeacon&&navigator.sendBeacon.bind(navigator);if(SB)navigator.sendBeacon=function(u,d){var q=PX(u);return SB(q||u,d)};}catch(e){}"
                + "function dummy(){var w={closed:false,close:function(){w.closed=true},focus:function(){},blur:function(){},blur:function(){},postMessage:function(){},document:{write:function(){},writeln:function(){},close:function(){},open:function(){}},location:{href:'about:blank',replace:function(){},assign:function(){}}};return w}"
        + "var NO=function(u){u=String(u||'');return (u===''||u==='about:blank')?dummy():null};"
        + "try{Object.defineProperty(window,'open',{value:NO,writable:false,configurable:false})}catch(e){try{window.open=NO}catch(x){}}"
        + "function ext(u){try{var x=new URL(u,location.href);return (x.protocol==='http:'||x.protocol==='https:')&&x.hostname!==location.hostname&&x.hostname!=='embed.vidrift.net'}catch(e){return false}}"
        + "try{var ac=HTMLAnchorElement.prototype.click;HTMLAnchorElement.prototype.click=function(){if(this.target==='_blank'||ext(this.href))return;return ac.apply(this,arguments)};}catch(e){}"
        + "try{var fs=HTMLFormElement.prototype.submit;HTMLFormElement.prototype.submit=function(){if(this.target==='_blank'||ext(this.action||location.href))return;return fs.apply(this,arguments)};}catch(e){}"
        + "['click','auxclick'].forEach(function(t){document.addEventListener(t,function(e){var a=e.target&&e.target.closest?e.target.closest('a[href]'):null;if(a&&(a.target==='_blank'||ext(a.href))){e.preventDefault();e.stopPropagation();}},true)});"
        + "var AD=/attrammed|tubulesrecage|aclib|adcash|popunder|clickunder/i;"
        + "function guard(n){if(!n||n.nodeType!==1)return;"
        + "if(n.tagName==='SCRIPT'&&n.src){try{var u=new URL(n.src,location.href);if(u.hostname!=='embed.vidrift.net'&&u.hostname!==location.hostname){n.remove();return;}}catch(e){n.remove();return;}}"
        + "if(n.tagName==='IFRAME'&&n.src&&AD.test(n.src)){n.remove();return;}"
        + "if(n.querySelectorAll)n.querySelectorAll('script[src],iframe').forEach(guard);}"
        + "try{new MutationObserver(function(ms){ms.forEach(function(m){m.addedNodes.forEach(guard)})}).observe(document.documentElement,{childList:true,subtree:true});}catch(e){}"
        + "})();</" + "script>";
      html = html.replace(/<head[^>]*>/i, (m) => m + '<base href="https://embed.vidrift.net/">' + vrGuard);
      res.setHeader("Content-Type", "text/html; charset=UTF-8");
      res.setHeader("Cache-Control", "no-store");
      res.setHeader("Content-Security-Policy",
        "default-src 'self' https://embed.vidrift.net; script-src 'unsafe-inline' https://embed.vidrift.net; " +
        "style-src 'unsafe-inline' https://embed.vidrift.net https://fonts.googleapis.com; font-src https://fonts.gstatic.com data:; " +
        "img-src * data: blob:; media-src * blob:; connect-src *; worker-src blob:; frame-src https:; base-uri https://embed.vidrift.net; form-action 'none'");
      res.setHeader("X-Vrwrap", "proxy");
      return res.status(200).send(html);
    } catch { return vrFallback(); }
  }

  // Movies Server 6 nxsha API proxy (30 Dec): the nxwrap page is
  // served from THIS origin (preroll flipped off below), so the
  // player's relative /api/* + cipher .wasm fetches would resolve
  // against nxsha.space via <base> and CORS-fail cross-origin —
  // that is why the first nxwrap could not load in Chrome, and the
  // direct sandboxed embed stalls on its preroll/popunder layer.
  // nxwrap injects a fetch/XHR rewrite routing those calls here;
  // forward server-side with the embed Referer/Origin.
  if (req.query.nxapi) {
    const path = String(req.query.nxapi || "");
    if (!/^\/api\/(servers|sources|subtitles|introdb|hls-quality)(\?[A-Za-z0-9_=&%+.\/-]*)?$/.test(path) &&
        !/^\/[A-Za-z0-9_-]+\.wasm$/.test(path)) {
      return res.status(400).json({ error: "bad nxapi param" });
    }
    try {
      let body = "";
      if (typeof req.body === "string") body = req.body;
      else if (req.body && typeof req.body === "object") body = JSON.stringify(req.body);
      else if (req.method === "POST") { for await (const chunk of req) body += chunk; }
      const r = await fetch("https://nxsha.space" + path, {
        method: req.method === "POST" ? "POST" : "GET",
        headers: { "User-Agent": "Mozilla/5.0", Referer: "https://nxsha.space/embed/movie/155", Origin: "https://nxsha.space",
          ...(req.method === "POST" ? { "Content-Type": String(req.headers["content-type"] || "application/json") } : {}) },
        ...(req.method === "POST" ? { body } : {}),
        signal: AbortSignal.timeout(20000) });
      const buf = Buffer.from(await r.arrayBuffer());
      res.setHeader("Content-Type", r.headers.get("content-type") || "application/json; charset=UTF-8");
      res.setHeader("Cache-Control", "no-store");
      return res.status(r.status).send(buf);
    } catch { return res.status(502).json({ error: "nxapi failed" }); }
  }

  // Movies Server 6 nxsha embed (30 Dec, user-supplied): up 200 exact
  // titles, but RSC carries PrerollAds:true (skippable ad + popunder
  // config in the player chunk). Proxy the embed page, flip preroll
  // off, base-pin assets to nxsha, and inject the fetch/XHR rewrite
  // above so /api/* + .wasm come back through this origin (no CORS).
  // Site sandboxes this frame (no allow-popups) = no popunder.
  if (req.query.nxwrap) {
    let target = "";
    try { const t = new URL(String(req.query.nxwrap));
      if (t.protocol === "https:" && t.hostname === "nxsha.space" && !t.port && !t.username && /^\/embed\/(movie\/\d+|tv\/\d+\/\d+\/\d+)$/.test(t.pathname)) target = t.href;
    } catch {}
    if (!target) return res.status(400).json({ error: "bad nxwrap param" });
    try {
      const r = await fetch(target, { headers: { "User-Agent": "Mozilla/5.0" }, signal: AbortSignal.timeout(8000) });
      if (!r.ok) return res.status(502).json({ error: "nxsha " + r.status });
      let html = await r.text();
      html = html.replace(/PrerollAds(\\?")?:true/g, "PrerollAds$1:false").replace(/"prerollAds":true/g, '"prerollAds":false');
      const nxShim = "<script>(function(){var P='/api/stream?nxapi=';function rw(u){try{var s=String(u);if(/^\\/api\\/(servers|sources|subtitles|introdb|hls-quality)(\\?|$)/.test(s)||/^\\/[A-Za-z0-9_-]+\\.wasm$/.test(s))return P+encodeURIComponent(s);var a=new URL(s,'https://nxsha.space/');if(a.hostname==='nxsha.space'&&(/\\/api\\/(servers|sources|subtitles|introdb|hls-quality)$/.test(a.pathname)||/\\.wasm$/.test(a.pathname)))return P+encodeURIComponent(a.pathname+a.search);}catch(e){}return u}var F=window.fetch;window.fetch=function(i,o){if(typeof i==='string'||i instanceof URL)return F.call(this,rw(i),o);if(i&&i.url){var r=rw(i.url);if(r!==i.url)return F.call(this,new Request(r,i),o)}return F.call(this,i,o)};var X=XMLHttpRequest.prototype.open;XMLHttpRequest.prototype.open=function(m,u){arguments[1]=rw(u);return X.apply(this,arguments)};window.open=function(){return null};})();</" + "script>";
      html = html.replace(/<head>/i, '<head><base href="https://nxsha.space/">' + nxShim);
      res.setHeader("Content-Type", "text/html; charset=UTF-8");
      res.setHeader("Cache-Control", "no-store");
      return res.status(200).send(html);
    } catch { return res.status(502).json({ error: "nxsha fetch failed" }); }
  }

  // Movies Server 6/9 shield wrap (30 Dec): Cinezo (S6, Chrome
  // "Please Disable Sandbox" both titles), VidLink and PrimeSrc
  // refuse/disable playback in a sandboxed frame
  // ("disable sandbox"), so the site cannot sandbox them to
  // strip popunders. This wrapper is the exception path: inner
  // iframe UNSANDBOXED (player + CC/menu work), absorb-1 click
  // shield on top, re-armed on EVERY blur/visibility loss so
  // the return click after a popunder is absorbed too. First
  // click never reaches the ad handler; Play/CC clicks after
  // it reach the controls. CSP pins framing to the one origin.
  // Usage: /api/stream?shieldwrap=<cinezo|vidlink|primesrc|vidprime embed url>
  if (req.query.shieldwrap) {
    let target = "", origin = "";
    try {
      const t = new URL(String(req.query.shieldwrap));
      const ok = t.protocol === "https:" && !t.username && !t.password && !t.port &&
        ((t.hostname === "play.xpass.top" && /^\/e\/(movie\/\d+|tv\/\d+\/\d+\/\d+)$/.test(t.pathname)) ||
         (t.hostname === "vidlink.pro" && /^\/(movie\/\d+|tv\/\d+\/\d+\/\d+)$/.test(t.pathname)) ||
         (t.hostname === "primesrc.me" && /^\/embed\/(movie|tv)$/.test(t.pathname) && /^\d+$/.test(t.searchParams.get("tmdb") || "")) ||
         (t.hostname === "vidprime.top" && /^\/(movie\/\d+|tv\/\d+\/\d+\/\d+)$/.test(t.pathname)));
      if (ok) { target = t.href; origin = t.origin; }
    } catch { /* bad url below */ }
    if (!target) return res.status(400).json({ error: "bad shieldwrap param" });
    const esc = target.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;");
    const html = "<!DOCTYPE html><html><head><meta charset=\"UTF-8\"><meta name=\"viewport\" content=\"width=device-width, initial-scale=1.0\"><title>Player</title>"
      + "<style>html,body{margin:0;padding:0;height:100%;background:#000;overflow:hidden}iframe{border:0;width:100%;height:100%;display:block}#s{position:fixed;inset:0;z-index:9;background:transparent;cursor:pointer}</style></head><body>"
      + "<iframe id=\"p\" src=\"" + esc + "\" loading=\"eager\" fetchpriority=\"high\" allow=\"autoplay; encrypted-media; fullscreen; picture-in-picture\" allowfullscreen referrerpolicy=\"strict-origin-when-cross-origin\"></iframe>"
      + "<div id=\"s\"></div>"
      + "<script>var s=document.getElementById('s');"
      + "s.addEventListener('pointerdown',function(e){e.preventDefault();e.stopPropagation();s.style.display='none';});"
      + "function rearm(){setTimeout(function(){s.style.display='block';},800);}"
      + "window.addEventListener('blur',rearm);"
      + "document.addEventListener('visibilitychange',function(){if(document.hidden)rearm();});"
      + "</" + "script></body></html>";
    res.setHeader("Content-Type", "text/html; charset=UTF-8");
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("Content-Security-Policy", "default-src 'none'; frame-src " + origin + "; script-src 'unsafe-inline'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'");
    return res.status(200).send(html);
  }

  // Movies Server 8 fallback / vfwrap ad-strip v5 (sandbox exception: v4 sandbox blocked player/CC in Chrome; unsandboxed absorb-1 shield + blur re-arm, sub=en) // was v4 (30 Dec
  // 2026, sv72 Chrome: Server 8 opened, picture ok, but a
  // CC/settings click fired a popunder): v3's absorb-1 shield
  // only eats the FIRST click; every later click (CC, seek,
  // pause, settings) reaches the cross-origin player and its
  // popunder handler fires — blur re-arm just makes it every
  // other click. v4 sandboxes the player iframe
  // (allow-scripts + allow-same-origin + allow-presentation,
  // NO allow-popups / allow-top-navigation / allow-downloads,
  // the same tokens Server 5/9 embeds play under): the browser
  // itself blocks window.open / target=_blank / top navigation
  // on EVERY click, while Play/CC/seek/fullscreen clicks reach
  // the controls directly — no shield to double-click through.
  // Self-heal: if the player truly refuses a sandboxed frame
  // (no playing/timeupdate event even after a user click, or an
  // explicit error event), swap once to the v3 unsandboxed
  // absorb-1 shield so picture is never lost. A paused player
  // awaiting its Play click is NOT swapped (no click yet).
  // v3 history: v2 shielded
  // ALL clicks permanently and restarted the player on a
  // shield click while paused. Regression in Chrome: stayed
  // paused (autoPlay with sound is blocked, and a reload is
  // blocked again; the real Play click never reached the
  // player) and a popunder still fired. v3 mirrors the
  // Server 8 fallback shield (vsShieldedOuter, verified ok):
  // absorb 1 click, then controls are reachable so the real
  // Play/CC/settings click reaches the player and unpauses;
  // EVERY focus loss (popunder tab stealing focus) re-arms
  // the shield unlimited times after 800ms, so the return
  // click is always absorbed instead of firing the next
  // popunder. autoPlay=true&sub=en stays forced on the
  // player origin (picture + CC when autoplay is allowed),
  // unsandboxed (the player refuses sandboxed frames and
  // stays paused). PLAYER_EVENTs are forwarded to the site.
  // CSP pins framing to the player origin only.
  // Usage: /api/stream?vfwrap=<player url>
  if (req.query.vfwrap) {
    let target = "";
    try {
      const t = new URL(String(req.query.vfwrap));
      if (t.protocol === "https:" && !t.username && !t.password && !t.port &&
          (t.hostname === "player.vidfast.vc" || t.hostname === "vidfast.vc") &&
          /^\/(movie\/\d+|tv\/\d+\/\d+\/\d+)$/.test(t.pathname)) {
        target = "https://player.vidfast.vc" + t.pathname + "?autoPlay=true&sub=en";
      }
    } catch { /* bad url below */ }
    if (!target) return res.status(400).json({ error: "bad vfwrap param" });
    const esc = target.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;");
    const html = "<!DOCTYPE html><html><head><meta charset=\"UTF-8\"><meta name=\"viewport\" content=\"width=device-width, initial-scale=1.0\"><title>Player</title>"
      + "<link rel=\"preconnect\" href=\"https://player.vidfast.vc\"><link rel=\"dns-prefetch\" href=\"https://player.vidfast.vc\">"
      + "<style>html,body{margin:0;padding:0;height:100%;background:#000;overflow:hidden}iframe{border:0;width:100%;height:100%;display:block}#s{position:fixed;inset:0;z-index:9;background:transparent;cursor:pointer}</style></head><body>"
      // v4: sandbox BEFORE src, no allow-popups/top-navigation:
      // every click is popunder-proof, controls stay reachable.
      + "<iframe id=\"p\" src=\"" + esc + "\" loading=\"eager\" fetchpriority=\"high\" allow=\"autoplay; encrypted-media; fullscreen; picture-in-picture\" allowfullscreen referrerpolicy=\"strict-origin-when-cross-origin\"></iframe>"
      + "<div id=\"s\"></div>"
      + "<script>var p=document.getElementById('p'),s=document.getElementById('s'),alive=false,clicked=false,healed=false;"
      // Self-heal only on proof of refusal: a click reached the
      // player (parent blur) yet no playing/timeupdate followed,
      // or the player reported an error. Then one swap to the
      // v3 unsandboxed absorb-1 shield; never swap a playing or
      // merely-paused-awaiting-Play player.
      + "function heal(){}"
      + "s.addEventListener('pointerdown',function(e){e.preventDefault();e.stopPropagation();s.style.display='none';});"
      + "function rearm(){setTimeout(function(){s.style.display='block';},800);}"
      + "window.addEventListener('blur',rearm);"
      + "document.addEventListener('visibilitychange',function(){if(document.hidden)rearm();});"
      + "window.addEventListener('message',function(e){"
      + "if(e.origin!=='https://player.vidfast.vc'||e.source!==p.contentWindow)return;"
      + "var d=e.data&&e.data.data;if(d&&(d.event==='playing'||d.event==='timeupdate'))alive=true;"
      + "if(d&&/error|refused|sandbox/i.test(String(d.event||'')))heal();"
      + "try{parent.postMessage(e.data,'*')}catch(x){}});"
      + "</" + "script></body></html>";
    res.setHeader("Content-Type", "text/html; charset=UTF-8");
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("Content-Security-Policy", "default-src 'none'; frame-src https://player.vidfast.vc; script-src 'unsafe-inline'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'");
    return res.status(200).send(html);
  }

  // Premium wrapper + native mint (6 Dec 2026, Eurosport ads):
  // matchora.st/cdnlivetv.tv detect ANY ancestor sandbox (PDF-plugin
  // test / document.domain throw), so a sandboxed outer iframe can
  // never play them. Wrapper: fresh Vercel parent, inner iframe with
  // NO sandbox attribute, 3-click shield + blur re-arm inside, plus
  // the site's own outer shield = ad overlay clicks absorbed twice.
  // Usage: /api/stream?pmwrap=<url-encoded matchora/cdnlivetv embed>
  if (req.query.pmwrap) {
    let target = "";
    try {
      const t = new URL(String(req.query.pmwrap));
      if (t.protocol==="https:" && !t.username && !t.password && !t.port &&
          ((t.hostname==="matchora.st" && t.pathname.startsWith("/embed/channel/")) ||
           (t.hostname==="cdnlivetv.tv" && t.pathname.startsWith("/api/v1/channels/player")) ||
           // DaddyLive channel embeds (domain rotates, path shape
           // is stable): same sandbox-detection/ad treatment.
           /^\/stream\/stream-\d+\.php$/.test(t.pathname))) target = t.href;
    } catch { /* bad url below */ }
    if (!target) return res.status(400).json({ error: "bad pmwrap param" });
    const esc = target.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;");
    const html = "<!DOCTYPE html><html><head><meta charset=\"UTF-8\"><meta name=\"viewport\" content=\"width=device-width, initial-scale=1.0\"><title>Player</title><style>html,body{margin:0;padding:0;height:100%;background:#000;overflow:hidden}iframe{border:0;width:100%;height:100%;display:block}</style></head><body>"
      + "<iframe src=\"" + esc + "\" allow=\"autoplay; encrypted-media; fullscreen; picture-in-picture\" allowfullscreen referrerpolicy=\"no-referrer-when-downgrade\"></iframe>"
      + "<div id=\"s\" style=\"position:fixed;inset:0;z-index:9;background:transparent;cursor:pointer\"></div>"
      + "<script>var s=document.getElementById('s'),n=0,rearmed=false;"
      + "s.addEventListener('pointerdown',function(e){e.preventDefault();n++;if(n>=3){s.style.display='none';}});"
      + "window.addEventListener('blur',function(){if(rearmed||n<3)return;rearmed=true;setTimeout(function(){n=2;s.style.display='block';},1200);});"
      + "</" + "script></body></html>";
    res.setHeader("Content-Type", "text/html; charset=UTF-8");
    res.setHeader("Cache-Control", "no-store");
    return res.status(200).send(html);
  }
  // Movies Server 8 embed ad-strip (30 Dec v6): NO sandbox on
  // any path. v4 sandboxed every inner frame and the embed was
  // BLOCKED, proven live 30 Dec:
  //  - vidsrc outer sbx.js redirects any sandboxed frame to
  //    /sandbox.php (document.domain throw detector), and the
  //    unwrapped inner session is Referer-bound to the outer
  //    embed host (vidsrc.sh): minter probe (Referer vidsrc.me)
  //    and the browser (Referer minter) both got 403 "Session
  //    expired", so unwrap fell back to the sandboxed outer =
  //    blocked page, no picture.
  //  - catalogue play page (abyss) registers a service worker
  //    to serve segments; sandboxed documents cannot register
  //    one, so playback never starts.
  // v5 instead PROXIES the player page server-side (correct
  // Referer chain minted here), strips the popunder/ad code
  // (vidsrc player: hs.* Adcash script + adcheck; abyss:
  // advertising.popup config), and injects a first script that
  // neuters window.open / target=_blank anchors, so subtitle /
  // audio / settings / seek clicks reach the controls and can
  // never open the AliExpress popunder. No sandbox = controls,
  // subtitle menu, fullscreen and the abyss SW all work.
  // Gate/verify POSTs and the abyss SW are proxied through
  // this origin (vsproxy/vssw below) so ticket IP + CORS line
  // up. If the proxy path cannot produce a player at all, fall
  // back to the UNSANDBOXED outer behind a re-arming click
  // shield (pmwrap pattern): picture beats a blocked page,
  // never a sandboxed dead frame.
  // v6 (CC-click AliExpress popunder after v5): v5 only
  // assigned window.open (restorable from a fresh about:blank
  // iframe) and only intercepted attached external anchors, so
  // a dynamically injected popunder script could still fire on
  // a subtitle/control click via a detached anchor, a _blank
  // form, or a restored native open; and the fallback shield
  // expired after 3 clicks + one blur re-arm, so the CC click
  // itself popped. v6 shields ALL clicks in-page: window.open
  // locked non-writable/non-configurable (also locked inside
  // same-origin child frames), detached-anchor click() and
  // form submit() to external/_blank targets no-oped, every
  // click/auxclick/pointerdown/mousedown on an external anchor
  // captured, dynamically inserted ad scripts/iframes removed
  // by MutationObserver. Controls are buttons/same-host/blob
  // links, so picture + CC menu keep working. Fallback shield
  // now absorbs 1 click and re-arms on EVERY blur/visibility
  // loss (unlimited), a gate error first retries a fresh
  // proxied mint before the shielded outer, and the vidsrc
  // unwrap gets a second wave of attempts before falling back.
  const VS_UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131.0 Safari/537.36";
  const vsEsc = (u) => String(u).replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;");
  // First-script shim for proxied player pages: popunder-proof
  // every control click, report alive to the site, and (vidsrc
  // only) fall back to the shielded outer on a hard gate error.
  const vsShim = (fbUrl) => "<script>(function(){"
    + "var NO=function(){return null};"
    + "function lock(w){try{Object.defineProperty(w,'open',{value:NO,writable:false,configurable:false})}catch(e){try{w.open=NO}catch(x){}}}"
    + "lock(window);"
    + "function ext(u){try{var x=new URL(u,location.href);return (x.protocol==='http:'||x.protocol==='https:')&&x.hostname!==location.hostname}catch(e){return false}}"
    // Detached-anchor popunder: a.click() on an unattached <a>
    // never bubbles to document, so patch the prototype. Blob /
    // same-host anchors (subtitle download, menu links) pass.
    + "try{var ac=HTMLAnchorElement.prototype.click;HTMLAnchorElement.prototype.click=function(){if(this.target==='_blank'||ext(this.href))return;return ac.apply(this,arguments)};}catch(e){}"
    + "try{var fs=HTMLFormElement.prototype.submit;HTMLFormElement.prototype.submit=function(){if(this.target==='_blank'||ext(this.action||location.href))return;return fs.apply(this,arguments)};}catch(e){}"
    // Shield every click type on external/_blank anchors only;
    // player controls (CC/settings/seek buttons) are untouched.
    + "['click','auxclick','pointerdown','mousedown'].forEach(function(t){document.addEventListener(t,function(e){var a=e.target&&e.target.closest?e.target.closest('a[href]'):null;if(a&&(a.target==='_blank'||ext(a.href))){e.preventDefault();e.stopPropagation();}},true)});"
    + "document.addEventListener('submit',function(e){var f=e.target;if(f&&(f.target==='_blank'||ext(f.action||location.href))){e.preventDefault();e.stopPropagation();}},true);"
    // Dynamically injected popunder script/iframe (player
    // bundles load ad code at runtime, past the HTML strip):
    // remove it, and lock open inside same-origin child frames
    // so native open cannot be restored from about:blank.
    + "var AD=/aclib|adcash|popunder|runpop|aliexpress|hs\\.[a-z0-9.-]+\\/[a-z0-9]+\\/\\d+/i;"
    + "function guard(n){if(!n||n.nodeType!==1)return;"
    + "if(n.tagName==='SCRIPT'&&n.src&&AD.test(n.src)){n.remove();return;}"
    + "if(n.tagName==='IFRAME'){if(n.src&&(AD.test(n.src)||((n.width<=1||n.height<=1)&&/^https?:/.test(n.src)&&n.src.indexOf(location.hostname)<0))){n.remove();return;}"
    + "try{if(n.contentWindow)lock(n.contentWindow)}catch(e){}"
    + "if(n.addEventListener)n.addEventListener('load',function(){try{lock(n.contentWindow)}catch(e){}});}"
    + "if(n.querySelectorAll)n.querySelectorAll('script[src],iframe').forEach(guard);}"
    + "try{new MutationObserver(function(ms){ms.forEach(function(m){m.addedNodes.forEach(guard)})}).observe(document.documentElement,{childList:true,subtree:true});}catch(e){}"
    + "function post(m){try{parent.postMessage({vswrap:m},'*')}catch(e){}}"
    + "window.addEventListener('load',function(){post('loaded')});"
    + "var iv=setInterval(function(){var v=document.querySelector('video');if(v&&!v.paused&&v.currentTime>0){post('alive');clearInterval(iv);}},1000);"
    + (fbUrl ? "var fb=" + JSON.stringify(fbUrl) + ";var n=0;var chk=setInterval(function(){var v=document.querySelector('video');if(v&&!v.paused&&v.currentTime>0){clearInterval(chk);return;}"
      + "var t=document.body?(document.body.textContent||''):'';"
      + "var g=document.getElementById('tsGate');var gateUp=g&&g.offsetParent!==null;"
      + "if(/verification failed|please reload|invalid sitekey|110200|session expired/i.test(t)||(gateUp&&n>=12)){clearInterval(chk);location.replace(fb);}"
      + "if(++n>40)clearInterval(chk);},1000);" : "")
    + "})();</" + "script>";
  const vsStripAds = (html) => html
    // external ad/popunder scripts (Adcash hs.*, aclib, adcheck,
    // disable-devtool): player bundles are relative or known CDNs
    .replace(/<script[^>]*src=["']([^"']+)["'][^>]*>\s*<\/script>/gi, (m, src) =>
      /adcheck|disable-devtool|aclib|adcash|popunder|aliexpress|hs\.[a-z0-9.-]+\/[a-z0-9]+\/\d+/i.test(src) ? "" : m)
    .replace(/<script[^>]*data-ssr[^>]*>[\s\S]*?<\/script>/gi, "")
    .replace(/<script[^>]*>[\s\S]*?<\/script>/gi, (m) =>
      /aclib|runPop|runBanner|zoneId|popunder|adcash|aliexpress/i.test(m) && m.length < 5000 ? "" : m);
  const vsServe = (html) => {
    res.setHeader("Content-Type", "text/html; charset=UTF-8");
    res.setHeader("Cache-Control", "no-store");
    return res.status(200).send(html);
  };
  const vsShieldedOuter = (target) => {
    const html = "<!DOCTYPE html><html><head><meta charset=\"UTF-8\"><meta name=\"viewport\" content=\"width=device-width, initial-scale=1.0\"><title>Player</title><style>html,body{margin:0;padding:0;height:100%;background:#000;overflow:hidden}iframe{border:0;width:100%;height:100%;display:block}</style></head><body>"
      + "<iframe id=\"p\" src=\"" + vsEsc(target) + "\" loading=\"eager\" fetchpriority=\"high\" allow=\"autoplay; encrypted-media; fullscreen; picture-in-picture\" allowfullscreen referrerpolicy=\"no-referrer-when-downgrade\"></iframe>"
      + "<div id=\"s\" style=\"position:fixed;inset:0;z-index:9;background:transparent;cursor:pointer\"></div>"
      // v6: absorb 1 click, then controls are reachable; EVERY
      // focus loss (popunder tab stealing focus) re-arms the
      // shield unlimited times, so the return click is always
      // absorbed instead of firing the next popunder. Cross-
      // origin clicks cannot be inspected from here, so this
      // path is last resort only (proxy retry runs first).
      + "<script>var p=document.getElementById('p'),s=document.getElementById('s');"
      + "p.addEventListener('load',function(){try{parent.postMessage({vswrap:'loaded'},'*')}catch(e){}});"
      + "s.addEventListener('pointerdown',function(e){e.preventDefault();e.stopPropagation();s.style.display='none';});"
      + "function rearm(){setTimeout(function(){s.style.display='block';},800);}"
      + "window.addEventListener('blur',rearm);"
      + "document.addEventListener('visibilitychange',function(){if(document.hidden)rearm();});"
      + "</" + "script></body></html>";
    return vsServe(html);
  };
  // v7 (30 Dec Turnstile): the proxied vidsrc player's
  // invisible Turnstile sitekey is bound to the inner host;
  // served from this minter origin it always answers
  // "Verification failed. Please reload." (proven in Chrome,
  // Harry Potter S01E01 + Sorcerer's Stone), and the shim
  // text check + sessionStorage cap left it stuck there.
  // When the player CONFIG says turnstile:true the proxied
  // path can never verify, so Server 8 falls back at once to
  // the vfwrap player (autoPlay + sub=en CC forced on, Server 8
  // fallback shield absorb-1 + blur re-arm, unsandboxed) keyed by
  // the same TMDB id/season/episode. Server kept, picture+CC.
  const vsFallbackPlayer = (m) => {
    const path = m[1] === "tv" ? "/tv/" + m[2] + "/" + (m[3] || 1) + "/" + (m[4] || 1) : "/movie/" + m[2];
    const src = "/api/stream?vfwrap=" + encodeURIComponent("https://player.vidfast.vc" + path);
    const html = "<!DOCTYPE html><html><head><meta charset=\"UTF-8\"><meta name=\"viewport\" content=\"width=device-width, initial-scale=1.0\"><title>Player</title><style>html,body{margin:0;padding:0;height:100%;background:#000;overflow:hidden}iframe{border:0;width:100%;height:100%;display:block}</style></head><body>"
      + "<iframe id=\"p\" src=\"" + vsEsc(src) + "\" loading=\"eager\" fetchpriority=\"high\" allow=\"autoplay; encrypted-media; fullscreen; picture-in-picture\" allowfullscreen></iframe>"
      + "<script>var p=document.getElementById('p');p.addEventListener('load',function(){try{parent.postMessage({vswrap:'loaded'},'*')}catch(e){}});"
      + "window.addEventListener('message',function(e){var d=e.data&&e.data.data;if(d&&(d.event==='playing'||d.event==='timeupdate')){try{parent.postMessage({vswrap:'alive'},'*')}catch(x){}}});</" + "script></body></html>";
    return vsServe(html);
  };
  // Abyss service worker, served from this origin (SW must be
  // same-origin as the proxied play page; scope /api/ covers it).
  if (req.query.vssw) {
    res.setHeader("Content-Type", "application/javascript; charset=UTF-8");
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("Service-Worker-Allowed", "/");
    return res.status(200).send("self.importScripts('https://iamcdn.net/player-v5/abyssplayer.sw.js');");
  }
  // Gate/verify forwarder for the proxied vidsrc player: its
  // relative /embed/*.php + /vs_captcha/* calls would CORS-fail
  // cross-origin; forward with the inner Referer/Origin so the
  // gate ticket (minted for this egress) verifies.
  if (req.query.vsproxy) {
    const host = String(req.query.vsproxy || "");
    const path = String(req.query.path || "");
    if (!/^[a-z0-9-]+(\.[a-z0-9-]+)+$/i.test(host) || host.includes("..") ||
        !/^\/(embed|vs_captcha)\/[A-Za-z0-9_.\/-]+(\?[A-Za-z0-9_=&%+.\/-]*)?$/.test(path)) {
      return res.status(400).json({ error: "bad vsproxy param" });
    }
    try {
      let body = "";
      if (typeof req.body === "string") body = req.body;
      else if (req.body && typeof req.body === "object") body = new URLSearchParams(req.body).toString();
      else if (req.method === "POST") { for await (const chunk of req) body += chunk; }
      const r = await fetch("https://" + host + path, {
        method: req.method === "POST" ? "POST" : "GET",
        headers: { "User-Agent": VS_UA, Referer: "https://" + host + "/", Origin: "https://" + host,
          ...(req.method === "POST" ? { "Content-Type": String(req.headers["content-type"] || "application/x-www-form-urlencoded") } : {}) },
        ...(req.method === "POST" ? { body } : {}) });
      const text = await r.text();
      res.setHeader("Content-Type", r.headers.get("content-type") || "application/json; charset=UTF-8");
      res.setHeader("Cache-Control", "no-store");
      return res.status(r.status).send(text);
    } catch { return res.status(502).json({ error: "vsproxy failed" }); }
  }
  if (req.query.vswrap) {
    let target = "", kind = "";
    try {
      const t = new URL(String(req.query.vswrap));
      if (t.protocol === "https:" && !t.username && !t.password && !t.port) {
        if ((t.hostname === "vidsrc.me" || t.hostname === "vidsrc.sh") && /^\/embed\/(movie|tv)\/\d+(\/\d+\/\d+)?$/.test(t.pathname)) { target = t.href; kind = "vidsrc"; }
        else if (t.hostname === "goodstream.cc" && /^\/embed\/[A-Za-z0-9_-]+$/.test(t.pathname)) { target = t.href; kind = "goodstream"; }
        else if (t.hostname === "holly-resolver.aayushjoshi592.workers.dev" && t.searchParams.get("play") === "1") { target = t.href; kind = "holly"; }
      }
    } catch {}
    if (!target) return res.status(400).json({ error: "bad vswrap param" });
    if (req.query.vsfb) {
      if (kind === "vidsrc" && !req.query.vsexact) {
        const fm = new URL(target).pathname.match(/^\/embed\/(movie|tv)\/(\d+)(?:\/(\d+)\/(\d+))?$/);
        if (fm) return vsFallbackPlayer(fm);
      }
      return vsShieldedOuter(target);
    }
    // One fresh proxied retry before the shielded outer (its
    // absorb-1 shield cannot stop a CC-click popunder, so it is
    // last resort only); vsretry marks the second pass.
    const vsRetryOrShielded = (tgt) => {
      if (!req.query.vsretry) {
        const u = "/api/stream?vswrap=" + encodeURIComponent(tgt) + "&vsretry=1" + (req.query.vsexact ? "&vsexact=1" : "");
        return vsServe("<!DOCTYPE html><html><head><meta charset=\"UTF-8\"><title>Player</title></head><body style=\"margin:0;background:#000\"><script>location.replace(" + JSON.stringify(u) + ");</" + "script></body></html>");
      }
      return vsShieldedOuter(tgt);
    };
    const fetchT = async (url, opts, ms) => {
      const ctl = new AbortController();
      const to = setTimeout(() => ctl.abort(), ms || 6000);
      try { return await fetch(url, { ...opts, signal: ctl.signal }); }
      finally { clearTimeout(to); }
    };
    try {
      if (kind === "holly") {
        const r = await fetchT(target, { headers: { "User-Agent": VS_UA, Referer: "https://balenshah.tech/movies.html" } }, 3500);
        let html = r.ok ? await r.text() : "";
        if (!/abyssplayer/.test(html)) return vsRetryOrShielded(target);
        html = vsStripAds(html)
          .replace(/advertising:\s*\{popup:[\s\S]*?adblock:\s*\{action:\s*'limit'\}\}/, "advertising:{}")
          .replace(/playClicks:\s*\d+/g, "playClicks:999999")
          .replace(/onExitFullscreen:\s*true/g, "onExitFullscreen:false")
          .replace(/retireWorkers:\s*\[[^\]]*\]/, "retireWorkers: []")
          .replace(/\/sw\.import\.v5\.js/g, "/api/stream?vssw=1");
        html = html.replace(/<head[^>]*>/i, (m) => m + vsShim(""));
        return vsServe(html);
      }
      if (kind === "goodstream") {
        const r = await fetchT(target, { headers: { "User-Agent": VS_UA, Referer: "https://balenshah.tech/movies.html" } }, 3500);
        let html = r.ok ? await r.text() : "";
        if (!/<(video|iframe|script)/i.test(html) || html.length < 500) return vsRetryOrShielded(target);
        html = vsStripAds(html);
        html = html.replace(/<head[^>]*>/i, (m) => m + '<base href="https://goodstream.cc/">' + vsShim(""));
        return vsServe(html);
      }
      // vidsrc: mint + landing + player with the exact Referer
      // chain the session is bound to, in parallel attempts.
      const m = new URL(target).pathname.match(/^\/embed\/(movie|tv)\/(\d+)(?:\/(\d+)\/(\d+))?$/);
      const outerRef = "https://vidsrc.sh/embed/" + m[1] + "/" + m[2] +
        (m[1] === "tv" ? "/" + (m[3] || 1) + "/" + (m[4] || 1) : "") + "?autoplay=1";
      const attempt = async (n) => {
        const api = "https://vidsrc.me/vs_src.php?type=" + m[1] + "&id=" + m[2] +
          (m[1] === "tv" ? "&season=" + (m[3] || 1) + "&episode=" + (m[4] || 1) : "") + "&autoplay=1&_=" + Date.now() + n;
        const r = await fetchT(api, { headers: { "User-Agent": VS_UA, Referer: outerRef, Accept: "application/json" } }, 3000);
        const d = r.ok ? await r.json().catch(() => null) : null;
        if (!d || typeof d.src !== "string") return null;
        const iu = new URL(d.src);
        if (!(iu.protocol === "https:" && !iu.username && !iu.password && !iu.port &&
            iu.hostname !== "vidsrc.me" && iu.hostname !== "vidsrc.sh" &&
            /^\/embed\/(movie|tv)\//.test(iu.pathname))) return null;
        const lr = await fetchT(iu.href, { headers: { "User-Agent": VS_UA, Referer: outerRef } }, 4000);
        const landing = lr.ok ? await lr.text() : "";
        const pm = landing.match(/"playerUrl":"([^"]+)"/);
        if (!pm) return null;
        const playerUrl = new URL(JSON.parse('"' + pm[1] + '"'), iu.origin);
        if (playerUrl.origin !== iu.origin) return null;
        const pr = await fetchT(playerUrl.href, { headers: { "User-Agent": VS_UA, Referer: iu.origin + "/" } }, 4000);
        const player = pr.ok ? await pr.text() : "";
        if (!/id="video"|ccBtn/.test(player) || /session expired/i.test(player)) return null;
        if (/"turnstile"\s*:\s*true/.test(player)) return { gate: true };
        return { host: iu.hostname, origin: iu.origin, html: player };
      };
      const wave = (base) => new Promise((resolve) => {
        let left = 3, done = false;
        for (let n = 0; n < 3; n++) attempt(base + n).then((u) => {
          if (done) return;
          if (u) { done = true; resolve(u); }
          else if (--left === 0) resolve(null);
        }).catch(() => { if (!done && --left === 0) resolve(null); });
      });
      // Second wave before the shielded outer: the fallback
      // cannot inspect cross-origin CC clicks, so exhaust the
      // proxied (fully shielded) path first.
      // Manual-speed cap (30 Dec): two sequential waves could
      // mint for ~20s before the fallback player even started,
      // while auto/manual parity is ~2s to picture. Cap the
      // whole proxied mint at 4.5s; on timeout the vfwrap
      // fallback (same title, picture+CC, sandboxed) starts at
      // once instead of waiting out dead attempts.
      const got = await Promise.race([
        (async () => (await wave(0)) || (await wave(3)))(),
        new Promise((r) => setTimeout(() => r(null), 4500)),
      ]);
      if (!got || got.gate) return req.query.vsexact ? vsShieldedOuter(target) : vsFallbackPlayer(m);
      const proxyBase = "/api/stream?vsproxy=" + encodeURIComponent(got.host) + "&path=";
      let html = vsStripAds(got.html)
        // relative gate/captcha/beacon endpoints -> this origin
        .replace(/"(\/(?:embed|vs_captcha)\/[^"]*\.php[^"]*)"/g, (mm, p) => '"' + proxyBase + encodeURIComponent(p) + '"');
      // Gate error: first retry a fresh proxied mint (fully
      // shielded), only then the shielded outer.
      const fbUrl = "/api/stream?vswrap=" + encodeURIComponent(target) +
        (req.query.vsretry ? "&vsfb=1" : "&vsretry=1") + (req.query.vsexact ? "&vsexact=1" : "");
      // fetch/XHR/sendBeacon shim: any other relative call the
      // player bundles make to the inner host goes via vsproxy
      // (CORS + ticket IP), everything else untouched.
      const fetchShim = "<script>(function(){var H=" + JSON.stringify(got.origin) + ",P=" + JSON.stringify(proxyBase) + ";"
        + "function rw(u){try{var x=new URL(u,document.baseURI);if(x.origin===H&&/^\\/(embed|vs_captcha)\\//.test(x.pathname))return P+encodeURIComponent(x.pathname+x.search);}catch(e){}return u;}"
        + "var f=window.fetch;window.fetch=function(u,o){return f.call(this,typeof u==='string'?rw(u):u,o)};"
        + "var xo=XMLHttpRequest.prototype.open;XMLHttpRequest.prototype.open=function(m,u){arguments[1]=rw(u);return xo.apply(this,arguments)};"
        + "if(navigator.sendBeacon){var sb=navigator.sendBeacon.bind(navigator);navigator.sendBeacon=function(u,d){return sb(rw(u),d)};}"
        + "})();</" + "script>";
      html = html.replace(/<head[^>]*>/i, (m2) => m2 + '<base href="' + vsEsc(got.origin) + '/">' + vsShim(fbUrl) + fetchShim);
      return vsServe(html);
    } catch { return vsRetryOrShielded(target); }
  }
  // Native mint: matchora embed page carries a pass (var PP); its
  // /api/play/<id>?pp= returns a signed HLS URL (ready=false +
  // reason=capacity when the channel is busy/not started). Mint
  // server-side so the site can play native (zero ads) when ready;
  // token may be IP-bound, so the site falls back to the wrapped
  // embed on any native error. Usage: /api/stream?pmnative=<id>
  if (req.query.pmnative) {
    const ch = String(req.query.pmnative);
    if (!/^\d{1,12}$/.test(ch)) return res.status(400).json({ error: "bad pmnative param" });
    const H = { "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131.0 Safari/537.36" };
    try {
      const page = await (await fetch("https://matchora.st/embed/channel/" + ch,
        { headers: { ...H, Referer: "https://balenshah.tech/channels.html" } })).text();
      const m = page.match(/var PP="([^"_][^"]*)"/);
      if (!m) return res.status(502).json({ error: "no pass" });
      const d = await (await fetch("https://matchora.st/api/play/" + ch + "?pp=" + encodeURIComponent(m[1]),
        { headers: { ...H, Referer: "https://matchora.st/embed/channel/" + ch, Accept: "application/json" } })).json();
      res.setHeader("Cache-Control", "no-store");
      return res.status(200).json({ ready: !!d.ready, reason: d.reason || null,
        url: d.ready && typeof d.url === "string" && d.url.startsWith("https://") ? d.url : null });
    } catch { return res.status(502).json({ error: "mint failed" }); }
  }

  // Daddy channel ad-strip wrapper (7 Dec 2026): Channel embeds
  // (dlhd/thedaddy -> dembed player) inject fake popup ads
  // (Firefox/Attention boxes, gift overlay) from an ad-network
  // script tag in the player page. Fetch the player page
  // server-side, remove every external script except the player's
  // own (pako, turnstile, relative player bundles), add a CSP
  // that only allows those script hosts, and serve it from here.
  // Picture + Turnstile ticket flow unchanged; ad script never
  // loads. Usage: /api/stream?ddwrap=<channel id>
  // Redeem proxy (8 Dec 2026 RE): player POSTs redeem=1 to its own
  // path to exchange Turnstile+HMAC proof for a ticket. From our
  // origin that POST hits us and returns HTML, so ticket fails and
  // manifest 403s (black playback error). Forward the exact body
  // to dembed server-side and return its JSON.
  if (req.query.ddredeem) {
    const ch = String(req.query.ddredeem);
    if (!/^\d{1,6}$/.test(ch)) return res.status(400).json({ error: "bad ddredeem param" });
    try {
      let body = "";
      if (typeof req.body === "string") body = req.body;
      else if (req.body && typeof req.body === "object") body = new URLSearchParams(req.body).toString();
      else { for await (const chunk of req) body += chunk; }
      const r = await fetch("https://dembed.st/premiumtv/daddy.php?id=" + ch, {
        method: "POST",
        headers: { "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131.0 Safari/537.36",
          "Content-Type": "application/x-www-form-urlencoded",
          Referer: "https://dembed.st/premiumtv/daddy.php?id=" + ch,
          Origin: "https://dembed.st" },
        body });
      const text = await r.text();
      res.setHeader("Content-Type", "application/json; charset=UTF-8");
      res.setHeader("Cache-Control", "no-store");
      return res.status(r.status).send(text);
    } catch { return res.status(502).json({ ticket: "" }); }
  }
  if (req.query.ddts) {
    res.setHeader("Content-Type", "text/html; charset=UTF-8");
    res.setHeader("Cache-Control", "no-store");
    const js = [
      "function L(m){var d=document.createElement('div');d.textContent=m;document.body.appendChild(d)}",
      "var n=0;",
      "var iv=setInterval(function(){",
      "  if(window.turnstile){clearInterval(iv);L('turnstile present ready='+(typeof window.turnstile.ready));",
      "    try{window.turnstile.render('#ts',{sitekey:'0x4AAAAAAF7J_a5qgDLdsENU',action:'watch',",
      "      callback:function(t){L('CALLBACK len '+t.length)},",
      "      'error-callback':function(c){L('ERROR '+c)},",
      "      'timeout-callback':function(){L('TIMEOUT')}})}catch(e){L('RENDER EX '+e.message)}",
      "  }else if(++n>100){clearInterval(iv);L('no turnstile')}",
      "},100);"
    ].join("\n");
    return res.status(200).send("<!doctype html><title>ddts</title><body style='background:#111;color:#0f0;font:14px monospace'><div>start</div><div id='ts'></div><script src='https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit'></" + "script><script>" + js + "</" + "script></body>");
  }
  if (req.query.ddtest) {
    const ch = String(req.query.ddtest);
    if (!/^\d{1,6}$/.test(ch)) return res.status(400).json({ error: "bad ddtest param" });
    const variant = String(req.query.variant || "");
    res.setHeader("Content-Type", "text/html; charset=UTF-8");
    res.setHeader("Cache-Control", "no-store");
    return res.status(200).send("<!doctype html><title>ddtest " + variant + "</title><body style='margin:0;background:#000'><div id='log' style='position:fixed;z-index:9;color:#0f0;background:rgba(0,0,0,.7);font:12px monospace;max-width:60vw'></div><script>window.addEventListener('message',function(e){if(String(e.data).indexOf('DDLOG')===0){var d=document.createElement('div');d.textContent=e.data;document.getElementById('log').appendChild(d)}});</" + "script><iframe src='/api/stream?ddwrap=" + ch + (variant ? "&variant=" + encodeURIComponent(variant) : "") + "' style='width:100vw;height:100vh;border:0' allow='autoplay; fullscreen' allowfullscreen></iframe></body>");
  }
  if (req.query.ddwrap) {
    const ch = String(req.query.ddwrap);
    const variant = String(req.query.variant || "");
    if (!/^\d{1,6}$/.test(ch)) return res.status(400).json({ error: "bad ddwrap param" });
    const H = { "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131.0 Safari/537.36" };
    try {
      const r = await fetch("https://dembed.st/premiumtv/daddy.php?id=" + ch,
        { headers: { ...H, Referer: "https://thedaddy.li/stream/stream-" + ch + ".php" } });
      let html = await r.text();
      if (!r.ok || html.length < 10000) return res.status(502).json({ error: "player page failed" });
      // Drop external scripts not on the player allowlist.
      html = html.replace(/<script[^>]*src=["']([^"']+)["'][^>]*>\s*<\/script>/gi, (m, src) => {
        const ok = src.startsWith("https://cdn.jsdelivr.net/") ||
          src.startsWith("https://challenges.cloudflare.com/") ||
          (!src.includes("://") && !src.startsWith("//"));
        return ok ? m : "";
      });
      // Strip inline ad calls (aclib popunder / overlay zones).
      html = html.replace(/<script[^>]*>[\s\S]*?<\/script>/gi, (m) =>
        /aclib|runPop|runBanner|zoneId/.test(m) && m.length < 5000 ? "" : m);
      // Block JW ad system hosts (connatix/usrpubtrck/jwplatform
      // VAST) while allowing player + manifest edge (*.top).
      const csp = "script-src 'unsafe-inline' 'unsafe-eval' https://cdn.jsdelivr.net https://challenges.cloudflare.com https://dembed.st https://*.jwpcdn.com https://*.jwplayer.com https://*.jwplatform.com blob: data:; " +
        "connect-src * blob: data:; " +
        "media-src * blob: data:; img-src https://dembed.st https://*.jwpcdn.com https://*.jwplayer.com https://*.jwplatform.com data: blob:; style-src 'unsafe-inline' https://dembed.st https://*.jwpcdn.com; " +
        "frame-src https://challenges.cloudflare.com; worker-src blob:; font-src https://*.jwpcdn.com data:";
      html = html.replace(/<head[^>]*>/i, (m) => m +
        '<base href="https://dembed.st/premiumtv/">' +
        "<script>(function(){var f=window.fetch;function log(m){try{parent.postMessage('DDLOG '+m,'*')}catch(e){}}window.fetch=function(u,o){var orig=String(u&&u.url||u);try{if(o&&o.method==='POST'&&String(o.body||'').indexOf('redeem=1')!==-1){u='/api/stream?ddredeem=" + ch + "';log('redeem-post')}}catch(e){}var pr=f.call(this,u,o);try{pr.then(function(r){log(orig.split('?')[0].slice(-60)+' -> '+r.status)}).catch(function(e){log(orig.split('?')[0].slice(-60)+' ERR '+e.message)})}catch(e){}return pr};window.addEventListener('error',function(e){log('window-error '+(e.message||'').slice(0,80))});})();</" + "script>" +
        (variant === "nocsp" || variant === "bare" ? "" : '<meta http-equiv="Content-Security-Policy" content="' + csp + '">') +
        // Overlay cleaner: ad overlays are anchor/img badges the
        // player bundle injects; player controls are not anchors.
        (variant === "noclean" || variant === "bare" ? "<script>" : "<script>(function(){function clean(){try{" +
        "document.querySelectorAll('a[href]').forEach(function(a){a.remove()});" +
        "document.querySelectorAll('iframe').forEach(function(f){if(!/challenges\\.cloudflare/.test(f.src||''))f.remove()});" +
        "document.querySelectorAll('img').forEach(function(i){i.remove()});" +
        "if(document.body)Array.from(document.body.children).forEach(function(el){" +
        "if(!['player','ts','unmute','msg'].includes(el.id)&&el.tagName!=='SCRIPT')el.remove()});" +
        "document.querySelectorAll('div').forEach(function(d){var t=(d.innerText||'').trim();" +
        "if(t.length<90&&/Reward Zone|Is your browser Firefox|^Download|Attention/.test(t)&&!d.querySelector('video'))d.remove()});" +
        "}catch(e){}}new MutationObserver(clean).observe(document.documentElement,{childList:true,subtree:true});" +
        "document.querySelectorAll('button,div,span,a').forEach(function(b){var t=(b.innerText||'').trim();" +
        "if(/^(Continue|OK)$/.test(t)&&/Attention|confirm/.test(document.body.innerText||''))b.click()});" +
        (variant === "noclean" || variant === "bare" ? "" : "setInterval(clean,1000);})();") + "</" + "script>"));
      // Fallback: some channels' verification refuses the cleaned
      // origin ("Verification failed"). Detect it and fall back to
      // the original player (ads return, but picture beats black).
      const fb = variant ? "" : "<script>(function(){var done=false,errSince=0;function chk(){if(done)return;" +
        "var t=document.body?(document.body.innerText||''):'';" +
        "var v=document.querySelector('video');if(v&&!v.paused&&v.currentTime>0){errSince=0;return}" +
        "if(/Verification failed|Playback error|cannot be played/.test(t)){if(!errSince)errSince=Date.now();" +
        "if(Date.now()-errSince>8000){done=true;location.replace('https://dlhd.st/stream/stream-" + ch + ".php')}}else errSince=0}" +
        "setInterval(chk,1500);setTimeout(chk,4000);})();</" + "script>";
      html = html.includes("</body>") ? html.replace("</body>", fb + "</body>") : html + fb;
      res.setHeader("Content-Type", "text/html; charset=UTF-8");
      res.setHeader("Cache-Control", "no-store");
      return res.status(200).send(html);
    } catch { return res.status(502).json({ error: "ddwrap failed" }); }
  }
  // Channel redirect resolver (22 Dec 2026): some FAST channel
  // links are redirector URLs whose 302 has no CORS header, so
  // hls.js cannot follow them in Chrome even though the final CDN
  // manifest is CORS-open. Return the final URL as JSON only —
  // video still plays direct from the CDN, nothing is proxied.
  // Allowlist: jmp2.uk/stvp-<id> only, final must be https .m3u8.
  if (req.query.chresolve) {
    let target = "";
    try {
      const t = new URL(String(req.query.chresolve));
      if (t.protocol === "https:" && !t.username && !t.password && !t.port &&
          t.hostname === "jmp2.uk" && /^\/stvp-[A-Za-z0-9]+$/.test(t.pathname)) target = t.href;
    } catch { /* bad url below */ }
    if (!target) return res.status(400).json({ error: "bad chresolve param" });
    try {
      let url = target;
      for (let hop = 0; hop < 4; hop++) {
        const r = await fetch(url, { redirect: "manual", headers: { "User-Agent": "Mozilla/5.0" } });
        const loc = r.headers.get("location");
        try { if (r.body) await r.body.cancel(); } catch { /* ignore */ }
        if (r.status >= 300 && r.status < 400 && loc) { url = new URL(loc, url).href; continue; }
        break;
      }
      if (!url.startsWith("https://") || !/\.m3u8(\?|$)/i.test(url)) {
        return res.status(502).json({ error: "no manifest" });
      }
      res.setHeader("Cache-Control", "public, s-maxage=600, stale-while-revalidate=3600");
      return res.status(200).json({ url });
    } catch { return res.status(502).json({ error: "resolve failed" }); }
  }
  const id = req.query.id;
  if (!id || !/^\d+$/.test(id)) {
    return res.status(400).json({ error: "Invalid id" });
  }
  // FIX 2026-11-12: huritv9/getlink.php is gone (http 301 -> https 404
  // "File not found"), so the minter returned "Upstream failed" for
  // every channel. huritv8/getlink.php still returns a live signed
  // .m3u8, so use that. (Techjail's own homepage is empty; the
  // service appears to have moved/renamed the endpoint.)
  const target = `https://tv.techjail.net/huritv8/getlink.php?vv=1&CHID=${id}`;
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 20000);
    const r = await fetch(target, {
      headers: {
        "User-Agent":
          "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) " +
          "AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1",
        Referer: "http://tv.techjail.net/v9x9/",
      },
      signal: controller.signal,
    });
    clearTimeout(timer);
    const text = (await r.text()).trim();
    if (!r.ok || !text.startsWith("http")) {
      return res.status(502).json({ error: "Upstream failed" });
    }
    return res.status(200).json({ url: text });
  } catch {
    return res.status(502).json({ error: "Upstream error" });
  }
}
