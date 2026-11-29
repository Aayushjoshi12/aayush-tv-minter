// api/sources.js — unified multi-source aggregator for the Live Streams
// page and the stream.html player.
//
// One call returns EVERY source that carries a match, ranked best-first,
// so the player auto-plays the top source and lists the rest as Server
// buttons. The response never names a provider — sources are identified
// only by kind/ref/quality; the site labels them Server 1, 2, 3...
//
// GET /api/sources?home=<team1>&away=<team2>
//   -> { home, away, sources: [{kind, ref, quality}], fetchedAt }
// GET /api/sources?list=1
//   -> { matches: [{home, away, league, sport, startTs, status, sources}],
//        fetchedAt }
// GET /api/sources?...&debug=1 -> + { debug: {<upstream>: {ok, ms, n} } }
//
// Source kinds:
//   tvapp     ref = numeric id, native HLS via the TVApp minter
//             /stream?id=<id> (1080p, needs the StripLoader)
//   footybite ref = numeric id, native HLS via the Footybite minter
//             /stream?id=<id> (best variant, usually 720p)
//   iframe    ref = full embed URL (StreamFree, ppv, Pitsport,
//             FlyEmbed, BINTV, DaddyLive, LiveTV)
//   hls       ref = direct .m3u8 URL (none wired yet)
//
// Ranking (best first): TVApp native 1080p, StreamFree 1080p iframe,
// Footybite native, ppv HD, Pitsport HD/UHD, FlyEmbed, BINTV,
// DaddyLive, LiveTV. Native HLS outranks iframes at the same quality
// because the site's hls.js buffer config makes it the smoothest;
// the 1080p iframe is the best non-native source.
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
//   last-resort alternate only.

const UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/157.0.0.0 Safari/537.36";

const FETCH_MS = 5000;
const CACHE_TTL_MS = 30000;

const TVAPP_API = "https://mret.balenshah.tech/tvapp-api";
const FB_API = "https://mret.balenshah.tech/footybite-api";
const STRMFREE_API = "https://strmfree.pk/api/v1/streams";
const PPV_API = "https://api.ppv.st/api/streams";
const PIT_API = "https://pitsport.st/api/v1";
const FLY_API = "https://ovogoal.pages.dev/api/v2/flyembed2.json";
const BINTV_API = "https://api.bintv.link/api/public/bintvjson";
const DADDY_HOME = "https://thedaddy.li/";
const LIVETV_WIDGET =
  "https://livetv910.me/export/webmasters.php?s=0&lang=en";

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
    "public, s-maxage=30, stale-while-revalidate=60"
  );
  res.statusCode = status;
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.end(JSON.stringify(obj));
}

// Lowercase, strip accents, keep letters+digits only.
function norm(s) {
  return String(s || "")
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]/g, "");
}

function expandAliases(text) {
  const words = String(text || "")
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean);
  const out = [];
  let i = 0;
  const multi = Object.keys(ALIASES)
    .filter((k) => k.includes(" "))
    .map((k) => [k.split(" "), ALIASES[k]])
    .sort((a, b) => b[0].length - a[0].length);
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

async function fetchText(url, ms) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), ms || FETCH_MS);
  try {
    const r = await fetch(url, {
      headers: { "User-Agent": UA, Accept: "*/*" },
      signal: ctrl.signal,
    });
    if (!r.ok) throw new Error("HTTP " + r.status);
    return await r.text();
  } finally {
    clearTimeout(t);
  }
}

async function fetchJson(url, ms) {
  const text = await fetchText(url, ms);
  return JSON.parse(text);
}

