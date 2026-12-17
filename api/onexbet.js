// api/onexbet.js — 1xBet scores proxy for the Aayush TV scoreboard.
//
// The 1xBet lite mirror's service-api answers a plain GET with
// browser-like headers (no key, no login) — captured from the user's
// Chrome via the Muse Network Inspector, 17 Nov 2026. The dynamic
// `x-hd` header the browser sends is NOT needed (the endpoint
// answers 200 without it) and is never reproduced here.
//
// A browser on aayushlife.live cannot call the mirror directly
// (no Access-Control-Allow-Origin), so this function fetches it
// server-side and returns a small normalized JSON with CORS *.
//
// GET /api/onexbet (default: NPL)
//   -> { source: "1xbet", league: "Nepal Premier League",
//        mirror, fetchedAt, games: [...] }
//   NPL games come from main-line-feed/v3/leftMenuSports with
//   selectedMs for champ 2791573 ("Nepal. Premier league",
//   sport 66 = Cricket). Live scores are merged in from
//   main-live-feed/v3/topGamesByStat when the game is featured
//   there, and from the game's own scores object when present.
//   game: { id, league, home, away, homeScore, awayScore,
//           status, minute, clock, startTs, format }
//   status: "upcoming" | "live" | "FT". Cricket has no minutes;
//   the clock carries 1xBet's status line ("Event in progress").
//
//   LIVE-SCORE GAP (found 17 Nov 2026 ~17:05 NPT): once a game
//   goes live it LEAVES leftMenuSports, and it is not featured
//   in topGamesByStat either — so during play the strip showed
//   no live score at all. Fix: live scores are merged in from
//   the NPL official site's public API,
//   https://nplcricketleague.com/api/live-scores.php
//   (no CORS header, so it is fetched server-side here, same
//   pattern as 1xBet). That API lists only live/recent matches
//   (source: ESPN), so 1xBet stays the fixtures source and the
//   official API supplies the live score, matched by team name.
//   If the official fetch fails, the 1xBet list is returned
//   unchanged — the merge never breaks the fixtures.
// GET /api/onexbet?mode=featured
//   -> Top Games, all sports (the live list grouped by sport,
//   up to 2 per sport, plus the featured list, capped at 12).
// GET /api/onexbet?mode=search&q=<text>
//   -> { games: [...], detail: {...} | null, q }
//   Numeric q = a 1xBet game ID: the live list is searched by id
//   and the hit is enriched with live gameInfo (venue, weather,
//   format, constId). Text q = team/league name: live games
//   (games1x2) plus the NPL and UEFA fixtures the scoreboard
//   already knows, plus the upcoming fixtures of the known big
//   leagues and the known other-sport leagues below (their champ
//   ids are read from the line feed, which has no general search
//   — a league joins the list only when its champ id is verified
//   live). A tap on a search row calls the same mode with that
//   game's id to get its full detail.
// GET /api/onexbet?debug=1 (DEBUG_TOKEN env + x-debug-token /
//   ?debug_token= required, else ignored)
//   -> + { tried: [mirrors attempted] }
//
// The mirror host rotates and dies without notice (both hosts
// below the line closed connections from every egress on
// 17 Dec 2026, blanking Top Games). Permanent resolver: a
// candidate list (stable geo-multilink first, then verified
// lite mirrors, then the dead pair in case they revive), the
// last winning host cached and tried first, automatic failover
// across candidates, redirect discovery of a replacement
// 1xlite-* host when every candidate fails, and an env override
// (ONEXBET_EXTRA_MIRRORS, comma-separated hosts/URLs) so a
// future host can be added with no code push.
const MIRROR_CANDIDATES = [
  "https://1-x-bet.com",
  "https://1xlite-49931.com",
  "https://1xlite-32476.com",
  "https://1xlite-6229051.com",
  "https://1xlite-6428119.com",
];
function envMirrors() {
  try {
    return String(process.env.ONEXBET_EXTRA_MIRRORS || "")
      .split(",").map((x) => x.trim()).filter(Boolean)
      .map((x) => (/^https?:\/\//.test(x) ? x : "https://" + x).replace(/\/$/, ""));
  } catch (e) { return []; }
}
let WINNING_MIRROR = null;
let DISCOVERED = { at: 0, hosts: [] };
function orderedMirrors() {
  const all = [...envMirrors(), ...MIRROR_CANDIDATES, ...DISCOVERED.hosts];
  const seen = new Set(), out = [];
  for (const m of all) { if (!seen.has(m)) { seen.add(m); out.push(m); } }
  if (WINNING_MIRROR && out.includes(WINNING_MIRROR))
    return [WINNING_MIRROR, ...out.filter((m) => m !== WINNING_MIRROR)];
  return out;
}
const MIRRORS = MIRROR_CANDIDATES;
// When every candidate fails, ask the stable multilink / known
// hosts where they redirect now and harvest any 1xlite-* host
// from the redirect chain or page — a move announced by
// redirect heals with no push. Public pages only, no login.
async function discoverMirrors() {
  if (Date.now() - DISCOVERED.at < 10 * 60 * 1000) return DISCOVERED.hosts;
  const seeds = ["https://1-x-bet.com/", ...MIRROR_CANDIDATES.map((m) => m + "/")];
  const found = new Set();
  await Promise.all(seeds.map(async (seed) => {
    try {
      const ctrl = new AbortController();
      const t = setTimeout(() => ctrl.abort(), 6000);
      const r = await fetch(seed, { headers: { "User-Agent": UA }, redirect: "manual", signal: ctrl.signal });
      clearTimeout(t);
      const loc = r.headers.get("location") || "";
      const text = loc + " " + (await r.text().catch(() => "")).slice(0, 200000);
      for (const m of text.matchAll(/1xlite-[a-z0-9-]+\.(?:com|pro|top|bar|world|today)/gi))
        found.add("https://" + m[0].toLowerCase());
    } catch (e) {}
  }));
  const hosts = [...found].filter((h) => !MIRROR_CANDIDATES.includes(h)).slice(0, 4);
  DISCOVERED = { at: Date.now(), hosts };
  return hosts;
}

// Champ 2791573 = Nepal Premier League (cricket, sport 66).
// selectedMs values are the same ones the 1xBet line page sends
// when the NPL page is open (captured 17 Nov 2026).
const NPL_CHAMP_ID = 2791573;
const NPL_MENU_PARAMS =
  "country=130&fcountry=130&gr=909&lng=en&ref=1" +
  "&selectedMs=1.66.2791573,2.66.2791573,10.66.2791573";

const TOP_PARAMS =
  "cfView=3&country=130&fcountry=130&gr=909&lng=en&ref=1";

// NPL official live-scores API (public JSON, source: ESPN).
// No Access-Control-Allow-Origin, so it is fetched server-side.
const NPL_LIVE_URL = "https://nplcricketleague.com/api/live-scores.php";
const NPL_LIVE_REFERER = "https://nplcricketleague.com/";

const UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/157.0.0.0 Safari/537.36";

const TIMEOUT_MS = 10000;
const MAX_GAMES = 12;

function cors(res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "*");
}

function json(res, status, obj) {
  cors(res);
  // 1s strip polling: keep the edge cache tiny (2s) so a poll
  // almost always sees a fresh upstream fetch. This hammers
  // 1xBet/NPL harder than the old 10s cache — acceptable for
  // one live match, revisit if 1xBet starts throttling.
  res.setHeader(
    "Cache-Control",
    status>=400 ? "no-store" : "public, max-age=0, s-maxage=2, stale-while-revalidate=5"
  );
  res.statusCode = status;
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.end(JSON.stringify(obj));
}

function headersFor(base, refererPath) {
  return {
    "User-Agent": UA,
    Accept: "application/json, text/plain, */*",
    "Accept-Language": "en-US,en;q=0.9",
    Referer: base + refererPath,
    "x-app-n": "__BETTING_APP__",
    "x-svc-source": "__BETTING_APP__",
    "x-requested-with": "XMLHttpRequest",
  };
}

async function fetchJson(base, path, refererPath) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), TIMEOUT_MS);
  try {
    const r = await fetch(base + path, {
      headers: headersFor(base, refererPath),
      signal: ctrl.signal,
    });
    if (!r.ok) throw new Error("HTTP " + r.status);
    return await r.json();
  } finally {
    clearTimeout(t);
  }
}

// --- featured mode (topGamesByStat) -------------------------------

