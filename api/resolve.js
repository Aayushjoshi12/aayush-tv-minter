// resolve.js — server-side resolver for the Premium section of Aayush TV.
//
// Deploy as api/resolve.js next to api/stream.js (same Vercel-style
// serverless handler, same CORS-open pattern).
//
// WHY A SERVER IS NEEDED: the premium player's page only answers when
// the request carries Referer: https://bintv-sources.pages.dev/ —
// browsers forbid a page from setting that header itself, so the
// site cannot fetch the player page directly. This function runs on
// the server, sets the header freely, and returns just the signed
// stream URL as JSON, so the site can play it natively.
//
// CHAIN (proven 2026-11-11): the player page hides its player code
// as an encoded byte array; decoding it gives a script that fetches
// a ticket blob and XOR-decrypts it into a signed .m3u8 URL. The
// signed URL expires after ~2 hours, so the site calls this on every
// tap (and caches the answer for 30 minutes) instead of hard-coding
// a link.
//
// FAILOVER (added 2026-11-11, per the user's "if 1 fail it should
// redirect to other"): BINTV's backend is down more often than not,
// so the resolver no longer returns a single link. It returns an
// ordered list of sources, and the site tries them in order until
// one plays:
//   1. BINTV native — the signed .m3u8, but only if its manifest
//      actually loads (a dead signed link is skipped, not returned).
//   1b. Direct native streams (beIN USA, ESPN LatAm — DIRECT
//      below): real .m3u8 feeds that play natively in the site's
//      own player and start fastest. Checked the same way.
//   2. Backup embeds — player pages from other hosts, found by
//      reverse-engineering DaddyLive's public player JSONs
//      (daddylive.mov/player/playerN.json, 11 Nov 2026). Sites with
//      a public API (DaddyLive /api/events, DamiTV /api/streams) are
//      used through that API; sites without one were reverse-
//      engineered the same way BINTV was, and their per-channel
//      player URLs are listed in BACKUPS below.
//   FASTEST FIRST (added 2026-11-11, per the user's "the source
//   which loads faster should load first"): every check runs at the
//   same time instead of one after another, each backup's answer
//   time is measured, and the working embeds are ordered fastest
//   first — so the site tries the quickest source first and the
//   total wait is the slowest single check, not the sum of them.
//   A backup whose page does not answer is still returned last,
//   marked ok:false, so the site can offer it through its
//   "Try next source" button instead of hiding it.
//   3. The BINTV watch page, appended by the site itself as the
//      last resort (same as before).
// None of the backup hosts sends X-Frame-Options, and matchora
// sends `frame-ancestors *`, so their player pages can be embedded
// in the site's iframe (verified 11 Nov 2026; matchora moved
// .to -> .st with the same embed ids, re-verified 6 Dec 2026
// after matchora.to went NXDOMAIN).
//
// ENDPOINT: GET /api/resolve?ch=<key>
//   -> 200 {"url", "expires", "kind", "source", "sources": [
//        {"kind": "hls"|"embed", "source": "...", "url": "...",
//         "expires": <epoch|null>, "ok": true|false}, ... ]}
//      "url"/"kind"/"source" describe sources[0] (kept so older
//      site versions keep working). "sources" is ordered best-first.
//   -> 400 on unknown key. It (almost) never 502s now: even when
//      every upstream fails, the watch-page fallback is appended
//      by the site, and the embed list here is empty rather than
//      an error.
//
// SAFETY: only fetches public, unauthenticated pages (player page,
// ticket blob, manifests, backup player pages). No secrets, no
// shell, no storage. Returned URLs are time-limited and only ever
// sent to the user's own browser, which plays them directly.

// Legacy player host (dead 22 Dec 2026). Kept only as the last
// native candidate behind runtime discovery (see nativeLeg);
// its circuit breaker stops it costing time while dead.
const PLAYER_BASE = "https://ehgembxe.cfd/bintv/";
const PLAYER_REFERER = "https://bintv-sources.pages.dev/";
const BACKUP_REFERER = "https://daddylive.mov/";

// key -> player path, from the public channel feed (2026-11-11).
const CHANNELS = {
  "arena-sport-1-bih": "pmk4006b-7099",
  "bein-max-4-francais": "g8f0wpqc-2696",
  "bein-max-5-francais": "kckkoedv-2594",
  "bein-max-6-francais": "wqjlbwll-2258",
  "bein-max-7-francais": "np4biwf3-3097",
  "bein-sports": "u36ftfcy-7101",
  "bein-sports-francais-1": "gbw09ann-983",
  "bein-sports-francais-2": "ahl77cgo-3597",
  "bein-sports-francais-3": "fcxpeb2i-9275",
  "bein-mena-1": "gh9m7u89-8471",
  "bein-sports-mena-2": "klk0j7p2-3347",
  "bein-sports-mena-3": "ketbclv0-4795",
  "bein-sports-mena-4": "pxx4l615-6526",
  "bein-sports-mena-5": "59b89cub-6825",
  "bein-sports-mena-6": "5u81h0on-8286",
  "bein-sports-mena-7": "mmww1kss-3568",
  "bein-sports-mena-8": "80ynbnuv-5382",
  "bein-sports-mena-9": "ltcqnszh-6218",
  "canal-sport-2-pl": "vz0b8dai-3533",
  "canal-sport-3-pl": "f9q2whgc-7787",
  "canal-sport-4-pl": "rcbsp9o1-5913",
  "canal-sport-5-pl": "ayehdrp1-4306",
  "canal-sport-6-pl": "qrmke5x4-2028",
  "canal-sport-pl": "jr4cynbo-9272",
  "cbs-sports-network": "9c2jwr40-3407",
  "dazn-1-germany": "3dk8rxui-6212",
  "dazn-1-italia": "gmoqoz7b-4945",
  "dazn-1-portugal": "3zhczzbl-9086",
  "dazn-1-es": "sq26inyf-2660",
  "dazn-1-usa": "jyqzet0b-2901",
  "dazn-2-germany": "tnifspj6-852",
  "dazn-2-spain": "0o3vlabk-4088",
  "dazn-f1": "5rvazszz-6983",
  "dazn-laliga": "fw2jrum9-448",
  "eleven-sports-1": "gg28wwh4-6849",
  "eleven-sports-2": "pw0y0gzx-7614",
  "eleven-sports-3": "ytjrtde4-6087",
  "eleven-sports-4": "boc7cv4y-6161",
  "espn": "o9bl8cai-7223",
  "espn-deportes": "6trsant7-1421",
  "espn2": "33jhpzfr-936",
  "espnews": "mftslez4-3364",
  "espnu": "wqbwjjhf-9771",
  "fox-deportes": "8p0wjr6t-3317",
  "fox-sports-1": "f4ijr4sl-187",
  "fox-sports-2": "p5562bwm-3285",
  "fox-sports-501": "imifneoj-1417",
  "fox-sports-502": "caxq9d5g-1854",
  "fox-sports-503": "t1ilns5i-746",
  "fox-sports-504": "m5ys2t2z-7410",
  "fox-sports-505": "p0jkpm12-1140",
  "fox-sports-506": "9hg9rzzh-2937",
  "fox-sports-507": "s1npqmod-9335",
  "go3-sport-1": "2tsl2cbn-6969",
  "go3-sport-2": "gu0zawp0-8172",
  "go3-sport-3": "gu0zawp0-5456",
  "golf-channel": "p8wos5q1-1333",
  "hub-sports-1-singapore": "2670rnlp-2693",
  "hub-sports-2-singapore": "uxjju28j-2977",
  "hub-sports-3-singapore": "91ieccpw-3489",
  "hub-sports-4-singapore": "pgb1kdmf-8296",
  "hub-sports-5-singapore": "tfrrx715-8124",
  "mlb-network": "kbrqp0d5-1689",
  "motogp-channel": "sv7a4sfc-9210",
  "movistar-deportes": "gzli3jta-570",
  "movistar-deportes-2": "1gv2rhxc-4292",
  "movistar-deportes-3": "wtnngz3p-4867",
  "movistar-laliga": "vowrwhdn-2491",
  "movistar-plus": "b6a3cjbx-9022",
  "nba-tv": "8tl2ksef-2775",
  "nbc-sports-bay-area": "soipf80d-8441",
  "nbc-sports-philadelphia": "03uxmg2p-8674",
  "nfl-network": "a40czx8e-4022",
  "nhl-network": "kelcwql2-1938",
  "polsat-sport-1": "pi5dqsjd-8964",
  "polsat-sport-2": "njs5pc6k-5347",
  "polsat-sport-3": "r1ehwgde-9139",
  "polsat-sport-fight": "mkr6nvqt-4662",
  "premier-sports-1-ie": "nf1skh2l-1926",
  "premier-sports-2-ie": "c8prf9yh-2498",
  "sky-sport-1-nz": "8num3afh-8204",
  "sky-sport-2-nz": "sl9un97j-4474",
  "sky-sport-24": "1k3ckb2m-8796",
  "sky-sport-3-nz": "ldfbs8gf-7885",
  "sky-sport-4-nz": "h0ryosf9-1736",
  "sky-sport-5-nz": "32f9u4no-5828",
  "sky-sport-6-nz": "wghuk9nx-1967",
  "sky-sport-7-nz": "dohvga1l-2284",
  "sky-sport-8-nz": "asxdfczr-9050",
  "sky-sport-9-nz": "kb1ngcei-9972",
  "sky-sport-arena-it": "akfl7ls6-2231",
  "sky-sport-bundesliga": "bsudwrf4-653",
  "sky-sport-calcio-it": "gib0w25z-357",
  "sky-sport-f1-italia": "t5mpn192-927",
  "sky-sport-max-it": "jfgks9vt-7958",
  "sky-sport-motogp-it": "z1b9nwhr-4813",
  "sky-sport-select-nz": "b6ca3188-8449",
  "sky-sport-tennis-it": "mssnlmj6-4172",
  "sky-sport-uno": "pqd6qx47-4522",
  "sky-sports": "jwrj2d6p-8874",
  "sky-sports-action": "3ym6q5iy-878",
  "sky-sports-cricket": "qfx4038p-95",
  "sky-sports-f1": "f596f98r-6977",
  "sky-sports-football": "a80q8j3i-2187",
  "sky-sports-golf": "0bydvmgs-4755",
  "sky-main-event": "n58ajgfx-472",
  "sky-sports-mix": "kt8jus5e-7693",
  "sky-sports-news": "sawtuw4t-1803",
  "sky-pl": "kzd3hrqz-4314",
  "sky-sports-racing": "2jlx4p7r-552",
  "sky-sports-tennis": "kkbb5x8i-1991",
  "sony-sports-network": "toarnao3-525",
  "sony-sports-network-2": "umicawgj-6598",
  "sony-sports-network-3": "iit0e7qs-6560",
  "sony-sports-network-4": "dxclfs9n-2151",
  "sony-sports-network-5": "oay9sxar-3985",
  "sport-tv1": "oqq5c86g-7521",
  "sport-tv2": "6dw9r22a-7192",
  "sport-tv3": "dbo09jwh-5404",
  "sport-tv4": "t218wwwk-3361",
  "sport-tv5": "twg31g84-6394",
  "sportdigital-fussball": "9bn5lr9r-5959",
  "tennis-channel": "80nrh660-13",
  "tnt-1": "e0lyrkhr-1002",
  "tnt-sports-2": "it7aytqh-1540",
  "tnt-sports-3": "bjarzxf9-1713",
  "tnt-sports-4": "3u2rfhmp-8468",
  "tsn1": "ieodbgj5-4982",
  "tudn": "q2u5urq3-3910",
  "tyc-sports-internacional": "gq4ysifk-1154",
  "ufc-fight-pass-24-7": "c2g6ggzm-2981",
  "unite8-sports-1-zee-caf": "tnxwmkhb-3003",
  "willow-cricket": "spd8gpoh-6586",
  "willow-cricket-2": "14quawd5-8819",
};