function timed(promise) {
  const t0 = Date.now();
  return promise.then(
    (v) => ({ ok: true, ms: Date.now() - t0, v }),
    (e) => ({ ok: false, ms: Date.now() - t0, error: String((e && e.message) || e) })
  );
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
      out.push({
        home: teams.home,
        away: teams.away,
        league: "",
        sport: "",
        startTs: typeof m.date === "number" ? Math.floor(m.date / 1000) : null,
        status: "live",
        src: { kind: "tvapp", ref: String(m.id), quality: "1080p" },
      });
    }
    return out;
  }
  const q =
    "?home=" + encodeURIComponent(home) + "&away=" + encodeURIComponent(away);
  const data = await fetchJson(TVAPP_API + "/find" + q);
  if (!data || !data.id) return [];
  return [
    {
      home,
      away,
      league: "",
      sport: "",
      startTs: typeof data.date === "number" ? Math.floor(data.date / 1000) : null,
      status: "live",
      src: { kind: "tvapp", ref: String(data.id), quality: "1080p" },
    },
  ];
}

async function collectFootybite(home, away, listMode) {
  const clean = (t) =>
    String(t || "")
      .replace(/^LIVE\s+/i, "")
      .replace(/\s+Watch$/i, "")
      // Titles carry the league first ("LIVE Serie A Inter vs
      // Genoa Watch") — strip it so home/away are team names.
      .replace(
        /^(Serie A|La Liga|Premier League|Ligue 1|Bundesliga|Serie B|Primeira Liga|Eredivisie|Champions League|Europa League|FA Cup|Coppa Italia|Copa del Rey|Segunda Divisi.n|Liga MX|Brasileiro|Scottish Premiership|Super League|Pro League)\s+/i,
        ""
      )
      .trim();
  if (listMode) {
    const data = await fetchJson(FB_API + "/matches");
    const arr = Array.isArray(data) ? data : data.matches || [];
    const out = [];
    for (const m of arr) {
      const teams = splitVs(clean(m.title || ""));
      if (!teams) continue;
      out.push({
        home: teams.home,
        away: teams.away,
        league: "",
        sport: "",
        startTs: typeof m.date === "number" ? Math.floor(m.date / 1000) : null,
        status: "live",
        src: { kind: "footybite", ref: String(m.id), quality: "720p" },
      });
    }
    return out;
  }
  const q =
    "?home=" + encodeURIComponent(home) + "&away=" + encodeURIComponent(away);
  const data = await fetchJson(FB_API + "/find" + q);
  if (!data || !data.id) return [];
  return [
    {
      home,
      away,
      league: "",
      sport: "",
      startTs: typeof data.date === "number" ? Math.floor(data.date / 1000) : null,
      status: "live",
      src: { kind: "footybite", ref: String(data.id), quality: "720p" },
    },
  ];
}

async function collectStreamfree() {
  const data = await fetchJson(STRMFREE_API);
  const arr = Array.isArray(data && data.streams) ? data.streams : [];
  const out = [];
  for (const s of arr) {
    const t1 = (s.team1 && s.team1.name) || "";
    const t2 = (s.team2 && s.team2.name) || "";
    if (!t1 || !t2 || !s.iframe) continue;
    out.push({
      home: t1,
      away: t2,
      league: s.league || "",
      sport: s.category || "",
      startTs: typeof s.match_timestamp === "number" ? s.match_timestamp : null,
      status: "live",
      src: { kind: "iframe", ref: String(s.iframe), quality: "1080p" },
    });
  }
  return out;
}

async function collectPpv() {
  const data = await fetchJson(PPV_API);
  const groups = Array.isArray(data && data.streams) ? data.streams : [];
  const out = [];
  for (const g of groups) {
    for (const s of g.streams || []) {
      if (!s || s.always_live || !s.iframe) continue;
      const teams = splitVs(String(s.name || "").replace(/\s+vs\.\s+/i, " vs "));
      if (!teams) continue;
      out.push({
        home: teams.home,
        away: teams.away,
        league: s.tag || g.category || "",
        sport: g.category || "",
        startTs: typeof s.starts_at === "number" && s.starts_at > 0 ? s.starts_at : null,
        status: "live",
        src: { kind: "iframe", ref: String(s.iframe), quality: "HD" },
      });
    }
  }
  return out;
}