function statusOf(scores) {
  if (!scores) return { status: "?", minute: null };
  const timer = scores.timer || {};
  let minute = null;
  if (typeof timer.timeSec === "number") {
    minute = Math.min(Math.floor(timer.timeSec / 60), 120);
  }
  if (minute === null) {
    const line = String(scores.statusLineStr || "").split(" ");
    const n = parseInt(line[0], 10);
    minute = Number.isFinite(n) ? n : null;
  }
  const line = String(scores.statusLineStr || "").toLowerCase();
  if (
    line.includes("half time") ||
    line.includes("half-time")
  )
    return { status: "HT", minute };
  if (line.includes("full time") || line.includes("finished"))
    return { status: "FT", minute };
  // Period labels are sport-specific: only football has halves.
  // A bare period number means different things per sport
  // (basketball Q2, volleyball 2nd set, esports 1st map), so the
  // feed's own period name is the label whenever it exists —
  // "2nd set", "4th quarter", "1st map" — and the bare number is
  // only a fallback when the feed sends no name at all.
  const period = scores.currentPeriod;
  const pname = String(scores.currentPeriodName || "");
  const pl = pname.toLowerCase();
  if (pl.includes("extra")) return { status: "ET", minute };
  if (pl.includes("1st half")) return { status: "1H", minute };
  if (pl.includes("2nd half")) return { status: "2H", minute };
  if (pl.includes("penalt")) return { status: "PEN", minute };
  // The break itself: some games carry "Half-time" as the period
  // name while the status line says something else — normalise it
  // to HT (the page shows a ticking clock otherwise, and the
  // detail panel keys off "HT"), same for a finished game.
  if (pl.includes("half-time") || pl.includes("half time")) return { status: "HT", minute };
  if (pl.includes("full-time") || pl.includes("full time") || pl.includes("finished")) return { status: "FT", minute };
  if (pname) return { status: pname, minute };
  if (period === 1) return { status: "1H", minute };
  if (period === 2) return { status: "2H", minute };
  if (period === 3 || period === 4) return { status: "ET", minute };
  return { status: "?", minute };
}

// Sport + per-period scores carried through normalization. The
// live entry carries sport {id, name} (1 Football, 3 Basketball,
// 6 Volleyball, 40 Esports, 66 Cricket...) and scores carry
// periodScoresStr ("25-17,9-7" — per-set / per-quarter /
// per-map scores). The page shows the period row from these;
// football and cricket are excluded there (halves carry no
// scores; cricket has its own innings display).
function sportOf(g) {
  const sp = (g && g.sport) || null;
  return {
    sportId: sp && typeof sp.id === "number" ? sp.id : null,
    sportName: sp && sp.name ? String(sp.name) : null,
  };
}

function periodInfo(scores) {
  if (!scores) return { periodScoresStr: null, currentPeriodName: null };
  return {
    periodScoresStr: scores.periodScoresStr
      ? String(scores.periodScoresStr)
      : null,
    currentPeriodName: scores.currentPeriodName
      ? String(scores.currentPeriodName)
      : null,
  };
}

// 1xBet live cricket: the score (with wickets) and the overs live
// in scores.extendedScore — wicketScore "80/0", innsStats.overStr
// "5.1". chronoLine is empty for cricket, so this object is the
// ONLY 1xBet source for a live cricket score. The overs are
// cricket's timer on 1xBet (no ticking seconds clock like football).
function cricketLive(scores) {
  const ext = scores && scores.extendedScore;
  const wk = ext && ext.cricketScore && ext.cricketScore.wicketScore;
  if (!wk || wk.opponent1 === undefined || wk.opponent2 === undefined) return null;
  const inns = ext.innsStats || {};
  // Innings break (isBreak / "Half-time"): the overs read 0.0
  // for the innings that hasn't started — say so plainly
  // instead of showing "0.0 ov".
  let clock = inns.overStr ? String(inns.overStr) + " ov" : null;
  if (scores && scores.isBreak) clock = "Innings break";
  else {
    const pn = String(scores.currentPeriodName || "");
    if (pn === "1st innings" || pn === "2nd innings")
      clock = pn + " · " + clock;
  }
  return {
    home: String(wk.opponent1),
    away: String(wk.opponent2),
    clock,
  };
}

// Current-innings run rate, from the scorecard JSON string in
// scores.statistic.main.InningsStatistic ("13,62" -> "13.62").
// Individual batsman/bowler names are NOT in this payload
// (names are null, only player ids), so no scorecard names.
function cricketRunRate(scores) {
  try {
    const main = scores && scores.statistic && scores.statistic.main;
    const raw = main && main.InningsStatistic;
    if (!raw) return null;
    const data = JSON.parse(raw);
    const st = data && Array.isArray(data.St) ? data.St[0] : null;
    const rr = st && st.RR ? String(st.RR).replace(",", ".") : "";
    return rr ? rr : null;
  } catch (e) {
    return null;
  }
}

// Raw cricket detail carried through normalization; the target
// is computed in gameDetail, where the format is known.
function cricketRaw(scores) {
  const ext = scores && scores.extendedScore;
  const inns = (ext && ext.innsStats) || {};
  return {
    isBreak: scores ? scores.isBreak === true : false,
    team: typeof inns.team === "number" ? inns.team : null,
    overStr: inns.overStr ? String(inns.overStr) : null,
    runRate: cricketRunRate(scores),
  };
}

// --- NPL scorecard (Cricinfo-style detail, Advanced) -----------------
// 1xBet's own feed carries NO batsman or bowler names (its
// InningsStatistic payload has player ids only, names null), so
// the scorecard comes from the NPL official API instead — the
// same source the scoreboard already uses as its fallback.
// Its `live` block names the striker / non-striker, the current
// bowler, partnership, last wicket, run rate and last over, and
// the scorecard carries the full batting + bowling card of the
// innings in progress. Non-NPL cricket has no such source, so
// it keeps the 1xBet-only rows and shows no scorecard.
let nplRawCache = { ts: 0, data: null };
async function fetchNplRaw() {
  const now = Date.now();
  if (nplRawCache.data && now - nplRawCache.ts < 10000)
    return nplRawCache.data;
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), TIMEOUT_MS);
  try {
    const r = await fetch(NPL_LIVE_URL, {
      headers: {
        "User-Agent": UA,
        Accept: "application/json, text/plain, */*",
        Referer: NPL_LIVE_REFERER,
      },
      signal: ctrl.signal,
    });
    if (!r.ok) return null;
    const data = await r.json();
    nplRawCache = { ts: now, data };
    return data;
  } catch (e) {
    return null;
  } finally {
    clearTimeout(t);
  }
}

function nplScorecard(data, home, away) {
  if (!data || typeof data !== "object") return null;
  const norm = (s) =>
    String(s || "")
      .toLowerCase()
      .replace(/[^a-z]/g, "");
  const matches = (data && data.matches) || [];
  for (const m of matches) {
    if (!m || m.status !== "live") continue;
    const teams = new Set([norm(m.team1), norm(m.team2)]);
    if (teams.has("") || !teams.has(norm(home)) || !teams.has(norm(away)))
      continue;
    const live = m.live || {};
    const batters = live.batters || [];
    if (!Array.isArray(batters) || !batters.length) return null;
    const bat = (b) => ({
      name: String(b.name || ""),
      runs: String(b.runs ?? ""),
      balls: String(b.balls ?? ""),
      fours: String(b.fours ?? ""),
      sixes: String(b.sixes ?? ""),
      sr: String(b.sr ?? ""),
      dismissal: String(b.dismissal || ""),
    });
    const bowl = (b) => ({
      name: String(b.name || ""),
      overs: String(b.overs ?? ""),
      maidens: String(b.maidens ?? ""),
      runs: String(b.runs ?? ""),
      wickets: String(b.wickets ?? ""),
      econ: String(b.econ ?? ""),
    });
    let striker = null;
    let nonStriker = null;
    for (const b of batters) {
      if (!b || typeof b !== "object") continue;
      if (b.striker === true) striker = bat(b);
      else if (b.striker === false) nonStriker = bat(b);
    }
    let bowler = null;
    for (const b of live.bowlers || []) {
      if (b && typeof b === "object" && b.current === true) {
        bowler = bowl(b);
        break;
      }
    }
    const lw = live.lastWicket || {};
    const inns = ((m.scorecard || {}).innings) || [];
    const cur = inns.length ? inns[inns.length - 1] : {};
    const batting = ((cur.batting || []).filter(
      (b) => b && b.name
    )).map(bat);
    for (const b of batting) {
      if (striker && b.name === striker.name) b.onStrike = true;
      else if (nonStriker && b.name === nonStriker.name)
        b.onStrike = false;
    }
    return {
      statusText: String(m.statusText || ""),
      striker,
      nonStriker,
      bowler,
      partnership: String(live.partnership || ""),
      lastWicket: lw.name
        ? {
            name: String(lw.name || ""),
            runs: String(lw.runs ?? ""),
            balls: String(lw.balls ?? ""),
            dismissal: String(lw.dismissal || ""),
            fow: String(lw.fow ?? ""),
            over: String(lw.over ?? ""),
          }
        : null,
      crr: String(live.crr || ""),
      lastOver: String(live.lastOver || ""),
      batting,
      bowling: ((cur.bowling || []).filter(
        (b) => b && b.name
      )).map(bowl),
    };
  }
  return null;
}