// Backup player pages, in the order the site should try them.
// Sources (all verified live 11 Nov 2026):
//  - 104game / cdnlivetv / matchora / tvnow247 / streamtp: per-channel
//    player URLs taken from DaddyLive's public player JSONs
//    (player6.json = 104game, player5.json = cdnlivetv,
//    player19.json = matchora, player10.json = tvnow247,
//    player2.json = streamtp). player14.json is BINTV itself.
//  - DaddyLive watch pages: /live/stream=<Channel-Name>&source=...
//  - CricHD: per-channel watch pages.
// Most backups are embeds: the site shows them in its iframe
// player. DAZN LaLiga and DAZN 1 Spain have no backup anywhere
// else — their only fallbacks are the embeds below.
const BACKUPS = {
  "dazn-laliga": [
    { kind: "embed", source: "104game", url: "https://104game.click/player/1/51" },
    { kind: "embed", source: "Matchora", url: "https://matchora.st/embed/channel/2139024" },
    { kind: "embed", source: "104game", url: "https://104game.click/player/1/52" },
  ],
  "movistar-laliga": [
    { kind: "embed", source: "104game", url: "https://104game.click/player/1/49" },
    { kind: "embed", source: "104game", url: "https://104game.click/player/1/50" },
    { kind: "embed", source: "CDNLiveTV", url: "https://cdnlivetv.tv/api/v1/channels/player/?name=LaLiga%20TV%20FHD%20UK&code=&user=cdnlivetv&plan=free" },
  ],
  "sky-pl": [
    { kind: "embed", source: "CDNLiveTV", url: "https://cdnlivetv.tv/api/v1/channels/player/?name=Sky%20Sports%20Premier%20League%20FHD%20UK&code=&user=cdnlivetv&plan=free" },
    { kind: "embed", source: "DaddyLive", url: "https://daddylive.mov/live/stream=Sky-Sports-Premier-League&source=list19-8r" },
    { kind: "embed", source: "CricHD", url: "https://crichd.cm/sky-sports-premier-league-live-stream-play3" },
  ],
  "sky-main-event": [
    { kind: "embed", source: "CDNLiveTV", url: "https://cdnlivetv.tv/api/v1/channels/player/?name=Sky%20Sports%20Main%20Event%20FHD%20UK&code=&user=cdnlivetv&plan=free" },
  ],
  "tnt-1": [
    { kind: "embed", source: "CDNLiveTV", url: "https://cdnlivetv.tv/api/v1/channels/player/?name=TNT%20Sports%201%20FHD%20UK&code=&user=cdnlivetv&plan=free" },
  ],
  "bein-mena-1": [
    { kind: "embed", source: "104game", url: "https://104game.click/player/1/1" },
    { kind: "embed", source: "Matchora", url: "https://matchora.st/embed/channel/49226" },
  ],
  "espn": [
    { kind: "embed", source: "StreamTP", url: "https://streamtp-golden1.click/global1.php?stream=espn" },
    { kind: "embed", source: "TVNow247", url: "https://tvnow247.top/embed/44/" },
  ],
  "dazn-1-es": [
    { kind: "embed", source: "104game", url: "https://104game.click/player/1/56" },
    { kind: "embed", source: "Matchora", url: "https://matchora.st/embed/channel/2139027" },
  ],
  "bein-sports": [
    // Both embeds demoted to last 6 Dec 2026 (evening tap-test):
    // CDNLiveTV player loads but its stream errors, Matchora
    // loads but stays busy/dead, and both unsandboxed embeds
    // opened ad tabs (Google/1xBet/BC.Game) on overlay click.
    // The working source is the direct beIN USA native HLS in
    // DIRECT below (manifest 200 + CORS *, probed 6 Dec 2026
    // 23:40 NPT) — native first, no embed, no ads.
    { kind: "embed", source: "CDNLiveTV", url: "https://cdnlivetv.tv/api/v1/channels/player/?name=beIN%20Sports%20HD%20US&code=&user=cdnlivetv&plan=free", last: true },
    { kind: "embed", source: "Matchora", url: "https://matchora.st/embed/channel/1836244", last: true },
  ],
  "canal-sport-2-pl": [
    { kind: "embed", source: "CDNLiveTV", url: "https://cdnlivetv.tv/api/v1/channels/player/?name=Canal%2B%20Sport%202%20FHD%20PL&code=&user=cdnlivetv&plan=free" },
  ],
  "canal-sport-3-pl": [
    { kind: "embed", source: "CDNLiveTV", url: "https://cdnlivetv.tv/api/v1/channels/player/?name=Canal%2B%20Sport%203%20FHD%20PL&code=&user=cdnlivetv&plan=free" },
  ],
  "canal-sport-4-pl": [
    { kind: "embed", source: "CDNLiveTV", url: "https://cdnlivetv.tv/api/v1/channels/player/?name=Canal%2B%20Sport%204%20FHD%20PL&code=&user=cdnlivetv&plan=free" },
  ],
  "canal-sport-5-pl": [
    { kind: "embed", source: "CDNLiveTV", url: "https://cdnlivetv.tv/api/v1/channels/player/?name=Canal%2B%20Sport%205%20FHD%20PL&code=&user=cdnlivetv&plan=free" },
  ],
  "canal-sport-pl": [
    { kind: "embed", source: "CDNLiveTV", url: "https://cdnlivetv.tv/api/v1/channels/player/?name=Canal%2B%20Sport%20FHD%20PL&code=&user=cdnlivetv&plan=free" },
  ],
  "dazn-f1": [
    { kind: "embed", source: "Matchora", url: "https://matchora.st/embed/channel/2139025" },
    { kind: "embed", source: "CDNLiveTV", url: "https://cdnlivetv.tv/api/v1/channels/player/?name=DAZN%20F1%20FHD&code=&user=cdnlivetv&plan=free" },
  ],
  "espn-deportes": [
    { kind: "embed", source: "104game", url: "https://104game.click/player/1/71" },
    { kind: "embed", source: "Matchora", url: "https://matchora.st/embed/channel/1921358" },
    { kind: "embed", source: "TVNow247", url: "https://tvnow247.top/embed/375/" },
  ],
  "espn2": [
    { kind: "embed", source: "104game", url: "https://104game.click/player/1/88" },
    { kind: "embed", source: "Matchora", url: "https://matchora.st/embed/channel/1356493" },
    { kind: "embed", source: "StreamTP", url: "https://streamtp-golden1.click/global1.php?stream=espn2" },
  ],
  "espnews": [
    { kind: "embed", source: "Matchora", url: "https://matchora.st/embed/channel/45578" },
  ],
  "espnu": [
    { kind: "embed", source: "Matchora", url: "https://matchora.st/embed/channel/90958" },
  ],
  "fox-deportes": [
    { kind: "embed", source: "104game", url: "https://104game.click/player/1/70" },
    { kind: "embed", source: "Matchora", url: "https://matchora.st/embed/channel/90292" },
    { kind: "embed", source: "TVNow247", url: "https://tvnow247.top/embed/643/" },
  ],
  "fox-sports-1": [
    { kind: "embed", source: "Matchora", url: "https://matchora.st/embed/channel/1520176" },
    { kind: "embed", source: "StreamTP", url: "https://streamtp-golden1.click/global1.php?stream=fox1ar" },
  ],
  "fox-sports-2": [
    { kind: "embed", source: "Matchora", url: "https://matchora.st/embed/channel/1520171" },
    { kind: "embed", source: "StreamTP", url: "https://streamtp-golden1.click/global1.php?stream=fox2ar" },
  ],
  "fox-sports-507": [
    { kind: "embed", source: "Matchora", url: "https://matchora.st/embed/channel/646965" },
  ],
  "go3-sport-1": [
    { kind: "embed", source: "Matchora", url: "https://matchora.st/embed/channel/1917657" },
  ],
  "go3-sport-2": [
    { kind: "embed", source: "Matchora", url: "https://matchora.st/embed/channel/1917656" },
  ],
  "go3-sport-3": [
    { kind: "embed", source: "Matchora", url: "https://matchora.st/embed/channel/1917655" },
  ],
  "golf-channel": [
    { kind: "embed", source: "Matchora", url: "https://matchora.st/embed/channel/2151721" },
  ],
  "mlb-network": [
    { kind: "embed", source: "Matchora", url: "https://matchora.st/embed/channel/2138998" },
  ],
  "movistar-deportes": [
    { kind: "embed", source: "Matchora", url: "https://matchora.st/embed/channel/25355" },
  ],
  "movistar-deportes-2": [
    { kind: "embed", source: "CDNLiveTV", url: "https://cdnlivetv.tv/api/v1/channels/player/?name=Movistar%20Deportes%202%20FHD&code=&user=cdnlivetv&plan=free" },
  ],
  "nba-tv": [
    { kind: "embed", source: "Matchora", url: "https://matchora.st/embed/channel/1920053" },
  ],
  "nfl-network": [
    { kind: "embed", source: "Matchora", url: "https://matchora.st/embed/channel/2139001" },
  ],
  "nhl-network": [
    { kind: "embed", source: "Matchora", url: "https://matchora.st/embed/channel/2151620" },
    { kind: "embed", source: "TVNow247", url: "https://tvnow247.top/embed/663/" },
  ],
  "sky-sport-1-nz": [
    { kind: "embed", source: "CDNLiveTV", url: "https://cdnlivetv.tv/api/v1/channels/player/?name=Sky%20Sport%201%20NZ&code=&user=cdnlivetv&plan=free" },
    { kind: "embed", source: "TVNow247", url: "https://tvnow247.top/embed/588/" },
  ],
  "sky-sport-2-nz": [
    { kind: "embed", source: "CDNLiveTV", url: "https://cdnlivetv.tv/api/v1/channels/player/?name=Sky%20Sport%202%20NZ&code=&user=cdnlivetv&plan=free" },
    { kind: "embed", source: "TVNow247", url: "https://tvnow247.top/embed/589/" },
  ],
  "sky-sport-24": [
    { kind: "embed", source: "Matchora", url: "https://matchora.st/embed/channel/692437" },
  ],
  "sky-sport-3-nz": [
    { kind: "embed", source: "CDNLiveTV", url: "https://cdnlivetv.tv/api/v1/channels/player/?name=Sky%20Sport%203%20NZ&code=&user=cdnlivetv&plan=free" },
  ],
  "sky-sport-4-nz": [
    { kind: "embed", source: "CDNLiveTV", url: "https://cdnlivetv.tv/api/v1/channels/player/?name=Sky%20Sport%204%20NZ&code=&user=cdnlivetv&plan=free" },
  ],
  "sky-sport-5-nz": [
    { kind: "embed", source: "CDNLiveTV", url: "https://cdnlivetv.tv/api/v1/channels/player/?name=Sky%20Sport%205%20NZ&code=&user=cdnlivetv&plan=free" },
  ],
  "sky-sport-6-nz": [
    { kind: "embed", source: "CDNLiveTV", url: "https://cdnlivetv.tv/api/v1/channels/player/?name=Sky%20Sport%206%20NZ&code=&user=cdnlivetv&plan=free" },
  ],
  "sky-sport-7-nz": [
    { kind: "embed", source: "CDNLiveTV", url: "https://cdnlivetv.tv/api/v1/channels/player/?name=Sky%20Sport%207%20NZ&code=&user=cdnlivetv&plan=free" },
    { kind: "embed", source: "TVNow247", url: "https://tvnow247.top/embed/594/" },
  ],
  "sky-sport-8-nz": [
    { kind: "embed", source: "CDNLiveTV", url: "https://cdnlivetv.tv/api/v1/channels/player/?name=Sky%20Sport%208%20NZ&code=&user=cdnlivetv&plan=free" },
  ],
  "sky-sport-9-nz": [
    { kind: "embed", source: "CDNLiveTV", url: "https://cdnlivetv.tv/api/v1/channels/player/?name=Sky%20Sport%209%20NZ&code=&user=cdnlivetv&plan=free" },
    { kind: "embed", source: "TVNow247", url: "https://tvnow247.top/embed/596/" },
  ],
  "sky-sport-bundesliga": [
    { kind: "embed", source: "Matchora", url: "https://matchora.st/embed/channel/1917532" },
  ],
  "sky-sport-select-nz": [
    { kind: "embed", source: "CDNLiveTV", url: "https://cdnlivetv.tv/api/v1/channels/player/?name=Sky%20Sport%20Select%20NZ&code=&user=cdnlivetv&plan=free" },
  ],
  "sky-sport-uno": [
    { kind: "embed", source: "Matchora", url: "https://matchora.st/embed/channel/692391" },
  ],
  "sky-sports": [
    { kind: "embed", source: "Matchora", url: "https://matchora.st/embed/channel/79481" },
    { kind: "embed", source: "TVNow247", url: "https://tvnow247.top/embed/36/" },
  ],
  "sky-sports-action": [
    { kind: "embed", source: "Matchora", url: "https://matchora.st/embed/channel/1917635" },
  ],
  "sky-sports-cricket": [
    { kind: "embed", source: "Matchora", url: "https://matchora.st/embed/channel/1917637" },
  ],
  "sky-sports-f1": [
    { kind: "embed", source: "Matchora", url: "https://matchora.st/embed/channel/1917634" },
  ],
  "sky-sports-football": [
    { kind: "embed", source: "Matchora", url: "https://matchora.st/embed/channel/1917622" },
  ],
  "sky-sports-golf": [
    { kind: "embed", source: "Matchora", url: "https://matchora.st/embed/channel/1917633" },
  ],
  "sky-sports-mix": [
    { kind: "embed", source: "Matchora", url: "https://matchora.st/embed/channel/1917632" },
  ],
  "sky-sports-news": [
    { kind: "embed", source: "Matchora", url: "https://matchora.st/embed/channel/1917638" },
  ],
  "sky-sports-racing": [
    { kind: "embed", source: "Matchora", url: "https://matchora.st/embed/channel/1917629" },
  ],
  "sky-sports-tennis": [
    { kind: "embed", source: "Matchora", url: "https://matchora.st/embed/channel/1917628" },
  ],
  "sportdigital-fussball": [
    { kind: "embed", source: "Matchora", url: "https://matchora.st/embed/channel/1697000" },
  ],
  "tennis-channel": [
    { kind: "embed", source: "Matchora", url: "https://matchora.st/embed/channel/811667" },
    { kind: "embed", source: "TVNow247", url: "https://tvnow247.top/embed/40/" },
  ],
  "tnt-sports-2": [
    { kind: "embed", source: "Matchora", url: "https://matchora.st/embed/channel/1047261" },
  ],
  "tnt-sports-3": [
    { kind: "embed", source: "Matchora", url: "https://matchora.st/embed/channel/1047262" },
  ],
  "tnt-sports-4": [
    { kind: "embed", source: "Matchora", url: "https://matchora.st/embed/channel/1047263" },
  ],
  "tsn1": [
    { kind: "embed", source: "Matchora", url: "https://matchora.st/embed/channel/904216" },
    { kind: "embed", source: "TVNow247", url: "https://tvnow247.top/embed/111/" },
  ],
  "tyc-sports-internacional": [
    { kind: "embed", source: "StreamTP", url: "https://streamtp-golden1.click/global1.php?stream=tycinternacional" },
  ],
  "willow-cricket": [
    { kind: "embed", source: "Matchora", url: "https://matchora.st/embed/channel/45463" },
    { kind: "embed", source: "TVNow247", url: "https://tvnow247.top/embed/346/" },
  ],
  // Eurosport (6 Dec 2026 late tap-test): Matchora alone was
  // "busy" (capacity, no picture) and its ad overlay opened a
  // tab on the play click. CDNLiveTV FHD UK pages probed 200
  // the same night (bogus names 404 there, so the channels
  // exist) — CDNLiveTV first, Matchora kept as backup; the
  // site auto-advances to the next source if the first embed
  // stays busy. No free native HLS found (aynaott/antik
  // patterns 404/timeout, probed 6 Dec 2026).
  "eurosport-1": [
    { kind: "embed", source: "CDNLiveTV", url: "https://cdnlivetv.tv/api/v1/channels/player/?name=Eurosport%201%20FHD%20UK&code=&user=cdnlivetv&plan=free", first: true },
    { kind: "embed", source: "Matchora", url: "https://matchora.st/embed/channel/1913128" },
  ],
  "eurosport-2": [
    { kind: "embed", source: "CDNLiveTV", url: "https://cdnlivetv.tv/api/v1/channels/player/?name=Eurosport%202%20FHD%20UK&code=&user=cdnlivetv&plan=free", first: true },
    { kind: "embed", source: "Matchora", url: "https://matchora.st/embed/channel/1913126" },
  ],
  "espn-3": [
    { kind: "embed", source: "Matchora", url: "https://matchora.st/embed/channel/890657" },
    { kind: "embed", source: "StreamTP", url: "https://streamtp-golden1.click/global1.php?stream=espn3" },
  ],
  "dazn-2": [
    { kind: "embed", source: "Matchora", url: "https://matchora.st/embed/channel/317037" },
  ],
  "dazn-3": [
    { kind: "embed", source: "Matchora", url: "https://matchora.st/embed/channel/317038" },
  ],
  "dazn-4": [
    { kind: "embed", source: "Matchora", url: "https://matchora.st/embed/channel/317039" },
  ],
  "dazn-5": [
    { kind: "embed", source: "Matchora", url: "https://matchora.st/embed/channel/317040" },
  ],
  "dazn-combat": [
    { kind: "embed", source: "Matchora", url: "https://matchora.st/embed/channel/1917694" },
  ],
  "bein-sports-2": [
    { kind: "embed", source: "Matchora", url: "https://matchora.st/embed/channel/1660411" },
  ],
  "bein-sports-3": [
    { kind: "embed", source: "Matchora", url: "https://matchora.st/embed/channel/1660409" },
  ],
  "cbs-sports-golazo-network": [
    { kind: "embed", source: "TVNow247", url: "https://tvnow247.top/embed/308/" },
  ],
  "premier-sports-1": [
    { kind: "embed", source: "Matchora", url: "https://matchora.st/embed/channel/1032487" },
  ],
  "premier-sports-2": [
    { kind: "embed", source: "Matchora", url: "https://matchora.st/embed/channel/1032486" },
  ],
  "star-sports-1": [
    { kind: "embed", source: "Matchora", url: "https://matchora.st/embed/channel/282677" },
  ],
  "star-sports-2": [
    { kind: "embed", source: "Matchora", url: "https://matchora.st/embed/channel/282673" },
  ],
  "star-sports-select-1": [
    { kind: "embed", source: "Matchora", url: "https://matchora.st/embed/channel/282675" },
  ],
  "star-sports-select-2": [
    { kind: "embed", source: "Matchora", url: "https://matchora.st/embed/channel/282676" },
  ],
  "supersport-premier-league": [
    { kind: "embed", source: "Matchora", url: "https://matchora.st/embed/channel/833281" },
  ],
  "supersport-football": [
    { kind: "embed", source: "Matchora", url: "https://matchora.st/embed/channel/144417" },
  ],
  "tsn-2": [
    { kind: "embed", source: "Matchora", url: "https://matchora.st/embed/channel/177345" },
  ],
  "sportsnet-one": [
    { kind: "embed", source: "Matchora", url: "https://matchora.st/embed/channel/1920740" },
    { kind: "embed", source: "TVNow247", url: "https://tvnow247.top/embed/411/" },
  ],
  "sportsnet-360": [
    { kind: "embed", source: "Matchora", url: "https://matchora.st/embed/channel/1920742" },
  ],
  "tnt-sports-5": [
    { kind: "embed", source: "Matchora", url: "https://matchora.st/embed/channel/1004550" },
  ],

  "arena-sport-1-bih": [
    { kind: "embed", source: "Matchora", url: "https://matchora.st/embed/channel/2011095" },
  ],
  "bein-max-4-francais": [
    { kind: "embed", source: "CDNLiveTV", url: "https://cdnlivetv.tv/api/v1/channels/player/?name=beIN%20Sports%20Max%204%20HD%20FR&code=&user=cdnlivetv&plan=free" },
    { kind: "embed", source: "TVNow247", url: "https://tvnow247.top/embed/494/" },
  ],
  "bein-max-5-francais": [
    { kind: "embed", source: "CDNLiveTV", url: "https://cdnlivetv.tv/api/v1/channels/player/?name=beIN%20Sports%20Max%205%20HD%20FR&code=&user=cdnlivetv&plan=free" },
    { kind: "embed", source: "TVNow247", url: "https://tvnow247.top/embed/495/" },
  ],
  "bein-max-6-francais": [
    { kind: "embed", source: "CDNLiveTV", url: "https://cdnlivetv.tv/api/v1/channels/player/?name=beIN%20Sports%20Max%206%20HD%20FR&code=&user=cdnlivetv&plan=free" },
  ],
  "bein-max-7-francais": [
    { kind: "embed", source: "CDNLiveTV", url: "https://cdnlivetv.tv/api/v1/channels/player/?name=beIN%20Sports%20Max%207%20HD%20FR&code=&user=cdnlivetv&plan=free" },
  ],
  "bein-sports-francais-1": [
    { kind: "embed", source: "Matchora", url: "https://matchora.st/embed/channel/1660413" },
    { kind: "embed", source: "CDNLiveTV", url: "https://cdnlivetv.tv/api/v1/channels/player/?name=beIN%20SPORTS%201%20FR%20HD&code=&user=cdnlivetv&plan=free" },
    { kind: "embed", source: "TVNow247", url: "https://tvnow247.top/embed/116/" },
  ],
  "bein-sports-francais-2": [
    { kind: "embed", source: "Matchora", url: "https://matchora.st/embed/channel/1660411" },
    { kind: "embed", source: "CDNLiveTV", url: "https://cdnlivetv.tv/api/v1/channels/player/?name=beIN%20SPORTS%202%20FR%20HD&code=&user=cdnlivetv&plan=free" },
    { kind: "embed", source: "TVNow247", url: "https://tvnow247.top/embed/117/" },
  ],
  "bein-sports-francais-3": [
    { kind: "embed", source: "Matchora", url: "https://matchora.st/embed/channel/1660409" },
    { kind: "embed", source: "CDNLiveTV", url: "https://cdnlivetv.tv/api/v1/channels/player/?name=beIN%20Sports%203%20HD%20FR&code=&user=cdnlivetv&plan=free" },
    { kind: "embed", source: "TVNow247", url: "https://tvnow247.top/embed/118/" },
  ],
  "bein-sports-xtra": [
    { kind: "embed", source: "CDNLiveTV", url: "https://cdnlivetv.tv/api/v1/channels/player/?name=beIN%20Sports%20Xtra%20FHD%20US&code=&user=cdnlivetv&plan=free" },
  ],
  "canal-sport-6-pl": [
    { kind: "embed", source: "Matchora", url: "https://matchora.st/embed/channel/2011083" },
  ],
  "dazn-1-germany": [
    { kind: "embed", source: "104game", url: "https://104game.click/player/1/123" },
    { kind: "embed", source: "Matchora", url: "https://matchora.st/embed/channel/317036" },
    { kind: "embed", source: "CDNLiveTV", url: "https://cdnlivetv.tv/api/v1/channels/player/?name=DAZN%201%20FHD%20DE&code=&user=cdnlivetv&plan=free" },
  ],
  "dazn-1-italia": [
    { kind: "embed", source: "Matchora", url: "https://matchora.st/embed/channel/317036" },
  ],
  "dazn-1-portugal": [
    { kind: "embed", source: "Matchora", url: "https://matchora.st/embed/channel/317036" },
    { kind: "embed", source: "CDNLiveTV", url: "https://cdnlivetv.tv/api/v1/channels/player/?name=DAZN%201%20FHD%20PT&code=&user=cdnlivetv&plan=free" },
  ],
  "dazn-1-usa": [
    { kind: "embed", source: "Matchora", url: "https://matchora.st/embed/channel/317036" },
  ],
  "dazn-2-germany": [
    { kind: "embed", source: "104game", url: "https://104game.click/player/1/124" },
    { kind: "embed", source: "Matchora", url: "https://matchora.st/embed/channel/317037" },
    { kind: "embed", source: "CDNLiveTV", url: "https://cdnlivetv.tv/api/v1/channels/player/?name=DAZN%202%20FHD%20DE&code=&user=cdnlivetv&plan=free" },
  ],
  "dazn-2-spain": [
    { kind: "embed", source: "104game", url: "https://104game.click/player/1/57" },
    { kind: "embed", source: "Matchora", url: "https://matchora.st/embed/channel/317037" },
  ],
  "eleven-sports-1": [
    { kind: "embed", source: "CDNLiveTV", url: "https://cdnlivetv.tv/api/v1/channels/player/?name=Eleven%20Sports%201%20FHD%20PL&code=&user=cdnlivetv&plan=free" },
  ],
  "eleven-sports-2": [
    { kind: "embed", source: "CDNLiveTV", url: "https://cdnlivetv.tv/api/v1/channels/player/?name=Eleven%20Sports%202%20HD%20PL&code=&user=cdnlivetv&plan=free" },
  ],
  "eleven-sports-3": [
    { kind: "embed", source: "CDNLiveTV", url: "https://cdnlivetv.tv/api/v1/channels/player/?name=Eleven%20Sports%203%20FHD%20PL&code=&user=cdnlivetv&plan=free" },
  ],
  "eleven-sports-4": [
    { kind: "embed", source: "CDNLiveTV", url: "https://cdnlivetv.tv/api/v1/channels/player/?name=Eleven%20Sports%204%20FHD%20PL&code=&user=cdnlivetv&plan=free" },
  ],
  "fox-sports-501": [
    { kind: "embed", source: "CDNLiveTV", url: "https://cdnlivetv.tv/api/v1/channels/player/?name=Fox%20Sports%20501%20AU&code=&user=cdnlivetv&plan=free" },
  ],
  "fox-sports-502": [
    { kind: "embed", source: "CDNLiveTV", url: "https://cdnlivetv.tv/api/v1/channels/player/?name=Fox%20Sports%20502%20AU&code=&user=cdnlivetv&plan=free" },
  ],
  "fox-sports-503": [
    { kind: "embed", source: "CDNLiveTV", url: "https://cdnlivetv.tv/api/v1/channels/player/?name=FOX%20Sports%20503%20HD%20AU&code=&user=cdnlivetv&plan=free" },
  ],
  "fox-sports-505": [
    { kind: "embed", source: "CDNLiveTV", url: "https://cdnlivetv.tv/api/v1/channels/player/?name=FOX%20Sports%20505%20HD%20AU&code=&user=cdnlivetv&plan=free" },
  ],
  "fox-sports-506": [
    { kind: "embed", source: "CDNLiveTV", url: "https://cdnlivetv.tv/api/v1/channels/player/?name=FOX%20Sports%20506%20HD%20AU&code=&user=cdnlivetv&plan=free" },
  ],
  "hub-sports-1-singapore": [
    { kind: "embed", source: "Matchora", url: "https://matchora.st/embed/channel/2065811" },
  ],
  "hub-sports-2-singapore": [
    { kind: "embed", source: "Matchora", url: "https://matchora.st/embed/channel/2065810" },
  ],
  "hub-sports-3-singapore": [
    { kind: "embed", source: "Matchora", url: "https://matchora.st/embed/channel/2065809" },
  ],
  "hub-sports-4-singapore": [
    { kind: "embed", source: "Matchora", url: "https://matchora.st/embed/channel/2065808" },
  ],
  "hub-sports-5-singapore": [
    { kind: "embed", source: "Matchora", url: "https://matchora.st/embed/channel/2065807" },
  ],
  "polsat-sport-1": [
    { kind: "embed", source: "TVNow247", url: "https://tvnow247.top/embed/47/" },
  ],
  "polsat-sport-2": [
    { kind: "embed", source: "CDNLiveTV", url: "https://cdnlivetv.tv/api/v1/channels/player/?name=Polsat%20Sport%202%20FHD%20PL&code=&user=cdnlivetv&plan=free" },
  ],
  "polsat-sport-3": [
    { kind: "embed", source: "CDNLiveTV", url: "https://cdnlivetv.tv/api/v1/channels/player/?name=Polsat%20Sport%203%20FHD%20PL&code=&user=cdnlivetv&plan=free" },
    { kind: "embed", source: "TVNow247", url: "https://tvnow247.top/embed/129/" },
  ],
  "premier-sports-1-ie": [
    { kind: "embed", source: "Matchora", url: "https://matchora.st/embed/channel/1032487" },
  ],
  "premier-sports-2-ie": [
    { kind: "embed", source: "Matchora", url: "https://matchora.st/embed/channel/1032486" },
  ],
  "sky-sport-arena-it": [
    { kind: "embed", source: "Matchora", url: "https://matchora.st/embed/channel/692434" },
  ],
  "sky-sport-calcio-it": [
    { kind: "embed", source: "Matchora", url: "https://matchora.st/embed/channel/692415" },
  ],
  "sky-sport-f1-italia": [
    { kind: "embed", source: "Matchora", url: "https://matchora.st/embed/channel/692427" },
  ],
  "sky-sport-max-it": [
    { kind: "embed", source: "Matchora", url: "https://matchora.st/embed/channel/1917708" },
  ],
  "sky-sport-motogp-it": [
    { kind: "embed", source: "Matchora", url: "https://matchora.st/embed/channel/692421" },
  ],
  "sky-sport-tennis-it": [
    { kind: "embed", source: "Matchora", url: "https://matchora.st/embed/channel/692432" },
    { kind: "embed", source: "TVNow247", url: "https://tvnow247.top/embed/576/" },
  ],
  "sport-tv1": [
    { kind: "embed", source: "Matchora", url: "https://matchora.st/embed/channel/148671" },
    { kind: "embed", source: "CDNLiveTV", url: "https://cdnlivetv.tv/api/v1/channels/player/?name=Sport%20TV%201%20FHD%20PT&code=&user=cdnlivetv&plan=free" },
    { kind: "embed", source: "TVNow247", url: "https://tvnow247.top/embed/49/" },
  ],
  "sport-tv2": [
    { kind: "embed", source: "Matchora", url: "https://matchora.st/embed/channel/148670" },
    { kind: "embed", source: "CDNLiveTV", url: "https://cdnlivetv.tv/api/v1/channels/player/?name=Sport%20TV%202%20FHD%20PT&code=&user=cdnlivetv&plan=free" },
  ],
  "sport-tv3": [
    { kind: "embed", source: "Matchora", url: "https://matchora.st/embed/channel/148669" },
    { kind: "embed", source: "CDNLiveTV", url: "https://cdnlivetv.tv/api/v1/channels/player/?name=Sport%20TV%203%20HD%20PT&code=&user=cdnlivetv&plan=free" },
  ],
  "sport-tv4": [
    { kind: "embed", source: "Matchora", url: "https://matchora.st/embed/channel/148668" },
    { kind: "embed", source: "CDNLiveTV", url: "https://cdnlivetv.tv/api/v1/channels/player/?name=Sport%20TV%204%20HD%20PT&code=&user=cdnlivetv&plan=free" },
  ],
  "sport-tv5": [
    { kind: "embed", source: "Matchora", url: "https://matchora.st/embed/channel/148667" },
    { kind: "embed", source: "CDNLiveTV", url: "https://cdnlivetv.tv/api/v1/channels/player/?name=Sport%20TV%205%20HD%20PT&code=&user=cdnlivetv&plan=free" },
  ],
  "tudn": [
    { kind: "embed", source: "104game", url: "https://104game.click/player/1/68" },
    { kind: "embed", source: "CDNLiveTV", url: "https://cdnlivetv.tv/api/v1/channels/player/?name=TUDN%20UHD%20US&code=&user=cdnlivetv&plan=free" },
    { kind: "embed", source: "StreamTP", url: "https://streamtp-golden1.click/global1.php?stream=tudn_usa" },
  ],
  "willow-cricket-2": [
    { kind: "embed", source: "TVNow247", url: "https://tvnow247.top/embed/598/" },
  ],
  // Added 6 Dec 2026: channels that had no backup at all (native
  // upstream manifest 404s), from DaddyLive player5/10/19 JSONs
  // and CDNLiveTV name probes (bogus names 404 there, so a 200
  // means the channel exists). Every URL below answered 200.
  "bein-sports-mena-2": [
    { kind: "embed", source: "Matchora", url: "https://matchora.st/embed/channel/1660411" },
    { kind: "embed", source: "CDNLiveTV", url: "https://cdnlivetv.tv/api/v1/channels/player/?name=VIP%20beIN%20SPORTS%202%20FHD%20KSA&code=&user=cdnlivetv&plan=free" },
  ],
  "bein-sports-mena-3": [
    { kind: "embed", source: "Matchora", url: "https://matchora.st/embed/channel/1660409" },
    { kind: "embed", source: "CDNLiveTV", url: "https://cdnlivetv.tv/api/v1/channels/player/?name=VIP%20beIN%20SPORTS%203%20FHD%20KSA&code=&user=cdnlivetv&plan=free" },
  ],
  "bein-sports-mena-4": [
    { kind: "embed", source: "Matchora", url: "https://matchora.st/embed/channel/1660407" },
    { kind: "embed", source: "CDNLiveTV", url: "https://cdnlivetv.tv/api/v1/channels/player/?name=VIP%20beIN%20SPORTS%204%20FHD&code=&user=cdnlivetv&plan=free" },
  ],
  "bein-sports-mena-5": [
    { kind: "embed", source: "Matchora", url: "https://matchora.st/embed/channel/1660405" },
    { kind: "embed", source: "CDNLiveTV", url: "https://cdnlivetv.tv/api/v1/channels/player/?name=VIP%20beIN%20SPORTS%205%20FHD&code=&user=cdnlivetv&plan=free" },
  ],
  "bein-sports-mena-6": [
    { kind: "embed", source: "Matchora", url: "https://matchora.st/embed/channel/1660403" },
    { kind: "embed", source: "CDNLiveTV", url: "https://cdnlivetv.tv/api/v1/channels/player/?name=VIP%20beIN%20SPORTS%206%20FHD&code=&user=cdnlivetv&plan=free" },
  ],
  "bein-sports-mena-7": [
    { kind: "embed", source: "Matchora", url: "https://matchora.st/embed/channel/1660401" },
    { kind: "embed", source: "CDNLiveTV", url: "https://cdnlivetv.tv/api/v1/channels/player/?name=VIP%20beIN%20SPORTS%207%20FHD&code=&user=cdnlivetv&plan=free" },
  ],
  "bein-sports-mena-8": [
    { kind: "embed", source: "Matchora", url: "https://matchora.st/embed/channel/1330464" },
    { kind: "embed", source: "CDNLiveTV", url: "https://cdnlivetv.tv/api/v1/channels/player/?name=VIP%20beIN%20SPORTS%208%20FHD&code=&user=cdnlivetv&plan=free" },
  ],
  "bein-sports-mena-9": [
    { kind: "embed", source: "Matchora", url: "https://matchora.st/embed/channel/1330465" },
    { kind: "embed", source: "CDNLiveTV", url: "https://cdnlivetv.tv/api/v1/channels/player/?name=VIP%20beIN%20SPORTS%209%20FHD&code=&user=cdnlivetv&plan=free" },
  ],
  "cbs-sports-network": [
    { kind: "embed", source: "TVNow247", url: "https://tvnow247.top/embed/308/" },
  ],
  "motogp-channel": [
    { kind: "embed", source: "CDNLiveTV", url: "https://cdnlivetv.tv/api/v1/channels/player/?name=MotoGP%20FHD&code=&user=cdnlivetv&plan=free" },
  ],
  "movistar-deportes-3": [
    { kind: "embed", source: "CDNLiveTV", url: "https://cdnlivetv.tv/api/v1/channels/player/?name=Movistar%20Deportes%203%20FHD&code=&user=cdnlivetv&plan=free" },
  ],
  "movistar-plus": [
    { kind: "embed", source: "TVNow247", url: "https://tvnow247.top/embed/437/" },
  ],
  "nbc-sports-bay-area": [
    { kind: "embed", source: "CDNLiveTV", url: "https://cdnlivetv.tv/api/v1/channels/player/?name=NBC%20Sports%20Bay%20Area&code=&user=cdnlivetv&plan=free" },
  ],
  "nbc-sports-philadelphia": [
    { kind: "embed", source: "CDNLiveTV", url: "https://cdnlivetv.tv/api/v1/channels/player/?name=NBC%20Sports%20Philadelphia&code=&user=cdnlivetv&plan=free" },
  ],
  "polsat-sport-fight": [
    { kind: "embed", source: "CDNLiveTV", url: "https://cdnlivetv.tv/api/v1/channels/player/?name=Polsat%20Sport%20Fight%20FHD%20PL&code=&user=cdnlivetv&plan=free" },
  ],
  "sony-sports-network": [
    { kind: "embed", source: "Matchora", url: "https://matchora.st/embed/channel/282670" },
  ],
  "sony-sports-network-2": [
    { kind: "embed", source: "Matchora", url: "https://matchora.st/embed/channel/282671" },
  ],
  "sony-sports-network-3": [
    { kind: "embed", source: "Matchora", url: "https://matchora.st/embed/channel/282672" },
  ],
  "sony-sports-network-4": [
    { kind: "embed", source: "Matchora", url: "https://matchora.st/embed/channel/1114579" },
  ],
  "ufc-fight-pass-24-7": [
    { kind: "embed", source: "CDNLiveTV", url: "https://cdnlivetv.tv/api/v1/channels/player/?name=UFC%20Fight%20Pass&code=&user=cdnlivetv&plan=free" },
  ],
  "unite8-sports-1-zee-caf": [
    { kind: "embed", source: "CDNLiveTV", url: "https://cdnlivetv.tv/api/v1/channels/player/?name=Zee%20CAF&code=&user=cdnlivetv&plan=free" },
  ],
};