async function collectPitsport() {
  const data = await fetchJson(PIT_API + "/live-now");
  const d = (data && data.data) || {};
  const programs = [...(d.live || []), ...(d.upcoming || [])];
  const out = [];
  const playable = [];
  for (const p of programs) {
    const title = String(p.titleText || "");
    // Only real "X vs Y" fixtures — session titles like
    // "Ricardo Tormo — Race" are not matches and are skipped.
    const teams = splitVs(title);
    if (!teams || !p.programId) continue;
    const q =
      String(p.subtitle || "").toUpperCase().startsWith("UHD") ? "UHD" : "HD";
    playable.push({ p, teams, q });
  }
  // The embed URL needs one /play call per matched program — only
  // for programs that parse as a match, at most 10 in parallel.
  const plays = await Promise.all(
    playable.slice(0, 10).map(async ({ p, teams, q }) => {
      try {
        const play = await fetchJson(
          PIT_API + "/programs/" + p.programId + "/play"
        );
        const url =
          play && play.video && play.video.embedUrl
            ? String(play.video.embedUrl)
            : null;
        if (!url) return null;
        return {
          home: teams.home,
          away: teams.away,
          league: p.footer || "",
          sport: p.competitionSlug || "",
          startTs:
            typeof p.sessionStart === "number" ? p.sessionStart : null,
          status: p.liveState === "live" ? "live" : "upcoming",
          src: { kind: "iframe", ref: url, quality: q },
        };
      } catch (e) {
        return null;
      }
    })
  );
  for (const x of plays) if (x) out.push(x);
  return out;
}

async function collectFlyembed() {
  const data = await fetchJson(FLY_API);
  const arr = Array.isArray(data) ? data : [];
  const out = [];
  for (const m of arr) {
    if (!m || !m.Team1 || !m.Team2 || !m.IframeURL) continue;
    out.push({
      home: String(m.Team1),
      away: String(m.Team2),
      league: m.League || "",
      sport: m.Sport || "",
      startTs: null,
      status: "live",
      src: { kind: "iframe", ref: String(m.IframeURL), quality: "" },
    });
  }
  return out;
}

async function collectBintv() {
  const data = await fetchJson(BINTV_API);
  const out = [];
  for (const key of ["Live Events", "Upcoming Events"]) {
    for (const ev of (data && data[key]) || []) {
      if (!ev || !ev.Name || !Array.isArray(ev.Streams) || !ev.Streams.length)
        continue;
      const teams = splitVs(String(ev.Name));
      if (!teams) continue;
      const first = ev.Streams.find((s) => s && s.Iframe);
      if (!first) continue;
      out.push({
        home: teams.home,
        away: teams.away,
        league: ev.Category || "",
        sport: ev.Category || "",
        startTs: null,
        status: key === "Live Events" ? "live" : "upcoming",
        src: { kind: "iframe", ref: String(first.Iframe), quality: "" },
      });
    }
  }
  return out;
}