function parseRuns(v) {
  if (typeof v === "number") return v;
  if (typeof v === "string") {
    const n = parseInt(v.split("/")[0], 10);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

// Chasing target for a limited-overs cricket game: the team
// batting second needs first-innings + 1. Only when the format
// is limited-overs (Tests have no fixed target this way) and
// team 2 is batting. Balls left from the format's total.
function addCricketTarget(out) {
  const c = out.cricket;
  if (!c) return;
  const fmt = String(out.format || "");
  const limited =
    fmt.includes("T20") ||
    fmt.includes("T10") ||
    fmt.includes("ODI") ||
    fmt.includes("One Day") ||
    fmt.includes("Hundred");
  if (!limited || (c.team !== 2 && c.team !== 1)) return;
  const first = parseRuns(c.team===2?out.homeScore:out.awayScore);
  const second = parseRuns(c.team===2?out.awayScore:out.homeScore);
  if (first == null || second == null) return;
  c.target = first + 1;
  c.need = Math.max(0, c.target - second);
  const totalBalls = fmt.includes("T20")
    ? 120
    : fmt.includes("T10")
      ? 60
      : fmt.includes("ODI") || fmt.includes("One Day")
        ? 300
        : fmt.includes("Hundred")
          ? 100
          : null;
  if (totalBalls != null && c.overStr) {
    const parts = String(c.overStr).split(".");
    const bowled =
      (parseInt(parts[0], 10) || 0) * 6 + (parseInt(parts[1], 10) || 0);
    c.ballsLeft = Math.max(0, totalBalls - bowled);
  }
}

// Live match stats (1xBet's own table): cards, corners,
// attacks, possession, shots, xG, saves, subs... The list
// varies by game — some games carry 15 stats, others 4, and
// fouls are not in it. Rendered in the detail card, in this
// order first (the ones people ask for), then the rest as 1xBet
// sends them.
function tabloStats(scores) {
  const t = scores && scores.tabloStats;
  const arr =
    t && Array.isArray(t["0"]) ? t["0"] : Array.isArray(t) ? t : null;
  if (!arr) return null;
  const order = [
    "Yellow cards", "Red card", "Corner", "Fouls",
    "Attacks", "Dangerous attacks", "Possession %",
    "Shots on target", "Shots off target", "xG", "Saves",
    "Penalty", "Substitutions", "Key Passes",
    "Passing Accuracy %", "Crosses",
  ];
  const list = arr
    .filter((x) => x && x.name != null)
    .map((x) => ({
      name: String(x.name),
      home: String(x.s1 === undefined || x.s1 === null ? "" : x.s1),
      away: String(x.s2 === undefined || x.s2 === null ? "" : x.s2),
    }));
  list.sort((a, b) => {
    const ia = order.indexOf(a.name);
    const ib = order.indexOf(b.name);
    return (ia === -1 ? 99 : ia) - (ib === -1 ? 99 : ib);
  });
  return list.length ? list : null;
}

function teamKey(home, away) {
  const norm = (v) => String(v || "").toLowerCase().replace(/[^a-z]/g, "");
  return norm(home) + "|" + norm(away);
}

function normalizeFeatured(g) {
  const o1 = g.opponent1 || {};
  const o2 = g.opponent2 || {};
  const home = o1.fullName || "";
  const away = o2.fullName || "";
  const id = g.id || g.mainGameId;
  if (!home || !away || !id) return null;
  const scores = g.scores || {};
  const { status, minute } = statusOf(scores);
  const hs = scores.scoreOpp1;
  const as = scores.scoreOpp2;
  const ck = cricketLive(scores);
  const sp = sportOf(g);
  const pi = periodInfo(scores);
  // statusOf reports the period — "1H"/"2H"/"ET"/"PEN" for
  // football, the feed's own period name ("2nd set", "4th
  // quarter", "1st map") for other sports — but the site only
  // renders the ticking clock for status "live", so a live game
  // reported as "2H" showed a frozen minute instead of a
  // ticking timer (found 17 Nov 2026). In-play periods are all
  // "live" here; the period is kept separately for the label.
  const period = status;
  const hasScore =
    typeof hs === "number" || typeof as === "number" || Boolean(ck);
  const liveStatus =
    status === "FT" || status === "HT"
      ? status
      : hasScore
        ? "live"
        : status;
  return {
    id: String(id),
    league: (g.liga && g.liga.name) || "Unknown",
    home,
    away,
    homeScore: ck ? ck.home : (typeof hs === "number" ? hs : null),
    awayScore: ck ? ck.away : (typeof as === "number" ? as : null),
    status: liveStatus,
    period,
    minute,
    sport: sp.sportName,
    sportId: sp.sportId,
    periodScoresStr: pi.periodScoresStr,
    currentPeriodName: pi.currentPeriodName,
    clock: (ck && ck.clock) || scores.statusLineStr || "",
    startTs: typeof g.startTs === "number" ? g.startTs : null,
    format: "",
    timerSec: (scores.timer && typeof scores.timer.timeSec === "number") ? scores.timer.timeSec : null,
    stats: tabloStats(scores),
    cricket: ck ? cricketRaw(scores) : null,
    // Stream: the raw live entry carries video {enabled, id} —
    // the id is the DR_ id the minter mints from (same as the
    // Discord bot's Watch link). Added 27 Nov 2026 for the
    // site Scoreboard page; null when no stream exists.
    videoId: (g.video && g.video.id) ? String(g.video.id) : null,
  };
}

async function featuredGames(base) {
  const data = await fetchJson(
    base,
    "/service-api/main-live-feed/v3/topGamesByStat?" + TOP_PARAMS,
    "/en/live/football"
  );
  if (!Array.isArray(data)) throw new Error("unexpected body");
  return data.map(normalizeFeatured).filter(Boolean);
}

// Raw live lists for the Discord bot (mode=raw): the bot's tick
// reads the mirror directly from the VM, and the mirror
// black-holes the VM's IP for hours at a time — while Vercel's
// egress still reaches it. The bot falls back to this endpoint
// when its direct fetch fails, so its panel keeps ticking.
// Returns the two lists UN-normalized (the bot's own detail
// builder consumes the raw games1x2 shape). Same two parallel
// fetches as searchGames, each capped at 5s; throws when both
// legs fail so the caller tries the next mirror.
async function rawLive(base) {
  function leg(p) {
    return Promise.race([
      p,
      new Promise((res) => setTimeout(() => res(null), 5000)),
    ]);
  }
  const [liveData, featData] = await Promise.all([
    leg(
      fetchJson(
        base,
        "/service-api/main-live-feed/v3/games1x2?cfView=3&count=50&country=130&fcountry=130&gr=909&grMode=4&lng=en&ref=1",
        "/en/live/football"
      ).catch(() => null)
    ),
    leg(
      fetchJson(
        base,
        "/service-api/main-live-feed/v3/topGamesByStat?" + TOP_PARAMS,
        "/en/live/football"
      ).catch(() => null)
    ),
  ]);
  if (!Array.isArray(liveData) && !Array.isArray(featData))
    throw new Error("raw live lists failed");
  return {
    games1x2: Array.isArray(liveData) ? liveData : [],
    top: Array.isArray(featData) ? featData : [],
  };
}

// Top Games, all sports: the featured list (topGamesByStat) is
// football-only in practice, so the board's "all sports" section
// is built from the live list instead — up to 2 live games per
// sport, then the featured games fill what is left, capped at 12.
// A busy hour can still push a sport out of the live list's
// first 50 (the endpoint's max) — that cap is upstream, not
// fixable here.
const TOP_PER_SPORT = 2;
const TOP_MAX_GAMES = 12;

async function topGames(base) {
  // Both legs run in parallel: sequential, a hung leg cost the
  // whole mode 10s + 10s = 20s (the mirror intermittently hangs
  // Vercel's requests while answering other IPs in ~1s), and the
  // page gives up after 8s — so a sequential 20s failure always
  // looked like an empty board. Each leg also gets its own 5s cap:
  // Promise.allSettled alone is not enough, because it still waits
  // for the hung leg to hit its 10s abort. If BOTH legs fail or
  // time out, throw (the caller then tries the next mirror) — an
  // empty array used to be returned here, which the caller read
  // as "no games" and never fell through to the second mirror.
  function leg(p) {
    return Promise.race([
      p,
      new Promise((res) => setTimeout(() => res(null), 5000)),
    ]);
  }
  const [live, feat] = await Promise.all([
    leg(
      fetchJson(
        base,
        "/service-api/main-live-feed/v3/games1x2?cfView=3&count=50&country=130&fcountry=130&gr=909&grMode=4&lng=en&ref=1",
        "/en/live/football"
      )
        .then((data) =>
          Array.isArray(data) ? data.map(normalizeFeatured).filter(Boolean) : []
        )
        .catch(() => null)
    ),
    leg(featuredGames(base).catch(() => null)),
  ]);
  if (live === null && feat === null)
    throw new Error("topGames: both feeds failed");
  const liveGames = live || [];
  const featGames = feat || [];
  const perSport = {};
  const picked = [];
  for (const g of liveGames) {
    if (g.status !== "live" && g.status !== "HT") continue;
    const key =
      g.sportId != null
        ? String(g.sportId)
        : g.sport || "other";
    perSport[key] = (perSport[key] || 0) + 1;
    if (perSport[key] <= TOP_PER_SPORT) picked.push(g);
    if (picked.length >= TOP_MAX_GAMES) break;
  }
  const out = [];
  const seen = new Set();
  for (const g of [...picked, ...featGames.filter(g=>g && (g.status==="live"||g.status==="HT"))]) {
    if (!g || seen.has(g.id)) continue;
    seen.add(g.id);
    out.push(g);
    if (out.length >= TOP_MAX_GAMES) break;
  }
  return out;
}

// --- NPL mode ------------------------------------------------------

function findNplGames(menu) {
  // menu = [{ menuSectionId, sports: [{ ligas: [{ id, games }] }] }]
  if (!Array.isArray(menu)) return null;
  for (const section of menu) {
    const sports = (section && section.sports) || [];
    for (const sport of sports) {
      const ligas = (sport && sport.ligas) || [];
      for (const liga of ligas) {
        if (liga && liga.id === NPL_CHAMP_ID) {
          return Array.isArray(liga.games) ? liga.games : [];
        }
      }
    }
  }
  return null;
}

function normalizeNpl(g, liveById, liveByName) {
  const o1 = g.opponent1 || {};
  const o2 = g.opponent2 || {};
  const home = o1.fullName || "";
  const away = o2.fullName || "";
  const id = g.id || g.mainGameId;
  if (!home || !away || !id) return null;
  // Live scores: the game's own scores object when present,
  // else the live-feed copy merged by game id — or by team name,
  // because a live game's id differs from its line game's id.
  const liveCopy =
    (liveById && liveById[String(id)]) ||
    (liveByName && liveByName[teamKey(home, away)]);
  const scores = g.scores || (liveCopy && liveCopy.scores) || null;
  const startTs = typeof g.startTs === "number" ? g.startTs : null;
  const nowSec = Math.floor(Date.now() / 1000);
  let status = "upcoming";
  let clock = "";
  let minute = null;
  if (scores) {
    const s = statusOf(scores);
    minute = s.minute;
    clock = scores.statusLineStr || "";
    if (s.status === "FT") status = "FT";
    else status = "live";
  } else if (startTs && startTs <= nowSec) {
    status = "live";
    clock = "Live";
  }
  const hs = scores ? scores.scoreOpp1 : null;
  const as = scores ? scores.scoreOpp2 : null;
  const ck = scores ? cricketLive(scores) : null;
  const pi = periodInfo(scores);
  if (ck && ck.clock) clock = ck.clock;
  const info = g.matchInfoObj || {};
  // Stream id: the raw entry's video {enabled, id}, else the
  // live-feed copy's (same DR_ id the bot's Watch link uses).
  const vid = (g.video && g.video.id) || (liveCopy && liveCopy.video && liveCopy.video.id) || null;
  return {
    id: String(id),
    league: "Nepal Premier League",
    home,
    away,
    homeScore: ck ? ck.home : (typeof hs === "number" ? hs : null),
    awayScore: ck ? ck.away : (typeof as === "number" ? as : null),
    status,
    minute,
    sport: "Cricket",
    sportId: 66,
    periodScoresStr: pi.periodScoresStr,
    currentPeriodName: pi.currentPeriodName,
    clock,
    startTs,
    format: info.matchFormat || "T20",
    timerSec: (scores && scores.timer && typeof scores.timer.timeSec === "number") ? scores.timer.timeSec : null,
    stats: tabloStats(scores),
    videoId: vid ? String(vid) : null,
  };
}

async function nplGames(base) {
  const referer = "/en/line/cricket/2791573-nepal-premier-league";
  const [menu, live, official] = await Promise.all([
    fetchJson(
      base,
      "/service-api/main-line-feed/v3/leftMenuSports?" + NPL_MENU_PARAMS,
      referer
    ),
    fetchJson(
      base,
      "/service-api/main-live-feed/v3/topGamesByStat?" + TOP_PARAMS,
      "/en/live/football"
    ).catch(() => null),
    nplLiveGames(),
  ]);
  // Champ absent from the menu = season over / no fixtures
  // listed (11 Dec 2026: NPL champ 2791573 gone from
  // leftMenuSports, official API stale since 5 Nov). That is an
  // empty fixtures list, not an outage: throwing here made the
  // default mode 502 (scoreboard feed-trouble banner + empty
  // NPL) while search/featured, which never need the champ,
  // kept working. Live/official merges below still run.
  const raw = findNplGames(menu) || [];
  const liveById = {};
  const liveByName = {};
  if (Array.isArray(live)) {
    for (const g of live) {
      const id = g.id || g.mainGameId;
      if (id) liveById[String(id)] = g;
      const h = (g.opponent1 || {}).fullName;
      const a = (g.opponent2 || {}).fullName;
      if (h && a) liveByName[teamKey(h, a)] = g;
    }
  }
  const games = raw.map((g) => normalizeNpl(g, liveById, liveByName)).filter(Boolean);
  // A live NPL game that left the line menu still shows up in the
  // featured live feed — add it from 1xBet directly (by league
  // name), so the strip can carry the 1xBet score, not just the
  // official one. Verified live 17 Nov 2026: a T10 cricket game
  // in topGamesByStat carried wicketScore + overStr.
  if (Array.isArray(live)) {
    for (const lg of live) {
      const lname = String((lg.liga && lg.liga.name) || "").toLowerCase();
      if (!lname.includes("nepal")) continue;
      const fg = normalizeFeatured(lg);
      if (!fg || !games.some((g) => sameTeams(g, fg))) games.push(fg);
    }
  }
  // Merge official live scores — but 1xBet wins: only overlay the
  // official score when the game has no 1xBet live score yet.
  // Live games first, then upcoming by kickoff.
  let usedOfficial = false;
  if (Array.isArray(official)) {
    for (const og of official) {
      const twin = games.find((g) => sameTeams(g, og));
      if (twin) {
        if (twin.homeScore == null && twin.awayScore == null) {
          twin.homeScore = og.homeScore;
          twin.awayScore = og.awayScore;
          twin.status = "live";
          twin.clock = og.clock;
          usedOfficial = true;
        }
      } else {
        games.push(og);
        usedOfficial = true;
      }
    }
  }
  games.sort((a, b) => {
    const rank = (g) => (g.status === "live" ? 0 : g.status === "FT" ? 2 : 1);
    if (rank(a) !== rank(b)) return rank(a) - rank(b);
    return (a.startTs || 0) - (b.startTs || 0);
  });
  return { games, usedOfficial };
}

// --- NPL official live scores ------------------------------------

function nplScoreStr(s) {
  if (s === null || s === undefined) return null;
  const t = String(s).trim();
  return t ? t : null;
}

function normalizeNplLive(m) {
  if (!m || m.status !== "live") return null;
  const home = String(m.team1 || "").trim();
  const away = String(m.team2 || "").trim();
  if (!home || !away) return null;
  // The scorecard lists innings in order; the last one is the innings in
  // progress, so its overs are the current overs. (overs1/overs2 alone
  // can't tell which innings is current — the chasing team isn't always team1.)
  const _inns = (m.scorecard && m.scorecard.innings) || [];
  const _cur = _inns.length ? _inns[_inns.length - 1] : null;
  const overs =
    (_cur && nplScoreStr(_cur.overs)) ||
    nplScoreStr(m.overs1) ||
    nplScoreStr(m.overs2);
  return {
    id: "npl-" + String(m.id),
    league: "Nepal Premier League",
    home,
    away,
    homeScore: nplScoreStr(m.score1),
    awayScore: nplScoreStr(m.score2),
    status: "live",
    minute: null,
    clock: overs ? overs + " ov" : "Live",
    startTs: null,
    format: "T20",
    timerSec: null,
  };
}

async function nplLiveGames() {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), TIMEOUT_MS);
  try {
    const r = await fetch(NPL_LIVE_URL, {
      headers: {
        "User-Agent": UA,
        Accept: "application/json, text/plain, */*",
        Referer: NPL_LIVE_REFERER,
      },
      signal: ctrl.signal,
    });
    if (!r.ok) return null;
    const data = await r.json();
    const matches = (data && data.matches) || [];
    return matches.map(normalizeNplLive).filter(Boolean);
  } catch (e) {
    return null;
  } finally {
    clearTimeout(t);
  }
}