// Direct native streams (added 2026-11-11): DaddyLive's
// player9.json DOES list direct https .m3u8 feeds for two of the
// brands — beIN Sports USA and ESPN Latin America. They are not
// the exact regional variants the tiles name (USA, not MENA 1;
// Latin America, not US), but they are real direct feeds of the
// same brands, their manifests and segments load with CORS *,
// and they play natively in the site's own <video> player —
// starting far faster than any heavy embed page. They are checked
// with manifestLoads like BINTV and slotted in after BINTV and
// before the embeds. No direct feed exists in player9.json for
// DAZN LaLiga, Movistar LaLiga, Sky PL/Main Event or TNT 1.
// (TulaWatch needs a login for every channel, so it cannot be
// used; DamiTV's API answered 403 on 11 Nov 2026.)
const DIRECT = {
  // beIN Sports tile = beIN USA feed: direct native HLS, probed
  // 6 Dec 2026 23:40 NPT (manifest 200, CORS *). Replaces the
  // dead/ad-opening CDNLiveTV + Matchora embeds as first source.
  "bein-sports": [
    { source: "beIN USA (direct)", url: "https://tvsen6.aynaott.com/beinsports/index.m3u8" },
  ],
  "bein-mena-1": [
    { source: "beIN USA (direct)", url: "https://tvsen6.aynaott.com/beinsports/index.m3u8" },
  ],
  "espn": [
    { source: "ESPN LatAm (direct)", url: "https://barinaslive1.boldmss.com/ESPN/ESPN.isml/ESPN.m3u8" },
  ],
  "golf-channel": [
    { source: "GOLF Channel (direct)", url: "https://dash4.antik.sk/live/test_golf_channel/playlist.m3u8" },
    { source: "GOLF Channel US (direct)", url: "https://tvsen6.aynaott.com/golfchannel/index.m3u8" },
  ],
  "cbs-sports-golazo-network": [
    { source: "CBS Sports Golazo (direct)", url: "https://dai.google.com/linear/hls/event/7f3Wv6f7QEKfQna22jHqLQ/master.m3u8" },
  ],
  "espn-2-latin-america": [
    { source: "ESPN 2 Latin America (direct)", url: "https://barinaslive1.boldmss.com/ESPN_2/ESPN_2.isml/ESPN_2.m3u8" },
  ],
  "espn-3-latin-america": [
    { source: "ESPN 3 Latin America (direct)", url: "https://barinaslive1.boldmss.com/ESPN_3/ESPN_3.isml/ESPN_3.m3u8" },
  ],
  "premier-sports-2": [
    { source: "Premier Sports 2 (direct)", url: "https://amg19223-amg19223c4-amgplt0351.playout.now3.amagi.tv/playlist/amg19223-amg19223c4-amgplt0351/playlist.m3u8" },
  ],

  "premier-sports-2-ie": [
    { source: "Premier Sports 2 IE (direct)", url: "https://amg19223-amg19223c4-amgplt0351.playout.now3.amagi.tv/playlist/amg19223-amg19223c4-amgplt0351/playlist.m3u8" },
  ],};