async function collectDaddy() {
  const html = await fetchText(DADDY_HOME);
  const out = [];
  // Event blocks carry data-title="<emoji> <league> : <team a> vs
  // <team b> [| ...] HH:MM" and the channels showing it as
  // watch.php?id=N links right after. NOTE: the time itself
  // contains a colon ("12:30"), so the trailing time is stripped
  // BEFORE taking the text after the last ":" — taking after the
  // last colon first yields "00" and matches nothing.
  const re = /data-title="([^"]*)"/g;
  let m;
  while ((m = re.exec(html)) !== null) {
    const rawTitle = m[1].replace(/&amp;/g, "&");
    const noTime = rawTitle.replace(/\s+\d{1,2}:\d{2}\s*$/, "").trim();
    const afterColon = noTime.includes(":")
      ? noTime.slice(noTime.lastIndexOf(":") + 1)
      : noTime;
    const beforePipe = afterColon.split("|")[0].trim();
    const vsm = beforePipe.match(/(.+?)\s+vs\.?\s+(.+)/i);
    if (!vsm) continue;
    // A dash before the "vs" is a tournament label, not a team
    // ("Copa Libertadores final – Palmeiras vs Estudiantes").
    const home = vsm[1].split(/[–—-]/).pop().trim();
    const away = vsm[2].trim();
    if (!home || !away || home.length > 60 || away.length > 60) continue;
    const tail = html.slice(m.index, m.index + 6000);
    const idm = tail.match(/\/watch\.php\?id=(\d+)/);
    if (!idm) continue;
    out.push({
      home,
      away,
      league: "",
      sport: "",
      startTs: null,
      status: "live",
      src: {
        kind: "iframe",
        ref: "https://thedaddy.li/stream/stream-" + idm[1] + ".php",
        quality: "",
      },
    });
  }
  return out;
}

async function collectLivetv() {
  const html = await fetchText(LIVETV_WIDGET);
  const out = [];
  const re =
    /href="\/gowm\.php\?lid=(\d+)&(?:amp;)?eid=(\d+)"[^>]*>([^<]+)<\/a>/g;
  let m;
  while ((m = re.exec(html)) !== null) {
    const title = m[3]
      .replace(/&ndash;/g, "–")
      .replace(/&amp;/g, "&")
      .trim();
    const teams = splitVs(title);
    if (!teams) continue;
    out.push({
      home: teams.home,
      away: teams.away,
      league: "",
      sport: "",
      startTs: null,
      status: "live",
      src: {
        kind: "iframe",
        ref:
          "https://livetv910.me/gowm.php?lid=" + m[1] + "&eid=" + m[2],
        quality: "",
      },
    });
  }
  return out;
}

// Rank order: native 1080p, 1080p iframe, native 720p, HD iframe,
// unknown-quality iframes, gated/last-resort iframes.
const RANK = {
  tvapp: 0,
  streamfree: 1,
  footybite: 2,
  ppv: 3,
  pitsport: 4,
  flyembed: 5,
  bintv: 6,
  daddy: 7,
  livetv: 8,
};

function rankKey(entry, tag) {
  return RANK[tag] != null ? RANK[tag] : 9;
}

function dedupeSources(list) {
  const seen = new Set();
  const out = [];
  for (const s of list) {
    const k = s.kind + "|" + s.ref;
    if (seen.has(k)) continue;
    seen.add(k);
    out.push(s);
  }
  return out;
}

// Two team names refer to the same team when one normalized form
// contains the other ("deportivo" vs "deportivo la coruna") or
// when every word of one appears in the other ("inter" vs
// "internazionale milano"). Either direction counts.
function namesMatch(a, b) {
  const na = norm(a);
  const nb = norm(b);
  if (!na || !nb) return false;
  if (na === nb) return true;
  return titleHasTeam(na, b) || titleHasTeam(nb, a);
}

// Strip emoji / flags from a team name for display
// ("deportivo la coruña 🇪🇸" -> "deportivo la coruña").
function cleanName(s) {
  return String(s || "")
    .replace(/[\p{Extended_Pictographic}\uFE0F]/gu, "")
    .replace(/\s+/g, " ")
    .trim();
}

// --- cache ---------------------------------------------------------
let cache = { key: "", ts: 0, data: null };