function sameTeams(a, b) {
  const norm = (s) =>
    String(s || "")
      .toLowerCase()
      .replace(/[^a-z]/g, "");
  return norm(a.home) === norm(b.home) && norm(a.away) === norm(b.away);
}

// --- UEFA (Scoreboard section) --------------------------------------
// Live UEFA games come from the live feed's games1x2 list (all live
// games, count=50 is the max the endpoint accepts — 60+ returns
// 400). Tonight's live UEFA games are the U19 Euro qualifiers.
// Upcoming fixtures come from the line feed for the same champ
// ids, discovered from the live games themselves.
const UEFA_MAX_CHAMPS = 3;
const UEFA_MAX_GAMES = 12;

function isUefaLiga(name) {
  return String(name || "").toLowerCase().includes("uefa");
}

function findLigaGames(menu, champId) {
  if (!Array.isArray(menu)) return null;
  // A league can live under a country node (Spain -> LaLiga) rather
  // than at the top level, and a bare menu node with the same id
  // can appear before the one carrying the games — so prefer the
  // node that actually has games, and only fall back to a bare one.
  let bare = null;
  const check = (node) => {
    if (!node || node.id !== champId) return null;
    const games = Array.isArray(node.games) ? node.games : [];
    if (games.length)
      return { name: node.name || "UEFA", games };
    if (!bare) bare = { name: node.name || "UEFA", games: [] };
    return null;
  };
  for (const section of menu) {
    const sports = (section && section.sports) || [];
    for (const sport of sports) {
      const ligas = (sport && sport.ligas) || [];
      for (const liga of ligas) {
        const hit = check(liga);
        if (hit) return hit;
        for (const sub of (liga && liga.subLigas) || []) {
          const subHit = check(sub);
          if (subHit) return subHit;
        }
      }
    }
  }
  return bare;
}