// Premium key -> DaddyLive 24-7 index titles (data-title,
// lowercased), best first. Scraped live 22 Dec 2026 (900 cards);
// ids are resolved at runtime so domain/id rotation self-heals.
const DADDY_TITLES = {
  "arena-sport-1-bih": ["arena sport 1 bih"],
  "bein-max-4-francais": ["bein sports max 4 france"],
  "bein-max-5-francais": ["bein sports max 5 france"],
  "bein-max-6-francais": ["bein sports max 6 france"],
  "bein-max-7-francais": ["bein sports max 7 france"],
  "bein-mena-1": ["bein sports mena english 1", "bein sports 1 arabic"],
  "bein-sports": ["bein sports usa"],
  "bein-sports-francais-1": ["bein sports 1 france"],
  "bein-sports-francais-2": ["bein sports 2 france"],
  "bein-sports-francais-3": ["bein sports 3 france"],
  "bein-sports-mena-2": ["bein sports 2 arabic"],
  "bein-sports-mena-3": ["bein sports 3 arabic"],
  "bein-sports-mena-4": ["bein sports 4 arabic"],
  "bein-sports-mena-5": ["bein sports 5 arabic"],
  "bein-sports-mena-6": ["bein sports 6 arabic"],
  "bein-sports-mena-7": ["bein sports 7 arabic"],
  "bein-sports-mena-8": ["bein sports 8 arabic"],
  "bein-sports-mena-9": ["bein sports 9 arabic"],
  "bein-sports-xtra": ["bein sports xtra 1"],
  "bein-sports-xtra-en-espanol": ["bein sports en espa\u5358ol"],
  "canal-sport-2-pl": ["canal+ sport 2 poland"],
  "canal-sport-3-pl": ["canal+ sport 3 poland"],
  "canal-sport-5-pl": ["canal+ sport 5 poland"],
  "canal-sport-pl": ["canal+ sport poland"],
  "cbs-sports-golazo-network": ["cbs sports golazo"],
  "cbs-sports-network": ["cbs sports network (cbssn)"],
  "dazn-1-es": ["dazn 1 spain"],
  "dazn-1-germany": ["dazn 1 bar de"],
  "dazn-1-portugal": ["dazn portugal fifa mundial de clubes"],
  "dazn-2": ["dazn 2 spain"],
  "dazn-2-germany": ["dazn 2 bar de"],
  "dazn-2-spain": ["dazn 2 spain"],
  "dazn-3": ["dazn 3 spain"],
  "dazn-4": ["dazn 4 spain"],
  "dazn-f1": ["dazn f1 es"],
  "dazn-laliga": ["dazn laliga"],
  "eleven-sports-1": ["eleven sports 1 portugal", "eleven sports 1 poland"],
  "eleven-sports-2": ["eleven sports 2 portugal", "eleven sports 2 poland"],
  "eleven-sports-3": ["eleven sports 3 portugal", "eleven sports 3 poland"],
  "eleven-sports-4": ["eleven sports 4 portugal", "eleven sports 4 poland"],
  "espn": ["espn usa"],
  "espn-3": ["espn3 argentina", "espn 3 nl"],
  "espn-deportes": ["espn deportes"],
  "espn2": ["espn2 usa"],
  "espnews": ["espnews"],
  "espnu": ["espnu usa"],
  "eurosport-1": ["eurosport 1 poland", "eurosport 1 nl", "eurosport 1 italy"],
  "eurosport-2": ["eurosport 2 poland", "eurosport 2 nl", "eurosport 2 italy"],
  "fox-sports-1": ["fox sports 1 usa"],
  "fox-sports-2": ["fox sports 2 usa"],
  "fox-sports-502": ["fox sports 502 au"],
  "fox-sports-503": ["fox sports 503 au"],
  "fox-sports-504": ["fox sports 504 au"],
  "fox-sports-505": ["fox sports 505 au"],
  "fox-sports-506": ["fox sports 506 au"],
  "fox-sports-507": ["fox sports 507 au"],
  "golf-channel": ["golf channel usa"],
  "mlb-network": ["mlb network usa"],
  "movistar-deportes": ["movistar deportes spain"],
  "movistar-deportes-2": ["movistar deportes 2 spain"],
  "movistar-deportes-3": ["movistar deportes 3 spain"],
  "movistar-laliga": ["movistar laliga"],
  "nba-tv": ["nba tv usa"],
  "nbc-sports-bay-area": ["nbc sports bay area"],
  "nbc-sports-philadelphia": ["nbc sports philadelphia"],
  "nfl-network": ["nfl network"],
  "nhl-network": ["nhl network usa"],
  "polsat-sport-1": ["polsat sport poland"],
  "polsat-sport-2": ["polsat sport 2 poland"],
  "polsat-sport-3": ["polsat sport 3 poland"],
  "polsat-sport-fight": ["polsat sport fight hd poland"],
  "premier-sports-1": ["premier sports ireland 1"],
  "premier-sports-1-ie": ["premier sports ireland 1"],
  "premier-sports-2": ["premier sports ireland 2"],
  "premier-sports-2-ie": ["premier sports ireland 2"],
  "sky-main-event": ["sky sports main event"],
  "sky-pl": ["sky sports premier league"],
  "sky-sport-1-nz": ["sky sport 1 nz"],
  "sky-sport-2-nz": ["sky sport 2 nz"],
  "sky-sport-24": ["sky sport 24 italy"],
  "sky-sport-3-nz": ["sky sport 3 nz"],
  "sky-sport-4-nz": ["sky sport 4 nz"],
  "sky-sport-5-nz": ["sky sport 5 nz"],
  "sky-sport-6-nz": ["sky sport 6 nz"],
  "sky-sport-7-nz": ["sky sport 7 nz"],
  "sky-sport-8-nz": ["sky sport 8 nz"],
  "sky-sport-9-nz": ["sky sport 9 nz"],
  "sky-sport-arena-it": ["sky sport arena italy"],
  "sky-sport-bundesliga": ["sky sport bundesliga 1 hd"],
  "sky-sport-calcio-it": ["sky sport calcio italy"],
  "sky-sport-f1-italia": ["sky sport f1 italy"],
  "sky-sport-max-it": ["sky sport max italy"],
  "sky-sport-motogp-it": ["sky sport motogp italy"],
  "sky-sport-select-nz": ["sky sport select nz"],
  "sky-sport-tennis-it": ["sky sport tennis italy"],
  "sky-sport-uno": ["sky sport uno italy"],
  "sky-sports": ["sky sports+ plus"],
  "sky-sports-action": ["sky sports action uk"],
  "sky-sports-cricket": ["sky sports cricket"],
  "sky-sports-f1": ["sky sports f1 uk"],
  "sky-sports-football": ["sky sports football uk"],
  "sky-sports-golf": ["sky sports golf uk"],
  "sky-sports-mix": ["sky sports mix uk"],
  "sky-sports-news": ["sky sports news uk"],
  "sky-sports-racing": ["sky sports racing uk"],
  "sky-sports-tennis": ["sky sports tennis uk"],
  "sony-sports-network": ["sony ten 1"],
  "sony-sports-network-2": ["sony ten 2"],
  "sony-sports-network-3": ["sony ten 3"],
  "sport-tv1": ["sport tv1 portugal"],
  "sport-tv2": ["sport tv2 portugal"],
  "sport-tv3": ["sport tv3 portugal"],
  "sport-tv4": ["sport tv4 portugal"],
  "sport-tv5": ["sport tv5 portugal"],
  "sportsnet-360": ["sportsnet 360"],
  "sportsnet-one": ["sportsnet one"],
  "star-sports-1": ["star sports 1 in", "star sports hindi in"],
  "supersport-football": ["supersport football"],
  "supersport-premier-league": ["supersport premier league"],
  "tennis-channel": ["tennis channel"],
  "tnt-1": ["tnt sports 1 uk"],
  "tnt-sports-2": ["tnt sports 2 uk"],
  "tnt-sports-3": ["tnt sports 3 uk"],
  "tnt-sports-4": ["tnt sports 4 uk"],
  "tnt-sports-5": ["tnt sports 5 uk"],
  "tsn-2": ["tsn2"],
  "tsn1": ["tsn1"],
  "willow-cricket": ["willow cricket"],
  "willow-cricket-2": ["willow 2 cricket"],
};

const UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 " +
  "(KHTML, like Gecko) Chrome/126.0 Safari/537.36";

function decodePlayerScript(html) {
  // The player code is hidden as a byte array in one inline script:
  //   var _xb5=[240,206,...]; var _uf5=235,_rh1=29;
  //   ...String.fromCharCode(((_xb5[i]^_uf5)-_rh1+256)%256)...
  // Variable names change on every load, so match by shape, not name.
  const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map(
    (m) => m[1]
  );
  for (const sc of scripts) {
    const arr = sc.match(/var (_\w+)=\[\s*([0-9,\s]+)\]/);
    if (!arr || arr[2].split(",").length < 500) continue;
    const nums = arr[2].split(",").map((x) => parseInt(x, 10));
    const tail = sc.slice(arr.index + arr[0].length);
    const keys = tail.match(/=(\d+),\s*_\w+=(\d+)/);
    if (!keys) continue;
    const xor = parseInt(keys[1], 10);
    const sub = parseInt(keys[2], 10);
    const bytes = nums.map((n) => (((n ^ xor) - sub + 256) % 256));
    return String.fromCharCode(...bytes);
  }
  throw new Error("Player script not found");
}

function decryptTicket(ticketUrl, buf) {
  // Ticket blob: first byte is a seed, the rest is the URL XORed
  // with the ticket id (last path segment) and the seed.
  const bytes = new Uint8Array(buf);
  if (bytes.length < 3) throw new Error("Ticket too short");
  const tk = ticketUrl.substring(ticketUrl.lastIndexOf("/") + 1);
  const s = bytes[0];
  let out = "";
  for (let i = 1; i < bytes.length; i++) {
    out += String.fromCharCode(
      bytes[i] ^ tk.charCodeAt((i - 1) % tk.length) ^ ((s + i - 1) & 255)
    );
  }
  return out;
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

// Deadline covers headers AND body; bodies are size-capped
// (player page ~2MB max, ticket/manifest far smaller — see the
// per-call caps). Redirect hops are re-validated as public
// http(s) so a player/ticket URL cannot bounce us somewhere
// private. The old version cleared the timer when headers
// arrived, so a slow-drip body could hang the function.
function fetchWithTimeout(url, headers, timeoutMs, maxBytes) {
  return fetchGuarded(url, { headers }, timeoutMs, maxBytes || 2 * 1024 * 1024);
}

// --- Self-healing native discovery (22 Dec 2026) ----------------
// The premium player host rotates (ehgembxe.cfd died; the current
// host was found live 22 Dec 2026 behind tim-streams.com's public
// channel API). Instead of hard-coding a host + manual on/off
// flag, discover player URLs from that API, cache them, and let a
// per-host circuit breaker skip a dead host automatically. When
// the host rotates again, discovery picks the new one up within
// the cache TTL with no code change.
const TIM_API = "https://tim-streams.com/api/channels";
const TIM_WATCH = "https://tim-streams.com/api/watch/";
const TIM_REFERER = "https://tim-streams.com/";
// Site key -> discovery slug, where they differ. Path-suffix
// matching (below) covers most renames; these are the known ones.
const TIM_ALIASES = {
  "bein-mena-1": "bein-sports-mena-1",
  "dazn-1-es": "dazn-1-spain",
  "sky-pl": "sky-sports-premier-league",
  "sky-main-event": "sky-sports-main-event",
  "sky-sports": "sky-sports-plus",
  "tnt-1": "tnt-sports-1",
  "fox-sports-501": "fox-sports-501-cricket",
  "fox-sports-502": "fox-sports-502-league",
  "fox-sports-504": "fox-sports-504-footy",
};
let discoveryCache = null; // {bySlug,byPath,host,count,at}
let discoveryInflight = null;
let discoveryFailAt = 0;
const breakers = new Map(); // host -> {fails, openUntil}
function breakerState(host) {
  const b = breakers.get(host);
  if (!b) return { state: "closed", fails: 0, openUntil: null };
  if (b.openUntil && Date.now() < b.openUntil)
    return { state: "open", fails: b.fails, openUntil: new Date(b.openUntil).toISOString() };
  if (b.openUntil) return { state: "half-open", fails: b.fails, openUntil: null };
  return { state: "closed", fails: b.fails, openUntil: null };
}
function breakerAllows(host) {
  const b = breakers.get(host);
  return !b || !b.openUntil || Date.now() >= b.openUntil;
}
function breakerRecord(host, ok) {
  if (!host) return;
  if (ok) { breakers.delete(host); return; }
  const b = breakers.get(host) || { fails: 0, openUntil: 0 };
  b.fails += 1;
  // 3 consecutive failures: open for 10 min, then one half-open
  // probe decides (success closes, failure re-opens).
  if (b.fails >= 3) b.openUntil = Date.now() + 10 * 60 * 1000;
  breakers.set(host, b);
}
function repairPlayerUrl(raw) {
  // Validate a discovered player URL; repair a missing slash
  // between host and path ("https://hostabc123-456").
  let s = String(raw || "").trim();
  const m = s.match(/^(https:\/\/[a-z0-9.-]+)([a-z0-9]{6,}-\d{2,})$/i);
  if (m && !s.includes("/", 8)) s = m[1] + "/" + m[2];
  const u = parsePublicUrl(s, true);
  if (!u) return null;
  if (!/^\/[a-z0-9]+-\d+$/i.test(u.pathname)) return null;
  return u.href;
}
async function discoverPlayerUrls() {
  const now = Date.now();
  if (discoveryCache && now - discoveryCache.at < 15 * 60 * 1000) return discoveryCache;
  if (discoveryFailAt && now - discoveryFailAt < 60 * 1000) {
    // Negative cache: serve stale (up to 6h) instead of hammering.
    return discoveryCache && now - discoveryCache.at < 6 * 3600 * 1000 ? discoveryCache : null;
  }
  if (discoveryInflight) return discoveryInflight;
  discoveryInflight = (async () => {
    try {
      const res = await fetchWithTimeout(TIM_API, { "User-Agent": UA, Accept: "application/json" }, 2500, 1024 * 1024);
      if (!res.ok) throw new Error("discovery " + res.status);
      const data = await res.json();
      const chans = Array.isArray(data && data.channels) ? data.channels : [];
      if (chans.length <= 50) throw new Error("discovery too few channels");
      const bySlug = new Map(), byPath = new Map(), hostCount = new Map();
      for (const c of chans) {
        if (!c || !Array.isArray(c.streams)) continue;
        for (const s of c.streams) {
          const url = repairPlayerUrl(s && s.url);
          if (!url) continue;
          const u = new URL(url);
          hostCount.set(u.hostname, (hostCount.get(u.hostname) || 0) + 1);
          if (c.url && !bySlug.has(String(c.url))) bySlug.set(String(c.url), url);
          const p = u.pathname.slice(1);
          if (!byPath.has(p)) byPath.set(p, url);
          break; // first valid stream per channel
        }
      }
      if (bySlug.size <= 50) throw new Error("discovery too few player urls");
      const host = [...hostCount.entries()].sort((a, b) => b[1] - a[1])[0][0];
      discoveryCache = { bySlug, byPath, host, count: chans.length, at: Date.now() };
      discoveryFailAt = 0;
      return discoveryCache;
    } catch {
      discoveryFailAt = Date.now();
      // Stale-if-error: a rotated-but-working host beats nothing.
      if (discoveryCache && Date.now() - discoveryCache.at < 6 * 3600 * 1000) return discoveryCache;
      return null;
    } finally {
      discoveryInflight = null;
    }
  })();
  return discoveryInflight;
}
async function watchPlayerUrl(key) {
  // Fallback when the channel list has no match: per-channel API.
  for (const slug of [TIM_ALIASES[key], key].filter(Boolean)) {
    try {
      const res = await fetchWithTimeout(TIM_WATCH + encodeURIComponent(slug),
        { "User-Agent": UA, Accept: "application/json" }, 1500, 256 * 1024);
      if (!res.ok) continue;
      const data = await res.json();
      const streams = data && data.item && data.item.streams;
      if (Array.isArray(streams)) {
        for (const s of streams) {
          const url = repairPlayerUrl(s && s.url);
          if (url) return url;
        }
      }
    } catch { /* try next slug */ }
  }
  return null;
}

// Mint a signed manifest URL from a player page: page -> ticket
// -> XOR-decrypt (chain unchanged since Nov 2026; only the host
// and referer moved). budgetMs caps the whole chain.
async function mintPlayer(playerUrl, budgetMs) {
  const deadline = Date.now() + budgetMs;
  const left = (cap) => Math.max(300, Math.min(cap, deadline - Date.now()));
  const origin = new URL(playerUrl).origin + "/";
  let html = null, pageUrl = playerUrl, lastErr = null;
  // Referer candidates, best first; only retry on a failed page
  // fetch (the current host answers any referer, older ones did
  // not — from Vercel this is the difference that matters).
  for (const referer of [TIM_REFERER, PLAYER_REFERER, origin]) {
    if (Date.now() >= deadline) break;
    try {
      const page = await fetchWithTimeout(playerUrl, { "User-Agent": UA, Referer: referer }, left(2200));
      if (!page.ok) {
        lastErr = new Error("Player page " + page.status);
        // Only referer-gate statuses justify trying the next
        // referer; other failures would just burn the budget.
        if (![401, 403, 451, 502, 503].includes(page.status)) break;
        continue;
      }
      html = await page.text();
      pageUrl = page.url || playerUrl;
      break;
    } catch (e) { lastErr = e; break; } // timeout/network: no referer will fix it
  }
  if (!html) {
    // Host-level failure (page unreachable/5xx for every referer):
    // this is what the circuit breaker counts. Ticket/manifest
    // failures below are per-channel and must not open it — a few
    // dead channels would otherwise block healthy ones.
    const e = lastErr || new Error("Player page failed");
    e.hostLevel = true;
    throw e;
  }
  let ticket = null;
  const metaTk = html.match(/<meta name="tk" content="([0-9a-fA-F]+)"/);
  if (metaTk) {
    ticket = "https://tims-001.servehttp.com/p/" + metaTk[1];
  } else {
    const decoded = decodePlayerScript(html);
    const cfgTicket = decoded.match(/"ticketUrl"\s*:\s*"(https?:\/\/[^"]+)"/);
    const oldTicket = decoded.match(/loadStreamUrl\("(https?:\/\/[^"]+)"/);
    ticket = (cfgTicket && cfgTicket[1]) || (oldTicket && oldTicket[1]);
  }
  if (!ticket) throw new Error("Ticket URL not found");
  const ticketRes = await fetchWithTimeout(ticket,
    { "User-Agent": UA, Referer: pageUrl }, left(1800), 64 * 1024);
  if (!ticketRes.ok) throw new Error("Ticket " + ticketRes.status);
  const buf = await ticketRes.arrayBuffer();
  const url = decryptTicket(ticket, buf);
  if (!url.startsWith("https://") || !url.includes(".m3u8")) throw new Error("Bad stream URL");
  const expires = parseInt(url.split("/").slice(-2, -1)[0], 10) || null;
  return { url, expires };
}