module.exports = async (req, res) => {
  if (req.method === "OPTIONS") {
    cors(res);
    res.statusCode = 204;
    res.end();
    return;
  }
  const q = req.query || {};
  const debug = q.debug === "1" || q.debug === 1;
  const listMode = q.list === "1" || q.list === 1;
  const home = String(q.home || "").trim();
  const away = String(q.away || "").trim();

  if (!listMode && (!home || !away)) {
    json(res, 400, {
      error: "Pass ?home=<team1>&away=<team2>, or ?list=1 for all matches.",
    });
    return;
  }

  const cacheKey = listMode
    ? "list"
    : "single|" + norm(expandAliases(home)) + "|" + norm(expandAliases(away));
  const now = Date.now();
  if (cache.data && cache.key === cacheKey && now - cache.ts < CACHE_TTL_MS) {
    json(res, 200, cache.data);
    return;
  }

  const jobs = [];
  const add = (tag, fn) => jobs.push(timed(fn()).then((r) => ({ tag, ...r })));
  if (listMode) {
    add("tvapp", () => collectTvapp("", "", true));
    add("footybite", () => collectFootybite("", "", true));
  } else {
    add("tvapp", () => collectTvapp(home, away, false));
    add("footybite", () => collectFootybite(home, away, false));
  }
  add("streamfree", collectStreamfree);
  add("ppv", collectPpv);
  add("pitsport", collectPitsport);
  add("flyembed", collectFlyembed);
  add("bintv", collectBintv);
  add("daddy", collectDaddy);
  add("livetv", collectLivetv);

  const results = await Promise.all(jobs);
  const dbg = {};
  const all = [];
  for (const r of results) {
    dbg[r.tag] = {
      ok: r.ok,
      ms: r.ms,
      n: r.ok && Array.isArray(r.v) ? r.v.length : 0,
      error: r.ok ? undefined : r.error,
    };
    if (r.ok && Array.isArray(r.v)) {
      for (const e of r.v) all.push({ ...e, _tag: r.tag });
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
      let m = matches.find(
        (mm) =>
          (namesMatch(mm.home, e.home) && namesMatch(mm.away, e.away)) ||
          (namesMatch(mm.home, e.away) && namesMatch(mm.away, e.home))
      );
      if (!m) {
        m = {
          home: cleanName(e.home),
          away: cleanName(e.away),
          league: e.league || "",
          sport: e.sport || "",
          startTs: e.startTs || null,
          status: e.status || "live",
          sources: [],
          _rank: [],
          _nh: norm(e.home),
          _na: norm(e.away),
        };
        matches.push(m);
      }
      if (!m.league && e.league) m.league = e.league;
      if (!m.sport && e.sport) m.sport = e.sport;
      if (!m.startTs && e.startTs) m.startTs = e.startTs;
      if (e.status === "live") m.status = "live";
      m.sources.push(e.src);
      m._rank.push(rankKey(e, e._tag));
    }
    const outMatches = matches
      .map((m) => {
        const order = m.sources
          .map((s, i) => ({ s, r: m._rank[i] }))
          .sort((a, b) => a.r - b.r)
          .map((x) => x.s);
        const sources = dedupeSources(order);
        delete m._rank;
        delete m._nh;
        delete m._na;
        return { ...m, sources };
      })
      .filter((m) => m.sources.length > 0)
      .sort((a, b) => (a.startTs || 0) - (b.startTs || 0));
    out = { matches: outMatches, fetchedAt: new Date().toISOString() };
  } else {
    const hits = all.filter((e) => {
      const title = e.home + " vs " + e.away;
      if (titleMatches(title, home, away)) return true;
      // Also match on the normalized pair directly (covers
      // "Deportivo" vs "Deportivo La Coruna" style differences).
      return (
        (norm(e.home) === eh || titleHasTeam(norm(e.home), home) || titleHasTeam(eh, e.home)) &&
        (norm(e.away) === ea || titleHasTeam(norm(e.away), away) || titleHasTeam(ea, e.away))
      );
    });
    const ordered = hits
      .map((e) => ({ src: e.src, r: rankKey(e, e._tag) }))
      .sort((a, b) => a.r - b.r)
      .map((x) => x.src);
    out = {
      home,
      away,
      sources: dedupeSources(ordered),
      fetchedAt: new Date().toISOString(),
    };
  }
  if (debug) out.debug = dbg;
  cache = { key: cacheKey, ts: now, data: out };
  json(res, 200, out);
};