// Line-feed game (fixtures + any live game still listed): same
// shape as the NPL normalizer, but with the caller's league name.
// sportId is the 1xBet sport (1 Football, 3 Basketball, 6
// Volleyball, 66 Cricket...) — the line feed's selectedMs must
// name it, so the caller passes it in.
const SPORT_NAMES = {
  1: "Football",
  2: "Ice Hockey",
  3: "Basketball",
  4: "Tennis",
  5: "Baseball",
  6: "Volleyball",
  40: "Esports",
  66: "Cricket",
};

function normalizeUefaLine(g, league, sportId) {
  const sid = typeof sportId === "number" ? sportId : 1;
  const sname = SPORT_NAMES[sid] || "Football";
  const o1 = g.opponent1 || {};
  const o2 = g.opponent2 || {};
  const home = o1.fullName || "";
  const away = o2.fullName || "";
  const id = g.id || g.mainGameId;
  if (!home || !away || !id) return null;
  const scores = g.scores || null;
  const startTs = typeof g.startTs === "number" ? g.startTs : null;
  const nowSec = Math.floor(Date.now() / 1000);
  let status = "upcoming";
  let clock = "";
  let minute = null;
  if (scores) {
    const st = statusOf(scores);
    minute = st.minute;
    clock = scores.statusLineStr || "";
    if (st.status === "FT") status = "FT";
    else status = "live";
  } else if (startTs && startTs <= nowSec) {
    status = "live";
    clock = "Live";
  }
  const ck = scores ? cricketLive(scores) : null;
  const pi = periodInfo(scores);
  if (ck && ck.clock) clock = ck.clock;
  return {
    id: String(id),
    league,
    home,
    away,
    homeScore: ck ? ck.home : (scores && typeof scores.scoreOpp1 === "number" ? scores.scoreOpp1 : null),
    awayScore: ck ? ck.away : (scores && typeof scores.scoreOpp2 === "number" ? scores.scoreOpp2 : null),
    status,
    minute,
    sport: sname,
    sportId: sid,
    periodScoresStr: pi.periodScoresStr,
    currentPeriodName: pi.currentPeriodName,
    clock,
    startTs,
    format: "",
    timerSec: (scores && scores.timer && typeof scores.timer.timeSec === "number") ? scores.timer.timeSec : null,
    stats: tabloStats(scores),
    videoId: (g.video && g.video.id) ? String(g.video.id) : null,
  };
}

async function uefaGames(base) {
  const out = [];
  let champIds = [];
  try {
    const data = await fetchJson(
      base,
      "/service-api/main-live-feed/v3/games1x2?cfView=3&count=50&country=130&fcountry=130&gr=909&grMode=4&lng=en&ref=1",
      "/en/live/football"
    );
    if (Array.isArray(data)) {
      for (const g of data) {
        const lname = (g.liga && g.liga.name) || "";
        if (!isUefaLiga(lname)) continue;
        const fg = normalizeFeatured(g);
        if (fg) {
          out.push(fg);
          if (g.liga.id && !champIds.includes(g.liga.id)) champIds.push(g.liga.id);
        }
      }
    }
  } catch (e) {
    // Live list failed — upcoming fixtures below still work.
  }
  // Upcoming fixtures for the same UEFA champs (line feed),
  // in parallel — the sequential loop made this section the
  // slowest part of a search on Vercel.
  const line = await Promise.all(
    champIds
      .slice(0, UEFA_MAX_CHAMPS)
      .map((cid) => lineGamesForChamp(base, 1, cid, "UEFA").catch(() => []))
  );
  for (const games of line) {
    for (const ng of games) {
      if (!out.some((x) => sameTeams(x, ng))) out.push(ng);
    }
  }
  out.sort((a, b) => {
    const rank = (g) => (g.status === "live" ? 0 : g.status === "FT" ? 2 : 1);
    if (rank(a) !== rank(b)) return rank(a) - rank(b);
    return (a.startTs || 0) - (b.startTs || 0);
  });
  return out.slice(0, UEFA_MAX_GAMES);
}

// --- search mode ---------------------------------------------------
// Known big-league champs for the search's upcoming-fixtures
// fallback. Champ ids are 1xBet liga ids, verified live from the
// line feed (28 Nov 2026): LaLiga's feed lists Deportivo vs
// Barcelona (id 769331096, Sun 29 Nov 21:00 NPT) among 24 games,
// Bundesliga lists 19, the Champions League 18. A league joins
// the list only when its champ id is verified the same way —
// note the domestic leagues live under country nodes in the menu
// (Spain -> LaLiga), which findLigaGames now descends into.
const KNOWN_CHAMPS = [
  { sportId: 1, id: 127733, name: "Spain. La Liga" },
  { sportId: 1, id: 88637, name: "England. Premier League" },
  { sportId: 1, id: 110163, name: "Italy. Serie A" },
  { sportId: 1, id: 96463, name: "Germany. Bundesliga" },
  { sportId: 1, id: 12821, name: "France. Ligue 1" },
  { sportId: 1, id: 3007689, name: "Portugal. Primeira Liga" },
  { sportId: 1, id: 118587, name: "UEFA Champions League" },
];