async function manifestLoads(url, opts) {
  // A stream is only useful if its manifest actually loads the
  // way the browser will fetch it. Direct feeds: request carries
  // the site Origin and the manifest must answer CORS "*" or an
  // echoed site origin (aayushlife.live or balenshah.tech — the
  // site answers on both). Native: the manifest is referer-gated
  // to the player/tim hosts (404 for the site's own referer,
  // verified 22 Dec 2026), so it is probed with that referer and
  // handed to the browser through the playlist relay below,
  // which re-fetches it server-side; segments are CORS-open and
  // still load direct from the CDN (no video proxying).
  const o = opts || {};
  try {
    const headers = { "User-Agent": UA, Origin: "https://aayushlife.live" };
    if (o.referer) headers.Referer = o.referer;
    const res = await fetchWithTimeout(url, headers, o.timeoutMs || 3500, 512 * 1024);
    if (!res.ok) return false;
    if (o.needCors !== false) {
      const cors = res.headers.get("access-control-allow-origin");
      if (cors !== "*" && cors !== "https://aayushlife.live" && cors !== "https://balenshah.tech") return false;
    }
    const text = await res.text();
    if (!text.trimStart().startsWith("#EXTM3U")) return false;
    // Playlist text alone is not proof: beIN native (22 Dec 2026)
    // served a frozen playlist whose segments all 404, so the
    // browser failed over to an ad-overlay embed. Probe the last
    // segment/variant; only a live segment counts as native.
    const lines = text.split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !l.startsWith("#"));
    if (!lines.length) return false;
    const segHeaders = { "User-Agent": UA, Origin: "https://aayushlife.live", Range: "bytes=0-1023" };
    if (o.referer) segHeaders.Referer = o.referer;
    // Last segment first; if it fails, the previous one too (the
    // newest segment can lag on some CDNs). Frozen playlists fail
    // both. Variant playlists (.m3u8 lines) count as live here;
    // the browser walks them and HLS failover covers the rest.
    for (const line of [lines[lines.length - 1], lines[lines.length - 2]].filter(Boolean)) {
      try {
        const seg = await fetchWithTimeout(new URL(line, url).href, segHeaders,
          Math.max(o.timeoutMs || 3500, 2500), 64 * 1024);
        try { await seg.cancel(); } catch {}
        if (seg.ok || seg.status === 206) return true;
      } catch { /* try previous segment */ }
    }
    return false;
  } catch {
    return false;
  }
}

