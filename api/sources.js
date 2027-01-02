// api/sources.js — unified multi-source aggregator for the Live Streams
// page and the stream.html player.
//
// One call returns EVERY source that carries a match, ranked best-first,
// so the player auto-plays the top source and lists the rest as Server
// buttons. The response never names a provider — sources are identified
// only by kind/ref/quality; the site labels them Server 1, 2, 3...
//
// GET /api/sources?home=<team1>&away=<team2>
//   -> { home, away, sources: [{kind, ref, quality}], startTs, status, fetchedAt }
// GET /api/sources?list=1
//   -> { matches: [{home, away, league, sport, startTs, status, sources}],
//        fetchedAt }
// GET /api/sources?...&debug=1 -> + { debug: {<upstream>: {ok, ms, n} } }
//      (debug output only with DEBUG_TOKEN env set + x-debug-token
//      header / ?debug_token= presented; otherwise ignored)
// GET /api/sources?resolve=1&kind=<kind>&ref=<ref>[&iframe=<embed url>]
//   -> { kind: 'hls'|'dash', url[, key] } for a directly playable
//      link minted fresh at click time (never stored), or
//      { kind: 'iframe', url } when only the embed exists.
//      No-store: resolved links are signed and time-limited.
//
// Source kinds:
//   tvapp     ref = numeric id, native HLS via the TVApp minter
//             /stream?id=<id> (1080p, needs the StripLoader)
//   footybite ref = numeric id, native HLS via the Footybite minter
//             /stream?id=<id> (best variant, usually 720p)
//   sf        ref = StreamFree stream key; the resolver returns the
//             embed URL (iframe). A signed .m3u8 CAN be minted
//             server-side, but its token is bound to the minter's
//             IP — it 403s in every real browser (proven 29 Nov
//             2026, MRET capture), and the browser cannot mint its
//             own tokens (the embed page sends no CORS header), so
//             the embed — which mints in-browser — is the only
//             working route. is_external links stay direct.
//   reed      ref = event embed URL from fixtures.st (Reedstreams
//             public API): Admin/Reed/Alpha source groups, ~2-5
//             servers/match. Same fixtures as ppv (Admin 1 IS the
//             ppv iframe, deduped by ref) plus the _540p SD twin,
//             home/away-feed variants and Reed/Alpha embeds ppv
//             drops. Alpha (reedstreams.pk/embed) resolves
//             server-side to direct DASH + ClearKey (packed
//             candidates unwrapped by the page's own WASM gate,
//             manifest/decrypt probed — see resolveReedAlpha);
//             any failure keeps the server as the ad-stripped
//             player-proxy embed (raw unsandboxed it loads an
//             ad tag — proxy strips it, server kept).
//   ppv       ref = ppv.st embed URL (iframe only — no direct link
//             is exposed anywhere; its player resolves the stream
//             at runtime via an obfuscated same-origin POST)
//   pit       ref = Pitsport program id; the resolver returns the
//             embed URL (iframe). The watch API mints a direct HLS
//             URL, but its token is bound to the minter's IP — it
//             403s in every real browser (proven 29 Nov 2026,
//             MRET capture), and the browser cannot mint its own
//             (/programs/{id}/play sends no CORS header), so the
//             embed — which mints in-browser — is the only route.
//   fly       ref = FlyEmbed IframeURL (iframe only — its ticket
//             URL is built at runtime inside an obfuscated player
//             script; the embed still works)
//   bintv     ref = BINTV event embed URL, resolved at click time to
//             a direct DASH manifest + ClearKey from the page's
//             STREAM object; iframe field = the embed URL
//   livetv    ref = LiveTV gowm.php URL, resolved at click time to a
//             direct .m3u8 from the webplayer's P2P page (tvope
//             events only — the gowm page's own link, plus the
//             links-page tvope alternatives; alieztv/youtube
//             events stay iframes)
//   cdnlivetv ref = CDN Live TV channel name + "||" + country code;
//             resolved at click time to a native 720p .m3u8: the
//             channel player page splits the manifest URL into
//             base64 fragments joined by a decode function
//             (names randomized per load — parsed generically,
//             never hardcoded). The manifest is CORS * and
//             replays from any IP (proven in the user's Chrome
//             30 Nov 2026). Attached ONLY when the events
//             endpoint maps the match to the channel — channels
//             are 24/7, and attaching one to a match it does
//             not carry shows the wrong match (the FlyEmbed
//             lesson, round 7). `iframe` = the channel player
//             page, the fallback when the resolve fails.
//   zicotv    bp.zicotv.cc player URLs are kind "zico" (ref =
//             player id, iframe = the player page): the resolver
//             extracts the page's signed renew URL and the
//             viewer's browser mints the .m3u8 itself (see
//             resolveZicotv). Other hosts stay kind "iframe".
//             The events API fans out to many embed hosts; hosts
//             already covered by other upstreams
//             (taifood-blog.asia, dlhd.pk / thedaddy.li) and
//             placeholder hosts (google.com) are filtered out
//   fx1       ref = Matchora embed/match/<fx>?ch=<channel> URL
//             (Flixivo Server 1 upstream, 28 Dec 2026 leg). Event
//             row assigns channels[] with playing/watching flags;
//             player is native HLS behind a page-pass (PP) mint
//             (/api/play/<ch>?fx=&pp=, expires_in 600, referer-
//             bound: site referer 403s manifest+segments, ACAO is
//             matchora-only — 29 Dec 2026 probe). Resolve is a
//             pure transform to the Azure-pinned ?fxplay=1
//             minting manifest proxy below (mint + manifest +
//             segment proxy share one egress, no iframe/ads, the
//             signed URL never reaches resolve/list/cache).
//             Channel names are internal identity only, never UI.
//   fx2       ref = Rigiy event URL ?source=manual&stream=N
//             (Flixivo Server 2 / Trendy upstream). Nested iframe
//             wrappers, referer-allowlisted at every hop; intact
//             chain only for now (ads inside rigiy page), ranks
//             last. Listing via direct API raced with the Flixivo
//             proxy (direct is Cloudflare-blocked from some IPs).
//             in the collector.
//   huri      ref = event embed URL from the Huribatas live feed
//             (AES-GCM .bin decrypted server-side; links only
//             appear live / <=60 min before kickoff, and carry
//             DRM keys in the query — never logged, never probed)
//   dami      ref = event embed URL from the DAMITV public API
//             (channel-mapped embeds, playback unverified
//             server-side — the embed fetch 403s direct, so no
//             probe; ranks below every native kind). SportivoNow
//             ondemand channels reuse this kind/ref exactly, so
//             dedupeSources drops the duplicate server.
//   ppv       also carries SportivoNow offside channels: the
//             wrapper's inner embed when it has one (exact ref,
//             dedupes vs the ppv leg), else the offside native
//             player ref (ad-stripped via the player proxy).
//   offside   ref = offside.st public-API embed URL, one per
//             sources[] row (event-row assignment, channel name
//             in _channel only, never surfaced). Five shapes:
//             league/date/slug/N (own JW player, frame-ancestors
//             * but sandbox-guard + aclib popunder -> ad-strip
//             proxy), echo/<hash> + aura/<id> + tim/<slug> +
//             ppv/<id> (690B shells, frame-ancestors offside-only
//             + aclib -> unwrap inner at resolve: aura/echo/tim/
//             ppv = ad-stripped inner. Aura's HLS segments are
//             WebP-wrapped TS only its segment-decoder unwraps,
//             so a bare native mproxy URL plays black).
//             "PC only" rows kept, rank-demoted; at resolve
//             their enc AES-GCM blob is decrypted server-side
//             (exact picked index) to direct DASH+ClearKey,
//             falling back to the ad-stripped league embed.
//   falcon    ref = FalconStreams iframeStreams embed (kingdome
//             / streamec / streamer / hls / embdlol / strmfree)
//             or match-page ref. Kingdome resolves to direct
//             HLS via the Azure ?kingplay=1 strip proxy when
//             its segments prove PNG-prefixed TS (WebP/ALPH
//             channels keep the ad-stripped embed); embdlol
//             routes to the pit browser-mint, strmfree to sf.
//   iframe    ref = full embed URL (DaddyLive — its player never got
//             past the robot/Turnstile gates, so no direct link)
//   hls       ref = direct .m3u8 URL (already resolved)
//   dash      ref = direct DASH manifest URL (+ key for ClearKey)
//
// Ranking (best first): TVApp native 1080p, StreamFree 1080p,
// Footybite native 720p, BINTV direct DASH, LiveTV direct HLS,
// CDN Live TV native 720p, Pitsport HD/UHD, ppv HD iframe,
// FlyEmbed iframe, ZicoTV / DaddyLive iframe. Direct native
// playback outranks iframes at the same quality because it
// carries no ad-wrapped embed page.
// (StreamFree/Pitsport rank as embeds now: their minter-minted
// direct links are IP-bound and 403 in browsers — see the
// resolvers. The embed is their working route.)
// DaddyLive is hidden entirely when a direct source plays for the
// same match (see hideAdServer) — its iframe carries an ad overlay
// that cannot be stripped, and no direct link exists for it.
//
// Status / startTs: every collector reports the match's kickoff
// (startTs, unix seconds) and whether it is live or upcoming, so
// the list page can show soon-cards and the player can wait
// instead of auto-playing an empty pre-kickoff embed. A match
// whose kickoff is more than 12h away, or that ended over 3h ago,
// is skipped entirely.
//
// NOTE (Vercel Hobby 12-function limit, see VERCEL_NOTES.md): api/
// held 10 function files before this one; this is #11. Do not add
// another .js file to api/ without checking the count first.
//
// Upstream notes (verified live 29 Nov 2026):
// - TVApp / Footybite minters answer from mret.balenshah.tech with
//   CORS * (only when an Origin header is sent); still fetched
//   server-side here so one call covers every source.
// - StreamFree, ppv.st, FlyEmbed, TimStreams send CORS * too, but
//   are fetched here so the browser makes one call instead of six.
// - Pitsport sends ACAO for balenshah.tech only; DaddyLive and
//   LiveTV send no CORS at all, so their HTML is parsed here.
// - TimStreams is NOT a video source (its streams are short links
//   to landing pages, not embeds) and is skipped.
// - DaddyLive's player never played in the user's Chrome (robot /
//   Turnstile gates, JWPlayer 232404) — it ranks last, as a
//   last-resort alternate only. MRET capture 29 Nov 2026 proved no
//   direct link exists for it (video arrives over WebRTC P2P — zero
//   manifest/segment requests), so hideAdServer drops it whenever
//   a direct source plays for the same match.
// - CDN Live TV (round 12, 30 Nov 2026): the channels + events
//   APIs answer with ?user=cdnlivetv&plan=free (no key; bare
//   paths 401). The player page needs a browser User-Agent
//   (bare curl 401s) and splits the manifest URL into base64
//   fragments — parsed generically, never hardcoded. The
//   manifest is CORS * and replays from any IP (proven in the
//   user's Chrome 30 Nov 2026, Sky Sports Main Event).
//   Measured 720p on two "FHD" channels — the label lies.
//   ToS grey area: the free plan's terms say multi-domain use
//   is "No" (Premium €500/mo allows authorized domains); the
//   manifest route bypasses their player/ads. Events coverage
//   is thin for soccer (1 event at check) and heavy on NFL /
//   Basketball — CDN attaches to few football matches.
// - ZicoTV (round 12): one clean events API (475 events, no
//   auth, ACAO *), iframe-only, quality labels unverified;
//   its "direct" entries are fake (viloud wrapper around an
//   unreachable host) and are skipped.

const UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/157.0.0.0 Safari/537.36";

// --- Worker subrequest budget (29 Dec 2026) ----------------------
// Cloudflare free Worker: 50 subrequests/request. A cold list
// build raced mirrors (bintv3+livetv2+dami3+fx9+4), probed 31
// embed hosts, fanned sportivo out to ~75 and probed every live
// match x12 - quota died BEFORE cache.put, so put failed,
// x-atv-cache=bypass-store, and every repeat poll rebuilt.
// Hard cap: 40 counted fetches per handler request on Worker
// (cache.match+put+peer still fit under 50). Azure Node has no
// caches global and no quota: uncapped, full fanout/probes.
// Optional work (host/sportivo/s4u-watch/espn/probe fanout) may
// only spend while >=8 remain for base legs/peer/cache; base
// collector first-fetches and peer fill spend to the cap.
// Exhaustion throws SUB_BUDGET: legs fall to legMemo last-good,
// probes read soft (server kept, identity still gated), sportivo
// keeps partial/memo - coverage/servers are not dropped for quota.
const IS_WORKER = typeof globalThis.caches !== "undefined";
const SUB_LIMIT = 40;
const SUB_RESERVE = 8;
// Peer-list rescue reserve (29 Dec 2026 offside=0 snapshot):
// non-optional second-wave mirror walks could spend all 40
// before the peer fetch that rescues a failed leg, so the
// rescue threw SUB_BUDGET and a cold isolate published a
// kind-less list (offside/sf/ppv 0, no peerMerged). Hold the
// last 2 subrequests for the peer fetch (fetch + one hop);
// legs/probes keep every server they had, they just cannot
// spend the rescue slot.
const SUB_PEER_RESERVE = 2;
let _als = null;
try { _als = new (require("node:async_hooks").AsyncLocalStorage)(); } catch {}
let _subFallback = null;
function subCtx() { return _als ? _als.getStore() : _subFallback; }
function withSubBudget(fn, probeLimit) {
  if (!IS_WORKER) return fn();
  const ctx = { used: 0, limit: SUB_LIMIT, optional: false,
                probes: 0, probeLimit: probeLimit == null ? 10 : probeLimit };
  if (_als) return _als.run(ctx, fn);
  const prev = _subFallback; _subFallback = ctx;
  return Promise.resolve().then(fn).finally(() => { _subFallback = prev; });
}
function withOptionalSub(fn) {
  const ctx = subCtx();
  if (!ctx || !IS_WORKER) return fn();
  if (_als) return _als.run({ ...ctx, optional: true, _root: ctx._root || ctx }, fn);
  const prev = ctx.optional; ctx.optional = true;
  return Promise.resolve().then(fn).finally(() => { ctx.optional = prev; });
}
function withReserveSub(fn) {
  const ctx = subCtx();
  if (!ctx || !IS_WORKER) return fn();
  if (_als) return _als.run({ ...ctx, optional: false, useReserve: true, _root: ctx._root || ctx }, fn);
  const prevO = ctx.optional, prevR = ctx.useReserve;
  ctx.optional = false; ctx.useReserve = true;
  return Promise.resolve().then(fn).finally(() => { ctx.optional = prevO; ctx.useReserve = prevR; });
}
function spendSub() {
  const ctx = subCtx();
  if (!ctx || !IS_WORKER) return;
  const root = ctx._root || ctx;
  const cap = ctx.optional ? root.limit - SUB_RESERVE
    : ctx.useReserve ? root.limit : root.limit - SUB_PEER_RESERVE;
  if (root.used >= cap) {
    const e = new Error("subrequest budget exhausted");
    e.code = "SUB_BUDGET"; throw e;
  }
  root.used++;
}
function spendProbe() {
  const ctx = subCtx();
  if (!ctx || !IS_WORKER) return true;
  const root = ctx._root || ctx;
  if (root.probes >= root.probeLimit) return false;
  root.probes++; return true;
}
async function subFetch(url, init) { spendSub(); return fetch(url, init); }
// Sequential first-success mirror walk (Worker quota: racing
// mirrors spends a subrequest per mirror even when first wins).
// Azure keeps the parallel race (latency, no quota).
async function firstSuccessMirror(thunks) {
  if (!IS_WORKER) return Promise.any(thunks.map((f) => f()));
  let lastErr;
  for (const f of thunks) {
    try { return await f(); } catch (e) {
      lastErr = e;
      if (e && e.code === "SUB_BUDGET") throw e;
    }
  }
  throw lastErr || new Error("all mirrors failed");
}


/* Ad-strip player proxy (26 Dec 2026, Altekma v Fenerbahce
   volleyball: ADEX "Verify you are human" wall). User rule:
   do NOT remove the server, remove the ads. The dami/huri
   embed shell (ondemand.st) loads its ad/verify stack from
   /js/ef-loader.min.js (obfuscated; ADEX verify iframe +
   popunder loader inline) and refuses sandboxed iframes
   (ab-wall), so sandbox/shield alone cannot strip it and
   the inner .m3u8 403s outside the player (token-bound).
   Fix keeping the server: serve the SAME player page from
   here with the ad loader script removed, popunder stubbed,
   sandbox wall hidden, and a CSP that blocks ad frames and
   third-party ad scripts (frame-src none kills the ADEX
   verify iframe; script-src only the player's own hosts).
   Stream/media/connect stay open so playback is unchanged. */
// Pin ad-shell chain to Azure stable egress (27 Dec black
// Server 1 proven): ch-token is IP-bound; Cloudflare Workers
// egress rotates between mint and manifest proxy -> 502 ->
// black. Azure VM IP stable: mint+mproxy same host = 200 3/3.
const PLAYER_PROXY_BASE = "https://minter.balenshah.tech";
function isAdShellEmbed(url) {
  try {
    const u = new URL(String(url || ""));
    const h = u.hostname.toLowerCase();
    if (/(^|\.)ondemand\.st$/.test(h) || /(^|\.)damitv\.st$/.test(h))
      return true;
    // Reedstreams Alpha player (29 Dec 2026 probe): unsandboxed
    // it injects an ad tag (bvtpk.com) before the player; the
    // tag is skipped only inside a sandboxed iframe, which the
    // site no longer uses. Same keep-server/strip-ads proxy:
    // CSP below blocks the ad host, window.open is stubbed.
    // Offside family: league player + unwrapped echo (hls.st) /
    // tim (*.ddns.net) / ppv (streamer.st) inners carry aclib
    // popunder; aura inner listed (resolve goes native HLS).
    if (h === "offside.st" || h.endsWith(".offside.st") || h === "hls.st" ||
        h === "frame.embedme.cfd" || h === "clappr.embedme.cfd" || h === "streamer.st" || // sv199 aura admin inner
        /^[a-z0-9-]+\.ddns\.net$/.test(h)) return true;
    if (/(^|\.)matchora\.(pro|st)$/.test(h)) return true;
    // fx2 rigiy wrapper + falcon unknown embeds (kingdome/
    // streamec): raw they carry ads and the rigiy inner 403s
    // referer-locked; keep the server, play via ad-strip proxy.
    if (/(^|\.)(rigiy\.st|trendy448\.st|kingdome\.top|streamec\.st)$/.test(h))
      return true;
    // LiveTV t=ifr direct embeds (30 Dec 2026): ad-heavy cast
    // pages; only ever served through the ad-strip proxy.
    if (h === "dlstreams.pk" || h === "emb.apl126.xyz" ||
        h === "emb.apl124.xyz") return true;
    // iframe aclib shell (30 Dec audit): keep server, ad-strip.
    if (/(^|\.)sportsonliinne\.click$/.test(h)) return true;
    if (/(^|\.)falconstreams\.st$/.test(h)) return true;
    // sf/tap4 raw embeds carry aclib/popunder (2 Jan audit):
    // keep the server, always ad-strip proxy, never raw.
    if (/(^|\.)(strmfree\.st|tap4sport\.st)$/.test(h)) return true;
    // Falcon iframeStreams also carry embdlol embeds (10/133
    // srcs, 2 Jan census): plum.js popunder + sandbox guard,
    // same keep-server/strip-ads proxy (resolve normally
    // routes the slug to the pit browser-mint instead).
    if (/(^|\.)embdlol\.st$/.test(h)) return true;
    return h === "reedstreams.pk" && /^\/embed\//.test(u.pathname);
  } catch { return false; }
}
/* Black-picture fix (26 Dec 2026, Altekma proxy: no ADEX but
   black). Root causes, all origin/query binding:
   1. Player reads url/id/name/resolve from location.search.
      Nesting the embed in ?u= hid every param -> no stream.
      Proxy URL now carries the original query at top level
      (phost/ppath say where it came from) + nopop=1, which
      the shell's own popunder loader honours.
   2. Ticket mints are referer-bound: /papi/ad-session,
      /papi/ad-verify, /papi/hls-token, /papi/feed/resolve/*
      are relative + no ACAO, and <manifest-host>/papi/ch-token
      403s with a workers.dev referer/origin (200 only with
      an ondemand.st referer; a browser cannot forge Referer).
      A fetch shim injected before every player script routes
      those mints same-origin to ?papi=1 below, which forwards
      with the player referer and returns the ticket to the
      browser; manifest/segments still load direct in-browser.
   3. CSP frame-src 'none' also killed the player's own inner
      embed variant; frame-src now allows only the player
      hosts (ADEX/ad frames stay blocked), worker-src blob
      for the segment worker. */
function adStrippedPlayerUrl(url) {
  try {
    const u = new URL(String(url));
    const q = new URLSearchParams(u.search);
    // Offside league player reads slug/sourceIndex from
    // location.search when the pretty pathname is gone (proxy
    // pathname is /api/sources): carry both explicitly.
    // sourceIndex indexes the player's FILTERED source list
    // (aura/ppv/tim/echo rows removed player-side), which for
    // league rows matches number-1 only while league rows lead
    // the API list — collector order preserves that today.
    const lm = u.pathname.match(/^\/embed\/[^/]+\/\d{4}-\d{2}-\d{2}\/([^/]+)\/(\d+)$/);
    if (u.hostname.toLowerCase().endsWith("offside.st") && lm) {
      q.set("slug", decodeURIComponent(lm[1]));
      q.set("sourceIndex", String(Math.max(0, Number(lm[2]) - 1)));
    }
    q.set("player", "1");
    q.set("phost", u.hostname);
    q.set("ppath", u.pathname);
    if (!q.has("nopop")) q.set("nopop", "1");
    // sv199: aura clappr player via Worker (manifest open,
    // segments direct+decoder; no IP-bound mint). Azure pin
    // served bad-player-url while Azure lags sv199 deploy.
    const base = u.hostname.toLowerCase() === "clappr.embedme.cfd"
      ? "https://aayush-tv-minter.aayushjoshi592.workers.dev"
      : PLAYER_PROXY_BASE;
    return base + "/api/sources?" + q.toString();
  } catch {
    return PLAYER_PROXY_BASE + "/api/sources?player=1&u=" + encodeURIComponent(String(url));
  }
}
function stripPlayerAds(html, pageUrl) {
  let out = String(html || "");
  // Remove ad/verify loader scripts (ef-loader = ADEX stack).
  // Offside family: aclib (acscdn) popunder on every shell/inner,
  // aura scatteramarth, tim plum/sand/reliedhounder/disable-devtool.
  out = out.replace(/<script[^>]+src=["'][^"']*(ef-loader|adex|pop[-_]?under|popads|exoclick|propeller|adsterra|hilltopads|clickadu|aclib|acscdn|al5sm|clearonclick|googletagmanager|analytics\.boredflix|scatteramarth|reliedhounder|\/plum\.js|\/sand\.js|disable-devtool)[^"']*["'][^>]*>\s*<\/script>/gi, "");
  // PopUnder lib (streamer/ppv shells): the library itself is
  // an inline block defining PopUnder/aclib — the window.open
  // shim alone left the code in the page. Remove any inline
  // script carrying the lib, whatever its size; player scripts
  // do not define PopUnder/runPop.
  out = out.replace(/<script(?![^>]+src=)[^>]*>(?:(?!<\/script>)[\s\S])*?(\bPopUnder\b|pop[-_]?under|aclib|runPop)(?:(?!<\/script>)[\s\S])*?<\/script>/gi, "");
  // Matchora inline ad stack: click-gated aclib runPop, al5sm
  // tag loader, clearonclick pop burst — remove whole inline
  // block, keep player script (CH/FX/PP stamps + hls.js).
  out = out.replace(/<script(?![^>]+src=)[^>]*>(?:(?!<\/script>)[\s\S])*?(aclib\.runPop|al5sm\.com|clearonclick\.com|pagead2\.googlesyndication)(?:(?!<\/script>)[\s\S])*?<\/script>/gi, "");
  // Remove ad iframes baked into the shell.
  out = out.replace(/<iframe[^>]+src=["'][^"']*(adex|popunder|exoclick|adsterra)[^"']*["'][^>]*>[\s\S]*?<\/iframe>/gi, "");
  out = out.replace(/<div[^>]*(?:id|class)=["'][^"']*(?:sbWall|ab-wall|sandbox)[^"']*["'][^>]*>[\s\S]*?<\/div>/gi, "");
  // Remove small inline ad/guard scripts only (aclib runPop,
  // offside sandbox guard + embed-probe, hls.st /runtime.js aclib
  // loader). Size cap: the league player's main script also
  // mentions __OFFSIDE_BLOCKED and must survive.
  out = out.replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, (m) =>
    m.length < 8000 && /aclib|runPop|__OFFSIDE_BLOCKED|osd-sandbox-block|embed-probe|\/runtime\.js/.test(m)
      ? "" : m);
  const page = (() => { try { return new URL(pageUrl); } catch { return new URL("https://ondemand.st/player/hls/"); } })();
  const shim =
    "<script>(function(){" +
    "var PH=" + JSON.stringify(page.hostname) + ",PP=" + JSON.stringify(page.pathname) + ";" +
    // Blackburn black (26 Dec): relative mint fetches resolve
    // against document.baseURI (the <base> = player host), NOT
    // location.href (workers.dev). Resolving against location
    // sent phost=workers.dev -> mint proxy 400 -> no ticket ->
    // black, no ads. Fulham plays because it is native tvapp.
    // Fix: baseURI resolve + location-host maps to PH, XHR shim
    // (hls.js uses XHR, not fetch), meta no-referrer below.
    "var BASE=document.baseURI||location.href;" +
    // Audit 27 Dec: PREF is the FULL original embed referer
    // (host+path+query minus our proxy params), not host+path
    // only — ticket mints may bind to the full referer.
    "var PQ=new URLSearchParams(location.search);['player','phost','ppath','nopop'].forEach(function(k){PQ.delete(k)});var PREF=PH+PP+(PQ.toString()?'?'+PQ.toString():'');" +
    "function isMint(u){return /^\\/papi\\/(ad-session|ad-verify|hls-token|ch-token)(\\/|$)/.test(u.pathname)||/^\\/papi\\/feed\\/resolve\\//.test(u.pathname)||u.pathname==='/chat/sup-ok'||/^\\/api\\/(play|report)\\/[A-Za-z0-9_-]+$/.test(u.pathname)||u.pathname==='/api/cap';}" +
    "function mintUrl(u){var t=new URL('/api/sources',location.href);t.searchParams.set('papi','1');t.searchParams.set('phost',u.hostname===location.hostname?PH:u.hostname);t.searchParams.set('ppath',u.pathname);t.searchParams.set('pref',PREF);u.searchParams.forEach(function(v,k){t.searchParams.set('pq_'+k,v)});return t.href;}" +
    "var of=window.fetch;" +
    "var ST={manOk:0,manFail:0,segOk:0,segFail:0,last:0};" +
    "function mproxyUrl(u){var t=new URL('/api/sources',location.href);t.searchParams.set('mproxy','1');t.searchParams.set('mu',u.href);t.searchParams.set('pref',PREF);return t.href;}" +
    "function hlsUrl(u){var t=new URL('/api/sources',location.href);t.searchParams.set('hls','1');t.searchParams.set('mu',u.href);t.searchParams.set('pref',PREF);return t.href;}" +
    // Audit 27 Dec: BAD remembers direct URLs that failed
    // (status 0/CORS, >=400, or soft-dead 200) so a fresh
    // loader retry goes straight to the proxy instead of
    // looping direct->fail. isOwn excludes our own
    // ?mproxy/?hls URLs (their mu= ends in .m3u8/.ts, so
    // they matched isMan/isSeg and would wrap proxy-in-proxy
    // -> 400); manifest->mproxy segment/key->hls stays intact.
    "var BAD={};" +
    "function isOwn(u){return u.hostname===location.hostname&&u.pathname==='/api/sources';}" +
    "function isMan(u){return !isOwn(u)&&/\\.m3u8(\\?|$)/i.test(u.href);}" +
    "function isSeg(u){return !isOwn(u)&&/\\.(ts|m4s|key|mp4|aac)(\\?|$)/i.test(u.href);}" +
    "function proxyFor(u){return isMan(u)?mproxyUrl(u):hlsUrl(u);}" +
    "function manOkText(t){return /(^|\\n)\\s*#EXTM3U/.test(String(t||'').slice(0,4096));}" +
    "function manOkXhr(x){try{var rt=x.responseType;if(rt===''||rt==='text')return manOkText(x.responseText);if(rt==='arraybuffer'&&x.response){var b=new Uint8Array(x.response.slice(0,4096)),s='';for(var i=0;i<b.length;i++)s+=String.fromCharCode(b[i]);return manOkText(s);}return true;}catch(e){return true;}}" +
    "function segOkXhr(x,u){try{if(/text\\/html/i.test(x.getResponseHeader('content-type')||''))return false;var rt=x.responseType;if(rt==='arraybuffer'){if(!x.response||!x.response.byteLength)return false;if(/\\.ts(\\?|$)/i.test(u.href)&&x.response.byteLength>=188&&new Uint8Array(x.response)[0]!==71)return false;return true;}if(rt===''||rt==='text'){var t=x.responseText||'';return t.length>0&&(/\\.key(\\?|$)/i.test(u.href)||!/^\\s*</.test(t));}if(rt==='blob')return !!(x.response&&x.response.size>0);return true;}catch(e){return true;}}" +
    "if(of){window.fetch=function(input,init){try{var raw=typeof input==='string'?input:(input&&input.url)||'';var u=new URL(raw,BASE);if(isMint(u)&&!isOwn(u))return of(mintUrl(u),Object.assign({},init,{referrerPolicy:'no-referrer'}));var man=isMan(u),seg=!man&&isSeg(u);if(man||seg){var px=proxyFor(u);var fb=function(){BAD[u.href]=1;if(man)ST.manFail++;else ST.segFail++;return of(px,{referrerPolicy:'no-referrer',headers:init&&init.headers});};if(BAD[u.href])return of(px,{referrerPolicy:'no-referrer',headers:init&&init.headers});return of(u.href,Object.assign({},init,{referrerPolicy:'no-referrer'})).then(function(r){ST.last=r.status;if(!r.ok)return fb();if(man)return r.clone().text().then(function(t){if(manOkText(t)){ST.manOk++;return r;}return fb();}).catch(function(){return r;});var ct='',cl='';try{ct=r.headers.get('content-type')||'';cl=r.headers.get('content-length')||'';}catch(e){}if(/text\\/html/i.test(ct)||cl==='0')return fb();ST.segOk++;return r;}).catch(function(e){if(init&&init.signal&&init.signal.aborted)throw e;return fb();});}}catch(e){}return of(input,init);};}" +
    // Audit 27 Dec XHR fallback: the old shim only fell back
    // on status>=400 and REOPENED the same XHR after loadend
    // (loader had already seen the failure; status 0/CORS and
    // soft-dead 200 HTML never fell back = black). Now
    // terminal events are gated until loadend decides:
    // success replays them untouched; failure (0, >=400,
    // non-playlist manifest, html/empty/bad-sync segment or
    // key) loads the proxy on a FRESH XHR and delivers its
    // status/body to the original handlers, or replays the
    // original failure if the proxy also fails. A player
    // abort never resurrects. BAD[] sends loader retries
    // straight to the proxy (no direct-fail loop).
    "try{var XO=XMLHttpRequest.prototype.open,XS=XMLHttpRequest.prototype.send,XA=XMLHttpRequest.prototype.addEventListener,XR=XMLHttpRequest.prototype.removeEventListener,XH=XMLHttpRequest.prototype.setRequestHeader,XAB=XMLHttpRequest.prototype.abort;" +
    "function gateEv(x,t){return x.__atvGate&&(t==='load'||t==='loadend'||t==='error'||t==='timeout'||t==='abort'||(t==='readystatechange'&&x.readyState>=4));}" +
    "XMLHttpRequest.prototype.addEventListener=function(t,fn,o){if(typeof fn!=='function')return XA.apply(this,arguments);var x=this;var w=function(e){if(gateEv(x,t)){(x.__atvQ=x.__atvQ||[]).push({fn:fn,e:e});return;}return fn.call(x,e);};(x.__atvL=x.__atvL||[]).push({t:t,fn:fn,w:w});return XA.call(x,t,w,o);};" +
    "XMLHttpRequest.prototype.removeEventListener=function(t,fn,o){var L=this.__atvL||[];for(var i=0;i<L.length;i++){if(L[i].t===t&&L[i].fn===fn){var w=L[i].w;L.splice(i,1);return XR.call(this,t,w,o);}}return XR.apply(this,arguments);};" +
    "XMLHttpRequest.prototype.setRequestHeader=function(k,v){try{(this.__atvH=this.__atvH||{})[k]=v;}catch(e){}return XH.apply(this,arguments);};" +
    "XMLHttpRequest.prototype.abort=function(){this.__atvAbort=1;try{if(this.__atvFx)this.__atvFx.abort();}catch(e){}return XAB.apply(this,arguments);};" +
    "function restoreP(x){var P=x.__atvP||{},W=x.__atvW||{};Object.keys(P).forEach(function(p){try{if(x[p]===W[p])x[p]=P[p];}catch(e){}});}" +
    "function release(x){x.__atvGate=0;restoreP(x);var q=x.__atvQ||[];x.__atvQ=[];q.forEach(function(it){try{it.fn.call(x,it.e);}catch(e){}});}" +
    "function deliver(x,fx){try{Object.defineProperty(x,'status',{value:fx.status,configurable:true});Object.defineProperty(x,'statusText',{value:fx.statusText,configurable:true});Object.defineProperty(x,'readyState',{value:4,configurable:true});Object.defineProperty(x,'response',{value:fx.response,configurable:true});Object.defineProperty(x,'responseURL',{value:fx.responseURL,configurable:true});if(x.responseType===''||x.responseType==='text')Object.defineProperty(x,'responseText',{value:fx.responseText,configurable:true});Object.defineProperty(x,'getResponseHeader',{value:function(k){return fx.getResponseHeader(k);},configurable:true});Object.defineProperty(x,'getAllResponseHeaders',{value:function(){return fx.getAllResponseHeaders();},configurable:true});}catch(e){}x.__atvGate=0;x.__atvQ=[];restoreP(x);['readystatechange','load','loadend'].forEach(function(t){var ev;try{ev=new Event(t);}catch(e){ev={type:t,target:x};}var p=x.__atvP&&x.__atvP['on'+t];if(typeof p==='function')try{p.call(x,ev);}catch(e){}(x.__atvL||[]).slice().forEach(function(l){if(l.t===t)try{l.fn.call(x,ev);}catch(e){}});});}" +
    "function decide(x){if(x.__atvDecided)return;x.__atvDecided=1;var u=x.__atvU;if(!u||x.__atvAbort){release(x);return;}ST.last=x.status;var ok=x.status>=200&&x.status<300;if(ok)ok=x.__atvMan?manOkXhr(x):segOkXhr(x,u);if(ok){if(x.__atvMan)ST.manOk++;else ST.segOk++;release(x);return;}BAD[u.href]=1;if(x.__atvMan)ST.manFail++;else ST.segFail++;var fx=new XMLHttpRequest(),fin=0;x.__atvFx=fx;function fxFail(){if(fin)return;fin=1;release(x);}try{XO.call(fx,'GET',proxyFor(u),true);try{fx.responseType=x.responseType;}catch(e){}try{fx.withCredentials=x.withCredentials;}catch(e){}try{fx.timeout=x.timeout>0?x.timeout:20000;}catch(e){}Object.keys(x.__atvH||{}).forEach(function(k){try{XH.call(fx,k,x.__atvH[k]);}catch(e){}});fx.onload=function(){if(fin)return;if(x.__atvAbort){fxFail();return;}var fok=fx.status>=200&&fx.status<300;if(fok)fok=x.__atvMan?manOkXhr(fx):segOkXhr(fx,u);if(!fok){fxFail();return;}fin=1;deliver(x,fx);};fx.onerror=fx.ontimeout=fx.onabort=fxFail;XS.call(fx);}catch(e){fxFail();}}" +
    "XMLHttpRequest.prototype.open=function(m,url){this.__atvQ=[];this.__atvGate=0;this.__atvAbort=0;this.__atvDecided=0;this.__atvFx=null;this.__atvH={};this.__atvU=null;this.__atvMan=0;try{var u=new URL(String(url),BASE);if(isMint(u)&&!isOwn(u))url=mintUrl(u);else if(isMan(u)||isSeg(u)){if(BAD[u.href])url=proxyFor(u);else{this.__atvU=u;this.__atvMan=isMan(u)?1:0;}}}catch(e){}return XO.apply(this,[m,url].concat([].slice.call(arguments,2)));};" +
    "XMLHttpRequest.prototype.send=function(body){var x=this;if(x.__atvU){x.__atvGate=1;x.__atvQ=x.__atvQ||[];x.__atvP={};x.__atvW={};['onreadystatechange','onload','onloadend','onerror','ontimeout','onabort'].forEach(function(p){var fn=x[p];x.__atvP[p]=fn;if(typeof fn==='function'){var w=function(e){if(gateEv(x,p.slice(2))){x.__atvQ.push({fn:fn,e:e});return;}return fn.call(x,e);};x.__atvW[p]=w;x[p]=w;}});XA.call(x,'loadend',function(){try{decide(x);}catch(e){release(x);}});}return XS.apply(this,arguments);};}catch(e){}" +
    // Muted-autoplay retry (26 Dec 2026): the player often
    // creates <video> AFTER DOMContentLoaded, behind a big-play
    // overlay, so the old one-shot play() missed it and a tap
    // was needed. Retry play() muted on a schedule + on DOM
    // mutations/media events, synthetic-click the player's own
    // play overlay only while nothing is playing, forward
    // parent clicks (postMessage atv:'play') as unmute+play,
    // and heartbeat real playing state to the parent watchdog.
    // Auto retries stop after 45s so a viewer pause sticks.
    "try{var T0=Date.now(),att=0,lastClk=0;" +
    "function vids(){var out=[];function walk(r){try{[].forEach.call(r.querySelectorAll('video'),function(v){out.push(v)});[].forEach.call(r.querySelectorAll('*'),function(el){if(el.shadowRoot)walk(el.shadowRoot)});}catch(e){}}walk(document);return out;}" +
    "function playing(v){return !!(v&&!v.paused&&!v.ended&&v.readyState>=2&&v.currentTime>0);}" +
    "function hb(){try{var vs=vids(),v=vs.filter(playing)[0]||vs[0];var dur=v&&isFinite(v.duration)?v.duration:0,ct=v?v.currentTime:0;var live=!!(v&&(ct>dur+2&&dur>0||v.duration===Infinity));try{if(v&&v.seekable&&v.seekable.length&&v.seekable.end(v.seekable.length-1)>dur+2)live=true;}catch(e){}parent.postMessage({atv:'heartbeat',t:Date.now(),playing:vs.some(playing),ct:ct,dur:dur,live:live?1:0,ready:v?v.readyState:0,paused:v?v.paused:true,videos:vs.length,attempts:att,vw:v?v.videoWidth:0,vh:v?v.videoHeight:0,stats:ST},'*');}catch(e){}}" +
    "function clickPlay(){var now=Date.now();if(now-lastClk<1500)return;lastClk=now;var sel='.vjs-big-play-button,.plyr__control--overlaid,.jw-display-icon-container,.jw-icon-display,[aria-label=\"Play\"],[aria-label=\"play\"],button[class*=\"play\" i],[class*=\"big-play\" i],[class*=\"play-button\" i],[class*=\"playbtn\" i],.play-btn,#playBtn,#playButton';try{var els=document.querySelectorAll(sel);for(var i=0;i<els.length;i++){var el=els[i],r=el.getBoundingClientRect();if(r.width>0&&r.height>0){el.click();return;}}}catch(e){}}" +
    "function tryPlay(unmute){att++;var vs=vids();vs.forEach(function(v){try{if(unmute){v.muted=false;v.removeAttribute('muted');}else{v.muted=true;v.defaultMuted=true;v.setAttribute('muted','');}v.autoplay=true;v.playsInline=true;v.setAttribute('autoplay','');v.setAttribute('playsinline','');v.preload='auto';if(!v.__atvHook){v.__atvHook=1;['loadedmetadata','loadeddata','canplay'].forEach(function(ev){v.addEventListener(ev,function(){if(Date.now()-T0<45000)tryPlay(false);});});}if(v.paused){var pr=v.play();if(pr&&pr.catch)pr.catch(function(){try{v.muted=true;var p2=v.play();if(p2&&p2.catch)p2.catch(function(){});}catch(e){}});}}catch(e){}});if(!vs.some(playing))clickPlay();try{[].forEach.call(document.querySelectorAll('iframe'),function(f){try{f.contentWindow.postMessage({atv:'play',unmute:!!unmute},'*');}catch(e){}});}catch(e){}hb();}" +
    "window.addEventListener('message',function(e){try{if(e.data&&(e.data.atv==='play'||e.data.atv==='click'||e.data.atv==='user-gesture'))tryPlay(!!e.data.unmute);}catch(err){}});" +
    "document.addEventListener('click',function(){try{vids().forEach(function(v){if(playing(v)){v.muted=false;v.removeAttribute('muted');}});}catch(e){}},true);" +
    "try{var moT=null;new MutationObserver(function(){if(Date.now()-T0>45000||vids().some(playing))return;clearTimeout(moT);moT=setTimeout(function(){tryPlay(false);},300);}).observe(document.documentElement,{childList:true,subtree:true});}catch(e){}" +
    "[0,250,750,1500,3000,5000,8000,12000,20000,30000].forEach(function(ms){setTimeout(function(){tryPlay(false);},ms);});" +
    "document.addEventListener('DOMContentLoaded',function(){tryPlay(false);});window.addEventListener('load',function(){tryPlay(false);});" +
    "hb();setInterval(function(){hb();if(Date.now()-T0<45000&&!vids().some(playing))tryPlay(false);},2000);}catch(e){}" +
    "})();</script>";
  const inject = "<meta name=\"referrer\" content=\"no-referrer\">" +
    "<base href=\"" + page.origin + "/\">" +
    "<style>#sbWall,.ab-wall,[id*=sb i],[class*=sandbox i],[class*=sb-wall i]{display:none!important}iframe{transform:none!important}</style>" +
    // Hostname-whitelist script in shell document.write()s a
    // black "Unauthorized Domain" page + close/stop when host
    // is workers.dev (Blackburn black, Fulham native plays).
    // Neutralize write/close/stop before it runs; keep server.
    "<script>window.open=function(){return null;};" +
    "try{document.write=function(){};document.close=function(){};window.stop=function(){};}catch(e){}" +
    "try{Object.defineProperty(window,'__atvAdStripped',{value:1});}catch(e){}</script>" +
    shim;
  if (/<head[^>]*>/i.test(out)) out = out.replace(/<head[^>]*>/i, (m) => m + inject);
  else out = inject + out;
  return out;
}
/* Player HTML template cache (26 Dec 2026, parallel speed):
   the shell was fetched + regex-stripped (~233KB) on EVERY
   tap/retry. Match identity lives in location.search (the
   shell reads url/id/name/resolve at runtime) and tickets
   are minted per-viewer via papi below (never cached), so
   the stripped shell is cacheable — but only once proven:
   exact-URL entries serve for 60s; a host+path template is
   served across matches ONLY after two different query
   strings produced byte-identical stripped HTML (learned
   equivalence, rechecked on every fill; a differing fill
   disables cross-match serving for 10 min). Ad/verify walls
   are never cached, downstream stays no-store, CSP is set
   fresh per serve, and a stale shell (<=10 min) beats a
   502 when upstream hangs/fails. Servers kept, ads stripped
   once at fill time so they cannot reappear per serve. */
const playerExactCache = new Map(); // exactUrl -> {ts, html}
const playerTemplate = new Map(); // host+path -> {ts, html, query, verified, unsafeUntil}
const playerInflight = new Map(); // exactUrl -> Promise<html>
const PLAYER_CACHE_MS = 60000;
const PLAYER_STALE_MS = 600000;
function playerCacheable(html) {
  return html.length > 1000 &&
    !/<script[^>]+src=["'][^"']*ef-loader/i.test(html) &&
    !/acscdn|runPop|\bPopUnder\b|pop[-_]?under/i.test(html) &&
    !/verify you are human/i.test(html);
}
// sv184 §4: an iframe document must never receive raw JSON.
// playerCacheable is now also a serve gate (ad strings checked
// after strip); a small genuine shell (>200B with a player/
// iframe/script marker, e.g. echo/tim wrappers) still serves,
// JSON/captcha/empty never does.
function playerHtmlValid(html, contentType) {
  const body = String(html || "");
  const ct = String(contentType || "").toLowerCase();
  if (ct.includes("application/json")) return false;
  const head = body.trimStart().slice(0, 64);
  if (head.startsWith("{") || head.startsWith("[")) return false;
  if (/verify you are human|are you a robot/i.test(body)) return false;
  if (!/<html|<!DOCTYPE/i.test(body)) return false;
  if (body.length > 1000) return true;
  return body.length > 50 &&
    /<video|<iframe|<script|jwplayer|clappr|hls\.js|\.m3u8/i.test(body);
}
function isDocumentNav(req) {
  const h = (req && req.headers) || {};
  const dest = String(h["sec-fetch-dest"] || h["Sec-Fetch-Dest"] || "").toLowerCase();
  const mode = String(h["sec-fetch-mode"] || h["Sec-Fetch-Mode"] || "").toLowerCase();
  const accept = String(h.accept || h.Accept || "").toLowerCase();
  return dest === "document" || (mode === "navigate" && accept.includes("text/html"));
}
function playerFallback(res, status, code) {
  cors(res); res.statusCode = 200; // document must render, not error-page
  res.setHeader("Content-Type", "text/html; charset=utf-8");
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("X-ATV-Player-Error", code);
  res.end("<!DOCTYPE html><html><head><meta charset=\"utf-8\"></head>" +
    "<body style=\"background:#000;color:#fff;font-family:sans-serif\">" +
    "<p>Server unavailable \u2014 trying another server\u2026</p>" +
    "<script>parent.postMessage({atv:\"player-error\",code:" +
    JSON.stringify(code) + ",status:" + Number(status || 502) +
    "},\"*\");</script></body></html>");
}
// Error shape by caller: document navigation gets the HTML
// fallback + postMessage; fetch/XHR callers keep JSON.
function playerError(req, res, status, code, message) {
  if (isDocumentNav(req)) { playerFallback(res, status, code); return; }
  jsonNoStore(res, status, { error: message, code, retryable: status >= 500 });
}
function firstNonNull(promises, ms) {
  return new Promise((resolve) => {
    let left = promises.length, done = false;
    const finish = (v) => { if (!done) { done = true; resolve(v); } };
    const timer = ms ? setTimeout(() => finish(null), ms) : null;
    if (!left) { if (timer) clearTimeout(timer); finish(null); return; }
    for (const pr of promises)
      Promise.resolve(pr).then((v) => {
        if (v) { if (timer) clearTimeout(timer); finish(v); }
        else if (--left === 0) { if (timer) clearTimeout(timer); finish(null); }
      }).catch(() => {
        if (--left === 0) { if (timer) clearTimeout(timer); finish(null); }
      });
  });
}
async function fetchStrippedPlayer(u, ms) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), ms || 3500);
  try {
    const r = await subFetch(u.href, {
      // aura inner 403s unless the referer is offside.st itself
      // (proven 28 Dec 2026); every other shell answers any.
      headers: { "User-Agent": UA, Referer: u.hostname.toLowerCase() === "frame.embedme.cfd"
        ? "https://offside.st/" : u.hostname.toLowerCase() === "clappr.embedme.cfd"
        ? "https://play.aurasportsplayer.cfd/" : "https://balenshah.tech/" }, // sv199 aura inner referer-gated
      signal: ctl.signal,
    });
    if (!r.ok) return null;
    const raw = await r.text();
    if (!playerHtmlValid(raw, r.headers.get("content-type"))) return null;
    const stripped = stripPlayerAds(raw, u.href);
    // Serve gate: ad/verify strings surviving the strip mean
    // this shell would show ads/captcha in the iframe; fail
    // over (peer/stale/fallback) instead of serving it. A
    // small genuine wrapper shell is exempt from the >1000
    // cache rule but not from the ad-string check.
    if (!playerHtmlValid(stripped, "text/html")) return null;
    if (stripped.length > 1000 && !playerCacheable(stripped)) return null;
    if (/ef-loader|acscdn|runPop|\bPopUnder\b|pop[-_]?under|verify you are human/i
        .test(stripped)) return null;
    return stripped;
  } finally { clearTimeout(timer); }
}
async function fetchPeerPlayer(u, selfHost, ms) {
  // Peer host = the other egress (Azure <-> Worker). nopeer=1
  // stops recursion; the peer's fallback page (X-ATV-Player-
  // Error) is a failure here, never a shell.
  const self = String(selfHost || "").toLowerCase();
  const base = self.includes("minter.balenshah.tech")
    ? "https://aayush-tv-minter.aayushjoshi592.workers.dev"
    : PLAYER_PROXY_BASE;
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), Math.max(400, ms || 2500));
  try {
    const r = await subFetch(base + "/api/sources?player=1&nopeer=1&u=" +
      encodeURIComponent(u.href), { headers: { "User-Agent": UA },
      signal: ctl.signal });
    if (!r.ok || r.headers.get("x-atv-player-error")) return null;
    const html = await r.text();
    return playerHtmlValid(html, r.headers.get("content-type")) ? html : null;
  } catch { return null; } finally { clearTimeout(timer); }
}
async function fetchPlayerHedged(u, opts) {
  // Local 3.5s cap; peer starts at 1.5s (or at once on a fast
  // local failure), first valid shell wins, worst ~3.5s total.
  const t0 = Date.now();
  let localVal = undefined;
  const localP = fetchStrippedPlayer(u, 3500).catch(() => null)
    .then((v) => { localVal = v; return v; });
  if (opts && opts.nopeer) return localP;
  let peerStarted = false;
  const peerP = new Promise((resolve) => {
    const start = () => {
      if (peerStarted) return;
      peerStarted = true;
      if (localVal) { resolve(null); return; }
      resolve(fetchPeerPlayer(u, opts && opts.selfHost,
        Math.min(2500, Math.max(400, 3500 - (Date.now() - t0)))));
    };
    setTimeout(start, 1500);
    localP.then((v) => { if (!v) start(); });
  });
  return firstNonNull([localP, peerP], 3600);
}
async function strippedPlayerHtml(u, opts) {
  // Matchora shells carry a per-serve page pass (PP) + channel
  // stamp: never exact/template-cache them (stale PP = reason
  // "pass"/black, cross-match template = wrong channel).
  if (/(^|\.)matchora\.(pro|st)$/.test(u.hostname)) {
    return fetchPlayerHedged(u, opts).catch(() => null);
  }
  const exactKey = u.href;
  const tplKey = u.hostname.toLowerCase() + u.pathname;
  const now = Date.now();
  const exact = playerExactCache.get(exactKey);
  if (exact && now - exact.ts < PLAYER_CACHE_MS) return exact.html;
  const tpl = playerTemplate.get(tplKey);
  if (tpl && tpl.verified && now - tpl.ts < PLAYER_CACHE_MS &&
      !(tpl.unsafeUntil && now < tpl.unsafeUntil)) return tpl.html;
  if (playerInflight.has(exactKey)) return playerInflight.get(exactKey);
  const work = (async () => {
    let html = null;
    try { html = await fetchPlayerHedged(u, opts); } catch { html = null; }
    if (html == null) {
      // Stale-if-error: same exact URL first, then a verified
      // template; never a cross-match guess.
      if (exact && Date.now() - exact.ts < PLAYER_STALE_MS) return exact.html;
      const t2 = playerTemplate.get(tplKey);
      if (t2 && t2.verified && Date.now() - t2.ts < PLAYER_STALE_MS) return t2.html;
      return null;
    }
    if (playerCacheable(html)) {
      if (playerExactCache.size >= 100 && !playerExactCache.has(exactKey))
        playerExactCache.delete(playerExactCache.keys().next().value);
      playerExactCache.set(exactKey, { ts: Date.now(), html });
      const prev = playerTemplate.get(tplKey);
      if (!prev || prev.html === html) {
        playerTemplate.set(tplKey, {
          ts: Date.now(), html, query: u.search,
          // Verified only when a DIFFERENT query produced the
          // identical stripped shell.
          verified: !!(prev && (prev.verified || prev.query !== u.search)),
          unsafeUntil: 0,
        });
      } else {
        // Shell varies per match: exact-URL cache only.
        playerTemplate.set(tplKey, {
          ts: Date.now(), html, query: u.search,
          verified: false, unsafeUntil: Date.now() + PLAYER_STALE_MS,
        });
      }
    }
    return html;
  })();
  playerInflight.set(exactKey, work);
  try { return await work; } finally { playerInflight.delete(exactKey); }
}
async function serveStrippedPlayer(req, res, rawUrl, opts) {
  let u;
  try { u = new URL(String(rawUrl || "")); }
  catch { playerFallback(res, 400, "bad-player-url"); return; }
  if (u.protocol !== "https:" || !isAdShellEmbed(u.href)) {
    playerFallback(res, 400, "bad-player-url"); return;
  }
  try {
    const html = await strippedPlayerHtml(u, opts);
    if (html == null) { playerFallback(res, 502, "player-fetch-failed"); return; }
    cors(res);
    res.statusCode = 200;
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    res.setHeader("Cache-Control", "no-store");
    const isFx1 = /(^|\.)matchora\.(pro|st)$/.test(u.hostname);
    res.setHeader("Content-Security-Policy",
      "default-src https: data: blob: 'unsafe-inline' 'unsafe-eval'; " +
      (isFx1
        // hls.js from cdnjs + inline player; Turnstile host kept
        // so a future tsMode stamp can still verify in-page.
        ? "script-src https://cdnjs.cloudflare.com https://challenges.cloudflare.com 'unsafe-inline' 'unsafe-eval' blob:; " +
          "worker-src blob:; child-src blob:; frame-src https://challenges.cloudflare.com; object-src 'none'; "
        : "script-src https://ondemand.st https://*.ondemand.st https://damitv.st https://*.damitv.st https://reedstreams.pk https://offside.st https://*.offside.st https://hls.st https://frame.embedme.cfd https://clappr.embedme.cfd https://streamer.st https://*.ddns.net https://rigiy.st https://*.rigiy.st https://kingdome.top https://*.kingdome.top https://streamec.st https://*.streamec.st https://dlstreams.pk https://emb.apl126.xyz https://emb.apl124.xyz https://sportsonliinne.click https://*.sportsonliinne.click https://falconstreams.st https://*.falconstreams.st https://embdlol.st https://*.embdlol.st https://strmfree.st https://*.strmfree.st https://cdn.jsdelivr.net https://cdn.jwplayer.com https://www.gstatic.com 'unsafe-inline' 'unsafe-eval' 'wasm-unsafe-eval' blob:; " +
          "worker-src blob: https://ondemand.st https://*.ondemand.st https://damitv.st https://*.damitv.st https://reedstreams.pk https://offside.st https://*.offside.st https://hls.st https://frame.embedme.cfd https://clappr.embedme.cfd https://streamer.st https://*.ddns.net https://rigiy.st https://*.rigiy.st https://kingdome.top https://*.kingdome.top https://streamec.st https://*.streamec.st https://dlstreams.pk https://emb.apl126.xyz https://emb.apl124.xyz https://sportsonliinne.click https://*.sportsonliinne.click https://falconstreams.st https://*.falconstreams.st https://embdlol.st https://*.embdlol.st https://strmfree.st https://*.strmfree.st; child-src blob:; " +
          "frame-src https://ondemand.st https://*.ondemand.st https://damitv.st https://*.damitv.st https://reedstreams.pk https://offside.st https://*.offside.st https://hls.st https://frame.embedme.cfd https://clappr.embedme.cfd https://streamer.st https://*.ddns.net https://rigiy.st https://*.rigiy.st https://kingdome.top https://*.kingdome.top https://streamec.st https://*.streamec.st https://dlstreams.pk https://emb.apl126.xyz https://emb.apl124.xyz https://sportsonliinne.click https://*.sportsonliinne.click https://falconstreams.st https://*.falconstreams.st https://embdlol.st https://*.embdlol.st https://strmfree.st https://*.strmfree.st; object-src 'none'; ") +
      "connect-src https: wss:; media-src https: blob: data:; " +
      "img-src https: data: blob:; style-src https: 'unsafe-inline'; font-src https: data:; " +
      "frame-ancestors https://balenshah.tech https://www.balenshah.tech https://aayushlife.live https://www.aayushlife.live tauri://localhost http://tauri.localhost https://tauri.localhost");
    res.end(html);
  } catch { playerFallback(res, 502, "player-fetch-failed"); }
}
function isPlayerHost(host) {
  return /(^|\.)(ondemand\.st|damitv\.st)$/.test(host) ||
    host === "matchora.pro" || host === "matchora.st";
}
/* Safe public hostname for the ch-token manifest host:
   strict DNS labels with a dot, https is forced by the
   caller, no IP literal (numeric TLD), no local/internal,
   never our own proxy/minter hosts. */
function safePublicHost(host) {
  return host.length <= 253 &&
    /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+$/.test(host) &&
    !/\.[0-9]+$/.test(host) &&
    !host.endsWith(".local") && !host.endsWith(".internal") &&
    !/(^|\.)workers\.dev$/.test(host) && host !== "minter.balenshah.tech";
}
/* Full player referer from pref (host+path+query, audit
   27 Dec); anything not on a player host falls back to the
   bare player page. Control chars/space stripped (header
   safety), length capped. */
function playerReferer(prefRaw) {
  const pref = String(prefRaw || "ondemand.st/player/hls/")
    .replace(/[\r\n\s]+/g, "").slice(0, 2048);
  const refHost = pref.split("/")[0].toLowerCase();
  // mproxy/hls pref hosts: ondemand family + offside aura
  // (manifest is referer-bound to frame.embedme.cfd, proven
  // 403 with a site referer / 200 with the embed referer).
  const prefOk = isPlayerHost(refHost) ||
    ["offside.st", "www.offside.st", "hls.st", "frame.embedme.cfd", "streamer.st"].includes(refHost);
  return prefOk
    ? "https://" + pref.replace(/^\/+/, "")
    : "https://ondemand.st/player/hls/";
}
/* Ticket-mint forwarder for the shim above. Allowlisted mint
   paths only; forwards with the player referer the mint is
   bound to and hands the ticket back to the browser. */
async function servePlayerMint(req, res, q) {
  let host = String(q.phost || "").toLowerCase();
  const path = String(q.ppath || "");
  const pathOk = /^\/papi\/(ad-session|ad-verify|hls-token|ch-token)$/.test(path) ||
    /^\/papi\/feed\/resolve\/[A-Za-z0-9._~!$&'()*+,;=:@%-]+$/.test(path) ||
    path === "/chat/sup-ok" ||
    // Matchora mint (fx1): play/report/cap on a player host only.
    (/(^|\.)matchora\.(pro|st)$/.test(host) &&
      (/^\/api\/(play|report)\/[A-Za-z0-9_-]{1,64}$/.test(path) || path === "/api/cap"));
  // ch-token is minted on the MANIFEST host, not the player
  // host (audit 27 Dec): preserve a safe phost for it instead
  // of rewriting to the player host, which 403s/no ticket.
  // Every other mint stays player-host only; the old shim's
  // workers.dev phost (relative mint resolved against
  // location) still maps to the pref (player) host.
  const isChToken = path === "/papi/ch-token";
  if (!isPlayerHost(host) && !(isChToken && safePublicHost(host))) {
    const prefHost = String(q.pref || "").split("/")[0].toLowerCase();
    if (isPlayerHost(prefHost)) host = prefHost;
  }
  const hostOk = isPlayerHost(host) || (isChToken && safePublicHost(host));
  if (!hostOk || !pathOk) { playerError(req, res, 400, "bad-mint", "Mint proxy is allowlisted."); return; }
  const pref = String(q.pref || "ondemand.st/player/hls/");
  const referer = playerReferer(pref);
  const up = new URL("https://" + host + path);
  for (const [k, v] of Object.entries(q || {})) {
    if (k.startsWith("pq_")) up.searchParams.set(k.slice(3), String(v));
  }
  try {
    // Forward method/body: some mints are POST; a bare GET
    // forward (and the handler 405 below) starved the ticket.
    const method = String(req.method || "GET").toUpperCase();
    const headers = { "User-Agent": UA, Referer: referer, Origin: new URL(referer).origin };
    let reqBody;
    if (method !== "GET" && method !== "HEAD" && req.body != null && req.body !== "") {
      const ct = String((req.headers && (req.headers["content-type"] || req.headers["Content-Type"])) || "");
      if (typeof req.body === "string") { reqBody = req.body; if (ct) headers["Content-Type"] = ct; }
      else if (ct.includes("application/x-www-form-urlencoded")) { reqBody = new URLSearchParams(req.body).toString(); headers["Content-Type"] = ct; }
      else { reqBody = JSON.stringify(req.body); headers["Content-Type"] = ct || "application/json"; }
    }
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), 6000);
    let r, body;
    try {
      r = await subFetch(up.href, { method, headers, body: reqBody, signal: ctl.signal });
      body = await r.text();
    } finally { clearTimeout(timer); }
    cors(res);
    res.statusCode = r.status;
    res.setHeader("Content-Type", r.headers.get("content-type") || "application/json; charset=utf-8");
    res.setHeader("Cache-Control", "no-store");
    res.end(body);
  } catch { playerError(req, res, 502, "mint-fetch-failed", "Mint fetch failed."); }
}

/* Manifest proxy fallback (26 Dec 2026, prepared): direct
   .m3u8 loads in-browser first (shim above); only if that
   fails (403 referer/IP-bound manifest) the shim retries
   through here. We fetch the playlist with the player
   referer and rewrite variant/segment/key URIs absolute so
   media still loads direct from the CDN (no segment proxy,
   no bandwidth burn, server kept, no ads). m3u8-only,
   https-only, no IP-literal/local hosts. */
async function serveManifestProxy(req, res, q) {
  let u;
  try { u = new URL(String(q.mu || "")); } catch { playerError(req, res, 400, "bad-manifest-url", "Bad manifest url."); return; }
  const host = u.hostname.toLowerCase();
  if (u.protocol !== "https:" || !/\.m3u8$/i.test(u.pathname) ||
      !host.includes(".") || /^[0-9.]+$/.test(host) || host.includes(":") ||
      host === "localhost" || host.endsWith(".local") || host.endsWith(".internal") ||
      /(^|\.)workers\.dev$/.test(host) || host === "minter.balenshah.tech") {
    playerError(req, res, 400, "bad-manifest-url", "Manifest proxy is allowlisted."); return;
  }
  const pref = String(q.pref || "ondemand.st/player/hls/");
  const referer = playerReferer(pref);
  try {
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), 6000);
    let r;
    try {
      r = await subFetch(u.href, {
        headers: { "User-Agent": UA, Referer: referer, Origin: new URL(referer).origin },
        signal: ctl.signal,
      });
    } finally { clearTimeout(timer); }
    if (!r.ok) { playerError(req, res, 502, "manifest-fetch-failed", "Manifest fetch failed."); return; }
    const text = await r.text();
    if (!/^#EXTM3U/m.test(text)) { playerError(req, res, 502, "manifest-fetch-failed", "Not a playlist."); return; }
    const out = rewritePlaylistUris(text, u.href, pref);
    cors(res);
    res.statusCode = 200;
    res.setHeader("Content-Type", "application/vnd.apple.mpegurl; charset=utf-8");
    res.setHeader("Cache-Control", "no-store");
    res.end(out);
  } catch { playerError(req, res, 502, "manifest-fetch-failed", "Manifest fetch failed."); }
}

/* Playlist URI rewrite shared by mproxy + fxplay: variant/key/
   segment URIs go through the Azure hls proxy with the player
   referer (direct browser loads carry the site referer and
   403 / fail CORS on referer-bound CDNs). GIF-wrapped .image
   segments stay direct (no-referrer 200, proxied 400, 27 Dec). */
function rewritePlaylistUris(text, baseUrl, pref) {
  const abs = (uri) => { try { const a = new URL(uri, baseUrl).href;
    if (/\.(image|gif|jpg|jpeg|png|webp)(\?|$)/i.test(a)) return a;
    return PLAYER_PROXY_BASE + "/api/sources?hls=1&pref=" +
      encodeURIComponent(pref) + "&mu=" + encodeURIComponent(a);
  } catch { return uri; } };
  return String(text).split(/\r?\n/).map((line) => {
    const t = line.trim();
    if (!t) return line;
    if (t.startsWith("#")) return line.replace(/URI="([^"]+)"/g, (m, uri) => 'URI="' + abs(uri) + '"');
    return abs(t);
  }).join("\n");
}

/* Matchora PP direct unwrap (29 Dec 2026 probe, 2 live events /
   15 playing channels): embed/match/<fx>?ch=<ch> stamps
   var CH="<ch>" + var PP="<pass>" (first PP; a second short PP
   later in the page is not the pass). GET /api/play/<ch>?fx=&pp=
   with the embed referer answers {ready,reason,expires_in:600,
   pp:<rotated, ignored>,url:<edge.*.cyou .m3u8?t=>}. Manifest
   is a media playlist (10 segs, target 6s): 200 with embed/no
   referer, 403 with the site referer, ACAO matchora-only;
   segments likewise 206 embed/no-referer, 403 site-referer.
   So the browser can never load it native-direct, and minting
   in ?resolve=1 is wrong twice over: resolve may run on the
   Worker (rotating egress vs the Azure-pinned mproxy) and the
   signed URL would travel in the resolve response. Instead
   resolve returns this Azure-pinned ?fxplay=1 playlist URL
   (pure transform, prefetch-safe, FCFS native racer); the
   first playlist fetch mints here — same egress as the
   manifest fetch and the hls segment proxy — and the signed
   URL is memoised in-process only for 240s (inside the 600s
   life), inflight-deduped, with a 20s negative memo so a
   capacity/bot answer cannot be stampeded into a bot flag
   (minting per list rebuild already proved that, 28 Dec).
   PP/rotated pp are never stored or logged; identity is the
   collector's event->channel assignment plus CH-stamp equality
   (a stamp for another channel fails closed, never plays the
   wrong match). Any failure is a fast 502: the server stays
   listed and the race/manual watchdog fails over. */
const fx1MintCache = new Map(); // host|fx|ch -> {ts, url}
const fx1MintInflight = new Map(); // key -> Promise<url|null>
const fx1MintFail = new Map(); // key -> ts
const FX1_MINT_TTL_MS = 240000;
const FX1_MINT_FAIL_MS = 20000;
function fx1EmbedParts(ref) {
  let u;
  try { u = new URL(String(ref || "")); } catch { return null; }
  if (u.protocol !== "https:" || u.username || u.password) return null;
  if (!/(^|\.)matchora\.(pro|st)$/.test(u.hostname.toLowerCase())) return null;
  const host = u.hostname.toLowerCase().endsWith(".st")
    ? "matchora.st" : "matchora.pro";
  const idOk = /^[A-Za-z0-9_-]{1,64}$/;
  const m = u.pathname.match(/^\/embed\/match\/([A-Za-z0-9_-]{1,64})$/);
  if (m) {
    const ch = u.searchParams.get("ch") || "";
    return idOk.test(ch) ? { host, fx: m[1], ch } : null;
  }
  const c = u.pathname.match(/^\/embed\/channel\/([A-Za-z0-9_-]{1,64})$/);
  return c ? { host, fx: "", ch: c[1] } : null;
}
function fx1PlayUrl(ref) {
  const p = fx1EmbedParts(ref);
  if (!p) return null;
  return PLAYER_PROXY_BASE + "/api/sources?fxplay=1&host=" + p.host +
    (p.fx ? "&fx=" + encodeURIComponent(p.fx) : "") +
    "&ch=" + encodeURIComponent(p.ch);
}
async function mintFx1Manifest(host, fx, ch) {
  const key = host + "|" + fx + "|" + ch;
  const hit = fx1MintCache.get(key);
  if (hit && Date.now() - hit.ts < FX1_MINT_TTL_MS) return hit;
  if (hit) fx1MintCache.delete(key);
  const failAt = fx1MintFail.get(key);
  if (failAt && Date.now() - failAt < FX1_MINT_FAIL_MS) return null;
  if (fx1MintInflight.has(key)) return fx1MintInflight.get(key);
  const attempt = async (h) => {
    const embed = "https://" + h + (fx
      ? "/embed/match/" + encodeURIComponent(fx) + "?ch=" + encodeURIComponent(ch)
      : "/embed/channel/" + encodeURIComponent(ch));
    const pageRes = await fetchGuarded(embed,
      { headers: { "User-Agent": UA, Referer: "https://balenshah.tech/" } },
      5000, 512 * 1024,
      (u) => u.protocol === "https:" &&
        /(^|\.)matchora\.(pro|st)$/.test(u.hostname.toLowerCase()));
    if (!pageRes.ok) throw new Error("embed " + pageRes.status);
    const html = await pageRes.text();
    const stamp = (html.match(/var\s+CH\s*=\s*"([^"]+)"/) || [])[1];
    if (stamp && stamp !== ch) throw new Error("channel stamp mismatch");
    const pp = (html.match(/var\s+PP\s*=\s*"([^"_][^"]*)"/) || [])[1];
    if (!pp) throw new Error("no pass");
    const play = "https://" + h + "/api/play/" + encodeURIComponent(ch) +
      "?pp=" + encodeURIComponent(pp) +
      (fx ? "&fx=" + encodeURIComponent(fx) : "");
    const playRes = await fetchGuarded(play,
      { headers: { "User-Agent": UA, Referer: embed,
                   Origin: "https://" + h, Accept: "application/json" } },
      5000, 64 * 1024,
      (u) => u.protocol === "https:" &&
        /(^|\.)matchora\.(pro|st)$/.test(u.hostname.toLowerCase()));
    if (!playRes.ok) throw new Error("play " + playRes.status);
    const d = JSON.parse(await playRes.text());
    const url = d && d.ready && typeof d.url === "string" ? d.url : "";
    if (!url) {
      // Warming (channel still spinning up) is transient and
      // mirror-specific: the pro<->st twin often answers ready
      // while one side warms. Tag it so the caller falls back
      // to the mirror and never negative-memoises it (a 20s
      // negative memo turned a 2s warm-up into a dead server).
      const reason = String((d && (d.reason || d.status)) || "");
      const e = new Error("not ready" + (reason ? " " + reason : ""));
      e.fxWarming = /warm|starting|prepar|pending|not.?ready|loading/i.test(reason) || !reason;
      throw e;
    }
    const su = new URL(url);
    if (su.protocol !== "https:" || !/\.m3u8$/i.test(su.pathname) ||
        !safePublicHost(su.hostname.toLowerCase()))
      throw new Error("not ready");
    return { url, host: h };
  };
  const work = (async () => {
    try {
      let minted;
      try { minted = await attempt(host); }
      catch (e1) {
        if (!e1 || !e1.fxWarming) throw e1;
        const mirror = host === "matchora.pro" ? "matchora.st" : "matchora.pro";
        minted = await attempt(mirror); // warming on both: throws warming
      }
      if (fx1MintCache.size >= 200 && !fx1MintCache.has(key))
        fx1MintCache.delete(fx1MintCache.keys().next().value);
      const entry = { ts: Date.now(), url: minted.url, host: minted.host };
      fx1MintCache.set(key, entry);
      fx1MintFail.delete(key);
      return entry;
    } catch (e) {
      if (!(e && e.fxWarming)) {
        if (fx1MintFail.size >= 200 && !fx1MintFail.has(key))
          fx1MintFail.delete(fx1MintFail.keys().next().value);
        fx1MintFail.set(key, Date.now());
      }
      return null;
    } finally { fx1MintInflight.delete(key); }
  })();
  fx1MintInflight.set(key, work);
  return work;
}
async function serveFx1Manifest(req, res, q) {
  const host = String(q.host || "matchora.pro").toLowerCase();
  const fx = String(q.fx || "");
  const ch = String(q.ch || "");
  const idOk = /^[A-Za-z0-9_-]{1,64}$/;
  if ((host !== "matchora.pro" && host !== "matchora.st") ||
      !idOk.test(ch) || (fx && !idOk.test(fx))) {
    playerError(req, res, 400, "bad-fxplay", "Bad fxplay params."); return;
  }
  const minted = await mintFx1Manifest(host, fx, ch);
  if (!minted) { playerError(req, res, 502, "stream-not-ready", "Stream not ready."); return; }
  const signed = minted.url;
  const mintHost = minted.host || host; // mirror-minted: referer must match it
  const pref = mintHost + (fx
    ? "/embed/match/" + fx + "?ch=" + ch
    : "/embed/channel/" + ch);
  try {
    const r = await fetchGuarded(signed,
      { headers: { "User-Agent": UA, Referer: "https://" + pref,
                   Origin: "https://" + mintHost } },
      6000, 512 * 1024,
      (u) => u.protocol === "https:" && safePublicHost(u.hostname.toLowerCase()));
    if (!r.ok) throw new Error("manifest " + r.status);
    const text = await r.text();
    if (!/^#EXTM3U/m.test(text)) throw new Error("not a playlist");
    cors(res);
    res.statusCode = 200;
    res.setHeader("Content-Type", "application/vnd.apple.mpegurl; charset=utf-8");
    res.setHeader("Cache-Control", "no-store");
    res.end(rewritePlaylistUris(text, signed, pref));
  } catch (e) {
    // Signed URL went stale/bound between mint and manifest:
    // evict so the player's next playlist poll re-mints fresh
    // instead of replaying a dead token for the memo window.
    fx1MintCache.delete(host + "|" + fx + "|" + ch);
    playerError(req, res, 502, "manifest-fetch-failed", "Manifest fetch failed.");
  }
}

/* HLS segment/key proxy fallback (27 Dec 2026 auto-black):
   shim tries direct first; on 403/fail, manifest segments,
   keys and variants load through here — same egress as the
   papi mint, player Referer forged. Keep server, no ads. */
function hlsUrlOk(u) {
  const host = u.hostname.toLowerCase();
  return u.protocol === "https:" &&
    /\.(m3u8|ts|m4s|key|mp4|aac)$/i.test(u.pathname) &&
    host.includes(".") && !/^[0-9.]+$/.test(host) && !host.includes(":") &&
    host !== "localhost" && !host.endsWith(".local") && !host.endsWith(".internal") &&
    !/(^|\.)workers\.dev$/.test(host) && host !== "minter.balenshah.tech";
}

/* sv191 Adelaide: tvapp segments are ~5MB PNG-prefixed TS from
   TikTok-EU CDN; direct browser download + strip missed the
   12-13s race timers. No lower variant exists upstream
   (q/quality params ignored, probed). Proxy manifest+segments
   via Azure (PLAYER_PROXY_BASE), strip PNG prefix server-side,
   stream chunks (never buffer whole segment on Node). Segment
   proxy is TikTok-CDN-only: no open proxy. */
function tvSegUrlOk(u) {
  const host = u.hostname.toLowerCase();
  return u.protocol === "https:" && safePublicHost(host) &&
    /(^|\.)tiktokcdn(-[a-z]+)?\.com$/.test(host) &&
    /\.(image|png|webp|jpg|jpeg|ts)$/i.test(u.pathname);
}
function rewriteTvappPlaylist(text) {
  return String(text).split(/\r?\n/).map((line) => {
    const t = line.trim();
    if (!/^https?:\/\//i.test(t)) return line;
    try {
      const u = new URL(t);
      return tvSegUrlOk(u)
        ? PLAYER_PROXY_BASE + "/api/sources?tvseg=1&mu=" + encodeURIComponent(u.href)
        : line;
    } catch { return line; }
  }).join("\n");
}
function stripTsPrefix(buf) {
  const limit = Math.min(buf.length - 377, 8192);
  for (let i = 0; i <= limit; i++)
    if (buf[i] === 0x47 && buf[i + 188] === 0x47 && buf[i + 376] === 0x47)
      return buf.subarray(i);
  return buf;
}
async function serveTvappProxy(req, res, q) {
  if (q.tvplay === "1" || q.tvplay === 1) {
    const id = String(q.id || "");
    if (!/^\d{1,12}$/.test(id)) { playerError(req, res, 400, "bad-tvapp-id", "Bad stream id."); return; }
    try {
      const r = await fetchGuarded(TVAPP_API + "/stream?id=" + encodeURIComponent(id),
        { headers: { "User-Agent": UA } }, 6000, 512 * 1024);
      if (!r.ok) { playerError(req, res, 502, "tvapp-manifest-failed", "Manifest fetch failed."); return; }
      const text = await r.text();
      if (!/^#EXTM3U/m.test(text)) { playerError(req, res, 502, "tvapp-manifest-failed", "Not a playlist."); return; }
      cors(res); res.statusCode = 200;
      res.setHeader("Content-Type", "application/vnd.apple.mpegurl; charset=utf-8");
      res.setHeader("Cache-Control", "no-store");
      res.end(rewriteTvappPlaylist(text));
    } catch { playerError(req, res, 502, "tvapp-manifest-failed", "Manifest fetch failed."); }
    return;
  }
  let u;
  try { u = new URL(String(q.mu || "")); } catch { playerError(req, res, 400, "bad-tvseg-url", "Bad segment url."); return; }
  if (!tvSegUrlOk(u)) { playerError(req, res, 400, "bad-tvseg-url", "Segment proxy is allowlisted."); return; }
  try {
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), 20000);
    let r;
    try {
      r = await subFetch(u.href, { headers: { "User-Agent": UA }, signal: ctl.signal });
    } catch (e) { clearTimeout(timer); throw e; }
    if (!r.ok || !r.body) { clearTimeout(timer); playerError(req, res, 502, "tvseg-fetch-failed", "Segment fetch failed."); return; }
    cors(res); res.statusCode = 200;
    res.setHeader("Content-Type", "video/mp2t");
    res.setHeader("Cache-Control", "no-store");
    const reader = r.body.getReader();
    let head = Buffer.alloc(0), stripped = false;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        let chunk = Buffer.from(value);
        if (!stripped) {
          head = Buffer.concat([head, chunk]);
          if (head.length < 8192 + 377) continue;
          chunk = stripTsPrefix(head); head = Buffer.alloc(0); stripped = true;
        }
        if (typeof res.write === "function") res.write(chunk);
        else head = Buffer.concat([head, chunk]);
      }
      if (!stripped) head = stripTsPrefix(head);
      res.end(typeof res.write === "function" ? (head.length ? head : undefined) : head);
    } finally { clearTimeout(timer); }
  } catch { try { res.end(); } catch {} }
}
/* Falcon kingdome direct HLS (2 Jan 2027 probe): the embed
   page is a shell around dovomin.cyou/<ch>?x=.m3u8 (ch from
   /new-stream-embed/<ch> or ?ch=). Playlist is CORS *; its
   segments are TikTok-CDN .image files in two families:
   PNG-prefixed TS (web713-721/726/735: TS sync at offset 63,
   stripTsPrefix recovers clean TS — same shape as tvapp) and
   WebP/ALPH-wrapped TS (web728/746 aura-gate channels: no TS
   sync in the head, only the page's segment-decoder unwraps
   them). So resolve probes playlist + first segment head and
   only hands out the direct route for the PNG/TS family;
   WebP/unknown/dead channels keep the server as the
   ad-stripped embed (never a black direct URL). Direct route
   is the Azure-pinned ?kingplay=1 playlist proxy: it mints
   the channel's play/secure token server-side (web510-549
   X-Play-Token, web557-594 secure_link e/st — the page's own
   lists), rewrites TikTok segments to ?kingseg=1, and that
   segment proxy strips the PNG prefix server-side (shared
   with tvseg). Signed segment URLs stay in the playlist
   response only; resolve returns the ch-only transform. */
const KING_ALT_CH = new Set(["web565","web571","web573","web574","web575",
  "web576","web577","web578","web579","web580","web585","web586"]);
const KING_PLAY_TOKEN_CH = new Set(["web510","web511","web512","web513",
  "web514","web515","web516","web517","web518","web519","web520","web521",
  "web522","web523","web524","web528","web531","web532","web533","web534",
  "web535","web536","web537","web538","web539","web540","web541","web542",
  "web543","web544","web545","web546","web547","web548","web549"]);
function kingChannel(ref) {
  let u;
  try { u = new URL(String(ref || "")); } catch { return ""; }
  if (u.protocol !== "https:" || !hostIs(u, "kingdome.top")) return "";
  const m = u.pathname.match(/^\/(?:new-stream-embed|embed)\/([A-Za-z0-9_-]{1,32})\/?$/);
  const ch = (u.searchParams.get("ch") || (m && m[1]) || "")
    .replace(/[^A-Za-z0-9_-]/g, "");
  return /^[A-Za-z0-9_-]{1,32}$/.test(ch) ? ch : "";
}
function kingPlaylistUrl(ch) {
  return "https://dovomin.cyou/" + encodeURIComponent(ch) + "?" +
    (KING_ALT_CH.has(ch.toLowerCase()) ? "alt=1&" : "") + "x=.m3u8";
}
async function fetchKingPlaylist(ch) {
  const referer = "https://kingdome.top/new-stream-embed/" + ch;
  const lower = ch.toLowerCase();
  const secure = /^web(?:55[7-9]|5[6-8][0-9]|59[0-4])$/.test(lower);
  const playTok = KING_PLAY_TOKEN_CH.has(lower);
  const attempt = async () => {
    let url = kingPlaylistUrl(ch);
    // Token endpoints origin-check (403 {"error":"origin"}
    // without it, probed web520/web570): send the embed origin
    // the browser would send.
    const headers = { "User-Agent": UA, Referer: referer,
      Origin: "https://kingdome.top" };
    if (secure || playTok) {
      const tokUrl = "https://dovomin.cyou/" +
        (secure ? "secure-token" : "play-token") +
        "?ch=" + encodeURIComponent(lower);
      const tr = await fetchGuarded(tokUrl, { headers }, 3500, 65536,
        (u) => u.protocol === "https:" && u.hostname === "dovomin.cyou");
      if (!tr.ok) throw new Error("king token " + tr.status);
      const d = JSON.parse(await tr.text());
      if (secure) {
        if (d.e == null || !d.st) throw new Error("king token shape");
        const su = new URL(url);
        su.searchParams.set("e", String(d.e));
        su.searchParams.set("st", String(d.st));
        url = su.href;
      } else {
        if (!d.token) throw new Error("king token shape");
        headers["X-Play-Token"] = String(d.token);
      }
    }
    const r = await fetchGuarded(url, { headers }, 5000, 512 * 1024,
      (u) => u.protocol === "https:" && u.hostname === "dovomin.cyou");
    if (!r.ok) throw new Error("king playlist " + r.status);
    const text = await r.text();
    if (!/^#EXTM3U/m.test(text)) throw new Error("king not a playlist");
    return { text, url };
  };
  try { return await attempt(); }
  catch (e) {
    // Token channels 403 on a stale/rotated token: one fresh
    // mint retry, exactly as the embed page's loader does.
    if ((secure || playTok) && /\b403\b/.test(String((e && e.message) || e)))
      return attempt();
    throw e;
  }
}
function rewriteKingPlaylist(text, baseUrl) {
  return String(text).split(/\r?\n/).map((line) => {
    const t = line.trim();
    if (!t) return line;
    const abs = (uri) => {
      try {
        const a = new URL(uri, baseUrl);
        return tvSegUrlOk(a)
          ? PLAYER_PROXY_BASE + "/api/sources?kingseg=1&mu=" +
            encodeURIComponent(a.href)
          : a.href;
      } catch { return uri; }
    };
    if (t.startsWith("#"))
      return line.replace(/URI="([^"]+)"/g, (m, uri) => 'URI="' + abs(uri) + '"');
    return abs(t);
  }).join("\n");
}
async function serveKingdomeProxy(req, res, q) {
  if (q.kingseg === "1" || q.kingseg === 1) {
    // Same TikTok-CDN allowlist + PNG-prefix strip as tvseg.
    await serveTvappProxy(req, res, { tvseg: "1", mu: q.mu });
    return;
  }
  const ch = String(q.ch || "");
  if (!/^[A-Za-z0-9_-]{1,32}$/.test(ch)) {
    playerError(req, res, 400, "bad-kingplay", "Bad kingplay params.");
    return;
  }
  try {
    const { text, url } = await fetchKingPlaylist(ch);
    cors(res); res.statusCode = 200;
    res.setHeader("Content-Type", "application/vnd.apple.mpegurl; charset=utf-8");
    res.setHeader("Cache-Control", "no-store");
    res.end(rewriteKingPlaylist(text, url));
  } catch { playerError(req, res, 502, "king-manifest-failed", "Manifest fetch failed."); }
}
async function resolveKingdome(ref) {
  const fallback = { kind: "iframe", url: adStrippedPlayerUrl(ref) };
  const ch = kingChannel(ref);
  if (!ch) return fallback;
  try {
    const { text, url } = await fetchKingPlaylist(ch);
    const segLine = text.split(/\r?\n/).map((l) => l.trim())
      .find((l) => l && !l.startsWith("#"));
    if (!segLine) return fallback;
    const seg = new URL(segLine, url);
    // Direct only for the segment family the strip proxy can
    // prove: TikTok-CDN .image with a TS sync in its head.
    // WebP/ALPH (aura-gate) and anything else keep the embed.
    if (!tvSegUrlOk(seg)) return fallback;
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), 4000);
    let head;
    try {
      const r = await subFetch(seg.href, {
        headers: { "User-Agent": UA, Range: "bytes=0-8191" },
        signal: ctl.signal,
      });
      if (!r.ok || !r.body) return fallback;
      const reader = r.body.getReader();
      const chunks = [];
      let total = 0;
      while (total < 8192) {
        const { done, value } = await reader.read();
        if (done) break;
        chunks.push(Buffer.from(value));
        total += value.byteLength;
      }
      try { await reader.cancel(); } catch {}
      head = Buffer.concat(chunks).subarray(0, 8192);
    } finally { clearTimeout(timer); }
    if (head.length < 377 || stripTsPrefix(head)[0] !== 0x47)
      return fallback;
    return { kind: "hls",
      url: PLAYER_PROXY_BASE + "/api/sources?kingplay=1&ch=" +
        encodeURIComponent(ch) };
  } catch { return fallback; }
}
async function serveHlsProxy(req, res, q) {
  let u;
  try { u = new URL(String(q.mu || "")); } catch { playerError(req, res, 400, "bad-hls-url", "Bad hls url."); return; }
  if (!hlsUrlOk(u)) { playerError(req, res, 400, "bad-hls-url", "HLS proxy is allowlisted."); return; }
  const pref = String(q.pref || "ondemand.st/player/hls/");
  const referer = playerReferer(pref);
  const range = req.headers && (req.headers.range || req.headers.Range);
  try {
    let cur = u, r = null;
    for (let hop = 0; hop < 4; hop++) {
      const ctl = new AbortController();
      const timer = setTimeout(() => ctl.abort(), 8000);
      try {
        r = await subFetch(cur.href, {
          headers: { "User-Agent": UA, Referer: referer, Origin: new URL(referer).origin,
                     ...(range ? { Range: String(range) } : {}) },
          redirect: "manual", signal: ctl.signal,
        });
      } finally { clearTimeout(timer); }
      if (r.status >= 300 && r.status < 400 && r.headers.get("location")) {
        cur = new URL(r.headers.get("location"), cur.href);
        if (!hlsUrlOk(cur)) { playerError(req, res, 400, "bad-hls-url", "HLS redirect blocked."); return; }
        continue;
      }
      break;
    }
    if (!r || !r.ok && r.status !== 206) { playerError(req, res, 502, "hls-fetch-failed", "HLS fetch failed."); return; }
    cors(res);
    res.statusCode = r.status;
    res.setHeader("Cache-Control", "no-store");
    for (const h of ["content-range", "accept-ranges", "content-length"])
      if (r.headers.get(h)) res.setHeader(h, r.headers.get(h));
    if (/\.m3u8$/i.test(cur.pathname)) {
      const text = await r.text();
      if (!/^#EXTM3U/m.test(text)) { playerError(req, res, 502, "hls-fetch-failed", "Not a playlist."); return; }
      const abs = (uri) => { try {
        const a = new URL(uri, cur.href).href;
        if (/\.(image|gif|jpg|jpeg|png|webp)(\?|$)/i.test(a)) return a;
        return PLAYER_PROXY_BASE + "/api/sources?hls=1&pref=" +
          encodeURIComponent(pref) + "&mu=" + encodeURIComponent(a);
      } catch { return uri; } };
      const out = text.split(/\r?\n/).map((line) => {
        const t = line.trim();
        if (!t) return line;
        if (t.startsWith("#")) return line.replace(/URI="([^"]+)"/g, (m, uri) => 'URI="' + abs(uri) + '"');
        return abs(t);
      }).join("\n");
      res.removeHeader && res.removeHeader("content-length");
      res.setHeader("Content-Type", "application/vnd.apple.mpegurl; charset=utf-8");
      res.end(out);
      return;
    }
    res.setHeader("Content-Type", r.headers.get("content-type") || "video/mp2t");
    res.end(Buffer.from(await r.arrayBuffer()));
  } catch { playerError(req, res, 502, "hls-fetch-failed", "HLS fetch failed."); }
}

const FETCH_MS = 7500; // 26 Dec: parallel legs 2-3s solo, 5s cap aborted most legs -> 14 matches
// 60s (was 30s, 18 Dec 2026 perf audit): a rebuild costs ~3.9s
// (12 collector legs, slowest ~3.5s) and the list client polls
// every 45s, so a 30s TTL made almost every origin poll pay the
// full rebuild (cold list measured 4.48s, cold single 4.57s).
// 60s halves rebuilds for that poller while staying under the
// client's 90s stale-hero threshold; serve-time revalidation
// (status recompute + ESPN FT check at age>=5s) still runs on
// every serve, so finished matches still drop immediately.
const CACHE_TTL_MS = 60000;
const LIST_TTL_MS = 20000; // sv194 stale max49: TTL30+build17+edge/poll reached 59s

const TVAPP_API = "https://mret.balenshah.tech/tvapp-api";
const FB_API = "https://mret.balenshah.tech/footybite-api";
// Taifood native server: the taifood-hls service on the Uppcoder
// stack 5286 (NOT the Azure VM — its connection is refused by the
// source). /hls and /tf live at the stack's public root via its
// front door; no path prefix. Verified end-to-end 2 Dec 2026.
const TAIFOOD_API = "https://exknczgc-node-js-cinesrc-mint-uppcode.apps-6.websson.cloud";
const STRMFREE_API = "https://strmfree.pk/api/v1/streams";
const PPV_API = "https://api.ppv.st/api/streams";
// sv197 verified mirror: sportsbite board is the same catalog
// (111/111 common ids, same uri_name; iframe redacted to "/").
// Failover only: iframe reconstructed as streamer.st/embed/<uri_name>,
// which matched the primary iframe for 111/111 common rows.
const PPV_MIRROR_API = "https://sportsbite.org/api/board/streams";
const REED_API = "https://fixtures.st/api/streams"; // Reedstreams public API, no key, ACAO *, s-maxage=15
const PIT_API = "https://pitsport.st/api/v1";
const OFFSIDE_API = "https://offside.st/api/v1/public/matches?status=all";
const AURASPORTS_API = "https://aurasports.xyz/api/schedule";
const AURASPORTS_API_MIRROR = "https://aurasports.live/api/schedule"; // sv200 Azure aura 0 while Worker 8: mirror fallback
const FLY_API = "https://ovogoal.pages.dev/api/v2/flyembed2.json";
// BinTV's old JSON API (api.bintv.link) is dead — it does not even
// answer (verified 7 Dec 2026). The current BinTV app
// (bintvapps.pages.dev) is fed by this public Sports_data.json on
// GitHub: ~190 events with direct .m3u8/.mpd stream URLs, ClearKey
// kid/key pairs for the DASH sources, and start times in Bangladesh
// wall-clock (UTC+6). That feed is the bintv leg's source now.
const BINTV_FEED =
  "https://raw.githubusercontent.com/sm-monirulislam/Upcoming-and-Live-Sports-Data/main/Sports_data.json";
// Self-healing mirrors (22 Dec 2026): raw main first, then the
// jsDelivr CDN copy, then the refs/heads raw path. A mirror only
// counts if it carries a plausible, fresh-looking payload
// (>=20 matches, >=10 https streams); last-good is memoised
// 30 min fresh / 3h stale-if-error so a feed outage degrades to
// slightly old listings instead of an empty BinTV leg.
const BINTV_FEED_MIRRORS = [
  [BINTV_FEED, 4000],
  ["https://cdn.jsdelivr.net/gh/sm-monirulislam/Upcoming-and-Live-Sports-Data@main/Sports_data.json", 3000],
  ["https://raw.githubusercontent.com/sm-monirulislam/Upcoming-and-Live-Sports-Data/refs/heads/main/Sports_data.json", 3000],
  // 30 Dec 2026: main feed published total_matches:0 in one cycle
  // (refilled 45 next cycle). The pipeline's pre-merge file is the
  // same schema and often newer; it is deleted each playlist cycle
  // so 404s are expected and tolerated as a fallback mirror.
  ["https://raw.githubusercontent.com/sm-monirulislam/Upcoming-and-Live-Sports-Data/main/match_image/Sports_data2.json", 3000],
  ["https://cdn.jsdelivr.net/gh/sm-monirulislam/Upcoming-and-Live-Sports-Data@main/match_image/Sports_data2.json", 3000],
];
// Supplement (30 Dec 2026): original feed shrank ~190 -> 45
// matches (many no.link placeholders). iqbal8846 matches.json is
// a fresh same-purpose event feed (134 football/cricket, m3u8
// only) merged into the bintv leg; identity/conflict gates apply.
const BINTV_SUPPLEMENT_FEED =
  "https://raw.githubusercontent.com/iqbal8846/sports-iptv/main/output/matches.json";
let bintvFeedMemo = null; // {data, at}
let bintvFeedInflight = null;
async function fetchBintvFeed() {
  const now = Date.now();
  if (bintvFeedMemo && now - bintvFeedMemo.at < 30 * 60 * 1000) return bintvFeedMemo.data;
  if (bintvFeedInflight) return bintvFeedInflight;
  bintvFeedInflight = (async () => {
    try {
      // Mirrors race in parallel (26 Dec 2026: sequential 4s+3s+3s
      // exceeded the 6.5s leg cap whenever the first mirror hung,
      // killing the whole BinTV leg). First plausible payload wins.
      const plausible = async ([url, ms]) => {
        const data = JSON.parse(await fetchText(url, ms, 2 * 1024 * 1024));
        const matches = (data && data.matches) || [];
        let httpsStreams = 0;
        for (const ev of matches)
          for (const st of (ev && ev.streams) || [])
            if (/^https:\/\//i.test(String((st && st.stream_url) || ""))) httpsStreams++;
        if (matches.length < 20 || httpsStreams < 10) throw new Error("implausible feed");
        return data;
      };
      try {
        const data = await firstSuccessMirror(BINTV_FEED_MIRRORS.map((m) => () => plausible(m)));
        bintvFeedMemo = { data, at: Date.now() };
        data._at = bintvFeedMemo.at;
        return data;
      } catch { /* all mirrors failed/implausible */ }
      // All mirrors failed/implausible: stale-if-error up to 3h.
      if (bintvFeedMemo && Date.now() - bintvFeedMemo.at < 3 * 3600 * 1000)
        return bintvFeedMemo.data;
      return null;
    } finally {
      bintvFeedInflight = null;
    }
  })();
  return bintvFeedInflight;
}
// Sports4U (sports4u.st, added 7 Dec 2026): a fixtures site with a
// documented public API. /api/events/watchable lists events that
// have streams; /api/events/<id>/watch returns health-checked
// stream groups whose URLs are sports4u's own proxied HLS
// (/watch/<ref>/live.m3u8 -> edge1.sports4u.st, CORS * on playlist
// and segments — verified from the sandbox), so they play natively
// in the player with no embed and no ads. The API wants a
// same-site Referer from non-browser clients.
const S4U_API = "https://sports4u.st/api";
const S4U_ORIGIN = "https://sports4u.st";
const BINTV_REFERER = "https://bintv-sources.pages.dev/";
const DADDY_HOME = "https://thedaddy.li/";
const LIVETV_WIDGET =
  "https://livetv910.me/export/webmasters.php?s=0&lang=en";
// Mirror host, same export widget. 910 hangs from datacentre
// IPs at times (verified 29 Nov 2026: no response after 20s
// from the dev VM, 5s abort from Vercel) while 902 answers in
// ~1.5s with the same 114-row widget, Barça included — the
// fetch tries 910 first, then 902.
const LIVETV_WIDGET_MIRROR =
  "https://livetv902.me/export/webmasters.php?s=0&lang=en";
const CDNLIVE_CHANNELS =
  "https://api.cdnlivetv.is/api/v1/channels/?user=cdnlivetv&plan=free";
const CDNLIVE_EVENTS =
  "https://api.cdnlivetv.is/api/v1/events/sports/?user=cdnlivetv&plan=free";
const CDNLIVE_PLAYER =
  "https://cdnlivetv.tv/api/v1/channels/player/?name=";
const ZICO_API = "https://bp.zicotv.cc/api/v1/events";
// Huribatas (22 Dec 2026): homepage GameGrid bundle imports a
// data.<hash>.js chunk carrying the encrypted feed path
// (/live/*.bin) and its AES-256-GCM key as adjacent constants.
// Both are discovered at runtime (never hardcoded) and cached
// in memory; a decrypt failure re-discovers once (rotation).
const HURI_ORIGIN = "https://huribatas.com";
// DAMITV (22 Dec 2026): free public API, no key. Mirrors serve
// the same /papi path; primary first, mirrors only on failure.
const DAMI_APIS = [
  "https://ondemand.st/papi/api/streams",
  "https://damitv.st/papi/api/streams",
  "https://90minutes.pro/papi/api/streams",
];
// Memoized widget HTML: the widget lists the whole day's
// schedule, so one fetch serves every request for a few minutes
// (parsed fresh each time — startTs/status are recomputed from
// now, so a stale memo cannot resurrect a finished match).
// Fresh 5 min; a stale memo up to 30 min old is still served
// when both hosts fail, rather than dropping the leg entirely.
let livetvMemo = { ts: 0, html: "" };
let livetvWidgetAt = 0; // true data time of the widget html (§2)
const LIVETV_MEMO_TTL_MS = 5 * 60 * 1000;
const LIVETV_MEMO_MAX_AGE_MS = 30 * 60 * 1000;

async function fetchLivetvWidget() {
  const now = Date.now();
  if (livetvMemo.html && now - livetvMemo.ts < LIVETV_MEMO_TTL_MS) {
    livetvWidgetAt = livetvMemo.ts;
    return livetvMemo.html;
  }
  let html = "";
  // Mirror first (7 Dec 2026): 910 hangs from datacentre IPs and
  // ate the whole 4s leg cap before the mirror was tried; 902
  // answers in ~1s with the same widget.
  try {
    html = await firstSuccessMirror([
      () => fetchText(LIVETV_WIDGET_MIRROR, 4500),
      () => fetchText(LIVETV_WIDGET, 4500),
    ]);
  } catch (e) { html = ""; }
  if (html) {
    livetvMemo = { ts: now, html };
    livetvWidgetAt = now;
    return html;
  }
  // Both hosts failed: serve a stale memo (<=30 min) rather than
  // dropping the whole leg.
  if (livetvMemo.html && now - livetvMemo.ts < LIVETV_MEMO_MAX_AGE_MS) {
    livetvWidgetAt = livetvMemo.ts;
    return livetvMemo.html;
  }
  throw new Error("LiveTV widget unreachable");
}
const SF_EMBED = "https://strmfree.st/embed";
const SF_KEY_API = "https://strmfree.st/get-stream-key";
const SF_PROXY = "https://mret.balenshah.tech/sf-api/playlist";

// --- dead embed-host guard (round 14) ---------------------------
// Standing rule (30 Nov 2026): "if a server is not working,
// REMOVE it from the playable link — do not offer it."
// embdlol.st was DNS-dead (REFUSED) on 30 Nov ~23:04 NPT while
// its Pitsport sources were still listed, so the player kept
// offering a server that could never load. This guard drops
// sources whose host is currently unreachable, in both the
// list and single-match responses, and lets the click-time
// resolver answer 410 for them so the player removes the
// server at once instead of waiting out an iframe.
// Design:
// - Only hosts that actually serve embeds/streams are probed
//   (the minter/API hosts are NOT: a dead catalog API already
//   drops its own leg, and TVApp/Footybite must never be
//   dropped by this guard).
// - Probe = one HEAD to https://<host>/ . Any HTTP answer
//   (even 403/404/405) proves the host resolves and serves.
//   ONLY a DNS/connection error counts as dead; a timeout or
//   any other failure is "unknown" and fails OPEN (listed).
// - Module-level memo, 5 min TTL — never a probe per request.
//   Probes run in parallel with the collectors, so they add
//   no latency (probe cap 2.5s < collector 5s caps).
// - If EVERY probed host reads dead at once, the probe itself
//   is broken (Vercel DNS outage), not seven simultaneous
//   deaths — trust nothing and drop nothing.
// - Dropping is unconditional, even when it is a match's only
//   source: a match with only a dead server is not offered
//   (same call as the RAVEN/Eventos ZicoTV filter, round 12).
const EMBED_HOSTS = [
  "strmfree.st", "taifood-blog.asia", "embdlol.st", "thedaddy.li",
  "dembed.st", "bp.zicotv.cc", "cdnlivetv.tv", "flyembed.sbs",
  // ZicoTV-API iframe hosts seen live 6 Dec 2026 — probed for
  // parked/refusal pages, not just DNS (tap-test: expired-domain
  // parked page + "Not allowed to stream" served as Server 1/2).
  "zicotvhd.xyz", "lovetier.bz", "exmxbxe.cfd", "streamic.st",
  "dlhd.st", "antenasport.org", "xyzstreams.st", "bestembeds.buzz",
  "sporrtsonline.top", "lovecdn.ru", "topembed.pw", "www.ksohls.ru",
  "sportio.cc", "dlstreams.com", "streamvault.top", "glisco.link", "offside.st",
  "streamer.st", "hls.st", "reedstreams.pk", // reed/ppv event embeds
  "latamvidzfy.org", "videocdn-4726.website", "livetv910.me", "livetv.sx",
];
// Dead embed page signatures (6 Dec 2026 tap-test + probe):
// refusal text, expired/parked-domain landers, CF blocked page.
const DEAD_PAGE_RE = /\badex\b|verify (to|before) (watch|stream|play)|complete verification to|unlock (the )?(stream|player|video)|human check|not a robot|captcha|turnstile|hcaptcha|recaptcha|verify you are human|ad verification|watch (an? )?ad to (unlock|continue|watch)|not allowed to stream|contact admin|verify (you are|you're) (a )?human|human verification|complete (the )?(quick )?verification|checking your browser|just a moment\.\.\.|attention required|sandbox (mode )?(detected|not allowed)|remove sandboxing|disable sandbox|ad ?block(er)? detected|please disable your ad/i; const _DEAD2 = /domain (has )?expired|expired domain|domain (is |may be )?for sale|abovedomains|buy this domain|parked domain|this domain is parked|sedoparking|hugedomains|afternic|website access blocked|domain name has expired/i;
// Demembed channels proven dead client-side in the user's Chrome
// (6 Dec 2026 tap-test: "Not allowed to stream. Contact admin."
// on Fenerbahce id=1010, Erzurumspor id=63, Bacau id=400).
// Server-side their pages are byte-identical (normalised) to a
// playable channel (id=60): same SRC/CHANNEL/EDGE/CHAL/TSITE
// globals, manifest + playlist-token 403 for every id (Turnstile
// ticket is minted only in-browser). No server signature exists,
// so these exact URLs are dropped until the expiry below; the
// event's other channels (collectDaddy now takes all) remain.
const DEAD_DEMBED_UNTIL = Date.UTC(2026, 11, 7, 12, 0, 0);
const DEAD_DEMBED_IDS = new Set(["63", "400", "1010"]);
function isDeadDembedUrl(url) {
  if (Date.now() > DEAD_DEMBED_UNTIL) return false;
  const m = String(url || "").match(/dembed\.st\/premiumtv\/daddy\.php\?id=(\d+)/);
  return !!m && DEAD_DEMBED_IDS.has(m[1]);
}
function isDeadPage(status, body, finalUrl, rootProbe) {
  // Root-path probe: a 404 on "/" proves the host serves (taifood
  // root answers 404 "Cannot GET /" while its embeds play) — only
  // a per-URL embed probe may treat 404/410 as dead (7 Dec 2026).
  // Cloudflare origin-unreachable codes (521/522/523): Cloudflare
  // answers, but the origin is down, so every page on the host
  // errors in a browser too (livetv910.me served 522 on 7 Dec 2026
  // while this guard read the host alive and its dead embeds kept
  // being offered). Dead on root and per-URL probes alike.
  if (status === 521 || status === 522 || status === 523) return true;
  if (!rootProbe && (status === 404 || status === 410)) return true;
  if (finalUrl && /sedoparking|hugedomains|afternic|dan\.com/i.test(finalUrl)) return true;
  if (finalUrl && /adex|captcha|turnstile|verify|human-check|unlock/i.test(finalUrl)) return true;
  const raw = String(body || "");
  // Demembed globals sit at the very end of a ~660KB page.
  const text = raw.length > 400000 ? raw.slice(0, 200000) + raw.slice(-200000) : raw;
  // Demembed player shell without a playable SRC/CHAL/TSITE set
  // (null/empty globals) can never start: dead.
  // Only when the dembed shell itself served (CHANNEL global
  // present): a datacentre block/challenge page without the
  // shell fails OPEN — browsers may still get the real player.
  if (/const CHANNEL = "premium\d+"/.test(text)) {
    if (/const SRC = (null|"")/.test(text)) return true;
    if (/const CHAL = (null|\{\})/.test(text)) return true;
    if (/const TSITE = (null|"")/.test(text)) return true;
  }
  // ZicoTV player refusal (Fenerbahce, 6 Dec 2026): the page
  // shell loads 200 with the match title, but every stream URL
  // is null (ZT_SOURCES all "url":null, ZT_STREAM_URL null) and
  // "Not allowed to stream" is rendered client-side only — the
  // text probe above can never see it. Null sources = dead.
  const zt = text.match(/ZT_SOURCES\s*=\s*(\[[^\]]*\])/);
  if (zt && !/"url"\s*:\s*"https?:/.test(zt[1])) return true;
  return DEAD_PAGE_RE.test(text) || _DEAD2.test(text);
}
const HOST_HEALTH_TTL_MS = 5 * 60 * 1000;
const HOST_PROBE_MS = 2500;
let hostHealth = {}; // host -> {dead: bool, at: ms}
const DNS_DEAD_CODES = new Set([
  "ENOTFOUND",
  "EAI_AGAIN",
  "EAI_NONAME",
  "ECONNREFUSED",
  "EHOSTUNREACH",
  "ENETUNREACH",
]);
function isDnsDeadError(e) {
  // undici wraps the system error as `cause`; the message
  // carries the code too ("getaddrinfo ENOTFOUND ...").
  let cur = e;
  for (let i = 0; i < 3 && cur; i++) {
    const code = cur.code || cur.errno;
    if (typeof code === "string" && DNS_DEAD_CODES.has(code)) return true;
    if (/ENOTFOUND|EAI_AGAIN|EAI_NONAME|getaddrinfo/.test(String((cur && cur.message) || ""))) return true;
    cur = cur.cause;
  }
  return false;
}
async function probeOneHost(host) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), HOST_PROBE_MS);
  try {
    const r = await subFetch("https://" + host + "/", {
      headers: { "User-Agent": UA, Referer: "https://balenshah.tech/" },
      signal: ctrl.signal,
    });
    const body = await r.text().catch(() => "");
    // Parked/refusal/blocked lander = dead even though DNS lives.
    // Other HTTP answers (403 CF challenge etc.) fail open.
    return isDeadPage(r.status, body, r.url, true);
  } catch (e) {
    if (e && e.name === "AbortError") return false;
    return isDnsDeadError(e);
  } finally {
    clearTimeout(t);
  }
}
/* Homepage-embed gate (27 Dec 2026, India v Sri Lanka Server 1
   opened an aggregator homepage/listing with ads instead of a
   player): arbitrary embed refs (ppv/huri/dami/iframe/fly) whose
   URL is just a site root/home page can never be a match player,
   however the upstream labelled them. Reject that shape at
   collection, identity, validate and click-time resolve, and
   treat a probe that lands on it (redirect to root/home) as
   dead. A root URL carrying a player-identifying query
   (?id=/?channel=/?url=...) or an SPA player route (#/watch/..)
   is NOT a landing page and keeps racing; native hls/dash and
   direct kinds (tvapp/bintv/cdnlivetv/zico/...) are untouched. */
function isLandingEmbedUrl(value) {
  const raw = String(value || "").trim();
  if (!/^https?:\/\//i.test(raw)) return false;
  let u;
  try { u = new URL(raw); } catch { return false; }
  let path;
  try { path = decodeURIComponent(u.pathname || "/"); }
  catch { path = u.pathname || "/"; }
  path = path.toLowerCase().replace(/\/+\//g, "/").replace(/\/\.\//g, "/");
  if (path.length > 1) path = path.replace(/\/+$/, "");
  if (!["", "/", "/index", "/index.html", "/index.htm", "/index.php",
        "/home", "/home.html", "/home.htm", "/home.php",
        "/homepage", "/homepage.html"].includes(path)) return false;
  for (const k of u.searchParams.keys()) {
    if (/^(id|c|ch|channel|stream|url|embed|match|event|video|vid|v|file|src|player|key|code|name|slug|watch|s)$/i.test(k))
      return false; // root player addressed by query, not a listing
  }
  const hash = (u.hash || "").replace(/^#\/?/, "").replace(/\/+$/, "").toLowerCase();
  if (hash.includes("/") && !["home", "index", "index.html"].includes(hash))
    return false; // SPA route below the root, probe judges it
  return true;
}
function isLandingEmbedSource(kind, ref) {
  return ["ppv", "reed", "huri", "dami", "iframe", "fly"].includes(kind) &&
    isLandingEmbedUrl(ref);
}
// Per-URL embed probe (single-match + resolve): the exact embed
// page the viewer would get. Dead = 404/410, refusal text
// ("Not allowed to stream. Contact admin."), parked lander.
// Timeout/other errors fail open (datacentre blocks != browser).
const embedUrlHealth = new Map();
async function probeEmbedUrl(url) {
  if (isLandingEmbedUrl(url)) return true; // homepage, not a player
  if (isDeadDembedUrl(url)) return true; // proven dead client-side, exact URL
  if (/^https?:\/\/(sportio\.cc|bestembeds\.buzz)\//i.test(url)) return true; // proven parked/blocked
  const hit = embedUrlHealth.get(url);
  if (hit && Date.now() - hit.at <= HOST_HEALTH_TTL_MS) return hit.dead;
  let dead = false;
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), HOST_PROBE_MS);
  try {
    const r = await subFetch(url, {
      headers: { "User-Agent": UA, Referer: "https://balenshah.tech/" },
      signal: ctrl.signal,
    });
    const body = await r.text().catch(() => "");
    dead = isDeadPage(r.status, body, r.url);
    /* Broken-iframe-icon fix (24 Dec, Al-Nasr Server 2 HD):
       X-Frame-Options DENY/SAMEORIGIN or CSP frame-ancestors
       excluding this site = grey broken icon in the player,
       however healthy the page is server-side. Dead for us. */
    const xfo = String(r.headers.get("x-frame-options") || "").toLowerCase();
    const csp = String(r.headers.get("content-security-policy") || "").toLowerCase();
    if (/deny|sameorigin/.test(xfo)) dead = true;
    const fa = csp.match(/frame-ancestors([^;]*)/);
    if (fa && !/\*|balenshah\.tech|aayushlife\.live/.test(fa[1])) dead = true;
  } catch (e) {
    dead = isDnsDeadError(e);
  } finally {
    clearTimeout(t);
  }
  embedUrlHealth.set(url, { dead, at: Date.now() });
  return dead;
}
async function probeManifestDead(url) {
  /* Dead live manifest (24 Dec): ENDLIST + seconds-long total
     (Al-Nasr bintv: 17s, sequence 0) plays a clip then ends —
     never a live server. Fail open on network errors. */
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), HOST_PROBE_MS);
  try {
    const r = await subFetch(url, { headers: { "User-Agent": UA, Referer: "https://balenshah.tech/" }, signal: ctrl.signal });
    if (!r.ok) {
      if (r.status === 404 || r.status === 410) return "dead";
      // Soft-dead (24 Dec, India v Sri Lanka Server 3): manifest
      // 403s with the site Referer the browser also sends, so it
      // fails in Chrome too. Demote/drop when a good server
      // exists; keep only as last resort (geo blocks can differ).
      if (r.status === 401 || r.status === 403) return "soft";
      return false;
    }
    const body = await r.text().catch(() => "");
    if (!body.startsWith("#EXTM3U")) return false;
    if (!/#EXT-X-ENDLIST/.test(body)) return false;
    const dur = [...body.matchAll(/#EXTINF:([0-9.]+)/g)].reduce((a, m) => a + parseFloat(m[1]), 0);
    return dur < 180 ? "dead" : false;
  } catch { return false; } finally { clearTimeout(t); }
}
/* Verified-playable pruning (24 Dec, India v Sri Lanka: 12
   servers listed, only 1-3 played; 4 homepage iframe, 5/6 MPD
   fail, 7 wrong content, 8/9 refused, 10/11 human-verify,
   12 sandbox-detected). Every candidate is probed in parallel:
   direct manifests must fetch + first segment answer; embeds
   must be frameable, carry a player, and show no verify/
   sandbox/homepage/wrong-match signature. Verified servers
   sort first (native before embed, faster first), unverified
   are dropped when any verified exists, list capped at 6.
   Nothing verified -> best 3 unverified kept (honest fallback,
   geo/datacentre blocks can differ from the browser). */

/* Actual ClearKey decrypt check: kid format matching is not
   enough (wrong key value = Shaka key fail in Chrome). Parse
   moof/trun/senc, AES-128-CTR decrypt the first samples'
   subsample ranges, require a plausible NAL sequence whose
   structure touches encrypted bytes. Tri-state (see below):
   unprovable shapes (raw AAC) are null, not a wrong-key proof. */
function mp4Boxes(buf, start, end) {
  const out = []; let p = start;
  while (p + 8 <= end) {
    let size = buf.readUInt32BE(p); const type = buf.toString("latin1", p + 4, p + 8);
    let hdr = 8;
    if (size === 1) { size = Number(buf.readBigUInt64BE(p + 8)); hdr = 16; }
    else if (size === 0) size = end - p;
    if (size < hdr) break; // truncated last box (Range fetch) clamps below
    out.push({ type, start: p, hdr, size: Math.min(size, end - p) });
    p += size;
  }
  return out;
}
function verifyClearKeyDecrypt(initBuf, mediaBuf, keyHex) {
  // Tri-state: true = decrypted structure proven (wrong key
  // cannot produce it), false = parseable structure decrypted
  // to nonsense (wrong key/corrupt), null = unprovable shape
  // (raw AAC, truncated sample, no senc) — caller decides.
  try {
    const crypto = (() => { try { return require("node:crypto"); } catch { return require("crypto"); } })();
    // tenc: size+type+version/flags, reserved, crypt/skip,
    // isProtected, per-sample IV size at +11, then KID.
    let ivSize = 8;
    const ti = initBuf.indexOf(Buffer.from("tenc"));
    if (ti >= 0 && ti + 12 <= initBuf.length &&
        (initBuf[ti + 11] === 8 || initBuf[ti + 11] === 16))
      ivSize = initBuf[ti + 11];
    const top = mp4Boxes(mediaBuf, 0, mediaBuf.length);
    const moof = top.find((b) => b.type === "moof");
    const mdat = top.find((b) => b.type === "mdat");
    if (!moof || !mdat) return null;
    const traf = mp4Boxes(mediaBuf, moof.start + moof.hdr, moof.start + moof.size).find((b) => b.type === "traf");
    if (!traf) return null;
    const kids = mp4Boxes(mediaBuf, traf.start + traf.hdr, traf.start + traf.size);
    const trun = kids.find((b) => b.type === "trun"), senc = kids.find((b) => b.type === "senc");
    if (!trun || !senc) return null;
    const tfhd = kids.find((b) => b.type === "tfhd");
    let defaultSize = 0;
    if (tfhd) {
      const flags = mediaBuf.readUInt32BE(tfhd.start + tfhd.hdr) & 0xffffff;
      let p = tfhd.start + tfhd.hdr + 4 + 4;
      if (flags & 0x1) p += 8; if (flags & 0x2) p += 4;
      if (flags & 0x8) p += 4;
      if (flags & 0x10) { defaultSize = mediaBuf.readUInt32BE(p); p += 4; }
    }
    const tflags = mediaBuf.readUInt32BE(trun.start + trun.hdr) & 0xffffff;
    let p = trun.start + trun.hdr + 4;
    const count = mediaBuf.readUInt32BE(p); p += 4;
    if (!count || count > 1000) return null;
    let dataOffset = null;
    if (tflags & 0x1) { dataOffset = mediaBuf.readInt32BE(p); p += 4; }
    if (tflags & 0x4) p += 4;
    const sizes = [];
    for (let i = 0; i < count; i++) {
      if (tflags & 0x100) p += 4;
      sizes.push((tflags & 0x200) ? mediaBuf.readUInt32BE(p) : defaultSize);
      if (tflags & 0x200) p += 4;
      if (tflags & 0x400) p += 4;
      if (tflags & 0x800) p += 4;
    }
    if (!sizes[0]) return null;
    const sflags = mediaBuf.readUInt32BE(senc.start + senc.hdr) & 0xffffff;
    let sp = senc.start + senc.hdr + 4 + 4; // version/flags + sample_count
    const sencEnd = senc.start + senc.size;
    let sampleAt = dataOffset != null ? moof.start + dataOffset : mdat.start + mdat.hdr;
    if (sampleAt < 0 || sampleAt >= mediaBuf.length) return null;
    // Exp-Golomb ue(v) at a bit position (H.264 slice header).
    const ue = (buf, bitPos) => {
      let zeros = 0;
      while (bitPos < buf.length * 8 &&
             !((buf[bitPos >> 3] >> (7 - (bitPos & 7))) & 1)) {
        if (++zeros > 16) return [-1, bitPos];
        bitPos++;
      }
      bitPos++;
      let v = (1 << zeros) - 1;
      for (let i = 0; i < zeros; i++) {
        v += ((buf[bitPos >> 3] >> (7 - (bitPos & 7))) & 1) <<
          (zeros - 1 - i);
        bitPos++;
      }
      return [v, bitPos];
    };
    // Up to 8 samples: Alpha clears each sample's NAL headers
    // (36/21 bytes), so no encrypted structural byte exists in
    // one sample — but the slice header right after the clear
    // header is encrypted, and first_mb_in_slice=0 +
    // slice_type<=9 across several samples cannot be produced
    // by a wrong key (each sample ~3/8 by chance).
    let checked = 0, exact = 0, sliceChecked = 0, sliceOk = 0;
    let encProof = false, badStructure = false, decrypted = 0;
    for (let si = 0; si < count && checked < 8; si++) {
      const sampleSize = sizes[si];
      if (!sampleSize || sampleSize > 2 * 1024 * 1024) return null;
      if (sp + ivSize > sencEnd) break;
      const iv = Buffer.alloc(16);
      mediaBuf.copy(iv, 0, sp, sp + Math.min(ivSize, 16)); sp += ivSize;
      // Subsample clear/encrypted ranges (CENC): the CTR
      // keystream advances over encrypted bytes only.
      const ranges = [];
      if (sflags & 0x2) {
        if (sp + 2 > sencEnd) break;
        const nSub = mediaBuf.readUInt16BE(sp); sp += 2;
        if (!nSub || nSub > 1024 || sp + nSub * 6 > sencEnd) return null;
        for (let i = 0; i < nSub; i++) {
          ranges.push([mediaBuf.readUInt16BE(sp),
                       mediaBuf.readUInt32BE(sp + 2)]);
          sp += 6;
        }
      } else ranges.push([0, sampleSize]);
      if (sampleAt + sampleSize > mediaBuf.length) break;
      if (decrypted + sampleSize > 262144 && checked) break;
      const plain = Buffer.alloc(sampleSize);
      const encRanges = [];
      const cipher = crypto.createDecipheriv("aes-128-ctr",
        Buffer.from(keyHex, "hex"), iv);
      let off = 0;
      for (const [clear, enc] of ranges) {
        if (off >= sampleSize) break;
        const cTake = Math.min(clear, sampleSize - off);
        mediaBuf.copy(plain, off, sampleAt + off, sampleAt + off + cTake);
        off += cTake;
        const eTake = Math.min(enc, sampleSize - off);
        if (eTake > 0) {
          cipher.update(mediaBuf.subarray(sampleAt + off,
            sampleAt + off + eTake)).copy(plain, off);
          encRanges.push([off, off + eTake]);
          off += eTake;
        }
      }
      decrypted += sampleSize;
      sampleAt += sampleSize;
      checked++;
      const inEnc = (pos) => encRanges.some(([a, b]) => pos >= a && pos < b);
      if (!encRanges.length) continue;
      // Annex-B / ADTS sync inside an encrypted range is proof;
      // in the clear it proves nothing about the key.
      if (((plain[0] === 0 && plain[1] === 0 && plain[2] === 0 &&
            plain[3] === 1) ||
           (plain[0] === 0xff && (plain[1] & 0xf6) === 0xf0)) && inEnc(0))
        return true;
      // Length-prefixed NAL sequence walk over the sample.
      let pos = 0, nals = 0, sliceAt = -1;
      while (pos + 5 <= sampleSize && nals < 16) {
        const len = plain.readUInt32BE(pos);
        const type = plain[pos + 4] & 0x1f;
        const hevcType = (plain[pos + 4] >> 1) & 0x3f;
        if (len < 1 || pos + 4 + len > sampleSize ||
            !((type >= 1 && type <= 12) || hevcType <= 40)) {
          if (nals) badStructure = true;
          break;
        }
        if (inEnc(pos) || inEnc(pos + 4)) encProof = true;
        if ((type === 1 || type === 5) && sliceAt < 0) sliceAt = pos + 5;
        pos += 4 + len;
        nals++;
      }
      if (pos === sampleSize && nals) exact++;
      if (sliceAt >= 0 && inEnc(sliceAt)) {
        sliceChecked++;
        const [firstMb, bp] = ue(plain, sliceAt * 8);
        const [sliceType] = ue(plain, bp);
        if (firstMb === 0 && sliceType >= 0 && sliceType <= 9) sliceOk++;
      }
    }
    if (!checked) return null;
    if (encProof && exact) return true;
    if (exact >= 3 && sliceOk >= 4 &&
        sliceOk >= Math.ceil(sliceChecked * 0.75)) return true;
    if (badStructure || (sliceChecked >= 4 && !sliceOk)) return false;
    return null;
  } catch { return null; }
}
const MANIFEST_PROBE_MS = 7000; // was 4500: slow-but-good manifests timed out soft/dead; verdict memoised in dropDeadEmbedUrls
const EMBED_PROBE_MS = 6000; // was 3500: slow shells timed out soft; verdict memoised in dropDeadEmbedUrls
async function probeManifestPlayable(url, extras) {
  /* Browser-condition probe (24 Dec India S3/S4 MPD passed old
     probe, failed in Chrome): fetch exactly as Shaka/hls.js on
     balenshah.tech would — Origin + site Referer (browser cannot
     send the feed's referer/UA hints), require CORS readable
     (ACAO * or our origin) on manifest AND segments, validate
     every AdaptationSet's init+media segment, and for encrypted
     MPD check ClearKey kid/key format, default_KID, and the KID
     bytes inside the init segment (tenc). Anything unprovable
     is soft/dead, never "good" — only verified servers show
     when a verified one exists. */
  const t0 = Date.now();
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), MANIFEST_PROBE_MS);
  const BH = { "User-Agent": UA, Origin: "https://balenshah.tech", Referer: "https://balenshah.tech/" };
  const corsOk = (r) => {
    const a = String(r.headers.get("access-control-allow-origin") || "").trim();
    return a === "*" || a === "https://balenshah.tech" || a === "https://aayushlife.live";
  };
  const segBytes = async (u, rangeEnd) => {
    const sr = await subFetch(u, { headers: { ...BH, Range: "bytes=0-" + ((rangeEnd || 16384) - 1) }, signal: ctrl.signal }).catch(() => null);
    if (!sr || !(sr.ok || sr.status === 206)) return null;
    if (!corsOk(sr)) return null; // browser fetch would block it
    const buf = Buffer.from(await sr.arrayBuffer().catch(() => new ArrayBuffer(0)));
    return buf.length >= 16 ? buf : null;
  };
  try {
    const r = await subFetch(url, { headers: BH, signal: ctrl.signal });
    if (!r.ok) return { v: (r.status === 401 || r.status === 403) ? "soft" : "dead", ms: Date.now() - t0 };
    if (!corsOk(r)) return { v: "dead", ms: Date.now() - t0 };
    const body = (await r.text().catch(() => "")).slice(0, 400000);
    if (/\.mpd(\?|#|$)/i.test(url)) {
      if (!/<MPD[\s>]/.test(body)) return { v: "dead", ms: Date.now() - t0 };
      // sv205 static/short MPD = ad loop, not live
      if (/type="static"/i.test(body)) { const dm=body.match(/mediaPresentationDuration="PT(?:(\d+)H)?(?:(\d+)M)?([0-9.]+)S"/i); const dd=dm?((+dm[1]||0)*3600+(+dm[2]||0)*60+parseFloat(dm[3]||0)):0; if (dd && dd < 300) return { v: "dead", ms: Date.now() - t0, short: true }; } // sv206 static no-duration probes segments
      const kids = [...body.matchAll(/default_KID="([^"]+)"/gi)].map((m) => m[1].replace(/-/g, "").toLowerCase());
      const kid = String((extras && extras.k) || "").replace(/-/g, "").toLowerCase();
      const key = String((extras && extras.s) || "").toLowerCase();
      const encrypted = kids.length > 0 || /urn:mpeg:dash:mp4protection|urn:uuid:e2719d58|ContentProtection/i.test(body);
      if (encrypted && (!/^[0-9a-f]{32}$/.test(kid) || !/^[0-9a-f]{32}$/.test(key) || (kids.length && !kids.includes(kid))))
        return { v: "dead", ms: Date.now() - t0 };
      const base = (body.match(/<BaseURL>([^<]+)<\/BaseURL>/i) || [])[1];
      const resolve = (u) => new URL(u, base ? new URL(base.trim(), url).href : url).href;
      // AdaptationSets (video+audio): init + latest media.
      // Multi-period MPDs repeat the same templates per period
      // (Alpha: 18-22 sets); probing every period burns CPU and
      // may hit expired segments — dedupe by init/media
      // template keeping the FIRST (current-period) set, cap 4:
      // later periods are pre-announced future segments (404).
      const setList = [...body.matchAll(/<AdaptationSet\b[^>]*>([\s\S]*?)<\/AdaptationSet>/gi)].map((m) => m[1]);
      const byTemplate = new Map();
      setList.forEach((blk, i) => {
        const tpl = (blk.match(/<SegmentTemplate\b([^>]*)>/i) || [])[1] || "";
        const key = (tpl.match(/initialization="([^"]+)"/i) || [])[1] ||
          (tpl.match(/media="([^"]+)"/i) || [])[1] || ("set" + i);
        if (!byTemplate.has(key)) byTemplate.set(key, blk);
      });
      const blocks = setList.length ? [...byTemplate.values()].slice(0, 4) : [body];
      let checked = 0, decryptOk = 0, decryptBad = 0;
      for (const blk of blocks) {
        const tplM = blk.match(/<SegmentTemplate\b([^>]*)>/i) || body.match(/<SegmentTemplate\b([^>]*)>/i);
        if (!tplM) continue;
        const attrs = tplM[1];
        const media = (attrs.match(/media="([^"]+)"/i) || [])[1];
        const init = (attrs.match(/initialization="([^"]+)"/i) || [])[1];
        if (!media || !init || /\$Time\$/.test(media)) return { v: "soft", ms: Date.now() - t0 };
        const startN = parseInt((attrs.match(/startNumber="(\d+)"/i) || [])[1] || "1", 10);
        const rep = (blk.match(/<Representation id="([^"]+)"/i) || [])[1] || "1";
        const bw = (blk.match(/bandwidth="(\d+)"/i) || [])[1] || "1";
        // Scope the r-sum to the FIRST SegmentTimeline (30 Dec
        // audit): an AdaptationSet carrying 6 Representations
        // repeats the timeline per Representation, so summing
        // every <S r=> in the block overshot the live edge
        // (probed segment 8312 -> 404; real last was 7567) and
        // a playing Alpha server read dead. Probe lastN-1: the
        // newest segment may not be flushed to every edge yet.
        const timeline = (blk.match(/<SegmentTimeline\b[^>]*>([\s\S]*?)<\/SegmentTimeline>/i) || [])[1] || blk;
        let lastN = startN;
        for (const m of timeline.matchAll(/<S\b[^>]*\br="(\d+)"/gi)) lastN += parseInt(m[1], 10);
        const probeN = Math.max(startN, lastN - 1);
        const fill = (u) => u.replace(/\$RepresentationID\$/g, rep).replace(/\$Number[^$]*\$/g, String(probeN)).replace(/\$Bandwidth\$/g, bw).replace(/\$\$/g, "$");
        // Init+media in parallel: same subrequest count, half
        // the segment latency (probe is on the resolve path).
        const [initBuf, mediaBuf] = await Promise.all([
          segBytes(resolve(fill(init))),
          segBytes(resolve(fill(media)), 262144),
        ]);
        if (!initBuf || !/ftyp|moov|styp/.test(initBuf.toString("latin1", 0, 64)))
          return { v: "dead", ms: Date.now() - t0 };
        if (encrypted) {
          // Init must carry our KID (tenc) — wrong/absent KID =
          // Shaka key failure however valid the MPD looks.
          const kidBytes = Buffer.from(kid, "hex");
          if (!initBuf.includes(kidBytes) && /tenc|sinf|schi/.test(initBuf.toString("latin1")))
            return { v: "dead", ms: Date.now() - t0 };
          if (!/tenc|sinf|encv|enca/.test(initBuf.toString("latin1")) && kids.length)
            return { v: "soft", ms: Date.now() - t0 };
        }
        // Media may lead with emsg/prft boxes before moof
        // (Alpha SCTE emsg, 680B): box-walk, do not regex the
        // first 64 bytes. A moof within 64KB is the proof.
        const hasMoof = mediaBuf && mp4Boxes(mediaBuf, 0, mediaBuf.length)
          .some((b) => b.start < 65536 &&
            ["moof", "styp", "ftyp", "sidx"].includes(b.type));
        if (!mediaBuf || !hasMoof)
          return { v: "dead", ms: Date.now() - t0 };
        if (encrypted) {
          const dv = verifyClearKeyDecrypt(initBuf, mediaBuf, key);
          if (dv === true) decryptOk++;
          else if (dv === false) decryptBad++;
          // null = unprovable shape (raw AAC audio): the key is
          // proven by any set that does verify; no set verifying
          // (or a parseable set decrypting to nonsense with none
          // verifying) is the wrong-key dead verdict below.
        }
        checked++;
        // Video+audio proven and key decrypt-verified: extra
        // language/rendition sets add latency, not proof.
        if (encrypted && decryptOk && checked >= 2) break;
      }
      if (encrypted && checked && !decryptOk)
        return { v: "dead", ms: Date.now() - t0 }; // key unproven/wrong: browser key-fail
      return { v: checked ? "good" : "soft", ms: Date.now() - t0 };
    }
    if (!body.startsWith("#EXTM3U")) return { v: "dead", ms: Date.now() - t0 };
    // sv205 Roma short loop: finite VOD/ENDLIST <300s is an ad
    // loop, never a live server. Check master AND variant below
    // (variant ENDLIST escaped the old master-only check).
    const shortFinite = (b) => {
      if (!/#EXT-X-ENDLIST|#EXT-X-PLAYLIST-TYPE:\s*VOD/i.test(b)) return false;
      const dur = [...b.matchAll(/#EXTINF:([0-9.]+)/g)].reduce((a, m) => a + parseFloat(m[1]), 0);
      return dur > 0 && dur < 300;
    };
    if (shortFinite(body)) return { v: "dead", ms: Date.now() - t0, short: true };
    let mediaUrl = url, mediaBody = body;
    if (/#EXT-X-STREAM-INF/.test(body)) {
      const variant = body.split(/\r?\n/).find((l) => l && !l.startsWith("#"));
      if (!variant) return { v: "dead", ms: Date.now() - t0 };
      mediaUrl = new URL(variant.trim(), url).href;
      const mr = await subFetch(mediaUrl, { headers: BH, signal: ctrl.signal }).catch(() => null);
      if (!mr || !mr.ok || !corsOk(mr)) return { v: "dead", ms: Date.now() - t0 };
      mediaBody = (await mr.text().catch(() => "")).slice(0, 200000);
      if (!mediaBody.startsWith("#EXTM3U")) return { v: "dead", ms: Date.now() - t0 };
    }
    if (shortFinite(mediaBody)) return { v: "dead", ms: Date.now() - t0, short: true }; // sv205 variant short loop
    const segs = mediaBody.split(/\r?\n/).filter((l) => l && !l.startsWith("#"));
    if (!segs.length) return { v: "dead", ms: Date.now() - t0 };
    const segBuf = await segBytes(new URL(segs[segs.length - 1].trim(), mediaUrl).href);
    return { v: segBuf ? "good" : "dead", ms: Date.now() - t0 };
  } catch { return { v: "soft", ms: Date.now() - t0 }; }
  finally { clearTimeout(t); }
}
async function probeEmbedPlayable(url, home, away) {
  const t0 = Date.now();
  if (await probeEmbedUrl(url)) return { v: "dead", ms: Date.now() - t0 };
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), EMBED_PROBE_MS);
  try {
    const r = await subFetch(url, { headers: { "User-Agent": UA, Referer: "https://balenshah.tech/" }, signal: ctrl.signal });
    // 30 Dec: HTTP error = dead embed (502 ddns shell ranked Server 1,
    // black in Chrome). 403 stays soft (bot-wall, browser may pass).
    if (r.status >= 400 && r.status !== 403) return { v: "dead", ms: Date.now() - t0 };
    const body = (await r.text().catch(() => "")).slice(0, 300000);
    // Landed on a homepage/listing (root/home/index), whether we
    // asked for it directly or were redirected there: not a
    // player, dead. Timeout/403 below stay soft as before.
    if (isLandingEmbedUrl(r.url)) return { v: "dead", ms: Date.now() - t0 };
    if (DEAD_PAGE_RE.test(body) || _DEAD2.test(body) || /\badex\b|captcha|turnstile|verify|unlock|sandbox|not[-_ ]?allowed/i.test(String(r.url||""))) return { v: "dead", ms: Date.now() - t0 };
    const scriptUrls=[...body.matchAll(/<script[^>]+src=["']([^"']+)["']/gi)].map(m=>{try{return new URL(m[1],r.url).href;}catch(e){return null;}}).filter(Boolean).slice(0, IS_WORKER ? 1 : 4);
    for(const su of scriptUrls){
      try{
        const sr=await subFetch(su,{headers:{"User-Agent":UA,Referer:r.url},signal:ctrl.signal});
        const sb=(await sr.text().catch(()=>"")).slice(0,300000);
        if(/sandbox[^<]{0,80}(not allowed|detected|remove|disable)|remove sandbox|not allowed[^<]{0,40}sandbox/i.test(sb))
          return {v:"dead",ms:Date.now()-t0};
      }catch(e){}
    }
    // Wrong match: page title names a fixture with neither team.
    const title = ((body.match(/<title[^>]*>([^<]+)<\/title>/i) || [])[1] || "") + " " +
      ((body.match(/property="og:title"[^>]*content="([^"]+)"/i) || [])[1] || "");
    if (/\bvs\.?\b/i.test(title) && home && away) {
      const words = (x) => String(x).toLowerCase().split(/[^a-z]+/).filter((w) => w.length > 2);
      const tw = title.toLowerCase();
      // Both teams must appear: one-team title = wrong opponent.
      if (!words(home).some((w) => tw.includes(w)) || !words(away).some((w) => tw.includes(w)))
        return { v: "dead", ms: Date.now() - t0 };
    }
    // Blog/article pages are not players (24 Dec India S4 blog).
    const host = (() => { try { return new URL(r.url).hostname; } catch { return ""; } })();
    if (/(^|\.)blogspot\.|(^|\.)wordpress\.|blog/i.test(host) ||
        /<article[\s>]|blogger|wp-content\/themes/i.test(body) && !/<video|jwplayer|clappr/i.test(body))
      return { v: "dead", ms: Date.now() - t0 };
    const hasPlayer = /<video|jwplayer|clappr|videojs|plyr|hls\.js|dash\.js|\.m3u8|\.mpd|<iframe[^>]+src="[^"]*(player|embed|stream)/i.test(body);
    return { v: hasPlayer ? "good" : "soft", ms: Date.now() - t0 };
  } catch { return { v: "soft", ms: Date.now() - t0 }; }
  finally { clearTimeout(t); }
}
/* Match-identity gate (24 Dec late: Server 2 playable but wrong
   football on a cricket card). Playable != this match. Entry
   teams must pair-match BOTH teams; channel feeds additionally
   need programme proof: channel/title/slug naming both teams,
   an event-specific programme title, or a sport-specific
   channel whose sport matches the fixture. Generic channels
   (TNT/Tapmad/Star/beIN...) with no programme proof are
   rejected however playable. Cross-match channel/ref claims
   (_conflict, set in list merge) also reject. */
const SPORT_CHANNELS=[
 [/willow|fox cricket|sky sports cricket|supersport cricket/i,'cricket'],
 [/sky sports f1|f1 tv/i,'motorsport|formula|f1'],
 [/nba tv|euroleague tv/i,'basketball|nba|euroleague'],[/nfl network|nfl redzone/i,'american football|nfl'],
 [/golf channel/i,'golf'],[/tennis channel/i,'tennis'],
 [/ufc fight pass/i,'mma|ufc|mixed martial|fight'],[/wwe network/i,'wrestling|wwe'],
 // All-sports restore (26 Dec 2026): padel/volleyball/other
 // fixtures vanished when dami/huri became channel feeds and
 // only the 8 mappings above could pass live identity.
 [/padel/i,'padel'],[/volleyball|\bvbtv\b/i,'volleyball'],
 [/handball/i,'handball'],[/nhl network|nhl gamecenter|ice hockey/i,'hockey|nhl'],
 [/rugby/i,'rugby'],[/mlb network|baseball/i,'baseball|mlb'],
 [/darts/i,'darts'],[/snooker/i,'snooker'],
 [/table tennis/i,'table tennis'],[/badminton/i,'badminton'],
 [/athletics|track and field/i,'athletics'],[/cycling|eurosport cycling/i,'cycling'],
 [/boxing/i,'boxing|fight'],[/esports|twitch/i,'esports|counter-strike|dota|valorant'],
 [/sky sports football|sky sport calcio|dazn ligue|movistar laliga|spfl feed/i,'football|soccer']];
// Cricket Star programme proof (27 Dec 2026, India v Sri Lanka
// ask): Star Sports is a generic 24/7 channel, so the channel
// name alone never proves a cricket fixture. It maps to a match
// ONLY when an upstream EVENT row (BinTV/CDNLiveTV/Zico) assigns
// that exact Star channel to this exact fixture: cricket
// category, two distinct real teams, a start time, and a proof
// expiry (event end, else format cap). Collectors tag that as
// _programmeProof='star-cricket-event' + _programme='A vs B' +
// _proofUntil; identityOk re-checks every part, and the
// overlapping-claim gate still rejects the same Star channel
// claimed by two overlapping fixtures. No proof = no mapping,
// however playable the channel is.
const STAR_CRICKET_CHANNEL_RE=/^star sports(?: select)?(?: [123])?(?: (?:hindi|tamil|telugu|kannada|malayalam|bengali|marathi))?(?: (?:hd|fhd|uhd))?$/i;
function starCricketProofFields(channel,home,away,sportText,startTs,endsAt){
 const ch=String(channel||'').trim().replace(/\s+/g,' ');
 if(!STAR_CRICKET_CHANNEL_RE.test(ch)) return null;
 if(!home||!away||norm(home)===norm(away)) return null;
 if(!/cricket|t20|twenty20|one[- ]day|\bodi\b|test international/i.test(String(sportText||''))) return null;
 if(!startTs||typeof startTs!=='number') return null;
 const hint=String(sportText||'');
 const cap=/\btest\b/i.test(hint)?9*3600:/t20|twenty20/i.test(hint)?4.5*3600:6*3600;
 const until=(endsAt&&endsAt>startTs)?endsAt:startTs+cap;
 if(until*1000<Date.now()-30*60*1000) return null; // stale row
 return {_programme:home+' vs '+away,_programmeProof:'star-cricket-event',_proofStart:startTs,_proofUntil:until};
}
// Slug identity (29 Dec 2026 Barys/Shanghai + hou-gs on
// Oklahoma State): an event slug naming BOTH sides is proof
// only when both sides pair-match this fixture; a slug naming
// a different pair is wrong feed however playable. Dated code
// pairs (hou-ore) must code-match both teams (prefix/initials).
function slugIdentityOk(src,home,away){
 const ref=String((src&&src.ref)||'').toLowerCase();
 const vs=ref.match(/\/([a-z0-9-]+)-vs-([a-z0-9-]+?)(?:\/|\?|#|$)/)||
   (/^(?:sf|tap4)$/.test(src.kind||'')?ref.match(/^([a-z0-9-]+)-vs-([a-z0-9-]+)$/):null);
 if(vs){
  const a=vs[1].replace(/-/g,' '),b=vs[2].replace(/-/g,' ');
  return (namesMatch(a,home)&&namesMatch(b,away))||
         (namesMatch(a,away)&&namesMatch(b,home));
 }
 const code=ref.match(/\/\d{4}-\d{2}-\d{2}\/([a-z]{2,4})-([a-z]{2,4})(?:_540p|\/away|_away)?(?:\/|\?|#|$)/);
 if(code){
  const matchCode=(c,team)=>{
   const w=coreWords(team); if(!w.length) return false;
   if(w.some((x)=>x.startsWith(c)||c.startsWith(x))) return true;
   return w.map((x)=>x[0]).join('')===c;
  };
  return (matchCode(code[1],home)&&matchCode(code[2],away))||
         (matchCode(code[1],away)&&matchCode(code[2],home));
 }
 return true;
}
function identityOk(src,home,away,sport,upcoming){
 // sv184 §3d: assignment alone is proof only for an event-
 // specific ref (slug/id naming the fixture, or a unique ref
 // with no channel name). A named channel needs programme
 // proof; a generic sport channel alone is proof3/manual
 // (identityDemotable), never auto-eligible. _keepChannel
 // blanket trust is gone; peer channel copies (_peerChannel)
 // are unproven until programme/event-ref proof re-checks.
 if(src&&isLandingEmbedSource(src.kind,src.ref)) return false;
 if(!src||src._conflict) return false;
 if(src._eh&&src._ea&&home&&away&&
   !((namesMatch(src._eh,home)&&namesMatch(src._ea,away))||
     (namesMatch(src._eh,away)&&namesMatch(src._ea,home)))) return false;
 if(sportsConflict(sport,src._cardLeague||'',src._esport||'',src._eleague||'')) return false;
 if(sportsConflict(sport,'',channelNameOf(src),src._programme||'')) return false;
 if(home&&away&&!slugIdentityOk(src,home,away)) return false;
 const progPair=String(src._programme||'').match(/^(.+?)\s+vs\.?\s+(.+)$/i);
 if(progPair&&home&&away&&
   !((namesMatch(progPair[1],home)&&namesMatch(progPair[2],away))||
     (namesMatch(progPair[1],away)&&namesMatch(progPair[2],home)))) return false;
 if(upcoming) return true;
 if(src._programmeProof==='motorsport-schedule'&&
    /sky sports f1/i.test(channelNameOf(src))&&
    /motorsport|formula|\bf1\b|\bf2\b/i.test(String(sport||'')+' '+
      String(src._esport||'')+' '+String(src._eleague||'')+' '+
      String(src._cardLeague||''))) return true;
 if(src.kind==='fx1'){
   if(src._playing) return true;
   // sv191 Thunder: event-row assignment is programme proof
   // even when upstream playing flag is false/absent; a
   // channel claimed by 2 fixtures still _conflicts above.
   if(hasProgrammeProof(src,home,away,sport)) return true;
   // Peer fx1: playing flag is internal/stripped, but an
   // event-id ref the peer segment/shell-proved (proof<=2)
   // keeps identity; an unproven peer channel copy does not.
   return !!(src._peerChannel&&typeof src.proof==='number'&&src.proof<=2&&
     /\/embed\/match\//.test(String(src.ref||'')));
 }
 if(hasProgrammeProof(src,home,away,sport)) return true;
 const ch=channelNameOf(src);
 const label=ch+' '+String(src.ref||'').replace(/[-_/]+/g,' ');
 if(ch&&titleHasTeam(norm(label),home)&&titleHasTeam(norm(label),away)) return true;
 if(!isChannelFeed(src)){
   if(src._peerChannel&&ch&&!refNamesFixture(src,home,away)) return false;
   return true; // event-specific collector, pair above
 }
 if(src._peerChannel) return refNamesFixture(src,home,away);
 if(ch) return refNamesFixture(src,home,away);
 // No channel name: unique event-row assignment is the proof
 // available (shared refs are _conflict/_sharedRef gated).
 if((src.kind==='dami'||src.kind==='huri'||src.kind==='fx2'||src.kind==='tap4')&&
    !src._sharedRef) return true;
 if(src.kind==='offside'&&!src._sharedRef) return true;
 if(src.kind==='falcon'&&!src._sharedRef) return true;
 return false;
}
function identityFilter(sources,home,away,sport,upcoming){
 return sources.filter((x)=>identityOk(x,home,away,sport,upcoming));
}
// CPU caps (Dec 2026): list builds probed every live match x up
// to 12 servers all at once (100+ matches -> 1000+ concurrent
// probes/subrequests per rebuild, per colo). Bound match-level
// and probe-level concurrency, and memoise probe verdicts so a
// rebuild / peer re-probe / single-match tap inside the window
// reuses the verdict instead of re-fetching manifests/embeds.
// Coverage unchanged: every match/server is still probed and
// ranked; queued probes keep their full deadline (the 5s race
// starts only after a probe slot is acquired). Verdict TTLs are
// short (good 90s, soft/dead 30s) and identity is re-checked on
// every call before a memoised verdict is used.
async function mapLimit(items, limit, fn) {
  const out = new Array(items.length);
  let idx = 0;
  async function worker() {
    while (idx < items.length) {
      const i = idx++;
      out[i] = await fn(items[i], i);
    }
  }
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}
const PROBE_SLOT_MAX = 64;
let probeActive = 0;
const probeWaiters = [];
async function withProbeSlot(fn) {
  if (probeActive >= PROBE_SLOT_MAX)
    await new Promise((r) => probeWaiters.push(r));
  probeActive++;
  try { return await fn(); }
  finally {
    probeActive--;
    const next = probeWaiters.shift();
    if (next) next();
  }
}
const probeMemo = new Map(); // key -> {at, ttl, verdict}
function probeMemoGet(key) {
  const hit = probeMemo.get(key);
  if (hit && Date.now() - hit.at < hit.ttl) return hit.verdict;
  if (hit) probeMemo.delete(key);
  return null;
}
function probeMemoSet(key, result) {
  if (!result || result.v === undefined) return;
  if (probeMemo.size >= 2000) probeMemo.clear();
  const { s, i, ...verdict } = result;
  probeMemo.set(key, {
    at: Date.now(),
    ttl: result.v === "good" ? 90000 : 30000,
    verdict,
  });
}
// fx1 segment proof (2 Jan audit): collector playing-flag alone
// listed 502 mints as proof2. Probe only the FIRST fx1 per live
// match (mint bot-flag risk), memo 90s, one mint retry on fail.
const fx1ProbeMemo = new Map(); // ref -> {ts, good}
async function probeFx1Segment(ref) {
  const hit = fx1ProbeMemo.get(ref);
  if (hit && Date.now() - hit.ts < 90000) return hit.good;
  let good = false;
  try {
    const parts = fx1EmbedParts(ref);
    if (parts) {
      let minted = await mintFx1Manifest(parts.host, parts.fx, parts.ch);
      if (!minted) { // one retry: clear negative memo first
        fx1MintFail.delete(parts.host + "|" + parts.fx + "|" + parts.ch);
        minted = await mintFx1Manifest(parts.host, parts.fx, parts.ch);
      }
      if (minted && minted.url) {
        const referer = "https://" + (minted.host || parts.host) +
          (parts.fx ? "/embed/match/" + parts.fx + "?ch=" + parts.ch
                    : "/embed/channel/" + parts.ch);
        const headers = { "User-Agent": UA, Referer: referer };
        let r = await fetchGuarded(minted.url, { headers }, 4000, 262144);
        let body = r.ok ? await r.text() : "";
        if (body && /#EXT-X-STREAM-INF/.test(body)) {
          const variant = body.split(/\r?\n/).find((l) => l && !l.startsWith("#"));
          if (variant) {
            const vu = new URL(variant.trim(), minted.url).href;
            r = await fetchGuarded(vu, { headers }, 4000, 262144);
            body = r.ok ? await r.text() : "";
            if (body.startsWith("#EXTM3U")) {
              const segs = body.split(/\r?\n/).filter((l) => l && !l.startsWith("#"));
              if (segs.length) {
                const segUrl = new URL(segs[segs.length - 1].trim(), vu).href;
                const sr = await fetchGuarded(segUrl,
                  { headers: { ...headers, Range: "bytes=0-16383" } }, 4000, 65536);
                if (sr.ok || sr.status === 206) {
                  const buf = Buffer.from(await sr.arrayBuffer());
                  good = buf.length >= 188 &&
                    (buf[0] === 0x47 || /ftyp|moov|styp/.test(buf.toString("latin1", 0, 64)));
                }
              }
            }
          }
        } else if (body.startsWith("#EXTM3U")) {
          const segs = body.split(/\r?\n/).filter((l) => l && !l.startsWith("#"));
          if (segs.length) {
            const segUrl = new URL(segs[segs.length - 1].trim(), minted.url).href;
            const sr = await fetchGuarded(segUrl,
              { headers: { ...headers, Range: "bytes=0-16383" } }, 4000, 65536);
            if (sr.ok || sr.status === 206) {
              const buf = Buffer.from(await sr.arrayBuffer());
              good = buf.length >= 188 &&
                (buf[0] === 0x47 || /ftyp|moov|styp/.test(buf.toString("latin1", 0, 64)));
            }
          }
        }
      }
    }
  } catch (e) { good = false; }
  if (fx1ProbeMemo.size >= 300) fx1ProbeMemo.clear();
  fx1ProbeMemo.set(ref, { ts: Date.now(), good });
  return good;
}
// tvapp/footybite resolve honesty: manifest-probe before handing
// out HLS; dead (404/502 class) = honest fail + 60s negative memo.
const nativeResolveMemo = new Map(); // kind|ref -> {ts, ok}
async function nativeManifestOk(kind, ref) {
  const key = kind + "|" + ref;
  const hit = nativeResolveMemo.get(key);
  if (hit && Date.now() - hit.ts < 60000) return hit.ok;
  const api = kind === "tvapp" ? TVAPP_API : FB_API;
  const r = await probeManifestPlayable(
    api + "/stream?id=" + encodeURIComponent(ref), null).catch(() => ({ v: "soft" }));
  const ok = r.v !== "dead"; // soft = unknown egress, keep server
  if (nativeResolveMemo.size >= 300) nativeResolveMemo.clear();
  nativeResolveMemo.set(key, { ts: Date.now(), ok });
  return ok;
}
async function dropDeadEmbedUrls(sources, home, away, sport, listMode) {
  // Verified ONLY: identity-proven AND playable-proven. No soft
  // fallback (list card count must equal player buttons).
  // Collector-verified event-id kinds (tvapp/footybite ESPN-
  // checked, huri/dami event-row embeds unprobeable server-side)
  // count verified once identity passes; every other kind is
  // resolved/probed exactly as the player would play it.
  const firstFx1 = sources.findIndex((x) => x && x.kind === "fx1" && x._playing);
  const scored = await mapLimit(sources, 12, async (s, i) => {
    const memoKey = s.kind + "|" + s.ref + "|" + (s.iframe || "") +
      "|" + norm(home) + "|" + norm(away);
    const memoHit = probeMemoGet(memoKey);
    if (memoHit && identityOk(s, home, away, sport))
      return { s, i, ...memoHit };
    // Probe deadline: one hanging probe must not stall the list
    // or drop every server — timeout = soft (kept only if no
    // verified server exists, native first). Identity gate stays.
    const runProbe = async () => {
    if(!identityOk(s,home,away,sport)){
      // sv194 segment restore: a demotable named-channel
      // manifest assigned to this exact fixture row may earn
      // auto ONLY by segment proof (manifest+segment good).
      // Shell/unprobed/wrong-pair/conflict stays manual/dead.
      const ref0=String(s.ref||'').split('#')[0];
      const progOk=s._programme&&titleHasTeam(norm(s._programme),home)&&
        titleHasTeam(norm(s._programme),away);
      if(identityDemotable(s,home,away,sport)&&progOk&&!s._conflict&&
         /^https?:\/\//i.test(ref0)&&/\.(m3u8|mpd)(\?|$)/i.test(ref0)){
        const bm0=String(s.ref||'').match(/#btv=([A-Za-z0-9_-]+)/);
        let ex0=null;
        if(bm0){try{ex0=JSON.parse(Buffer.from(bm0[1],"base64url").toString("utf8"));}catch{}}
        const r0=await probeManifestPlayable(ref0,ex0);
        if(r0.v==='good') return {s,i,...r0,native:true,tier:0};
        return {s,i,v:'dead',ms:r0.ms||0,native:true,tier:3};
      }
      return {s,i,v:'dead',ms:0,native:false};
    }
    if(s.kind==='tvapp'||s.kind==='footybite'){
      const api=s.kind==='tvapp'?TVAPP_API:FB_API;
      const r=await probeManifestPlayable(api+'/stream?id='+encodeURIComponent(s.ref),null);
      return {s,i,...r,native:true,tier:r.v==='good'?0:3};
    }
    if(s.kind==='fx1'){
      // Playing flag alone is NOT proof (2 Jan: Geelong fx1
      // 502 listed proof2). First fx1 per live match gets a
      // real mint+manifest+last-segment probe (90s memo, one
      // mint retry); segment-proven = tier0 good, everything
      // else soft tier3 behind proven servers. Minting every
      // channel bot-flags egress, so siblings stay unprobed.
      if (i === firstFx1 && s._playing) {
        const t0 = Date.now();
        const good = await probeFx1Segment(String(s.ref)).catch(() => false);
        return good
          ? {s,i,v:'good',ms:Date.now()-t0,native:true,tier:0}
          : {s,i,v:'soft',ms:Date.now()-t0,native:true,tier:3};
      }
      return {s,i,v:'soft',ms:0,native:true,tier:3};
    }
    if(s.kind==='fx2'){
      const r=await probeEmbedPlayable(String(s.ref),home,away);
      return {s,i,...r,native:false,tier:3}; // fx2 shell: preroll/ads risk, never proof2
    }
    if(s.kind==='huri'||s.kind==='dami'){
      let inner=null; try{inner=new URL(String(s.ref)).searchParams.get('url');}catch(e){}
      if(inner&&/\.(m3u8|mpd)(\?|$)/i.test(inner)){
        const r=await probeManifestPlayable(inner,null);
        if(r.v==='good') return {s,i,...r,native:false,tier:0};
      }
      const r=await probeEmbedPlayable(String(s.ref),home,away);
      // Shell only + preroll risk (2 Jan Illawarra 22s preroll
      // won auto): tier3, never counts proven, rescue target.
      return {s,i,...r,native:false,tier:3};
    }
    if(s.kind==='aura'||s.kind==='offside'){
      const t=s.kind==='aura'?'aura':offsideType(String(s.ref||''));
      if(t==='aura'){
        // NOT native tier0 (29 Dec 2026 probe): the auraplay
        // manifest is referer-bound and its .image segments are
        // RIFF/WebP-wrapped TS (no TS sync anywhere) that only
        // the inner player's segment-decoder unwraps — a bare
        // mproxy URL probed "good" (CORS+size) and played
        // black. Playback is the ad-stripped inner player
        // (manifest via shim->mproxy, segments direct+decoded),
        // so probe that inner exactly as resolve serves it:
        // offside referer, auraplay source + decoder present,
        // options title not naming a different fixture.
        // Shell-good tier2, same honesty level as echo/tim;
        // failure stays soft (server kept, identity gated).
        const t0=Date.now();
        try{
          const id=s.kind==='aura'?String(s.ref).split('/').pop():new URL(String(s.ref)).pathname.split('/')[3]||'';
          if(!/^[A-Za-z0-9._-]{1,80}$/.test(id)) throw new Error('bad aura id');
          const r=await fetchGuarded(s.kind==='aura'?String(s.ref):'https://frame.embedme.cfd/offside/'+id,
            {headers:{'User-Agent':UA,Referer:s.kind==='aura'?'https://play.aurasportsplayer.cfd/':String(s.ref)}},3500,65536); // sv199
          const body=r.ok?await r.text():'';
          const title=((body.match(/"title"\s*:\s*"([^"]+)"/)||[])[1]||'');
          if(/\bvs\.?\b/i.test(title)&&home&&away){
            const words=(x)=>String(x).toLowerCase().split(/[^a-z]+/).filter((w)=>w.length>2);
            const tw=title.toLowerCase();
            if(!words(home).some((w)=>tw.includes(w))||!words(away).some((w)=>tw.includes(w)))
              return {s,i,v:'dead',ms:Date.now()-t0,native:false,tier:3};
          }
          if(r.ok&&/auraplay/.test(body)&&/segment-decoder/.test(body))
            return {s,i,v:'good',ms:Date.now()-t0,native:false,tier:3}; // offside shell prerollRisk
        }catch(e){}
        return {s,i,v:'soft',ms:Date.now()-t0,native:false,tier:3};
      }
      // Shell probe (never the stripped proxy: ppv inner still
      // contains ADEX strings the dead-page regex would kill,
      // and proxy fetches burn Azure CPU per list build).
      // echo/tim shells are 690B iframe wrappers with no player
      // keyword in the inner URL -> probeEmbedPlayable says
      // soft; a wrapper naming the expected inner host is
      // shell-good tier1, same honesty level as dami.
      const r=await probeEmbedPlayable(String(s.ref),home,away);
      if(r.v==='soft'&&(t==='echo'||t==='tim')){
        try{
          const body=await fetchText(String(s.ref),3500,65536);
          const inner=(body.match(/<iframe[^>]+src=["']([^"']+)["']/i)||[])[1]||'';
          const ih=new URL(inner).hostname.toLowerCase();
          if(ih==='hls.st'||/^[a-z0-9-]+\.ddns\.net$/.test(ih))
            return {s,i,v:'good',ms:r.ms,native:false,tier:3}; // offside shell prerollRisk
        }catch(e){}
      }
      return {s,i,...r,native:false,tier:3};
    }
    if(s.kind==='tap4'){
      // Resolve mints HLS/embed from the event API; a 403/null
      // from this egress is unknown, not dead (browser/Azure
      // may answer) — soft tier3, identity-gated, race decides.
      const t0=Date.now();
      const resolved=await Promise.race([
        resolveSourceCached(s.kind,s.ref,s.iframe).catch(()=>null),
        new Promise((res)=>setTimeout(()=>res(null),4000))]);
      const u=resolved&&String(resolved.url||'');
      if(u&&/\.m3u8(\?|$)/i.test(u)){
        const r=await probeManifestPlayable(u,null);
        return {s,i,...r,native:true,tier:r.v==='good'?0:3};
      }
      if(u&&/^https?:\/\//i.test(u)){
        const r=await probeEmbedPlayable(u,home,away);
        return {s,i,...r,native:false,tier:3};
      }
      return {s,i,v:'soft',ms:Date.now()-t0,native:false,tier:3};
    }
    if(s.kind==='reed'&&isReedAlphaRef(s.ref)){
      // Direct route: the resolver already probed manifest +
      // ClearKey decrypt before returning dash, so a dash here
      // is tier0 native proof (no second manifest probe). An
      // embed fallback keeps the server and gets the same
      // shell probe every reed embed had before.
      const t0=Date.now();
      const resolved=await resolveReedAlpha(String(s.ref)).catch(()=>null);
      if(resolved&&resolved.kind==='dash')
        return {s,i,v:'good',ms:Date.now()-t0,native:true,tier:0};
      const r=await probeEmbedPlayable(String(s.ref),home,away);
      return {s,i,...r,native:false,tier:r.v==='good'?2:3};
    }
    const ref = String(s.ref || "").split("#")[0];
    let extras = null;
    const bm = String(s.ref || "").match(/#btv=([A-Za-z0-9_-]+)/);
    if (bm) { try { extras = JSON.parse(Buffer.from(bm[1], "base64url").toString("utf8")); } catch {} }
    let r = { v: "dead", ms: 9999 };
    let tier = 2;
    let embedShell = false;
    let resolvedManifest = false;
    if (/^https?:\/\//i.test(ref) && /\.(m3u8|mpd)(\?|$)/i.test(ref)) { r = await probeManifestPlayable(ref, extras); tier = r.v==='good'?0:3; }
    else if (/^https?:\/\//i.test(ref) && ['iframe','ppv','reed','falcon'].includes(s.kind)) { embedShell = true; r = await probeEmbedPlayable(ref, home, away); tier = (r.v==='good' && !PREROLL_KINDS.has(s.kind))?2:3; }
    else {
      // Resolve-then-probe (sf/pit/s4u/taifood/cdnlivetv/zico/
      // livetv/bintv-nonmanifest): same route as click-time.
      const resolved=await Promise.race([
        resolveSourceCached(s.kind,s.ref,s.iframe).catch(()=>null),
        new Promise((res)=>setTimeout(()=>res(null),4000))]);
      // pit resolves {kind:'pit',watchId,iframe} (browser mints
      // the token): probing resolved.url only read every pit
      // server dead on Azure. Probe the iframe shell (tier2).
      const u=resolved&&String(resolved.url||resolved.iframe||'');
      if(u&&/\.(m3u8|mpd)(\?|$)/i.test(u)) { resolvedManifest = true; r=await probeManifestPlayable(u,extras); tier=r.v==='good'?0:3; }
      else if(u&&/^https?:\/\//i.test(u)) { embedShell = true; r=await probeEmbedPlayable(u,home,away); tier=(r.v==='good' && !PREROLL_KINDS.has(s.kind))?2:3; }
      // cdnlivetv playlist 453/provider-cap is a proven dead
      // live verdict, not soft programme proof (30 Dec audit).
      else if(s.kind==='cdnlivetv'&&
        (await cdnlivetvPlayable(s.ref).catch(()=>true))===false)
        r={v:'dead',ms:9999};
      // Programme-proven CDNLiveTV (S4U proof + CDN event row,
      // _programme names both teams): a mint failure here is
      // egress-dependent (Worker mint 502s, Azure mint answers,
      // 27 Dec India v Sri Lanka) — unknown, not dead. Keep as
      // soft; dropCappedCdnlivetvOnly still removes a proven
      // provider-capped only-source channel, and click-time
      // resolve peer-falls-back to the other egress.
      else if(s.kind==='cdnlivetv'&&s._programme&&
        titleHasTeam(norm(s._programme),home)&&
        titleHasTeam(norm(s._programme),away))
        r={v:'soft',ms:9999};
    }
    if(tier===2 && !embedShell) tier=3; // unprobed/unresolved is never proof1/2 (2 Jan audit)
    const native = resolvedManifest || /\.(m3u8|mpd)(\?|$)/i.test(ref) || ["hls", "dash", "tvapp", "footybite"].includes(s.kind);
    return { s, i, ...r, native, tier };
    };
    const nativeGuess = /\.(m3u8|mpd)(\?|$)/i.test(String(s.ref||"")) || ["hls","dash","bintv","tvapp","footybite","taifood","cdnlivetv","livetv"].includes(s.kind);
    // sv184 §5 probe budget: Worker list probes live S1 only
    // (18 probes = 18 live S1s, not first-come S1..S12 of the
    // first cards); Azure probes live S1-S3. Memoised verdicts
    // above are free at any index; over-budget servers stay
    // soft proof3/unresolved behind proven ones, never removed.
    const probeMaxIndex = IS_WORKER ? (listMode ? 0 : Infinity)
      : (listMode ? 2 : Infinity);
    if (i > probeMaxIndex && identityOk(s, home, away, sport))
      return {s,i,v:'soft',ms:0,native:nativeGuess,tier:3};
    // Probe cap (Worker): unmemoised probes per build are capped;
    // over-cap servers stay soft (kept behind verified, identity
    // gated, race decides) instead of burning quota pre-cache.put.
    if (!spendProbe())
      return {s,i,v:'soft',ms:0,native:nativeGuess,tier:3}; // cap exhausted: never proof1
    // Deadline starts AFTER a probe slot is acquired (queued
    // probes previously timed out soft at 7.5s before running).
    // Late verdict still memoises for the next build/serve.
    let lateProbe = null;
    const raced = await withProbeSlot(() => withOptionalSub(() => {
      lateProbe = runProbe();
      return Promise.race([lateProbe,
        new Promise((res)=>setTimeout(()=>res({s,i,v:'soft',ms:7500,native:nativeGuess,tier:3}),7500))]); // timeout: never proof1
    }));
    if (raced.ms !== 7500 || raced.v !== "soft") probeMemoSet(memoKey, raced);
    else if (lateProbe) lateProbe.then((r) => probeMemoSet(memoKey, r)).catch(() => {});
    return raced;
  });
  // Tiered order (27 Dec black Server 1): manifest+segment
  // proven > embed-shell proven > soft; then native, kind
  // rank, slow-good demoted, probe ms. Static rank alone put
  // shell-black embeds ahead of proven direct servers.
  const byRank=(a,b)=>((a.tier??3)-(b.tier??3))||(b.native-a.native)||
    (rankKey(a.s)-rankKey(b.s))||(((a.ms>2500)?1:0)-((b.ms>2500)?1:0))||
    (a.ms-b.ms)||String(a.s.kind).localeCompare(String(b.s.kind))||
    String(a.s.ref).localeCompare(String(b.s.ref))||(a.i-b.i);
  const good=scored.filter((x)=>x.v==='good').sort(byRank);
  // Soft = identity-proven but playback unproven server-side
  // (probe timeout / shell loads, stream may still black in
  // browser). Keep them as fallback servers BEHIND verified
  // ones instead of dropping to a single Server 1: 27 Dec
  // Virtus Entella HD probed good, played black, and every
  // SD/other-kind fallback had been pruned, so auto race and
  // manual taps had nowhere to fail over to. Race is parallel
  // earliest-picture, so a soft fallback only wins by playing.
  // Dead (ADEX/verify/refused/wrong identity) never falls back;
  // unverified generic channel = wrong-match risk, excluded
  // except dami/huri whose event-row identity already passed.
  // Prefer a different kind/quality first so the fallback is
  // not a near-duplicate of the black server.
  const soft=scored.filter((x)=>x.v==='soft'&&identityOk(x.s,home,away,sport)&&(!isChannelFeed(x.s)||x.s.kind==='dami'||x.s.kind==='huri'||(x.s.kind==='offside'&&!x.s._sharedRef)||(x.s.kind==='falcon'&&!x.s._sharedRef)||x.s.kind==='tap4'||x.s.kind==='fx1'||x.s.kind==='fx2'||(x.s._programme&&titleHasTeam(norm(x.s._programme),home)&&titleHasTeam(norm(x.s._programme),away))||
    (x.s.kind==='cdnlivetv'&&x.s._programme&&titleHasTeam(norm(x.s._programme),home)&&titleHasTeam(norm(x.s._programme),away)))).sort(byRank);
  // sv184 §3d demotion: identity-unproven channel/conflict
  // copies are manual-only proof3/channel, kept only when no
  // identity-proven server exists; with a proven server they
  // are omitted from the 6 (never auto, server not deleted
  // from the catalogue/other fixtures).
  const demoted = scored.filter((x) => x.v === 'dead' &&
    identityDemotable(x.s, home, away, sport)).sort(byRank);
  const finishProof = (list) => list.map((x) => {
    const o = annotateProof(x.s, x.tier ?? 3, x.native);
    if (o.proof >= 3) o.unresolved = true; // §5 honest resolvability
    // sv202 listed-live-must-play audit: soft/unprobed dead-prone
    // kinds (footybite 19/19 dead, tap4 12/12 unavailable,
    // cdnlivetv 8/8 502) are manual-only, never auto/ad-loop.
    // Card with only such servers hides via listed-live gate;
    // server kept for manual tap if upstream revives.
    if (x.v !== 'good' && !o.segmentProven &&
        ['footybite','tap4','cdnlivetv'].includes(o.kind)) {
      o.channel = true; o.manualOnly = true; o.auto = false;
      delete o.programmeProven;
    }
    // sv194: exact-auto (segment/event-ref/schedule) must not
    // carry a stale peer/channel demotion into the card label.
    if (identityProof(o, home, away) && !(x.v !== 'good' && ['footybite','tap4','cdnlivetv'].includes(o.kind))) { // sv207 identity, not segment
      o.exact = true; o.programmeProven = true; // sv204 direct exact auto priority
      delete o.channel; delete o.manualOnly; delete o.auto;
      if (o.segmentProven) delete o.unresolved;
    }
    return o;
  });
  if (good.length) {
    // Diversity-first across good+soft: max 2/kind first pass,
    // then fill by rank (verified good still ahead of soft in
    // the final byRank sort below).
    const kinds=new Set(good.map((x)=>x.s.kind+'|'+(x.s.quality||'')));
    const diverse=soft.filter((x)=>!kinds.has(x.s.kind+'|'+(x.s.quality||'')));
    const rest=soft.filter((x)=>kinds.has(x.s.kind+'|'+(x.s.quality||'')));
    const out=diverseCap([...good,...diverse,...rest],6,2);
    // Verified-good servers first (then rank): a soft,
    // playback-unproven embed must never sit as Server 1 ahead
    // of a proven player just because its kind ranks higher
    // (27 Dec homepage Server 1). Soft fallbacks still race in
    // parallel behind the verified servers.
    return finishProof(out.sort(byRank));
  }
  if (soft.length)
    return finishProof(diverseCap(soft,6,2));
  // Nothing identity-proven: demoted channel copies remain as
  // manual last servers (proof3, channel:true) rather than a
  // black/empty card or a wrong-match auto winner.
  if (demoted.length)
    return diverseCap(demoted,6,2).map((x) => ({
      ...annotateProof(x.s, 3, false), channel: true, manualOnly: true, auto: false, programmeProven: false, unresolved: true }));
  return [];
}
async function probeEmbedHosts(listMode) {
  // Worker list: 31 host probes alone nearly eat the quota and
  // starve legs/cache.put. Serve memoised verdicts only (single-
  // match/resolve traffic still refreshes the memo, capped by
  // the optional-spend reserve); dead-host dropping unchanged
  // whenever a verdict is known.
  if (IS_WORKER && listMode) {
    const dead0 = new Set();
    for (const h of EMBED_HOSTS)
      if (hostHealth[h] && hostHealth[h].dead) dead0.add(h);
    return dead0.size >= Math.ceil(EMBED_HOSTS.length * 0.8)
      ? new Set() : dead0;
  }
  const now = Date.now();
  const stale = EMBED_HOSTS.filter(
    (h) => !hostHealth[h] || now - hostHealth[h].at > HOST_HEALTH_TTL_MS
  );
  if (stale.length) {
    const toProbe = IS_WORKER ? stale.slice(0, 8) : stale;
    const found = await withOptionalSub(() => Promise.all(
      toProbe.map(async (h) => [h, await probeOneHost(h).catch(() => false)])
    ));
    for (const [h, dead] of found) hostHealth[h] = { dead, at: Date.now() };
  }
  const dead = new Set();
  for (const h of EMBED_HOSTS) {
    if (hostHealth[h] && hostHealth[h].dead) dead.add(h);
  }
  if (dead.size >= Math.ceil(EMBED_HOSTS.length * 0.8)) return new Set();
  return dead;
}
// The host that serves one source entry: its embed URL when the
// ref (or the iframe fallback) is a URL, else a kind map for
// non-URL refs (program ids, stream keys, channel names).
// Returns null for kinds with no embed host (tvapp/footybite —
// never dropped by this guard) and for hosts outside the probe
// list (bintv/livetv — their own fetches are the probe).
function entryHost(src) {
  if (!src) return null;
  for (const u of [src.ref, src.iframe]) {
    if (typeof u === "string" && /^https?:\/\//i.test(u)) {
      try {
        return new URL(u).hostname.toLowerCase();
      } catch (e) {}
    }
  }
  const KIND_HOST = {
    sf: "strmfree.st",
    pit: "embdlol.st",
    zico: "bp.zicotv.cc",
    cdnlivetv: "cdnlivetv.tv",
  };
  return KIND_HOST[src.kind] || null;
}
function dropDeadHosts(sources, deadHosts) {
  if (!deadHosts || !deadHosts.size) return sources;
  return sources.filter((s) => {
    const h = entryHost(s);
    return !h || !deadHosts.has(h);
  });
}
// Resolver fast path: only the memo is consulted, never a fresh
// probe — a resolve must not pay for a probe round-trip. A cold
// memo means "unknown": the resolve proceeds as today and the
// player's own iframe probe is the backstop.
function resolveHostDead(kind, ref, iframeUrl) {
  const h = entryHost({ kind, ref, iframe: iframeUrl });
  return (
    !!h &&
    !!hostHealth[h] &&
    !!hostHealth[h].dead &&
    Date.now() - hostHealth[h].at <= HOST_HEALTH_TTL_MS
  );
}
const PIT_WATCH_API = "https://api.embdlol.st/watch";

// --- Footybite staleness guard (ESPN cross-check) -------------------
// Footybite's own homepage goes stale: it keeps yesterday's
// finished matches labelled "LIVE" (verified 29 Nov 2026: Inter
// vs Genoa, PSG vs Lorient and Real Madrid vs Alaves all finished
// on 28 Nov, yet the homepage still listed them as LIVE a day
// later), and its feeds are rolling channels, not per-match
// streams (id 922's feed now serves Moto3 — the channel moved on
// after the match). The minter re-fetches the homepage every 60s,
// so the freeze is upstream, not our cache — the aggregator must
// not trust a Footybite entry that carries no kickoff time. A
// dateless Footybite entry is only listed as live when ESPN's
// scoreboard confirms the fixture is actually in progress right
// now; a full-time fixture is dropped, a scheduled one becomes
// upcoming with ESPN's kickoff, and a fixture ESPN cannot find
// on yesterday/today/tomorrow is dropped too (no evidence it is
// live). When ESPN itself cannot be reached, the entry is kept
// (fail-open) so an ESPN outage never empties the list.
const ESPN_API = "https://site.api.espn.com/apis/site/v2/sports";
// Footybite league name (from the raw title) -> ESPN league slug.
// Every slug below was verified live 29 Nov 2026 (200 + events).
// Coppa Italia / Copa del Rey have no working slug (400) and stay
// unverified (fail-open).
const FB_LEAGUE_TO_ESPN = {
  "premier league": "eng.1",
  "la liga": "esp.1",
  "serie a": "ita.1",
  "bundesliga": "ger.1",
  "ligue 1": "fra.1",
  "primeira liga": "por.1",
  "eredivisie": "ned.1",
  "serie b": "ita.2",
  "segunda division": "esp.2",
  "segunda división": "esp.2",
  "champions league": "uefa.champions",
  "europa league": "uefa.europa",
  "fa cup": "eng.fa",
  "liga mx": "mex.1",
  "brasileiro": "bra.1",
  "scottish premiership": "sco.1",
  "super league": "sui.1",
  "pro league": "bel.1",
};
// Leagues whose ESPN slug is a guess (ambiguous name): only a
// positive full-time result drops the entry; absence alone does
// not, because the fixture may sit under a different slug.
const FB_ESPN_GUESSY = { "sui.1": true, "bel.1": true };

// Short team-name aliases, same idea as onexbet.js SEARCH_ALIASES:
// "barca" must match "barcelona", "man utd" must match
// "manchester united". Only the common ones — matching is
// substring-based anyway, so this is a safety net.
const ALIASES = {
  barca: "barcelona",
  blaugrana: "barcelona",
  madrid: "real madrid",
  real: "real madrid",
  atleti: "atletico madrid",
  atletico: "atletico madrid",
  "man utd": "manchester united",
  "man united": "manchester united",
  "man city": "manchester city",
  city: "manchester city",
  spurs: "tottenham",
  "tottenham hotspur": "tottenham",
  juve: "juventus",
  rossoneri: "milan",
  "ac milan": "milan",
  bayern: "bayern munich",
  dortmund: "borussia dortmund",
  bvb: "borussia dortmund",
  psg: "paris saint-germain",
  paris: "paris saint-germain",
  psv: "psv eindhoven",
  sporting: "sporting cp",
};

function cors(res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "*");
}

function json(res, status, obj) {
  cors(res);
  res.setHeader(
    "Cache-Control",
    // Short CDN window (6 Dec 2026 stale-flip fix): s-maxage=30 +
    // SWR=60 let different edges serve snapshots up to ~90s apart,
    // so the live list alternated 5<->11 and finished matches
    // reappeared. 10s fresh + 20s SWR, and the payload carries
    // snapshotAt/ageSec so the client can drop an older snapshot.
    status>=400?"no-store":"public, max-age=0, s-maxage=10, stale-while-revalidate=20"
  );
  const body = JSON.stringify(obj);
  if (status === 200 && obj && obj.snapshotAt) {
    const etag = '"' + obj.snapshotAt + "-" + (obj.dataAt || "") + "-" +
      (obj.offset || 0) + "-" + (obj.limit || 0) + "-" + body.length + '"';
    res.setHeader("ETag", etag);
  }
  res.statusCode = status;
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.end(body);
}

// Resolved links are signed/time-limited: no-store downstream
// (brief server-side dedupe only, see resolveSourceCached).
function jsonNoStore(res, status, obj) {
  cors(res);
  res.setHeader("Cache-Control", "no-store");
  res.statusCode = status;
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.end(JSON.stringify(obj));
}

// Lowercase, strip accents, keep letters+digits only.
// CPU: norm/expandAliases run inside O(matches^2) merge loops
// and per-serve revalidation. Memoise both (bounded), and
// precompute the multi-word alias table once instead of
// rebuilding + sorting it on every expandAliases call.
const normMemo = new Map();
function norm(s) {
  const key = String(s || "");
  const hit = normMemo.get(key);
  if (hit !== undefined) return hit;
  const out = normRaw(key);
  if (normMemo.size >= 5000) normMemo.clear();
  normMemo.set(key, out);
  return out;
}
function normRaw(s) {
  return String(s || "")
    .replace(/[øØ]/g, "o").replace(/[æÆ]/g, "ae").replace(/[œŒ]/g, "oe")
    .replace(/[ðÐđĐ]/g, "d").replace(/[þÞ]/g, "th").replace(/[łŁ]/g, "l")
    .replace(/ß/g, "ss")
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]/g, "");
}

const ALIAS_MULTI = Object.keys(ALIASES)
  .filter((k) => k.includes(" "))
  .map((k) => [k.split(" "), ALIASES[k]])
  .sort((a, b) => b[0].length - a[0].length);
const aliasMemo = new Map();
function expandAliases(text) {
  const key = String(text || "");
  const hit = aliasMemo.get(key);
  if (hit !== undefined) return hit;
  const out = expandAliasesRaw(key);
  if (aliasMemo.size >= 5000) aliasMemo.clear();
  aliasMemo.set(key, out);
  return out;
}
function expandAliasesRaw(text) {
  const words = String(text || "")
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean);
  const out = [];
  let i = 0;
  const multi = ALIAS_MULTI;
  while (i < words.length) {
    let done = false;
    for (const [phrase, repl] of multi) {
      if (words.slice(i, i + phrase.length).join(" ") === phrase.join(" ")) {
        out.push(...repl.split(" "));
        i += phrase.length;
        done = true;
        break;
      }
    }
    if (done) continue;
    const w = words[i];
    out.push(...(ALIASES[w] ? ALIASES[w].split(" ") : [w]));
    i += 1;
  }
  return out.join(" ");
}

// Does `title` carry both teams? Each team matches when its
// normalized name is a substring of the title, or when every word
// of the team name appears in the title (covers "Deportivo La
// Coruna" vs "Deportivo" and "Internazionale Milano" vs "Inter").
function titleHasTeam(titleNorm, team) {
  const t = norm(team);
  if (!t) return false;
  if (titleNorm.includes(t)) return true;
  const words = String(team || "")
    .toLowerCase()
    .replace(/[^a-z0-9 ]/g, " ")
    .split(/\s+/)
    .filter((w) => w.length > 2);
  if (!words.length) return false;
  return words.every((w) => titleNorm.includes(norm(w)));
}

function titleMatches(title, home, away) {
  const tn = norm(title);
  if (!tn) return false;
  // Variant-aware pair match first: "Stade Rennais vs Brest"
  // must verify a "rennes vs brest" query (demonym alias), and
  // "Sale Sharks vs Exeter Chiefs" a "sal vs exe" query
  // (3-letter codes) — substring checks miss both.
  const parts = splitVs(title);
  if (parts && ((namesMatch(parts.home, home) && namesMatch(parts.away, away)) ||
      (namesMatch(parts.home, away) && namesMatch(parts.away, home)))) return true;
  return titleHasTeam(tn, home) && titleHasTeam(tn, away);
}

// Split "Home vs Away" / "Home - Away" / "Home – Away" titles.
// "vs" is tried first — a dash can also be a league separator
// ("Copa Libertadores final – Palmeiras vs Estudiantes"), so a
// dash split must never run before the "vs" split.
// Returns {home, away} or null.
function splitVs(title) {
  if (!title) return null;
  const clean = String(title)
    .replace(/^(LIVE\s+|live\s+)/i, "")
    .replace(/\s+Watch$/i, "")
    .trim();
  let m = clean.match(/^(.+?)\s+vs\.?\s+(.+)$/i);
  if (!m) m = clean.match(/^(.+?)\s+(?:–|—|-)\s+(.+)$/);
  if (!m) return null;
  const home = m[1].trim();
  const away = m[2].trim();
  if (!home || !away || home.length > 60 || away.length > 60) return null;
  return { home, away };
}

// "X at Y" fixtures (30 Dec audit: ppv dropped 7, pit 12 such
// rows). US convention X at Y = away X at home Y, so home=Y,
// away=X; list/single merge already handles either orientation,
// so a reversed twin from another leg still lands on one card.
// Collector-scoped (ppv/pit only), NOT inside splitVs: session
// titles elsewhere ("Race at Yas Marina", "Day 3 at Lords")
// must never become fixtures. Session/venue words reject here too.
function splitAtFixture(title) {
  const clean = String(title || "")
    .replace(/^(LIVE\s+|live\s+)/i, "")
    .replace(/\s+Watch$/i, "")
    .trim();
  const m = clean.match(/^(.+?)\s+at\s+(.+)$/i);
  if (!m) return null;
  const away = m[1].trim().replace(/^[^:]{1,24}:\s*/, "");
  const home = m[2].trim();
  if (!home || !away || home.length > 60 || away.length > 60) return null;
  if (/\b(race|qualifying|practice|grand prix|session|day \d|round \d|championship|tournament)\b/i.test(home + " " + away))
    return null;
  if (norm(home) === norm(away)) return null;
  return { home, away };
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
// Logo/poster passthrough (1 Jan 2027 audit): card pictures were
// blank because collectors dropped upstream poster/badge URLs.
// https + public host only; anything else is dropped, never
// rewritten. Returns "" when unusable so merge can fill later.
function httpsImg(v) {
  const t = String(v || "").trim();
  if (!t || t.length > 2048) return "";
  return parsePublicUrl(t, true) ? t : "";
}
function entryLogos(poster, homeLogo, awayLogo) {
  const out = {};
  const po = httpsImg(poster), hl = httpsImg(homeLogo), al = httpsImg(awayLogo);
  if (po) out.poster = po;
  if (hl) out.homeLogo = hl;
  if (al) out.awayLogo = al;
  return out;
}
// Fill missing card pictures from another copy of the fixture;
// reversed copies swap home/away logos. First non-empty wins.
function fillLogos(dst, src, reversed) {
  if (!dst || !src) return dst;
  if (!dst.poster && src.poster) dst.poster = httpsImg(src.poster) || undefined;
  const hl = reversed ? src.awayLogo : src.homeLogo;
  const al = reversed ? src.homeLogo : src.awayLogo;
  if (!dst.homeLogo && hl) dst.homeLogo = httpsImg(hl) || undefined;
  if (!dst.awayLogo && al) dst.awayLogo = httpsImg(al) || undefined;
  if (!dst.poster) delete dst.poster;
  if (!dst.homeLogo) delete dst.homeLogo;
  if (!dst.awayLogo) delete dst.awayLogo;
  return dst;
}

// --- Live honesty/taxonomy helpers (2 Jan 2027 audit) ---
// Embed shells can carry a preroll/ad before the match picture:
// shell-good is never segment proof and must never win/lock auto
// ahead of a segment-proven server. Generic labels unchanged.
const PREROLL_KINDS = new Set(["aura","dami","huri","falcon","tap4","sf","fx2","offside","footybite","fx1","ppv","reed","pit","bintv","livetv","cdnlivetv","iframe"]); // sv189: Sydney FC footybite shell carried in-stream ad, was not flagged
function annotateProof(src, tier, native) {
  const proof = typeof tier === "number" ? tier : 3;
  const out = { ...src, proof, native: !!native };
  if (proof === 0) out.segmentProven = true;
  if (PREROLL_KINDS.has(out.kind) && proof >= 2) out.prerollRisk = true;
  // sv184 §3: ck = hash of the channel conflict key (never the
  // channel name) so serve-time/peer conflict re-checks can run
  // on the public payload after internal fields are stripped.
  const ck = ckFor(src);
  if (ck) out.ck = ck;
  if (src && src.channel) { out.channel = true; out.manualOnly = true; out.auto = false;
    delete out.programmeProven; } // sv197 demoted copy must not resurrect auto on site
  return out;
}
function numOrNull(v) {
  if (v == null || v === "") return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}
// Score/clock only when upstream carries it; absent = omit,
// never fake 0-0. scoreAt lets the site tick from minute.
function scoreFrom(o, reversed) {
  if (!o || typeof o !== "object") return null;
  let h = numOrNull(o.home_score ?? o.homeScore ?? o.score_home ?? o.home_goals);
  let a = numOrNull(o.away_score ?? o.awayScore ?? o.score_away ?? o.away_goals);
  if ((h == null || a == null) && typeof o.score === "string") {
    const m = o.score.match(/(\d+)\s*[-:]\s*(\d+)/);
    if (m) { h = +m[1]; a = +m[2]; }
  }
  if (h == null || a == null || h < 0 || a < 0 || h > 999 || a > 999) return null;
  if (reversed) { const t = h; h = a; a = t; }
  const out = { scoreHome: h, scoreAway: a, scoreAt: Math.floor(Date.now() / 1000) };
  let minute = numOrNull(o.minute ?? o.match_minute ?? o.elapsed);
  if (minute == null && typeof o.minute === "string") {
    const mm = o.minute.match(/(\d+)\s*(?:\+\s*(\d+))?/);
    if (mm) minute = +mm[1] + (+(mm[2] || 0));
  }
  if (minute != null && minute >= 0 && minute <= 300) out.minute = Math.floor(minute);
  const period = String(o.period || o.match_period ||
    (/^(1H|2H|HT|FT|P1|P2|P3|Q1|Q2|Q3|Q4|BT|LIVE)$/i.test(String(o.status || ""))
      ? o.status : "")).trim().slice(0, 40);
  if (period) out.period = period;
  return out;
}
function fillScore(dst, src, reversed) {
  if (!dst || !src || dst.scoreHome != null) return dst;
  const sc = src.scoreHome != null ? scoreFrom(src, reversed) : null;
  if (sc) Object.assign(dst, sc);
  return dst;
}
const COMPETITION_MAP = [
  [/^(england\s*[-:]\s*|english\s+)?premier league( streams)?$/i, "Premier League", "football"],
  [/^(spanish\s+)?la ?liga( ea sports| santander)?( streams)?$/i, "La Liga", "football"],
  [/^(spanish\s+)?la ?liga 2( streams)?$/i, "LaLiga 2", "football"],
  [/^bundesliga( streams)?$/i, "Bundesliga", "football"],
  [/^2\.\s*bundesliga( streams)?$/i, "2. Bundesliga", "football"],
  [/^(italian\s+)?serie a( streams)?$/i, "Serie A", "football"],
  [/^(italian\s+)?serie b( streams)?$/i, "Serie B", "football"],
  [/^(france\s*[-:]\s*)?ligue 1( streams)?$/i, "Ligue 1", "football"],
  [/^(france\s*[-:]\s*)?ligue 2( streams)?$/i, "Ligue 2", "football"],
  [/^(uefa\s+)?champions league( streams)?$|^ucl$/i, "UEFA Champions League", "football"],
  [/^(uefa\s+)?europa league( streams)?$|^uel$/i, "UEFA Europa League", "football"],
  [/^(uefa\s+)?conference league( streams)?$/i, "UEFA Conference League", "football"],
  [/^fa cup( streams)?$/i, "FA Cup", "football"],
  [/^nba( streams)?$/i, "NBA", "basketball"],
  [/^wnba( streams)?$/i, "WNBA", "basketball"],
  [/^nhl( streams)?$/i, "NHL", "hockey"],
  [/^nfl( streams)?$/i, "NFL", "american-football"],
  [/^mlb( streams)?$/i, "MLB", "baseball"],
  [/^(indian premier league|ipl)( streams)?$/i, "IPL", "cricket", "T20"],
  [/^(nepal premier league|npl)( streams)?$/i, "NPL", "cricket", "T20"],
  [/^(australian\s+)?big bash league( streams)?$|^bbl$/i, "Big Bash League", "cricket", "T20"],
  [/^german bbl( streams)?$/i, "German BBL", "basketball"],
  [/^(psl|pakistan super league)( streams)?$/i, "PSL", "cricket", "T20"],
  [/^(bpl|bangladesh premier league)( streams)?$/i, "BPL", "cricket", "T20"],
  [/^(cpl|caribbean premier league)( streams)?$/i, "CPL", "cricket", "T20"],
  [/^(sa20)( streams)?$/i, "SA20", "cricket", "T20"],
  [/^(ilt20|international league t20)( streams)?$/i, "ILT20", "cricket", "T20"],
  [/^(volleyball nations league|vnl)( streams)?$/i, "Volleyball Nations League", "volleyball"],
  [/^(fivb\s+)?volleyball.*(world championship|world cup)/i, "Volleyball World Championship", "volleyball"],
  [/^formula 1( streams)?$|^f1$/i, "Formula 1", "motorsport"],
  [/^formula 2( streams)?$|^f2$/i, "Formula 2", "motorsport"],
  [/^motogp( streams)?$/i, "MotoGP", "motorsport"],
];
function competitionInfo(league, sport, home, away) {
  let raw = decodeEntities(String(league || "")).trim()
    .replace(/\s+streams$/i, "").trim();
  const sportRaw = String(sport || "").trim();
  // League-like sport field (Ligue 2 as sport) is competition.
  if (!raw && /ligue|premier|bundesliga|serie|la ?liga|champions league/i.test(sportRaw))
    raw = sportRaw.replace(/\s+streams$/i, "").trim();
  let format = "";
  const text = (raw + " " + sportRaw + " " + (home || "") + " " + (away || "")).toLowerCase();
  if (/\btest\b|test championship|world test/.test(text) && /cricket|test/.test(text)) format = "Test";
  else if (/\bodi\b|one day international/.test(text)) format = "ODI";
  else if (/\bt20i?\b|twenty20/.test(text)) format = "T20";
  let session = "";
  if (/formula|\bf1\b|grand prix/.test(text)) {
    const sm = text.match(/\b(practice\s*\d?|qualifying|sprint|race)\b/);
    if (sm) session = sm[1].replace(/\s+/g, " ").replace(/^\w/, (c) => c.toUpperCase());
  }
  for (const [re, name, fam, fmt] of COMPETITION_MAP) {
    // BBL collision: bare BBL is cricket only with cricket
    // context; German BBL handled by its own row above it in
    // practice because raw carries the German prefix.
    if (name === "Big Bash League" && /^bbl$/i.test(raw) &&
        /basket|german/i.test(text)) continue;
    if (re.test(raw)) return { competition: name, sport: fam, format: fmt || format, session };
  }
  if (!raw) {
    if (/formula|\bf1\b|grand prix/.test(text))
      return { competition: "Formula 1", sport: "motorsport", format: session, session };
    if (format && /cricket/.test(text))
      return { competition: format === "Test" ? "Test Cricket" : format + " Cricket",
        sport: "cricket", format, session };
    return { competition: "", sport: "", format, session };
  }
  // Country-prefix strip for unmapped leagues, keep distinct
  // tiers (LaLiga 2 never collapses into La Liga above).
  const cleaned = raw.replace(/^(england|france|germany|italy|spain|netherlands|portugal|scotland|turkey)\s*[-:]\s*/i, "").trim();
  return { competition: cleaned, sport: "", format, session };
}
function taxonomyScore(league, sport) {
  const info = competitionInfo(league, sport);
  if (!info.competition) return 0;
  let score = 10 + Math.min(info.competition.length, 30) / 10;
  if (/streams$/i.test(String(league || ""))) score -= 5; // fake long beats clean no more
  if (/^(england|france)\s*[-:]/i.test(String(league || ""))) score -= 2;
  return score;
}
const BIG_COMPETITIONS = {
  "UEFA Champions League": 100, "Premier League": 95, "La Liga": 92,
  "Bundesliga": 88, "Serie A": 88, "Ligue 1": 85,
  "UEFA Europa League": 80, "IPL": 95, "NPL": 90,
  "Big Bash League": 82, "Formula 1": 95, "NBA": 85, "NFL": 85,
  "Volleyball Nations League": 85, "Test Cricket": 88,
};
function decorateMatch(m) {
  if (!m || typeof m !== "object") return m;
  const info = competitionInfo(m.league, m.sport, m.home, m.away);
  if (info.competition) m.competition = info.competition;
  const fmt = info.session || info.format;
  if (fmt) m.format = fmt;
  if (info.session) m.session = info.session;
  const fam = info.sport || sportFamily(m.sport, m.league) ||
    (/combat|mma|boxing/i.test(String(m.sport || "")) ? "fighting" : "");
  if (fam) m.sport = fam;
  else if (/^(other|others|unknown|sports?)$/i.test(String(m.sport || ""))) m.sport = "";
  else if (m.sport) m.sport = normalizeSportLabel(m.sport, m.league) || m.sport;
  if (!m.startTs) m.startUnknown = true; else delete m.startUnknown;
  let big = BIG_COMPETITIONS[m.competition] || 0;
  if (!big && /world cup|championship final|grand slam/i.test(m.competition || "")) big = 80;
  if (m.status === "live") big += 25;
  big += Math.min((m.sources || []).length, 6) * 2;
  const pop = numOrNull(m._popular);
  if (pop != null && pop > 0) big += Math.min(20, Math.log10(pop + 1) * 5);
  m.bigScore = Math.round(big);
  delete m._popular;
  return m;
}
function medianStart(rows) {
  // rows: [{ts, tag}] — prefer dated legs over falcon/footybite
  // dateless-clock legs; median, never first-leg or min.
  const dated = (rows || []).filter((r) => r && r.ts > 0);
  if (!dated.length) return null;
  const pref = dated.filter((r) => r.tag !== "falcon" && r.tag !== "footybite");
  const use = (pref.length ? pref : dated).map((r) => r.ts).sort((a, b) => a - b);
  return use[Math.floor(use.length / 2)];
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
function wrapResponse(res, ctrl, maxBytes, timer, finalUrl) {
  let bytesP = null;
  const bytes = () =>
    bytesP ||
    (bytesP = readCapped(res, maxBytes, ctrl).finally(() => clearTimeout(timer)));
  const decode = async () => new TextDecoder().decode(await bytes());
  return {
    ok: res.ok,
    status: res.status,
    url: finalUrl || res.url, // sv197 manual redirects: res.url is the first hop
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
      const res = await subFetch(u.href, {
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
      return wrapResponse(res, ctrl, maxBytes, timer, current);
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

// Deadline covers headers AND body; bodies are size-capped
// (collector payloads — events JSON, widget HTML — get 8MB;
// player pages via fetchWithTimeout get 2MB). Redirect hops are
// re-validated as public http(s). The old helpers cleared the
// timer when headers arrived, so a slow-drip body could hang
// the function well past its cap.
async function fetchText(url, ms, maxBytes) {
  const r = await fetchGuarded(
    url,
    { headers: { "User-Agent": UA, Accept: "*/*" } },
    ms || FETCH_MS,
    maxBytes || 8 * 1024 * 1024
  );
  if (!r.ok) throw new Error("HTTP " + r.status);
  return r.text();
}

async function fetchJson(url, ms) {
  const text = await fetchText(url, ms);
  return JSON.parse(text);
}
// sv197: text + final origin after redirects (Daddy domain drift:
// thedaddy.li -> dlstreams.pk; refs must be emitted on the final
// origin, not a stale dlhd.st hop).
async function fetchTextWithUrl(url, ms, maxBytes) {
  const r = await fetchGuarded(
    url,
    { headers: { "User-Agent": UA, Accept: "*/*" } },
    ms || FETCH_MS,
    maxBytes || 8 * 1024 * 1024
  );
  if (!r.ok) throw new Error("HTTP " + r.status);
  return { text: await r.text(), url: r.url || url };
}

function timed(promise) {
  const t0 = Date.now();
  return promise.then(
    (v) => ({ ok: true, ms: Date.now() - t0, v }),
    (e) => ({ ok: false, ms: Date.now() - t0, error: String((e && e.message) || e) })
  );
}

// Live/upcoming from a kickoff (startTs, unix seconds) and an
// optional end (endsAt, unix seconds). Live from kickoff until
// the end (or +3h when the end is unknown); upcoming when the
// kickoff is within the next 12h; null otherwise (too far out,
// or finished) — the caller skips the entry.
// Realistic live-window caps by sport (6 Dec 2026): upstream
// endsAt is a padded slot (basketball start+3h), and the channel
// feed rolls to the NEXT programme once the game ends — Sydney
// Kings vs Perth Wildcats (NBL, 11:45 NPT start) was still
// listed live at ~14:30 showing ESPN American football. Cap the
// live window at a generous real duration; past it the match is
// treated as finished (honest no-stream) rather than showing
// whatever the channel moved on to. Cricket/other long sports
// are uncapped.
const LIVE_CAP_SEC = [
  [/basketball|nba|nbl/i, 2.5 * 3600],
  [/american[- ]football|nfl|ncaa football/i, 3.75 * 3600],
  [/hockey|nhl/i, 3 * 3600],
  // League names carry no "football" word (Luton FA Cup, ADO
  // Eerste Divisie stayed LIVE after FT, 6 Dec 2026): match the
  // competitions themselves, not just the sport name.
  [/football|soccer|laliga|premier|serie|bundesliga|ligue|fa cup|eerste|eredivisie|championship|league one|league two|champions league|europa|conference league|primeira|super lig|ekstraklasa|allsvenskan|eliteserien|a-league|mls|liga mx|brasileir|copa/i, 2.5 * 3600],
];
function liveCapSec(sportHint) {
  const h = String(sportHint || "");
  if (/cricket|tennis|golf|baseball|mlb|4[- ]day|four[- ]day/i.test(h)) return null; // long sports uncapped
  for (const [re, cap] of LIVE_CAP_SEC) if (re.test(h)) return cap;
  return 3 * 3600; // unknown hint: padded slot length, never forever
}
function statusFor(startTs, endsAt, sportHint) {
  if (typeof startTs !== "number" || !startTs) return null;
  const now = Math.floor(Date.now() / 1000);
  // Long sports outlive the 3h default slot (ILT20 cricket was
  // dropped at 3h21 while still live, 18 Dec 2026), but a flat
  // 6h cricket cap kept the finished T20 listed live on its
  // channel replay. Mirror the streams.html format caps:
  // Test 9h, T20 4h, other cricket 6h, tennis/golf 8h,
  // baseball 5h. The hint must carry league + sport or the
  // format word (T20) is invisible — callers pass both.
  const hint = String(sportHint || "");
  const slot = /tennis|golf/i.test(hint) ? 8 * 3600
    : /cricket|big bash|one[- ]day|\bodi\b|t20|twenty20/i.test(hint)
      ? (/4[- ]day|four[- ]day|multi[- ]day/i.test(hint) ? 5 * 24 * 3600
        : /\btest\b|trans[- ]tasman|ashes/i.test(hint) ? 9 * 3600
        : /t20|big bash|twenty20/i.test(hint) ? 4 * 3600 : 6 * 3600)
    : /baseball|mlb/i.test(hint) ? 5 * 3600 : 3 * 3600;
  let end = typeof endsAt === "number" && endsAt > startTs ? endsAt : startTs + slot;
  const cap = liveCapSec(sportHint);
  if (cap) end = Math.min(end, startTs + cap);
  if (now >= startTs && now < end) return "live";
  if (startTs > now && startTs <= now + 24 * 3600) return "upcoming"; // 24h window (7 Dec 2026: 12h hid tomorrow's slate, list fell 426 -> 107)
  return null;
}

// Final LIVE gate (6 Dec 2026 tap-test): a match is only listed
// LIVE when (a) kickoff has actually passed — collectors that
// trust an upstream "live" flag (bintv/tvapp state) labelled
// Preston/San Jose LIVE before start, player said starting
// soon — and (b) at least one source is proven playable: a
// native/resolvable kind (tvapp/footybite/sf/pit/taifood/ppv/
// livetv/cdnlivetv/zico/bintv/hls/dash) or a known-good dembed
// channel (id=60 Sky Sports F1, tap-tested playing). Daddy-only
// matches (lowercase schedule rows, dembed ids 1,2,3…) served
// "Not allowed to stream this video. Please use correct embed
// code" in the user's Chrome on every sampled match (shamakhi,
// niki volos, batman, arda, radomiak, fakel, st pauli) with no
// server-side signature to tell dead from live, so they are
// downgraded to upcoming: future ones show opens-time, past
// ones drop off the live list (client hides past upcoming).
// Sources are still returned, so single-match/player manual
// play is unaffected if a channel does work.
// Event-specific kinds only. Channel-feed natives
// (livetv/cdnlivetv/zico/bintv/fly) and Daddy channel embeds
// can roll to the next programme, so they never make a match
// LIVE by themselves (Everton/Newcastle/Troyes wrong matches,
// 6 Dec 2026). They are dropped when an event source exists;
// channel-only past kickoff is finished, not "upcoming".
const PROVEN_KINDS = new Set([
  "tvapp", "footybite", "sf", "pit", "taifood", "ppv", "reed", "hls", "dash",
  // Event-row embeds (29 Dec legs): without these a falcon/tap4-only
  // live match (tap4 startTs is always null) read "upcoming" in
  // finalStatus, so the list card vanished while single probed it.
  "falcon", "tap4",
  // huri links are published only live / <=60 min before kickoff
  // for that exact fixture, so their presence proves the event.
  // dami is NOT proven: its embeds are channel-mapped in advance
  // and playback is unverified server-side.
  "huri",
  // fx1 live rows carry status/minute/score + a playing channel.
  "fx1",
  // Offside event-row embeds assign the exact fixture (shared-ref
  // channel slots excepted in hasProvenSource): an offside-only
  // live match must read live, not upcoming.
  "offside",
  // AuraSports Admin: ESPN-event inner, live rows inner-probed
  // in the collector before listing (2 Jan 2027).
  "aura",
]);
const KNOWN_GOOD_DEMBED_IDS = new Set(["60"]);
function isDirectPlayerEmbed(src) {
  if (!src || src.kind !== "iframe") return false;
  try {
    const u = new URL(String(src.ref || ""));
    const h = u.hostname.toLowerCase();
    return ((/(^|\.)youtube(-nocookie)?\.com$/.test(h) && /^\/embed\//.test(u.pathname)) ||
      h === "player.vimeo.com" || h === "player.twitch.tv" ||
      (/(^|\.)dailymotion\.com$/.test(h) && /^\/embed/.test(u.pathname)));
  } catch (e) { return false; }
}
function hasProvenSource(sources) {
  return (sources || []).some((s) => {
    if (!s) return false;
    if (PROVEN_KINDS.has(s.kind) && !(s.kind === "offside" && s._sharedRef) &&
        !s._unconfirmed) return true;
    if (isDirectPlayerEmbed(s)) return true;
    const m = String(s.ref || "").match(/dembed\.st\/premiumtv\/daddy\.php\?id=(\d+)/);
    return !!m && KNOWN_GOOD_DEMBED_IDS.has(m[1]);
  });
}
function finalStatus(status, startTs, sources, sportHint) {
  const now = Math.floor(Date.now() / 1000);
  if (typeof startTs === "number" && startTs > now) return "upcoming";
  if (status === "finished" || status === "FT") return "finished";
  if (status !== "live") {
    // A past-kickoff "upcoming" row is a concluded fixture whose
    // channel has rolled on; never resurrect it as playable.
    // Narrow exception: unconfirmed footybite (proof 3) inside
    // its live window stays upcoming so the merged card/manual
    // server survives without listing LIVE (30 Dec audit).
    if (status === "upcoming" && typeof startTs === "number" && startTs && startTs <= now) {
      const fbUnconfirmed = (sources || []).some((x) => x && x.kind === "footybite" &&
        (x._unconfirmed || x.proof === 3));
      if (fbUnconfirmed && statusFor(startTs, null, sportHint) === "live")
        return "upcoming";
      return "finished";
    }
    return status;
  }
  if (typeof startTs === "number" && startTs && !statusFor(startTs, null, sportHint)) {
    return "finished"; // past live window
  }
  if (!hasProvenSource(sources)) {
    // Channel-only live match (7 Dec 2026): list it live with its
    // Channel servers last instead of hiding it as finished —
    // hiding them left 0 live listed while matches were playing.
    // The ESPN FT verify in list mode still drops concluded ones,
    // and the player never auto-plays a channel feed for a
    // finished match (manual tap only there).
    if (typeof startTs === "number" && startTs && startTs <= now &&
        (sources || []).length) return "live";
    return "upcoming";
  }
  return "live";
}

// sf-only LIVE gate (6 Dec 2026): an sf (StreamFree) entry alone
// does not prove the stream started — Preston vs Burnley listed
// LIVE on sf alone while its embed sat on "Stream starting
// soon" (match itself was in play; the sf feed never started).
// The embed's own live check is GET /api/v1/sources/<key> ->
// sources[].live; probe it for sf-only live candidates. Empty
// sources = not started -> upcoming (opens-time / hidden past
// kickoff client-side). Matches with another proven kind keep
// LIVE on that kind (Genoa/Osasuna via tvapp). Server-side the
// sf sources API answers empty even for started feeds
// (datacenter view), so sf-only effectively never lists LIVE
// until a started feed is provable — honest over stuck-soon.
const sfLiveCache = new Map();
async function sfStreamStarted(key) {
  const hit = sfLiveCache.get(key);
  if (hit && Date.now() - hit.ts < 60000) return hit.live;
  let live = false;
  try {
    const r = await fetchWithTimeout(
      "https://strmfree.st/api/v1/sources/" + encodeURIComponent(key), 2500);
    if (r.ok) {
      const d = await r.json().catch(() => null);
      live = !!d && Array.isArray(d.sources) && d.sources.some((x) => x && x.live);
    }
  } catch (e) {}
  sfLiveCache.set(key, { ts: Date.now(), live });
  return live;
}
async function gateSfOnlyLive(status, sources) {
  if (status !== "live") return status;
  const proven = (sources || []).filter(
    (x) => x && ((PROVEN_KINDS.has(x.kind) && x.kind !== "sf") || isDirectPlayerEmbed(x)));
  if (proven.length) return status;
  const sf = (sources || []).filter((x) => x && x.kind === "sf");
  if (!sf.length) return status;
  // Parallel: sequential probes (2.5s each) stretched list
  // builds to ~17s when a match carried several sf sources.
  const started = await Promise.all(
    sf.map((x) => sfStreamStarted(String(x.ref || ""))));
  return started.some(Boolean) ? "live" : "upcoming";
}

// "2026-11-29" + "21:00" as UTC -> unix seconds (or null).
function parseUtcDateTime(dateStr, timeStr) {
  const dm = String(dateStr || "").match(/^(\d{4})-(\d{2})-(\d{2})$/);
  const tm = String(timeStr || "").match(/^(\d{1,2}):(\d{2})/);
  if (!dm || !tm) return null;
  return Math.floor(
    Date.UTC(+dm[1], +dm[2] - 1, +dm[3], +tm[1], +tm[2]) / 1000
  );
}

// "HH:MM" today as UTC -> unix seconds (or null).
function parseUtcTimeToday(timeStr) {
  const tm = String(timeStr || "").match(/^(\d{1,2}):(\d{2})/);
  if (!tm) return null;
  const d = new Date();
  return Math.floor(
    Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), +tm[1], +tm[2]) / 1000
  );
}

async function fetchWithTimeout(url, ms, opts) {
  const { maxBytes, validate, headers, ...rest } = opts || {};
  return fetchGuarded(
    url,
    {
      ...rest,
      // Caller headers merge over the defaults (the old spread
      // replaced them wholesale, silently dropping the UA).
      headers: { "User-Agent": UA, Accept: "*/*", ...(headers || {}) },
    },
    ms || FETCH_MS,
    maxBytes || 2 * 1024 * 1024,
    validate
  );
}

// --- resolve-input validation (SSRF guard, 6 Dec 2026) --------
// ?resolve=1 takes caller-supplied kind/ref/iframe. Refs are
// minted by this file's own collectors, so each kind has a known
// shape: id-like refs must look like ids, URL refs must sit on
// the kind's known host where one exists. Kinds whose refs are
// arbitrary embed URLs by design (ppv/iframe — the ZicoTV events
// API fans out to many hosts; hls/dash — already-resolved links)
// are never fetched server-side, only echoed, so for them the
// check is public http(s) only: no private/loopback target can
// be handed to the player's iframe/HLS loader either. Returns
// {ref, iframeUrl} sanitised, or null to answer 400.
function hostIs(u, domain) {
  const h = u.hostname.toLowerCase();
  return h === domain || h.endsWith("." + domain);
}
function validateResolveInput(kind, ref, iframeUrl) {
  const idLike = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
  const cleanIframe = (domains) => {
    if (!iframeUrl) return "";
    const u = parsePublicUrl(iframeUrl, true);
    return u && domains.some((d) => hostIs(u, d)) ? iframeUrl : "";
  };
  switch (kind) {
    case "tvapp":
    case "footybite":
      // Numeric minter id only; resolve mints /stream?id=<id>.
      return /^\d{1,12}$/.test(ref) ? { ref, iframeUrl: "" } : null;
    case "sf": {
      // StreamFree stream_keys can carry dots (e.g. team.vs.team);
      // allow them inside the key, never as ".." or a leading /
      // trailing dot (path-traversal shapes).
      if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(ref) ||
          ref.includes("..") || ref.endsWith(".")) return null;
      return { ref, iframeUrl: cleanIframe(["strmfree.st", "strmfree.pk"]) };
    }
    case "zico": {
      const iframe = cleanIframe(["zicotv.cc"]);
      if (!/^\d{1,12}$/.test(ref) && !iframe) return null;
      return { ref, iframeUrl: iframe };
    }
    case "pit":
      return idLike.test(ref) ? { ref, iframeUrl: "" } : null;
    case "taifood": {
      // Slug is the taifood embed path: a channel slug, or
      // sport/date/teams (collector strips /embed/ + trailing
      // slash). Allow slash-separated segments; reject empty
      // segments (leading/trailing/double slash), "." / ".."
      // segments and encoded traversal (%2e/%2f/%5c decode to
      // characters the segment check refuses).
      if (ref.length > 200) return null;
      const segs = String(ref).split("/");
      if (segs.length > 6) return null;
      for (const seg of segs) {
        if (!seg) return null;
        let dec;
        try { dec = decodeURIComponent(seg); } catch { return null; }
        if (!/^[A-Za-z0-9][A-Za-z0-9._~-]*$/.test(dec) || dec.includes("..")) {
          return null;
        }
      }
      return { ref, iframeUrl: "" };
    }
    case "cdnlivetv": {
      const parts = String(ref).split("||");
      const name = (parts[0] || "").trim();
      const code = (parts[1] || "").trim();
      if (!name || name.length > 80 || /[<>"'\u0000-\u001f]/.test(name)) return null;
      // channel_code is not always a short country code — longer
      // codes (and dotted forms) occur; it is only ever sent
      // encodeURIComponent'd as a query value, so allow up to 32
      // id-like chars, still no ".." / leading-trailing dot.
      if (code &&
          (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,31}$/.test(code) ||
           code.includes("..") || code.endsWith("."))) return null;
      return { ref, iframeUrl: "" };
    }
    case "bintv": {
      // Embed host rotates (ticket/player .cfd hosts), so no fixed
      // allowlist is possible; require public https. The fetched
      // body is only parsed for its STREAM object, never echoed.
      const u = parsePublicUrl(ref, true);
      return u ? { ref, iframeUrl: "" } : null;
    }
    case "s4u": {
      // ref = a sports4u event id ("espn:soccer:all:401912589",
      // "s365:4733519"): provider prefix + colon-separated id.
      return /^[a-z0-9]+:[a-z0-9:._-]{1,120}$/i.test(ref)
        ? { ref, iframeUrl: "" }
        : null;
    }
    case "livetv": {
      const u = parsePublicUrl(ref, true);
      if (!u || !/^(livetv\d*|livetv-\d+)\.(me|sx)$/.test(u.hostname.toLowerCase())) return null;
      if (u.pathname !== "/gowm.php") return null;
      return { ref, iframeUrl: "" };
    }
    case "fly": {
      const u = parsePublicUrl(ref, true);
      return u && hostIs(u, "flyembed.sbs") && !isLandingEmbedUrl(ref)
        ? { ref, iframeUrl: "" } : null;
    }
    case "offside": {
      // Collector-minted shapes only, on the one host.
      const u = parsePublicUrl(ref, true);
      if (!u || !hostIs(u, "offside.st")) return null;
      const p = u.pathname;
      const ok = /^\/embed\/(echo\/[a-f0-9]{16,64}|aura\/[A-Za-z0-9._-]{1,80}|tim\/[A-Za-z0-9._-]{1,160}|ppv\/\d{1,12}|[^/]+\/\d{4}-\d{2}-\d{2}\/[^/]+\/\d{1,3})$/.test(p);
      return ok ? { ref, iframeUrl: "" } : null;
    }
    case "reed": {
      const u = parsePublicUrl(ref, true);
      return u && ["streamer.st", "hls.st", "reedstreams.pk"].some((d) => hostIs(u, d)) &&
        !isLandingEmbedUrl(ref) ? { ref, iframeUrl: "" } : null;
    }
    case "falcon": {
      const u = parsePublicUrl(ref, true);
      return u && (["kingdome.top","streamec.st","streamer.st","hls.st"].some((d)=>hostIs(u,d)) ||
        (u.hostname === "rigiy.st" && /^\/event\/[A-Za-z0-9_-]{1,160}$/.test(u.pathname)) ||
        // Falcon iframeStreams census (2 Jan 2027): 10 embdlol
        // + 10 strmfree srcs were listed but resolve 400'd.
        (hostIs(u,"embdlol.st") && /^\/embed\/[A-Za-z0-9_-]{1,128}$/.test(u.pathname)) ||
        (hostIs(u,"strmfree.st") && /^\/embed\/[A-Za-z0-9_-]{1,32}\/[A-Za-z0-9._-]{1,160}$/.test(u.pathname)) ||
        (hostIs(u,"falconstreams.st") && /^\/live\/[^/]+\/match\/[^/]+\/[0-9a-f]{24}$/.test(u.pathname))) &&
        !isLandingEmbedUrl(ref) ? {ref, iframeUrl:""} : null;
    }
    case "tap4": {
      return /^[A-Za-z0-9][A-Za-z0-9._-]{2,159}$/.test(String(ref||"")) ? {ref, iframeUrl:""} : null;
    }
    case "fx1": {
      const u = parsePublicUrl(ref, true);
      return u && (/(^|\.)matchora\.(pro|st)$/.test(u.hostname)) &&
        /^\/embed\/(match|channel)\/[A-Za-z0-9_-]{1,64}$/.test(u.pathname)
        ? { ref, iframeUrl: "" } : null;
    }
    case "fx2": {
      const u = parsePublicUrl(ref, true);
      return u && u.hostname === "rigiy.st" &&
        /^\/event\/[A-Za-z0-9_-]{1,160}$/.test(u.pathname)
        ? { ref, iframeUrl: "" } : null;
    }
    case "aura": {
      // sv199: was missing -> resolve 400 bad-resolve, manual tap dead.
      const u = parsePublicUrl(ref, true);
      return u && u.hostname === "clappr.embedme.cfd" &&
        /^\/clappr\/espn-\d+$/.test(u.pathname) ? { ref, iframeUrl: "" } : null;
    }
    case "ppv":
    case "huri":
    case "dami":
    case "iframe": {
      const u = parsePublicUrl(ref, true);
      return u && !isLandingEmbedUrl(ref) ? { ref, iframeUrl: "" } : null;
    }
    case "hls":
    case "dash": {
      const u = parsePublicUrl(ref, false);
      return u ? { ref, iframeUrl: "" } : null;
    }
    default:
      return null;
  }
}

// --- click-time resolvers ------------------------------------------
// Each takes a source entry's ref (+ optional iframe fallback
// URL) and returns {kind:'hls'|'dash', url[, key]} for a directly
// playable link, {kind:'iframe', url} when only the embed exists,
// or null when nothing can be produced. Signed links are minted
// fresh per call and never stored — the same model as the
// TVApp/Footybite minters.

// StreamFree: the embed page carries a per-variant token map
// ("{key}1080p": {_t, _ta, _e, _s, _sa}); get-stream-key picks
// the playlist path (origin -> /live/, other -> /live-cdn/,
// externalcdn -> /live-externalcdn/).
// 29 Nov 2026 — the minter-minted signed playlist is DEAD for
// browsers, proven live: the minter's own check gets 200 +
// #EXTM3U, but the same URL 403s from this VM and from the
// user's Chrome (MRET capture, 20:46 NPT, tab 339457449) with
// any Referer or UA — the token is bound to the minter's IP.
// And the browser cannot mint its own tokens: the embed page
// sends no Access-Control-Allow-Origin, so its token map is
// unreadable cross-origin (get-stream-key is CORS-open but
// returns no tokens). So the resolver returns the embed: the
// embed's own player mints tokens for the viewer's IP and
// plays. The one exception kept is is_external: an
// external_url is a plain link to another provider, not a
// minter-bound token.
// 6 Dec 2026 (later): a second exception — the VM sf-proxy.
// It runs the embed's own flow from the VM's single static IP
// (fetch page, mint tokens, fetch playlist, proxy segments)
// and re-serves it with open CORS, so the tokens are bound to
// the one IP that also fetches everything else. The resolver
// probes it per click and only hands out the native link when
// the proxy answers with a real playlist right now; any doubt
// keeps the embed below.
async function resolveStreamfree(ref, iframeUrl) {
  const key = String(ref || "").trim();
  if (!key) return null;
  const embedUrl =
    iframeUrl && String(iframeUrl).startsWith("http")
      ? String(iframeUrl)
      : SF_EMBED + "/soccer/" + key + "1080p";
  // Parallel mint legs (1 Jan 2027 audit: sf resolve 5.6-7s
  // sequential key+proxy). Both start together; an external
  // link answers without waiting for the proxy probe, and the
  // embed fallback is deterministic (60s resolve cache below).
  const qm = String(embedUrl).replace(/\/+$/, "").match(/(\d{3,4}p)$/);
  const plUrl = SF_PROXY + "?key=" + encodeURIComponent(key) +
    "&q=" + (qm ? qm[1] : "1080p");
  const keyP = fetchWithTimeout(SF_KEY_API + "/" + encodeURIComponent(key), 2500)
    .then((r) => (r.ok ? r.json() : null))
    .catch(() => null);
  const plP = fetchWithTimeout(plUrl, 4000)
    .then((r) => (r.ok ? r.text() : ""))
    .catch(() => "");
  const keyInfo = await keyP;
  if (
    keyInfo && keyInfo.is_external && keyInfo.external_url &&
    parsePublicUrl(String(keyInfo.external_url), false)
  ) {
    return { kind: "hls", url: String(keyInfo.external_url) };
  }
  const pl = await plP;
  if (pl && pl.indexOf("#EXTM3U") !== -1) {
    return { kind: "hls", url: plUrl };
  }
  return { kind: "iframe", url: adStrippedPlayerUrl(embedUrl) }; // never raw aclib embed
}

// ZicoTV: the player page is server-fetchable and carries a
// signed renew URL (ZT_RENEW = {url, ttl, view}). First
// design was a Pitsport-style browser mint (the renew POST is
// CORS-open — preflight ACAO *), but in the user's Chrome the
// cross-origin POST threw "Failed to fetch" before any
// response (zdebug trace, 30 Nov 2026), while the same POST
// from a datacenter shell returned 200 + sources with ACAO *.
// So the resolver mints server-side, like cdnlivetv: POST the
// renew, take the first usable source (skipping hidden /
// locked / off entries, mirroring the embed player's own
// pick), and hand the player a ready .m3u8 plus the ttl. The
// player refreshes the token by simply re-resolving (a plain
// GET to this API) and swapping the token through hls.js
// xhrSetup, the way the embed's own player swaps tokens. If
// the server mint ever fails, the signed renew URL still goes
// along and the player tries the browser mint before falling
// back to the embed. Players that are connection-gated
// (ZT_RENEW.conn — the mint needs a per-browser session id)
// or sit behind the Turnstile source gate (ZT_SRC_GATE set)
// keep the embed, as does any page whose shape does not
// parse.
async function resolveZicotv(ref, iframeUrl) {
  const id = String(ref || "").trim();
  const embedUrl =
    iframeUrl && String(iframeUrl).startsWith("http")
      ? String(iframeUrl)
      : "https://bp.zicotv.cc/api/player/" + id;
  if (!/^\d+$/.test(id)) {
    return iframeUrl ? { kind: "iframe", url: embedUrl } : null;
  }
  let html = "";
  try {
    const r = await fetchWithTimeout(
      "https://bp.zicotv.cc/api/player/" + id,
      4000
    );
    if (!r.ok) return { kind: "iframe", url: embedUrl };
    html = await r.text();
  } catch (e) {
    return { kind: "iframe", url: embedUrl };
  }
  if (/ZT_SRC_GATE\s*=\s*\{/.test(html)) {
    return { kind: "iframe", url: embedUrl };
  }
  const m = html.match(/ZT_RENEW\s*=\s*(\{[^}]*\})/);
  if (!m) return { kind: "iframe", url: embedUrl };
  let cfg = null;
  try {
    cfg = JSON.parse(m[1]);
  } catch (e) {
    cfg = null;
  }
  if (!cfg || typeof cfg.url !== "string" || !cfg.url || cfg.conn) {
    return { kind: "iframe", url: embedUrl };
  }
  const renew = cfg.url.startsWith("http")
    ? cfg.url
    : "https://bp.zicotv.cc" + (cfg.url.startsWith("/") ? "" : "/") + cfg.url;
  // The renew URL comes from the fetched player page: only POST
  // to ZicoTV's own hosts, never wherever the page points.
  const renewUrl = parsePublicUrl(renew, true);
  if (!renewUrl || !hostIs(renewUrl, "zicotv.cc")) {
    return { kind: "iframe", url: embedUrl };
  }
  const ttl = typeof cfg.ttl === "number" && cfg.ttl > 0 ? cfg.ttl : 1200;
  // Server-side mint (see header note): POST the renew and
  // take the first usable source URL.
  let minted = null;
  let mintedTtl = ttl;
  try {
    const rr = await fetchWithTimeout(renew, 4000, {
      method: "POST",
      headers: {
        "User-Agent": UA,
        "Content-Type": "application/json",
        Accept: "application/json",
      },
      body: JSON.stringify({ native: false }),
    });
    if (rr.ok) {
      const d = await rr.json();
      if (d && Array.isArray(d.sources)) {
        for (const s of d.sources) {
          if (
            s &&
            typeof s.url === "string" &&
            s.url.indexOf(".m3u8") >= 0 &&
            !s.hidden &&
            !s.locked &&
            !s.off
          ) {
            if (parsePublicUrl(s.url, false)) minted = s.url;
            break;
          }
        }
        if (typeof d.ttl === "number" && d.ttl > 0) mintedTtl = d.ttl;
      }
    }
  } catch (e) {
    minted = null;
  }
  return {
    kind: "zico",
    url: minted,
    renew,
    ttl: mintedTtl,
    view: !!cfg.view,
    iframe: embedUrl,
  };
}

// Pitsport: /programs/{id}/play gives the embed URL; the embed's
// watch API mints a direct HLS URL — but only for the caller.
// 29 Nov 2026 — a minter-minted URL is DEAD for browsers,
// proven live: it 403s from this VM and from the user's Chrome
// (MRET capture, 20:46 NPT, tab 339457449, prod-e2.tonzoidio.st)
// with any Referer or Origin. 30 Nov 2026 — the reverse is also
// proven: a BROWSER-minted URL 403s from this VM (variant +
// master playlists, with and without Referer), so the token is
// bound to the caller, not to a header — and the embed's own
// player sets NO headers on the manifest fetch (read from its
// JWPlayer chunk, DmYwhZM3.js), so there is no header to copy.
// The /watch endpoint itself is CORS-open (ACAO:*, OPTIONS 204),
// so the viewer's browser CAN call it directly. The resolver
// therefore returns the embed slug and lets the player mint the
// token itself (stream.html resolveSource, kind 'pit'): it POSTs
// /watch from the browser, validates the returned playlist URL
// with a plain GET, and plays it natively when readable —
// otherwise it falls back to the embed (which plays after tap,
// close ad, tap again). /play sends no ACAO, so the player
// cannot read it cross-origin — that is why the resolver still
// does the /play fetch (server-side) and hands over the slug.
// The /play call is retried once — it dropped transiently before.
async function resolvePitsport(ref) {
  const id = String(ref || "").trim();
  if (!id) return null;
  let play = null;
  for (let attempt = 0; attempt < 2 && !play; attempt++) {
    try {
      play = await fetchJson(PIT_API + "/programs/" + encodeURIComponent(id) + "/play", 2500);
    } catch (e) {
      play = null;
      if (attempt === 0) await new Promise((r) => setTimeout(r, 300));
    }
  }
  // Pre-video programme (1 Jan 2027 audit): upcoming rows are
  // listed before upstream has video (hasVideo=false / no
  // embedUrl) and tapping one 502'd. The programme page is
  // frameable (no X-Frame-Options observed) and shows the
  // honest pre-kickoff page, so route there instead of null;
  // the server is kept and starts playing in place at kickoff.
  const programPage = /^\d{1,12}$/.test(id)
    ? { kind: "iframe", url: "https://pitsport.st/programs/" + id } : null;
  if (!play) return programPage;
  if (play.data && play.data.hasVideo === false) return programPage;
  const vid = play && play.data && play.data.video ? play.data.video : null;
  let embedUrl = vid && vid.embedUrl ? String(vid.embedUrl) : null;
  if (!embedUrl && play && play.data && Array.isArray(play.data.videos) && play.data.videos[0]) {
    embedUrl = String(play.data.videos[0].embedUrl || "");
  }
  if (!embedUrl || !parsePublicUrl(embedUrl, true)) return programPage;
  const slugMatch = embedUrl.match(/\/embed\/([^\/?#]+)/);
  if (!slugMatch) return { kind: "iframe", url: embedUrl };
  return { kind: "pit", watchId: slugMatch[1], iframe: embedUrl };
}

// BINTV events: the embed page carries a STREAM object with a
// direct DASH manifest (kind "dash") and ClearKey key, or an HLS
// URL (kind "hls"). The manifest is CORS * and loads from the
// browser; the page's JS has an hls branch too.
async function resolveBintv(ref) {
  const rawRef = String(ref || "").trim();
  if (!rawRef.startsWith("http")) return null;
  // Feed refs (7 Dec 2026): the ref IS the direct stream URL, with
  // ClearKey keys / header hints in a "#btv=" fragment. Manifests
  // play natively in the player (DASH via dash.js + ClearKey, the
  // same contract the old embed path returned) — no fetch needed
  // here; the player's own playback is the probe, and a dead URL
  // fails like any other dead server. Header hints (referer / UA)
  // cannot be sent by a browser, so they are carried for a future
  // proxy route and ignored on this direct path.
  let streamUrl = rawRef;
  let extras = null;
  const hIdx = rawRef.indexOf("#btv=");
  if (hIdx >= 0) {
    streamUrl = rawRef.slice(0, hIdx);
    try {
      extras = JSON.parse(
        Buffer.from(rawRef.slice(hIdx + 5), "base64url").toString("utf8")
      );
    } catch (e) {}
  }
  if (/\.mpd($|\?)/i.test(streamUrl)) {
    const key =
      extras && extras.k && extras.s
        ? [String(extras.k), String(extras.s)]
        : null;
    return { kind: "dash", url: streamUrl, key };
  }
  if (/\.m3u8($|\?)/i.test(streamUrl)) return { kind: "hls", url: streamUrl };
  // Legacy refs (pre-feed): an embed page whose STREAM object is
  // extracted below.
  const embedUrl = rawRef;
  let html = "";
  try {
    const r = await fetchWithTimeout(embedUrl, 3000, {
      headers: { Referer: BINTV_REFERER },
    });
    if (!r.ok) return { kind: "iframe", url: embedUrl };
    html = await r.text();
  } catch (e) {
    return { kind: "iframe", url: embedUrl };
  }
  const m = html.match(/var\s+STREAM\s*=\s*(\{[^<]*?\})\s*;?\s*</) ||
    html.match(/var\s+STREAM\s*=\s*(\{[\s\S]*?\})\s*;?\n/);
  if (!m) return { kind: "iframe", url: embedUrl };
  let s = null;
  try {
    s = JSON.parse(m[1]);
  } catch (e) {
    return { kind: "iframe", url: embedUrl };
  }
  if (!s || typeof s.url !== "string" || !parsePublicUrl(s.url, false)) {
    return { kind: "iframe", url: embedUrl };
  }
  if (s.kind === "dash") {
    const key = Array.isArray(s.key) && s.key.length === 2 ? [String(s.key[0]), String(s.key[1])] : null;
    return { kind: "dash", url: s.url, key };
  }
  if (s.kind === "hls") return { kind: "hls", url: s.url };
  return { kind: "iframe", url: embedUrl };
}

// Race a list of fetches; return the first {url, text} with
// r.ok, or null when all fail/time out. Each fetch has its own
// cap; losers keep running until their cap fires (harmless).
async function firstOk(urls, ms) {
  if (!urls.length) return null;
  try {
    return await Promise.any(
      urls.map((u) =>
        fetchWithTimeout(u, ms).then((r) => {
          if (!r.ok) throw new Error("bad status " + r.status);
          return r.text().then((text) => ({ url: u, text }));
        })
      )
    );
  } catch (e) {
    return null;
  }
}

// Race a list of p2p-page fetches; return the first direct
// .m3u8 found in a page, or null. A page can answer 200 with
// no stream (blocked mirror) — that counts as a miss.
async function firstStream(urls, ms) {
  if (!urls.length) return null;
  try {
    return await Promise.any(
      urls.map((u) =>
        fetchWithTimeout(u, ms)
          .then((r) => {
            if (!r.ok) throw new Error("bad status " + r.status);
            return r.text();
          })
          .then((html) => {
            const sm =
              html.match(/window\.__p2pPlayer\s*=\s*\{[\s\S]*?"stream"\s*:\s*"([^"]+)"/) ||
              html.match(/"stream"\s*:\s*"(https:[^"]+\/index\.m3u8[^"]*)"/);
            if (!sm || !sm[1]) throw new Error("no stream");
            return sm[1].startsWith("//") ? "https:" + sm[1] : sm[1];
          })
      )
    );
  } catch (e) {
    return null;
  }
}

// LiveTV: gowm.php returns the webplayer page itself. A
// YouTube event embeds youtube.com directly (no P2P stream
// exists for it — iframe only). A P2P (tvope) event embeds the
// P2P player page (emb.tvpNN.xyz/p2p/?id=<id>), whose page
// statically contains the direct .m3u8 (CORS *, and the .m3u8
// itself 200s from any IP — unlike the StreamFree/Pitsport
// tokens — so a tvope link genuinely plays natively).
// The gowm page does not always name the tvope link: it may
// default to an alieztv link while the event's links page
// (/player/links/ru/<eid>) lists tvope alternatives — those are
// tried next. 29 Nov 2026: Deportivo vs Barcelona's gowm page
// shows alieztv only, but its links page lists three tvope
// links and the first yields a working .m3u8. The links-page
// path runs even when the gowm fetch itself fails (livetv910.me
// times out sometimes) — the event id comes from the gowm URL.
//
// ROUND 7 (29 Nov 2026, 2nd half): the old resolve was
// SEQUENTIAL — gowm (3s cap, hangs the full 3s from
// datacentre IPs) then up to 3 links-page hosts x 3s, then
// webplayers x 2.5s, then up to 6 p2p hosts x 1.2s — worst
// case ~34s, typical ~5s, while the player's resolve race
// cuts off at 6s (now 12s). In his Chrome the player sat on
// "Getting the stream link…" and never fetched the manifest
// (MRET capture: 0 azplay58.me requests, resolve XHRs all
// HTTP 200) — the resolve was being discarded as too slow.
// So the chain is now parallel: the links-page hosts race,
// the webplayers race, the p2p siblings race, and the gowm
// fetch runs concurrently with the links race instead of
// before it. The eid -> p2p (host, id) discovery is memoized
// 60s — only the host/id, never the signed stream URL, which
// is minted fresh from the p2p page on every call — so a
// repeat tap skips the slow steps entirely.
const LIVETV_P2P_MEMO_TTL_MS = 60 * 1000;
const livetvP2pMemo = new Map(); // eid -> { ts, hosts: [{host, id}] }

async function resolveLivetv(ref) {
  const gowmUrl = String(ref || "").trim();
  if (!gowmUrl.startsWith("http")) return null;
  const eidM = gowmUrl.match(/[?&]eid=(\d+)/);
  const eid = eidM ? eidM[1] : "";
  const t0 = Date.now();
  // Round 8: the p2p chain is flaky (tvope hosts 403/timeout, links
  // page slow) — a single failure used to return the gowm iframe at
  // once, and the 22:39 NPT check saw Server 4 play via that iframe
  // (0 azplay58.me requests in the capture) after ~15s of black.
  // Retry the chain once when the first attempt fails fast, so a
  // transient upstream failure still yields the native .m3u8. The
  // elapsed guards keep the total under the player's 12s resolve
  // cap. A confirmed YouTube event returns the iframe immediately
  // (no retry) — the early returns below exit the function.
  let p2pHosts = null;
  let livetvIfr = ""; // t=ifr direct embed, fallback if p2p dies
  if (eid) {
    const m = livetvP2pMemo.get(eid);
    if (m && Date.now() - m.ts < LIVETV_P2P_MEMO_TTL_MS) p2pHosts = m.hosts;
  }
  for (let attempt = 0; attempt < 2; attempt++) {
    if (!p2pHosts) {
      p2pHosts = [];
      const pushP2p = (host, id) => {
        if (host && id && !p2pHosts.some((h) => h.host === host && h.id === id)) p2pHosts.push({ host, id });
      };
      // The P2P embed URL, when a page names it outright. Note it
      // is protocol-relative (src="//emb.tvpNN.xyz/p2p/?id=...").
      const collectP2p = (html) => {
        if (!html) return;
        const p2pM = html.match(/(?:https?:)?\/\/(emb\.tvp\d+\.xyz)\/p2p\/\?id=(\d+)/);
        if (p2pM) { pushP2p(p2pM[1], p2pM[2]); return; }
        const idM = html.match(/\/p2p\/\?id=(\d+)/);
        if (idM) {
          for (const h of ["emb.tvp20.xyz", "emb.tvp21.xyz", "emb.tvp22.xyz", "emb.tvp23.xyz"]) pushP2p(h, idM[1]);
        }
      };
      // t=ifr direct embed captured from gowm/links (30 Dec
      // audit: new dlstreams.pk/stream/stream-N.php + apl124
      // shapes were unparsed -> resolve 502). Kept as fallback
      // even when tvope links exist but their p2p chain dies.
      const collectIfr = (html) => {
        if (!html || livetvIfr) return;
        const flat = String(html).replace(/\\\//g, "/");
        const m = flat.match(/https:\/\/(?:dlstreams\.pk\/(?:cast|stream)\/stream-\d+\.php|dlstreams\.pk\/cast\/[A-Za-z0-9._-]+\.php|emb\.apl12[46]\.xyz\/[A-Za-z0-9._\/-]+)/);
        if (m) livetvIfr = m[0];
      };
      // The gowm fetch and the links-page race run CONCURRENTLY:
      // gowm hangs the full 3s from datacentre IPs, and the old
      // code waited for it before even starting the links page.
      const gowmP = fetchWithTimeout(gowmUrl, 3000)
        .then((r) => (r.ok ? r.text() : ""))
        .catch(() => "");
      if (eid) {
        // Links page: race the two known hosts (livetv.sx answers;
        // livetv-924.me 403s datacentre IPs at times). Each href
        // carries c=<channel> and, later in the query, lid=<link>;
        // the webplayer is fetched from the winning host.
        const links = await firstOk(
          ["livetv954.me", "livetv.sx", "livetv-924.me"].map((h) => "https://" + h + "/player/links/ru/" + eid),
          3000
        );
        if (links) {
          collectIfr(links.text);
          const host = new URL(links.url).hostname;
          const tvopeLinks = [...links.text.matchAll(/webplayer2\.php\?t=tvope&(?:amp;)?c=(\d+)[^"'\s]*/g)].slice(0, 2);
          const wpHtmls = await Promise.all(
            tvopeLinks.map((tl) => {
              const cid = tl[1];
              const lidM = tl[0].match(/(?:&|&amp;)lid=(\d+)/);
              const lid = lidM ? lidM[1] : "";
              return fetchWithTimeout(
                "https://" + host + "/webplayer2.php?t=tvope&c=" + cid + "&lang=ru&eid=" + eid + (lid ? "&lid=" + lid : ""),
                2500
              )
                .then((r) => (r.ok ? r.text() : ""))
                .catch(() => "");
            })
          );
          for (const h of wpHtmls) collectP2p(h);
        }
      }
      if (!p2pHosts.length) {
        // No tvope link found (or no eid): fall back to the gowm
        // page itself, which may name the p2p embed outright — or
        // a YouTube embed, which means iframe only.
        const webHtml = await gowmP;
        if (webHtml) {
          // YouTube event: extract the direct player instead of
          // returning the gowm wrapper (6 Dec 2026). The wrapper
          // carries its own ad overlay that intercepts the play
          // tap and opens casino tabs even after our click shield
          // absorbs the first click — proven in the user's Chrome
          // (Champasak: tap1 shield, tap2 Stake tab, tap3 played).
          // The direct youtube-nocookie embed has no such overlay
          // and the player adds muted-autoplay params for it.
          const ytM = webHtml.match(/youtube(?:-nocookie)?\.com\/(?:embed|live)\/([A-Za-z0-9_-]{6,20})/) ||
            webHtml.match(/t(?:=|%3D)youtube(?:&|%26)c(?:=|%3D)([A-Za-z0-9_-]{6,20})/);
          if (ytM) return { kind: "iframe", url: "https://www.youtube-nocookie.com/embed/" + ytM[1] };
          if (/youtube\.com\/embed\//.test(webHtml)) return { kind: "iframe", url: gowmUrl };
          const typeM = webHtml.match(/t(?:=|%3D)(tvope|youtube)/);
          if (typeM && typeM[1] === "youtube") return { kind: "iframe", url: gowmUrl };
          collectP2p(webHtml);
          collectIfr(webHtml);
          // t=ifr era (30 Dec 2026 census + audit): gowm embeds
          // dlstreams.pk/cast/stream-N.php, the newer
          // dlstreams.pk/stream/stream-N.php, or emb.apl124/
          // apl126.xyz instead of tvope. The gowm wrapper stays
          // banned (wrong-match/ad gates, 7 Dec), but the DIRECT
          // embed through the ad-strip player proxy is a
          // different surface: CSP blocks its ad hosts,
          // window.open stubbed.
          if (!p2pHosts.length && livetvIfr)
            return { kind: "iframe", url: adStrippedPlayerUrl(livetvIfr) };
        }
      }
      if (p2pHosts.length && eid) livetvP2pMemo.set(eid, { ts: Date.now(), hosts: p2pHosts });
    }
    if (!p2pHosts.length) {
      if (attempt === 0 && Date.now() - t0 < 2000) { p2pHosts = null; continue; }
      // No direct stream and no YouTube player: do NOT fall back
      // to the gowm webplayer embed (7 Dec 2026, Hajer tap-test in
      // the user's Chrome: the t=ifr webplayer carried ESPN/NHL
      // instead of the match, behind fake bot-check dialogs --
      // "I'm not a robot", "Chrome Alert", "Is your browser
      // Firefox?" -- that are the player's ad gates). A server
      // that can show the wrong match behind ad gates is worse
      // than no server: LiveTV is offered only when it plays
      // natively (tvope .m3u8) or as a direct YouTube player.
      return null;
    }
    // The emb.tvp hosts are mirrors: one may block an IP
    // ("Website Access Blocked") while a sibling answers — race
    // them all instead of trying them one by one (old code paid
    // up to 1.2s per 403, six times).
    const p2pTries = [];
    for (const { host, id } of p2pHosts) {
      for (const h of [host, "emb.tvp20.xyz", "emb.tvp21.xyz", "emb.tvp22.xyz", "emb.tvp23.xyz"]) {
        if (!p2pTries.some((t) => t.host === h && t.id === id)) p2pTries.push({ host: h, id });
      }
    }
    const stream = await firstStream(
      p2pTries.slice(0, 6).map(({ host, id }) => "https://" + host + "/p2p/?id=" + id),
      1500
    );
    if (stream && parsePublicUrl(stream, false)) return { kind: "hls", url: stream };
    if (attempt === 0 && Date.now() - t0 < 2500) { p2pHosts = null; continue; }
    // tvope chain dead but a t=ifr direct embed was named:
    // ad-stripped direct embed beats no server (gowm wrapper
    // itself stays banned, see note above).
    if (livetvIfr) return { kind: "iframe", url: adStrippedPlayerUrl(livetvIfr) };
    return null; // no gowm embed fallback (see note above)
  }
  return null;
}

// CDN Live TV: the channel player page carries no manifest
// URL in plain text — it splits it into base64 fragments
// joined by a decode function whose name is randomized per
// load. The parse below is generic: find the decode function
// (a function whose body calls atob), find the var assignment
// that joins its calls with +, decode each fragment, join.
// Nothing from the page is executed and no fragment name is
// hardcoded, so a rename of the variables changes nothing.
// The player page needs a browser User-Agent (bare requests
// 401); fetchWithTimeout sends one. The minted manifest is
// CORS * and replays from any IP (proven in the user's Chrome
// 30 Nov 2026) — unlike the StreamFree/Pitsport tokens — so
// a server-side mint genuinely plays natively. Token expiry
// beyond ~15 min is unknown, so the link is minted fresh per
// click and never stored. Returns null when the page cannot
// be fetched or the shape does not validate.
async function mintCdnlivetv(ref) {
  const parts = String(ref || "").split("||");
  const name = (parts[0] || "").trim();
  const code = (parts[1] || "").trim();
  if (!name) return null;
  const pageUrl =
    CDNLIVE_PLAYER +
    encodeURIComponent(name) +
    "&code=" +
    encodeURIComponent(code) +
    "&user=cdnlivetv&plan=free";
  let html = "";
  try {
    const r = await fetchWithTimeout(pageUrl, 4000);
    if (!r.ok) return null;
    html = await r.text();
  } catch (e) {
    return null;
  }
  const fnM = html.match(
    /function\s+([A-Za-z_$][\w$]*)\s*\([^)]*\)\s*\{[\s\S]{0,400}?atob\s*\(/
  );
  if (!fnM) return null;
  const fn = fnM[1];
  const esc = fn.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const joinRe = new RegExp(
    "var\\s+[A-Za-z_$][\\w$]*\\s*=\\s*((?:" +
      esc +
      "\\s*\\(\\s*[A-Za-z_$][\\w$]*\\s*\\)\\s*\\+\\s*){1,}" +
      esc +
      "\\s*\\(\\s*[A-Za-z_$][\\w$]*\\s*\\))"
  );
  const jm = html.match(joinRe);
  if (!jm) return null;
  const varRe = new RegExp(
    esc + "\\s*\\(\\s*([A-Za-z_$][\\w$]*)\\s*\\)",
    "g"
  );
  const vars = [...jm[1].matchAll(varRe)].map((m) => m[1]);
  if (vars.length < 2) return null;
  const vals = {};
  for (const m of html.matchAll(
    /var\s+([A-Za-z_$][\w$]*)\s*=\s*'([^']*)'/g
  )) {
    vals[m[1]] = m[2];
  }
  if (vars.some((v) => !(v in vals))) return null;
  let joined = "";
  try {
    joined = vars
      .map((v) =>
        Buffer.from(
          vals[v].replace(/-/g, "+").replace(/_/g, "/"),
          "base64"
        ).toString("utf8")
      )
      .join("");
  } catch (e) {
    return null;
  }
  if (
    !/^https:\/\/cdnlivetv\.tv\/secure\/api\/v1\/[0-9a-f]+\/playlist\.m3u8\?token=/.test(
      joined
    )
  ) {
    return null;
  }
  return { kind: "hls", url: joined };
}

// Provider-cap guard (18 Dec 2026, Trabzonspor BK v Galatasaray
// basketball): the mint succeeds but the playlist answers
// 503 "provider-cap" — the free-plan channel is at its viewer
// cap, so the only-source card listed as playable and then
// showed "Stream unavailable". Sampled that night, 11 of 12
// cdnlivetv-only channels were capped the same way (the working
// ones answered a real #EXTM3U). Verify the minted playlist
// before offering it: a definitive cap/dead answer drops the
// source, a timeout/unknown answer keeps it (fail-open, same
// rule as the other probes — unknown is not absent). The
// channel player page is NOT kept as an iframe fallback: it
// plays the same capped playlist behind unsandboxed ad scripts.
function cdnlivetvStateFrom(status, text) {
  if (status >= 200 && status < 300 && String(text).startsWith("#EXTM3U"))
    return "ok";
  // 2 Jan 2027: provider cap now arrives wrapped as HTTP 502
  // with body "Request failed with status code 453" — that is
  // proven dead, not egress-flaky retry (peer retry also 453,
  // and cdn-only live cards listed playable then 502 on tap).
  if (/provider-cap|status code 453|\b453\b/i.test(String(text)) ||
      status === 404 || status === 410 || status === 453)
    return "dead";
  if (status === 502 || status === 503) return "retry";
  return "unknown";
}
async function cdnlivetvPlaylistState(url) {
  try {
    const r = await fetchWithTimeout(url, 2500, { maxBytes: 64 * 1024 });
    const text = await r.text().catch(() => "");
    const state = cdnlivetvStateFrom(r.status, text);
    if (state !== "unknown") return state;
    if (r.status === 502 || r.status === 503) return "retry"; // egress-flaky: peer retry
    return "unknown";
  } catch (e) {
    return "unknown";
  }
}
async function resolveCdnlivetv(ref) {
  const minted = await mintCdnlivetv(ref);
  if (!minted) return null;
  const state = await cdnlivetvPlaylistState(minted.url);
  // dead = honest fail; retry (502/503) = fail here so the
  // handler peer-egress retry answers instead.
  return state === "dead" || state === "retry" ? null : minted;
}
// Boolean-only memo (never the minted URL — tokens are minted
// fresh per click): a capped channel can free up, so 2 min TTL.
const cdnliveProbeCache = new Map();
function cdnlivetvPlayable(ref) {
  const key = String(ref || "");
  const hit = cdnliveProbeCache.get(key);
  if (hit && Date.now() - hit.ts < 120000) return hit.promise;
  const promise = (async () => {
    const minted = await mintCdnlivetv(key).catch(() => null);
    if (!minted) return true; // mint failure is unknown, not proof of cap
    return (await cdnlivetvPlaylistState(minted.url)) !== "dead";
  })();
  cdnliveProbeCache.set(key, { ts: Date.now(), promise });
  if (cdnliveProbeCache.size > 500) cdnliveProbeCache.clear();
  return promise;
}
// A match whose ONLY sources are cdnlivetv channels must not
// list as playable when every one is provider-capped: drop the
// proven-capped ones and let the match disappear honestly
// (list) / answer with no sources (single) instead of playing
// a wrong match or a captcha/popunder embed. Matches with any
// other source keep their channel servers demoted last as
// before; the verified resolve above fails a capped one
// honestly on tap. Probe deadline 3s, fail-open on timeout.
async function dropCappedCdnlivetvOnly(sources, isLive) {
  const list = sources || [];
  // Upcoming only-source matches keep their channel: a cap now
  // may clear by kickoff, and they are not playable yet anyway.
  if (!isLive || !list.length ||
      !list.every((s) => s && s.kind === "cdnlivetv"))
    return list;
  const keep = await Promise.all(list.map((s) =>
    Promise.race([
      cdnlivetvPlayable(s.ref).catch(() => true),
      new Promise((r) => setTimeout(() => r(true), 4500)),
    ])));
  return list.filter((_, i) => keep[i]);
}

// PPV's partner player (taifood-blog.asia) was cracked 1 Dec 2026:
// its mint is an open POST + a public WASM decrypt, so the
// Uppcoder service (taifood-hls) mints the signed CDN URL
// server-side and proxies the HLS (the CDN 403s any non-taifood
// browser Origin, and segments carry a fake WebP prefix the proxy
// strips). This resolver probes the service's /hls route — which
// also warms its mint cache — and hands the player the proxied
// master playlist as a plain native HLS URL. Any failure falls
// back to the taifood embed (the slug IS the embed path).
async function resolveTaifood(ref) {
  const slug = String(ref || "").replace(/^\/+|\/+$/g, "");
  if (!slug) return null;
  const url = TAIFOOD_API + "/hls?slug=" + encodeURIComponent(slug);
  try {
    const text = await fetchText(url, 15000, 512 * 1024);
    if (text && text.startsWith("#EXTM3U")) return { kind: "hls", url };
  } catch (e) {}
  return { kind: "iframe", url: "https://taifood-blog.asia/embed/" + slug };
}

/* Offside resolve (28 Dec 2026 probe, all five shapes):
   league = own player, frame-ancestors * — direct iframe would
   play but aclib popunders on click and the sandbox guard
   walls sandboxed frames, so it goes through the ad-strip
   proxy (guard+aclib removed, slug/sourceIndex carried).
   echo/aura/tim/ppv shells are frame-ancestors offside-only
   (direct iframe on our site = blank) with aclib runPop;
   unwrap the inner instead of framing the shell:
   - aura inner is referer-gated (403 site/none, 200 offside
     referer; 29 Dec 2026) and carries an auraplay HLS whose
     manifest is referer+origin-bound to frame.embedme.cfd
     (403 site origin even with embedme referer, 200 embedme
     referer+origin or no origin) — but its .image segments
     are RIFF/WebP-wrapped TS (ALPH chunk, zero TS sync) that
     only the inner's segment-decoder (WASM unwrap, ~30ms,
     TS mod188=0 proven) turns back into TS. Bare native
     mproxy = black. So unwrap shell -> inner and serve the
     inner ad-stripped: scatteramarth removed, window.open
     stubbed, CSP script-src embedme + wasm-unsafe-eval,
     <base> embedme for clappr/decoder/player scripts, shim
     routes the manifest XHR (direct 403) to mproxy with
     pref=frame.embedme.cfd/offside/<id> (mproxy then sends
     embedme Referer/Origin + browser UA), .image segments
     stay direct (ACAO *, any referer) for the decoder.
     Server kept, no ads/popunder, heartbeat proof as other
     stripped players.
   - echo inner hls.st/india/<hash> is deterministic from the
     shell hash; its manifest needs a WS playlist handshake,
     so no native route — ad-stripped inner player.
   - tim/ppv inners are not derivable (ddns code / streamer
     slug): fetch the 690B shell (CC max-age=120, ~1.4s TTFB
     measured), parse the iframe, ad-strip the inner. Inner
     host allowlisted before it reaches the player proxy. */
function offsideType(ref) {
  const p = (() => { try { return new URL(String(ref || "")).pathname; } catch { return ""; } })();
  if (/^\/embed\/echo\//.test(p)) return "echo";
  if (/^\/embed\/aura\//.test(p)) return "aura";
  if (/^\/embed\/tim\//.test(p)) return "tim";
  if (/^\/embed\/ppv\//.test(p)) return "ppv";
  if (/^\/embed\/[^/]+\/\d{4}-\d{2}-\d{2}\/[^/]+\/\d+$/.test(p)) return "league";
  return "";
}
/* Offside league PC-only extraction (2 Jan 2027 probe):
   league rows interleave normal sources with "PC only" rows
   (public API numbering = filtered player sourceIndex+1;
   e.g. Levante/Valencia 1,3,5 normal, 2,4,6 PC-only). The
   normal rows resolve via the player's WASM fetch (OSF), but
   a PC-only row carries enc: an AES-GCM blob (iv.ct, b64url)
   whose key is HMAC-SHA256(PC_BLOB_SECRET, "pcblob:"+id) —
   the league page's own pcDecrypt, secret included in the
   page. Mirror it server-side for the EXACT picked index
   (never another source/feed): fetch events/resolve for the
   slug, filter aura/ppv/tim/echo rows exactly as the player,
   decrypt, and return the direct DASH (+ClearKey) / HLS.
   The secret is parsed from the league page at runtime and
   memoised 1h (never logged/stored in the resolve cache);
   any failure — non-PC row, missing enc, decrypt/shape —
   keeps the server as the ad-stripped league embed. */
let offsidePcSecret = { ts: 0, secret: "" };
async function offsidePcBlobSecret(ref) {
  if (offsidePcSecret.secret &&
      Date.now() - offsidePcSecret.ts < 3600000)
    return offsidePcSecret.secret;
  try {
    const r = await fetchGuarded(ref,
      { headers: { "User-Agent": UA, Referer: "https://offside.st/" } },
      4000, 512 * 1024,
      (u) => u.protocol === "https:" && hostIs(u, "offside.st"));
    if (!r.ok) throw new Error("league page " + r.status);
    const html = await r.text();
    const secret = (html.match(
      /PC_BLOB_SECRET\s*=\s*'([^']{8,128})'/) || [])[1] || "";
    if (!secret) throw new Error("no pc secret");
    offsidePcSecret = { ts: Date.now(), secret };
    return secret;
  } catch {
    // Stale secret beats none: rotation is rare and a wrong
    // secret simply fails GCM auth -> iframe fallback.
    return offsidePcSecret.secret || "";
  }
}
function offsideB64UrlBytes(t) {
  const s = String(t || "");
  if (!s || s.length > 8192 || !/^[A-Za-z0-9_-]+={0,2}$/.test(s))
    return null;
  try {
    const b = Buffer.from(s.replace(/-/g, "+").replace(/_/g, "/"), "base64");
    return b.length ? b : null;
  } catch { return null; }
}
async function offsidePcDecrypt(secret, sourceId, blob) {
  const parts = String(blob || "").split(".");
  if (parts.length !== 2 || !secret) return null;
  const iv = offsideB64UrlBytes(parts[0]);
  const ct = offsideB64UrlBytes(parts[1]);
  const subtle = globalThis.crypto && globalThis.crypto.subtle;
  if (!iv || !ct || !subtle) return null;
  try {
    const enc = new TextEncoder();
    const hk = await subtle.importKey("raw", enc.encode(secret),
      { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
    const kb = await subtle.sign("HMAC", hk,
      enc.encode("pcblob:" + String(sourceId || "")));
    const ak = await subtle.importKey("raw", kb,
      { name: "AES-GCM" }, false, ["decrypt"]);
    const pt = await subtle.decrypt({ name: "AES-GCM", iv }, ak, ct);
    const obj = JSON.parse(new TextDecoder().decode(pt));
    if (!obj || !obj.url) return null;
    let key = String(obj.key || "").trim().toLowerCase();
    let kid = String(obj.kid || "").trim().toLowerCase().replace(/-/g, "");
    if (key.includes(":")) {
      const kp = key.split(":");
      if (!kid) kid = kp[0].trim().replace(/-/g, "");
      key = kp[1].trim();
    }
    return { url: String(obj.url),
      type: String(obj.type || "dash").toLowerCase(), key, kid };
  } catch { return null; }
}
async function resolveOffsidePc(ref, u) {
  const m = u.pathname.match(
    /^\/embed\/[^/]+\/\d{4}-\d{2}-\d{2}\/([^/]+)\/(\d{1,3})$/);
  if (!m) return null;
  let rawSlug = m[1];
  try { rawSlug = decodeURIComponent(rawSlug); } catch {}
  const slug = rawSlug.toLowerCase().replace(/[^\w\s-]/g, "")
    .trim().replace(/\s+/g, "-");
  const sourceIndex = Math.max(0, Number(m[2]) - 1);
  if (!slug) return null;
  const headers = { "User-Agent": UA, Referer: ref,
    Accept: "application/json" };
  const hostOk = (x) => x.protocol === "https:" && hostIs(x, "offside.st");
  const [evJson, secret] = await Promise.all([
    fetchGuarded("https://offside.st/api/v1/events/resolve?slug=" +
        encodeURIComponent(slug), { headers }, 4000, 512 * 1024, hostOk)
      .then(async (r) => (r.ok ? JSON.parse(await r.text()) : null))
      .catch(() => null),
    offsidePcBlobSecret(ref),
  ]);
  const ev = evJson && evJson.success ? evJson.data : null;
  let sources = ev && Array.isArray(ev.sources) ? ev.sources : [];
  // Player's own filter: aura/ppv/tim/echo rows are separate
  // servers in our list; league numbering counts only the rest.
  sources = sources.filter((x) => !(x && (x.aura === true ||
    x.ppv === true || x.tim === true || x.echo === true ||
    (String(x.name || "") === "Alpha" &&
      String(x.url || "").includes("/embed/aura/")) ||
    (String(x.name || "") === "Charlie" &&
      String(x.url || "").includes("/embed/ppv/")) ||
    (String(x.name || "") === "Bravo" &&
      String(x.url || "").includes("/embed/tim/")) ||
    (String(x.name || "") === "Echo" &&
      String(x.url || "").includes("/embed/echo/")))));
  if (!sources.length) {
    // Player fallback when events/resolve carries no league
    // rows: /api/v1/sources/<clean_slug> (unfiltered there).
    try {
      const r = await fetchGuarded("https://offside.st/api/v1/sources/" +
          encodeURIComponent((ev && ev.clean_slug) || slug),
        { headers }, 4000, 512 * 1024, hostOk);
      const j = r.ok ? JSON.parse(await r.text()) : null;
      if (j && Array.isArray(j.sources)) sources = j.sources;
    } catch {}
  }
  const picked = sources[sourceIndex];
  if (!picked || !picked.pc_only || !picked.enc) return null;
  const dec = await offsidePcDecrypt(secret, picked.id || "", picked.enc);
  if (!dec) return null;
  const du = parsePublicUrl(dec.url, true);
  if (!du) return null;
  const isDash = dec.type === "dash" || /\.mpd($|\?)/i.test(du.pathname + du.search);
  const isHls = dec.type === "hls" || /\.m3u8($|\?)/i.test(du.pathname + du.search);
  if (isDash && !isHls) {
    const key = /^[0-9a-f]{32}$/.test(dec.kid) &&
      /^[0-9a-f]{32}$/.test(dec.key) ? [dec.kid, dec.key] : null;
    // A kid without its key (or vice versa) cannot decrypt:
    // keep the embed instead of a black direct manifest.
    if ((dec.kid || dec.key) && !key) return null;
    return { kind: "dash", url: du.href, key };
  }
  if (isHls) return { kind: "hls", url: du.href };
  return null;
}
const offsideShellCache = new Map(); // shellUrl -> {ts, inner}
async function resolveOffside(ref) {
  const raw = String(ref || "");
  const t = offsideType(raw);
  let u;
  try { u = new URL(raw); } catch { return null; }
  if (!hostIs(u, "offside.st") || !t) return null;
  if (t === "league") {
    // PC-only row: direct DASH/HLS extraction; normal row or
    // any extraction failure keeps the ad-stripped embed.
    const pc = await resolveOffsidePc(raw, u).catch(() => null);
    return pc || { kind: "iframe", url: adStrippedPlayerUrl(raw) };
  }
  if (t === "echo") {
    const hash = u.pathname.split("/")[3] || "";
    if (!/^[a-f0-9]{16,64}$/i.test(hash)) return null;
    return { kind: "iframe", url: adStrippedPlayerUrl("https://hls.st/india/" + hash) };
  }
  if (t === "aura") {
    const id = u.pathname.split("/")[3] || "";
    if (!/^[A-Za-z0-9._-]{1,80}$/.test(id)) return null;
    // Deterministic inner (shell iframe is always
    // frame.embedme.cfd/offside/<id>); no shell fetch needed.
    // fetchStrippedPlayer sends the offside referer this host
    // requires. See WebP-segment note above: do NOT return
    // the auraplay manifest as native HLS.
    return { kind: "iframe",
      url: adStrippedPlayerUrl("https://frame.embedme.cfd/offside/" + id) };
  }
  // tim / ppv: unwrap shell -> inner, cached for the shell's
  // own max-age; resolveSourceCached dedupes concurrent taps.
  const hit = offsideShellCache.get(raw);
  if (hit && Date.now() - hit.ts < 120000)
    return hit.inner ? { kind: "iframe", url: adStrippedPlayerUrl(hit.inner) } : null;
  let inner = "";
  try {
    const body = await fetchText(raw, 4000, 65536);
    inner = (body.match(/<iframe[^>]+src=["']([^"']+)["']/i) || [])[1] || "";
  } catch (e) {}
  let ok = false;
  try {
    const iu = new URL(inner);
    const ih = iu.hostname.toLowerCase();
    ok = iu.protocol === "https:" &&
      ((t === "ppv" && ih === "streamer.st" && /^\/embed\//.test(iu.pathname)) ||
       (t === "tim" && /^[a-z0-9-]+\.ddns\.net$/.test(ih) && /^\/[A-Za-z0-9-]{4,32}$/.test(iu.pathname)));
  } catch (e) {}
  if (offsideShellCache.size >= 200 && !offsideShellCache.has(raw))
    offsideShellCache.delete(offsideShellCache.keys().next().value);
  offsideShellCache.set(raw, { ts: Date.now(), inner: ok ? inner : "" });
  return ok ? { kind: "iframe", url: adStrippedPlayerUrl(inner) } : null;
}

/* Reed Alpha direct DASH (29 Dec 2026 probe): the embed page
   carries PACKED_CANDIDATES {v, s, items[{source, provider,
   kind:"dash", kid, u, k}]} (s/u/k base64) and unlocks them
   in-browser with /embed/_assets/player_gate.wasm?v=<v>: no
   imports, salt bytes at 0x2000, each item's u then k bytes at
   0x100, unwrapBytes(len, saltLen), URL / 16-byte key read back
   at 0x3000, then Shaka ClearKey. Same unwrap server-side:
   fetch the page (capped, host-pinned), compile/cache the WASM
   by version, unwrap in page order (source/provider identity
   and failover order preserved, never surfaced — generic
   Server N only), probe each candidate manifest through the
   existing probeManifestPlayable path (CORS + kid + init/media
   + verifyClearKeyDecrypt) and return the first proven direct
   DASH. Any failure keeps the server as the ad-stripped embed.
   CPU caps: page 256KB, WASM 64KB, <=8 items, <=3 manifest
   probes, no new probe started after 7s. Memo: direct 30s,
   fallback (negative) 15s; budget-starved fallbacks uncached. */
const REED_ALPHA_POS_MS = 30000;
const REED_ALPHA_NEG_MS = 15000;
const reedAlphaMemo = new Map(); // ref -> {ts, ttl, promise}
const reedWasmMemo = new Map(); // origin|v -> {ts, ttl, promise<module|null>}
function isReedAlphaRef(ref) {
  try {
    const u = new URL(String(ref || ""));
    return u.protocol === "https:" && hostIs(u, "reedstreams.pk") &&
      /^\/embed\//.test(u.pathname);
  } catch { return false; }
}
function reedB64(value, maxChars, maxBytes) {
  const t = String(value || "");
  if (!t || t.length > maxChars || t.length % 4 === 1 ||
      !/^[A-Za-z0-9+/\-_]+={0,2}$/.test(t)) return null;
  try {
    const b = Buffer.from(t.replace(/-/g, "+").replace(/_/g, "/"), "base64");
    return b.length && b.length <= maxBytes ? b : null;
  } catch { return null; }
}
function parseReedPacked(html) {
  const text = String(html || "");
  const at = text.indexOf("PACKED_CANDIDATES");
  if (at < 0) return null;
  const start = text.indexOf("{", at);
  if (start < 0 || start - at > 64) return null;
  // Balanced-object scan (strings/escapes honoured), capped:
  // the packed blob is ~1KB; 64KB is generous headroom.
  let depth = 0, inStr = false, esc = false;
  const cap = Math.min(text.length, start + 65536);
  for (let i = start; i < cap; i++) {
    const c = text[i];
    if (inStr) {
      if (esc) esc = false;
      else if (c === "\\") esc = true;
      else if (c === '"') inStr = false;
      continue;
    }
    if (c === '"') inStr = true;
    else if (c === "{") depth++;
    else if (c === "}" && --depth === 0) {
      try { return JSON.parse(text.slice(start, i + 1)); }
      catch { return null; }
    }
  }
  return null;
}
function reedWasmModule(origin, version) {
  const key = origin + "|" + version;
  const hit = reedWasmMemo.get(key);
  if (hit && Date.now() - hit.ts < hit.ttl) return hit.promise;
  let budget = false;
  const promise = (async () => {
    try {
      const r = await fetchGuarded(
        origin + "/embed/_assets/player_gate.wasm" +
          (version ? "?v=" + encodeURIComponent(version) : ""),
        { headers: { "User-Agent": UA, Referer: origin + "/" } },
        3000, 65536,
        (u) => u.protocol === "https:" && hostIs(u, "reedstreams.pk"));
      if (!r.ok) return null;
      const bytes = Buffer.from(await r.arrayBuffer());
      if (bytes.length < 8 || bytes[0] !== 0 ||
          bytes.toString("latin1", 1, 4) !== "asm") return null;
      const mod = await WebAssembly.compile(bytes);
      // The gate needs no imports; anything else is not the
      // proven module shape — never instantiate it.
      if (WebAssembly.Module.imports(mod).length) return null;
      const exps = WebAssembly.Module.exports(mod);
      if (!exps.some((e) => e.name === "memory" && e.kind === "memory") ||
          !exps.some((e) => e.name === "unwrapBytes" && e.kind === "function"))
        return null;
      return mod;
    } catch (e) {
      budget = !!(e && e.code === "SUB_BUDGET");
      return null;
    }
  })();
  if (reedWasmMemo.size >= 8 && !reedWasmMemo.has(key))
    reedWasmMemo.delete(reedWasmMemo.keys().next().value);
  const entry = { ts: Date.now(), ttl: REED_ALPHA_NEG_MS, promise };
  reedWasmMemo.set(key, entry);
  promise.then((mod) => {
    if (reedWasmMemo.get(key) !== entry) return;
    entry.ts = Date.now();
    // Versioned URL (upstream max-age=86400): compiled module
    // memoised 1h; failures negative-cached briefly, except a
    // subrequest-budget refusal, which proves nothing.
    entry.ttl = mod ? 3600000 : budget ? 0 : REED_ALPHA_NEG_MS;
  }).catch(() => {});
  return promise;
}
async function unwrapReedCandidates(packed, origin) {
  if (!packed || !Array.isArray(packed.items) || !packed.items.length)
    return null;
  const version = String(packed.v == null ? "" : packed.v);
  if (version && !/^[A-Za-z0-9._-]{1,32}$/.test(version)) return null;
  const salt = reedB64(packed.s, 128, 64);
  if (!salt || salt.length < 8) return null;
  const mod = await reedWasmModule(origin, version);
  if (!mod) return null;
  // Fresh instance per resolve: memory holds salt/input/output,
  // a shared instance would race concurrent unwraps.
  const inst = await WebAssembly.instantiate(mod, {});
  const ex = inst.exports;
  if (!ex || typeof ex.unwrapBytes !== "function" || !ex.memory) return null;
  let mem = new Uint8Array(ex.memory.buffer);
  if (mem.length < 0x4000) return null;
  mem.set(salt, 0x2000);
  const out = [];
  const seen = new Set();
  // Page order, u then k per item, exactly as the player does
  // (the gate may chain state across calls); identity/dedupe
  // and validation happen after unwrapping, and only a probed
  // candidate is ever returned, so a desynced unwrap cannot
  // surface as a wrong stream.
  for (const item of packed.items.slice(0, 8)) {
    if (!item || typeof item !== "object") continue;
    const ub = reedB64(item.u, 2048, 1024);
    const kb = item.k ? reedB64(item.k, 128, 64) : null;
    let url = "", keyHex = "";
    try {
      if (ub) {
        mem = new Uint8Array(ex.memory.buffer);
        mem.set(ub, 0x100);
        const ul = ex.unwrapBytes(ub.length, salt.length);
        mem = new Uint8Array(ex.memory.buffer);
        if (Number.isInteger(ul) && ul > 0 && ul <= 2048 &&
            0x3000 + ul <= mem.length)
          url = new TextDecoder("utf-8", { fatal: true })
            .decode(mem.slice(0x3000, 0x3000 + ul));
      }
      if (kb) {
        mem = new Uint8Array(ex.memory.buffer);
        mem.set(kb, 0x100);
        const kl = ex.unwrapBytes(kb.length, salt.length);
        mem = new Uint8Array(ex.memory.buffer);
        if (kl === 16 && 0x3000 + 16 <= mem.length)
          keyHex = Buffer.from(mem.slice(0x3000, 0x3000 + 16))
            .toString("hex");
      }
    } catch { continue; }
    const itemKind = String(item.kind || "").toLowerCase();
    if (!url || (itemKind && itemKind !== "dash" && itemKind !== "hls")) continue;
    const kid = String(item.kid || "").replace(/-/g, "").toLowerCase();
    if (kid && !/^[0-9a-f]{32}$/.test(kid)) continue;
    if (!!kid !== !!keyHex) continue; // ClearKey pair or neither
    const u = parsePublicUrl(url, true);
    const isDash = u && /\.mpd($|\?)/i.test(u.pathname + u.search);
    const isHls = u && /\.m3u8($|\?)/i.test(u.pathname + u.search);
    if (!u || (!isDash && !isHls)) continue;
    const source = String(item.source || "").slice(0, 80);
    const provider = String(item.provider || "").slice(0, 80);
    const identity = source + "|" + provider + "|" + kid + "|" + u.href;
    if (seen.has(identity)) continue;
    seen.add(identity);
    out.push({ url: u.href, kid, keyHex, source, provider,
      kind: isDash ? "dash" : "hls" });
  }
  return out.length ? out : null;
}
function reedBudgetLow(need) {
  const ctx = subCtx();
  if (!ctx || !IS_WORKER) return false;
  const root = ctx._root || ctx;
  const cap = ctx.optional ? root.limit - SUB_RESERVE
    : ctx.useReserve ? root.limit : root.limit - SUB_PEER_RESERVE;
  return root.used + need > cap;
}
async function resolveReedAlphaFresh(ref) {
  const fallback = { kind: "iframe", url: adStrippedPlayerUrl(ref) };
  const t0 = Date.now();
  // Page + WASM + manifest/segment probe needs ~8 subrequests;
  // starved optional (list-probe) budget keeps the embed server
  // uncached instead of negative-caching a quota artefact.
  if (reedBudgetLow(8)) return { val: fallback, cache: false };
  try {
    const origin = new URL(ref).origin;
    const r = await fetchGuarded(ref,
      { headers: { "User-Agent": UA, Referer: "https://balenshah.tech/" } },
      3500, 262144,
      (u) => u.protocol === "https:" && hostIs(u, "reedstreams.pk"));
    if (!r.ok) return { val: fallback, cache: true };
    const packed = parseReedPacked(await r.text());
    const candidates = packed
      ? await unwrapReedCandidates(packed, origin).catch(() => null)
      : null;
    if (!candidates) return { val: fallback, cache: !reedBudgetLow(1) };
    // Candidate probes parallel, cap 4 (§5); first good in
    // candidate order wins, no sequential probe chain.
    const probed = await mapLimit(candidates.slice(0, 4), 4, async (cand) => {
      const p = await probeManifestPlayable(cand.url,
        { k: cand.kid, s: cand.keyHex }).catch(() => null);
      return p && p.v === "good" ? cand : null;
    });
    const cand = probed.find(Boolean);
    if (cand)
      return { cache: true, val: { kind: cand.kind || "dash", url: cand.url,
        ...(cand.kind === "dash"
          ? { key: cand.kid ? [cand.kid, cand.keyHex] : null } : {}) } };
    return { val: fallback, cache: !reedBudgetLow(1) };
  } catch (e) {
    return { val: fallback, cache: !(e && e.code === "SUB_BUDGET") };
  }
}
function resolveReedAlpha(ref) {
  const key = String(ref || "");
  const hit = reedAlphaMemo.get(key);
  if (hit && Date.now() - hit.ts < hit.ttl)
    return hit.promise.then((v) => JSON.parse(JSON.stringify(v)));
  const entry = { ts: Date.now(), ttl: REED_ALPHA_POS_MS, promise: null };
  entry.promise = resolveReedAlphaFresh(key).then(({ val, cache }) => {
    if (reedAlphaMemo.get(key) === entry) {
      entry.ts = Date.now();
      entry.ttl = cache
        ? (val.kind === "dash" ? REED_ALPHA_POS_MS : REED_ALPHA_NEG_MS)
        : 0;
    }
    return val;
  });
  if (reedAlphaMemo.size >= 200 && !reedAlphaMemo.has(key))
    reedAlphaMemo.delete(reedAlphaMemo.keys().next().value);
  reedAlphaMemo.set(key, entry);
  return entry.promise.then((v) => JSON.parse(JSON.stringify(v)));
}

async function resolveS4u(ref) {
  // Click-time: ask sports4u for the event's current streams and
  // take the best playable one. data.best is the provider's own
  // top pick; otherwise the groups' streams in order, health
  // "good" first. The streamUrl is their proxied HLS path — the
  // absolute URL 302s to their edge, which serves CORS *.
  const id = String(ref || "").trim();
  if (!/^[a-z0-9]+:[a-z0-9:._-]{1,120}$/i.test(id)) return null;
  let data = null;
  try {
    const r = await fetchGuarded(
      S4U_API + "/events/" + encodeURIComponent(id) + "/watch",
      { headers: { "User-Agent": UA, Referer: S4U_ORIGIN + "/" } },
      4000,
      512 * 1024
    );
    if (!r.ok) return null;
    data = JSON.parse(await r.text());
  } catch (e) {
    return null;
  }
  const d = data && data.data;
  if (!d || d.ended) return null;
  const pick = (s) =>
    s && typeof s.streamUrl === "string" && s.streamUrl.startsWith("/watch/")
      ? { kind: "hls", url: S4U_ORIGIN + s.streamUrl }
      : null;
  const best = pick(d.best);
  if (best) return best;
  const all = [];
  for (const g of d.groups || []) for (const s of g.streams || []) all.push(s);
  all.sort((a, b) => {
    const ga = a && a.health && a.health.status === "good" ? 0 : 1;
    const gb = b && b.health && b.health.status === "good" ? 0 : 1;
    return ga - gb;
  });
  for (const s of all) {
    const got = pick(s);
    if (got) return got;
  }
  return null;
}

let tap4ApiFailUntil = 0; // CF-403 negative cache for tap4 /api/event
async function resolveSource(kind, ref, iframeUrl) {
  switch (kind) {
    case "tvapp": {
      // Native HLS; segments PNG/WebP-prefixed TS (StripLoader).
      // Manifest-probed first: a dead id fails honestly here
      // instead of handing the player a 404 playlist.
      if (!/^\d{1,12}$/.test(String(ref || ""))) return null;
      if (!(await nativeManifestOk("tvapp", String(ref)))) return null;
      return { kind: "hls", url: PLAYER_PROXY_BASE + "/api/sources?tvplay=1&id=" + encodeURIComponent(ref), strip: true }; // sv191 Azure segment proxy+strip
    }
    case "footybite": {
      if (!/^\d{1,12}$/.test(String(ref || ""))) return null;
      if (!(await nativeManifestOk("footybite", String(ref)))) return null;
      return { kind: "hls", url: FB_API + "/stream?id=" + encodeURIComponent(ref) };
    }
    case "cdnlivetv":
      return resolveCdnlivetv(ref);
    case "zico":
      return resolveZicotv(ref, iframeUrl);
    case "sf":
      return resolveStreamfree(ref, iframeUrl);
    case "pit":
      return resolvePitsport(ref);
    case "bintv":
      return resolveBintv(ref);
    case "s4u":
      return resolveS4u(ref);
    case "livetv":
      return resolveLivetv(ref);
    case "taifood":
      return resolveTaifood(ref);
    case "offside":
      return resolveOffside(ref);
    case "aura": {
      // Admin inner only, host/path pinned; player proxy strips
      // the scatter script (no ads/popunder route).
      if (!/^https:\/\/clappr\.embedme\.cfd\/clappr\/espn-\d+$/.test(String(ref || "")))
        return null;
      return { kind: "iframe", url: adStrippedPlayerUrl(String(ref)) };
    }
    case "fx1": {
      // PP direct unwrap: native HLS via the Azure-pinned
      // ?fxplay=1 minting manifest proxy (see mintFx1Manifest).
      // Pure transform here — no mint, no token in this
      // response, prefetch/race-safe on either egress; the
      // ad-stripped player route stays for papi/player hits.
      const url = fx1PlayUrl(ref);
      return url ? { kind: "hls", url } : null;
    }
    case "fx2": {
      // Raw rigiy wrapper: ads inside + inner 403 referer-locked.
      // Keep the server, play through the ad-strip proxy. When
      // the wrapper names a known ad-shell inner, resolve to
      // that inner ad-stripped directly: stream=1..4 rows that
      // share one inner then resolve to the identical URL
      // (duplicate-inner dedupe at resolve; servers all kept).
      // Unknown inners keep the wrapper route untouched.
      if (!ref || isLandingEmbedUrl(ref)) return null;
      try {
        const html = await fetchText(String(ref), 2500, 262144);
        const flat = html.replace(/\\\//g, "/").replace(/&amp;/g, "&");
        const inners = [...flat.matchAll(/<iframe[^>]+src=["']([^"']+)["']/gi)]
          .map((m) => { try { return new URL(m[1], String(ref)).href; } catch { return ""; } })
          .filter((u) => u && parsePublicUrl(u, true) && !isLandingEmbedUrl(u));
        const inner = inners.find((u) => isAdShellEmbed(u));
        if (inner) return { kind: "iframe", url: adStrippedPlayerUrl(inner) };
      } catch (e) {}
      return { kind: "iframe", url: adStrippedPlayerUrl(String(ref)) };
    }
    case "ppv": {
      if (isLandingEmbedUrl(ref)) return null; // homepage, fail over
      // A ppv entry whose ref is the taifood partner player is
      // NOT embed-only: resolveTaifood mints a native HLS for
      // the same match (the list builder already adds it as a
      // separate taifood server, but a tap on THIS server should
      // get the direct stream too, not the ad embed — and since
      // 6 Dec the taifood player refuses sandboxed iframes, so
      // its embed is now the worst route, not a fallback).
      // Extract the slug and resolve it the taifood way. Any
      // other ppv ref keeps the embed route below.
      const tfM = /^https?:\/\/taifood-blog\.asia\/embed\/(.+)$/i.exec(String(ref || ""));
      if (tfM) return resolveTaifood(tfM[1]);
      // Offside native player (SportivoNow): keep the server,
      // strip its aclib popunder through the player proxy.
      // streamer.st/hls.st inners stay direct (slug in pathname).
      if (ref && /\/\/(www\.)?offside\.st\//i.test(String(ref)))
        return { kind: "iframe", url: adStrippedPlayerUrl(ref) };
      return ref && String(ref).startsWith("http")
        ? { kind: "iframe", url: String(ref) }
        : null;
    }
    case "reed":
      // Alpha (reedstreams.pk/embed) unwraps to direct DASH +
      // ClearKey server-side (resolveReedAlpha), falling back
      // to the ad-stripped embed; streamer.st/hls.st keep the
      // direct embed route ppv already uses for the identical
      // streamer.st shell (site first-click shield, no
      // sandbox — proxying it is unproven: the shell reads
      // the match slug from location.pathname).
      if (!ref || !String(ref).startsWith("http") || isLandingEmbedUrl(ref)) return null;
      if (isReedAlphaRef(ref)) return resolveReedAlpha(ref);
      return { kind: "iframe",
        url: /\/\/reedstreams\.pk\/embed\//i.test(String(ref)) ? adStrippedPlayerUrl(ref) : String(ref) };
    case "falcon": {
      if (!ref || !String(ref).startsWith("http") || isLandingEmbedUrl(ref)) return null;
      // Kingdome: direct HLS strip proxy when the segment
      // family proves PNG/TS, else ad-stripped embed inside.
      if (kingChannel(ref)) return resolveKingdome(String(ref));
      // Embdlol slug is the pit watchId: browser-mint contract
      // ({kind:"pit",watchId,iframe}) instead of the raw
      // plum/sandbox-guard embed.
      const embM = String(ref).match(
        /^https:\/\/(?:www\.)?embdlol\.st\/embed\/([A-Za-z0-9_-]{1,128})$/);
      if (embM) return { kind: "pit", watchId: embM[1], iframe: String(ref) };
      // Strmfree embed carries the sf stream key (+quality
      // suffix): same resolver as kind "sf" (proxy HLS or
      // ad-stripped embed, never raw aclib).
      const sfM = String(ref).match(
        /^https:\/\/(?:www\.)?strmfree\.st\/embed\/[A-Za-z0-9_-]{1,32}\/([A-Za-z0-9._-]{1,160})$/);
      if (sfM) {
        const key = sfM[1].replace(/\d{3,4}p$/i, "");
        if (key) return resolveStreamfree(key, String(ref));
      }
      if (/^https:\/\/(www\.)?falconstreams\.st\/live\//.test(String(ref))) {
        try {
          const html = await fetchText(String(ref), 3000, 1024 * 1024);
          const un = html.replace(/\\"/g, '"').replace(/\\\//g, "/");
          const hls = un.match(/https:[^" ]+\.m3u8[^" ]*/);
          if (hls) return { kind: "hls", url: hls[0] };
          const srcs = [...un.matchAll(/"(?:iframeStreams|directStreams)"\s*:\s*\[([^\]]*)\]/g)]
            .flatMap((m) => [...m[1].matchAll(/"src"\s*:\s*"(https:[^"]+)"/g)].map((x) => x[1]))
            .filter((r) => !isLandingEmbedUrl(r));
          if (srcs.length) { const u = srcs[0];
            // Known families get their direct/native route
            // (kingdome strip proxy, embdlol pit mint, strmfree
            // sf), not a wrapped iframe of the embed.
            if (kingChannel(u) ||
                /^https:\/\/(?:www\.)?(?:embdlol|strmfree)\.st\/embed\//.test(u))
              return resolveSource("falcon", u);
            return { kind: "iframe", url: isAdShellEmbed(u) ? adStrippedPlayerUrl(u) : u }; }
        } catch (e) {}
        // Streams not filled in page data yet (30 Dec 2026: live
        // Illinois falcon-only match failed outright). Their own
        // match page player fills client-side, so hand the browser
        // the match page through the ad-strip proxy instead of
        // failing the only server. Fix, never hide.
        return { kind: "iframe", url: adStrippedPlayerUrl(String(ref)) };
      }
      return { kind: "iframe", url: isAdShellEmbed(ref) ? adStrippedPlayerUrl(ref) : String(ref) };
    }
    case "tap4": {
      // Tap4Sport event API (CF may 403 datacentre; then null and
      // FCFS fails over, server kept in list). Parse streamer/
      // indianservers HLS or embed from JSON text. A CF 403 is
      // egress-wide, not per-event: negative-cache the attempt
      // for 5 min so every tap/probe does not re-pay it.
      try {
        if (Date.now() < tap4ApiFailUntil) throw new Error("HTTP 403 (cached)");
        const data = await fetchJson("https://tap4sport.st/api/event?id=" + encodeURIComponent(String(ref||"")), 3000);
        const txt = JSON.stringify(data || {});
        const hls = /https:[^" ]+\.m3u8[^" ]*/.exec(txt.replace(/\\//g, "/"));
        if (hls) return { kind: "hls", url: hls[0] };
        const emb = /https:\/\/(?:streamer\.st|hls\.st)[^" ]*/.exec(txt.replace(/\\//g, "/"));
        if (emb) { const u = emb[0]; return { kind: "iframe", url: isAdShellEmbed(u) ? adStrippedPlayerUrl(u) : u }; }
      } catch (e) {
        if (/\b403\b/.test(String((e && e.message) || e)))
          tap4ApiFailUntil = Date.now() + 5 * 60 * 1000;
      }
      // Server egress CF-403s; browser passes (Chrome-proven
      // picture, no ads/popunder). Match page plays in-site.
      if (/^[a-z0-9][a-z0-9-]{2,159}$/.test(String(ref || "")))
        return { kind: "iframe",
          url: adStrippedPlayerUrl("https://tap4sport.st/match/" + ref) };
      return null;
    }
    case "huri":
    case "dami":
      // Keep the server, strip its ads: ondemand/damitv shells
      // play through the ad-stripped player proxy above (ADEX
      // verify/popunder removed, CSP blocks ad frames). Other
      // huri/dami refs keep the direct embed route.
      if (!ref || !String(ref).startsWith("http") || isLandingEmbedUrl(ref)) return null;
      return { kind: "iframe",
        url: isAdShellEmbed(ref) ? adStrippedPlayerUrl(ref) : String(ref) };
    case "fly":
    case "iframe":
      if (isLandingEmbedUrl(ref)) return null; // homepage, fail over
      if (ref && String(ref).startsWith("http") && (await probeEmbedUrl(String(ref)))) return null;
      // No direct link is exposed for these (see header notes) —
      // the embed is the only route. kind "iframe" ref IS the full
      // embed URL (DaddyLive family); without this case it fell to
      // default -> null -> 502, so every iframe server button
      // (e.g. Server 7 FHD) failed on tap. Fixed 6 Dec 2026.
      return ref && String(ref).startsWith("http")
        ? { kind: "iframe", url: String(ref) }
        : null;
    case "hls":
      return { kind: "hls", url: String(ref) };
    case "dash":
      return { kind: "dash", url: String(ref) };
    default:
      return null;
  }
}

/* Resolve dedupe + short cache (26 Dec 2026, parallel speed):
   a tap race + retry + list-probe could mint the same source
   several times at once (dami transform alone measured
   0.6-1.3s of pure RTT; native mints chain fetches).
   Concurrent identical resolves share ONE mint; the result
   is then reused briefly — deterministic embed/transform
   kinds 60s, minted native kinds 5s (inside token life;
   the player re-resolves on refresh), failures 3s so a
   burst does not stampede but recovery is fast. Downstream
   stays no-store; papi/player tickets are not this path.
   Servers kept, ad-strip routing unchanged. */
const resolveCache = new Map(); // key -> {ts, ttl, val}
const resolveInflight = new Map(); // key -> Promise<val>
function resolveTtlMs(kind, val) {
  if (!val) return 3000;
  // Egress-flaky minted answers are not segment-proven here:
  // never cache them (peer retry must see a fresh mint).
  if ((kind === "cdnlivetv" || kind === "bintv") &&
      (val.kind === "hls" || val.kind === "dash")) return 0;
  // fx1 resolve is a deterministic ?fxplay=1 transform (the
  // PP mint happens at playlist fetch on Azure, signed URL
  // memoised there only) — cacheable like offside; no token,
  // pass or manifest ever enters this cache.
  if (["huri", "dami", "hls", "dash", "fx1", "fx2", "tvapp", "footybite"].includes(kind)) return 60000; // tvapp/footybite URL is id-only; mint happens on playlist fetch
  // Offside league PC extraction returns a minted DASH/HLS +
  // ClearKey: 30s like reed direct; iframe fallback 60s.
  if (kind === "offside")
    return (val.kind === "dash" || val.kind === "hls") ? 30000 : 60000;
  if (kind === "reed") return (val.kind === "dash" || val.kind === "hls") ? 30000 : 15000; // Alpha direct vs negative-cached embed fallback
  // falcon/tap4 iframe resolves are deterministic (match page /
  // ad-stripped embed): 60s like other deterministic kinds.
  // A minted HLS from either keeps the shorter window below.
  if ((kind === "falcon" || kind === "tap4") && val.kind === "iframe") return 60000;
  // Kingplay URL is a ch-only transform (token mint + signed
  // segments happen at playlist fetch on Azure): 60s.
  if (kind === "falcon" && val.kind === "hls" &&
      /[?&]kingplay=1(&|$)/.test(String(val.url || ""))) return 60000;
  if (kind === "falcon" && val.kind === "pit") return 60000;
  if (["iframe", "fly"].includes(kind)) return 30000; // ppv may mint (taifood): 5s below
  // sf embed/proxy URLs are deterministic per ref (not signed):
  // 60s cache so repeat taps/races skip the mint legs. A minted
  // external link keeps the short window below. Pit pre-video
  // programme page: 15s, so kickoff flips to the real embed fast.
  if (kind === "sf" && (val.kind === "iframe" ||
      /\/sf-api\/playlist/.test(String(val.url || "")))) return 60000;
  if (kind === "pit" && val.kind === "iframe") return 15000;
  return 5000;
}
async function resolveSourceCached(kind, ref, iframeUrl) {
  const key = kind + "|" + String(ref || "") + "|" + String(iframeUrl || "");
  const hit = resolveCache.get(key);
  if (hit && Date.now() - hit.ts < hit.ttl)
    return hit.val ? JSON.parse(JSON.stringify(hit.val)) : null;
  if (resolveInflight.has(key)) {
    const shared = await resolveInflight.get(key).catch(() => null);
    return shared ? JSON.parse(JSON.stringify(shared)) : null;
  }
  const work = (async () => {
    let val = null;
    try { val = await resolveSource(kind, ref, iframeUrl); } catch { val = null; }
    // Sandbox-warning / ad-shell embeds never reach the player raw,
    // whichever resolver produced them (reed hls.st/streamer.st,
    // iframe-kind ondemand/offside/matchora, sf/pit/bintv fallback
    // shells...): keep the server, strip ads via the player proxy.
    // Auto race and manual tap both resolve through here, so both
    // get the identical proxied embed. Safe/direct embeds untouched.
    if (val && val.kind === "iframe" && val.url && isAdShellEmbed(val.url))
      val = { kind: "iframe", url: adStrippedPlayerUrl(val.url) };
    if (resolveCache.size >= 500 && !resolveCache.has(key))
      resolveCache.delete(resolveCache.keys().next().value);
    resolveCache.set(key, { ts: Date.now(), ttl: resolveTtlMs(kind, val), val });
    return val;
  })();
  resolveInflight.set(key, work);
  try {
    const val = await work;
    return val ? JSON.parse(JSON.stringify(val)) : null;
  } finally { resolveInflight.delete(key); }
}

// --- upstream collectors -------------------------------------------
// Each returns an array of candidate entries:
// { home, away, league, sport, startTs, status, src: {kind, ref, quality} }

async function collectTvapp(home, away, listMode) {
  if (listMode) {
    const data = await fetchJson(TVAPP_API + "/matches");
    const arr = Array.isArray(data) ? data : data.matches || [];
    const out = [];
    for (const m of arr) {
      const teams = splitVs(m.title || "");
      if (!teams) continue;
      let startTs = typeof m.date === "number" ? Math.floor(m.date / 1000) : null;
      const endsAt = typeof m.endsAt === "number" ? Math.floor(m.endsAt / 1000) : null;
      let status = startTs ? statusFor(startTs, endsAt, m.category || m.tagLeague) : "live";
      if (startTs && !status) continue; // too far out or finished
      if (status === "live") {
        // TVApp's endsAt is a padded window (NFL +4h), so a
        // finished match can still read "live" — verify it.
        const v = await verifyTvapp(
          teams.home,
          teams.away,
          m.category || "",
          m.tagLeague || ""
        );
        if (v === null) continue; // full time on ESPN — drop
        if (v !== "keep") {
          status = v.status;
          if (v.startTs) startTs = v.startTs;
        }
      }
      out.push({
        home: teams.home,
        away: teams.away,
        league: String(m.tagLeague || ""),
        sport: String(m.category || ""),
        startTs,
        status,
        ...entryLogos(m.poster || m.thumbnail || m.image, m.home_logo || m.homeLogo, m.away_logo || m.awayLogo),
        ...(scoreFrom(m) || {}),
        _popular: numOrNull(m.viewers ?? m.popular ?? m.watching) || undefined,
        src: { kind: "tvapp", ref: String(m.id), quality: "1080p" },
      });
    }
    return out;
  }
  const q =
    "?home=" + encodeURIComponent(home) + "&away=" + encodeURIComponent(away);
  let data = await fetchJson(TVAPP_API + "/find" + q).catch(() => null); // 404 = variant miss, fall through to catalogue scan
  if (!data || !data.id) {
    // /find misses name variants ("rennes" for its own
    // "Stade Rennais vs Brest") — scan the catalogue with the
    // variant-aware pair matcher instead of returning nothing.
    const list = await fetchJson(TVAPP_API + "/matches");
    const arr = Array.isArray(list) ? list : (list && list.matches) || [];
    data = arr.find((m) => {
      const t = splitVs(m.title || "");
      return t && ((namesMatch(t.home, home) && namesMatch(t.away, away)) ||
        (namesMatch(t.home, away) && namesMatch(t.away, home)));
    }) || null;
    if (!data || !data.id) return [];
  }
  // Never trust /find blindly (6 Dec 2026): its fuzzy match can
  // return a different fixture's id. The response carries the
  // title — both teams must be in it (either orientation).
  if (data.title && !titleMatches(data.title, home, away) &&
      !titleMatches(data.title, away, home)) return [];
  let startTs = typeof data.date === "number" ? Math.floor(data.date / 1000) : null;
  const endsAt = typeof data.endsAt === "number" ? Math.floor(data.endsAt / 1000) : null;
  let status = startTs ? statusFor(startTs, endsAt, data.category || data.tagLeague) : "live";
  if (startTs && !status) return [];
  if (status === "live") {
    // Same ESPN guard as list mode (TVApp's endsAt is padded).
    const v = await verifyTvapp(
      home,
      away,
      data.category || "",
      data.tagLeague || ""
    );
    if (v === null) return []; // full time on ESPN — drop
    if (v !== "keep") {
      status = v.status;
      if (v.startTs) startTs = v.startTs;
    }
  }
  return [
    {
      home,
      away,
      league: String(data.tagLeague || ""),
      sport: String(data.category || ""),
      startTs,
      status,
      ...entryLogos(data.poster || data.thumbnail || data.image, data.home_logo || data.homeLogo, data.away_logo || data.awayLogo),
      ...(scoreFrom(data) || {}),
      _popular: numOrNull(data.viewers ?? data.popular ?? data.watching) || undefined,
      src: { kind: "tvapp", ref: String(data.id), quality: "1080p" },
    },
  ];
}

// League name carried in a Footybite raw title ("LIVE Serie A
// Inter vs Genoa Watch") — longest names first so "Serie A" does
// not lose to a shorter hit. Returns the league key or null.
function fbLeagueOf(rawTitle) {
  const t = String(rawTitle || "").toLowerCase();
  const names = Object.keys(FB_LEAGUE_TO_ESPN).sort(
    (a, b) => b.length - a.length
  );
  for (const n of names) if (t.includes(n)) return n;
  return null;
}

// ESPN scoreboard dates (UTC, YYYYMMDD): yesterday, today,
// tomorrow. A live match sits on today's or yesterday's board
// (late UTC kickoffs); a soon match on today's or tomorrow's.
function espnDates() {
  const out = [];
  const d = new Date();
  for (let off = -1; off <= 1; off++) {
    const t = new Date(
      Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + off)
    );
    out.push(t.toISOString().slice(0, 10).replace(/-/g, ""));
  }
  return out;
}

// ESPN scoreboards for one scoreboard path ("soccer/eng.1",
// "football/nfl", "basketball/nba", ...), memoized 60s per path
// so several entries sharing a board share one fetch round.
// Returns only boards that actually loaded (events array).
const espnCache = {};
const espnInFlight = {};
async function espnBoards(path) {
  const now = Date.now();
  const hit = espnCache[path];
  // 30s (was 60s): serve-time FT revalidation must see a
  // full-time flip within one snapshot TTL, not two.
  if (hit && now - hit.at < 30000) return hit.boards;
  if (espnInFlight[path]) return espnInFlight[path];
  const p = (async () => {
    const dates = IS_WORKER ? espnDates().slice(1, 2) : espnDates();
    const boards = await withOptionalSub(() => Promise.all(
      dates.map((dt) =>
        fetchJson(`${ESPN_API}/${path}/scoreboard?dates=${dt}`, 3000).catch(
          () => null
        )
      )
    ));
    const ok = boards.filter((b) => b && Array.isArray(b.events));
    espnCache[path] = { at: Date.now(), boards: ok };
    return ok;
  })();
  espnInFlight[path] = p;
  try { return await p; } finally { delete espnInFlight[path]; }
}

// Find an ESPN event for home vs away across fetched boards.
// ESPN names events "Away at Home" — titleMatches is order-free,
// so that is fine.
function espnFindEvent(boards, home, away) {
  for (const b of boards) {
    for (const ev of b.events) {
      if (titleMatches(String(ev.name || ""), home, away)) return ev;
    }
  }
  return null;
}

// Verify one dateless Footybite entry against ESPN.
// Returns {status, startTs} to use, null to drop the entry, or
// "keep" to leave it as-is (league unmapped, or ESPN unreachable).
const fbVerifyCache = new Map(); // pair|league -> {at, v} (45s)
async function verifyFootybite(home, away, rawTitle) {
  const cacheKey = norm(home) + "|" + norm(away) + "|" + (fbLeagueOf(rawTitle) || "");
  const hit = fbVerifyCache.get(cacheKey);
  if (hit && Date.now() - hit.at < 45000) return hit.v;
  const v = await verifyFootybiteFresh(home, away, rawTitle);
  if (fbVerifyCache.size >= 500) fbVerifyCache.clear();
  fbVerifyCache.set(cacheKey, { at: Date.now(), v });
  return v;
}
async function verifyFootybiteFresh(home, away, rawTitle) {
  const league = fbLeagueOf(rawTitle);
  if (!league) return "keep";
  const slug = FB_LEAGUE_TO_ESPN[league];
  if (!slug) return "keep";
  const boards = await espnBoards("soccer/" + slug);
  if (!boards.length) return "keep"; // ESPN unreachable: fail open
  const ev = espnFindEvent(boards, home, away);
  if (!ev) {
    // A healthy board for this league on all three days has no
    // such fixture: no evidence it is live (or even near). For
    // guessy slugs the fixture may sit under another slug, so
    // absence alone is not enough to drop it there.
    if (FB_ESPN_GUESSY[slug]) return "keep";
    return null;
  }
  const state = ((ev.status || {}).type || {}).state || "";
  if (state === "post") return null; // full time — drop
  if (state === "in") return { status: "live", startTs: null };
  if (state === "pre") {
    const ts = ev.date ? Math.floor(Date.parse(ev.date) / 1000) : null;
    if (!ts) return "keep";
    const s = statusFor(ts, null);
    if (!s) return null; // too far out — same skip rule as elsewhere
    return { status: s, startTs: ts };
  }
  return "keep"; // unknown state — fail open
}

// --- TVApp staleness guard (ESPN cross-check) -----------------------
// Same class as the Footybite freeze (round 3), different cause:
// TVApp's own endsAt is a fixed padded window per category (NFL
// +4h, NBA/NHL +3h, soccer +2.5h/3h — verified 1 Dec 2026 from
// the live /matches feed), while real games end sooner (an NFL
// game runs ~3h05m). statusFor trusts endsAt, so a finished
// match stays listed LIVE until the window runs out: Panthers
// vs Buccaneers finished 38-20 at ~10:05 NPT on 1 Dec 2026, yet
// the aggregator still returned status "live" at 10:55 NPT,
// because TVApp's endsAt is kickoff + 4h (11:00 NPT). The
// round-3 guard never sees TVApp entries — they carry a startTs.
// So a TVApp entry that statusFor calls "live" is verified
// against ESPN's scoreboard for its sport before it is listed:
// a full-time fixture is dropped, an in-progress one is kept,
// a scheduled one becomes upcoming with ESPN's kickoff. A
// fixture ESPN cannot find is KEPT (fail-open): the entry may
// be a college game under the same category, or a league ESPN
// does not cover — dropping a genuinely live match is worse
// than a stale card. ESPN unreachable is also fail-open.
// TVApp categories map to one pro board each; when the pro
// board has no such fixture, the college board is tried next
// (NCAA games share the category). Soccer maps via tagLeague
// ("Premier League Streams" -> eng.1); entries with no
// tagLeague stay unverified.
const TVAPP_CATEGORY_TO_ESPN = {
  "american-football": "football/nfl",
  basketball: "basketball/nba",
  hockey: "hockey/nhl",
};
const TVAPP_SOCCER_LEAGUE_TO_ESPN = {
  "premier league": "soccer/eng.1",
  laliga: "soccer/esp.1",
  "la liga": "soccer/esp.1",
  "serie a": "soccer/ita.1",
  bundesliga: "soccer/ger.1",
  "ligue 1": "soccer/fra.1",
  mls: "soccer/usa.1",
};
// Pro board -> college board, tried when the pro board has no
// such fixture. Both slugs verified live 1 Dec 2026 (200 +
// events array).
const TVAPP_COLLEGE_FALLBACK = {
  "football/nfl": "football/college-football",
  "basketball/nba": "basketball/mens-college-basketball",
};

// ESPN scoreboard paths to try for a TVApp entry, pro first
// then college. Empty when the entry cannot be mapped.
function tvappEspnPaths(category, tagLeague) {
  const cat = String(category || "")
    .toLowerCase()
    .trim();
  if (TVAPP_CATEGORY_TO_ESPN[cat]) {
    const pro = TVAPP_CATEGORY_TO_ESPN[cat];
    const fb = TVAPP_COLLEGE_FALLBACK[pro];
    return fb ? [pro, fb] : [pro];
  }
  if (cat === "football" || cat === "soccer") {
    const tag = String(tagLeague || "").toLowerCase();
    const names = Object.keys(TVAPP_SOCCER_LEAGUE_TO_ESPN).sort(
      (a, b) => b.length - a.length
    );
    for (const n of names) {
      if (tag.includes(n)) return [TVAPP_SOCCER_LEAGUE_TO_ESPN[n]];
    }
  }
  return [];
}

// Verify one TVApp entry that statusFor calls "live" against
// ESPN. Returns {status, startTs} to use, null to drop the
// entry, or "keep" to leave it as-is (unmapped, not found on
// any tried board, or ESPN unreachable).
async function verifyTvapp(home, away, category, tagLeague) {
  const paths = tvappEspnPaths(category, tagLeague);
  if (!paths.length) return "keep";
  for (const path of paths) {
    const boards = await espnBoards(path);
    if (!boards.length) continue; // this board unreachable: try next
    const ev = espnFindEvent(boards, home, away);
    if (!ev) continue; // not on this board: try the next path
    const state = ((ev.status || {}).type || {}).state || "";
    if (state === "post") return null; // full time — drop
    if (state === "in") return { status: "live", startTs: null };
    if (state === "pre") {
      const ts = ev.date ? Math.floor(Date.parse(ev.date) / 1000) : null;
      if (!ts) return "keep";
      const s = statusFor(ts, null);
      if (!s) return null; // too far out — same skip rule as elsewhere
      return { status: s, startTs: ts };
    }
    return "keep"; // unknown state — fail open
  }
  return "keep"; // not found on any tried board — fail open
}

const LEAGUE_TO_ESPN = [
  [/premier league/i, "soccer/eng.1"],
  [/laliga|la liga/i, "soccer/esp.1"],
  [/serie a/i, "soccer/ita.1"],
  [/bundesliga/i, "soccer/ger.1"],
  [/ligue 1/i, "soccer/fra.1"],
  [/eredivisie/i, "soccer/ned.1"],
  [/primeira/i, "soccer/por.1"],
  [/champions league/i, "soccer/uefa.champions"],
  [/europa league/i, "soccer/uefa.europa"],
  [/fa cup/i, "soccer/eng.fa"],
  [/mls/i, "soccer/usa.1"],
];
// Full-time cross-check for a merged LIVE football match in a
// known league, whatever collector supplied the source. Event
// feeds roll to the next programme after FT (concluded
// Everton/Newcastle/Troyes still listed live, 6 Dec 2026), and
// the 2.5h cap alone cannot catch a match that ended at ~2h.
// Fail-open when ESPN is unreachable or cannot find the fixture
// (name variants); only a positive post/pre state changes it.
async function verifyMergedLive(home, away, league, sport) {
  const hint = String(league || "") + " " + String(sport || "");
  const hit = LEAGUE_TO_ESPN.find(([re]) => re.test(hint));
  if (!hit) return "keep";
  const boards = await espnBoards(hit[1]);
  if (!boards.length) return "keep";
  const ev = espnFindEvent(boards, home, away);
  if (!ev) return "keep";
  const state = ((ev.status || {}).type || {}).state || "";
  if (state === "post") return "finished";
  if (state === "pre") return "upcoming";
  if (state === "in") return "live";
  return "keep";
}

function fbEntry(home, away, startTs, status, id, unconfirmed) {
  return {
    home,
    away,
    league: "",
    sport: "football",
    startTs,
    status,
    // _unconfirmed: dateless/score-prefixed row ESPN could not
    // confirm live. Server kept (manual tap exists, merged
    // upcoming card preserved) but proof demoted to 3 and it
    // never lists LIVE on its own (30 Dec audit: 28 phantom
    // LIVE cards, upstream stream 404 on 45/45 sampled).
    src: { kind: "footybite", ref: String(id), quality: "720p",
      ...(unconfirmed ? { _unconfirmed: true } : {}) },
  };
}
// Score-prefixed titles ("2-1 Inter vs Genoa", "LIVE Serie A
// 1-0 Inter vs Genoa Watch"): strip the score so team names
// pair-match/ESPN-verify, and flag the row unconfirmed.
function fbScorePrefixed(title) {
  return /(^|\s)\(?\d{1,2}\s*[-:]\s*\d{1,2}\)?(\s|$)/.test(String(title || ""));
}

async function collectFootybite(home, away, listMode) {
  const clean = (t) =>
    String(t || "")
      .replace(/^LIVE\s+/i, "")
      .replace(/^\(?\d{1,2}\s*[-:]\s*\d{1,2}\)?\s+/, "")
      .replace(/\s+Watch$/i, "")
      // Titles carry the league first ("LIVE Serie A Inter vs
      // Genoa Watch") — strip it so home/away are team names.
      .replace(
        /^(Serie A|La Liga|Premier League|Ligue 1|Bundesliga|Serie B|Primeira Liga|Eredivisie|Champions League|Europa League|FA Cup|Coppa Italia|Copa del Rey|Segunda Divisi.n|Liga MX|Brasileiro|Scottish Premiership|Super League|Pro League)\s+/i,
        ""
      )
      .replace(/^\(?\d{1,2}\s*[-:]\s*\d{1,2}\)?\s+/, "")
      .trim();
  // Team-level score digits ("Inter 2 vs 1 Genoa") only when
  // the title carries a score at all; single digit only, so
  // "Schalke 04" / "1860 Munich" keep their names.
  const fbTeams = (title) => {
    const teams = splitVs(clean(title));
    if (!teams) return null;
    if (fbScorePrefixed(title) || /\s\d\s+vs\.?\s+\d\s/i.test(String(title || ""))) {
      teams.home = teams.home.replace(/\s+\d$/, "").trim();
      teams.away = teams.away.replace(/^\d\s+/, "").replace(/\s+\(?\d{1,2}\s*[-:]\s*\d{1,2}\)?$/, "").trim();
    }
    return teams.home && teams.away ? teams : null;
  };
  if (listMode) {
    const data = await fetchJson(FB_API + "/matches");
    const arr = Array.isArray(data) ? data : data.matches || [];
    const dated = [];
    const dateless = [];
    for (const m of arr) {
      const teams = fbTeams(m.title || "");
      if (!teams) continue;
      const scored = fbScorePrefixed(m.title || "");
      const startTs = typeof m.date === "number" ? Math.floor(m.date / 1000) : null;
      if (startTs) {
        // A dated entry is honoured by its kickoff window, but a
        // live one still needs the ESPN FT guard: the feed is a
        // rolling channel after full-time.
        const status = statusFor(startTs, null, "football");
        if (status === "live") dateless.push({ ...teams, title: m.title || "", id: m.id, startTs, scored });
        else if (status) dated.push({ ...teams, startTs, status, id: m.id });
        continue;
      }
      // No kickoff time: the homepage goes stale (it kept
      // yesterday's finished matches labelled LIVE), so the entry
      // is only trusted live when ESPN confirms the fixture is
      // live right now. Verified in parallel below; unconfirmed
      // rows list upcoming (proof 3), never LIVE.
      dateless.push({ ...teams, title: m.title || "", id: m.id, scored });
    }
    const verified = await Promise.all(
      dateless.map((e) => verifyFootybite(e.home, e.away, e.title))
    );
    const out = dated.map((e) => fbEntry(e.home, e.away, e.startTs, e.status, e.id));
    verified.forEach((v, i) => {
      if (v === null) return; // finished / not a real near-term fixture
      const e = dateless[i];
      if (v === "keep") {
        // ESPN could not confirm: dateless or score-prefixed
        // rows must not list LIVE (phantom cards, dead stream).
        // Keep the server as upcoming/proof-3 so a merged card
        // and manual tap survive; a dated unscored row keeps
        // its kickoff-window live status as before.
        const unconfirmed = !e.startTs || e.scored;
        out.push(fbEntry(e.home, e.away, e.startTs || null,
          unconfirmed ? "upcoming" : "live", e.id, unconfirmed));
      } else out.push(fbEntry(e.home, e.away, v.startTs || e.startTs || null, v.status, e.id));
    });
    return out;
  }
  const q =
    "?home=" + encodeURIComponent(home) + "&away=" + encodeURIComponent(away);
  let data = await fetchJson(FB_API + "/find" + q).catch(() => null);
  if (!data || !data.id) {
    // /find misses name variants the list catalogue carries (tvapp
    // single already rescans): scan with the pair matcher so a
    // list footybite server cannot vanish in the player.
    const list = await fetchJson(FB_API + "/matches").catch(() => null);
    const arr = Array.isArray(list) ? list : (list && list.matches) || [];
    data = arr.find((m) => {
      const t = fbTeams(m.title || "");
      return t && ((namesMatch(t.home, home) && namesMatch(t.away, away)) ||
        (namesMatch(t.home, away) && namesMatch(t.away, home)));
    }) || null;
    if (!data || !data.id) return [];
  }
  if (data.title && !titleMatches(clean(data.title), home, away) &&
      !titleMatches(clean(data.title), away, home)) return [];
  const startTs = typeof data.date === "number" ? Math.floor(data.date / 1000) : null;
  const scored = fbScorePrefixed(data.title || "");
  if (startTs) {
    const status = statusFor(startTs, null, "football");
    if (!status) return [];
    if (status !== "live") return [fbEntry(home, away, startTs, status, data.id)];
    const v = await verifyFootybite(home, away, data.title || "");
    if (v === null) return [];
    if (v === "keep")
      return [fbEntry(home, away, startTs, scored ? "upcoming" : "live", data.id, scored)];
    return [fbEntry(home, away, v.startTs || startTs, v.status, data.id)];
  }
  // Dateless single match: same ESPN guard as list mode;
  // unconfirmed keeps the manual server, status upcoming.
  const v = await verifyFootybite(home, away, data.title || "");
  if (v === null) return [];
  if (v === "keep") return [fbEntry(home, away, null, "upcoming", data.id, true)];
  return [fbEntry(home, away, v.startTs, v.status, data.id)];
}

async function collectStreamfree() {
  const data = await fetchJson(STRMFREE_API);
  const arr = Array.isArray(data && data.streams) ? data.streams : [];
  const out = [];
  for (const s of arr) {
    const t1 = (s.team1 && s.team1.name) || "";
    const t2 = (s.team2 && s.team2.name) || "";
    if (!t1 || !t2 || !s.iframe) continue;
    const key = String(s.stream_key || "").trim();
    if (!key) continue;
    const startTs = typeof s.match_timestamp === "number" ? s.match_timestamp : null;
    const status = startTs ? statusFor(startTs, null, s.category) : "live";
    if (startTs && !status) continue;
    out.push({
      home: t1,
      away: t2,
      league: s.league || "",
      sport: s.category || "",
      startTs,
      status,
      ...entryLogos(s.thumbnail_url || s.thumbnail || s.poster,
        s.team1 && (s.team1.logo || s.team1.logo_url),
        s.team2 && (s.team2.logo || s.team2.logo_url)),
      ...(scoreFrom(s) || {}),
      // kind sf: the signed .m3u8 is resolved at click time
      // (?resolve=1); `iframe` is the embed-URL fallback.
      src: { kind: "sf", ref: key, quality: "1080p", iframe: String(s.iframe),
        ...((s.channel || s.channel_name)
          ? { _channel: String(s.channel || s.channel_name).trim() } : {}) },
    });
  }
  return out;
}

function ppvEntries(data, reconstruct) {
  const groups = Array.isArray(data && data.streams) ? data.streams : [];
  const out = [];
  for (const g of groups) {
    for (const s of g.streams || []) {
      if (!s || s.always_live) continue;
      // sv197 mirror rows redact iframe to "/"; uri_name is the
      // exact embed slug (verified 111/111 vs primary).
      let iframe = String(s.iframe || "");
      if (reconstruct && (!iframe || iframe === "/")) {
        const uri = String(s.uri_name || "").replace(/^\/+|\/+$/g, "");
        if (!/^[a-z0-9][a-z0-9/_-]*$/i.test(uri) || uri.includes("..")) continue;
        iframe = "https://streamer.st/embed/" + uri;
      }
      if (!iframe || iframe === "/") continue;
      if (isLandingEmbedUrl(iframe)) continue; // homepage, not a player
      const teams = splitVs(String(s.name || "").replace(/\s+vs\.\s+/i, " vs ")) ||
        splitAtFixture(String(s.name || ""));
      if (!teams) continue;
      const startsAt = typeof s.starts_at === "number" && s.starts_at > 0 ? s.starts_at : null;
      const endsAt = typeof s.ends_at === "number" && s.ends_at > 0 ? s.ends_at : null;
      const status = startsAt ? statusFor(startsAt, endsAt, (g.category || "") + " " + (s.tag || "")) : "live";
      if (startsAt && !status) continue;
      out.push({
        home: teams.home,
        away: teams.away,
        league: s.tag || g.category || "",
        sport: g.category || "",
        startTs: startsAt,
        status,
        ...entryLogos(s.poster, s.home_logo || s.homeLogo,
          s.away_logo || s.awayLogo),
        src: { kind: "ppv", ref: iframe, quality: "HD",
          ...(() => { const slug = iframe
              .replace(/^https?:\/\/[^/]+\/embed\//, "").replace(/\/+$/, "");
            return slug && !/\d{4}-\d{2}-\d{2}/.test(slug) &&
              !/^f1\/\d{4}\//.test(slug)
              ? { _channel: slug.replace(/[-_]+/g, " ") } : {}; })() },
      });
      // When the PPV iframe is the taifood player, the same match
      // also gets a native server: the Uppcoder taifood-hls service
      // mints + proxies it (1080p, no ads). The slug is the embed
      // path after /embed/ (channel slug or sport/date/teams).
      try {
        const iu = new URL(iframe);
        if (/(^|\.)taifood-blog\.asia$/i.test(iu.hostname)) {
          const slug = iu.pathname.replace(/^\/embed\//, "").replace(/\/+$/, "");
          if (slug) {
            out.push({
              home: teams.home,
              away: teams.away,
              league: s.tag || g.category || "",
              sport: g.category || "",
              startTs: startsAt,
              status,
              ...entryLogos(s.poster),
              src: { kind: "taifood", ref: slug, quality: "HD", iframe,
                ...(!/\d{4}-\d{2}-\d{2}/.test(slug) && !/^f1\/\d{4}\//.test(slug)
                  ? { _channel: slug.replace(/[-_]+/g, " ") } : {}) },
            });
          }
        }
      } catch (e) {}
    }
  }
  return out;
}

async function collectPpv() {
  try {
    const out = ppvEntries(await fetchJson(PPV_API), false);
    if (out.length >= 10) return out;
    throw new Error("ppv implausible payload " + out.length);
  } catch (e) {
    // Verified mirror failover only (see PPV_MIRROR_API).
    const out = ppvEntries(await fetchJson(PPV_MIRROR_API), true);
    if (!out.length) throw e;
    return out;
  }
}

// Reedstreams / fixtures.st (29 Dec 2026 probe): one GET returns
// every sport grouped, each fixture with sources[] groups
// (Admin/Reed/Alpha) x streams[] {iframe, quality}. 126 fixtures
// (124 upcoming / 2 live; football 49 upcoming, cricket 0),
// 296 iframe servers (~2.35/match, cap 5). Fixtures are the SAME
// set as ppv (126/126 name+start overlap; ppv-only rows are the
// always_live 24/7 channels both collectors skip) — the value is
// the extra servers ppv drops: the _540p SD twin (ppv's ignored
// substream), NBA/NHL home/away-feed variants, Reed hls.st and
// Alpha reedstreams.pk embeds, plus the 47 "X at Y" fixtures
// collectPpv's splitVs cannot parse (teams.home/away rescues
// them). One fetch for all sports (category endpoint would be
// 13 fetches for the same rows — CPU); upstream s-maxage=15 and
// legMemo stale-if-error (30m) bound the cost. Generic labels
// only: source group names never leave this collector.
async function collectReed() {
  const data = await fetchJson(REED_API, 6000);
  const groups = Array.isArray(data && data.streams) ? data.streams : [];
  const out = [];
  for (const g of groups) {
    for (const s of g.streams || []) {
      if (!s || s.always_live) continue;
      const home = s.teams && s.teams.home && s.teams.home.name;
      const away = s.teams && s.teams.away && s.teams.away.name;
      // Session titles (darts/wrestling, teams=null) keep the
      // ppv splitVs shape so both legs merge onto one card;
      // a bare title pairs with its league tag, never dropped.
      const teams = home && away ? { home, away }
        : splitVs(String(s.name || "").replace(/\s+vs\.\s+/i, " vs ")) ||
          (s.name ? { home: String(s.name), away: s.tag || g.category || "Live" } : null);
      if (!teams) continue;
      const startsAt = typeof s.starts_at === "number" && s.starts_at > 0 ? s.starts_at : null;
      const endsAt = typeof s.ends_at === "number" && s.ends_at > 0 ? s.ends_at : null;
      const status = startsAt ? statusFor(startsAt, endsAt, (g.category || "") + " " + (s.tag || "")) : "live";
      if (startsAt && !status) continue; // >24h out / finished, same window as ppv
      const seen = new Set();
      for (const grp of s.sources || []) {
        for (const st of grp.streams || []) {
          const ref = String((st && st.iframe) || "");
          if (!/^https:\/\//i.test(ref) || seen.has(ref)) continue;
          if (isLandingEmbedUrl(ref)) continue; // homepage, not a player
          seen.add(ref);
          out.push({
            home: teams.home,
            away: teams.away,
            league: s.tag || g.category || "",
            sport: g.category || "",
            startTs: startsAt,
            status,
            ...entryLogos(s.poster,
              s.teams && s.teams.home && (s.teams.home.badge || s.teams.home.logo),
              s.teams && s.teams.away && (s.teams.away.badge || s.teams.away.logo)),
            // Upstream labels every server HD, including the
            // _540p twin ppv tags SD — label it SD so the SD
            // fallback is visible as such and sorts as fallback.
            src: { kind: "reed", ref,
              quality: /_540p(\/|$)/.test(ref) ? "SD" : "HD",
              ...((st.channel || st.channel_name)
                ? { _channel: String(st.channel || st.channel_name).trim() } : {}) },
          });
        }
      }
    }
  }
  return out;
}


async function collectFalcon() {
  // FalconStreams home RSC (29 Dec 2026 zero-server audit):
  // the old single regex demanded category->details(text1/2/3)
  // ->iframeStreams->status within 400/200 chars in that exact
  // order, and src as plain https: — the live payload escapes
  // slashes/quotes and reorders/grows fields, so it matched
  // nothing while the page listed ~70 fixtures. Parse loosely:
  // unescape, anchor on each details block, read category/
  // status/iframe srcs from a window around it. A ref assigned
  // to 2+ fixtures is a shared channel slot: emit it for every
  // fixture tagged _sharedRef (identity/conflict then judge it)
  // instead of first-fixture-wins stealing the server.
  let html = "";
  for (const url of ["https://falconstreams.st/home1",
                     "https://www.falconstreams.st/home1",
                     "https://falconstreams.st/"]) {
    html = await fetchText(url, 6000).catch(() => "");
    if (html && /iframeStreams|details/.test(html)) break;
    html = html || "";
  }
  if (!html) return [];
  const un = html.replace(/\\"/g, '"').replace(/\\\//g, "/")
    .replace(/\\u0026/gi, "&").replace(/&quot;/g, '"');
  const rows = [];
  const seenRow = new Set();
  const falconOrient = new Map();
  const hrefById = new Map([...un.matchAll(/href="(\/live\/[^"]+\/([0-9a-f]{24}))"/g)]
    .map((m) => [m[2], m[1]]));
  const field = (win, name) => {
    const m = win.match(new RegExp('"' + name + '"\\s*:\\s*"([^"]*)"'));
    return m ? m[1].trim() : "";
  };
  for (const dm of un.matchAll(/"details"\s*:\s*\{([^}]*)\}/g)) {
    const at = dm.index;
    const win = un.slice(Math.max(0, at - 1200), at + 2400);
    const home = field(dm[1], "text2") || field(win, "home") || field(win, "team1");
    const away = field(dm[1], "text3") || field(win, "away") || field(win, "team2");
    if (!home || !away || norm(home) === norm(away)) continue;
    // iframeStreams may sit before or after details in the row.
    const dmAt = at - Math.max(0, at - 1200);
    const segPositions = [...win.matchAll(/"iframeStreams"/g)]
      .map((x) => x.index);
    // Row order is details -> iframeStreams: first after this
    // details block (closest-before bled the previous row when
    // details carried a long note); before only as fallback.
    const segAt = segPositions.find((x) => x >= dmAt) ??
      (segPositions.length ? segPositions[segPositions.length - 1] : -1);
    // Bound to this row's array close: an unbounded window
    // bled the NEXT fixture's srcs onto this card (wrong match
    // + every ref read shared/conflicted).
    const segEnd = segAt >= 0 ? win.indexOf("]", segAt) : -1;
    const seg = segAt >= 0
      ? win.slice(segAt, segEnd > segAt ? segEnd : segAt + 1600) : win;
    const srcs = [...seg.matchAll(/"src"\s*:\s*"(https:[^"]+)"/g)]
      .map((x) => x[1]).filter((r) => !isLandingEmbedUrl(r));
    // Upcoming rows ship iframeStreams:[] — streams fill on the
    // match page at kickoff (proven 29 Dec: 100 upcoming, 0 srcs,
    // collector returned 0). Attach the fixture by its match-page
    // ref; resolve extracts iframe/direct streams at click.
    if (!srcs.length) {
      const idm = win.slice(0, dmAt).match(/"_id"\s*:\s*"([0-9a-f]{24})"(?![\s\S]*"_id"\s*:)/);
      const href = idm && hrefById.get(idm[1]);
      if (href) srcs.push("https://falconstreams.st" + href);
      else continue;
    }
    const before = un.slice(Math.max(0, at - 1200), at);
    const catMatches = [...before.matchAll(/"category"\s*:\s*"([^"]*)"/g)];
    const league = (catMatches.length
      ? catMatches[catMatches.length - 1][1].trim() : "") ||
      field(win, "league");
    // Prefer fields near this row's details block: the window
    // overlaps neighbours, and a previous row's start field
    // bleeding in would misdate this fixture.
    const near = win.slice(Math.max(0, dmAt - 600));
    const rawStart = field(near, "matchStartTime") ||
      field(near, "match_start_time") || field(dm[1], "text1") ||
      field(near, "startTime") || field(near, "start_time") ||
      field(win, "matchStartTime") || field(win, "startTime") ||
      field(win, "kickoff") || field(win, "date");
    let startTs = null;
    if (/^\d{10,13}$/.test(rawStart))
      startTs = Math.floor(Number(rawStart) / (rawStart.length > 10 ? 1000 : 1));
    else {
      const parsed = rawStart ? Date.parse(rawStart) : NaN;
      if (Number.isFinite(parsed)) startTs = Math.floor(parsed / 1000);
      // Bare "HH:MM" clock: timezone unknown — do NOT assume
      // UTC (that split Cagliari/Clermont into +6/+7h falcon-
      // only duplicate cards). startTs stays null; merge joins
      // the dated copy of the same pair+league, site shows no
      // countdown for a falcon-only card (startUnknown).
    }
    const statusRaw = field(un.slice(at, at + 2400), "status").toLowerCase();
    let status = statusRaw === "live" ? "live" : null;
    if (startTs) {
      const byClock = statusFor(startTs, null, league);
      if (!byClock) continue; // finished / >24h out: same window as ppv/reed
      status = status === "live" && byClock === "live" ? "live" : byClock;
    } else if (!status) status = "upcoming";
    // Reversed duplicate rows (30 Dec audit): the same fixture
    // listed home/away-flipped, often dateless, split into two
    // cards. Normalise orientation to the first-seen order for
    // an unordered pair at the same start bucket; distinct refs
    // (servers) are all kept, only the flip is removed.
    const pairKey = [norm(home), norm(away)].sort().join("|") + "|" +
      (startTs ? Math.floor(startTs / 3600) : "dateless");
    const orient = falconOrient.get(pairKey);
    let fHome = home, fAway = away;
    if (!orient) falconOrient.set(pairKey, { home, away });
    else if (norm(orient.home) !== norm(home)) { fHome = orient.home; fAway = orient.away; }
    const falconChan = field(win, "channel") || field(win, "channelName") ||
      field(dm[1], "channel");
    for (const ref of [...new Set(srcs)].slice(0, 3)) {
      const k = [norm(home), norm(away)].sort().join("|") + "|" + ref;
      if (seenRow.has(k)) continue;
      seenRow.add(k);
      // rigiy.st/event refs arrive inside falcon iframeStreams but
      // are the fx2 shape; labelling them falcon made resolve 400
      // (validator rejects rigiy) — 30 Dec census, 3/66 refs.
      const kind = /^https:\/\/rigiy\.st\/event\//.test(ref) ? "fx2" : "falcon";
      rows.push({ home: fHome, away: fAway, league, sport: league, startTs, status,
        ...entryLogos(field(win, "poster") || field(win, "thumbnail") || field(win, "image"),
          field(win, "home_logo") || field(win, "homeLogo"),
          field(win, "away_logo") || field(win, "awayLogo")),
        src: { kind, ref, quality: "HD",
          ...(falconChan ? { _channel: falconChan } : {}) } });
      if (rows.length >= 300) break;
    }
    if (rows.length >= 300) break;
  }
  const refFixtures = new Map();
  for (const r of rows) {
    const id = fixtureClaimId(r.home, r.away);
    if (!refFixtures.has(r.src.ref)) refFixtures.set(r.src.ref, new Set());
    refFixtures.get(r.src.ref).add(id);
  }
  for (const r of rows)
    if (refFixtures.get(r.src.ref).size > 1) r.src._sharedRef = true;
  return rows;
}
async function collectTap4() {
  // Tap4Sport events-proxy (29 Dec 2026 zero-server audit):
  // bare fetchJson (UA only) 403s from Worker/crawler egress
  // and the shape guard only knew array|events|data|matches
  // with slug/title/home/away — either failure silently
  // emptied the leg while the site listed 126 fixtures. Send
  // site Referer/Origin, walk every plausible container/field
  // shape, parse start times, and fall back to the home page
  // RSC (slug/title pairs) when the API refuses this egress.
  // Resolve mints fresh at click; legMemo keeps last-good.
  const headers = { "User-Agent": UA, Accept: "application/json",
    Referer: "https://tap4sport.st/", Origin: "https://tap4sport.st" };
  let data = null;
  for (const url of ["https://tap4sport.st/api/events-proxy",
                     "https://www.tap4sport.st/api/events-proxy"]) {
    try {
      const r = await fetchGuarded(url, { headers }, 6000, 2 * 1024 * 1024);
      if (r.ok) { data = JSON.parse(await r.text()); break; }
    } catch (e) { /* next mirror / HTML fallback */ }
  }
  const containers = [];
  const walk = (v, depth) => {
    if (!v || depth > 3) return;
    if (Array.isArray(v)) { containers.push(v); return; }
    if (typeof v === "object")
      for (const k of ["events", "data", "matches", "items", "results", "live", "upcoming"])
        if (v[k]) walk(v[k], depth + 1);
  };
  walk(data, 0);
  let rows = containers.sort((a, b) => b.length - a.length)[0] || [];
  if (!rows.length) {
    // CF 403s every server egress (Worker/Azure/dev, proven
    // 29 Dec) while the browser passes. Attach by exact
    // home-vs-away slug from the public fixtures feed (same
    // fixture universe Tap4 lists); resolve returns the
    // match-page iframe, which plays in the user's browser.
    try {
      const fx = await fetchJson("https://fixtures.st/api/streams", 6000);
      const slugify = (t) => String(t || "").toLowerCase()
        .normalize("NFD").replace(/[\u0300-\u036f]/g, "")
        .replace(/&/g, "and").replace(/[^a-z0-9]+/g, "-")
        .replace(/^-+|-+$/g, "");
      for (const cat of (fx && fx.streams) || [])
        for (const m of (cat && cat.streams) || []) {
          const home = m.teams && m.teams.home && m.teams.home.name;
          const away = m.teams && m.teams.away && m.teams.away.name;
          if (!home || !away) continue;
          rows.push({ slug: slugify(home) + "-vs-" + slugify(away),
            title: home + " vs " + away,
            category: m.category_name || cat.category || "",
            poster: m.poster || m.thumbnail || "",
            homeLogo: (m.teams.home && m.teams.home.logo) || "",
            awayLogo: (m.teams.away && m.teams.away.logo) || "",
            league: m.tag || "", startTime: (m.starts_at || 0) * 1000,
            status: m.live ? "live" : "upcoming" });
        }
    } catch (e) { /* HTML fallback below */ }
  }
  if (!rows.length) {
    const html = await fetchText("https://tap4sport.st/", 6000).catch(() => "");
    const un = html.replace(/\\"/g, '"').replace(/\\\//g, "/");
    const seenSlug = new Set();
    for (const m of un.matchAll(/"(?:slug|id)"\s*:\s*"([a-z0-9][a-z0-9._-]{2,159})"[\s\S]{0,300}?"(?:title|name)"\s*:\s*"([^"]+)"/gi)) {
      if (seenSlug.has(m[1])) continue;
      seenSlug.add(m[1]);
      rows.push({ slug: m[1], title: m[2] });
    }
    for (const m of un.matchAll(/href="\/+(?:watch|event|match)\/+([a-z0-9][a-z0-9._-]{2,159})"[^>]*>([^<]{3,120})</gi)) {
      if (seenSlug.has(m[1])) continue;
      seenSlug.add(m[1]);
      rows.push({ slug: m[1], title: m[2] });
    }
  }
  const out = [];
  const seen = new Set();
  const nameOf = (v) => typeof v === "string" ? v
    : (v && (v.name || v.title)) ? String(v.name || v.title) : "";
  for (const r of rows.slice(0, 300)) {
    if (!r || typeof r !== "object") continue;
    const slug = String(r.slug || r.id || r.eventId || r.event_id || "");
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]{2,159}$/.test(slug) || seen.has(slug)) continue;
    const title = String(r.title || r.name || r.match || "");
    const teams = splitVs(title.replace(/\s+vs\.\s+/i, " vs ")) ||
      ((nameOf(r.home || r.homeTeam || (r.teams && r.teams.home)) &&
        nameOf(r.away || r.awayTeam || (r.teams && r.teams.away)))
        ? { home: nameOf(r.home || r.homeTeam || (r.teams && r.teams.home)),
            away: nameOf(r.away || r.awayTeam || (r.teams && r.teams.away)) }
        : null);
    if (!teams || norm(teams.home) === norm(teams.away)) continue;
    const rawStart = r.startTs || r.startTime || r.start || r.kickoff ||
      r.date || r.time || null;
    let startTs = null;
    if (typeof rawStart === "number" && rawStart > 0)
      startTs = Math.floor(rawStart > 1e12 ? rawStart / 1000 : rawStart);
    else if (typeof rawStart === "string" && rawStart) {
      const parsed = Date.parse(rawStart);
      if (Number.isFinite(parsed)) startTs = Math.floor(parsed / 1000);
    }
    const league = String(r.league || r.competition || r.tournament || "");
    const sport = String(r.sport || r.category || "");
    const liveFlag = !!(r.live || r.isLive || r.is_live ||
      /^(live|inplay|in-play)$/i.test(String(r.status || "")));
    let status = liveFlag ? "live" : null;
    if (startTs) {
      const byClock = statusFor(startTs, null, sport + " " + league);
      if (!byClock) continue;
      status = status === "live" && byClock === "live" ? "live" : byClock;
    } else if (!status) status = "upcoming";
    seen.add(slug);
    out.push({ home: teams.home, away: teams.away, league, sport,
      startTs, status,
      ...entryLogos(r.poster || r.thumbnail || r.image,
        r.homeLogo || (r.teams && r.teams.home && r.teams.home.logo) ||
          (r.homeTeam && r.homeTeam.logo),
        r.awayLogo || (r.teams && r.teams.away && r.teams.away.logo) ||
          (r.awayTeam && r.awayTeam.logo)),
      ...(scoreFrom(r) || {}),
      src: { kind: "tap4", ref: slug, quality: "HD",
        ...((r.channel || r.channelName || r.streamChannel)
          ? { _channel: String(r.channel || r.channelName || r.streamChannel).trim() }
          : {}) } });
  }
  return out;
}
async function collectPitsport() {
  const data = await fetchJson(PIT_API + "/live-now");
  const d = (data && data.data) || {};
  const programs = [...(d.live || []), ...(d.upcoming || [])];
  const out = [];
  for (const p of programs) {
    const title = String(p.titleText || "");
    // Only real fixtures — session titles like
    // "Ricardo Tormo — Race" are not matches and are skipped.
    // "X at Y" is a fixture (away at home), parsed here only.
    const teams = splitVs(title) || splitAtFixture(title);
    if (!teams || !p.programId) continue;
    if (/^(race|qualifying|practice|session|feature race|sprint)$/i.test(teams.away.trim()) ||
        /^(race|qualifying|practice|session)$/i.test(teams.home.trim())) continue;
    const q =
      String(p.subtitle || "").toUpperCase().startsWith("UHD") ? "UHD" : "HD";
    const startTs = typeof p.sessionStart === "number" ? p.sessionStart : null;
    const status = startTs
      ? statusFor(startTs, null, (p.competitionSlug || "") + " " + (p.footer || ""))
      : p.liveState === "live"
        ? "live"
        : "upcoming";
    if (startTs && !status) continue;
    // kind pit: the direct HLS URL is minted at click time by
    // the resolver (?resolve=1&kind=pit) from the program id —
    // no /play call here, so the list is no longer capped at 10.
    out.push({
      home: teams.home,
      away: teams.away,
      league: p.footer || "",
      sport: p.competitionSlug || "",
      startTs,
      status,
      ...entryLogos(p.poster || p.thumbnail || p.background || p.logo,
        p.homeLogo || p.home_logo, p.awayLogo || p.away_logo),
      ...(scoreFrom(p) || {}),
      src: { kind: "pit", ref: String(p.programId), quality: q,
        ...((p.channel || p.channelName)
          ? { _channel: String(p.channel || p.channelName).trim() } : {}) },
    });
  }
  return out;
}

async function collectFlyembed() {
  // DISABLED 29 Nov 2026 (round 7): FlyEmbed's embeds are
  // CHANNELS, not per-match streams — the embed page itself is
  // titled "CHANNEL-8", and for Deportivo vs Barcelona its
  // embed/8.php showed the right match at 21:31 (BAR 2, 32')
  // but Elche vs Atlético at 22:02, even though FlyEmbed's own
  // JSON still maps the match to 8.php and Elche-Atlético is
  // not in the JSON at all. No server-side signal can detect
  // or prevent the switch, so listing it as this match's
  // server shows the wrong match. The collector is kept (and
  // the FLY_API fetch skipped) so the upstream stays visible
  // in code; restore by deleting this return.
  return [];
}

async function collectBintv() {
  // Feed: Sports_data.json (see BINTV_FEED note). Each event carries
  // direct stream URLs — no embed page to scrape. Up to 4 sources
  // per event are emitted (feed order = the provider's ranking);
  // every ref is the stream URL itself, with the source's ClearKey
  // kid/key and header hints carried in a "#btv=" base64url JSON
  // fragment (fragments are never sent upstream; resolveBintv
  // decodes it). Sources with an empty or non-https stream_url
  // (the app fills those from another API at runtime) are skipped.
  const supplementP = (async () => {
    try {
      const rows = JSON.parse(await fetchText(BINTV_SUPPLEMENT_FEED, 4000, 2 * 1024 * 1024));
      return Array.isArray(rows) && rows.length >= 20 ? rows : [];
    } catch { return []; }
  })();
  const data = await fetchBintvFeed();
  const feedAt = (data && data._at) || (bintvFeedMemo && bintvFeedMemo.at) || 0;
  const out = [];
  for (const ev of (data && data.matches) || []) {
    if (!ev || !Array.isArray(ev.streams)) continue;
    const info = ev.eventInfo || {};
    let teams = null;
    if (info.teamA && info.teamB) {
      teams = { home: String(info.teamA).trim(), away: String(info.teamB).trim() };
    } else if (ev.event_name) {
      teams = splitVs(String(ev.event_name));
    }
    if (!teams || !teams.home || !teams.away) continue;
    // Bangladesh wall-clock (UTC+6) -> UTC s. Feed format changed
    // (18 Dec 2026): "2026-12-18 08:30:00 PM" replaced
    // "18/12/2026 08:30:00 PM" — the old regex matched nothing,
    // every startTs was null, live events downgraded to
    // upcoming-with-no-start and vanished from both sections
    // (Gulf Giants v Dubai Capitals ILT20: no Watch, no card).
    let startTs = null;
    const rawStart = String(info.startTime || "");
    const dm = rawStart.match(
      /(\d{1,2})\/(\d{1,2})\/(\d{4})\s+(\d{1,2}):(\d{2})(?::(\d{2}))?\s*(AM|PM)/i
    );
    const iso = rawStart.match(
      /(\d{4})-(\d{1,2})-(\d{1,2})[ T]+(\d{1,2}):(\d{2})(?::(\d{2}))?\s*(AM|PM)?/i
    );
    if (dm) {
      let hh = +dm[4] % 12;
      if (/pm/i.test(dm[7])) hh += 12;
      startTs = Math.floor(
        (Date.UTC(+dm[3], +dm[2] - 1, +dm[1], hh, +dm[5], +(dm[6] || 0)) -
          6 * 3600 * 1000) / 1000
      );
    } else if (iso) {
      let hh = +iso[4];
      if (iso[7]) { hh = hh % 12; if (/pm/i.test(iso[7])) hh += 12; }
      startTs = Math.floor(
        (Date.UTC(+iso[1], +iso[2] - 1, +iso[3], hh, +iso[5], +(iso[6] || 0)) -
          6 * 3600 * 1000) / 1000
      );
    }
    const st = String(ev.status || "").toLowerCase();
    if (st === "ended" || st === "finished" || st === "ft") continue;
    let status = null;
    if (st === "live") {
      if (startTs && !statusFor(startTs, null, (ev.Category || "") + " " + (info.eventName || ""))) continue;
      status = "live";
    } else if (startTs) {
      status = statusFor(startTs, null, (ev.Category || "") + " " + (info.eventName || ""));
      if (!status) continue;
    } else {
      continue;
    }
    let emitted = 0;
    for (const s of ev.streams) {
      if (emitted >= 4) break;
      if (!s) continue;
      const url = String(s.stream_url || "").trim();
      if (!/^https:\/\//i.test(url)) continue;
      // Hotstar-sourced streams are header/IP-gated (403 from
      // every browser, verified 22 Dec 2026) — never list them.
      if (/hotstar/i.test(url) || /hotstar/i.test(String(s.channel_name || "")) ||
          /hotstar/i.test(String(s.referer || ""))) continue;
      if (!/\.(m3u8|mpd)($|\?)/i.test(url)) continue;
      const extras = {};
      if (s.kid && s.key) { extras.k = String(s.kid); extras.s = String(s.key); }
      if (s.referer) extras.r = String(s.referer);
      if (s.user_agent) extras.a = String(s.user_agent);
      let ref = url;
      if (Object.keys(extras).length) {
        ref = url + "#btv=" + Buffer.from(JSON.stringify(extras), "utf8").toString("base64url");
      }
      const ch = String(s.channel_name || "");
      const quality = /fhd/i.test(ch) ? "FHD" : /\bhd\b/i.test(ch) ? "HD" : "";
      const starProof = starCricketProofFields(ch, teams.home, teams.away,
        (ev.Category || "") + " " + (info.eventName || ""), startTs, null);
      out.push({
        home: teams.home,
        away: teams.away,
        // Placeholder events (teamA === teamB, e.g. "ILT T20 vs
        // ILT T20") carry the real competition in eventName;
        // league must say so or no pair/league match can ever
        // prove which fixture the channel is showing.
        league: String(info.eventName || ev.Category || ""),
        sport: ev.Category || "",
        startTs,
        status,
        ...entryLogos(ev.poster || info.poster || info.thumbnail || ev.thumbnail,
          info.teamALogo || info.homeLogo || ev.homeLogo,
          info.teamBLogo || info.awayLogo || ev.awayLogo),
        ...(scoreFrom(info) || scoreFrom(ev) || {}),
        ...(feedAt ? { _staleAt: feedAt } : {}),
        src: { kind: "bintv", ref, quality, _channel: ch, _programme: teams.home + " vs " + teams.away, ...(starProof || {}) }, // sv191 event-row programme proof (Thunder manual-only regression)
      });
      emitted++;
    }
  }
  // Supplement merge: iqbal8846 events, https m3u8 only, max 3/event,
  // deduped against main-feed refs. Generic channel titles stay in
  // _channel so identity/conflict gates judge them like BinTV rows.
  const seenRefs = new Set(out.map((x) => x.src.ref));
  for (const ev of await supplementP) {
    if (!ev || !ev.team1 || !ev.team2) continue;
    const startTs = ev.start_timestamp_ms ? Math.floor(+ev.start_timestamp_ms / 1000) : null;
    if (!startTs) continue;
    const liveFlag = /live/i.test(String(ev.meta_keywords || ""));
    let status = statusFor(startTs, null, String(ev.category || "") + " " + String(ev.event_name || ""));
    if (liveFlag && status) status = "live";
    if (!status) continue;
    let streams = ev.stream_ads;
    if (typeof streams === "string") { try { streams = JSON.parse(streams); } catch { streams = []; } }
    let emitted = 0;
    for (const s of Array.isArray(streams) ? streams : []) {
      if (emitted >= 3) break;
      const url = String((s && s.url) || "").trim();
      if (!/^https:\/\//i.test(url) || !/\.m3u8($|\?)/i.test(url)) continue;
      if (/hotstar/i.test(url) || seenRefs.has(url)) continue;
      seenRefs.add(url);
      const ch = String((s && s.title) || "");
      const starProof = starCricketProofFields(ch, String(ev.team1), String(ev.team2),
        String(ev.category || "") + " " + String(ev.event_name || ""), startTs, null);
      out.push({
        home: String(ev.team1).trim(), away: String(ev.team2).trim(),
        league: String(ev.event_name || ev.category || ""),
        sport: String(ev.category || ""), startTs, status,
        ...entryLogos(ev.poster || ev.thumbnail, ev.team1_logo || ev.homeLogo, ev.team2_logo || ev.awayLogo),
        src: { kind: "bintv", ref: url, quality: /fhd/i.test(ch) ? "FHD" : /\bhd\b/i.test(ch) ? "HD" : "", _channel: ch, _programme: String(ev.team1).trim() + " vs " + String(ev.team2).trim(), ...(starProof || {}) },
      });
      emitted++;
    }
  }
  return out;
}

async function collectS4u() {
  // Join /api/events/watchable (which events have streams) with
  // /api/events?date=today (names, league, start, status) on id.
  // One source per event; the streams themselves are fetched at
  // click time by resolveS4u, so refs never go stale in the list.
  const getJson = async (url, ms, cap) => {
    const r = await fetchGuarded(
      url,
      { headers: { "User-Agent": UA, Referer: S4U_ORIGIN + "/" } },
      ms,
      cap
    );
    if (!r.ok) throw new Error("HTTP " + r.status);
    return JSON.parse(await r.text());
  };
  let watchable = null;
  let events = null;
  try {
    [watchable, events] = await Promise.all([
      getJson(S4U_API + "/events/watchable", 3000, 256 * 1024),
      getJson(S4U_API + "/events?date=today", 4500, 2 * 1024 * 1024),
    ]);
  } catch (e) {
    return [];
  }
  const watchIds = new Set();
  for (const w of (watchable && watchable.data) || []) {
    if (w && w.id && w.streams > 0) watchIds.add(String(w.id));
  }
  if (!watchIds.size) return [];
  const out = [];
  for (const ev of (events && events.data) || []) {
    if (!ev || !watchIds.has(String(ev.id || ""))) continue;
    let home = "";
    let away = "";
    for (const c of ev.competitors || []) {
      if (!c || !c.name) continue;
      if (c.role === "home") home = String(c.name).trim();
      else if (c.role === "away") away = String(c.name).trim();
    }
    if (!home || !away) {
      const teams = ev.name ? splitVs(String(ev.name)) : null;
      if (!teams) continue;
      home = teams.home;
      away = teams.away;
    }
    const startTs = ev.start ? Math.floor(Date.parse(ev.start) / 1000) || null : null;
    const state = String((ev.status && ev.status.state) || "").toLowerCase();
    let status = null;
    if (state === "live") {
      if (startTs && !statusFor(startTs, null, ev.sport)) continue;
      status = "live";
    } else if (startTs) {
      status = statusFor(startTs, null, ev.sport);
      if (!status) continue;
    } else {
      continue;
    }
    out.push({
      home,
      away,
      league: (ev.league && ev.league.name) || "",
      sport: ev.sport || "",
      startTs,
      status,
      src: { kind: "s4u", ref: String(ev.id), quality: "" },
    });
  }
  return out;
}

// sv197 Daddy sport mapping: emoji first, league/title keyword
// fallback, unknown is "" (Other) — never default rugby/volleyball/
// etc. to football (58/300 channel rows were mislabelled).
function daddySportForTitle(rawTitle, league) {
  const t = String(rawTitle || "");
  const emoji = [
    ["⚽", "football"], ["🏀", "basketball"], ["🏒", "hockey"],
    ["🏉", "rugby"], ["🎾", "tennis"], ["🏏", "cricket"],
    ["🏐", "volleyball"], ["🏈", "american-football"],
    ["🤾", "handball"], ["🥊", "fighting"], ["🥋", "fighting"],
    ["⚾", "baseball"], ["🤽", "water-polo"], ["🎯", "darts"],
    ["🏁", "motorsport"], ["🏎", "motorsport"], ["⛷", "winter-sports"],
    ["🎿", "winter-sports"], ["⛸", "winter-sports"], ["🚴", "cycling"],
    ["🐎", "horse-racing"], ["🏇", "horse-racing"], ["🥍", "lacrosse"],
    ["🎱", "snooker"], ["🏓", "table-tennis"], ["🏸", "badminton"],
    ["⛳", "golf"], ["🏌", "golf"], ["🏊", "swimming"],
  ];
  for (const [e, sport] of emoji) if (t.includes(e)) return sport;
  const hint = (t + " " + String(league || "")).toLowerCase();
  if (/\bsoccer\b|premier league|la ?liga|bundesliga|serie a|ligue 1|champions league/.test(hint)) return "football";
  if (/\bnba\b|basketball|euroleague/.test(hint)) return "basketball";
  if (/\bnhl\b|ice hockey/.test(hint)) return "hockey";
  if (/\bnfl\b|american football|ncaa football/.test(hint)) return "american-football";
  if (/rugby/.test(hint)) return "rugby";
  if (/cricket/.test(hint)) return "cricket";
  if (/tennis/.test(hint)) return "tennis";
  if (/volleyball/.test(hint)) return "volleyball";
  if (/handball/.test(hint)) return "handball";
  if (/boxing|\bmma\b|\bufc\b/.test(hint)) return "fighting";
  if (/baseball|\bmlb\b/.test(hint)) return "baseball";
  if (/darts/.test(hint)) return "darts";
  if (/snooker/.test(hint)) return "snooker";
  if (/golf/.test(hint)) return "golf";
  if (/formula|motorsport|grand prix/.test(hint)) return "motorsport";
  if (/cycling|cyclo/.test(hint)) return "cycling";
  if (/ski|biathlon|snowboard/.test(hint)) return "winter-sports";
  if (/lacrosse/.test(hint)) return "lacrosse";
  return "";
}
function cleanDaddyTeam(name) {
  return decodeEntities(String(name || ""))
    .replace(/[\u{1F000}-\u{1FAFF}\u2600-\u27BF\uFE0F\u{E0020}-\u{E007F}]/gu, " ")
    .replace(/\s+/g, " ").trim();
}
// Title shapes: "<emoji> <league> : A vs B HH:MM" and
// "<emoji> <country> - <league> – A vs B HH:MM" (UK/GMT time).
function parseDaddyTitle(rawTitle) {
  const raw = decodeEntities(String(rawTitle || "")).replace(/&amp;/g, "&");
  const timeM = raw.match(/\s+(\d{1,2}):(\d{2})\s*$/);
  let startTs = timeM ? parseUtcTimeToday(timeM[1] + ":" + timeM[2]) : null;
  if (startTs) {
    const now = Math.floor(Date.now() / 1000);
    if (startTs < now - 3 * 3600) startTs += 24 * 3600;
  }
  const noTime = raw.replace(/\s+\d{1,2}:\d{2}\s*$/, "").trim();
  let league = "", fixture = noTime;
  if (noTime.includes(":")) {
    league = noTime.slice(0, noTime.lastIndexOf(":"));
    fixture = noTime.slice(noTime.lastIndexOf(":") + 1);
  }
  fixture = fixture.split("|")[0].trim();
  const vsm = fixture.match(/(.+?)\s+vs\.?\s+(.+)/i);
  if (!vsm) return null;
  let home = vsm[1].trim();
  const away = cleanDaddyTeam(vsm[2]);
  if (!league) {
    // Dash form: strip "<emoji> country - league –" prefix.
    const parts = home.split(/\s+[–—]\s+/);
    if (parts.length > 1) {
      league = parts.slice(0, -1).join(" – ");
      home = parts.pop().trim();
    } else {
      const dash = home.split(/\s+-\s+/);
      if (dash.length > 1 && /(league|liga|cup|premiership|championship|serie|division|trophy|playoff|a-league)/i.test(dash.slice(0, -1).join(" - "))) {
        league = dash.slice(0, -1).join(" - ");
        home = dash.pop().trim();
      }
    }
  } else {
    const parts = home.split(/\s+[–—-]\s+/);
    if (parts.length > 1 && /(cup|final|league|liga|championship|trophy|playoff)/i.test(parts[0]))
      home = parts.pop().trim();
  }
  home = cleanDaddyTeam(home);
  league = cleanDaddyTeam(league).replace(/^[^A-Za-z0-9]+/, "").trim();
  if (!home || !away || home.length > 60 || away.length > 60) return null;
  if (norm(home) === norm(away)) return null;
  const sport = daddySportForTitle(raw, league);
  const status = startTs ? statusFor(startTs, null, sport || league) : "live";
  if (startTs && !status) return null;
  return { home, away, league, sport, startTs, status };
}
function parseDaddySchedule(html, finalUrl) {
  let origin = "https://dlstreams.pk";
  try { origin = new URL(finalUrl || origin).origin; } catch {}
  const out = [];
  const re = /data-title="([^"]*)"/g;
  let m;
  while ((m = re.exec(html)) !== null) {
    const parsed = parseDaddyTitle(m[1]);
    if (!parsed) continue;
    // Bound scan to this event's channels div (ids/names never
    // bleed from the next event). Channel NAME is in title/data-ch.
    const tail = html.slice(m.index, m.index + 6000);
    const chanDiv = tail.match(/schedule__channels">([\s\S]*?)<\/div>/);
    const seen = new Set(), channels = [];
    for (const a of (chanDiv ? chanDiv[1] : tail).matchAll(
      /href="\/watch\.php\?id=(\d+)"(?:\s+title="([^"]*)")?/g)) {
      const id = a[1];
      if (!(+id > 0) || seen.has(id)) continue;
      seen.add(id);
      channels.push({ id, name: decodeEntities(String(a[2] || "")).trim() });
      if (channels.length >= 6) break;
    }
    if (!channels.length) continue;
    out.push({ ...parsed, origin, channels });
  }
  return out;
}
let daddyScheduleMemo = { ts: 0, rows: [] };
async function daddySchedule() {
  if (Date.now() - daddyScheduleMemo.ts < 5 * 60 * 1000 && daddyScheduleMemo.rows.length)
    return daddyScheduleMemo.rows;
  try {
    const { text, url } = await fetchTextWithUrl(DADDY_HOME, 8000, 2 * 1024 * 1024);
    const rows = parseDaddySchedule(text, url);
    if (rows.length) daddyScheduleMemo = { ts: Date.now(), rows };
    return rows.length ? rows : daddyScheduleMemo.rows;
  } catch { return daddyScheduleMemo.rows; }
}
async function collectDaddy() {
  const rows = await daddySchedule();
  const out = [];
  for (const ev of rows) {
    for (const ch of ev.channels) {
      out.push({
        home: ev.home, away: ev.away, league: ev.league,
        sport: ev.sport, startTs: ev.startTs, status: ev.status,
        src: {
          kind: "iframe",
          // Final origin (dlstreams.pk today), not dlhd.st hop.
          // Still captcha-hidden by hideAdServer; leg stays
          // uncollected, schedule is CDN programme proof below.
          ref: ev.origin + "/stream/stream-" + ch.id + ".php",
          quality: "",
          ...(ch.name ? { _channel: ch.name } : {}),
          _programme: ev.home + " vs " + ev.away,
        },
      });
    }
  }
  return out;
}

async function collectLivetv() {
  const html = await fetchLivetvWidget();
  const out = [];
  // Each row carries its kickoff in <td class="time">HH:MM</td>
  // (UTC) and the match as a gowm.php link. Rows without a link
  // (<span class="grey">) have no webplayer and are skipped.
  // The middle part is bounded (4000 chars) so the regex stays
  // fast over the whole widget.
  const re =
    /<td class="time"[^>]*>\s*(\d{1,2}:\d{2})\s*<\/td>[\s\S]{0,4000}?href="\/gowm\.php\?lid=(\d+)&(?:amp;)?eid=(\d+)"[^>]*>([^<]+)<\/a>/g;
  let m;
  while ((m = re.exec(html)) !== null) {
    const title = m[4]
      .replace(/&ndash;/g, "–")
      .replace(/&amp;/g, "&")
      .trim();
    const teams = splitVs(title);
    if (!teams) continue;
    let startTs = parseUtcTimeToday(m[1]);
    if (startTs) {
      const now = Math.floor(Date.now() / 1000);
      if (startTs < now - 3 * 3600) startTs += 24 * 3600; // tomorrow's early event
    }
    const status = startTs ? statusFor(startTs, null, "football") : "live";
    if (startTs && !status) continue;
    out.push({
      home: teams.home,
      away: teams.away,
      league: "",
      sport: "football",
      startTs,
      status,
      // kind livetv: the direct .m3u8 is resolved at click time
      // from the webplayer's P2P page (tvope events); youtube
      // events fall back to this same gowm URL as an iframe.
      // The ref host is livetv.sx (7 Dec 2026): livetv910.me's
      // origin is down (Cloudflare 522 on every page, embeds in
      // the user's Chrome said "refused to connect"), while
      // livetv.sx answers and 302-redirects gowm.php to the
      // current live mirror's webplayer (livetv932.me at the
      // time) — resolver fetches and browser embeds both follow.
      ...(livetvWidgetAt ? { _staleAt: livetvWidgetAt } : {}),
      src: {
        kind: "livetv",
        ref:
          "https://livetv.sx/gowm.php?lid=" + m[2] + "&eid=" + m[3],
        quality: "", _programme: title,
      },
    });
  }
  return out;
}

// Sports4U all-sports programme proof (27 Dec 2026): S4U lists
// India vs Sri Lanka watchable with 8 groups (TNT Sports 2,
// MAX/SOCCER PPV, A Sports...; Star excluded per user) and
// South Africa vs England on Sky Sports Cricket, but its own
// /watch/<ref>/live.m3u8 manifest is anti-scrape gated from
// datacentre IPs (403, homepage 403 too) — the s4u leg stays
// disabled. CDNLiveTV has the same fixture LIVE yet maps
// channels:[] and its TNT Sports 2 / Sky Sports Cricket /
// Willow channels are online and mint native HLS on Azure.
// Cross-wire: use S4U watchable+watch group labels ONLY as
// programme proof for CDNLiveTV channels that exist in its
// channel list. No S4U stream URL is listed or played.
let s4uProofMemo = { ts: 0, rows: [] };
async function s4uProof() {
  if (Date.now() - s4uProofMemo.ts < 5 * 60 * 1000)
    return s4uProofMemo.rows;
  const getJson = async (url, ms, cap) => {
    const r = await fetchGuarded(url,
      { headers: { "User-Agent": UA, Referer: S4U_ORIGIN + "/" } }, ms, cap);
    if (!r.ok) throw new Error("HTTP " + r.status);
    return JSON.parse(await r.text());
  };
  try {
    const [watchable, events] = await Promise.all([
      getJson(S4U_API + "/events/watchable", 6000, 512 * 1024),
      getJson(S4U_API + "/events?date=today", 8000, 4 * 1024 * 1024),
    ]);
    const watchMap = new Map(((watchable && watchable.data) || [])
      .filter((w) => w && w.id && w.streams > 0)
      .map((w) => [String(w.id), w]));
    // Candidate order matters (27 Dec India v Sri Lanka: no
    // server): events?date=today is start-ascending and carries
    // yesterday/finished rows first, so slice(0,80) spent the
    // whole proof budget on finished matches and the live
    // India fixture never got a proof row. Live first, then
    // starting soon, finished never.
    const nowMs = Date.now();
    const cand = ((events && events.data) || []).filter((ev) => {
      if (!ev || !watchMap.has(String(ev.id || "")) || !ev.name ||
          !splitVs(String(ev.name))) return false;
      const state = String((ev.status && ev.status.state) || "").toLowerCase();
      if (state === "finished" || state === "post") return false;
      const startMs = Date.parse(String(ev.start || ""));
      if (state !== "live" && Number.isFinite(startMs) &&
          (startMs < nowMs - 6 * 3600 * 1000 ||
           startMs > nowMs + 4 * 3600 * 1000)) return false;
      return true;
    }).sort((a, b) => {
      const rank = (ev) =>
        String((ev.status && ev.status.state) || "").toLowerCase() === "live" ? 0 : 1;
      const cricket = (ev) => /cricket/i.test(String(ev.sport || "")) ? 0 : 1;
      const dist = (ev) => {
        const t = Date.parse(String(ev.start || ""));
        return Number.isFinite(t) ? Math.abs(t - nowMs) : 9e15;
      };
      return (rank(a) - rank(b)) || (cricket(a) - cricket(b)) ||
        (dist(a) - dist(b));
    }).slice(0, 60);
    const rows = (await Promise.all(cand.map(async (ev, idx) => {
      const teams = splitVs(String(ev.name));
      // Full watch-group labels only for the top candidates
      // (live cricket first — India v Sri Lanka's TNT Sports 2
      // label exists only in watch groups, not watchable best);
      // the rest keep watchable best/top labels. Keeps the leg
      // inside its 9s deadline on a cold isolate.
      const watch = idx < (IS_WORKER ? 3 : 25) ? await withOptionalSub(() => getJson(
        S4U_API + "/events/" + encodeURIComponent(String(ev.id)) + "/watch",
        4000, 512 * 1024)).catch(() => null) : null;
      const labels = new Set();
      // Watchable best/top labels are proof even if the watch
      // fetch itself times out under the leg deadline.
      const w0 = watchMap.get(String(ev.id)) || {};
      for (const v of [w0.top, ...Object.values(w0.best || {})]) {
        const label = String(v || "").trim();
        if (label && !/star|hotstar/i.test(label)) labels.add(label);
      }
      for (const g of (watch && watch.data && watch.data.groups) || []) {
        const label = String(g.label || "").trim();
        // User said not Star Sports; PPV slot labels have no
        // CDNLiveTV channel equivalent and drop out on match.
        if (label && !/star|hotstar/i.test(label)) labels.add(label);
      }
      return labels.size ? { home: teams.home, away: teams.away, sport: String(ev.sport || ""), labels: [...labels] } : null;
    }))).filter(Boolean);
    s4uProofMemo = { ts: Date.now(), rows };
    return rows;
  } catch { return s4uProofMemo.rows; }
}
// Alias key for channel names (30 Dec audit): mapped
// "Sky Sports Football HD UK" vs online "Sky Sports Football
// FHD", "beIN Sports 1 SD" vs "beIN Sports 1 VIP FHD" — the
// exact online filter dropped every such channel. Strip only
// quality/VIP/country tokens; channel NUMBERS are identity and
// are never stripped or fuzzed (beIN 1 != beIN 2 != beIN).
function cdnAliasKey(name) {
  const drop = new Set(["hd", "fhd", "sd", "uhd", "4k", "vip",
    "uk", "us", "usa", "au", "aus", "ca", "can", "de", "fr", "es",
    "it", "in", "pk", "ae", "za", "nz", "ie", "pt", "nl", "br"]);
  return String(name || "").toLowerCase()
    .replace(/[^a-z0-9]+/g, " ").split(/\s+/)
    .filter((w) => w && !drop.has(w)).join("");
}
function cdnChannelForLabel(label, channelNames) {
  const exact = norm(label);
  if (!exact) return "";
  for (const name of channelNames)
    if (norm(name) === exact) return name;
  const want = cdnAliasKey(label);
  if (!want) return "";
  const q = (n) => /\bfhd\b/i.test(n) ? 3 : /\bhd\b/i.test(n) ? 2 : /\bsd\b/i.test(n) ? 1 : 0;
  let best = "";
  for (const name of channelNames) {
    if (cdnAliasKey(name) !== want) continue;
    if (!best || q(name) > q(best)) best = name;
  }
  return best;
}

async function collectCdnlivetv() {
  // Events endpoint only — it is the one match -> channel
  // mapping that exists. The channels endpoint lists 24/7
  // channels with no program info, so a channel is attached
  // ONLY when an event maps it: attaching a 24/7 channel to a
  // match it does not carry shows the wrong match (FlyEmbed,
  // round 7). Events with no mapped channels contribute
  // nothing. Coverage is thin for soccer (1 event at check)
  // and heavy on NFL / Basketball — CDN attaches to few
  // football matches, and that is the honest outcome.
  // Event times are "YYYY-MM-DD HH:MM", read as UTC (an NFL
  // 01:15 start is the Sunday 20:15 US game).
  // sv197: free-plan event->channel mapping is empty upstream
  // (282 events, channels:[] for all). Programme proof now comes
  // from S4U watch labels AND the Daddy schedule (event -> named
  // channels, 66/282 exact-pair events with an online CDN channel
  // at probe). Channel attached only on exact pair + online mint.
  const [data, proofRows, channelData, daddyRows] = await Promise.all([
    fetchJson(CDNLIVE_EVENTS),
    s4uProof().catch(() => []),
    fetchJson(CDNLIVE_CHANNELS).catch(() => null),
    daddySchedule().catch(() => []),
  ]);
  const channelNames = ((channelData && channelData.channels) || [])
    .filter((c) => c && String(c.status || "").toLowerCase() === "online")
    .map((c) => String(c.name || "").trim()).filter(Boolean);
  const onlineSet = new Set(channelNames.map((n) => norm(n)));
  const out = [];
  const roots = [];
  if (data && typeof data === "object") {
    if (Array.isArray(data)) roots.push(data);
    else for (const v of Object.values(data)) roots.push(v);
  }
  for (const root of roots) {
    if (!root || typeof root !== "object") continue;
    for (const [cat, evs] of Object.entries(root)) {
      if (!Array.isArray(evs)) continue;
      for (const ev of evs) {
        if (!ev || typeof ev !== "object") continue;
        const home = cleanDaddyTeam(ev.homeTeam || "");
        const away = cleanDaddyTeam(ev.awayTeam || "");
        if (!home || !away) continue;
        const sp0 = String(ev.start || "").split(" ");
        const ep0 = String(ev.end || "").split(" ");
        const startTs0 = sp0.length === 2 ? parseUtcDateTime(sp0[0], sp0[1]) : null;
        const endsAt0 = ep0.length === 2 ? parseUtcDateTime(ep0[0], ep0[1]) : null;
        let channels = Array.isArray(ev.channels) ? ev.channels : [];
        let programme = "", programmeProof = "";
        if (!channels.length) {
          const pair = (r) =>
            (namesMatch(r.home, home) && namesMatch(r.away, away)) ||
            (namesMatch(r.home, away) && namesMatch(r.away, home));
          const labelSources = [];
          const s4u = proofRows.find(pair);
          if (s4u) labelSources.push(["s4u-schedule", s4u.labels]);
          const daddy = daddyRows.find((r) => pair(r) &&
            !sportsConflict(cat, ev.tournament || "", r.sport, r.league) &&
            !(startTs0 && r.startTs && Math.abs(r.startTs - startTs0) > 3 * 3600));
          if (daddy) labelSources.push(["daddy-schedule",
            daddy.channels.map((c) => c.name).filter(Boolean)]);
          for (const [kind, labels] of labelSources) {
            const mapped = [...new Set(labels
              .map((label) => cdnChannelForLabel(label, channelNames))
              .filter(Boolean))];
            if (!mapped.length) continue;
            programme = home + " vs " + away;
            programmeProof = kind;
            channels = mapped.map((channel_name) =>
              ({ channel_name, channel_code: "" }));
            break;
          }
        }
        if (onlineSet.size) {
          // Alias-normalise against the online list instead of
          // exact-filtering: a mapped HD UK / SD name resolves
          // to its online FHD / VIP twin (same channel number),
          // and the mint uses the ONLINE name. No alias twin =
          // genuinely offline, dropped as before.
          const seenCh = new Set();
          channels = channels.map((ch) => {
            const cname = String((ch && ch.channel_name) || "").trim();
            if (!cname) return null;
            if (onlineSet.has(norm(cname))) return ch;
            const twin = cdnChannelForLabel(cname, channelNames);
            return twin ? { channel_name: twin, channel_code: "" } : null;
          }).filter((ch) => {
            if (!ch) return false;
            const k = norm(ch.channel_name);
            if (seenCh.has(k)) return false;
            seenCh.add(k); return true;
          });
        }
        if (!channels.length) continue;
        const startTs = startTs0, endsAt = endsAt0;
        const status = startTs ? statusFor(startTs, endsAt, cat) : "live";
        if (startTs && !status) continue;
        // Cap at 3 channels per event: an NFL game maps 15+
        // channels (every broadcaster carrying it), and each
        // becomes a Server — 16 parallel feeds of the same
        // match flood the Server list. The first 3 in the
        // event's own order are the main broadcasts.
        const orderedChannels = [...channels].sort((a, b) =>
          (starCricketProofFields(b && b.channel_name, home, away, cat + " " + (ev.tournament || ""), startTs, endsAt) ? 1 : 0) -
          (starCricketProofFields(a && a.channel_name, home, away, cat + " " + (ev.tournament || ""), startTs, endsAt) ? 1 : 0));
        for (const ch of orderedChannels.slice(0, 3)) {
          if (!ch || typeof ch !== "object") continue;
          const cname = String(ch.channel_name || "").trim();
          if (!cname) continue;
          const ccode = String(ch.channel_code || "").trim();
          out.push({
            home,
            away,
            league: ev.tournament || "",
            sport: cat,
            startTs,
            status,
            ...entryLogos(ev.poster || ev.thumbnail, ev.homeLogo || ev.home_logo, ev.awayLogo || ev.away_logo),
            ...(scoreFrom(ev) || {}),
            // kind cdnlivetv: the native 720p .m3u8 is minted
            // at click time (?resolve=1) from the channel
            // player page and playlist-verified there.
            src: {
              kind: "cdnlivetv",
              ref: cname + "||" + ccode,
              quality: "720p", _channel: cname,
              ...(programme ? { _programme: programme,
                _programmeProof: programmeProof,
                _proofStart: startTs || Math.floor(Date.now() / 1000),
                _proofUntil: (endsAt && startTs && endsAt > startTs)
                  ? endsAt
                  : (startTs || Math.floor(Date.now() / 1000)) + slotSecForSport(cat),
                programmeProven: true } : {}),
              ...(starCricketProofFields(cname, home, away, cat + " " + (ev.tournament || ""), startTs, endsAt) || {}),
              // No iframe fallback: the player page plays the
              // same (possibly provider-capped) playlist behind
              // unsandboxed ad scripts (18 Dec 2026).
            },
          });
        }
      }
    }
  }
  return out;
}

async function collectZicotv() {
  // One clean events API (no auth, ACAO *). Iframe-only: the
  // 4 "direct" entries are fake (a viloud wrapper around an
  // unreachable host) and are skipped. Hosts already covered
  // by other upstreams (taifood-blog.asia = ppv, dlhd.pk /
  // thedaddy.li = DaddyLive) and placeholder hosts
  // (google.com) are filtered out so the same embed never
  // appears twice as two different Servers. FHD/UHD names
  // first; capped at 4 servers per match.
  // vcdn-4758.website (2 Dec 2026, round 16): PROVEN DEAD in
  // the user's Chrome on two matches (Kiel vs Köln: 4 servers
  // — error 233011 / black loading screens; Stuttgart vs
  // Dresden: same error) — the embed page loads and its
  // manifest request returns 200, but the video never plays.
  // The direct manifest is IP-bound (403 from any server), so
  // it cannot be minted either. Dropped outright, same call
  // as the RAVEN/Eventos filter.
  const data = await fetchJson(ZICO_API);
  const arr = Array.isArray(data && data.data) ? data.data : [];
  // Wrong-match guard (6 Dec 2026): an "own" source is a 24/7
  // channel (channel_id), not a per-match feed. Channel 19
  // (Movistar Deportes) was attached to 8 concurrent live events
  // and channel 36 to 3 — one channel cannot carry them all, and
  // Erzurumspor vs Kocaelispor played a different match. Count
  // concurrent attachments; a reused channel is dropped unless
  // its name proves this match (both teams named).
  const ownChannelUse = new Map();
  for (const e of arr) {
    if (!e || ["finished","postponed","cancelled"].includes(String(e.status||"").toLowerCase())) continue;
    for (const src of Array.isArray(e.sources) ? e.sources : []) {
      if (src && src.source === "own" && src.channel_id != null)
        ownChannelUse.set(src.channel_id, (ownChannelUse.get(src.channel_id)||0)+1);
    }
  }
  const out = [];
  const BLOCKED = [
    "google.com",
    "taifood-blog.asia",
    "dlhd.pk",
    "thedaddy.li",
    "vcdn-4758.website",
    "sportio.cc", // parked for-sale lander, proven 6 Dec 2026 (probe from Vercel times out, so hard-block)
    "bestembeds.buzz", // CF Website Access Blocked, proven 6 Dec 2026
    // Popunder/wrong-match embeds (18 Dec 2026): zicotvgo "own"
    // DAZN regional players played a different match entirely
    // (Trabzonspor BK v Galatasaray basketball card played
    // Gaziantep FK football) with a popunder on tap. The event
    // title on the source is not programme proof. Daddy-family
    // captcha embeds likewise never list (hideAdServer backstop).
    "zicotvgo.sbs",
    "dlhd.st",
    "dembed.st",
  ];
  for (const e of arr) {
    if (!e || typeof e !== "object") continue;
    const home = String(e.home_team || "").trim();
    const away = String(e.away_team || "").trim();
    if (!home || !away) continue;
    const st = String(e.status || "").toLowerCase();
    if (st === "finished" || st === "postponed" || st === "cancelled")
      continue;
    const startTs =
      typeof e.start_time === "string"
        ? Math.floor(Date.parse(e.start_time) / 1000)
        : null;
    const status = startTs ? statusFor(startTs, null, e.sport_category) : "live";
    if (startTs && !status) continue;
    const kept = [];
    for (const s of Array.isArray(e.sources) ? e.sources : []) {
      if (!s || s.type !== "iframe") continue;
      const url = String(s.url || "").trim();
      if (!url.startsWith("http") || isLandingEmbedUrl(url)) continue;
      const hm = url.match(/^https?:\/\/([^/:?#]+)/);
      const host = hm ? hm[1].toLowerCase() : "";
      if (!host) continue;
      if (BLOCKED.some((b) => host === b || host.endsWith("." + b)))
        continue;
      const nm = String(s.name || "");
      // Generic catch-all channels (ZicoTV "own" assignments like
      // "[RAVEN] Eventos MAX 2" / "[RAVEN] DAZN EVENTOS 16") are
      // not real match feeds: playback of one showed a moving
      // NO SIGNAL / PREVIEW test pattern 3h into the match, and
      // the names are auto-numbered slots (EVENTOS 10..20) shared
      // across unrelated events. Drop them — a wrong feed is
      // worse than no server.
      if (/raven/i.test(nm) || /eventos/i.test(nm)) continue;
      if (s.source === "own" && s.channel_id != null &&
          (ownChannelUse.get(s.channel_id)||0) > 1 &&
          !(titleHasTeam(norm(nm), home) && titleHasTeam(norm(nm), away)))
        continue; // reused 24/7 channel, programme unproven
      const q = /UHD/i.test(nm)
        ? "UHD"
        : /FHD/i.test(nm)
          ? "FHD"
          : /\bHD\b/i.test(nm)
            ? "HD"
            : /SD/i.test(nm)
              ? "SD"
              : "";
      // Channel-slug embeds (exmxbxe/embed/tntsports1-uk,
      // dlhd stream-N, streamic .../dazn1.php) are 24/7 channel
      // feeds: programme can roll to another match. Rank below
      // match-specific embeds (10), above ad-overlay dembed (12).
      const channelSlug = /exmxbxe\.cfd\/embed\/|dlhd\.st\/stream\/stream-\d+|streamic\.st\/|xyzstreams\.st\/embed\?|lovecdn\.ru\//.test(url);
      const starProof = (!(s.source === "own" && s.channel_id != null &&
          (ownChannelUse.get(s.channel_id)||0) > 1))
        ? starCricketProofFields(nm.replace(/^\[[^\]]+\]\s*/, ""), home, away,
            (e.sport_category || "") + " " + (e.league || ""), startTs, null)
        : null;
      kept.push({ url, q, nm, rank: channelSlug ? 11 : undefined, starProof });
    }
    const rankQ = (q) =>
      q === "UHD" ? 0 : q === "FHD" ? 1 : q === "HD" ? 2 : 3;
    kept.sort((a, b) => rankQ(a.q) - rankQ(b.q));
    for (const k of kept.slice(0, 4)) {
      // bp.zicotv.cc player pages can be minted natively by the
      // viewer's browser (kind "zico", ref = player id); every
      // other host stays an embed.
      const zm = k.url.match(
        /^https:\/\/bp\.zicotv\.cc\/api\/player\/(\d+)\/?(?:[?#].*)?$/
      );
      out.push({
        home,
        away,
        league: e.league || "",
        sport: e.sport_category || "",
        startTs,
        status,
        ...entryLogos(e.thumbnail_url || e.photo_url,
          e.home_team_badge, e.away_team_badge),
        ...(scoreFrom(e) || {}),
        _popular: numOrNull(e.viewers ?? e.watching ?? e.popular) || undefined,
        src: zm
          ? { kind: "zico", ref: zm[1], quality: k.q, iframe: k.url, _channel: k.nm, ...(k.starProof || {}) }
          : { kind: "iframe", ref: k.url, quality: k.q, _channel: k.nm, ...(k.starProof || {}), ...(k.rank ? { _rankOverride: k.rank } : {}) },
      });
    }
  }
  return out;
}

// --- Huribatas + DAMITV collectors (22 Dec 2026) -----------------
// Both are embed-only event sources: kind huri/dami, ref = the
// embed URL, resolved at click time to {kind:"iframe"} with no
// server-side probe and no Vercel video proxying. The site labels
// them Server N like every other source; no provider name ships
// in the UI. Short in-memory memos (~45s, inside the snapshot's
// 60s TTL) keep single+list builds from refetching either feed;
// nothing is persisted and link URLs are never logged.

let huriDiscovery = null; // {path, key:Buffer, at}
let huriMemo = { ts: 0, out: null };
let damiMemo = { ts: 0, out: null };
let damiRawMemo = { ts: 0, data: null }; // shared with SportivoNow skip logic
const EMBED_LEG_MEMO_MS = 45000;

function cloneEntries(list) {
  return list.map((e) => ({ ...e, src: { ...e.src } }));
}
// Memoised collector entries carry their true data time so
// legMemo/buildOut never restamp a stale leg as fresh (§1c/§2).
function staleEntries(list, ts) {
  return cloneEntries(list).map((e) => ({ ...e, _staleAt: ts || Date.now() }));
}

// Discover feed path + key from the site's own bundles:
// homepage -> GameGrid script -> its data.<hash>.js import ->
// adjacent `/live/*.bin` path and 44-char base64 key constants.
function huriGridPath(home) {
  const m = String(home || "").match(
    /(?:src|href)\s*=\s*["'](\/_astro\/GameGrid[^"']+\.js)["']/);
  return m ? m[1] : null;
}
function huriDataChunk(grid) {
  const m = String(grid || "").match(
    /from\s*["']\.\/(data\.[^"']+\.js)["']/);
  return m ? m[1] : null;
}
function huriFeedConstants(bundle) {
  const text = String(bundle || "");
  let m = text.match(
    /`(\/live\/[^`]*\.bin)`\s*,\s*[A-Za-z_$][\w$]*\s*=\s*`([A-Za-z0-9+/]{43}=)`/);
  if (!m) {
    const p = text.match(/`(\/live\/[^`]*\.bin)`/);
    const k = text.match(/`([A-Za-z0-9+/]{43}=)`/);
    if (p && k) m = [null, p[1], k[1]];
  }
  return m ? { path: m[1], keyB64: m[2] } : null;
}
async function discoverHuribatas() {
  const home = await fetchText(HURI_ORIGIN + "/", 2500, 512 * 1024);
  const gg = huriGridPath(home);
  if (!gg) throw new Error("huri grid script not found");
  const grid = await fetchText(HURI_ORIGIN + gg, 2500, 256 * 1024);
  const dm = huriDataChunk(grid);
  if (!dm) throw new Error("huri data chunk not found");
  const bundle = await fetchText(
    HURI_ORIGIN + "/_astro/" + dm, 2500, 512 * 1024);
  const fc = huriFeedConstants(bundle);
  const m = fc ? [null, fc.path, fc.keyB64] : null;
  if (!m) throw new Error("huri feed constants not found");
  const key = Buffer.from(m[2], "base64");
  if (key.length !== 32) throw new Error("huri key length");
  huriDiscovery = { path: m[1], key, at: Date.now() };
  return huriDiscovery;
}

async function fetchHuribatasGames() {
  // Cold start: fetch the feed at its current path in parallel
  // with bundle discovery (3 sequential RTTs + feed would risk
  // the 4s leg cap); if discovery finds a different path, the
  // prefetched blob is discarded and the real path fetched.
  let prefetched = null;
  if (!huriDiscovery) {
    prefetched = fetchWithTimeout(
      HURI_ORIGIN + "/live/data.bin", 3000, { maxBytes: 512 * 1024 })
      .then(async (r) => (r.ok ? Buffer.from(await r.arrayBuffer()) : null))
      .catch(() => null);
    await discoverHuribatas();
  }
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      let blob = null;
      if (prefetched && huriDiscovery.path === "/live/data.bin") {
        blob = await prefetched;
        prefetched = null;
      }
      if (!blob) {
        const r = await fetchWithTimeout(
          HURI_ORIGIN + huriDiscovery.path, 3000, { maxBytes: 512 * 1024 });
        if (!r.ok) throw new Error("HTTP " + r.status);
        blob = Buffer.from(await r.arrayBuffer());
      }
      if (blob.length < 29) throw new Error("huri blob short");
      // AES-256-GCM: IV = first 12 bytes, tag = last 16, the
      // plaintext is gzip JSON {updated, games:[...]}.
      const crypto = require("crypto");
      const zlib = require("zlib");
      const decipher = crypto.createDecipheriv(
        "aes-256-gcm", huriDiscovery.key, blob.subarray(0, 12));
      decipher.setAuthTag(blob.subarray(blob.length - 16));
      const plain = Buffer.concat([
        decipher.update(blob.subarray(12, blob.length - 16)),
        decipher.final(),
      ]);
      const data = JSON.parse(zlib.gunzipSync(plain).toString("utf8"));
      return Array.isArray(data && data.games) ? data.games : [];
    } catch (e) {
      if (attempt === 1) throw e;
      // Key/path may have rotated with a new bundle: re-discover
      // once and retry. Error text never carries a link URL.
      huriDiscovery = null;
      await discoverHuribatas();
    }
  }
  return [];
}

function huriLinks(game) {
  const seen = new Set();
  const links = [];
  for (const zone of Array.isArray(game.zones) ? game.zones : []) {
    for (const link of (zone && Array.isArray(zone.links)) ? zone.links : []) {
      const url = String((link && link.url) || "").trim();
      if (!url || seen.has(url) || !parsePublicUrl(url, true) || isLandingEmbedUrl(url)) continue;
      seen.add(url);
      const label = String((link && (link.label || link.channel || link.name)) || "").trim();
      links.push({
        url,
        quality: /\bhd\b/i.test(label) ? "HD" : "",
        channel: label && !/^(hd|sd|server|link|stream|quality)\b/i.test(label)
          ? label.replace(/\b(hd|sd)\b/gi, "").trim() : "",
      });
    }
  }
  // HD-labelled first (stable), capped like the other embed legs.
  return links
    .map((l, i) => ({ l, i }))
    .sort((a, b) => (b.l.quality ? 1 : 0) - (a.l.quality ? 1 : 0) || a.i - b.i)
    .map((x) => x.l)
    .slice(0, 4);
}

async function collectHuribatas() {
  if (huriMemo.out && Date.now() - huriMemo.ts < EMBED_LEG_MEMO_MS) {
    return staleEntries(huriMemo.out, huriMemo.ts);
  }
  let games;
  try { games = await fetchHuribatasGames(); }
  catch (e) {
    if (huriMemo.out && Date.now() - huriMemo.ts < 10 * 60 * 1000)
      return staleEntries(huriMemo.out, huriMemo.ts);
    throw e;
  }
  const parsed = [];
  for (const g of games) {
    if (!g || typeof g !== "object") continue;
    const home = String((g.t1 && g.t1.name) || "").trim();
    const away = String((g.t2 && g.t2.name) || "").trim();
    const startTs = Math.floor(Date.parse(g.time || g.from || "") / 1000);
    if (!home || !away || !startTs) continue;
    const endTs = Math.floor(Date.parse(g.end || "") / 1000) || null;
    parsed.push({
      home, away, startTs, endTs,
      league: String(g.league || "").trim(),
      sport: String(g.sport || "").trim(),
      format: String(g.format || "").trim(),
      links: huriLinks(g),
    });
  }
  const leagueWords = (text) => new Set(
    String(text || "").toLowerCase().replace(/[^a-z ]+/g, " ")
      .split(/\s+/).filter((w) => w.length > 2));
  const out = [];
  const seenEntry = new Set();
  for (const g of parsed) {
    // Links are null until live / <=60 min before kickoff. A
    // fixture without links emits nothing: the aggregator has no
    // source-less row, and a promised-but-dead server is worse
    // than listing the match only once its links exist (other
    // legs may still list it meanwhile).
    if (!g.links.length) continue;
    let { home, away, league, startTs, endTs } = g;
    if (norm(home) === norm(away)) {
      // Generic placeholder row ("BBL 2026 vs BBL 2026") carrying
      // the real fixture's links while the named row's are still
      // null (22 Dec 2026 BBL). Attach to the single same-sport
      // sibling at the same start with a shared league word;
      // ambiguous generics are dropped rather than guessed onto
      // the wrong match. No sibling: keep the placeholder row —
      // single-match league+start proof can still use it.
      const gw = leagueWords(g.league);
      const siblings = parsed.filter((x) =>
        x !== g && norm(x.home) !== norm(x.away) &&
        x.sport === g.sport &&
        Math.abs(x.startTs - g.startTs) <= 45 * 60 &&
        (!gw.size || [...leagueWords(x.league)].some((w) => gw.has(w))));
      if (siblings.length > 1) continue;
      if (siblings.length === 1) {
        ({ home, away, league, startTs, endTs } = siblings[0]);
      }
    }
    const status = statusFor(
      startTs, endTs, g.sport + " " + league + " " + g.format);
    if (!status) continue;
    for (const link of g.links) {
      const key = norm(home) + "|" + norm(away) + "|" + startTs + "|" + link.url;
      if (seenEntry.has(key)) continue;
      seenEntry.add(key);
      out.push({
        home, away, league, sport: g.sport, startTs, status,
        // Event-row assignment is programme proof (2 Jan 2027):
        // without it, a channel-labelled link became a generic
        // channel feed and identityOk rejected it unless the
        // embed URL itself named the fixture — huri=0 even when
        // links were published. _channel stays for conflict
        // demotion when one channel is claimed by two fixtures.
        src: { kind: "huri", ref: link.url, quality: link.quality, iframe: link.url,
          _programme: home + " vs " + away,
          ...(link.channel ? { _channel: link.channel } : {}) },
      });
    }
  }
  huriMemo = { ts: Date.now(), out };
  return staleEntries(out, huriMemo.ts);
}

async function collectDamitv() {
  if (damiMemo.out && Date.now() - damiMemo.ts < EMBED_LEG_MEMO_MS) {
    return staleEntries(damiMemo.out, damiMemo.ts);
  }
  let data = null;
  // Mirrors race in parallel (26 Dec 2026: sequential primary
  // 3.5s timeout ate the leg budget, mirror never tried, list
  // flipped 126 -> 37). First plausible payload wins.
  try {
    data = await firstSuccessMirror(DAMI_APIS.map((api) => async () => {
      const d = await fetchJson(api, 6000);
      if (!d || !Array.isArray(d.streams) || !d.streams.length)
        throw new Error("implausible dami payload");
      return d;
    }));
  } catch (e) {
    // Stale-if-error: a memo up to 10 min old beats dropping
    // ~90 fixtures; serve-time revalidation drops finished rows.
    if (damiMemo.out && Date.now() - damiMemo.ts < 10 * 60 * 1000)
      return staleEntries(damiMemo.out, damiMemo.ts);
    throw e;
  }
  damiRawMemo = { ts: Date.now(), data };
  const categories = Array.isArray(data.streams) ? data.streams : [];
  const out = [];
  for (const cat of categories) {
    for (const s of (cat && Array.isArray(cat.streams)) ? cat.streams : []) {
      if (!s || s.always_live) continue;
      const category = String(s.category_name || (cat && cat.category) || "").trim();
      if (/24\/7/.test(category)) continue;
      const st = String(s.status || "").toLowerCase();
      if (["finished", "cancelled", "canceled", "postponed"].includes(st)) continue;
      let home = String((s.teams && s.teams.home && s.teams.home.name) || "").trim();
      let away = String((s.teams && s.teams.away && s.teams.away.name) || "").trim();
      if (!home || !away) {
        const teams = splitVs(String(s.name || ""));
        if (!teams) continue; // session titles (darts day, F1) are not matches
        home = teams.home;
        away = teams.away;
      }
      if (norm(home) === norm(away)) continue;
      const startTs = typeof s.starts_at === "number" && s.starts_at > 0
        ? s.starts_at : null;
      const endsAt = typeof s.ends_at === "number" && s.ends_at > 0
        ? s.ends_at : null;
      const league = String(s.league || "").trim();
      const status = startTs
        ? statusFor(startTs, endsAt, category + " " + league)
        : st === "live" ? "live" : null;
      if (!status) continue; // past the live window or >24h out
      const rawSources = (Array.isArray(s.sources) ? s.sources : [])
        .filter((x) => x && parsePublicUrl(String(x.embed || "").trim(), true) && !isLandingEmbedUrl(String(x.embed || "").trim()))
        .map((x, i) => ({
          url: String(x.embed).trim(),
          // Channel name kept internal (_channel, identity/
          // conflict only, never surfaced); HD/SD is quality.
          channel: String(x.name || x.channel || s.channel || "").trim(),
          quality: x.hd ? "HD" : x.sd ? "SD" : "",
          rank: x.hd ? 0 : x.sd ? 2 : 1,
          i,
        }))
        .sort((a, b) => a.rank - b.rank || a.i - b.i);
      const seen = new Set();
      const sources = [];
      for (const src of rawSources) {
        if (seen.has(src.url)) continue;
        seen.add(src.url);
        sources.push(src);
        if (sources.length >= 4) break;
      }
      if (!sources.length && parsePublicUrl(String(s.embed || "").trim(), true) && !isLandingEmbedUrl(String(s.embed || "").trim())) {
        sources.push({ url: String(s.embed).trim(), quality: "",
          channel: String(s.channel || "").trim() });
      }
      for (const src of sources) {
        out.push({
          home, away, league, sport: category, startTs, status,
          ...entryLogos(s.poster || s.thumbnail || s.image,
            s.teams && s.teams.home && (s.teams.home.logo || s.teams.home.logo_url),
            s.teams && s.teams.away && (s.teams.away.logo || s.teams.away.logo_url)),
          ...(scoreFrom(s) || {}),
          src: { kind: "dami", ref: src.url, quality: src.quality, iframe: src.url,
            _programme: home + " vs " + away, // sv191 event-row proof; _channel conflict still demotes shared channels
            ...(src.channel ? { _channel: src.channel } : {}) },
        });
      }
    }
  }
  damiMemo = { ts: Date.now(), out };
  return staleEntries(out, damiMemo.ts);
}

/* Offside collector (28 Dec 2026): public API, no auth, ACAO *,
   CC s-maxage=30. status=all was 265 matches / 286 sources but
   only 92 matches carry sources and statusFor's 24h window
   keeps ~28 matches / ~120 embeds — the rest is a far-future
   schedule (to Mar 2027), not coverage. Football-heavy, NO
   cricket. One fetch, 45s memo + stale-if-error like huri/dami
   (legMemo also covers list mode); no per-match fetches here,
   so Worker CPU is one 194KB JSON parse per memo window.
   Channel names stay in _channel (identity/conflict only);
   only HD/SD becomes the generic quality label. Same
   channel+quality via two shapes (aura native vs tim embed of
   one ESPN feed) is one feed: keep the better route, HD and
   SD both kept, PC-only kept beside its non-PC twin. */
let offsideMemo = { ts: 0, out: null };
async function collectOffside() {
  if (offsideMemo.out && Date.now() - offsideMemo.ts < EMBED_LEG_MEMO_MS) {
    return staleEntries(offsideMemo.out, offsideMemo.ts);
  }
  let data = null;
  try {
    // One retry inside the 9s leg cap (29 Dec 2026: a single
    // 6s fetch timeout on a cold isolate = offside 0 in the
    // published snapshot; upstream s-maxage=30 makes the
    // retry a CDN hit in the common case). Budget refusal is
    // not retried: it would throw identically.
    try {
      data = await fetchJson(OFFSIDE_API, 4000);
    } catch (e1) {
      if (e1 && e1.code === "SUB_BUDGET") throw e1;
      data = await fetchJson(OFFSIDE_API, 4000);
    }
    if (!data || !Array.isArray(data.matches) || !data.matches.length)
      throw new Error("implausible offside payload");
  } catch (e) {
    if (offsideMemo.out && Date.now() - offsideMemo.ts < 10 * 60 * 1000)
      return staleEntries(offsideMemo.out, offsideMemo.ts);
    throw e;
  }
  const TYPE_ORDER = { aura: 0, league: 1, echo: 2, tim: 3, ppv: 4 };
  const refCount = new Map();
  for (const m of data.matches)
    for (const s of (m && Array.isArray(m.sources)) ? m.sources : [])
      if (s && s.embed_url) refCount.set(String(s.embed_url), (refCount.get(String(s.embed_url)) || 0) + 1);
  const out = [];
  for (const m of data.matches) {
    if (!m || !Array.isArray(m.sources) || !m.sources.length) continue;
    const home = String(m.home || "").trim();
    const away = String(m.away || "").trim();
    if (!home || !away || norm(home) === norm(away)) continue;
    const startTs = Math.floor(Date.parse(m.starts_at || "") / 1000) || null;
    const endsAt = Math.floor(Date.parse(m.live_until || "") / 1000) || null;
    const league = String(m.league || "").trim();
    const sport = String(m.sport || "").trim();
    const status = startTs ? statusFor(startTs, endsAt, sport + " " + league) : null;
    if (!status) continue; // >24h out or past live cap
    const rows = [];
    for (const s of m.sources) {
      const ref = String((s && s.embed_url) || "").trim();
      const t = offsideType(ref);
      if (!t || !parsePublicUrl(ref, true) || isLandingEmbedUrl(ref)) continue;
      const name = String((s && s.name) || "").trim();
      const pcOnly = /pc only/i.test(name);
      const quality = /^HD\b/i.test(name) ? "HD" : /^SD\b/i.test(name) ? "SD" : "";
      const channel = name.replace(/^(HD|SD)\s*\|\s*/i, "")
        .replace(/\s*[—-]\s*PC only$/i, "").trim();
      rows.push({ ref, t, quality, channel, pcOnly,
        shared: (refCount.get(ref) || 0) > 1 });
    }
    rows.sort((a, b) =>
      (a.pcOnly - b.pcOnly) ||
      (TYPE_ORDER[a.t] - TYPE_ORDER[b.t]) ||
      ((a.quality === "SD") - (b.quality === "SD")));
    const seenFeed = new Set();
    for (const r of rows) {
      const feedKey = norm(r.channel) + "|" + r.quality + "|" + (r.pcOnly ? "pc" : "");
      if (r.channel && seenFeed.has(feedKey)) continue; // same feed, worse route
      seenFeed.add(feedKey);
      out.push({
        home, away, league, sport, startTs, status,
        ...entryLogos(m.poster || m.thumbnail || m.image,
          m.home_logo || m.homeLogo, m.away_logo || m.awayLogo),
        ...(scoreFrom(m) || {}),
        src: { kind: "offside", ref: r.ref, quality: r.quality,
          iframe: r.ref, _channel: r.channel,
          ...(r.shared ? { _sharedRef: true } : {}),
          // PC-only DASH may not play on mobile: keep the
          // server, rank it behind every normal embed.
          ...(r.pcOnly ? { _rankOverride: 9.8 } : {}) },
      });
    }
  }
  offsideMemo = { ts: Date.now(), out };
  return staleEntries(out, offsideMemo.ts);
}


// --- AuraSports collector (2 Jan 2027) ------------------------
// Schedule API (found in the site bundle, verified live):
// GET aurasports.xyz/api/schedule -> [{category_name, schedule:
// [{id:"espn-<eventId>", title, league_name, date (ms), status,
// teams:{home:{name,badge},away:{...}}, thumbnail, sources:
// [{server:"admin"|"beta"|"sigma", url}]}]}] — 102 fixtures /
// 16 live at probe, every live fixture carrying an Admin source.
// Admin is the ad-free server (site announcement; Arsenal-
// Ipswich exact picture + no ads verified in Aayush Chrome/MRET
// tab 339485276); Beta/Sigma are third-party and may carry ads
// by the site's own admission, so they are NOT wired. Admin
// inner is clappr.embedme.cfd/clappr/espn-<id> (title = exact
// fixture, auraplay + segment-decoder; scatter script stripped
// by the player proxy at resolve). Listed-live-must-play: live
// rows emit only after that inner probes good; upcoming rows
// emit when an Admin source exists and re-gate when live.
// Fixtures with no Admin source yet are not listed from this
// leg (other legs may list them); generic Server labels only.
const AURA_LEAGUE_SPORT = [
  [/premier league|laliga|serie a|ligue 1|efl|bundesliga|champions league|europa|fa cup|eredivisie|primeira|mls/i, "football"],
  [/\bnba\b|basketball/i, "basketball"],
  [/\bnhl\b|ice hockey/i, "hockey"],
  [/\bnfl\b|ncaaf|american football/i, "american-football"],
  [/boxing|mma|ufc/i, "fighting"],
  [/cricket/i, "cricket"], [/tennis/i, "tennis"], [/rugby/i, "rugby"],
  [/baseball|mlb/i, "baseball"], [/golf/i, "golf"], [/darts/i, "darts"],
  [/volleyball/i, "volleyball"], [/handball/i, "handball"],
  [/formula|motorsport|f1/i, "motorsport"],
];
function auraSportForLeague(league) {
  for (const [re, sport] of AURA_LEAGUE_SPORT)
    if (re.test(String(league || ""))) return sport;
  return "";
}
// Pure parser (unit-tested) over the schedule payload.
function parseAuraSportsSchedule(data) {
  const out = [];
  const seen = new Set();
  for (const cat of Array.isArray(data) ? data : []) {
    for (const m of (cat && Array.isArray(cat.schedule)) ? cat.schedule : []) {
      const espnId = String((m && (m.id || m.match_id)) || "")
        .replace(/^espn-/, "");
      if (!/^\d+$/.test(espnId) || seen.has(espnId)) continue;
      const home = String(m.teams?.home?.name || "").trim();
      const away = String(m.teams?.away?.name || "").trim();
      if (!home || !away || norm(home) === norm(away)) continue;
      const admin = (Array.isArray(m.sources) ? m.sources : [])
        .some((x) => x && x.server === "admin");
      if (!admin) continue; // beta/sigma may carry ads: not wired
      const league = String(m.league_name || cat.category_name || "").trim();
      const sport = auraSportForLeague(league + " " + (cat.category_name || ""));
      const startTs = m.date ? Math.floor(Number(m.date) / 1000) : null;
      const status = startTs ? statusFor(startTs, null, sport + " " + league)
        : (m.status === "live" ? "live" : null);
      if (!status) continue;
      seen.add(espnId);
      out.push({ espnId, home, away, league, sport, startTs, status,
        poster: m.thumbnail || "",
        homeLogo: m.teams?.home?.badge || "",
        awayLogo: m.teams?.away?.badge || "" });
    }
  }
  return out;
}
async function auraInnerPlayable(espnId, home, away) {
  try {
    const r = await fetchGuarded(
      "https://clappr.embedme.cfd/clappr/espn-" + espnId,
      { headers: { "User-Agent": UA,
        Referer: "https://play.aurasportsplayer.cfd/" } }, 3500, 65536);
    if (!r.ok) return false;
    const body = await r.text();
    if (!/auraplay/.test(body) || !/segment-decoder/.test(body))
      return false;
    const title = ((body.match(/"title"\s*:\s*"([^"]+)"/) || [])[1] || "");
    if (title && home && away) {
      const words = (x) => String(x).toLowerCase().split(/[^a-z]+/)
        .filter((w) => w.length > 2);
      const tw = title.toLowerCase();
      if (!words(home).some((w) => tw.includes(w)) ||
          !words(away).some((w) => tw.includes(w))) return false;
    }
    return true;
  } catch (e) { return false; }
}
let auraMemo = { ts: 0, out: null };
async function collectAuraSports() {
  if (auraMemo.out && Date.now() - auraMemo.ts < EMBED_LEG_MEMO_MS)
    return staleEntries(auraMemo.out, auraMemo.ts);
  let rows;
  try {
    // sv200: Azure egress intermittently yields aura 0 while
    // Worker has servers — race primary + mirror, first
    // plausible schedule wins.
    const _auraFetch = async (u) => {
      const r = parseAuraSportsSchedule(await fetchJson(u, 7000));
      if (r.length < 10) throw new Error("implausible aurasports payload " + r.length);
      return r;
    };
    rows = await Promise.any([_auraFetch(AURASPORTS_API), _auraFetch(AURASPORTS_API_MIRROR)]);
    if (rows.length < 10)
      throw new Error("implausible aurasports payload " + rows.length);
  } catch (e) {
    if (auraMemo.out && Date.now() - auraMemo.ts < 10 * 60 * 1000)
      return staleEntries(auraMemo.out, auraMemo.ts);
    throw e;
  }
  // sv199: do NOT inner-probe every live row here. On Worker
  // egress/budget those probes false-failed and unlisted ALL
  // live aura (upcoming aura appeared, live aura 0, Arsenal
  // missing) while local/Azure probes passed. Schedule
  // admin+live is programme proof; finalize probeSet/
  // dropDeadEmbedUrls probes the aura server in top6 and
  // listed-live-must-play hides a card whose only server is
  // manual/dead — playability still gated, not assumed.
  const out = rows.map((r) => ({
    home: r.home, away: r.away, league: r.league, sport: r.sport,
    startTs: r.startTs, status: r.status,
    ...entryLogos(r.poster, r.homeLogo, r.awayLogo),
    src: { kind: "aura",
      ref: "https://clappr.embedme.cfd/clappr/espn-" + r.espnId,
      iframe: "https://clappr.embedme.cfd/clappr/espn-" + r.espnId,
      quality: "HD",
      _programme: r.home + " vs " + r.away },
  }));
  auraMemo = { ts: Date.now(), out };
  return staleEntries(out, auraMemo.ts);
}

// --- SportivoNow collector (29 Dec 2026) -------------------------
// Fixtures API has NO sources field: /api/streamed/matches/all
// (330 rows, 147 football / 1 cricket at probe; collector
// fetches the small live + all-today lists instead; live 27 incl.
// 12x 24/7). Channels live only on /match/<id> (data-count) and
// GET /match/<id>?channel=N 302s to the real embed. Probe
// (live + upcoming <=3h, 90 channels): ondemand.st 63 (35
// /player/hls/?url=<messi.damitv .m3u8>&name=<channel>, 28
// /embed/?id=), offside.st 26, cdnlivetv.tv 1. 60/63 ondemand
// refs are byte-identical to DAMITV API embeds (61/63 same
// inner url/id) — SportivoNow is mostly a DAMI + Offside
// aggregator, so ondemand channels emit as kind dami with the
// exact ref and dedupeSources removes the duplicate server;
// the new value is the offside channels (incl. os-* duplicate
// fixtures merging onto the same card) plus ondemand refs the
// dami leg caps/drops. Offside wrappers (echo/aura/tim/ppv,
// ~690B) iframe an inner embed (hls.st / streamer.st /
// frame.embedme.cfd / ddns) — emit the INNER ref as kind ppv
// (exact dedupe vs the ppv leg; _540p substreams are new, the
// ppv leg ignores substreams) and bypass the wrapper's aclib
// popunder. Offside native players (league/date/team slug,
// 67.5KB, <video>) emit as kind ppv and resolve through
// adStrippedPlayerUrl (aclib stripped, server kept).
// Scrape cap (CPU/subrequests): live + starting <=3h only,
// 24/7 rows skipped (fake "Willow vs Live" matches; Channels
// section owns 24/7), max 40 fixtures live-first. Channels
// the dami leg already emits (first min(4, sources) of a
// dami-id fixture, in upstream order) are NOT redirect-
// fetched — only extra channels are. Whole-leg memo 90s +
// per-fixture memo 90s + inflight dedupe + stale-if-error
// 10 min; pages concurrency 16, redirects/inner 24, 8s self-
// deadline inside the 9s leg cap, partial results kept.
// Cold cost at probe size: ~75 subrequests, ~6-8s (upstream
// median fetch ~2s); memo/edge cache make it rare. Identity:
// upstream assigned these channels to this exact fixture, so
// _programme names both teams (internal, stripped before
// serve; UI still generic Server N, no source names).
const SPORTIVO_APIS = [
  "https://sportivonow.xyz/api/streamed/matches/live",
  "https://sportivonow.xyz/api/streamed/matches/all-today",
]; // small/fast vs /all (148KB, 330 rows mostly >24h out)
const SPORTIVO_MEMO_MS = 90000;
const SPORTIVO_DEADLINE_MS = 8000;
let sportivoMemo = { ts: 0, out: null };
let sportivoInflight = null;
const sportivoFixtureMemo = new Map(); // id -> {ts, entries}

async function sportivoFetch(url, ms, maxBytes, manual) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), ms);
  if (timer.unref) timer.unref();
  try {
    const r = await subFetch(url, {
      headers: { "User-Agent": UA, Accept: "*/*", Referer: "https://sportivonow.xyz/" },
      redirect: manual ? "manual" : "follow",
      signal: ctrl.signal,
    });
    if (manual) {
      const loc = r.headers.get("location");
      try { if (r.body) await r.body.cancel(); } catch {}
      return { status: r.status, location: loc };
    }
    if (!r.ok) throw new Error("HTTP " + r.status);
    const text = (await r.text()).slice(0, maxBytes || 262144);
    return { status: r.status, text };
  } finally { clearTimeout(timer); }
}

function sportivoEntry(fx, src) {
  return {
    home: fx.home, away: fx.away, league: fx.league, sport: fx.sport,
    startTs: fx.startTs, status: fx.status,
    ...entryLogos(fx.poster, fx.homeLogo, fx.awayLogo),
    ...(fx.scoreHome != null ? { scoreHome: fx.scoreHome, scoreAway: fx.scoreAway,
      scoreAt: fx.scoreAt, ...(fx.minute != null ? { minute: fx.minute } : {}) } : {}),
    src: { ...src, _programme: fx.home + " vs " + fx.away },
  };
}

async function sportivoChannelEntry(fx, channel, deadline) {
  const page = "https://sportivonow.xyz/match/" +
    encodeURIComponent(fx.id) + "?channel=" + channel;
  const r = await sportivoFetch(page, 4000, 0, true);
  const loc = r.location ? new URL(r.location, page).href : "";
  const u = parsePublicUrl(loc, true);
  if (!u || isLandingEmbedUrl(loc)) return null;
  const host = u.hostname.toLowerCase();
  if (/(^|\.)(ondemand|damitv)\.st$/.test(host)) {
    const name = u.searchParams.get("name") || "";
    return sportivoEntry(fx, {
      kind: "dami", ref: loc, quality: "", iframe: loc,
      ...(name ? { _channel: name } : {}),
    });
  }
  if (/(^|\.)offside\.st$/.test(host)) {
    // Wrapper or native? Fetch the (small) page: an inner
    // iframe is the real embed; no iframe = native player.
    let inner = "";
    try {
      if (deadline && Date.now() > deadline) throw new Error("deadline");
      const body = (await sportivoFetch(loc, 4000, 131072, false)).text;
      const m = body.match(/<iframe[^>]+src=["']([^"']+)["']/i);
      if (m) inner = new URL(m[1], loc).href;
    } catch {}
    const ref = inner && parsePublicUrl(inner, true) && !isLandingEmbedUrl(inner)
      ? inner : loc;
    return sportivoEntry(fx, {
      kind: "ppv", ref, iframe: ref,
      quality: /_540p\b/.test(ref) ? "SD" : "HD",
    });
  }
  if (host === "cdnlivetv.tv" && /\/channels\/player\/?$/.test(u.pathname)) {
    const name = (u.searchParams.get("name") || "").trim();
    if (name) return sportivoEntry(fx, {
      kind: "cdnlivetv", ref: name + "||", quality: "720p", _channel: name,
    });
  }
  const iframeChan = (u.searchParams.get("name") || "").trim();
  return sportivoEntry(fx, { kind: "iframe", ref: loc, quality: "", iframe: loc,
    ...(iframeChan ? { _channel: iframeChan } : {}) });
}

async function collectSportivoInner() {
  const deadline = Date.now() + SPORTIVO_DEADLINE_MS;
  const [fixtureLists, damiData] = await Promise.all([
    Promise.all(SPORTIVO_APIS.map((u) => fetchJson(u, 4000).catch(() => null))),
    // Reuse the dami leg's raw payload when it lands (it runs
    // in parallel); only fetch our own copy if it never does.
    (async () => {
      for (let i = 0; i < 10; i++) {
        if (damiRawMemo.data && Date.now() - damiRawMemo.ts < SPORTIVO_MEMO_MS)
          return damiRawMemo.data;
        await new Promise((r) => setTimeout(r, 200));
      }
      return fetchJson(DAMI_APIS[0], 3000).catch(() => null);
    })(),
  ]);
  const fixtureById = new Map();
  for (const list of fixtureLists)
    for (const f of Array.isArray(list) ? list : [])
      if (f && f.id && !fixtureById.has(String(f.id)))
        fixtureById.set(String(f.id), f);
  const fixtures = [...fixtureById.values()];
  if (fixtures.length < 10)
    throw new Error("implausible sportivo payload");
  const damiRows = new Map();
  for (const cat of (damiData && damiData.streams) || [])
    for (const row of (cat && cat.streams) || [])
      if (row && row.id) damiRows.set(String(row.id), row);
  const now = Math.floor(Date.now() / 1000);
  const selected = [];
  for (const f of fixtures) {
    if (!f || f.finished || f.category === "24-7-streams") continue;
    const startTs = typeof f.date === "number" && f.date > 0
      ? Math.floor(f.date / 1000) : null;
    if (!startTs) continue;
    const live = f.live === true || f.status === "live";
    if (!live && (startTs < now - 1800 || startTs > now + 3 * 3600)) continue;
    let home = String((f.teams && f.teams.home && f.teams.home.name) || "").trim();
    let away = String((f.teams && f.teams.away && f.teams.away.name) || "").trim();
    const league = String(f.league || "").trim();
    const sport = String(f.category || "").trim();
    if (!home) continue;
    if (!away || norm(away) === "live" || norm(home) === norm(away)) {
      // Session rows (darts day, motorsport): title is the
      // event, away is a placeholder. Keep the server; the
      // card is title vs league, identity via _programme.
      away = league || sport || "Live";
      if (norm(home) === norm(away)) continue;
    }
    const status = live ? "live" : statusFor(startTs, null, sport + " " + league);
    if (!status) continue;
    selected.push({
      id: String(f.id || ""), home, away, league, sport, status,
      ...entryLogos(f.poster || f.thumbnail || f.image,
        f.teams && f.teams.home && (f.teams.home.logo || f.teams.home.logo_url),
        f.teams && f.teams.away && (f.teams.away.logo || f.teams.away.logo_url)),
      ...(scoreFrom(f) || {}),
      // Multi-day live (Test cricket day 3, kickoff 59h ago):
      // statusFor/finalStatus would call it finished and the
      // 6h merge window would split the card. Upstream says
      // live now, so report a recent start (other legs' real
      // kickoff wins the merge when present; sportivo-only
      // cards show a nominal recent start, never finished).
      startTs: live && !statusFor(startTs, null, sport + " " + league)
        ? now - 1800 : startTs,
      sortTs: startTs,
    });
  }
  selected.sort((a, b) =>
    (a.status === "live" ? 0 : 1) - (b.status === "live" ? 0 : 1) ||
    a.sortTs - b.sortTs);
  // Worker fanout cap: memoised fixtures are free, unmemoised
  // page+channel fetches capped below; peer (Azure) merge and
  // leg last-good keep full coverage/servers on the list.
  const fixtures40 = selected.slice(0, IS_WORKER ? 16 : 40).filter((f) => f.id);
  let sportivoFanout = IS_WORKER ? 6 : Infinity;
  // Phase 1: channel counts (per-fixture memo first).
  const jobs = [];
  const out = [];
  await mapLimit(fixtures40, 16, async (fx) => {
    const hit = sportivoFixtureMemo.get(fx.id);
    if (hit && Date.now() - hit.ts < SPORTIVO_MEMO_MS) {
      out.push(...hit.entries.map((e) => ({ ...e, _staleAt: hit.ts, src: { ...e.src } })));
      return;
    }
    if (Date.now() > deadline) return;
    if (sportivoFanout <= 0) return;
    sportivoFanout--;
    let count = 0;
    try {
      const body = (await withOptionalSub(() => sportivoFetch(
        "https://sportivonow.xyz/match/" + encodeURIComponent(fx.id),
        4000, 131072, false))).text;
      const m = body.match(/id="player-tabs-container" data-count="(\d+)"/);
      count = m ? parseInt(m[1], 10) : 0;
    } catch { return; }
    if (!count || count > 16) return;
    // Skip channels the dami leg already emits for this row
    // (first min(4, sources), upstream order — probe-verified
    // byte-identical refs); fetch only the extras.
    const row = damiRows.get(fx.id);
    const skip = row && Array.isArray(row.sources)
      ? Math.min(4, row.sources.length) : 0;
    for (let ch = skip + 1; ch <= count; ch++) jobs.push({ fx, ch });
  });
  // Phase 2: redirect (+ offside inner) per extra channel.
  const perFixture = new Map();
  await mapLimit(jobs, 24, async ({ fx, ch }) => {
    if (Date.now() > deadline) return;
    if (sportivoFanout <= 0) return;
    sportivoFanout--;
    try {
      const entry = await withOptionalSub(() => sportivoChannelEntry(fx, ch, deadline));
      if (!entry) return;
      if (!perFixture.has(fx.id)) perFixture.set(fx.id, []);
      perFixture.get(fx.id).push(entry);
    } catch {}
  });
  for (const fx of fixtures40) {
    const entries = perFixture.get(fx.id);
    if (!entries || !entries.length) continue;
    if (sportivoFixtureMemo.size >= 200) sportivoFixtureMemo.clear();
    sportivoFixtureMemo.set(fx.id, { ts: Date.now(), entries });
    out.push(...entries.map((e) => ({ ...e, src: { ...e.src } })));
  }
  return out;
}

async function collectSportivo() {
  if (sportivoMemo.out && Date.now() - sportivoMemo.ts < SPORTIVO_MEMO_MS)
    return staleEntries(sportivoMemo.out, sportivoMemo.ts);
  if (sportivoInflight) return cloneEntries(await sportivoInflight);
  sportivoInflight = (async () => {
    try {
      const out = await collectSportivoInner();
      if (out.length) sportivoMemo = { ts: Date.now(), out };
      return staleEntries(out, sportivoMemo.ts || Date.now());
    } catch (e) {
      if (sportivoMemo.out && Date.now() - sportivoMemo.ts < 10 * 60 * 1000)
        return staleEntries(sportivoMemo.out, sportivoMemo.ts);
      throw e;
    } finally { sportivoInflight = null; }
  })();
  return cloneEntries(await sportivoInflight);
}


// Flixivo upstreams (28 Dec 2026 leg): the Flixivo sports page
// is a shell over two providers. fx1 = Matchora event API
// (live + 7-day watchable schedule, channels[] per event);
// fx2 = Trendy/Rigiy manual events (streams = server count).
// Listing fetches race direct mirrors against the Flixivo
// proxy: direct fx2 is Cloudflare-blocked from some egress IPs
// (403 "Your request was blocked" from the dev VM) while the
// proxy answers; fx1 direct answers ACAO * today. First
// plausible payload wins; 45s memo + 10min stale-if-error like
// dami/huri, so a flapping leg cannot flip the list or burn
// Worker CPU on every 60s rebuild.
let fx1Memo = { ts: 0, out: null };
let fx2Memo = { ts: 0, out: null };
async function fxFetchJson(urls, ms, cap, plausible) {
  return firstSuccessMirror(urls.map((url) => async () => {
    const r = await fetchGuarded(url,
      { headers: { "User-Agent": UA, Accept: "application/json",
                   Referer: "https://flixivo.vercel.app/sports" } },
      ms, cap);
    if (!r.ok) throw new Error("HTTP " + r.status);
    const d = JSON.parse(await r.text());
    if (!plausible(d)) throw new Error("implausible payload");
    return d;
  }));
}
function fx1Urls(path) {
  return [
    "https://matchora.pro" + path,
    "https://matchora.st" + path,
    "https://flixivo.vercel.app/api/sports?s=1&path=" +
      encodeURIComponent(path),
  ];
}
async function collectFlixivo1() {
  if (fx1Memo.out && Date.now() - fx1Memo.ts < EMBED_LEG_MEMO_MS)
    return staleEntries(fx1Memo.out, fx1Memo.ts);
  const day = (off) => new Date(Date.now() + off * 86400000)
    .toISOString().slice(0, 10);
  let live, today, tomorrow;
  try {
    [live, today, tomorrow] = await Promise.all([
      fxFetchJson(fx1Urls("/api/v1/live"), 4500, 512 * 1024,
        (d) => d && Array.isArray(d.events)),
      fxFetchJson(fx1Urls("/api/v1/schedule?date=" + day(0) + "&watchable=1"),
        4500, 1024 * 1024, (d) => d && Array.isArray(d.events)),
      fxFetchJson(fx1Urls("/api/v1/schedule?date=" + day(1) + "&watchable=1"),
        4500, 1024 * 1024, (d) => d && Array.isArray(d.events)),
    ]);
  } catch (e) {
    if (fx1Memo.out && Date.now() - fx1Memo.ts < 10 * 60 * 1000)
      return staleEntries(fx1Memo.out, fx1Memo.ts);
    throw e;
  }
  const byId = new Map();
  for (const ev of [...live.events, ...today.events, ...tomorrow.events])
    if (ev && ev.id && !byId.has(String(ev.id))) byId.set(String(ev.id), ev);
  const out = [];
  for (const ev of byId.values()) {
    const home = String(ev.home || "").trim();
    const away = String(ev.away || "").trim();
    if (!home || !away || norm(home) === norm(away)) continue;
    if (ev.finished) continue;
    let startTs = typeof ev.kickoff === "number" ? ev.kickoff : null;
    const sport = String(ev.sport || "").trim();
    const league = String(ev.league || "").trim();
    const chans = (Array.isArray(ev.channels) ? ev.channels : [])
      .filter((c) => c && c.id && !c.dead)
      .sort((a, b) =>
        (Number(!!b.playing) - Number(!!a.playing)) ||
        ((b.watching || 0) - (a.watching || 0)))
      .slice(0, 6);
    // Upstream live flag + status text (2H/P2/BT/LIVE) is the
    // started proof; statusFor still caps the live window so a
    // stale row cannot list live forever. Exception (30 Dec
    // audit, Knights v Titans 4-Day): multi-day cricket live +
    // a channel actually playing + finished=false outlives the
    // 6h slot — trust upstream and report a nominal recent
    // start (same pattern as sportivo multi-day) so finalStatus
    // /merge windows do not call it finished. A live flag with
    // NO playing channel still obeys the slot cap.
    let status = ev.live ? "live" : null;
    if (status && startTs && !statusFor(startTs, null, sport + " " + league)) {
      if (chans.some((c) => c.playing) && startTs < Date.now() / 1000)
        startTs = Math.floor(Date.now() / 1000) - 1800;
      else status = null;
    }
    if (!status && startTs) status = statusFor(startTs, null, sport + " " + league);
    if (!status) continue;
    for (const c of chans) {
      out.push({
        home, away, league, sport, startTs, status,
        ...entryLogos(ev.poster || ev.thumbnail || ev.image || ev.league_badge,
          ev.home_logo || ev.homeLogo || ev.home_badge,
          ev.away_logo || ev.awayLogo || ev.away_badge),
        ...(scoreFrom(ev) || {}),
        _popular: numOrNull(ev.viewers ?? ev.watching ?? ev.popular) || undefined,
        src: {
          kind: "fx1",
          ref: "https://matchora.pro/embed/match/" +
            encodeURIComponent(String(ev.id)) +
            "?ch=" + encodeURIComponent(String(c.id)),
          quality: /^(HD|FHD|UHD|SD)$/i.test(String(c.quality || ""))
            ? String(c.quality).toUpperCase() : "",
          _channel: String(c.name || ""),
          _channelId: String(c.id),
          _programme: home + " vs " + away, // sv191 event-row proof
          _playing: !!c.playing,
        },
      });
    }
  }
  fx1Memo = { ts: Date.now(), out };
  return staleEntries(out, fx1Memo.ts);
}
async function collectFlixivo2() {
  if (fx2Memo.out && Date.now() - fx2Memo.ts < EMBED_LEG_MEMO_MS)
    return staleEntries(fx2Memo.out, fx2Memo.ts);
  const urls = (path) => [
    "https://trendy448.st" + path,
    "https://flixivo.vercel.app/api/sports?s=2&path=" +
      encodeURIComponent(path),
  ];
  let live, allToday;
  try {
    [live, allToday] = await Promise.all([
      fxFetchJson(urls("/api/matches/live"), 4500, 256 * 1024,
        (d) => Array.isArray(d)),
      fxFetchJson(urls("/api/matches/all-today"), 4500, 512 * 1024,
        (d) => Array.isArray(d)),
    ]);
  } catch (e) {
    if (fx2Memo.out && Date.now() - fx2Memo.ts < 10 * 60 * 1000)
      return staleEntries(fx2Memo.out, fx2Memo.ts);
    throw e;
  }
  const liveIds = new Set(live.map((x) => String(x && x.id || "")));
  const seen = new Set();
  const out = [];
  for (const ev of [...live, ...allToday]) {
    if (!ev || !ev.id || seen.has(String(ev.id))) continue;
    seen.add(String(ev.id));
    const teams = splitVs(String(ev.title || ""));
    if (!teams) continue; // session titles (WWE Raw) are not matches
    const startTs = typeof ev.date === "number" && ev.date > 0
      ? Math.floor(ev.date / 1000) : null;
    const sport = String(ev.category || "").trim();
    let status = liveIds.has(String(ev.id)) ? "live" : null;
    if (status && startTs && !statusFor(startTs, null, sport)) status = null;
    if (!status && startTs) status = statusFor(startTs, null, sport);
    if (!status) continue;
    const streams = Math.min(Math.max(Number(ev.streams) || 1, 1), 4);
    for (let n = 1; n <= streams; n++) {
      out.push({
        home: teams.home, away: teams.away,
        league: String(ev.league || "").trim(), sport, startTs, status,
        ...entryLogos(ev.poster || ev.thumbnail || ev.image,
          ev.home_logo || ev.homeLogo, ev.away_logo || ev.awayLogo),
        ...(scoreFrom(ev) || {}),
        src: {
          kind: "fx2",
          ref: "https://rigiy.st/event/" +
            encodeURIComponent(String(ev.id)) +
            "?source=manual&stream=" + n,
          quality: "",
          ...((ev.channel || ev.channelName)
            ? { _channel: String(ev.channel || ev.channelName).trim() } : {}),
        },
      });
    }
  }
  fx2Memo = { ts: Date.now(), out };
  return staleEntries(out, fx2Memo.ts);
}

// Rank order (best first): native 1080p, direct 1080p, native
// 720p, direct DASH, direct HLS, direct HD/UHD, HD iframe,
// unknown iframe, gated last-resort iframe. Direct native
// playback outranks iframes because it carries no ad-wrapped
// embed page. Must match the rank table in streams.html's
// sourceRank() — Server N is the same source on both.
const RANK = {
  tvapp: 0,
  sf: 1,
  footybite: 2,
  bintv: 3,
  s4u: 3.5, // native proxied HLS, health-checked by the provider
  livetv: 9, // native but channel-feed: programme can be another match (Erzurumspor played CAI vs YNG beIN2, 6 Dec 2026); below match-specific natives
  taifood: 4.5, // native 1080p via the Uppcoder minter+proxy (PPV/taifood)
  cdnlivetv: 5, // native 720p
  pit: 6, // UHD; HD pitsport is 7 (see rankKey)
  ppv: 8,
  reed: 8.1,
  falcon: 8.15,
  tap4: 8.25, // event embed, same shell as ppv; SD/home-away/Reed/Alpha variants behind it
  huri: 5.5, // sv195 event-row embed, links publish near kickoff; ahead of pit/preroll shells so Brighton top6 includes it
  aura: 5.6, // sv199 AuraSports Admin ad-free exact inner-probed; ahead of pit/preroll shells (was 8.2, crowded out of live top6: Arsenal aura 0)
  offside: 8.3, // event-row embeds, ad-stripped inner at resolve; aura inner-probes tier2 (WebP segments, not native)
  fly: 9,
  dami: 9.5, // channel-mapped embed, playback unverified — below natives
  fx1: 3.6, // event HLS direct via Azure fxplay PP unwrap, playing-flag verified
  hls: 3.8, // direct manifest, no embed/ads
  dash: 3.9, // direct manifest, no embed/ads
  fx2: 9.8, // nested referer-locked wrappers, ads inside — last
  zico: 10, // browser-minted native, embed fallback — same slot as iframe so Server numbering is unchanged
  iframe: 10,
};

function rankKey(src) {
  if (!src) return 10;
  if (typeof src._rankOverride === "number") return src._rankOverride;
  if (src.kind === "pit") return src.quality === "UHD" ? 6 : 7;
  return RANK[src.kind] != null ? RANK[src.kind] : 10;
}

function stripInternal(list) {
  return list.map((s) => {
    if (!s) return s;
    const rest={};
    for(const [k,v] of Object.entries(s)) if(!k.startsWith('_')) rest[k]=v;
    return rest;
  });
}
function dedupeSources(list) {
  const seen = new Map();
  const out = [];
  const qRank = (q) => ({ "4K": 6, UHD: 6, FHD: 5, "1080p": 5, HD: 4,
    "720p": 3, SD: 1 }[String(q || "").trim()] || (q ? 2 : 0));
  for (const s of list) {
    // Embed kinds dedupe by ref across kinds: reed Admin 1 IS
    // the ppv iframe (same URL) — kind|ref listed the identical
    // picture twice and burned a cap-6/FCFS slot. Exact-URL
    // identity also covers a duplicate carried only as iframe.
    const refUrl = /^https?:\/\//i.test(String(s.ref || ""))
      ? String(s.ref).split("#")[0] : "";
    const espnAura = refUrl.match(/\/(?:clappr|embed\/aura)\/(espn-\d+)$/);
    const k = espnAura ? "aura|" + espnAura[1]
      : refUrl ? "embed|" + refUrl : s.kind + "|" + s.ref;
    const kept = seen.get(k) ||
      (s.iframe && /^https?:\/\//i.test(String(s.iframe))
        ? seen.get("embed|" + String(s.iframe).split("#")[0]) : null);
    if (kept) {
      // Merge, never lose identity proof carried by only one
      // copy: programme/proof window, playing flag, channel,
      // entry identity; shared/conflict are OR (one leg knowing
      // the ref is shared/conflicted is the truth for both).
      if (!kept.iframe && s.iframe) kept.iframe = s.iframe;
      if (!kept.key && s.key) kept.key = s.key;
      if (qRank(s.quality) > qRank(kept.quality)) kept.quality = s.quality;
      for (const f of ["_programme", "_programmeProof", "_proofStart",
          "_proofUntil", "_channel", "_channelId",
          "_eh", "_ea", "_esport", "_eleague", "_cardLeague"])
        if ((kept[f] == null || kept[f] === "") && s[f] != null && s[f] !== "")
          kept[f] = s[f];
      if (s._playing) kept._playing = true;
      if (kept._unconfirmed && !s._unconfirmed) delete kept._unconfirmed;
      if (s._sharedRef) kept._sharedRef = true;
      if (s._conflict) kept._conflict = true;
      // sv184 §3e: _keepChannel is never OR-merged (blanket
      // trust removed); ck/channel carry over, a proven copy
      // clears the demotion flags below.
      if (!kept.ck && s.ck) kept.ck = s.ck;
      if (s.channel) { kept.channel = true; kept.manualOnly = true; kept.auto = false; }
      if (typeof s._rankOverride === "number" &&
          (typeof kept._rankOverride !== "number" ||
           s._rankOverride < kept._rankOverride))
        kept._rankOverride = s._rankOverride;
      if (typeof s.proof === "number" &&
          (typeof kept.proof !== "number" || s.proof < kept.proof))
        kept.proof = s.proof;
      if (s.native === true) kept.native = true;
      if (kept.segmentProven === true || s.segmentProven === true)
        kept.segmentProven = true;
      if (s.programmeProven === true) kept.programmeProven = true; // sv197
      if (kept._conflict) delete kept.programmeProven;
      // sv194: demotion clears ONLY for exact-auto proof
      // (event-ref / segment / schedule), never shell proof<=2
      // and never a plain channel stamp (sv193 Sydney).
      if (!kept._conflict && exactAutoProof(kept)) { delete kept.channel; delete kept.manualOnly; delete kept.auto; delete kept.unresolved; }
      continue;
    }
    const copy = { ...s };
    seen.set(k, copy);
    if (copy.iframe && /^https?:\/\//i.test(String(copy.iframe)))
      seen.set("embed|" + String(copy.iframe).split("#")[0], copy);
    out.push(copy);
  }
  return out;
}


// --- List/single parity helpers (Leg D) ---------------------------
// One candidate pipeline, one status rule, one probe set and one
// upcoming proof/native stamp for BOTH ?list=1 and ?home=&away=.
// Before this, list probed a cap-12 diverse set after dropCapped
// and stamped upcoming proof/native, while single probed every
// candidate, dropCapped after probing, decided status from the
// pruned list and stamped nothing -- same match, different
// servers/order/proof depending which path answered first.
function fixtureClaimId(home, away) {
  // Conflict identity must survive title variants ("SC Cambuur" vs
  // "Cambuur"): list claims keyed merged titles, single keyed raw
  // entry titles, so one fixture claimed twice read as a clash.
  const side = (n) => coreWords(n).join(" ") + "#" + qualKey(n);
  return [side(home), side(away)].sort().join("|");
}
// Diversity-first cap (1 Jan 2027 audit): good.slice(0,6) let
// one kind (fx1, 188-196 servers) fill every slot and crowd
// ppv/sf/reed/offside/tap4 out of the card even though their
// legs were alive. First pass max 2 per kind, then fill to 6
// in rank order. No server removed from candidacy; a kind
// with only its own servers still fills all 6.
function diverseCap(list, cap, perKind) {
  const max = cap || 6, per = perKind || 2;
  const out = [], seen = new Set(), counts = {};
  const kindOf = (x) => (x && x.s ? x.s.kind : x && x.kind) || "";
  // sv195 round-robin diversity: 1 per kind first, then 2nd per
  // kind. Max-2-first let fx1 x2 + 4 kinds fill Brighton top6
  // before huri (rank 11 channel demotion) was even reached.
  for (let round = 1; round <= per && out.length < max; round++) {
    for (const x of list || []) {
      if (out.length >= max) break;
      if (seen.has(x)) continue;
      const k = kindOf(x);
      if ((counts[k] || 0) >= round) continue;
      counts[k] = (counts[k] || 0) + 1;
      seen.add(x); out.push(x);
    }
  }
  for (const x of list || []) {
    if (out.length >= max) break;
    if (seen.has(x)) continue;
    seen.add(x); out.push(x);
  }
  // sv195 huri reserve + sv199 aura reserve: event-row links
  // publish only near kickoff (huri Nepal/NPL leg) and Aura
  // Admin is ad-free exact inner-probed; both sorted last
  // (channel demotion / proof3 preroll) must still reach the
  // card top6 (Arsenal live aura was crowded out, Azure peer
  // merge then carried aura 0). Swap the last
  // non-segment-proven slot; never displace proof0.
  for (const reserveKind of ["huri", "aura"]) {
    if (max < 6 || out.some((x) => kindOf(x) === reserveKind)) continue;
    const cand = (list || []).find((x) => kindOf(x) === reserveKind && !seen.has(x));
    if (!cand) continue;
    for (let i = out.length - 1; i >= 0; i--) {
      const o = out[i] && out[i].s ? out[i].s : out[i];
      if (o && (o.segmentProven || o.proof === 0)) continue;
      seen.delete(out[i]); out[i] = cand; seen.add(cand); break;
    }
  }
  return out;
}
function probeSetFor(sources) {
  // First 6 by rank + first server of each other kind/quality
  // (cap 12): near-duplicate HD rows cannot crowd the SD/other-kind
  // fallback out of the probe set. Identical set both paths, so
  // probe-memo verdicts and the cap-6 result agree.
  const head = diverseCap(sources, 6, 2);
  const seen = new Set(head.map((x) => x.kind + "|" + (x.quality || "")));
  const extra = [];
  for (const x of sources) {
    if (head.includes(x)) continue;
    const k = x.kind + "|" + (x.quality || "");
    if (seen.has(k)) continue;
    seen.add(k); extra.push(x);
    if (head.length + extra.length >= 12) break;
  }
  return [...head, ...extra];
}
function stampIdentitySources(sources) {
  // Upcoming/finished-manual stamp, identical both paths (was
  // list-only; single arrived proof-less and site rank treated
  // proof-less as kind-rank, jumping ahead of proof-2 embeds).
  // Nothing is segment-proven pre-kickoff: proof3 for all
  // (never proof1 unprobed), native shape still flagged.
  return diverseCap(sources, 6, 2).map((x) => annotateProof(x, 3,
    ["tvapp", "footybite", "hls", "dash", "bintv", "fx1"].includes(x.kind)));
}
function candidateSources(ordered, deadHosts) {
  // Dead hosts before hideAdServer; dead-dembed filter both paths
  // (was list-only). Servers kept, ads stripped downstream.
  return hideAdServer(dropSameFeedEmbed(dropDeadHosts(
    dropChannelFeeds(dedupeSources(ordered))
      .filter((x) => !isDeadDembedUrl(x.ref)), deadHosts)));
}
async function finalizeSources(candidates, home, away, sport, status, listMode) {
  const capped = await dropCappedCdnlivetvOnly(candidates, status === "live");
  if (status === "live")
    return stripInternal(await dropDeadEmbedUrls(
      probeSetFor(capped), home, away, sport, listMode));
  const proven = identityFilter(capped, home, away, sport, true);
  if (proven.length) return stripInternal(stampIdentitySources(proven));
  // Upcoming with only conflicted/channel copies: manual
  // proof3/channel demotion, same rule as live (§3d).
  const demoted = capped.filter((x) =>
    identityDemotable(x, home, away, sport));
  return stripInternal(diverseCap(demoted, 6, 2).map((x) => ({
    ...annotateProof(x, 3, false), channel: true, manualOnly: true, auto: false, programmeProven: false })));
}
function sortProofRank(list) {
  // Served order mirror for merges that bypass dropDeadEmbedUrls:
  // proof tier, native/direct first, kind rank, stable input order.
  const exactDirect = (x) => (x.exact || x.segmentProven || x.programmeProven) && !x.channel && !x.manualOnly ? 0 : 1;
  return (list || []).map((x, i) => ({ x, i })).sort((a, b) =>
    ((exactDirect(a.x) - exactDirect(b.x)) ||
     ((a.x.channel || a.x.manualOnly ? 1 : 0) - (b.x.channel || b.x.manualOnly ? 1 : 0)) ||
     ((a.x.prerollRisk && !a.x.exact ? 1 : 0) - (b.x.prerollRisk && !b.x.exact ? 1 : 0)) ||
     ((typeof a.x.proof === "number" ? a.x.proof : 9) -
      (typeof b.x.proof === "number" ? b.x.proof : 9)) ||
     ((a.x.unresolved ? 1 : 0) - (b.x.unresolved ? 1 : 0)) ||
     ((b.x.native ? 1 : 0) - (a.x.native ? 1 : 0)) ||
     (rankKey(a.x) - rankKey(b.x)) ||
     String(a.x.kind).localeCompare(String(b.x.kind)) ||
     String(a.x.ref).localeCompare(String(b.x.ref)) ||
     (a.i - b.i))).map((y) => y.x);
}
async function resolveMatchStatus(status, startTs, sources, home, away, league, sport) {
  // Status from PRE-probe candidates both paths (list did this,
  // single used pruned sources), same 3.5s verify deadline and
  // memoised ESPN verdict as serve-time revalidation (CPU).
  const hint = (sport || "") + " " + (league || "");
  return Promise.race([
    (async () => {
      let st = await gateSfOnlyLive(
        finalStatus(status, startTs, sources, hint), sources);
      if (st === "live") {
        const v = await verifyMergedLiveCached(home, away, league, sport);
        if (v !== "keep") st = v;
      }
      return st;
    })(),
    new Promise((r) => setTimeout(
      () => r(finalStatus(status, startTs, sources, hint)), 3500)),
  ]);
}

// DaddyLive ad-server guard: the DaddyLive iframe carries an ad
// overlay ("Click this button" + gift box) that cannot be
// stripped from inside a cross-origin iframe, and the MRET
// network capture proved (29 Nov 2026) there is no direct HTTP
// stream link to pull — the video arrives over WebRTC P2P, so no
// manifest or segment request ever appears in the capture. The
// only fix is not showing that server when a clean (direct /
// native) one plays for the same match. If DaddyLive is the
// match's ONLY source it is kept — a stream with ads beats no
// stream. Applies to both the single-match and list responses.
const DIRECT_KINDS = {
  tvapp: true, footybite: true, sf: true, pit: true, taifood: true,
  ppv: true, reed: true, falcon: true, tap4: true, hls: true, dash: true,
};

function isDaddy(src) {
  return (
    src &&
    src.kind === "iframe" &&
    (/^https:\/\/(thedaddy\.[a-z]+|dlhd\.st|dlstreams\.(pk|com))\/stream\//.test(String(src.ref || "")) ||
      String(src.ref || "").indexOf("https://dembed.st/premiumtv/") === 0)
  );
}

// --- Match-specific gate (6 Dec 2026, systemic wrong matches) --
// Channel-feed sources caused wrong matches repeatedly: livetv
// native channel (Bacau wrong Romanian feed, Erzurumspor played
// CAI vs YNG), cdnlivetv channel, zico "own"/manual channel
// players (Fenerbahce refusal, Movistar channel on 8 events),
// bintv channel iframe, channel-slug embeds (tntsports1-uk,
// dlhd stream-N, streamic dazn1...). A collector mapping a
// channel to an event title is NOT programme proof — the
// channel rolls to the next programme. Live listing/watch now
// keeps only match-specific verified sources: tvapp/footybite
// both-team find, sf event, pit event, ppv/taifood event slug
// (sport/date/teams), daddy event-title listing, direct player
// embeds (YouTube etc.), and the motorsport Sky F1 channel
// exception (schedule-proven, _keepChannel). Honest smaller
// live count over wrong match.
function channelNameOf(src){
  if(src&&src._channel) return String(src._channel);
  if(src&&src.kind==='cdnlivetv'&&String(src.ref||'').includes('||'))
    return String(src.ref).split('||')[0];
  try{return new URL(String((src&&src.ref)||"")).searchParams.get("name")||"";}catch(e){return "";}
}
// sv184 §3a canonical channel key: quality/language/country
// suffixes stripped ("ESPN HD" == "ESPN", "beIN Sports 1 SD"
// == "beIN Sports 1"); channel numbers are identity, kept.
function chanKey(name){
  const drop=new Set(["hd","sd","fhd","uhd","4k","vip","english","hindi",
    "tamil","telugu","kannada","malayalam","bengali","marathi","urdu",
    "arabic","spanish","french","german","portuguese","italian","dutch",
    "polish","turkish","russian","uk","us","usa","au","aus","ca","can",
    "de","fr","es","it","in","pk","ae","za","nz","ie","pt","nl","br"]);
  const words=String(name||"").toLowerCase()
    .replace(/[^a-z0-9]+/g," ").split(/\s+/).filter(Boolean);
  while(words.length>1&&drop.has(words[words.length-1])) words.pop();
  return norm(expandAliases(words.join(" ")));
}
function ckFor(src){
  if(!src) return "";
  if(src.ck) return String(src.ck);
  const key=conflictKey(src);
  if(!key||!(key.startsWith("chan:")||key.startsWith("chid:"))) return "";
  let h=0x811c9dc5;
  for(let i=0;i<key.length;i++){h^=key.charCodeAt(i);h=Math.imul(h,0x01000193)>>>0;}
  return h.toString(16).padStart(8,"0");
}
// sv184 §3b: channel identity first, across ALL kinds/refs.
// Generic brands stay distinct only via distinct channel
// ids/names ("DAZN 1" != "DAZN 2"); identical name = same
// programme assumption, coverage kept via §3d demotion.
function conflictKey(src){
  if(!src) return "";
  if(src._channelId) return "chid:"+src.kind+":"+src._channelId;
  const ch=channelNameOf(src);
  if(ch&&chanKey(ch)) return "chan:"+chanKey(ch);
  return String(src.ref||"").split("#")[0];
}
function slotSecForSport(sport){
  const h=String(sport||"");
  const cap=liveCapSec(h);
  if(cap) return cap;
  if(/tennis|golf/i.test(h)) return 8*3600;
  if(/cricket|big bash|one[- ]day|\bodi\b|t20|twenty20/i.test(h))
    return /\btest\b|ashes/i.test(h)?9*3600:/t20|big bash|twenty20/i.test(h)?4.5*3600:6*3600;
  if(/baseball|mlb/i.test(h)) return 5*3600;
  return 3*3600;
}
// sv184 §3c overlap = sport slot, not 30 minutes.
function windowsOverlap(a,b){
  if(!a||!b) return true;
  if(a.live||b.live) return true;
  if(!a.startTs||!b.startTs) return true;
  const slot=Math.max(slotSecForSport(a.sport),slotSecForSport(b.sport));
  return Math.abs(a.startTs-b.startTs)<slot;
}
// sv193 Sydney wrong programme: a plain event-row _programme
// stamp is self-asserted by the collector/peer, not proof a
// named generic channel currently airs that fixture (Sky
// Sport 1 assigned to Sydney row, other programme playing).
// Plain stamp counts only for an event-specific ref (fixture
// slug, fx1 /embed/match/<id>, livetv gowm eid=) or when no
// channel is named. Named channel + generic ref = manual-only
// unless verified schedule proof (_programmeProof) applies.
function eventRefProof(src,home,away){
  if(!src) return false;
  const ref=String(src.ref||'');
  if(/\/embed\/match\/\d+/.test(ref)) return true; // fx1 event id
  if(/[?&]eid=\d+/.test(ref)) return true; // livetv event id
  // sv194: sv193 definition was too narrow -- every live card
  // read Try unverified because real event-id refs were not
  // recognised and peer/dedupe demotion stuck. Event-specific
  // ref shapes only; a named generic channel manifest/embed
  // (bintv/dami name=/cdnlivetv channel) is still NOT proof.
  if(src.kind==='dami'&&/\/embed\/?\?id=[^&]+/.test(ref)&&
     !/[?&]name=/.test(ref)) return true; // ondemand event id/code
  if((src.kind==='ppv'||src.kind==='taifood')&&
     (/\/embed\/\d{4}-\d{2}-\d{2}\//.test(ref)||
      /\/embed\/f1\/\d{4}\//.test(ref))) return true; // dated event slug
  if((src.kind==='tvapp'||src.kind==='footybite'||src.kind==='pit')&&
     /^[A-Za-z0-9._-]{1,64}$/.test(ref)) return true; // collector event/program id
  if(src.kind==='sf'&&ref&&!/^https?:\/\//i.test(ref)) return true; // stream_key
  if(src.kind==='aura'&&/\/clappr\/espn-\d+$/.test(ref)) return true; // AuraSports ESPN event id (2 Jan 2027 Arsenal exact/no-ads verified)
  if(src.kind==='offside'&&/\/embed\/aura\/espn-\d+$/.test(ref)) return true;
  return !!(home&&away&&refNamesFixture(src,home,away));
}
// sv194 exact-auto eligibility: event-ref OR segment-proven
// (proof0) OR verified schedule proof. Nothing else auto.
function exactAutoProof(src,home,away){
  if(!src||src._conflict) return false;
  if(src.segmentProven===true||src.proof===0) return true;
  if(src._programmeProof||src.programmeProven===true) return true;
  return eventRefProof(src,home,away);
}
// sv207 Bournemouth wrong Liverpool replay: segment proof proves
// bytes play, NOT programme identity. Numeric tvapp/footybite/pit
// ids are channel assignments that can air a replay/other match.
// Identity proof = fixture-named/event-id ref or verified schedule.
function identityProof(src,home,away){
  if(!src||src._conflict) return false;
  if(src._programmeProof||src.programmeProven===true) return true;
  if(['tvapp','footybite','pit'].includes(src.kind)) return false;
  return eventRefProof(src,home,away);
}
function applyIdentityGate(matches){
  for(const m of matches||[]){
    const ids=(m.sources||[]).filter((x)=>identityProof(x,m.home,m.away));
    if(!ids.length) continue;
    for(const x of m.sources||[]){
      if(ids.includes(x)){x.exact=true;x.programmeProven=true;delete x.channel;delete x.manualOnly;delete x.auto;}
      else if(x.segmentProven||x.proof===0||['tvapp','footybite','pit'].includes(x.kind)){
        // exact delayed segment exists: generic direct is manual-only, never auto-wins replay
        delete x.exact; x.channel=true; x.manualOnly=true; x.auto=false;
      }
    }
    m.sources=diverseCap(sortProofRank(m.sources),6,2);
  }
  return matches;
}
function hasProgrammeProof(src,home,away,sport){
  if(!src) return false;
  if(src._programmeProof==='motorsport-schedule'&&
     /sky sports f1/i.test(channelNameOf(src))) return true;
  const prog=String(src._programme||'');
  if(!prog||!home||!away) return false;
  if(!(titleHasTeam(norm(prog),home)&&titleHasTeam(norm(prog),away)))
    return false;
  const ch0=String(channelNameOf(src)||'').trim().replace(/\s+/g,' ');
  if(STAR_CRICKET_CHANNEL_RE.test(ch0)){
    const nowS=Math.floor(Date.now()/1000);
    return src._programmeProof==='star-cricket-event'&&
      /cricket/i.test(String(sport||src._esport||''))&&
      norm(home)!==norm(away)&&
      typeof src._proofUntil==='number'&&nowS<=src._proofUntil+30*60&&
      (typeof src._proofStart!=='number'||nowS>=src._proofStart-45*60);
  }
  if(src._programmeProof){
    // sv197 schedule proof (daddy/s4u) is window-bound: channel
    // rolls to next programme after the slot, proof expires.
    if(/^(daddy|s4u)-schedule$/.test(src._programmeProof)){
      const nowS=Math.floor(Date.now()/1000);
      if(typeof src._proofUntil==='number'&&nowS>src._proofUntil+30*60) return false;
      if(typeof src._proofStart==='number'&&nowS<src._proofStart-45*60) return false;
    }
    return true;
  }
  return eventRefProof(src,home,away)||!ch0;
}
function refNamesFixture(src,home,away){
  if(!src||!home||!away) return false;
  const ref=String(src.ref||'').toLowerCase();
  const vs=ref.match(/\/([a-z0-9-]+)-vs-([a-z0-9-]+?)(?:\/|\?|#|$)/)||
    (/^(?:sf|tap4)$/.test(src.kind||'')?ref.match(/^([a-z0-9-]+)-vs-([a-z0-9-]+)$/):null);
  if(vs&&slugIdentityOk(src,home,away)) return true;
  if(/\/\d{4}-\d{2}-\d{2}\/([a-z]{2,4})-([a-z]{2,4})(?:_540p|\/away|_away)?(?:\/|\?|#|$)/.test(ref)&&
     slugIdentityOk(src,home,away)) return true;
  const text=norm(ref.replace(/[-_/]+/g,' '));
  return titleHasTeam(text,home)&&titleHasTeam(text,away);
}
// Demotable = identity failed only for channel/conflict
// reasons, not wrong pair/slug/programme/sport/landing.
function identityDemotable(src,home,away,sport){
  if(!src||isLandingEmbedSource(src.kind,src.ref)) return false;
  if(src._eh&&src._ea&&home&&away&&
     !((namesMatch(src._eh,home)&&namesMatch(src._ea,away))||
       (namesMatch(src._eh,away)&&namesMatch(src._ea,home)))) return false;
  if(sportsConflict(sport,src._cardLeague||'',src._esport||'',src._eleague||''))
    return false;
  if(sportsConflict(sport,'',channelNameOf(src),src._programme||'')) return false;
  if(home&&away&&!slugIdentityOk(src,home,away)) return false;
  const progPair=String(src._programme||'').match(/^(.+?)\s+vs\.?\s+(.+)$/i);
  if(progPair&&home&&away&&
     !((namesMatch(progPair[1],home)&&namesMatch(progPair[2],away))||
       (namesMatch(progPair[1],away)&&namesMatch(progPair[2],home))))
    return false;
  return !!(src._conflict||src._peerChannel||src.channel||src.ck||
    channelNameOf(src)||isChannelFeed(src)||src.kind==='fx1');
}
function conflictClash(claims,key,mineId,mine,src,home,away,sport){
  if(!key) return false;
  // sv191: plain event-row _programme stamp must NOT bypass
  // conflict (same channel on 2 fixtures = wrong-match risk);
  // only verified schedule proof (_programmeProof) bypasses.
  if(src._programmeProof&&hasProgrammeProof(src,home,away,sport)) return false;
  if(titleHasTeam(norm(key),home)&&titleHasTeam(norm(key),away)) return false;
  return (claims.get(key)||[]).some((c)=>c.id!==mineId&&windowsOverlap(c,mine));
}
// Serve/peer conflict re-check on public sources (ck/ref):
// conflicted channel copies are omitted when an identity-
// proven server remains, else demoted proof3/channel manual
// last (§3c+§3d; row kept manual rather than deleted).
function applyConflictDemotion(matches){
  const claims=new Map();
  for(const m of matches||[]) for(const src of m.sources||[]){
    const key=src.ck?"ck:"+src.ck:conflictKey(src);
    if(!key) continue;
    if(!claims.has(key)) claims.set(key,[]);
    claims.get(key).push({id:fixtureClaimId(m.home,m.away),
      live:m.status==='live',startTs:m.startTs||0,sport:m.sport||''});
  }
  for(const m of matches||[]){
    const mineId=fixtureClaimId(m.home,m.away);
    const mine={live:m.status==='live',startTs:m.startTs||0,sport:m.sport||''};
    const conflicted=(m.sources||[]).filter((src)=>
      conflictClash(claims,src.ck?"ck:"+src.ck:conflictKey(src),
        mineId,mine,src,m.home,m.away,m.sport));
    // sv204: exact direct exists => generic channel copies manual-only, never auto-win wrong programme
    const exacts=(m.sources||[]).filter((src)=>exactAutoProof(src,m.home,m.away)&&!src.manualOnly&&!(src.proof>=3&&['footybite','tap4','cdnlivetv'].includes(src.kind))); // sv204 dead-prone proof3 never exact-auto
    if(exacts.length){
      for(const src of m.sources||[]){
        if(exacts.includes(src)){src.exact=true;continue;}
        if(src.channel||src.manualOnly||src.auto===false||isChannelFeed(src)){
          src.channel=true;src.manualOnly=true;src.auto=false;delete src.exact;
        }
      }
      m.sources=diverseCap(sortProofRank(m.sources),6,2);
    }
    if(!conflicted.length) continue;
    const clean=(m.sources||[]).filter((src)=>!conflicted.includes(src));
    if(clean.some((src)=>!src.channel||exactAutoProof(src,m.home,m.away))) m.sources=clean; // sv194
    else m.sources=diverseCap(sortProofRank([...clean,
      ...conflicted.map((src)=>({...src,proof:3,channel:true,manualOnly:true,auto:false,programmeProven:false,
        unresolved:true}))]),6,2);
  }
  return applyIdentityGate((matches||[]).filter((m)=>m.sources&&m.sources.length));
}
function isChannelFeed(src) {
  if (!src) return false;
  if (src.kind === "reed") return false;
  if (src.kind === "fx2") return true;
  if (src.kind === "dami") return true;
  if (src.kind === "offside") return true;
  if (src.kind === "falcon") return true;
  if (src.kind === "huri" && channelNameOf(src)) return true;
  if (["livetv", "cdnlivetv", "zico", "bintv", "fly"].includes(src.kind)) return true;
  if (src.kind === "ppv" || src.kind === "taifood") {
    const slug = String(src.ref || "").replace(/^https?:\/\/[^/]+\/embed\//, "");
    return !(/\d{4}-\d{2}-\d{2}/.test(slug) || /^f1\/\d{4}\//.test(slug));
  }
  if (src.kind === "iframe") {
    const ref = String(src.ref || "");
    if (isDaddy(src)) return false;
    try{const u=new URL(ref);const h=u.hostname.toLowerCase();if(((/(^|\.)youtube(-nocookie)?\.com$/.test(h)&&/^\/embed\//.test(u.pathname))||h==="player.vimeo.com"||h==="player.twitch.tv"||(/(^|\.)dailymotion\.com$/.test(h)&&/^\/embed/.test(u.pathname))))return false;}catch(e){}
    return true;
  }
  return false;
}
function dropChannelFeeds(sources) {
  // Demote, do not drop (7 Dec 2026): dropping every channel feed
  // cut the list from 426 to 107 and removed whole legs (zico,
  // livetv, cdnlivetv, bintv). Channel servers stay as the last
  // servers (rank 11, labelled Channel in the player, never race
  // while an event source exists); cap 4 per match so they cannot
  // flood the server list. Dead hosts are still dropped after.
  let channelKept = 0;
  const out = [];
  for (const s of sources) {
    // Offside exempt from the channel cap/rank-11 demotion:
    // distinct event-row refs (up to 10/match), identity-gated
    // above; capping at 4 would silently remove servers.
    if (isChannelFeed(s) && s.kind !== "offside" && s.kind !== "falcon" &&
        !(s.kind === "huri" && s._programme) && // sv195 event-row huri: no rank-11 demotion (auto still exact-proof gated)
        !(s.kind === "cdnlivetv" && (s._programmeProof || s.programmeProven)) && // sv197 schedule-proven CDN native: no rank-11/cap
        s._programmeProof !== "motorsport-schedule") {
      if (channelKept >= 4) continue;
      channelKept++;
      out.push({ ...s, _rankOverride: 11 });
    } else {
      out.push(s);
    }
  }
  return out.sort((a, b) => rankKey(a) - rankKey(b));
}

function hideAdServer(sources) {
  // Captcha/popunder embeds removed (18 Dec 2026): the
  // Daddy-family iframe (dlhd/thedaddy/dembed) shows a
  // robot/Turnstile check instead of playing, and zicotvgo
  // "own" players pop under + play a different match
  // (Trabzonspor basketball -> GFK football). Incl. only-source
  // matches and the old Sky F1 keep: those matches correctly
  // disappear from the list instead of playing wrong/captcha.
  return sources.filter((s) => !isDaddy(s) &&
    !/zicotvgo\.sbs\//i.test(String((s && (s.ref || s.iframe)) || "")));
}

// Same-feed dedupe (6 Dec 2026): a ppv embed and its taifood
// native twin are the SAME channel feed (Sydney Kings: Server 2
// native + Server 3 embed, identical picture). Listing both
// wastes a server slot and the embed form refuses sandboxed
// iframes. The native entry already carries the embed as its
// click-time fallback, so drop the ppv twin when the native
// twin is present.
function dropSameFeedEmbed(sources) {
  const nativeSlugs = new Set(
    sources.filter((s) => s.kind === "taifood").map((s) => String(s.ref || ""))
  );
  if (!nativeSlugs.size) return sources;
  return sources.filter((s) => {
    if (s.kind !== "ppv") return true;
    const m = String(s.ref || "").match(/\/embed\/(.+?)\/?(?:[?#].*)?$/);
    return !(m && nativeSlugs.has(m[1]));
  });
}

// Club-form tokens that vary between upstreams for the SAME team
// ("SC Cambuur" vs "Cambuur", "Salisbury FC" vs "Salisbury",
// "AC Milan" vs "Milan") — stripped before comparing, or one
// match lists twice under title variants (Heerenveen vs Cambuur
// AND vs SC Cambuur, 6 Dec 2026 tap-test).
const CLUB_TOKENS = new Set([
  "sc", "fc", "afc", "cf", "ac", "as", "ss", "us", "cd", "sd",
  "rc", "ca", "sv", "vfl", "vfb", "tsg", "rb", "nk", "fk", "sk", "and",
  "ifk", "bk", "de", "club", "stade",
]);
// Name variants upstreams use for the SAME team that no prefix
// rule bridges (6 Dec 2026 upcoming catalogue): demonym forms
// ("Stade Rennais" = Rennes, "Stade Brestois" = Brest) and
// initialisms ("OB" = Odense Boldklub, listed as "Odense").
const CORE_ALIASES = { rennais: "rennes", brestois: "brest", ob: "odense",
  // Arabic-name transliterations (11 Dec 2026 duplicate live
  // card: "Al Quadisiya" vs "Al-Qadsiah", same Saudi match,
  // split sources — no prefix rule bridges quadisiya/qadsiah).
  quadisiya: "qadsiah", quadisiyah: "qadsiah", qadisiya: "qadsiah",
  qadisiyah: "qadsiah", qadsia: "qadsiah" };
// Memoized: merge is O(entries x matches) namesMatch calls and
// coreWords/norm regex chains dominated build CPU on Vercel
// (mergeVerify 11.4s of a 17s build, 6 Dec 2026).
const _coreCache = new Map();
function coreWords(name) {
  const key = String(name || "");
  const hit = _coreCache.get(key);
  if (hit) return hit;
  const words = decodeEntities(key)
    .replace(/[øØ]/g, "o").replace(/[æÆ]/g, "ae").replace(/[œŒ]/g, "oe")
    .replace(/[ðÐđĐ]/g, "d").replace(/[þÞ]/g, "th").replace(/[łŁ]/g, "l")
    .replace(/ß/g, "ss")
    .normalize("NFD").replace(/[\u0300-\u036f]/g, "")
    .toLowerCase().replace(/[^a-z0-9 ]+/g, " ").split(/\s+/)
    .filter((w) => w && !CLUB_TOKENS.has(w))
    .flatMap((w) => ({la:['los','angeles'],ny:['new','york'],gs:['golden','state'],okc:['oklahoma','city'],sf:['san','francisco'],no:['new','orleans'],sa:['san','antonio']}[w] || [CORE_ALIASES[w] || w]));
  const out = words.length ? words : [];
  if (_coreCache.size > 5000) _coreCache.clear();
  _coreCache.set(key, out);
  return out;
}
const _qualCache = new Map();
function qualKey(name) {
  const key = String(name || "");
  let v = _qualCache.get(key);
  if (v === undefined) {
    const qual = ["bk","basketball","women","woman","w","ii","iii","u17","u18","u19","u20","u21","u23","reserve","reserves","youth","academy"];
    v = qual.filter((q) => norm(key).split(" ").includes(q)).join(",");
    if (_qualCache.size > 5000) _qualCache.clear();
    _qualCache.set(key, v);
  }
  return v;
}
// Richest display title wins on merge: full names beat 3-letter
// codes ("Sale Sharks vs Exeter Chiefs" over "sal vs exe") and
// proper-case beats all-lowercase catalogue spellings.
function titleRichness(home, away) {
  const t = cleanName(home) + " " + cleanName(away);
  let score = t.replace(/[^A-Za-zÀ-ÿ]/g, "").length;
  if (/[A-ZÀ-Þ]/.test(t)) score += 4;
  return score;
}
function wordMatch(w, v) {
  if (w === v) return true;
  // 3-letter catalogue codes are the first 3 letters of the
  // team word ("sal" = Sale Sharks, "exe" = Exeter Chiefs).
  // Pair matching (both sides must match) keeps this safe.
  if (w.length === 3 && v.length > 3 && v.startsWith(w)) return true;
  if (v.length === 3 && w.length > 3 && w.startsWith(v)) return true;
  // "inter"~"internazionale", "milan"~"milano": shared prefix of
  // 4+; substring alone is NOT enough ("kansas" inside
  // "arkansas" merged two different fixtures).
  let i = 0;
  while (i < w.length && i < v.length && w[i] === v[i]) i++;
  return i >= 4 && i >= Math.min(w.length, v.length) - 1;
}
// Two team names refer to the same team when their core words
// (club tokens stripped) match word-for-word as a subset either
// way ("deportivo" vs "deportivo la coruna", "cambuur" vs
// "sc cambuur", "inter milan" vs "internazionale milano").
function namesMatch(a, b) {
  const aw = coreWords(a);
  const bw = coreWords(b);
  if (!aw.length || !bw.length) return false;
  if (qualKey(a) !== qualKey(b)) return false;
  const side = (short, long) =>
    short.every((w) => long.some((v) => wordMatch(w, v)));
  return side(aw, bw) || side(bw, aw);
}


// Sport-family guard (18 Dec 2026, Trabzonspor wrong match):
// the same club names play football AND basketball on the same
// day (Trabzonspor/Galatasaray), so a pair-name match alone can
// merge a football source onto the basketball card. Known
// families that differ never merge/match; unknown/other/empty
// stays compatible (upstreams mislabel sport often).
function sportFamily(sport, league) {
  let t = String(sport || "").toLowerCase();
  if (!t || /^(other|others|sports?|unknown)$/.test(t.trim()))
    t = String(league || "").toLowerCase();
  if (!t) return "";
  if (/basket|euroleague|\bnba\b|\bwnba\b/.test(t)) return "basketball";
  if (/american[- ]football|\bnfl\b|\bncaaf\b|ncaa[^a-z]*football|college football|\bcfb\b|division 1 football/.test(t)) return "american-football";
  if (/basket/.test(t)) return "basketball";
  if (/soccer|football|futsal/.test(t)) return "football";
  if (/ice[- ]hockey|\bhockey\b|\bnhl\b/.test(t)) return "hockey";
  if (/cricket/.test(t)) return "cricket";
  if (/tennis/.test(t)) return "tennis";
  if (/volley/.test(t)) return "volleyball";
  if (/handball/.test(t)) return "handball";
  if (/rugby/.test(t)) return "rugby";
  if (/baseball|\bmlb\b/.test(t)) return "baseball";
  if (/darts/.test(t)) return "darts";
  if (/boxing|fighting|\bmma\b|ufc/.test(t)) return "fighting";
  if (/golf/.test(t)) return "golf";
  if (/motorsport|formula|motogp/.test(t)) return "motorsport";
  if (/esports?|counter-strike|dota|valorant|league of legends/.test(t)) return "esports";
  if (/padel/.test(t)) return "padel";
  if (/snooker/.test(t)) return "snooker";
  if (/table[- ]tennis/.test(t)) return "table-tennis";
  if (/badminton/.test(t)) return "badminton";
  if (/athletics|track and field/.test(t)) return "athletics";
  if (/cycling/.test(t)) return "cycling";
  if (/wrestling|\bwwe\b/.test(t)) return "wrestling";
  if (/ski|snowboard|winter|biathlon|cross[- ]country/.test(t)) return "winter-sports";
  if (/volleyball/.test(t)) return "volleyball";
  return "";
}
// One display label for the same sport (30 Dec audit: NCAAF vs
// american-football split duplicate cards in peer merge).
function normalizeSportLabel(sport, league) {
  // One canonical label per sport (1 Jan 2027 audit: football/
  // Soccer, basketball/Basketball, league name in sport field
  // split cards and filters). Known family wins; a league-like
  // sport with no family becomes "" so another leg can fill it.
  const t = String(sport || "").trim();
  if (!t) return t;
  const lg = String(league || "");
  if (/american[- ]football|\bnfl\b|\bncaaf\b|college football/i.test(t + " " + lg) &&
      !/soccer/i.test(t))
    return "american-football";
  const fam = sportFamily(t, lg);
  if (fam) return fam;
  if (/league|premier|championship|\bcup\b|serie|bundesliga|la ?liga|division/i.test(t))
    return "";
  return t;
}
// Strip a leading live-score prefix from a team name
// ("2-0 Abha" -> "Abha", 1 Jan 2027 audit): it split the
// fixture from every other leg's clean spelling.
function stripScorePrefix(name) {
  return String(name || "")
    .replace(/^\s*\d{1,2}\s*[-\u2013:]\s*\d{1,2}\s+(?=\S)/, "")
    .trim();
}
function sportsConflict(aSport, aLeague, bSport, bLeague) {
  const a = sportFamily(aSport, aLeague), b = sportFamily(bSport, bLeague);
  return !!(a && b && a !== b);
}

// --- Motorsport event identity (6 Dec 2026) ----------------------
// Motorsport titles are not "Home vs Away": upstreams name the
// same session "Yas Marina vs Feature Race" (pit, league
// Formula 2), "Abu Dhabi Grand Prix vs Race" (tvapp/taifood) and
// "Yas Marina vs Race: Abu Dhabi Grand Prix" (pit, Formula 1).
// Pair matching split the F1 race into two rows and left the F2
// feature race with only pit sources (all codec-dead in Chrome).
// Identity = series + session + venue; compatible when no field
// conflicts and series or venue agrees.
const MS_VENUES = [
  ["abudhabi", /abu dhabi|yas marina|united arab emirates|\buae\b/],
  ["bahrain", /bahrain|sakhir/],
  ["saudi", /jeddah|saudi/],
  ["australia", /melbourne|albert park|australia/],
  ["japan", /suzuka|japan/],
  ["china", /shanghai|china/],
  ["miami", /miami/],
  ["imola", /imola|emilia/],
  ["monaco", /monaco/],
  ["spain", /barcelona|catalunya|spanish|spain/],
  ["canada", /montreal|canada|canadian/],
  ["britain", /silverstone|british|britain/],
  ["belgium", /\bspa\b|belgian|belgium/],
  ["hungary", /hungaroring|hungarian|hungary/],
  ["netherlands", /zandvoort|dutch|netherlands/],
  ["italy", /monza|italian|italy/],
  ["azerbaijan", /baku|azerbaijan/],
  ["singapore", /singapore/],
  ["usa", /austin|\bcota\b|united states/],
  ["mexico", /mexico/],
  ["brazil", /interlagos|brazil|sao paulo/],
  ["lasvegas", /las vegas/],
  ["qatar", /lusail|qatar/],
];
function motorsportInfo(home, away, league, sport) {
  const text = [home, away, league, sport].join(" ").toLowerCase().replace(/[^a-z0-9]+/g, " ");
  let series = "";
  if (/formula 2|\bf2\b/.test(text)) series = "f2";
  else if (/formula 3|\bf3\b/.test(text)) series = "f3";
  else if (/formula 1|\bf1\b|grand prix/.test(text)) series = "f1";
  else if (/motogp|moto gp/.test(text)) series = "motogp";
  let session = "";
  if (/feature race/.test(text)) session = "feature";
  else if (/sprint/.test(text)) session = "sprint";
  else if (/qualifying|quali/.test(text)) session = "qualifying";
  else if (/practice/.test(text)) session = "practice";
  else if (/\brace\b|grand prix/.test(text)) session = "race";
  let venue = "";
  for (const [name, re] of MS_VENUES) if (re.test(text)) { venue = name; break; }
  const isMs = !!(series || /motorsport/.test(text) || (venue && session));
  return isMs ? { series, session, venue } : null;
}

function sessionEventKey(home, away, league, sport) {
  const text = [home, away, league, sport].join(" ").toLowerCase();
  const fam = /darts/.test(text) ? "darts" : /snooker/.test(text) ? "snooker" :
    /wrestling|wwe/.test(text) ? "wrestling" : /golf/.test(text) ? "golf" : "";
  const awayN = norm(away || "");
  const placeholder = !awayN || ["live","darts","snooker","golf","wrestling","other","others"].includes(awayN) || awayN === norm(home || "");
  if (!fam) return "";
  // Safe session dedupe only: a real fixture in a darts league
  // ("Littler vs Humphries", league PDC World Darts) is not a
  // session card and must never merge by home name alone.
  const sessionLike = placeholder ||
    /championship|world|pdc|session|day \d|darts|snooker|golf|wrestling/i.test(String(home || ""));
  if (!sessionLike) return "";
  const core = String(home || "").toLowerCase().replace(/[^a-z0-9 ]+/g, " ")
    .split(/\s+/).filter(w => w && !/^(20\d\d|day|session|evening|morning|afternoon|round|live|the|championship|world|pdc|paddy|power|darts|snooker|golf|wrestling)$/.test(w) && !/^\d+$/.test(w)).sort().join(" ");
  return fam + "|" + (core || fam);
}
function motorsportCompatible(a, b) {
  if (!a || !b) return false;
  if (a.series && b.series && a.series !== b.series) return false;
  if (!a.session || !b.session || a.session !== b.session) return false;
  if (a.venue && b.venue && a.venue !== b.venue) return false;
  return !!((a.series && a.series === b.series) || (a.venue && a.venue === b.venue));
}
// Sky Sports F1 (CDN Live TV, native 720p, verified resolving
// 6 Dec) carries every F1 session and the F2 support races.
// Attach it to F1/F2 sessions so a pit-only event still has a
// native server that plays in Chrome. Rank 5 puts it ahead of
// pit HD (7), behind tvapp/taifood.
function motorsportChannelSources(info) {
  if (!info || (info.series !== "f1" && info.series !== "f2" && info.session !== "feature")) return [];
  if (!["race", "feature", "sprint", "qualifying"].includes(info.session)) return [];
  const name = "Sky Sports F1 FHD UK";
  // Evidence 6 Dec 2026 (Yas Marina F2): the cdnlivetv native
  // manifest is 1080p H.264 + EAC3 5.1 audio (ffprobe) — Chrome
  // MSE rejects EAC3 (bufferIncompatibleCodecsError), and the
  // pit natives are likewise codec-dead in Chrome, so every
  // native server failed. DAZN F1 FHD segments 503. The proven
  // playable form is the DaddyLive Sky Sports F1 UK channel
  // embed (stream-60, listed by DaddyLive for both the F2 Yas
  // Marina race and the F1 Abu Dhabi GP; page 200, no
  // X-Frame-Options; sandboxed popup-blocked pattern already
  // proven for 353 daddy sources). Rank it ahead of pit (6.5)
  // and keep it past hideAdServer: the direct natives it would
  // be hidden behind cannot play in Chrome. The cdnlivetv
  // native stays as a racer for browsers that decode EAC3.
  // Daddy stream-60 removed 18 Dec 2026 with the captcha embeds.
  return [
    {
      kind: "cdnlivetv",
      ref: name + "||",
      quality: "720p",
      _channel: name,
      _programmeProof: "motorsport-schedule",
    },
  ];
}

// Strip emoji / flags from a team name for display
// ("deportivo la coruña 🇪🇸" -> "deportivo la coruña").
// Upstreams ship HTML entities in titles ("men&#039;s college
// basketball", "ligat ha&#039;al" — 42/274 rows, 11 Dec 2026);
// the page escapes & again, so cards showed the entity
// literally. Decode server-side, the layer that owns the data.
function decodeEntities(s) {
  return String(s || "")
    .replace(/&#x([0-9a-fA-F]+);/g, (m, h) => {
      const n = parseInt(h, 16);
      return n > 0 && n < 0x110000 ? String.fromCodePoint(n) : m;
    })
    .replace(/&#(\d+);/g, (m, d) => {
      const n = parseInt(d, 10);
      return n > 0 && n < 0x110000 ? String.fromCodePoint(n) : m;
    })
    .replace(/&apos;/g, "'").replace(/&quot;/g, '"')
    .replace(/&lt;/g, "<").replace(/&gt;/g, ">")
    .replace(/&nbsp;/g, " ").replace(/&amp;/g, "&");
}
function cleanName(s) {
  return stripScorePrefix(decodeEntities(s))
    .replace(/[\p{Extended_Pictographic}\uFE0F]/gu, "")
    .replace(/\s+/g, " ")
    .trim();
}

// --- cache ---------------------------------------------------------
// AUDIT-FIX 2026-12-05: per-key cache map (was: a single slot, so a
// list query and a single-match query kept evicting each other and
// the expensive collector build re-ran under mixed traffic).
const cache = new Map();
const CACHE_MAX_KEYS = 50;
// Single consistent snapshot (6 Dec 2026 stale-flip fix): one
// snapshot per key, served fresh for CACHE_TTL_MS, then stale
// while a single-flight rebuild runs (up to SNAPSHOT_STALE_MS),
// then rebuilt inline. Every serve is revalidated against NOW
// (finished filtered, status recomputed) and stamped with
// snapshotAt/servedAt/ageSec/stale so no client ever merges an
// old dataset into a new one or resurrects a finished match.
const SNAPSHOT_STALE_MS = 120000;
const SNAPSHOT_MAX_MS = 600000;
const buildsInFlight = new Map();
const degradedRetryAt = new Map(); // key -> ts; serve last-good, no rebuild stampede
function cacheEntry(key) {
  return cache.get(key) || null;
}
function snapshotCount(d){return d&&Array.isArray(d.matches)?d.matches.length:(d&&Array.isArray(d.sources)?d.sources.length:0);}
function snapshotKindCounts(d){
  const counts = {};
  const rows = d && Array.isArray(d.matches) ? d.matches
    : d && Array.isArray(d.sources) ? [{ sources: d.sources }] : [];
  for (const m of rows)
    for (const s of (m && m.sources) || [])
      if (s && s.kind) counts[s.kind] = (counts[s.kind] || 0) + 1;
  return counts;
}
const GUARD_WINDOW_MS = 30 * 60 * 1000;
function parseTimeMs(v) {
  if (typeof v === "number" && v > 0) return v > 1e12 ? v : v * 1000;
  const t = Date.parse(String(v || ""));
  return Number.isFinite(t) && t > 0 ? t : 0;
}
// sv184 §1a: 0.85 count / kind-shrink / live-count guard,
// 30-min window, both hosts (this file is the only layer on
// Azure; mirrored at the Worker edge in cache.js).
function snapshotDegraded(prev, data) {
  if (!prev || !prev.data || Date.now() - prev.ts >= GUARD_WINDOW_MS)
    return false;
  // sv189 stale deadlock: Azure prev aged 319s+ because every
  // fresh build was dropped (one kind shrank while total held).
  // A prev older than 120s never blocks a fresh build: truthful
  // fresh list beats a perfect-count stale one (69-151s label).
  if (Date.now() - prev.ts > 120000) return false;
  const pc = snapshotCount(prev.data), nc = snapshotCount(data);
  if (pc > 0 && (nc === 0 || nc < pc * 0.85)) return true;
  const pk = snapshotKindCounts(prev.data), nk = snapshotKindCounts(data);
  for (const k of Object.keys(pk))
    // Kind flap alone (peer merge missing one leg) is not a
    // collapse when the total held; only near-extinction counts.
    if (pk[k] >= 8 && (nk[k] || 0) < pk[k] * 0.5 &&
        (nc < pc * 0.95 || (nk[k] || 0) < pk[k] * 0.25)) return true;
  const pl = (prev.data.matches || []).filter((m) => m.status === "live").length;
  const nl = ((data && data.matches) || []).filter((m) => m.status === "live").length;
  if (pl >= 3 && nl < pl * 0.6) return true;
  return false;
}
// sv188 count stability: a card vanishing for ONE build (leg
// flap 282<->286) is kept from prev snapshot for one grace
// cycle; finished/old rows never resurrect (revalidate drops).
function stabilizeSnapshot(prev, data) {
  if (!prev || !prev.data || !Array.isArray(prev.data.matches) ||
      !data || !Array.isArray(data.matches)) return data;
  if (Date.now() - prev.ts > 180000) return data;
  const now = Math.floor(Date.now() / 1000);
  const key = (m) => [norm(expandAliases(m.home)), norm(expandAliases(m.away))].sort().join("|") +
    "|" + (sportFamily(m.sport, m.league) || norm(m.sport || ""));
  const have = new Set(data.matches.map(key));
  const add = [];
  for (const m of prev.data.matches) {
    if (add.length >= 12) break;
    if (!m || !m.home || !m.away || have.has(key(m))) continue;
    if (m.status === "finished" || m.status === "FT") continue;
    if (m.startTs && m.startTs < now - 3 * 3600) continue;
    if (!m.sources || !m.sources.length) continue;
    add.push(m); have.add(key(m));
  }
  if (!add.length) return data;
  return { ...data, matches: dedupeMatchList([...data.matches, ...add]),
    stabilized: add.length };
}
function cacheSet(key, data) {
  const prev = cache.get(key);
  if (snapshotDegraded(prev, data)) return false;
  if (cache.size >= CACHE_MAX_KEYS && !cache.has(key)) {
    const first = cache.keys().next().value;
    if (first) cache.delete(first);
  }
  // Empty snapshot: cache only ~10s so recovery is picked up
  // fast instead of serving empty for the full 60s TTL.
  const empty = snapshotCount(data) === 0;
  // ts = store time (TTL/guard), dataAt = oldest contributing
  // data time (age truth, §2) — kept separate so an old-data
  // snapshot neither restamps fresh nor rebuild-stampedes.
  // sv193 stale59: TTL clock starts at build start
  // (fetchedAt), not store time after a 10-17s build+peer
  // merge, else age reaches TTL+build before any rebuild.
  const builtAtMs = parseTimeMs(data && data.fetchedAt) || Date.now();
  cache.set(key, {
    ts: empty ? Date.now() - (CACHE_TTL_MS - 10000) : builtAtMs,
    dataAt: parseTimeMs(data && data.dataAt) || Date.now(),
    data,
  });
  return true;
}
// Per-collector last-good leg (list mode): when one upstream leg
// fails or answers empty, reuse its last good answer (<=10 min)
// inside the NEW snapshot instead of publishing a degraded list
// that flips the live count 11 -> 5 -> 11 between polls. The
// merged snapshot is still revalidated at serve time, so a
// reused leg can never resurrect a finished match.
const legLastGood = new Map();
const LEG_MAX_AGE_MS = 1800000; // 30m stale-if-error; revalidation drops finished
// bintv/cdnlivetv flipped 5<->1 / 3<->0 between builds (1 Jan
// 2027 audit): their last-good legs survive 2h stale-if-error.
// Serve-time revalidation still drops finished rows, so a
// stale leg cannot resurrect a finished match.
const LEG_MAX_AGE_LONG_MS = 2 * 3600 * 1000;
const LEG_LONG_TAGS = new Set(["bintv", "cdnlivetv"]);
function legMemo(tag, result, store) {
  const now = Date.now();
  const hit = legLastGood.get(tag);
  if (result && result.ok && Array.isArray(result.v) && result.v.length) {
    // True data time: oldest _staleAt tag from a collector
    // memo, else now. A stale leg never restamps last-good.
    const staleAts = result.v.map((e) => e && e._staleAt)
      .filter((t) => typeof t === "number" && t > 0);
    const dataAt = staleAts.length ? Math.min(...staleAts) : now;
    const staleLeg = dataAt < now - 1000;
    const shrunk = hit && now - hit.ts < GUARD_WINDOW_MS &&
      hit.v.length >= 20 && result.v.length < hit.v.length * 0.6;
    if (shrunk)
      return { ok: true, ms: result.ms, v: cloneEntries(hit.v),
        staleLeg: true, dataAt: hit.ts };
    if (!shrunk && store !== false && !staleLeg)
      legLastGood.set(tag, { ts: dataAt, v: cloneEntries(result.v) });
    return { ...result, staleLeg: staleLeg || undefined, dataAt };
  }
  const maxAge = LEG_LONG_TAGS.has(tag) ? LEG_MAX_AGE_LONG_MS : LEG_MAX_AGE_MS;
  if (hit && now - hit.ts < maxAge) {
    return { ok: true, ms: result ? result.ms : 0,
      v: cloneEntries(hit.v), staleLeg: true, dataAt: hit.ts };
  }
  return result;
}
// Revalidate a snapshot at serve time: recompute every status
// from kickoff + cap + proven source against the current clock
// and drop finished rows, however old the snapshot is.
// Serve-time FT verify memo: revalidateSnapshot ran
// verifyMergedLive for every live match on every serve. ESPN
// boards are already cached 30s; memoise the per-fixture
// verdict for the same window so a serve is string work only.
const verifyMemo = new Map();
async function verifyMergedLiveCached(home, away, league, sport) {
  const key = norm(home) + "|" + norm(away) + "|" + norm(league) + "|" + norm(sport);
  const hit = verifyMemo.get(key);
  if (hit && Date.now() - hit.at < 30000) return hit.v;
  const v = await verifyMergedLive(home, away, league, sport);
  if (verifyMemo.size >= 1000) verifyMemo.clear();
  verifyMemo.set(key, { at: Date.now(), v });
  return v;
}
// sv197 listed-live-must-play gate (user 2 Jan 22:00: live game
// must play, otherwise it shouldn't be there): a LIVE card lists
// only with at least one auto-eligible server (not manualOnly/
// channel/auto:false). Upcoming cards keep manual servers — they
// may gain an exact server by kickoff. Single-match path is
// unchanged (direct tap/deep link still tries manual servers).
function listedLivePlayable(matches) {
  return (matches || []).filter((m) =>
    !m || m.status !== "live" ||
    (m.sources || []).some((x) => x && !x.manualOnly && !x.channel &&
      x.auto !== false));
}
async function revalidateSnapshot(data, listMode, builtAt) {
  const now = Date.now();
  // Age truth (§2): snapshotAt = oldest contributing data
  // time (data.dataAt), never cache-store/serve time.
  const dataAtMs = parseTimeMs(data && data.dataAt) || builtAt || now;
  // sv187: age/stale measure the LIST BUILD, not the oldest leg.
  // Oldest-leg dataAt (a 2h stale-leg memo) made age grow past
  // 108s forever even on a fresh 15s refresh. dataAt/dataAgeSec
  // keep the oldest-leg truth beside it.
  const builtMs = parseTimeMs(data && data.fetchedAt) || builtAt || now;
  const ageSec = Math.max(0, Math.round((now - builtMs) / 1000));
  const stamp = {
    generatedAt: new Date(builtMs).toISOString(),
    snapshotAt: new Date(builtMs).toISOString(),
    dataAt: new Date(dataAtMs).toISOString(),
    dataAgeSec: Math.max(0, Math.round((now - dataAtMs) / 1000)),
    fetchedAt: new Date(builtMs).toISOString(),
    servedAt: new Date(now).toISOString(),
    ageSec,
    stale: ageSec >= 30, // sv195 degraded (old leg) is not snapshot stale: age0+stale=true blocked site settled counts/reprobe loop
    degraded: !!(data && data.degraded),
  };
  if (listMode && data && Array.isArray(data.matches)) {
    const matches = (await mapLimit(data.matches, 24, async (m) => {
      let status = finalStatus(m.status, m.startTs, m.sources, (m.sport || "") + " " + (m.league || ""));
      if (status === "live" && ageSec >= 5) {
        const v = await Promise.race([
          verifyMergedLiveCached(m.home, m.away, m.league, m.sport),
          new Promise((r) => setTimeout(() => r("keep"), 1000)),
        ]).catch(() => "keep");
        if (v !== "keep") status = v;
      }
      return decorateMatch({ ...m, status });
    })).filter((m) => m.sources && m.sources.length > 0 && m.status !== "finished" && m.status !== "FT");
    // §3c: upcoming->live promotion re-runs conflict marking
    // with live status as of now (ck/ref claims, sport slot).
    return { ...data, matches: listedLivePlayable(applyConflictDemotion(matches)), ...stamp };
  }
  if (data && Array.isArray(data.sources)) {
    let status = finalStatus(data.status, data.startTs, data.sources, (data.league || "") + " " + (data.sport || ""));
    if (status === "live" && ageSec >= 5) {
      const v = await Promise.race([
        verifyMergedLiveCached(data.home, data.away, data.league, data.sport),
        new Promise((r) => setTimeout(() => r("keep"), 1000)),
      ]).catch(() => "keep");
      if (v !== "keep") status = v;
    }
    const sources = sortProofRank(data.sources);
    return { ...decorateMatch({ ...data, status, sources }),
      resolveHint: sources.slice(0, 2).map((x) => x.kind + "|" + x.ref),
      ...stamp };
  }
  return { ...data, ...stamp };
}

// Pagination (18 Dec freeze fix): ?list=1&limit=&offset= slices the
// cached snapshot; payload carries total. Sources capped at 6 in
// list mode (player single-match still gets all).
function paginate(payload, q) {
  if (!payload || !Array.isArray(payload.matches)) return payload;
  const total = payload.matches.length;
  let matches = payload.matches.map((m) => m.sources && m.sources.length > 6 ? { ...m, sources: m.sources.slice(0, 6) } : m);
  const limit = Math.min(600, Math.max(0, parseInt(q.limit, 10) || 0));
  const offset = Math.max(0, parseInt(q.offset, 10) || 0);
  if (limit) matches = matches.slice(offset, offset + limit);
  return { ...payload, matches, total, offset, limit: limit || total };
}

// Trimmed BinTV list for the site's browser leg (?bintv=1,
// restored 22 Dec 2026 — the leg called this endpoint since
// 12 Dec but it was never implemented, so it always 400'd).
// Shape is exactly what streams.html bintvTrim() consumes.
async function bintvTrimmedList() {
  const entries = await collectBintv();
  const byKey = new Map();
  for (const e of entries) {
    const k = [e.home, e.away, e.startTs, e.league].join("|");
    if (!byKey.has(k)) byKey.set(k,{e,srcs:[]});
    byKey.get(k).srcs.push({...e.src,_eh:e.home,_ea:e.away,_esport:e.sport||'',_eleague:e.league||''});
  }
  // Overlapping-channel conflict, same rule as list merge.
  const claims=new Map();
  for(const {e,srcs} of byKey.values()) for(const src of srcs){
    const key=conflictKey(src);
    if(!key) continue; if(!claims.has(key)) claims.set(key,[]);
    claims.get(key).push({id:fixtureClaimId(e.home,e.away),startTs:e.startTs||0,live:e.status==='live',sport:e.sport||''}); }
  for(const {e,srcs} of byKey.values()) for(let i=0;i<srcs.length;i++){
    const src=srcs[i];
    const key=conflictKey(src);
    const mine=fixtureClaimId(e.home,e.away);
    if(conflictClash(claims,key,mine,
        {live:e.status==='live',startTs:e.startTs||0,sport:e.sport||''},
        src,e.home,e.away,e.sport))
      srcs[i]={...src,_conflict:true}; }
  // Same verified-only prune as list/single: browser leg must
  // not re-add dead MPD / wrong-channel servers to the card.
  const matches=await mapLimit([...byKey.values()], 12, async({e,srcs})=>{
    const kept=await finalizeSources(candidateSources(srcs,new Set()),e.home,e.away,e.sport,e.status,true);
    return {teamA:{name:e.home},teamB:{name:e.away},
      tournament:{name:e.league||''},category:e.sport||'',
      startTime:e.startTs?new Date(e.startTs*1000).toISOString():'',
      status:e.status==='live'?'live':'upcoming',
      streams:kept.slice(0,4).map((x)=>({url:x.ref,name:x.quality||'',
        kind:x.kind,proof:x.proof,native:!!x.native,
        ...(x.iframe?{iframe:x.iframe}:{})}))};
  });
  return { matches: matches.filter((m)=>m.streams.length) };
}
/* List cache (26 Dec 2026, parallel speed): ?bintv=1 had NO
   cache/dedupe — every browser-leg poll re-collected and
   re-pruned, and the 6s handler race abandoned (not shared)
   the work. 30s fresh + in-flight dedupe + last-good
   stale-if-error/empty (<=10 min); shape/count unchanged. */
let bintvTrimMemo = { ts: 0, payload: null };
let bintvTrimInflight = null;
async function bintvTrimmedListCached() {
  const now = Date.now();
  // 60s memo aligns with the 60s edge fresh window for ?bintv=1.
  if (bintvTrimMemo.payload && now - bintvTrimMemo.ts < 60000)
    return bintvTrimMemo.payload;
  if (bintvTrimInflight) return bintvTrimInflight;
  bintvTrimInflight = (async () => {
    try {
      const payload = await bintvTrimmedList();
      const n = payload && Array.isArray(payload.matches) ? payload.matches.length : 0;
      const prev = bintvTrimMemo.payload;
      const pn = prev && Array.isArray(prev.matches) ? prev.matches.length : 0;
      if (n > 0 && !(pn > 0 && n < pn * 0.85 && Date.now() - bintvTrimMemo.ts < GUARD_WINDOW_MS)) {
        bintvTrimMemo = { ts: Date.now(), payload };
        return payload;
      }
      if (prev && Date.now() - bintvTrimMemo.ts < GUARD_WINDOW_MS) return prev;
      return payload;
    } catch (e) {
      if (bintvTrimMemo.payload && Date.now() - bintvTrimMemo.ts < GUARD_WINDOW_MS)
        return bintvTrimMemo.payload;
      throw e;
    } finally { bintvTrimInflight = null; }
  })();
  return bintvTrimInflight;
}

// Cross-egress self-healing (26 Dec 2026): collector legs abort
// from Azure egress (tvapp/footybite/dami 5s) while Worker egress
// answers, and vice versa for other legs — list flipped 4 <-> 37
// <-> 126 depending which host/isolate built it. When a local
// list build is degraded (<60 matches), ask the peer host (same
// code, other egress, nofallback=1 stops recursion) and serve
// its snapshot when it is materially larger. Peer payload is
// already identity/verified pruned by the same code; serve-time
// revalidation still applies. No UI/shape change.
const PEER_LIST_HOSTS = [
  "https://aayush-tv-minter.aayushjoshi592.workers.dev",
  "https://minter.balenshah.tech",
];
let peerListMemo = { ts: 0, payload: null };
async function peerListPayload(req) {
  // Peer payload memoised 60s (the list snapshot itself caches
  // 60s, so this is ~1 peer fetch/min/host); a failed fetch
  // backs off 30s. nofallback=1 stops recursion.
  const peerAge = Date.now() - peerListMemo.ts;
  if (peerListMemo.payload && peerAge < 60000)
    return peerListMemo.payload;
  if (!peerListMemo.payload && peerListMemo.ts && peerAge < 30000)
    return null;
  const selfHost = String((req.headers && req.headers.host) || "").toLowerCase();
  let budgetErr = false;
  for (const base of PEER_LIST_HOSTS) {
    if (selfHost && base.includes(selfHost)) continue;
    try {
      const d = await withReserveSub(() =>
        fetchJson(base + "/api/sources?list=1&nofallback=1", 9000));
      if (d && Array.isArray(d.matches) && d.matches.length >= 8) {
        // Age-unknown peer payloads read stale (now-10m),
        // never fresh (§2: no `|| now` restamp).
        const peerAt = parseTimeMs(d.dataAt) || parseTimeMs(d.snapshotAt) ||
          parseTimeMs(d.fetchedAt) || (Date.now() - 10 * 60 * 1000);
        const payload = { matches: d.matches,
                 fetchedAt: d.fetchedAt || new Date(peerAt).toISOString(),
                 snapshotAt: new Date(peerAt).toISOString(),
                 dataAt: new Date(peerAt).toISOString(),
                 degraded: !!d.degraded,
                 buildMs: d.buildMs || {}, peerFallback: true };
        peerListMemo = { ts: Date.now(), payload };
        return payload;
      }
    } catch (e) {
      // Budget refusal proves nothing about the peer: do not
      // arm the 30s failure backoff, next request has a fresh
      // budget and may rescue then.
      if (e && e.code === "SUB_BUDGET") budgetErr = true;
    }
  }
  if (!budgetErr) peerListMemo = { ts: Date.now(), payload: null };
  return null;
}
// Union-merge the peer list into the local one (27 Dec 2026
// India v Sri Lanka: Azure list had the fixture with 4 huri
// servers, Worker list had no India card at all, and the old
// whole-list swap only fired when the peer was >15% larger —
// 78 vs 66 barely passed and the 5-min memo suppressed it, so
// Live Streams search showed the scoreboard with no Watch).
// Same fixture = same team pair (either order) + sport, start
// within 3h when both known; sources union by kind|ref, live
// status wins. Peer rows already passed the same identity /
// verified pruning on the other egress.
// Peer-merge memo: merging + re-probing peer-touched live
// matches ran on every list rebuild even when neither the
// local snapshot nor the peer payload had changed. Keyed by
// both snapshots' timestamps/counts, 75s TTL.
// Final fixture dedupe (29 Dec Houston/Oregon split 6+2,
// Texas A&M variants): local list itself can carry one fixture
// twice under sport/title variants; peer merge only merged
// peer->local. Merge same pair (either order, start <6h, no
// sport conflict), union sources deduped, live wins, cap 6.
// Event-specific refs (offside ppv/aura, sf/falcon/tap4/reed
// slug) claimed by 2 fixtures: owner = slug/programme pair
// match, else live/earliest; other copies dropped. Channel
// refs (dami name=, bintv m3u) are schedules, kept.
function dedupeMatchList(input) {
  const out = [];
  for (const rawM of input || []) {
    if (!rawM || !rawM.home || !rawM.away) continue;
    const m = { ...rawM, home: cleanName(rawM.home), away: cleanName(rawM.away),
      sport: normalizeSportLabel(rawM.sport || "", rawM.league) || rawM.sport || "" };
    const mSk = sessionEventKey(m.home, m.away, m.league, m.sport);
    const falconish = (mm) => (mm.sources || []).some((src) => src.kind === "falcon");
    const hit = out.find((x) =>
      ((!x.startTs || !m.startTs || Math.abs(x.startTs - m.startTs) <
        ((falconish(x) || falconish(m)) ? 12 : 6) * 3600) &&
      !sportsConflict(x.sport, x.league, m.sport, m.league) &&
      ((namesMatch(x.home, m.home) && namesMatch(x.away, m.away)) ||
       (namesMatch(x.home, m.away) && namesMatch(x.away, m.home)))) ||
      // Session dedupe (darts day cards): same session key +
      // live/near window merges, same rule as list merge.
      (mSk && mSk === sessionEventKey(x.home, x.away, x.league, x.sport) &&
       // Session dedupe by key + start (1 Jan 2027 audit):
       // same-start duplicates merge, afternoon/evening
       // sessions hours apart stay separate cards.
       ((!x.startTs || !m.startTs)
         ? (x.status === "live" || m.status === "live" || !x.startTs || !m.startTs)
         : Math.abs(x.startTs - m.startTs) < 3 * 3600)));
    if (!hit) { const nm = { ...m, sources: dedupeSources(m.sources || []) };
      fillLogos(nm, m, false); out.push(nm); continue; }
    hit.sources = dedupeSources([...hit.sources, ...(m.sources || [])]);
    if (m.status === "live") hit.status = "live";
    if (!hit.startTs && m.startTs) hit.startTs = m.startTs;
    if (m.league && taxonomyScore(m.league, m.sport) > taxonomyScore(hit.league, hit.sport))
      hit.league = m.league;
    fillScore(hit, m,
      namesMatch(hit.home, m.away) && namesMatch(hit.away, m.home) &&
      !(namesMatch(hit.home, m.home) && namesMatch(hit.away, m.away)));
    fillLogos(hit, m,
      namesMatch(hit.home, m.away) && namesMatch(hit.away, m.home) &&
      !(namesMatch(hit.home, m.home) && namesMatch(hit.away, m.away)));
  }
  // sv204 finished/live duplicate upcoming: same fixture already
  // live or finished within 18h must not also list as upcoming
  // (tomorrow-start duplicate of today's finished match).
  for(let i=out.length-1;i>=0;i--){const g=out[i];
    if(g.status!=="upcoming")continue;
    const dup=out.find((x,j)=>j!==i&&x.status!=="upcoming"&&
      !sportsConflict(x.sport,x.league,g.sport,g.league)&&
      ((namesMatch(x.home,g.home)&&namesMatch(x.away,g.away))||
       (namesMatch(x.home,g.away)&&namesMatch(x.away,g.home)))&&
      (!x.startTs||!g.startTs||Math.abs(x.startTs-g.startTs)<18*3600));
    if(dup)out.splice(i,1);}
  // Generic channel cards (BBL vs BBL, D3 T20 vs D3 T20, "Live
  // event") are programme rows, not fixtures: fold their servers
  // into the exact fixture in same sport+competition near start.
  const genericCard=(m)=>{const h=norm(m.home),a=norm(m.away),lg=norm(m.competition||m.league||"");
    return h===a||h==="live event"||a==="live event"||(lg&&(h===lg||a===lg))||
      /^(live|event|match|stream|t20|odi|test)$/.test(h)&&h===a;};
  for(let i=out.length-1;i>=0;i--){const g=out[i];if(!genericCard(g))continue;
    const exact=out.filter((x,j)=>j!==i&&!genericCard(x)&&
      !sportsConflict(x.sport,x.league,g.sport,g.league)&&
      (norm(x.competition||x.league||"")===norm(g.competition||g.league||"")||
       namesMatch(x.league||"",g.home)||namesMatch(x.competition||"",g.home))&&
      (!x.startTs||!g.startTs||Math.abs(x.startTs-g.startTs)<6*3600))
      .sort((x,y)=>((y.status==="live")-(x.status==="live"))||
        Math.abs((x.startTs||0)-(g.startTs||0))-Math.abs((y.startTs||0)-(g.startTs||0)))[0];
    if(exact){exact.sources=dedupeSources([...exact.sources,...(g.sources||[])]);
      if(g.status==="live")exact.status="live";}
    // sv187: generic programme row with no exact fixture (D3 T20
    // vs Live event) is not a match card — never list it.
    out.splice(i,1);}
  // Women/men alias duplicate: Wanderers/United suffix variants
  // with (W)/Women league are one fixture.
  for(let i=out.length-1;i>=0;i--){const g=out[i];
    const strip=(n)=>String(n||"").toLowerCase().replace(/[^a-z0-9 ]+/g," ").replace(/\b(w|women|woman|wanderers|united|fc|sc)\b/g,"").replace(/\s+/g," ").trim();
    const hit=out.find((x,j)=>j<i&&strip(x.home)===strip(g.home)&&strip(x.away)===strip(g.away)&&
      strip(x.home)&&(!x.startTs||!g.startTs||Math.abs(x.startTs-g.startTs)<3*3600)&&
      /women|\bw\b/i.test((x.league||"")+" "+x.home+" "+x.away+" "+(g.league||"")+" "+g.home+" "+g.away));
    if(hit){hit.sources=dedupeSources([...hit.sources,...(g.sources||[])]);
      if(g.status==="live")hit.status="live";
      if(!hit.league&&g.league)hit.league=g.league;out.splice(i,1);}}
  const EVENT_KINDS = new Set(["offside","falcon","tap4","sf","reed","ppv","fx1"]);
  const owners = new Map();
  out.forEach((m, mi) => (m.sources || []).forEach((s) => {
    if (!EVENT_KINDS.has(s.kind) || !s.ref) return;
    const k = s.kind + "|" + String(s.ref).split("#")[0];
    const score = (slugIdentityOk(s, m.home, m.away) ? 2 : 0) +
      (m.status === "live" ? 1 : 0);
    const cur = owners.get(k);
    if (!cur || score > cur.score ||
        (score === cur.score && (m.startTs || 9e12) < cur.startTs))
      owners.set(k, { mi, score, startTs: m.startTs || 9e12 });
  }));
  for (let mi = 0; mi < out.length; mi++) {
    const m = out[mi];
    m.sources = diverseCap(sortProofRank((m.sources || []).filter((s) => {
      if (!EVENT_KINDS.has(s.kind) || !s.ref) return true;
      const o = owners.get(s.kind + "|" + String(s.ref).split("#")[0]);
      return !o || o.mi === mi;
    })), 6, 2);
  }
  return out.filter((m) => m.sources.length).map((m) => decorateMatch(m));
}
let peerMergeMemo = { key: "", ts: 0, out: null };
// sv192: peer copies of EVENT-ROW kinds (livetv gowm eid,
// bintv/dami/fx1/huri fixture rows) carry programme proof by
// assignment to the exact peer fixture (Abahani livetv manual
// exact picture but auto manualOnly on the host missing the
// local leg; Thunder/Sydney badge flicker between hosts).
// A copy the peer already demoted (channel/manualOnly, e.g.
// shared-channel conflict) stays manual-only. Channel-mapped
// kinds (cdnlivetv etc.) stay unproven peer copies.
// sv193: peer stamp only for event-specific refs (livetv
// eid, fx1 match id, fixture slug). bintv/dami/huri peer
// copies are named-channel feeds: assignment on the peer is
// not programme proof here (Sydney wrong programme auto).
function peerSource(x, pm) {
  if (!x.channel && !x.manualOnly && x.auto !== false &&
      (x.programmeProven === true || eventRefProof(x, pm.home, pm.away)))
    return { ...x, _programme: pm.home + " vs " + pm.away };
  return (x.ck || x.channel || isChannelFeed(x))
    ? { ...x, _peerChannel: true, channel: true, manualOnly: true, auto: false, programmeProven: false, unresolved: true,
        proof: Math.max(typeof x.proof === "number" ? x.proof : 3, 3) }
    : x;
}
async function mergePeerList(local, peer) {
  if (!peer || !Array.isArray(peer.matches) || !peer.matches.length)
    return local;
  const memoKey = (local.fetchedAt || local.dataAt || "") + "|" +
    (peer.fetchedAt || peer.dataAt || "") +
    "|" + (local.matches || []).length + "|" + peer.matches.length;
  // sv195: key on fetchedAt + 20s TTL. dataAt (oldest leg) is
  // constant for minutes, so the 75s memo served the pre-huri
  // merged snapshot long after links published.
  if (peerMergeMemo.out && peerMergeMemo.key === memoKey &&
      Date.now() - peerMergeMemo.ts < LIST_TTL_MS)
    return peerMergeMemo.out;
  const matches = (Array.isArray(local.matches) ? local.matches : [])
    .map((m) => ({ ...m, sources: [...(m.sources || [])] }));
  const pairKey = (m) => sessionEventKey(m.home, m.away, m.league, m.sport) ||
    [norm(expandAliases(m.home)), norm(expandAliases(m.away))].sort().join("|") + "|" +
      (sportFamily(m.sport, m.league) || norm(normalizeSportLabel(m.sport || "", m.league)));
  // Index local matches by pair key once: the old find()
  // recomputed pairKey (norm + alias expansion) for every
  // peer x local comparison.
  const byPair = new Map();
  for (const m of matches) {
    const k = pairKey(m);
    if (!byPair.has(k)) byPair.set(k, []);
    byPair.get(k).push(m);
  }
  let added = 0;
  const touched = new Set();
  for (const pm of peer.matches) {
    if (!pm || !pm.home || !pm.away) continue;
    const key = pairKey(pm);
    const startOk = (m) => !m.startTs || !pm.startTs ||
      Math.abs(m.startTs - pm.startTs) < 3 * 3600;
    // Exact pair key first, then tolerant identity (title
    // variants "SC Cambuur"/"Cambuur" split one fixture into
    // two cards and hid the peer servers from the tapped card).
    const hit = (byPair.get(key) || []).find(startOk) ||
      matches.find((m) => startOk(m) &&
        !sportsConflict(m.sport, m.league, pm.sport, pm.league) &&
        ((namesMatch(m.home, pm.home) && namesMatch(m.away, pm.away)) ||
         (namesMatch(m.home, pm.away) && namesMatch(m.away, pm.home))));
    if (!hit) {
      // §3e: peer channel copies arrive unproven (internal
      // fields stripped on the wire); tag channel-ish copies
      // _peerChannel so identity re-check caps them proof3/
      // manual. No fabricated programme proof.
      const nm = { ...pm, sources: dedupeSources((pm.sources || []).map((x) => peerSource(x, pm))) };
      matches.push(nm); added++;
      if (!byPair.has(key)) byPair.set(key, []);
      byPair.get(key).push(nm);
      if (nm.status === "live") touched.add(nm);
      continue;
    }
    // Exact-URL cross-kind dedupe (reed Admin == ppv iframe):
    // kind|ref union listed the identical picture twice and
    // burned a cap-6 slot. dedupeSources merges proof/native/
    // identity fields from the peer copy into the local one.
    const before = hit.sources.length;
    hit.sources = dedupeSources([...hit.sources,
      ...(pm.sources || []).map((s) => peerSource(s, pm))]);
    if (hit.sources.length > before &&
        (hit.status === "live" || pm.status === "live")) touched.add(hit);
    fillScore(hit, pm,
      namesMatch(hit.home, pm.away) && namesMatch(hit.away, pm.home) &&
      !(namesMatch(hit.home, pm.home) && namesMatch(hit.away, pm.away)));
    fillLogos(hit, pm,
      namesMatch(hit.home, pm.away) && namesMatch(hit.away, pm.home) &&
      !(namesMatch(hit.home, pm.home) && namesMatch(hit.away, pm.away)));
    if (pm.status === "live" && hit.status !== "live") {
      hit.status = "live";
      if (pm.startTs) hit.startTs = pm.startTs;
      touched.add(hit); // upcoming unprobed -> live: probe now
    }
    if (!hit.league && pm.league) hit.league = pm.league;
  }
  // Re-probe peer-touched live matches locally (27 Dec: peer
  // sources bypassed probing/ranking, black local Server 1
  // stayed first, peer dead-on-this-egress served as good).
  const liveTouched = [...touched].filter((m) => m.status === "live" && m.sources.length).slice(0, 40);
  await mapLimit(liveTouched, 8, async (m) => {
    try {
      const probed = await dropDeadEmbedUrls(
        probeSetFor(m.sources), m.home, m.away, m.sport, true);
      m.sources = probed.length ? stripInternal(probed)
        : diverseCap(sortProofRank(stripInternal(m.sources)), 6, 2);
    } catch { m.sources = diverseCap(sortProofRank(stripInternal(m.sources)), 6, 2); }
  });
  const localAt = parseTimeMs(local.dataAt) || parseTimeMs(local.fetchedAt);
  const peerAt = parseTimeMs(peer.dataAt) || parseTimeMs(peer.snapshotAt) ||
    parseTimeMs(peer.fetchedAt);
  const mergedAt = Math.min(localAt || Infinity, peerAt || Infinity);
  const merged = { ...local,
    // Conflict re-run across local+peer claims before publish.
    matches: applyConflictDemotion(dedupeMatchList(matches)),
    peerMerged: added,
    ...(Number.isFinite(mergedAt)
      ? { dataAt: new Date(mergedAt).toISOString() } : {}),
    degraded: !!(local.degraded && peer.degraded) }; // sv195 union coverage: one degraded host does not taint merged list forever
  peerMergeMemo = { key: memoKey, ts: Date.now(), out: merged };
  return merged;
}
// Single-match peer fill: local build found no server for this
// fixture (egress-dependent legs) but the peer host may have
// it — ask before answering sources:[] / finished.
async function peerSingleFill(req, home, away, qExtra) {
  const selfHost = String((req.headers && req.headers.host) || "").toLowerCase();
  const qs = "home=" + encodeURIComponent(home) + "&away=" + encodeURIComponent(away) +
    "&nofallback=1" +
    (qExtra.sport ? "&sport=" + encodeURIComponent(qExtra.sport) : "") +
    (qExtra.league ? "&league=" + encodeURIComponent(qExtra.league) : "") +
    (qExtra.startTs ? "&startTs=" + qExtra.startTs : "");
  for (const base of PEER_LIST_HOSTS) {
    if (selfHost && base.includes(selfHost)) continue;
    try {
      const d = await withReserveSub(() => fetchJson(base + "/api/sources?" + qs, 9000));
      if (d && Array.isArray(d.sources) && d.sources.length) return d;
    } catch { /* peer unreachable: fail honestly below */ }
  }
  return null;
}

// Peer single fill, memoised 60s/fixture with a 2.5s serve
// deadline (background fill still memoises): union parity below
// must not stall a tap behind a 9s peer build or refetch per poll.
const peerSingleMemo = new Map();
async function peerSingleFillMemo(req, home, away, qExtra) {
  const key = norm(home) + "|" + norm(away) + "|" + norm(qExtra.sport || "") +
    "|" + norm(qExtra.league || "") + "|" + (qExtra.startTs || "");
  const hit = peerSingleMemo.get(key);
  if (hit && Date.now() - hit.ts < 60000) return hit.val;
  const work = peerSingleFill(req, home, away, qExtra)
    .then((v) => {
      if (peerSingleMemo.size >= 200) peerSingleMemo.clear();
      peerSingleMemo.set(key, { ts: Date.now(), val: v });
      return v;
    }).catch(() => null);
  return Promise.race([work,
    new Promise((r) => setTimeout(() => r(null), 2500))]);
}
// Fresh list snapshot IS the single answer (age <= single TTL):
// the card the user tapped and the player list cannot disagree,
// and no rebuild/probe CPU is spent re-deriving the same servers.
function findSnapshotMatch(matches, home, away, qExtra) {
  const hits = (matches || []).filter((m) => m && m.sources &&
    m.sources.length && m.status !== "finished" &&
    !sportsConflict(qExtra.sport, qExtra.league, m.sport, m.league) &&
    (!qExtra.startTs || !m.startTs ||
      Math.abs(m.startTs - qExtra.startTs) < 6 * 3600) &&
    ((namesMatch(m.home, home) && namesMatch(m.away, away)) ||
     (namesMatch(m.home, away) && namesMatch(m.away, home))));
  if (!hits.length) return null;
  hits.sort((a, b) =>
    ((b.status === "live") - (a.status === "live")) ||
    Math.abs((a.startTs || 0) - (qExtra.startTs || a.startTs || 0)) -
    Math.abs((b.startTs || 0) - (qExtra.startTs || b.startTs || 0)));
  return hits[0];
}
function listSnapshotSingle(home, away, qExtra) {
  const entry = cacheEntry("list");
  const entryAt = entry && (entry.dataAt || entry.ts);
  if (!entry || Date.now() - entryAt >= 30000 ||
      !entry.data || !Array.isArray(entry.data.matches)) return null;
  const m = findSnapshotMatch(entry.data.matches, home, away, qExtra);
  if (!m) return null;
  return { ts: entryAt, data: decorateMatch({
    home, away, league: m.league || "", sport: m.sport || "",
    ...(m.poster ? { poster: m.poster } : {}),
    ...(m.homeLogo ? { homeLogo: m.homeLogo } : {}),
    ...(m.awayLogo ? { awayLogo: m.awayLogo } : {}),
    ...(m.scoreHome != null ? { scoreHome: m.scoreHome, scoreAway: m.scoreAway,
      scoreAt: m.scoreAt, ...(m.minute != null ? { minute: m.minute } : {}),
      ...(m.period ? { period: m.period } : {}) } : {}),
    sources: m.sources.map((x) => ({ ...x })),
    startTs: m.startTs || qExtra.startTs || null,
    status: m.status || "", fetchedAt: entry.data.fetchedAt,
    dataAt: entry.data.dataAt || new Date(entryAt).toISOString(),
    degraded: !!entry.data.degraded,
  }) };
}

// sv184 §6: one JSON line per list/single serve (server log
// only; leg tags/counts never enter the public payload).
function logServe(req, payload, listMode, cacheMark, ms, extra) {
  try {
    const count = payload && Array.isArray(payload.matches)
      ? (payload.total || payload.matches.length)
      : payload && Array.isArray(payload.sources) ? payload.sources.length : 0;
    const liveCount = payload && Array.isArray(payload.matches)
      ? payload.matches.filter((m) => m.status === "live").length
      : payload && payload.status === "live" ? 1 : 0;
    const prevCount = extra && extra.prevCount;
    const alert = !!((prevCount > 0 && count < prevCount * 0.85) ||
      (payload && payload.ageSec > 180));
    console.log(JSON.stringify({
      t: "sources", host: String((req.headers && req.headers.host) || ""),
      mode: listMode ? "list" : "single", cache: cacheMark, ms,
      count, liveCount, kindCounts: snapshotKindCounts(payload),
      dataAtAgeSec: payload ? payload.ageSec : null,
      degraded: !!(payload && (payload.degraded || payload.degradedBuildDropped)),
      peerMerged: (payload && payload.peerMerged) || 0,
      legZeros: (extra && extra.legZeros) || [],
      ...(alert ? { alert: true } : {}),
    }));
  } catch {}
}
function warmResolveHint(payload) {
  // §5 prefetch S1/S2 resolve on Azure (Worker budget: the
  // resolve race itself is the warm path there).
  if (IS_WORKER || !payload || !Array.isArray(payload.sources)) return;
  for (const x of payload.sources.slice(0, 2))
    resolveSourceCached(x.kind, x.ref, x.iframe).catch(() => null);
}
async function sourcesHandler(req, res) {
  const _reqT0 = Date.now();
  if (req.method === "OPTIONS") {
    cors(res);
    res.statusCode = 204;
    res.end();
    return;
  }
  // AUDIT-FIX 2026-12-05: reject non-GET methods (was: POST ran the full GET logic)
  if (req.method !== "GET" && !((req.query || {}).papi === "1" || (req.query || {}).papi === 1)) {
    json(res, 405, { error: "Method not allowed" });
    return;
  }
  // Legit use: ?list=1 polls every 15s (4/min) and a resolve race
  // fires a handful of ?resolve=1 calls per tap; 180/min/IP with
  // a 60 burst is comfortably above that, even behind shared NAT.
  if (!((req.query||{}).hls==="1"||(req.query||{}).mproxy==="1"||(req.query||{}).fxplay==="1"||(req.query||{}).kingplay==="1"||(req.query||{}).kingseg==="1") && rateLimited(req, 180, 60)) {
    res.setHeader("Retry-After", "60");
    jsonNoStore(res, 429, { error: "Too many requests" });
    return;
  }
  const q = req.query || {};
  const debug = (q.debug === "1" || q.debug === 1) && debugAllowed(req);
  const listMode = q.list === "1" || q.list === 1;
  const home = String(q.home || "").trim();
  const away = String(q.away || "").trim();

  if (q.tvplay === "1" || q.tvplay === 1 || q.tvseg === "1" || q.tvseg === 1) {
    await serveTvappProxy(req, res, q);
    return;
  }
  if (q.hls === "1" || q.hls === 1) {
    await serveHlsProxy(req, res, q);
    return;
  }
  if (q.mproxy === "1" || q.mproxy === 1) {
    await serveManifestProxy(req, res, q);
    return;
  }
  if (q.fxplay === "1" || q.fxplay === 1) {
    await serveFx1Manifest(req, res, q);
    return;
  }
  if (q.kingplay === "1" || q.kingplay === 1 ||
      q.kingseg === "1" || q.kingseg === 1) {
    await serveKingdomeProxy(req, res, q);
    return;
  }
  if (q.papi === "1" || q.papi === 1) {
    await servePlayerMint(req, res, q);
    return;
  }
  if (q.player === "1" || q.player === 1) {
    let rawPlayer = q.u;
    if (!rawPlayer && q.phost && q.ppath) {
      const up = new URL("https://" + String(q.phost) + String(q.ppath));
      for (const [k, v] of Object.entries(q)) {
        if (["player", "phost", "ppath", "nopop", "nopeer"].includes(k)) continue;
        up.searchParams.set(k, String(v));
      }
      rawPlayer = up.href;
    }
    await serveStrippedPlayer(req, res, rawPlayer, {
      nopeer: q.nopeer === "1" || q.nopeer === 1,
      selfHost: String((req.headers && req.headers.host) || ""),
    });
    return;
  }

  // Click-time resolver: mint a directly playable link for one
  // source. Outside the list/single cache below; identical
  // concurrent resolves dedupe and reuse briefly server-side
  // (resolveSourceCached), downstream stays no-store.
  if (q.resolve === "1" || q.resolve === 1) {
    const kind = String(q.kind || "").toLowerCase();
    const rawRef = String(q.ref || "");
    const rawIframe = String(q.iframe || "");
    if (!kind || !rawRef) {
      jsonNoStore(res, 400, {
        error: "Pass ?resolve=1&kind=<kind>&ref=<ref>.", code: "bad-resolve",
      });
      return;
    }
    const valid = validateResolveInput(kind, rawRef, rawIframe);
    if (!valid) {
      jsonNoStore(res, 400, { error: "Bad kind/ref for resolve.", code: "bad-resolve" });
      return;
    }
    const ref = valid.ref;
    const iframeUrl = valid.iframeUrl;
    try {
      // Dead-host fast path (round 14): the memo already proved
      // this entry's host DNS-dead — answer 410 so the player
      // removes the server at once instead of waiting out an
      // iframe that can never load. A cold memo ("unknown")
      // proceeds as today.
      if (resolveHostDead(kind, ref, iframeUrl)) {
        jsonNoStore(res, 410, { error: "Source host unreachable." });
        return;
      }
      // sv184 §5: overall 4s deadline, local+peer race in
      // parallel for EVERY kind (peer hedged 700ms, immediate
      // for egress-flaky kinds / fast local failure; serial
      // local-then-peer deleted). Reed Alpha prefers a peer
      // dash/hls over a local iframe fallback.
      const nopeer = q.nopeer === "1" || q.nopeer === 1;
      let peerTried = false;
      let localVal = undefined;
      const localP = resolveSourceCached(kind, ref, iframeUrl)
        .catch(() => null).then((v) => { localVal = v; return v; });
      let r;
      if (nopeer) {
        r = await firstNonNull([localP], 4000);
      } else {
        const selfHost = String((req.headers && req.headers.host) || "").toLowerCase();
        const peerP = new Promise((resolve) => {
          let started = false;
          const start = () => {
            if (started) return;
            if (localVal && !(kind === "reed" && isReedAlphaRef(ref))) {
              resolve(null); return;
            }
            started = true; peerTried = true;
            (async () => {
              for (const base of PEER_LIST_HOSTS) {
                if (selfHost && base.includes(selfHost)) continue;
                try {
                  const d = await withReserveSub(() => fetchJson(base +
                    "/api/sources?resolve=1&nopeer=1&kind=" +
                    encodeURIComponent(kind) + "&ref=" +
                    encodeURIComponent(ref) +
                    (iframeUrl ? "&iframe=" + encodeURIComponent(iframeUrl) : ""),
                    3500));
                  if (d && d.url && d.kind) { resolve(d); return; }
                } catch { /* peer unreachable */ }
              }
              resolve(null);
            })();
          };
          if (["cdnlivetv", "bintv"].includes(kind) ||
              (kind === "reed" && isReedAlphaRef(ref))) start();
          else {
            setTimeout(start, 700);
            localP.then((v) => { if (!v) start(); });
          }
        });
        if (kind === "reed" && isReedAlphaRef(ref)) {
          const [local, peer] = await Promise.all([
            firstNonNull([localP], 4000), firstNonNull([peerP], 4000)]);
          r = (peer && (peer.kind === "dash" || peer.kind === "hls"))
            ? peer : (local || peer);
        } else {
          r = await firstNonNull([localP, peerP], 4000);
        }
      }
      if (!r) {
        jsonNoStore(res, 502, { error: "Could not resolve this source.",
          code: "resolve-failed", retryable: true, peerTried });
        return;
      }
      if (r.kind === "iframe")
        r = { ...r, playerCheck: "postMessage" };
      jsonNoStore(res, 200, r);
    } catch (e) {
      jsonNoStore(res, 502, { error: "Resolver failed.",
        code: "resolve-failed", retryable: true, peerTried: false });
    }
    return;
  }

  if (q.bintv === "1" || q.bintv === 1) {
    try {
      const payload = await Promise.race([
        bintvTrimmedListCached(),
        new Promise((r) => setTimeout(() => r({ matches: [] }), 6000)),
      ]);
      json(res, 200, payload);
    } catch (e) {
      json(res, 200, { matches: [] });
    }
    return;
  }

  if (!listMode && (!home || !away)) {
    json(res, 400, {
      error: "Pass ?home=<team1>&away=<team2>, or ?list=1 for all matches.",
    });
    return;
  }

  const qExtra = {
    sport: String(q.sport || "").trim(),
    league: String(q.league || "").trim(),
    startTs: parseInt(q.startTs, 10) > 0 ? parseInt(q.startTs, 10) : null,
  };
  const cacheKey = listMode
    ? "list"
    : "single|" + norm(expandAliases(home)) + "|" + norm(expandAliases(away)) +
      "|" + norm(qExtra.sport) + "|" + norm(qExtra.league) + "|" + (qExtra.startTs || "");
  // Snapshot serving (6 Dec 2026 stale fix): fresh <30s served
  // as-is; past 30s rebuild INLINE (single-flight) and serve
  // the fresh snapshot. The old stale-while-revalidate branch
  // fired the rebuild after responding — Vercel freezes the
  // function on response, so the rebuild starved until some
  // later invocation thawed it: ageSec climbed past 150s,
  // finished matches stayed LIVE, and different instances
  // flipped the live count 7<->8. Legs are hard-capped at 5s
  // in parallel (buildOut), so an inline rebuild is bounded
  // ~6-8s, inside the client's 15s bulk timeout; a failed
  // rebuild serves the last snapshot revalidated (cap + FT
  // filtered) up to 10 min.
  const ttlMs = listMode ? LIST_TTL_MS : 20000;
  if (!debug) {
    const entry = cacheEntry(cacheKey);
    // Degraded-build backoff: last rebuild was dropped by the
    // last-good guard; serve revalidated last-good for 15s
    // instead of paying a full rebuild on every poll.
    if (entry && Date.now() - entry.ts < SNAPSHOT_MAX_MS &&
        Date.now() < (degradedRetryAt.get(cacheKey) || 0)) {
      const _p = paginate(await revalidateSnapshot(
        entry.data, listMode, entry.dataAt || entry.ts), q);
      const payload = { ..._p, stale: true, degradedBuildDropped: true };
      logServe(req, payload, listMode, "degraded-backoff", Date.now() - _reqT0);
      warmResolveHint(payload);
      json(res, 200, payload);
      return;
    }
    if (entry && Date.now() - entry.ts < ttlMs) {
      const _p = paginate(await revalidateSnapshot(
        entry.data, listMode, entry.dataAt || entry.ts), q);
      res.setHeader("Server-Timing", "total;dur=" + (Date.now() - _reqT0) + ", cache;desc=hit");
      logServe(req, _p, listMode, "hit", Date.now() - _reqT0);
      warmResolveHint(_p);
      json(res, 200, _p);
      return;
    }
  }
  if (!debug && !listMode) {
    // §5 seed early-exit: list/peer-list seed with >=1
    // proof<=2 source serves at once; refresh in background
    // (Azure; Worker edge SWR refreshes the list entry).
    let seeded = listSnapshotSingle(home, away, qExtra);
    if (!seeded && peerListMemo.payload &&
        Date.now() - peerListMemo.ts < 60000 &&
        !(q.nofallback === "1" || q.nofallback === 1)) {
      const card = findSnapshotMatch(peerListMemo.payload.matches, home, away, qExtra);
      if (card) seeded = { ts: parseTimeMs(peerListMemo.payload.dataAt) || peerListMemo.ts,
        data: { home, away, league: card.league || "", sport: card.sport || "",
          sources: card.sources.map((x) => ({ ...x })),
          startTs: card.startTs || qExtra.startTs || null,
          status: card.status || "",
          fetchedAt: peerListMemo.payload.fetchedAt,
          dataAt: peerListMemo.payload.dataAt,
          degraded: !!peerListMemo.payload.degraded } };
    }
    if (seeded && (seeded.data.sources || []).some(
        (x) => typeof x.proof === "number" && x.proof <= 2 && !x.channel)) {
      const _p = paginate(await revalidateSnapshot(seeded.data, false, seeded.ts), q);
      logServe(req, _p, false, "seed", Date.now() - _reqT0);
      warmResolveHint(_p);
      if (!IS_WORKER && !buildsInFlight.has(cacheKey)) {
        const bg = buildOut(false, home, away, false, cacheKey, qExtra)
          .then((r) => { cacheSet(cacheKey, r.out); return r; })
          .catch(() => null);
        buildsInFlight.set(cacheKey, bg);
        bg.finally(() => { if (buildsInFlight.get(cacheKey) === bg)
          buildsInFlight.delete(cacheKey); });
      }
      json(res, 200, _p);
      return;
    }
  }
  // Peer list fetch starts NOW, in parallel with the local build
  // (30 Dec: it used to run serially after the build with a 9s
  // timeout, so a cold Azure peer stretched misses to 15-19s,
  // past the client's 15s cap). One subrequest, inside budget.
  const peerP = (!debug && listMode &&
      !(q.nofallback === "1" || q.nofallback === 1))
    ? peerListPayload(req).catch(() => null) : null;
  let built;
  try {
    if (!debug && buildsInFlight.has(cacheKey)) {
      // Serve the shared build's result (or the kept last-good
      // snapshot) instead of every waiter starting its own
      // rebuild when cacheSet dropped a degraded build.
      const shared = await buildsInFlight.get(cacheKey).catch(() => null);
      const entry2 = cacheEntry(cacheKey);
      if (entry2 && Date.now() - entry2.ts < ttlMs) {
        const _p = paginate(await revalidateSnapshot(
          entry2.data, listMode, entry2.dataAt || entry2.ts), q);
        logServe(req, _p, listMode, "hit", Date.now() - _reqT0);
        json(res, 200, _p);
        return;
      }
      // Waiters fall through to peer-merge with the shared
      // build; the pre-merge build is never stored/served.
      if (shared && shared.out) built = shared;
    }
    if (built) {
      // shared build above; fall through to peer/serve path
    } else if (debug) {
      built = await buildOut(listMode, home, away, debug, cacheKey, qExtra);
    } else {
      const bp = buildOut(listMode, home, away, false, cacheKey, qExtra);
      buildsInFlight.set(cacheKey, bp);
      try { built = await bp; } finally { buildsInFlight.delete(cacheKey); }
    }
  } catch (e) {
    const entry3 = !debug && cacheEntry(cacheKey);
    if (entry3 && Date.now() - entry3.ts < GUARD_WINDOW_MS) {
      const _p = paginate(await revalidateSnapshot(
        entry3.data, listMode, entry3.dataAt || entry3.ts), q);
      const payload = { ..._p, stale: true, degradedBuildDropped: true };
      logServe(req, payload, listMode, "stale-error", Date.now() - _reqT0);
      json(res, 200, payload);
      return;
    }
    json(res, 502, { error: "Aggregator failed." });
    return;
  }
  let degradedDropped = false;
  const prevEntry = !debug ? cacheEntry(cacheKey) : null;
  const prevCount = prevEntry ? snapshotCount(prevEntry.data) : 0;
  if (!debug && !(q.nofallback === "1" || q.nofallback === 1)) {
    if (listMode) {
      // Serve deadline: peer merge is union/coverage, never worth
      // holding the list past build+2.5s (same cap as single-match
      // below). A slow peer still lands in peerListMemo for the
      // next refresh; local servers/coverage are unchanged.
      // Peer merge always runs (union coverage); when the local
      // build is small it is likely <90% of the peer, so wait
      // longer for the peer instead of serving the degraded
      // list (1 Jan 2027 audit leg-flip guard).
      const localN = (built.out.matches || []).length;
      const degradedLocal = snapshotDegraded(prevEntry, built.out);
      const peer = await Promise.race([
        peerP || peerListPayload(req).catch(() => null),
        new Promise((r) => setTimeout(() => r(null),
          degradedLocal || localN < 60 ? 6000 : 2500))]);
      if (peer) built = { ...built, out: await mergePeerList(built.out, peer) };
      else if (degradedLocal && prevEntry) {
        // Never publish a degraded build as fresh: serve the
        // prev last-good, labelled, with a 15s retry backoff.
        built = { ...built, out: prevEntry.data };
        degradedDropped = true;
      }
    } else if (!built.out.sources || built.out.sources.length < 6 ||
        (built.out.status === "live" && !(built.out.sources || []).some(
          (x) => typeof x.proof === "number" && x.proof <= 2 && !x.channel))) {
      // Peer LIST first (60s memo, one fetch/min/host, same payload
      // list union-merges); peer single only when local is empty
      // and the peer card is absent. 2.5s serve deadline both.
      let peer = null;
      const peerList = await Promise.race([
        peerListPayload(req).catch(() => null),
        new Promise((r) => setTimeout(() => r(null), 2500))]);
      const peerCard = peerList && findSnapshotMatch(
        peerList.matches, home, away, qExtra);
      if (peerCard) peer = peerCard;
      else if (!built.out.sources || !built.out.sources.length ||
          !(built.out.sources || []).some(
            (x) => typeof x.proof === "number" && x.proof <= 2 && !x.channel))
        peer = await peerSingleFillMemo(req, home, away, qExtra).catch(() => null);
      if (peer && Array.isArray(peer.sources) && peer.sources.length) {
        const localSources = built.out.sources || [];
        // §3e: peer channel copies unproven (_peerChannel),
        // no fabricated programme; local copies keep theirs.
        const union = dedupeSources([...localSources,
          ...(peer.sources || []).map((x) => ({ ...x,
            ...((x.ck || x.channel || isChannelFeed(x))
              ? { _peerChannel: true } : {}) }))]);
        let sources;
        if (built.out.status === "live") {
          const probed = await dropDeadEmbedUrls(
            probeSetFor(union), home, away, qExtra.sport || peer.sport || "");
          sources = probed.length ? stripInternal(probed)
            : diverseCap(sortProofRank(stripInternal(union.map((x) =>
                x._peerChannel ? { ...x, proof: 3, channel: true, manualOnly: true, auto: false, programmeProven: false } : x))), 6, 2);
        } else {
          sources = diverseCap(sortProofRank(stripInternal(union.map((x) =>
            x._peerChannel ? { ...x, proof: Math.max(typeof x.proof === "number" ? x.proof : 3, 3), channel: true, manualOnly: true, auto: false, programmeProven: false, unresolved: true } : x))), 6, 2);
        }
        fillLogos(built.out, peer,
          namesMatch(home, peer.away) && namesMatch(away, peer.home) &&
          !(namesMatch(home, peer.home) && namesMatch(away, peer.away)));
        fillScore(built.out, peer,
          namesMatch(home, peer.away) && namesMatch(away, peer.home) &&
          !(namesMatch(home, peer.home) && namesMatch(away, peer.away)));
        const peerAtMs = parseTimeMs(peer.dataAt) ||
          parseTimeMs(peer.snapshotAt) || parseTimeMs(peer.fetchedAt);
        const localAtMs = parseTimeMs(built.out.dataAt);
        built = { ...built, out: decorateMatch({ ...built.out, sources,
          ...(peerAtMs && localAtMs
            ? { dataAt: new Date(Math.min(peerAtMs, localAtMs)).toISOString() }
            : {}),
          status: localSources.length ? built.out.status
            : (peer.status || built.out.status),
          startTs: built.out.startTs || peer.startTs || null,
          peerFallback: true }) };
      }
    }
  }
  if (!debug && listMode && !degradedDropped)
    built = { ...built, out: stabilizeSnapshot(prevEntry, built.out) };
  // Store exactly once, after peer merge (§1b).
  const kept = degradedDropped ||
    (!debug && cacheSet(cacheKey, built.out) === false);
  if (kept) degradedRetryAt.set(cacheKey, Date.now() + 15000);
  else if (!debug) degradedRetryAt.delete(cacheKey);
  const entryNow = cacheEntry(cacheKey);
  let payload = await revalidateSnapshot(
    kept && entryNow ? entryNow.data : built.out, listMode,
    parseTimeMs(built.out.dataAt) ||
      (entryNow ? entryNow.dataAt || entryNow.ts : Date.now()));
  if (kept) payload = { ...payload, stale: true, degradedBuildDropped: true };
  if (debug) payload = { ...payload, debug: built.dbg };
  payload = paginate(payload, q);
  res.setHeader("Server-Timing", "total;dur=" + (Date.now() - _reqT0) + ", build;dur=" + (payload.buildMs || 0));
  logServe(req, payload, listMode, kept ? "degraded-kept" : "miss",
    Date.now() - _reqT0, { prevCount,
      legZeros: built.dbg ? Object.keys(built.dbg)
        .filter((k) => built.dbg[k] && built.dbg[k].n === 0) : [] });
  warmResolveHint(payload);
  json(res, 200, payload);
};

// Every Worker request runs inside the 40-subrequest budget;
// list builds get 18 unmemoised probes (live only; upcoming
// stamp unprobed), single/bintv 24/10,
// resolve/player/proxy 24 (click-time, few fetches by design).
module.exports = async (req, res) => {
  const q = req.query || {};
  const probeLimit = (q.list === "1" || q.list === 1) ? 18
    : (q.bintv === "1" || q.bintv === 1) ? 10 : 24;
  return withSubBudget(() => sourcesHandler(req, res), probeLimit);
};
module.exports._test = { dedupeMatchList, competitionInfo, scoreFrom, decorateMatch,
  medianStart, annotateProof, taxonomyScore, snapshotDegraded, legMemo,
  conflictKey, chanKey, windowsOverlap, identityOk, identityDemotable,
  playerHtmlValid, playerFallback, applyConflictDemotion,
  revalidateSnapshot, mergePeerList, cacheSet, cacheEntry,
  huriGridPath, huriDataChunk, huriFeedConstants, huriLinks, rewriteTvappPlaylist, stripTsPrefix, tvSegUrlOk, conflictClash,
  cdnlivetvStateFrom,
  stabilizeSnapshot, LIST_TTL_MS, annotateProof, peerSource, hasProgrammeProof, eventRefProof, exactAutoProof, dedupeSources, applyConflictDemotion, diverseCap,
  daddySportForTitle, parseDaddyTitle, parseDaddySchedule, ppvEntries, listedLivePlayable, isDaddy,
  parseAuraSportsSchedule, auraSportForLeague, collectAuraSports, sortProofRank };

async function buildOut(listMode, home, away, debug, cacheKey, qExtra) {
  const _t0 = Date.now(); const _ph = {};

  const jobs = [];
  // Dead-host probes start here and run alongside the
  // collectors (Promise.all below) — no added latency.
  // Dead-host probes capped at 2.5s; a slow probe must not
  // hold the whole build (fail-open: no hosts marked dead).
  const healthP = Promise.race([
    probeEmbedHosts(listMode).catch(() => new Set()),
    new Promise((r) => setTimeout(() => r(new Set()), 2500)),
  ]);
  // Hard 5s cap per collector leg (6 Dec 2026): collectors chain
  // sequential fetches (livetv p2p, daddy, zico...), each fetch
  // individually timed but the leg as a whole unbounded — one
  // slow leg stretched builds past 10s and starved rebuilds.
  // A capped leg answers ok:false and legMemo reuses its
  // last-good answer inside the new snapshot.
  const LEG_TIMEOUT_MS = listMode ? 6000 : 4000; // §5 single 4s cap, list 6s
  const add = (tag, fn) => jobs.push(Promise.race([
    timed(fn()),
    new Promise((r) => setTimeout(
      () => r({ ok: false, ms: LEG_TIMEOUT_MS, error: "leg timeout" }),
      LEG_TIMEOUT_MS)),
  ]).then((r) => ({ tag, ...r })));
  if (listMode) {
    add("tvapp", () => collectTvapp("", "", true));
    add("footybite", () => collectFootybite("", "", true));
  } else {
    add("tvapp", () => collectTvapp(home, away, false));
    add("footybite", () => collectFootybite(home, away, false));
  }
  add("streamfree", collectStreamfree);
  add("ppv", collectPpv);
  add("reed", collectReed);
  // Offside with the single-fetch API legs, not last: its
  // first fetch (and retry) must spend before fanout legs'
  // second-wave mirror walks can eat the budget (29 Dec 2026
  // offside=0 cold-isolate snapshot).
  add("offside", collectOffside);
  add("aurasports", collectAuraSports);
  add("pitsport", collectPitsport);
  add("flyembed", collectFlyembed);
  add("sportivo", collectSportivo);
  add("bintv", collectBintv);
  // s4u leg NOT collected (18 Dec 2026): its watch/resolve route
  // is gated dead (every sampled resolve 502s; client dropped
  // the kind on 12 Dec), yet the leg listed it as Server 1 —
  // 48 phantom matches with no playable card and shifted server
  // numbering on the rest. Do not re-add without a proven
  // resolve+playback route.
  add("flixivo1", collectFlixivo1);
  add("flixivo2", collectFlixivo2);
  // daddy leg not collected: every dlhd embed is captcha-hidden by hideAdServer, leg only burned 450KB + leg time
  add("livetv", collectLivetv);
  add("cdnlivetv", collectCdnlivetv);
  add("zicotv", collectZicotv);
  add("huribatas", collectHuribatas);
  add("damitv", collectDamitv);
  add("falcon", collectFalcon);
  add("tap4", collectTap4);

  // §5 single early-exit: >=3 distinct matching refs incl. a
  // proven kind already in -> publish partial (degraded)
  // instead of waiting for the slowest leg; remaining legs
  // still complete into legMemo in the background.
  let earlyExit = false;
  let rawResults;
  if (listMode) {
    rawResults = await Promise.all(jobs);
  } else {
    const completed = [];
    jobs.forEach((p) => p.then((r) => completed.push(r)));
    const deadline = Date.now() + LEG_TIMEOUT_MS;
    for (;;) {
      if (completed.length >= jobs.length) break;
      const refs = new Set(); let proven = false;
      for (const r of completed) {
        if (!r.ok || !Array.isArray(r.v)) continue;
        for (const e of r.v) {
          if (!e || !e.src) continue;
          const pair = (namesMatch(e.home, home) && namesMatch(e.away, away)) ||
            (namesMatch(e.home, away) && namesMatch(e.away, home));
          if (!pair) continue;
          refs.add(e.src.kind + "|" + e.src.ref);
          if (PROVEN_KINDS.has(e.src.kind)) proven = true;
        }
      }
      if (refs.size >= 6 && proven && completed.length >= 6) { // sv199 was >=3: early exit before aura/tvapp legs landed, single Arsenal reed/offside only
        earlyExit = completed.length < jobs.length;
        break;
      }
      if (Date.now() >= deadline) break;
      await new Promise((r) => setTimeout(r, 200));
    }
    rawResults = completed.slice();
    if (earlyExit)
      jobs.forEach((p) => p.then((r) => legMemo(r.tag, r,
        r.tag !== "tvapp" && r.tag !== "footybite")).catch(() => null));
  }
  _ph.legs = Date.now() - _t0;
  // Public payload carries leg timings WITHOUT leg names
  // (internal source names must not ship in public JSON);
  // the named map travels only in token-gated debug detail.
  _ph.legMs = rawResults.map((r) => r.ms).sort((a, b) => b - a);
  // Leg entry counts (unnamed, sorted like legMs; named counts
  // stay in token-gated debug) so leg flips are diagnosable
  // from the public payload alone (1 Jan 2027 audit).
  _ph.legN = rawResults.map((r) => (r.ok && Array.isArray(r.v) ? r.v.length : 0))
    .sort((a, b) => b - a);
  const legMsNamed = Object.fromEntries(rawResults.map((r) => [r.tag, r.ms]));
  // List mode only: a failed/empty leg reuses its last-good
  // answer inside this snapshot (see legMemo) so one flapping
  // upstream cannot flip the whole live list between polls.
  // Stale-if-error legs both paths (was list-only: a flapping leg
  // kept its servers on the card, lost them in the player).
  // Fixture legs read the list last-good but never store single.
  const results = rawResults.map((r) => ({
    ...legMemo(r.tag, r,
      listMode || (r.tag !== "tvapp" && r.tag !== "footybite")),
    tag: r.tag }));
  const deadHosts = await healthP; _ph.health = Date.now() - _t0;
  const dbg = {};
  const all = [];
  for (const r of results) {
    dbg[r.tag] = {
      ok: r.ok,
      ms: r.ms,
      n: r.ok && Array.isArray(r.v) ? r.v.length : 0,
      staleLeg: r.staleLeg || undefined,
      error: r.ok ? undefined : r.error,
    };
    if (r.ok && Array.isArray(r.v)) {
      for (const e of r.v) all.push({ ...e, _tag: r.tag,
        home: stripScorePrefix(e.home), away: stripScorePrefix(e.away) });
    }
  }

  const eh = norm(expandAliases(home));
  const ea = norm(expandAliases(away));

  let out;
  if (listMode) {
    // Merge by tolerant team-name matching, not exact keys:
    // upstreams spell teams differently ("Deportivo" vs
    // "Deportivo La Coruña", "Inter" vs "Internazionale Milano"),
    // so exact keys would split one match into several rows.
    const matches = [];
    for (const e of all) {
      // Either orientation counts — upstreams list the same match
      // as "Barcelona vs Deportivo" or "Deportivo vs Barcelona".
      const eMs = motorsportInfo(e.home, e.away, e.league, e.sport);
      let m = matches.find(
        (mm) =>
          (!sportsConflict(mm.sport, mm.league, e.sport, e.league) &&
            (!mm.startTs || !e.startTs ||
              Math.abs(mm.startTs - e.startTs) <
                ((e._tag === "falcon" || (mm._tags && mm._tags.has("falcon"))) ? 12 : 6) * 3600) &&
            ((namesMatch(mm.home, e.home) && namesMatch(mm.away, e.away)) ||
              (namesMatch(mm.home, e.away) && namesMatch(mm.away, e.home)))) ||
          (motorsportCompatible(mm._ms, eMs) &&
            (!mm.startTs || !e.startTs || Math.abs(mm.startTs - e.startTs) < 5 * 3600)) ||
          (mm._sk && mm._sk === sessionEventKey(e.home, e.away, e.league, e.sport) &&
            ((!mm.startTs || !e.startTs)
              ? (mm.status === "live" || e.status === "live" || !mm.startTs || !e.startTs)
              : Math.abs(mm.startTs - e.startTs) < 3 * 3600))
      );
      if (!m) {
        m = {
          home: cleanName(e.home),
          away: cleanName(e.away),
          league: decodeEntities(e.league || ""),
          sport: normalizeSportLabel(decodeEntities(e.sport || ""), e.league),
          startTs: e.startTs || null,
          status: e.status || "live",
          ...entryLogos(e.poster, e.homeLogo, e.awayLogo),
          sources: [],
          _rank: [], _ids: [], _starts: [], _tags: new Set(),
          _nh: norm(e.home),
          _na: norm(e.away),
          _ms: eMs,
          _sk: sessionEventKey(e.home, e.away, e.league, e.sport),
        };
        matches.push(m);
      }
      if (eMs && (!m._ms || (!m._ms.series && eMs.series))) m._ms = eMs;
      // Card pictures: first non-empty wins, reversed legs swap.
      fillLogos(m, e,
        namesMatch(m.home, e.away) && namesMatch(m.away, e.home) &&
        !(namesMatch(m.home, e.home) && namesMatch(m.away, e.away)));
      if (titleRichness(e.home, e.away) > titleRichness(m.home, m.away)) {
        const swapped = namesMatch(m.home, e.away) && namesMatch(m.away, e.home) &&
          !(namesMatch(m.home, e.home) && namesMatch(m.away, e.away));
        m.home = cleanName(e.home);
        m.away = cleanName(e.away);
        if (swapped) { const t = m.homeLogo; m.homeLogo = m.awayLogo; m.awayLogo = t;
          if (!m.homeLogo) delete m.homeLogo; if (!m.awayLogo) delete m.awayLogo; }
      }
      // League by taxonomy score, not longest string (fake
      // "Premier League Streams" beat clean "Premier League").
      if (e.league && taxonomyScore(e.league, e.sport) > taxonomyScore(m.league, m.sport))
        m.league = decodeEntities(e.league);
      if ((!m.sport || /^(other|others)$/i.test(m.sport)) && e.sport && !/^(other|others)$/i.test(e.sport)) m.sport = normalizeSportLabel(decodeEntities(e.sport), e.league);
      else if (m.sport) m.sport = normalizeSportLabel(m.sport, m.league);
      if (!m.startTs && e.startTs) m.startTs = e.startTs;
      if (e.startTs) m._starts.push({ ts: e.startTs, tag: e._tag });
      if (e._tag) m._tags.add(e._tag);
      if (e._popular && (!m._popular || e._popular > m._popular)) m._popular = e._popular;
      fillScore(m, e,
        namesMatch(m.home, e.away) && namesMatch(m.away, e.home) &&
        !(namesMatch(m.home, e.home) && namesMatch(m.away, e.away)));
      if (e.status === "live") m.status = "live";
      m.sources.push(e.src);
      m._rank.push(rankKey(e.src));
      m._ids.push({h:e.home,a:e.away,sp:e.sport||'',lg:e.league||''});
    }
    // Same channel/ref claimed by 2+ live fixtures = programme
    // unproven for all of them (identity gate rejects _conflict).
    // Conflict = same channel/ref claimed by 2+ fixtures whose
    // windows overlap (live, or starts <30min apart). Same channel at
    // different times is a normal schedule, not a conflict.
    const claims=new Map();
    for(const m of matches){
      m.sources.forEach((src)=>{ const key=conflictKey(src);
        if(!key) return; if(!claims.has(key)) claims.set(key,[]);
        claims.get(key).push({id:fixtureClaimId(m.home,m.away),startTs:m.startTs||0,live:m.status==='live',sport:m.sport||''}); }); }
    for(const m of matches) m.sources=m.sources.map((src)=>{
      const key=conflictKey(src);
      const mine=fixtureClaimId(m.home,m.away);
      const clash=conflictClash(claims,key,mine,
        {live:m.status==='live',startTs:m.startTs||0,sport:m.sport||''},
        src,m.home,m.away,m.sport);
      return clash ? {...src,_conflict:true}:src; });
    // Live first so the Worker S1 probe budget lands on live
    // cards (§5); final order restored by startTs sort below.
    const orderedMatches = [...matches].sort((a, b) =>
      ((b.status === "live") - (a.status === "live")) ||
      (a.startTs || Infinity) - (b.startTs || Infinity));
    const outMatches = (await mapLimit(orderedMatches, 12, async (m) => {
        for (const chSrc of motorsportChannelSources(m._ms)) {
          if (!m.sources.some((x) => x.kind === chSrc.kind && x.ref === chSrc.ref)) {
            m.sources.push(chSrc);
            m._rank.push(rankKey(chSrc));
            m._ids.push({h:m.home,a:m.away,sp:m.sport||''});
          }
        }
        const order = m.sources
          .map((s, i) => ({ s:{...s,_eh:m._ids[i].h,_ea:m._ids[i].a,_esport:m._ids[i].sp,_eleague:m._ids[i].lg||'',_cardLeague:m.league||''}, r: m._rank[i] }))
          .sort((a, b) => a.r - b.r)
          .map((x) => x.s);
        // Dead hosts are dropped BEFORE hideAdServer: if the
        // only direct source was dead, DaddyLive must be kept
        // (it is the only stream left), not hidden.
        let sources = candidateSources(order, deadHosts);
        m.status = await resolveMatchStatus(
          m.status, m.startTs, sources, m.home, m.away, m.league, m.sport);
        sources = await finalizeSources(
          sources, m.home, m.away, m.sport, m.status, true);
        // List start = median of leg starts, dated legs first
        // (was first non-null leg = collector order).
        const med = medianStart(m._starts);
        if (med) m.startTs = med;
        delete m._rank; delete m._ids; delete m._starts; delete m._tags;
        delete m._nh;
        delete m._na;
        delete m._ms;
        delete m._sk;
        return decorateMatch({ ...m, sources });
      }))
      .filter((m) => m.sources.length > 0 && m.status !== "finished")
      // Null start sorts LAST (was (startTs||0) = first, no
      // countdown possible); API keeps startTs order + bigScore.
      .sort((a, b) => (a.startTs || Infinity) - (b.startTs || Infinity));
    _ph.mergeVerify = Date.now() - _t0;
    out = { matches: dedupeMatchList(outMatches), fetchedAt: new Date().toISOString(), buildMs: _ph };
  } else {
    const qMs = motorsportInfo(home, away, "", "");
    const qSport = (qExtra && qExtra.sport) || "";
    const qLeague = (qExtra && qExtra.league) || "";
    const qStart = (qExtra && qExtra.startTs) || null;
    const hits = all.filter((e) => {
      if (sportsConflict(qSport, qLeague, e.sport, e.league)) return false;
      if (qStart && e.startTs && Math.abs(e.startTs - qStart) > 6 * 3600) return false;
      if (motorsportCompatible(qMs, motorsportInfo(e.home, e.away, e.league, e.sport))) return true;
      // Both teams must match as a PAIR (either orientation).
      // The old filter also accepted a candidate whose short
      // home name was merely a substring of the query home
      // (titleHasTeam(eh, e.home)) — "Sydney" alone matched
      // "Sydney Kings" — letting wrong-match sources through
      // when the other side happened to share a word.
      return (
        (namesMatch(e.home, home) && namesMatch(e.away, away)) ||
        (namesMatch(e.home, away) && namesMatch(e.away, home))
      );
    });
    // Placeholder league-event entries ("ILT T20 vs ILT T20",
    // home === away) can never pair-match a real fixture. They
    // count ONLY when the caller proves league + start (the
    // exact-list Watch handoff does) and exactly one such entry
    // fits — a guessed channel is the wrong-match bug.
    if (!hits.length && qLeague && qStart) {
      const leagueWords = coreWords(qLeague).filter((w) => w.length > 1);
      const ph = all.filter((e) => {
        if (norm(e.home) !== norm(e.away)) return false;
        if (!e.startTs || Math.abs(e.startTs - qStart) > 45 * 60) return false;
        if (sportsConflict(qSport, qLeague, e.sport, e.league)) return false;
        const ew = coreWords(e.league || e.home).filter((w) => !/^20\d\d$/.test(w));
        if (ew.length < 2) return false;
        if (ew.every((w) => leagueWords.some((v) => wordMatch(w, v)))) return true;
        // Abbreviated league ("ILT20" for International League
        // T20): initials of the spelled-out words + any numeric
        // format word, as one token, is the same proof.
        const acronym = ew.map((w) => (/\d/.test(w) ? w : w[0])).join("");
        return leagueWords.includes(acronym);
      });
      // Duplicate placeholder rows for one event (ILT20 / ILT T20,
      // starts 26s apart) are one fit, not ambiguity.
      const phKeys = new Set(ph.map((e) =>
        coreWords(e.league || e.home).filter((w) => !/^20\d\d$/.test(w)).join(" ")));
      if (phKeys.size === 1) hits.push(...ph);
    }
    const qChs = motorsportChannelSources(
      qMs && !qMs.series && hits.length
        ? motorsportInfo(hits[0].home, hits[0].away, hits[0].league, hits[0].sport) || qMs
        : qMs
    );
    for (const qCh of qChs) {
      if (!hits.some((e) => e.src.kind === qCh.kind && e.src.ref === qCh.ref)) {
        hits.push({ src: qCh, startTs: null, status: "" });
      }
    }
    // Single/player path: same overlapping-channel conflict as
    // list (was missing — list pruned wrong channel, player
    // re-added it as Server 1). Claims from ALL entries.
    const _claims=new Map();
    for(const e of all){const key=conflictKey(e.src);
      if(!key)continue;if(!_claims.has(key))_claims.set(key,[]);
      _claims.get(key).push({id:fixtureClaimId(e.home,e.away),startTs:e.startTs||0,live:e.status==='live',sport:e.sport||''});}
    for(const e of hits){const key=conflictKey(e.src);
      const mine=fixtureClaimId(e.home||home,e.away||away);
      if(conflictClash(_claims,key,mine,
          {live:e.status==='live',startTs:e.startTs||0,sport:e.sport||''},
          e.src,home,away,e.sport))
        e.src={...e.src,_conflict:true};}
    const ordered = hits
      .map((e) => ({ src: {...e.src,_eh:e.home||home,_ea:e.away||away,_esport:e.sport||'',_eleague:e.league||'',_cardLeague:qLeague||e.league||''}, r: rankKey(e.src) }))
      .sort((a, b) => a.r - b.r)
      .map((x) => x.src);
    const startTsList = hits
      .map((e) => e.startTs)
      .filter((t) => typeof t === "number" && t > 0);
    const medianHitStart = medianStart(
      hits.map((e) => ({ ts: e.startTs, tag: e._tag })));
    const candSources = candidateSources(ordered, deadHosts);
    // Kickoff: caller-supplied start (list handoff) wins; else
    // median of collector starts. Math.min let one leg's 1h-early
    // start (27 Dec Virtus: single 14:00Z vs list 15:00Z) flip a
    // live match to finished with 0 sources in the player.
    const singleStartTs = qStart || medianHitStart;
    const singleLeague = decodeEntities(
      [...hits].filter((e) => e.league)
        .sort((a, b) => taxonomyScore(b.league, b.sport) - taxonomyScore(a.league, a.sport))
        .map((e) => e.league)[0] || qLeague || "");
    const singleSport = normalizeSportLabel(decodeEntities((hits.find((e) => e.sport) || {}).sport || ""), singleLeague);
    const singleStatus = await resolveMatchStatus(
      hits.some((e) => e.status === "live") ? "live"
        : hits.some((e) => e.status === "upcoming") ? "upcoming" : "",
      singleStartTs, candSources, home, away,
      qLeague || singleLeague, qSport || singleSport);
    const singleSources = await finalizeSources(
      candSources, home, away, qSport || singleSport, singleStatus, false);
    const singleLogos = {};
    for (const e of hits) fillLogos(singleLogos, e,
      namesMatch(home, e.away) && namesMatch(away, e.home) &&
      !(namesMatch(home, e.home) && namesMatch(away, e.away)));
    const singleScore = {};
    for (const e of hits) fillScore(singleScore, e,
      namesMatch(home, e.away) && namesMatch(away, e.home) &&
      !(namesMatch(home, e.home) && namesMatch(away, e.away)));
    out = decorateMatch({
      home,
      away,
      league: singleLeague,
      sport: singleSport,
      ...singleLogos,
      ...singleScore,
      _popular: Math.max(0, ...hits.map((e) => e._popular || 0)) || undefined,
      sources: singleSources,
      startTs: singleStartTs,
      status: singleStatus,
      fetchedAt: new Date().toISOString(),
    });
  }
  // Clean payload only — the handler caches it as the snapshot;
  // debug detail travels beside it, never inside the snapshot.
  _ph.total = Date.now() - _t0; if (out && !out.buildMs) out.buildMs = _ph;
  if (out) {
    // §2 dataAt = oldest contributing leg data time (stale
    // leg memo ts), else build start; fetchedAt = finish.
    const legAts = results.map((r) => r.dataAt)
      .filter((t) => typeof t === "number" && t > 0);
    const dataAtMs = Math.min(_t0, ...(legAts.length ? legAts : [_t0]));
    out.dataAt = new Date(dataAtMs).toISOString();
    out.fetchedAt = new Date().toISOString();
    out.degraded = !!(earlyExit ||
      results.some((r) => r.staleLeg && Date.now() - (r.dataAt || 0) > CACHE_TTL_MS));
  }
  return { out, dbg: { ...dbg, legMs: legMsNamed, deadHosts: [...deadHosts] } };
}