// Known leagues for OTHER sports, for the same upcoming-fixtures
// fallback. Champ ids verified live from the line feed (28 Nov
// 2026): Big Bash Women 1852059 and WNBL 258051 each listed 3
// upcoming games. NBA / IPL / ATP champ ids still need harvesting
// when those leagues are live.
const KNOWN_LEAGUES = [
  { sportId: 66, sportName: "Cricket", id: 1852059, name: "Big Bash League. Women" },
  { sportId: 66, sportName: "Cricket", id: 2148332, name: "Quaid e-Azam Trophy" },
  { sportId: 3, sportName: "Basketball", id: 24625, name: "WKBL" },
  { sportId: 3, sportName: "Basketball", id: 258051, name: "WNBL" },
  { sportId: 6, sportName: "Volleyball", id: 122261, name: "South Korea Championship" },
  { sportId: 6, sportName: "Volleyball", id: 2768529, name: "SV.League" },
];

// Upcoming fixtures for one champ, from the line feed.
// (The UEFA section used to inline this per champ; it now calls
// this too.)
async function lineGamesForChamp(base, sportId, champId, leagueName) {
  const sid = typeof sportId === "number" ? sportId : 1;
  const path =
    "/en/line/" +
    (SPORT_NAMES[sid] || "Football").toLowerCase().replace(" ", "");
  const menu = await fetchJson(
    base,
    "/service-api/main-line-feed/v3/leftMenuSports?country=130&fcountry=130&gr=909&lng=en&ref=1" +
      "&selectedMs=1." + sid + "." + champId + ",2." + sid + "." + champId + ",10." + sid + "." + champId,
    path
  );
  const found = findLigaGames(menu, champId);
  if (!found) return [];
  return found.games
    .map((g) => normalizeUefaLine(g, found.name || leagueName, sid))
    .filter(Boolean);
}

// Fetch one batch of champs' line fixtures in parallel, with one
// retry per champ — the mirror drops connections under load (a
// reset was seen locally too). When wantDebug is an array, each
// champ's timing and outcome is recorded there, so a slow leg can
// be diagnosed from the live server (?debug=1).
async function fetchLineLeg(base, champs, wantDebug) {
  // The mirror 529s concurrent leftMenuSports requests past ~6
  // from one IP — seen live on Vercel (28 Nov 2026): the first 6
  // champs succeeded in ~200ms and the rest all came back
  // HTTP 529. Fetch in batches of 3 so the limit is never
  // approached; a failed champ is retried once after a short
  // pause (an immediate retry 529s again).
  const BATCH = 3;
  const all = [];
  for (let i = 0; i < champs.length; i += BATCH) {
    const batch = champs.slice(i, i + BATCH);
    const results = await Promise.all(
      batch.map(async (c) => {
        const t0 = Date.now();
        const rec = wantDebug
          ? { champ: c.id, sport: c.sportId, ms: 0, games: 0 }
          : null;
        if (rec) wantDebug.push(rec);
        try {
          const games = await lineGamesForChamp(base, c.sportId, c.id, c.name);
          if (rec) {
            rec.ms = Date.now() - t0;
            rec.games = games.length;
          }
          return games;
        } catch (e) {
          // A timeout abort is not retried — the mirror is just
          // slow for that champ right now, and a second 10s wait
          // would hold up the whole search.
          if (e && e.name === "AbortError") {
            if (rec) {
              rec.ms = Date.now() - t0;
              rec.error = "timeout";
            }
            return [];
          }
          await new Promise((r) => setTimeout(r, 1000));
          try {
            const games = await lineGamesForChamp(base, c.sportId, c.id, c.name);
            if (rec) {
              rec.ms = Date.now() - t0;
              rec.games = games.length;
              rec.retried = true;
            }
            return games;
          } catch (e2) {
            if (rec) {
              rec.ms = Date.now() - t0;
              rec.error = String((e2 && e2.message) || e2);
            }
            return [];
          }
        }
      })
    );
    all.push(...results.flat());
  }
  return all;
}

// Nicknames for the search box ("barca" must find Barcelona —
// "barca" is not a substring of "barcelona", so plain matching
// never finds it). Same map as the TVApp minter's tier 1, one
// pass over words: a word already inside a full team name is
// left alone, and an inserted expansion is never re-expanded
// ("real" inside the just-inserted "real madrid" must not
// become "real madrid madrid").
const SEARCH_ALIASES = {
  "barca": "barcelona", "blaugrana": "barcelona",
  "madrid": "real madrid", "real": "real madrid",
  "atleti": "atletico madrid", "atletico": "atletico madrid",
  "man utd": "manchester united", "man united": "manchester united",
  "man city": "manchester city", "city": "manchester city",
  "spurs": "tottenham", "tottenham hotspur": "tottenham",
  "juve": "juventus",
  "rossoneri": "milan", "ac milan": "milan",
  "bayern": "bayern munich",
  "dortmund": "borussia dortmund", "bvb": "borussia dortmund",
  "psg": "paris saint germain", "paris": "paris saint germain", "gunners":"arsenal", "red devils":"manchester united", "laliga":"la liga", "epl":"premier league", "ucl":"champions league", "npl":"nepal premier league", "leicester city":"leicester city", "real sociedad":"real sociedad", "real betis":"real betis", "sporting gijon":"sporting gijon",
  "psv": "psv eindhoven", "sporting": "sporting cp",
};

function expandSearchAliases(text) {
  const words = String(text || "").toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g,"").replace(/[^a-z0-9 ]+/g," ").split(/\s+/).filter(Boolean);
  const entries = Object.entries(SEARCH_ALIASES);
  const multi = entries
    .filter(([k]) => k.includes(" "))
    .map(([k, v]) => [k.split(" "), v])
    .sort((a, b) => b[0].length - a[0].length);
  const full = [...new Set(entries.map(([, v]) => v).filter((v) => v.includes(" ")))]
    .map((v) => v.split(" "))
    .sort((a, b) => b.length - a.length);
  const single = Object.fromEntries(entries.filter(([k]) => !k.includes(" ")));
  const out = [];
  let i = 0;
  while (i < words.length) {
    let done = false;
    for (const [phrase, repl] of [...full.map((f) => [f, null]), ...multi]) {
      const n = phrase.length;
      if (words.slice(i, i + n).join(" ") === phrase.join(" ")) {
        out.push(...(repl ? repl.split(" ") : phrase));
        i += n;
        done = true;
        break;
      }
    }
    if (done) continue;
    const w = words[i];
    if (single[w]) out.push(...single[w].split(" "));
    else out.push(w);
    i += 1;
  }
  return out.join(" ");
}

// Find a game by team/league name or by 1xBet game ID, with the
// full detail 1xBet shows for it. gameInfo (live feed) carries
// venue, weather, format, constId and line-up flags — but NO
// scores and NO odds, so those come from the live list entry
// (games1x2) instead. Betting odds are NOT available from any
// endpoint used here, so the detail card never shows them.
const SEARCH_MAX = 10;

function detailFromInfo(info) {
  if (!info || typeof info !== "object") return {};
  const mi = info.matchInfoObj || {};
  const weather = mi.weatherDescription
    ? mi.weatherDescription + (mi.temperature ? " · " + mi.temperature : "")
    : null;
  const out = {
    constId:
      info.constId != null
        ? String(info.constId)
        : info.mainConstId != null
          ? String(info.mainConstId)
          : null,
    sport: (info.sport && info.sport.name) || null,
    venue: mi.location || null,
    format: mi.matchFormat || null,
    weather,
    hasLineups: Boolean(info.statisticInfo && info.statisticInfo.hasLineUps),
    hasStadium: Boolean(
      info.statisticInfo && info.statisticInfo.hasStadiumInfo
    ),
    video: Boolean(info.video && info.video.enabled),
  };
  // Only include sportId when gameInfo actually carries one —
  // the merge in gameDetail must never overwrite the live
  // entry's id with null (same rule as videoId below).
  if (info.sport && typeof info.sport.id === "number")
    out.sportId = info.sport.id;
  // Only include videoId when gameInfo actually carries one —
  // the merge in gameDetail must never overwrite the raw live
  // entry's id with null (the raw entry is the authority).
  if (info.video && info.video.id) out.videoId = String(info.video.id);
  return out;
}