async function pageLoads(url, timeoutMs, referer) {
  const start = Date.now();
  try {
    const res = await fetchWithTimeout(url,
      { "User-Agent": UA, Referer: referer || BACKUP_REFERER },
      timeoutMs || 5000, 512 * 1024);
    const ok = res.ok;
    await res.cancel();
    return ok ? Date.now() - start : null;
  } catch {
    return null;
  }
}

// --- Direct HLS lists (22 Dec 2026) -----------------------------
// Public playlists carrying real direct feeds for channels the
// native leg does not cover (Star/Sony/Willow/Eurosport/beIN
// XTRA/Premier). Fetched server-side, parsed, mapped to premium
// keys, https/no-raw-IP/no-expiring-token filtered, then each
// candidate is manifest+CORS probed before it is offered. The
// lists rotate URLs themselves, so this leg self-heals too.
const DIRECT_LISTS = [
  "https://raw.githubusercontent.com/saeidrahmanbd/BDIX-IPTV/main/IPTV-Playlist.m3u",
  "https://raw.githubusercontent.com/saeidrahmanbd/BDIX-IPTV/main/International-Playlist.m3u",
  "https://raw.githubusercontent.com/iqbal8846/sports-iptv/main/output/sports_all.m3u",
];
// key -> [name regex, url exclude regex?]
const DIRECT_RULES = {
  "star-sports-1": [/^star sports 1( hindi| hd)?$/],
  "star-sports-2": [/^star sports 2( hindi| hd)?$/],
  "star-sports-select-1": [/^star sports select 1( hd)?$/],
  "star-sports-select-2": [/^star sports select 2( hd)?$/],
  "sony-sports-network": [/^sony (sports )?ten 1( hd)?$/, /sony_sports_1|sony_ten_1/],
  "sony-sports-network-2": [/^sony (sports )?ten 2( hd)?$/],
  "sony-sports-network-3": [/^sony (sports )?ten 3( hd hindi| hd)?$/],
  "sony-sports-network-4": [/^sony (sports )?ten 4( hd)?$/],
  "sony-sports-network-5": [/^sony (sports )?ten 5( hd)?$/, /sony_sports_5|sony_ten_5/],
  "willow-cricket": [/^willow (sports|tv|cricket)( hd)?$/],
  "willow-cricket-2": [/^willow (sports )?2( hd)?$/],
  "eurosport-1": [/^eurosport 1( uk| hd)?$/],
  "eurosport-2": [/^eurosport 2( uk| hd)?$/],
  "bein-sports-xtra": [/^bein sports xtra( 1)?$/, /espanol|beinxtraesp|esp-xumo/],
  "bein-sports-xtra-en-espanol": [/^bein sports xtra en espanol$/],
  "bein-sports": [/^bein sports$/, /amagi/], // amagi "beIN SPORTS" is XTRA/Espanol mislabelled
  "premier-sports-1": [/^premier sports 1$/],
  "premier-sports-2": [/^premier sports 2$/],
  "premier-sports-1-ie": [/^premier sports 1$/],
  "premier-sports-2-ie": [/^premier sports 2$/],
  "espn-3": [/^espn ?3( hd)?$/],
  "espn2": [/^espn ?2( hd)?$/],
  "dazn-combat": [/^dazn combat$/],
  "cbs-sports-hq": [/^cbs sports hq$/],
  "nbc-sports-now": [/^nbc sports now$/],
};
let directListCache = null; // {map: key->[url], at}
let directListInflight = null;
let directListFailAt = 0;
function parseDirectList(text, map) {
  let name = "";
  for (const line of text.split(/\r?\n/)) {
    if (line.startsWith("#EXTINF")) {
      name = line.slice(line.lastIndexOf(",") + 1).trim()
        .replace(/^\[[^\]]*\]\s*/, "")
        .replace(/\s*\((?:\d+p|hd|fhd)\)\s*$/i, "")
        .replace(/\s+/g, " ").toLowerCase();
    } else if (line.startsWith("https://") && name) {
      const url = line.trim();
      // https + .m3u8 only, no raw IPs, no expiring token URLs,
      // no header-gated Hotstar feeds.
      if (!/\.m3u8($|\?)/i.test(url) || /[?&]token=/i.test(url) || /hotstar/i.test(url)) continue;
      const u = parsePublicUrl(url, true);
      if (!u || /^\d+\.\d+\.\d+\.\d+$/.test(u.hostname)) continue;
      for (const [key, rule] of Object.entries(DIRECT_RULES)) {
        if (!rule[0].test(name)) continue;
        if (rule[1] && rule[1].test(url) && !rule[1].test(name)) {
          // sony rules use the second regex as an allow-hint on
          // the URL slug; bein rules use it as an exclude.
          if (key.startsWith("sony")) { /* slug match is fine */ }
          else continue;
        }
        const arr = map.get(key) || [];
        if (!arr.includes(url) && arr.length < 6) arr.push(url);
        map.set(key, arr);
      }
      name = "";
    }
  }
}
async function directListUrls(key) {
  if (!DIRECT_RULES[key]) return [];
  const now = Date.now();
  if (directListCache && now - directListCache.at < 2 * 3600 * 1000)
    return directListCache.map.get(key) || [];
  if (directListFailAt && now - directListFailAt < 5 * 60 * 1000)
    return directListCache ? directListCache.map.get(key) || [] : [];
  if (!directListInflight) {
    directListInflight = (async () => {
      try {
        const texts = await Promise.all(DIRECT_LISTS.map(async (u) => {
          try {
            const r = await fetchWithTimeout(u, { "User-Agent": UA }, 3000, 3 * 1024 * 1024);
            return r.ok ? await r.text() : "";
          } catch { return ""; }
        }));
        const map = new Map();
        for (const t of texts) if (t) parseDirectList(t, map);
        if (!map.size) throw new Error("direct lists empty");
        directListCache = { map, at: Date.now() };
        directListFailAt = 0;
      } catch {
        directListFailAt = Date.now();
      } finally {
        directListInflight = null;
      }
    })();
  }
  await directListInflight;
  return directListCache ? directListCache.map.get(key) || [] : [];
}

// --- DaddyLive embed leg (22 Dec 2026) --------------------------
// 24-7 channel index scraped for name -> id; the domain rotates
// (thedaddy.li -> dlstreams.pk at check time) so the redirect is
// followed and the embed is built on the final origin. Embeds
// rank below verified direct/native, above the old backup embeds.
const DADDY_INDEX = "https://thedaddy.li/24-7-channels.php";
let daddyCache = null; // {origin, byTitle: Map, at}
let daddyInflight = null;
let daddyFailAt = 0;
async function daddyEmbed(key) {
  const titles = DADDY_TITLES[key];
  if (!titles) return null;
  const now = Date.now();
  const fresh = daddyCache && now - daddyCache.at < 6 * 3600 * 1000;
  if (!fresh && !(daddyFailAt && now - daddyFailAt < 60 * 1000)) {
    if (!daddyInflight) {
      daddyInflight = (async () => {
        try {
          const res = await fetchWithTimeout(DADDY_INDEX, { "User-Agent": UA, Referer: "https://thedaddy.li/" }, 3500, 1024 * 1024);
          if (!res.ok) throw new Error("daddy index " + res.status);
          const html = await res.text();
          const byTitle = new Map();
          for (const m of html.matchAll(/href="\/watch\.php\?id=(\d+)"\s+data-title="([^"]*)"/g)) {
            const t = m[2].trim().toLowerCase();
            if (!byTitle.has(t)) byTitle.set(t, m[1]);
          }
          if (byTitle.size < 100) throw new Error("daddy index too small");
          daddyCache = { origin: new URL(res.url).origin, byTitle, at: Date.now() };
          daddyFailAt = 0;
        } catch {
          daddyFailAt = Date.now(); // stale cache (24h) still used below
        } finally {
          daddyInflight = null;
        }
      })();
    }
    await daddyInflight;
  }
  if (!daddyCache || Date.now() - daddyCache.at > 24 * 3600 * 1000) return null;
  for (const t of titles) {
    const id = daddyCache.byTitle.get(t);
    if (id) return { url: `${daddyCache.origin}/stream/stream-${id}.php`, origin: daddyCache.origin };
  }
  return null;
}