async function gameDetail(base, g) {
  // Enrich a normalized live game with live gameInfo. A failed
  // detail call never fails the search — the game still shows.
  let extra = {};
  try {
    const info = await fetchJson(
      base,
      "/service-api/main-live-feed/v3/gameInfo?fcountry=130&gameId=" +
        encodeURIComponent(g.id) +
        "&gr=909&lng=en&ref=1",
      "/en/live/football"
    );
    extra = detailFromInfo(info);
  } catch (e) {
    extra = {};
  }
  Object.keys(extra).forEach(k=>{if(extra[k]==null)delete extra[k];}); const merged = Object.assign({}, g, extra);
  // The raw live entry is the authority for the stream id —
  // never let gameInfo's copy replace it.
  if (g.videoId) merged.videoId = g.videoId;
  addCricketTarget(merged);
  // NPL cricket only: the full scorecard (striker, bowler,
  // partnership...) comes from the NPL official API — the
  // 1xBet feed carries no player names at all. A failed or
  // absent scorecard never fails the detail.
  if (merged.cricket && String(g.league || "").toLowerCase().includes("nepal")) {
    try {
      const raw = await fetchNplRaw();
      const card = raw ? nplScorecard(raw, g.home, g.away) : null;
      if (card) merged.cricket.scorecard = card;
    } catch (e) {}
  }
  return merged;
}

async function findUpcomingById(base, id) {
  const sources = [];
  const [nplRes, uefaRes] = await Promise.all([
    nplGames(base).catch(() => null),
    uefaGames(base).catch(() => []),
  ]);
  if (nplRes) sources.push(...nplRes.games);
  sources.push(...uefaRes);
  try {
    const line = await fetchLineLeg(
      base,
      [...KNOWN_CHAMPS, ...KNOWN_LEAGUES],
      null
    );
    sources.push(...line);
  } catch (e) {}
  return sources.find((g) => String(g.id) === String(id)) || null;
}

async function searchGames(base, q, dbg) {
  const query = String(q || "").trim();
  if (!query) return { games: [], detail: null };
  const isId = /^\d{5,}$/.test(query);
  // Live list (all sports, up to 50) — the score/timer source.
  // Plus the featured list: a game can be featured
  // (topGamesByStat) without being in the first 50 of the live
  // list — Sierra Leone vs DR Congo (id 771747795) was exactly
  // that on 17 Nov 2026, so an ID search found only the
  // score-less gameInfo and the card showed "Live" with no score
  // and no stats. Merge featured in so both paths see it.
  // The two live lists are fetched in parallel: one after the
  // other doubled the search time on a slow upstream (Vercel).
  const tLive = Date.now();
  let live = [];
  const [liveData, featData] = await Promise.all([
    fetchJson(
      base,
      "/service-api/main-live-feed/v3/games1x2?cfView=3&count=50&country=130&fcountry=130&gr=909&grMode=4&lng=en&ref=1",
      "/en/live/football"
    ).catch(() => null),
    fetchJson(
      base,
      "/service-api/main-live-feed/v3/topGamesByStat?" + TOP_PARAMS,
      "/en/live/football"
    ).catch(() => null),
  ]);
  if (dbg) dbg.stages.liveMs = Date.now() - tLive;
  if (Array.isArray(liveData))
    live = liveData.map(normalizeFeatured).filter(Boolean);
  if (Array.isArray(featData)) {
    for (const g of featData.map(normalizeFeatured).filter(Boolean)) {
      if (!live.some((x) => x.id === g.id)) live.push(g);
    }
  }  if (isId) {
    const hit = live.find((g) => g.id === query);
    if (hit) return { games: [], detail: await gameDetail(base, hit) };
    // The searched id may be an ALIAS of the live game, not the
    // live id itself — e.g. 771747795 is a sub-game id for Sierra
    // Leone vs DR Congo, whose live id is 771747706. gameInfo
    // carries mainGameId (the live id), so resolve through it
    // and retry the live list before giving up on the score.
    // Not live right now — the live gameInfo may still answer
    // (a finished game, or one between lists). No score there,
    // so the detail stands on its own.
    try {
      const info = await fetchJson(
        base,
        "/service-api/main-live-feed/v3/gameInfo?fcountry=130&gameId=" +
          encodeURIComponent(query) +
          "&gr=909&lng=en&ref=1",
        "/en/live/football"
      );
      if (info && info.id) {
        const mainId =
          info.mainGameId != null ? String(info.mainGameId) : null;
        if (mainId && mainId !== query) {
          const mainHit = live.find((g) => g.id === mainId);
          if (mainHit)
            return { games: [], detail: await gameDetail(base, mainHit) };
        }
        const d = {
          id: String(info.id),
          league: (info.liga && info.liga.name) || "Unknown",
          home: (info.opponent1 && info.opponent1.fullName) || "",
          away: (info.opponent2 && info.opponent2.fullName) || "",
          homeScore: null,
          awayScore: null,
          status: "?",
          period: "",
          minute: null,
          sport: (info.sport && info.sport.name) || null,
          sportId:
            info.sport && typeof info.sport.id === "number"
              ? info.sport.id
              : null,
          clock: "Score not available right now",
          startTs: typeof info.startTs === "number" ? info.startTs : null,
          format: "",
          timerSec: null,
        };
        return { games: [], detail: Object.assign(d, detailFromInfo(info)) };
      }
    } catch (e) {}
    // Not in the live list and no live gameInfo (an upcoming game):
    // look it up in the line fixtures the text search already
    // knows — gameInfo 204s for future games, so the line feed is
    // the only detail source for them.
    try {
      const lineHit = await findUpcomingById(base, query);
      if (lineHit) {
        addCricketTarget(lineHit);
        return { games: [], detail: lineHit };
      }
    } catch (e) {}
    return { games: [], detail: null };
  }
  // Text search: live games by team/league name, then the NPL
  // and UEFA fixtures the scoreboard already fetches, then the
  // upcoming fixtures of the known big leagues (line feed).
  // Nicknames are expanded first ("barca" -> "barcelona"), and
  // matching is word-based so a two-team query ("barcelona
  // deportivo") finds the fixture: every content word must appear
  // somewhere across the teams/league. Filler words never count.
  const words = expandSearchAliases(query)
    .split(/\s+/)
    .filter((w) => w && !["vs", "v", "against", "the", "a", "an"].includes(w));
  const match = (g) => {
    const hay = (
      String(g.home || "") +
      " " +
      String(g.away || "") +
      " " +
      String(g.league || "")
    ).toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g,"").replace(/[^a-z0-9 ]+/g," ");
    return words.length > 0 && words.every((w) => hay.includes(w));
  };
  const out = [];
  const push = (g) => {
    if (!g || !match(g)) return;
    if (out.some((x) => x.id === g.id || sameTeams(x, g))) return;
    out.push(g);
  };
  live.forEach(push);
  if (out.length < SEARCH_MAX) {
    // NPL + UEFA fixtures in parallel — they were fetched one
    // after the other, and each slow fetch on Vercel stacked
    // onto the next.
    const tFix = Date.now();
    const [nplRes, uefaRes] = await Promise.all([
      nplGames(base).catch(() => null),
      uefaGames(base).catch(() => []),
    ]);
    if (dbg) dbg.stages.fixturesMs = Date.now() - tFix;
    if (nplRes) nplRes.games.forEach(push);
    uefaRes.forEach(push);
  }
  if (out.length < SEARCH_MAX) {
    // Upcoming fixtures of the known leagues, football first
    // then the other sports, one retry per champ (see
    // fetchLineLeg). A champ failing never breaks the search.
    const tLine = Date.now();
    const line = await fetchLineLeg(
      base,
      [...KNOWN_CHAMPS, ...KNOWN_LEAGUES],
      dbg ? dbg.line : null
    );
    if (dbg) dbg.stages.lineMs = Date.now() - tLine;
    for (const g of line) push(g);
  }
  // Live games first, then upcoming soonest-first (so "barca"
  // leads with Sunday's Deportivo game, not a December one).
  out.sort((a, b) => {
    const rank=s=>["live","HT","1H","2H","ET","PEN"].includes(s)?0:(s==="FT"||s==="finished")?2:1; const ra=rank(a.status), rb=rank(b.status);
    if (ra !== rb) return ra - rb;
    return (a.startTs || 0) - (b.startTs || 0);
  });
  return { games: out.slice(0, SEARCH_MAX), detail: null };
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


// Freshest-wins mirror race (6 Dec 2026): mirrors/instances
// disagree — one answered Tottenham 45:20, another served a
// stale 29:47 snapshot. Promise.any took the FIRST answer, so a
// fast stale payload overwrote fresh scores/clocks. Race both
// mirrors, grace 1.2s after first success, then pick the
// fresher payload: common games' timerSec is the data clock
// (fetchedAt is stamped at answer time either way).
function dataFreshnessDiff(a, b) {
  const byId = new Map((b.games || []).map((g) => [g.id, g]));
  let diffs = [];
  for (const g of a.games || []) {
    const o = byId.get(g.id);
    if (o && typeof g.timerSec === "number" && typeof o.timerSec === "number")
      diffs.push(g.timerSec - o.timerSec);
  }
  if (!diffs.length) return 0;
  diffs.sort((x, y) => x - y);
  return diffs[Math.floor(diffs.length / 2)];
}
function pickFresher(a, b) {
  if (!a) return b;
  if (!b) return a;
  const ga = (a.games || []).length, gb = (b.games || []).length;
  if (!ga && gb) return b;
  if (!gb && ga) return a;
  const d = dataFreshnessDiff(a, b);
  if (Math.abs(d) > 30) return d > 0 ? a : b;
  const fa = Date.parse(a.fetchedAt || "") || 0;
  const fb = Date.parse(b.fetchedAt || "") || 0;
  return fb > fa ? b : a;
}
function raceMirrorsFreshest(promises, graceMs = 800) {
  return new Promise((resolve, reject) => {
    let best = null, settled = 0, timer = null, done = false;
    const errors = [];
    const finish = () => {
      if (done) return; done = true;
      if (timer) clearTimeout(timer);
      if (best) resolve(best);
      else { const e = new Error("all mirrors failed"); e.errors = errors; reject(e); }
    };
    promises.forEach((p) => Promise.resolve(p).then((r) => {
      settled++; best = pickFresher(best, r);
      if (settled === promises.length) finish();
      else if (!timer) timer = setTimeout(finish, graceMs);
    }, (e) => {
      settled++; errors.push(e);
      if (settled === promises.length) finish();
    }));
  });
}

// Last-good payloads per mode/query on this warm instance.
const LAST_GOOD = new Map();

// --- handler -------------------------------------------------------

export default async function handler(req, res) {
  if (req.method === "OPTIONS") {
    cors(res);
    res.statusCode = 204;
    res.end();
    return;
  }
  // The site scoreboard polls this every 1s (60/min sustained per
  // viewer, more with several tabs / shared NAT): 120/min/IP with
  // a 60 burst stays above legit polling. Answered manually, not
  // via json(), so the 429 is not edge-cached like score payloads.
  if (rateLimited(req, 120, 60)) {
    cors(res);
    res.setHeader("Retry-After", "60");
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("Content-Type", "application/json; charset=utf-8");
    res.statusCode = 429;
    res.end(JSON.stringify({ error: "Too many requests" }));
    return;
  }

  const debug = req.query && req.query.debug === "1" && debugAllowed(req);
  const mode = (req.query && req.query.mode) || "";
  const featured = mode === "featured";
  const scoreboard = mode === "scoreboard";
  const search = mode === "search";
  const raw = mode === "raw";
  const cacheKey = mode + "|" + String((req.query && req.query.q) || "").toLowerCase();
  async function attempt(base) {
    if (raw) {
      const r = await rawLive(base);
      return {
        source: "1xbet", league: "Raw", mirror: base,
        fetchedAt: new Date().toISOString(),
        games1x2: r.games1x2, top: r.top,
      };
    }
    if (search) {
      const dbg = debug ? { line: [], stages: {} } : null;
      const r = await searchGames(base, (req.query && req.query.q) || "", dbg);
      const out = {
        source: "1xbet", league: "Search", mirror: base,
        fetchedAt: new Date().toISOString(),
        games: r.games, detail: r.detail,
        q: (req.query && req.query.q) || "",
      };
      if (debug) { out.tried = orderedMirrors(); out.lineDebug = dbg.line; out.stages = dbg.stages; }
      return out;
    }
    const result = featured
      ? { games: await topGames(base), usedOfficial: false }
      : await nplGames(base);
    const out = {
      source: result.usedOfficial ? "1xbet+npl" : "1xbet",
      league: featured ? "featured" : "Nepal Premier League",
      mirror: base, fetchedAt: new Date().toISOString(),
      games: result.games.slice(0, MAX_GAMES),
    };
    if (scoreboard) {
      let uefa = [];
      try { uefa = await uefaGames(base); } catch (e) { uefa = []; }
      out.npl = out.games; out.uefa = uefa; out.league = "Scoreboard";
    }
    if (debug) out.tried = orderedMirrors();
    return out;
  }
  let lastError = "";
  try {
    // Featured/search race both mirrors: sequential mirrors each
    // with 5s legs ate the client's whole 8s budget when the
    // first mirror hung, so a healthy second mirror never got
    // used and scores showed unavailable (6 Dec 2026).
    let out;
    async function runBases(bases) {
    if (featured || search) {
      // Race only the first three candidates: racing every host
      // multiplies upstream load and trips mirror rate limits.
      return raceMirrorsFreshest(bases.slice(0, 3).map((base) => attempt(base)));
    } else {
      // Collect every mirror's error: keeping only the last
      // let the dead second mirror's "fetch failed" mask the
      // real first-mirror cause in the 502 detail (11 Dec 2026).
      const errs = [];
      for (const base of bases) {
        try { const r = await attempt(base); errs.length = 0; return r; }
        catch (e) { errs.push(e); }
      }
      if (errs.length) {
        const err = new Error(errs.map((e) => String((e && e.message) || e)).join("; "));
        err.errors = errs;
        throw err;
      }
    }
    }
    try {
      out = await runBases(orderedMirrors());
    } catch (e1) {
      // Every candidate failed: discover a replacement host from
      // redirects and retry once before giving up to last-good.
      const fresh = (await discoverMirrors()).filter((h) => !orderedMirrors().includes(h));
      // Featured/search raced only the first three, so the rest
      // of the candidate list is also a valid retry set.
      const rest = (featured || search) ? orderedMirrors().slice(3) : [];
      const retry = [...rest, ...fresh];
      if (!retry.length) throw e1;
      out = await runBases(retry);
    }
    if (out && out.mirror) WINNING_MIRROR = out.mirror;
    if (!raw) {
      const prev = LAST_GOOD.get(cacheKey);
      // Never let an older payload replace a fresher last-good.
      if (!prev || pickFresher(prev.out, out) === out)
        LAST_GOOD.set(cacheKey, { at: Date.now(), out });
    }
    json(res, 200, out);
    return;
  } catch (e) {
    lastError = String((e && e.message) || e);
    const errs = e && Array.isArray(e.errors) ? e.errors : [];
    if (errs.length) lastError = errs.map((x) => String((x && x.message) || x)).join("; ");
  }
  // Last-good stale serving: a warm instance that answered
  // recently returns that payload marked stale with its ORIGINAL
  // fetchedAt, instead of a 502 that blanks scores/clocks. The
  // client labels it stale and keeps ticking clocks locally.
  const stale = LAST_GOOD.get(cacheKey);
  // Featured/search stale cap 3 min: an instance whose last-good
  // is older must 502 so the client keeps its own fresher board
  // instead of flipping clocks backwards (6 Dec 2026).
  const staleCap = featured || search ? 3 * 60 * 1000 : 30 * 60 * 1000;
  if (!raw && stale && Date.now() - stale.at < staleCap) {
    json(res, 200, { ...stale.out, stale: true, error: undefined });
    return;
  }
  const out = {
    source: "1xbet",
    league: featured ? "featured" : search ? "Search" : raw ? "Raw" : "Nepal Premier League",
    mirror: null,
    fetchedAt: new Date().toISOString(),
    games: [],
    error: "1xbet unreachable from this server",
    detail: lastError,
  };
  if (debug) out.tried = orderedMirrors();
  json(res, 502, out);
}