// Native leg: discovery -> mint -> manifest probe, capped.
// Returns {native, playerEmbed} (either may be null). The player
// page itself is kept as an embed fallback: in the browser its
// own referer satisfies the manifest gate.
async function nativeLeg(key, budgetMs, hostForRelay) {
  const started = Date.now();
  const left = () => budgetMs - (Date.now() - started);
  let playerUrl = null;
  const disc = await discoverPlayerUrls();
  if (disc) {
    playerUrl =
      disc.bySlug.get(TIM_ALIASES[key] || key) ||
      disc.bySlug.get(key) ||
      (CHANNELS[key] ? disc.byPath.get(CHANNELS[key]) : null) ||
      null;
  }
  if (!playerUrl && left() > 1500) playerUrl = await watchPlayerUrl(key);
  const candidates = [];
  if (playerUrl) candidates.push(playerUrl);
  // Same-brand native fallback when the primary feed is frozen/
  // dead-segment (beIN Sports USA playlist segments 404 on
  // 22 Dec 2026 while beIN MENA 1 segments were live): try the
  // fallback channel's player next, still native-clean, before
  // any ad-overlay embed.
  const NATIVE_FALLBACK_KEYS = { "bein-sports": ["bein-mena-1"] };
  if (disc) {
    for (const fk of NATIVE_FALLBACK_KEYS[key] || []) {
      const fu = disc.bySlug.get(TIM_ALIASES[fk] || fk) || disc.bySlug.get(fk) ||
        (CHANNELS[fk] ? disc.byPath.get(CHANNELS[fk]) : null);
      if (fu && !candidates.includes(fu)) candidates.push(fu);
    }
  }
  // Legacy host last, only when discovery itself failed (dead at
  // check time; if discovery works and the channel is absent, the
  // legacy host will not have it either — do not burn the budget).
  if (!disc && CHANNELS[key]) candidates.push(PLAYER_BASE + CHANNELS[key]);
  let playerEmbed = null;
  for (const cand of candidates) {
    if (left() < 800) break;
    const host = new URL(cand).hostname;
    if (!breakerAllows(host)) {
      if (!playerEmbed && cand === playerUrl) playerEmbed = cand;
      continue;
    }
    try {
      const { url, expires } = await mintPlayer(cand, Math.max(800, left() - 1200));
      const ok = await manifestLoads(url, { referer: TIM_REFERER, needCors: false, timeoutMs: Math.max(600, Math.min(2000, left())) });
      if (ok) breakerRecord(host, true);
      if (!playerEmbed && cand === playerUrl) playerEmbed = cand;
      if (ok) {
        const relay = `https://${hostForRelay}/api/resolve?pl=1&u=` +
          Buffer.from(url, "utf8").toString("base64url");
        return {
          native: { kind: "hls", source: "BINTV", url: relay, expires, ok: true },
          playerEmbed,
        };
      }
    } catch (e) {
      if (e && e.hostLevel) breakerRecord(host, false);
      if (!playerEmbed && cand === playerUrl) playerEmbed = cand;
    }
  }
  return { native: null, playerEmbed };
}

export default async function handler(req, res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, OPTIONS");
  if (req.method === "OPTIONS") return res.status(204).end();
  const q = req.query || {};

  // Playlist relay for the native leg: re-fetch the referer-gated
  // manifest server-side and return just the playlist text (a few
  // hundred bytes; segments load direct from their CDN in the
  // browser — this is not a video proxy). Only signed-manifest
  // shaped URLs are relayed.
  if (q.pl) {
    if (rateLimited(req, 300, 60, "pl")) {
      res.setHeader("Retry-After", "60");
      return res.status(429).json({ error: "Too many requests" });
    }
    let target = null;
    try {
      const raw = Buffer.from(String(q.u || ""), "base64url").toString("utf8");
      const u = parsePublicUrl(raw, true);
      if (u && /\/secure\/[0-9a-f]+\/\d+\/[^/]+\.m3u8$/i.test(u.pathname) && !u.search)
        target = u.href;
    } catch { /* bad param below */ }
    if (!target) return res.status(400).json({ error: "bad pl param" });
    try {
      const r = await fetchWithTimeout(target,
        { "User-Agent": UA, Referer: TIM_REFERER }, 4000, 512 * 1024);
      if (!r.ok) return res.status(502).json({ error: "manifest " + r.status });
      let text = await r.text();
      if (!text.trimStart().startsWith("#EXTM3U"))
        return res.status(502).json({ error: "not a playlist" });
      // Absolutise relative segment/variant URIs.
      text = text.split(/\r?\n/).map((line) => {
        const t = line.trim();
        if (!t) return line;
        if (t.startsWith("#")) return line.replace(/URI="([^"]+)"/g,
          (m, uri) => `URI="${new URL(uri, target).href}"`);
        return new URL(t, target).href;
      }).join("\n");
      res.setHeader("Content-Type", "application/vnd.apple.mpegurl");
      // Short CDN cache: many polls, tiny body, live window moves
      // every few seconds so keep it brief.
      res.setHeader("Cache-Control", "public, s-maxage=3, max-age=0");
      return res.status(200).send(text);
    } catch {
      return res.status(502).json({ error: "playlist relay failed" });
    }
  }

  // Health for the uptime cron: discovery + breaker state only,
  // no minting. Host changes are reported but are not a failure.
  if (q.health) {
    if (rateLimited(req, 60, 30, "health")) {
      res.setHeader("Retry-After", "60");
      return res.status(429).json({ error: "Too many requests" });
    }
    const disc = await discoverPlayerUrls();
    const breaker = disc ? breakerState(disc.host) : { state: "unknown", fails: 0, openUntil: null };
    const ok = Boolean(disc) && disc.count > 50 && breaker.state !== "open";
    res.setHeader("Cache-Control", "public, s-maxage=300, max-age=0");
    return res.status(200).json({
      build: "2026-12-23-segment-probe+archive-fallback",
      ok,
      host: disc ? disc.host : null,
      channelCount: disc ? disc.count : 0,
      checkedAt: disc ? new Date(disc.at).toISOString() : null,
      breaker,
    });
  }

  res.setHeader("Cache-Control", "no-store");
  if (rateLimited(req, 60, 30)) {
    res.setHeader("Retry-After", "60");
    return res.status(429).json({ error: "Too many requests" });
  }
  const key = q.ch;
  const known = CHANNELS[key] || (BACKUPS[key] || []).length ||
    (DIRECT[key] || []).length || DADDY_TITLES[key] || DIRECT_RULES[key] ||
    TIM_ALIASES[key];
  if (!known) return res.status(400).json({ error: "Unknown channel" });

  // All legs race; native is preferred but capped (~6.5s) so the
  // answer always lands well inside the site's 12s timeout.
  const handlerStart = Date.now();
  const hostForRelay = String((req.headers && req.headers.host) || "aayush-tv-minter.vercel.app");
  const nativeP = nativeLeg(key, 8000, hostForRelay).catch(() => ({ native: null, playerEmbed: null }));
  const directP = (async () => {
    const listed = await directListUrls(key).catch(() => []);
    const seen = new Set();
    const cands = [];
    for (const d of DIRECT[key] || []) { if (!seen.has(d.url)) { seen.add(d.url); cands.push(d); } }
    for (const url of listed) {
      if (seen.has(url) || cands.length >= 6) continue;
      seen.add(url);
      cands.push({ source: "Direct", url });
    }
    return Promise.all(cands.map(async (d) => {
      const start = Date.now();
      const ok = await manifestLoads(d.url, { timeoutMs: 3500 });
      return { kind: "hls", source: d.source, url: d.url, expires: null, ok, ms: ok ? Date.now() - start : null };
    }));
  })();
  const daddyP = (async () => {
    const found = await daddyEmbed(key).catch(() => null);
    if (!found) return null;
    const ms = await pageLoads(found.url, 3500, found.origin + "/");
    return { kind: "embed", source: "DaddyLive", url: found.url, expires: null, ok: ms !== null, ms };
  })();
  const backups = BACKUPS[key] || [];
  const checkedP = Promise.all(backups.map(async (b) => {
    const ms = await pageLoads(b.url, 5000);
    return { kind: "embed", source: b.source, url: b.url, expires: null, ok: ms !== null, ms, last: Boolean(b.last), first: Boolean(b.first) };
  }));
  const restP = Promise.all([directP, daddyP, checkedP])
    .then(([direct, daddy, checked]) => ({ kind: "rest", direct, daddy, checked }));
  const sendSources = (sources) => {
    if (!sources.length)
      return res.status(200).json({ url: null, expires: null, kind: null, source: null, sources: [] });
    const first = sources[0];
    return res.status(200).json({
      url: first.url, expires: first.expires || null,
      kind: first.kind, source: first.source, sources,
    });
  };
  // Order: native, verified direct (fastest first), DaddyLive
  // embed, player-page embed, verified backups (playable before
  // known-dead-behind-a-page), then unverified fallbacks — only
  // behind something that answered.
  const orderSources = (native, direct, daddy, checked, playerEmbed) => {
    const directOk = direct.filter((s) => s.ok).sort((a, b) => a.ms - b.ms);
    const verified = checked.filter((s) => s.ok).sort((a, b) => (b.first - a.first) || (a.ms - b.ms));
    const verifiedPlayable = verified.filter((s) => s.source !== "104game" && s.source !== "Matchora" && s.source !== "StreamTP" && !s.last);
    const verified104 = verified.filter((s) => (s.source === "104game" || s.source === "Matchora" || s.source === "StreamTP") && !s.last);
    const verifiedLast = verified.filter((s) => s.last);
    const unverified = checked.filter((s) => !s.ok);
    const daddyOk = daddy && daddy.ok ? [{ kind: "embed", source: daddy.source, url: daddy.url, expires: null, ok: true }] : [];
    const playerOk = playerEmbed ? [{ kind: "embed", source: "BINTV", url: playerEmbed, expires: null, ok: true }] : [];
    const hasWorking = Boolean(native) || directOk.length > 0 || daddyOk.length > 0 || verified.length > 0;
    const rest = [
      ...(native ? [native] : []),
      ...directOk.map(({ ms, ...s }) => s),
      ...daddyOk,
      ...playerOk,
      ...verifiedPlayable.map(({ ms, last, first, ...s }) => s),
      ...verified104.map(({ ms, last, first, ...s }) => s),
      ...verifiedLast.map(({ ms, last, first, ...s }) => s),
      ...(hasWorking ? unverified.map(({ ms, last, first, ...s }) => s) : []),
      ...(hasWorking && daddy && !daddy.ok
        ? [{ kind: "embed", source: daddy.source, url: daddy.url, expires: null, ok: false }] : []),
    ];
    if (!rest.length) rest.push(...direct.filter((s) => !s.ok).map(({ ms, ...s }) => s));
    // Dedupe by URL, keep first (best-ranked) copy.
    const seen = new Set();
    return rest.filter((s) => (seen.has(s.url) ? false : (seen.add(s.url), true)));
  };
  let restSettled = null, nativeSettled = null;
  restP.then((r) => { restSettled = r; });
  nativeP.then((n) => { nativeSettled = n; });
  const deadlineP = new Promise((resolve) => {
    const t = setTimeout(() => resolve({ kind: "deadline" }),
      Math.max(0, 9500 - (Date.now() - handlerStart)));
    if (t.unref) t.unref();
  });
  const first = await Promise.race([
    nativeP.then((n) => ({ kind: "native", ...n })),
    restP,
    deadlineP,
  ]);
  if (first.kind === "native" && first.native) {
    if (restSettled)
      return sendSources(orderSources(first.native, restSettled.direct, restSettled.daddy, restSettled.checked, first.playerEmbed));
    return sendSources(orderSources(first.native, [], null, [], first.playerEmbed));
  }
  if (first.kind === "rest" && first.direct.some((d) => d.ok)) {
    // Verified direct native in hand; do not hold it for native.
    const pe = nativeSettled ? nativeSettled.playerEmbed : null;
    return sendSources(orderSources(null, first.direct, first.daddy, first.checked, pe));
  }
  if (first.kind === "native" && !first.native) {
    const { direct, daddy, checked } = await Promise.race([restP, deadlineP.then(() => restSettled || { direct: [], daddy: null, checked: [] })]);
    return sendSources(orderSources(null, direct, daddy, checked, first.playerEmbed));
  }
  // Embeds-only rest first, or deadline: give native its capped
  // window, then answer with the best of everything settled.
  const waited = await Promise.race([
    nativeP.then((n) => ({ kind: "native", ...n })),
    deadlineP,
  ]);
  const rest = restSettled || await Promise.race([restP, deadlineP.then(() => ({ direct: [], daddy: null, checked: [] }))]);
  const nat = waited.kind === "native" ? waited : (nativeSettled || { native: null, playerEmbed: null });
  return sendSources(orderSources(nat.native, rest.direct, rest.daddy, rest.checked, nat.playerEmbed));
}
