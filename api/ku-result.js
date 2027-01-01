// api/ku-result.js — KU result pass/fail lookup by Examination Roll
// No. (symbol number) or Registration No. (31 Dec 2026).
//
// KU publishes results only as scanned PDFs on exam.ku.edu.np:
// pass pages list Examination Roll Nos. only, fail/compartment
// pages list Reg. No. + Exam Roll No. + courses. No student names
// in undergraduate results, so name lookup is impossible there
// (some master-level lists do print names — those are searched as
// plain text and reported as found-in-notice, never pass/fail).
// The PDFs carry an OCR text layer (uncompressed hex Tj strings);
// digits are often misread (1->t/I/l, 5->s), so tokens are
// normalised and any roll found in BOTH pass and fail lists of the
// same PDF is flagged conflict=true — the site must tell the
// student to verify in the official PDF (page number included).
//
// GET /api/ku-result?q=12649          roll / symbol search
// GET /api/ku-result?q=041103-25      registration search
// GET /api/ku-result?q=Some Name      name text search (master lists)
// GET /api/ku-result?list=1           latest result notices + PDFs
// &posts=N (default 8, max 30) result notices to scan.
// &post=<id> (with q) scope the search to ONE chosen result notice
// (id from ?list=1): only that notice's PDFs are scanned, so the
// same roll in another program/semester cannot match. The response
// then carries scoped=true + the chosen notice. Without post, the
// behaviour above is unchanged.

const POSTS_URL =
  "https://exam.ku.edu.np/?rest_route=/wp/v2/posts&per_page=40" +
  "&_fields=id,date,link,title,content";
const UA = "Mozilla/5.0 (compatible; AayushTV-KU-result/1.0)";
const MAX_PDF_BYTES = 12 * 1024 * 1024;
const pdfCache = new Map(); // url -> {at, pages}
const CACHE_MS = 30 * 60 * 1000;

function cors(res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "*");
}
function json(res, status, obj) {
  cors(res);
  res.setHeader("Cache-Control", "public, max-age=120, s-maxage=300, stale-while-revalidate=600");
  res.statusCode = status;
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.end(JSON.stringify(obj));
}
async function fetchT(url, ms) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), ms || 15000);
  try {
    return await fetch(url, { headers: { "User-Agent": UA }, signal: ctrl.signal });
  } finally { clearTimeout(t); }
}
function plain(html) {
  return String(html || "")
    .replace(/<[^>]+>/g, " ")
    .replace(/&amp;/g, "&").replace(/&#8211;|&ndash;/g, "–")
    .replace(/\s+/g, " ").trim();
}
function pdfsOf(post) {
  const html = (post.content && post.content.rendered) || "";
  const out = [];
  const re = /href="([^"]+\.pdf)"/gi;
  let m;
  while ((m = re.exec(html))) {
    let u;
    try { u = new URL(m[1], "https://exam.ku.edu.np/").href; } catch { continue; }
    if (!/^https:\/\/exam\.ku\.edu\.np\/wp-content\/uploads\//.test(u)) continue;
    if (/cheating|re-evaluation-and-re-totaling/i.test(u)) continue;
    if (!out.includes(u)) out.push(u);
  }
  return out;
}
function isResultPost(p) {
  const t = plain(p.title && p.title.rendered);
  return /result/i.test(t) && !/cheating/i.test(t);
}
function noticeOf(p) {
  return {
    id: p.id, date: p.date, title: plain(p.title && p.title.rendered),
    link: p.link, pdfs: pdfsOf(p),
  };
}
// Chosen-notice id from ?post= : positive integer only, else null.
function parsePostId(v) {
  const s = String(v == null ? "" : v).trim();
  if (!/^\d+$/.test(s)) return null;
  const n = parseInt(s, 10);
  return n > 0 ? n : null;
}

// ---- PDF OCR text layer -> lines per page ----
// Two producer styles seen in KU notices:
//  A) uncompressed streams, hex strings with absolute Tm positions
//  B) FlateDecode streams, literal strings with relative Td moves
// Both must parse, or whole programs silently vanish from search.
function unescapePdfLit(t) {
  return t.replace(/\\([()\\])/g, "$1").replace(/\\n/g, " ")
    .replace(/\\r/g, " ").replace(/\\t/g, " ");
}
function linesFromStream(body) {
  const items = [];
  let m;
  const hexRe = /1 0 0 1 ([\d.]+) ([\d.]+) Tm\s*<([0-9A-Fa-f]*)> Tj/g;
  while ((m = hexRe.exec(body))) {
    let t = "";
    for (let i = 0; i + 1 < m[3].length; i += 2)
      t += String.fromCharCode(parseInt(m[3].substr(i, 2), 16));
    items.push({ y: Math.round(parseFloat(m[2])), x: parseFloat(m[1]), t });
  }
  if (!items.length) {
    // Literal strings: track cumulative Td position.
    let x = 0, y = 0;
    const tokRe = /(-?[\d.]+)\s+(-?[\d.]+)\s+Td|\(((?:\\.|[^()\\])*)\)\s*Tj|\[((?:\\.|[^\]])*)\]\s*TJ/g;
    while ((m = tokRe.exec(body))) {
      if (m[1] !== undefined) { x += parseFloat(m[1]); y += parseFloat(m[2]); continue; }
      let t = "";
      if (m[3] !== undefined) t = unescapePdfLit(m[3]);
      else if (m[4] !== undefined) {
        const parts = m[4].match(/\(((?:\\.|[^()\\])*)\)/g) || [];
        t = parts.map((q) => unescapePdfLit(q.slice(1, -1))).join("");
      }
      if (t) items.push({ y: Math.round(y), x, t });
    }
  }
  if (!items.length) return null;
  const lines = new Map();
  for (const it of items) {
    let key = null;
    for (const k of lines.keys()) if (Math.abs(k - it.y) <= 3) { key = k; break; }
    if (key === null) { key = it.y; lines.set(key, []); }
    lines.get(key).push(it);
  }
  return [...lines.entries()].sort((a, b) => b[0] - a[0])
    .map(([, v]) => v.sort((a, b) => a.x - b.x).map((i) => i.t).join(" ")
      .replace(/\s+/g, " ").trim()).filter(Boolean);
}
function streamBodies(s) {
  // Index scan, not regex over megabytes of image data (Worker CPU).
  const out = [];
  let i = 0;
  while (true) {
    const a = s.indexOf("stream", i);
    if (a < 0) break;
    let start = a + 6;
    if (s[start] === "\r") start++;
    if (s[start] === "\n") start++;
    const b = s.indexOf("endstream", start);
    if (b < 0) break;
    if (b - start < 200000) out.push(s.slice(start, b).replace(/\r?\n$/, ""));
    i = b + 9;
  }
  return out;
}
function pdfPages(buf) {
  const pages = [];
  for (const body of streamBodies(buf.toString("latin1"))) {
    if (!body.includes("Tj") && !body.includes("TJ")) continue;
    const lines = linesFromStream(body);
    if (lines && lines.length) pages.push(lines);
  }
  return pages;
}
async function inflateBytes(bytes) {
  for (const fmt of ["deflate", "deflate-raw"]) {
    try {
      const ds = new DecompressionStream(fmt);
      const u8 = bytes instanceof Uint8Array ? bytes
        : Uint8Array.from(String(bytes), (c) => c.charCodeAt(0) & 255);
      const out = await new Response(
        new Blob([u8]).stream().pipeThrough(ds)).arrayBuffer();
      return Buffer.from(out).toString("latin1");
    } catch { /* try next */ }
  }
  return null;
}
// FlateDecode text streams (style B) are invisible to pdfPages.
async function pdfPagesInflated(buf) {
  const pages = [];
  for (const raw of streamBodies(buf.toString("latin1"))) {
    // Text streams are small Flate (0x78..); skip fonts/images/etc.
    if (raw.length < 300 || raw.length > 20000) continue;
    if ((raw.charCodeAt(0) & 255) !== 0x78) continue;
    if (raw.includes("Tj")) continue; // already handled uncompressed
    const body = await inflateBytes(raw);
    if (!body || (!body.includes("Tj") && !body.includes("TJ"))) continue;
    const lines = linesFromStream(body);
    if (lines && lines.length) pages.push(lines);
  }
  return pages;
}

// OCR digit normalisation: 1 is read as t/I/l/r/|, 5 as s, 0 as O.
function normDigits(tok) {
  return String(tok).replace(/[tIlr|]/g, "1").replace(/s/g, "5")
    .replace(/O/g, "0").replace(/[^0-9]/g, "");
}
function rollTokens(line) {
  // merge fragments like "1267 t," -> "12671", "r 2680" -> "12680"
  let raw = line.split(/[\s,]+/).filter(Boolean);
  // OCR splits a roll as "r 2303" / "I 2898" / "3208 I": rejoin a
  // lone OCR-1 fragment with its 4-digit neighbour.
  const joined = [];
  for (let i = 0; i < raw.length; i++) {
    if (/^[tIlr|]$/.test(raw[i]) && /^\d{4}$/.test(raw[i + 1] || "")) {
      joined.push(raw[i] + raw[i + 1]); i++;
    } else if (/^\d{4}$/.test(raw[i]) && /^[tIlr|]$/.test(raw[i + 1] || "")) {
      joined.push(raw[i] + raw[i + 1]); i++;
    } else joined.push(raw[i]);
  }
  raw = joined;
  const merged = [];
  for (const tok of raw) {
    const clean = tok.replace(/[^0-9tIlrs|O]/g, "");
    if (!clean) continue;
    if (merged.length && normDigits(merged[merged.length - 1]).length < 5 &&
        normDigits(clean).length <= 2 &&
        normDigits(merged[merged.length - 1]).length + normDigits(clean).length <= 6) {
      merged[merged.length - 1] += clean;
    } else merged.push(clean);
  }
  return merged.map(normDigits).filter((d) => d.length >= 5 && d.length <= 6);
}
function coursesOf(text) {
  const norm = text.replace(/(\d)[IO]/g, (m, d) => d + (m[1] === "I" ? "1" : "0"))
    .replace(/[IO](\d)/g, (m, d) => (m[0] === "I" ? "1" : "0") + d);
  const out = [];
  const re = /\b([A-Z]{3,4})\s?(\d{3})\b/g;
  let m;
  while ((m = re.exec(norm))) {
    const c = m[1] + " " + m[2];
    if (!out.includes(c)) out.push(c);
  }
  return out;
}
function headingOf(lines) {
  // Never show raw OCR sentences to students ("The fbllorving
  // candidates... prescribed tbr the..."). Derive a clean program
  // heading from the parts OCR reads reliably; if none, return ""
  // (notice title is already shown separately).
  const text = lines.join(" ").replace(/\s+/g, " ");
  const school = (text.match(/School of (Science|Engineering|Management|Arts|Education|Law|Medical Sciences)/i) || [])[0];
  let degree = (text.match(/(Bachelor|Master) of (?:Science|Engineering|Business Administration|Arts|Education|Law|Technology|Pharmacy|Architecture)(?:\s*\([^)]*\))?/i) || [])[0];
  if (degree) degree = degree.replace(/\s+(First|Second|Third|Fourth|Fifth).*$/i, "").trim();
  const prog = degree && degree.match(/\(([^)]*)\)/);
  const yearSem = (text.match(/(First|Second|Third|Fourth|Fifth) Year (First|Second) Semester/i) || [])[0];
  const parts = [];
  if (school) parts.push(school.replace(/\b(?!of\b)\w/g, (c) => c.toUpperCase()).replace(/\bOf\b/, "of"));
  if (degree) parts.push(degree.replace(/\s+/g, " "));
  else if (prog) parts.push(prog[1]);
  if (yearSem) parts.push(yearSem.replace(/\b\w/g, (c) => c.toUpperCase()));
  if (parts.length) return [...new Set(parts)].join(" — ").slice(0, 300);
  // Fallback: only keep a raw line if it has no garbled-looking words.
  const head = lines.filter((l) =>
    /result of|compartmental/i.test(l) &&
    !/controller|dhulikhel|prof\./i.test(l) &&
    !/\b\w*[bcdfghjklmnpqrstvwxz]{4,}\w*\b/i.test(l.replace(/B\.?(E|Sc|Tech)\.?/gi, ""))).slice(0, 2);
  return head.join(" ").replace(/\s+/g, " ").slice(0, 300);
}
function classify(lines) {
  const text = lines.join(" ");
  if (/re-?totaling|re-?evaluation/i.test(text) && /no change|grade/i.test(text)) return "retotal";
  if (/compartmental|GPA makeup/i.test(text)) return "compartment";
  // OCR garbles "failed" (lailed/fbllowing) — a Reg. No. table with
  // course codes is a fail list whatever the heading OCR says.
  if (/have failed|has failed|have lailed|failed in|lailed in/i.test(text)) return "fail";
  if (/reg\.?\s*no/i.test(text) && /\d{6}\s*-\s*\d{2}/.test(text) &&
      !/cleared all/i.test(text)) return "fail";
  if (/passed in the following subject/i.test(text)) return "subject-pass";
  if (/cleared all|successfully completed|have passed|passed in/i.test(text)) return "pass";
  return "notice";
}
function parsePdf(buf) { return parsePdfPages(pdfPages(buf)); }
function parsePdfPages(pagesIn) {
  let lastKind = "notice";
  return pagesIn.map((lines, i) => {
    let kind = classify(lines);
    // Continuation pages have no heading: inherit previous kind
    // when they carry reg/roll rows.
    if (kind === "notice" && lastKind !== "notice" &&
        lines.some((l) => /\d{6}\s*-\s*\d{2}/.test(l.replace(/[tIlr|]/g, "1").replace(/s/g, "5")) ||
                          rollTokens(l).length >= 3)) kind = lastKind;
    if (kind !== "notice") lastKind = kind;
    const page = { page: i + 1, kind, heading: headingOf(lines), rolls: [], rows: [], lines };
    if (kind === "pass" || kind === "subject-pass") {
      let after = false;
      for (const line of lines) {
        if (/ro[l1t]{2}\s*no|examination.*no\.?\s*:?$/i.test(line)) { after = true; continue; }
        // Header also says "Controller of Examinations" BEFORE the
        // roll list — only stop at the footer once rolls started.
        if (after && /^prof|controller|dhulikhel/i.test(line)) break;
        if (after) page.rolls.push(...rollTokens(line));
      }
      if (!page.rolls.length) {
        // Garbled "Roll No." heading: take dense roll lines only,
        // never date/phone/footer lines.
        for (const line of lines) {
          if (/date:|prof|controller|dhulikhel|fax|@|\+977/i.test(line)) continue;
          const toks = rollTokens(line);
          if (toks.length >= 3) page.rolls.push(...toks);
        }
      }
      page.rolls = [...new Set(page.rolls)];
    }
    if (kind === "fail" || kind === "compartment" || kind === "subject-pass") {
      for (const line of lines) {
        // Normalise OCR digits token-wise so course codes keep
        // their letters (COMP must not become C0MP).
        let norm = line.replace(/_/g, "").split(/\s+/).map((tok) =>
          /\d/.test(tok) || /^[tIlrs|]$/.test(tok)
            ? tok.replace(/[tIlr|]/g, "1").replace(/s/g, "5").replace(/O/g, "0")
            : tok).join(" ");
        // OCR splits digits: "04 1 1 03-25" -> "041103-25"
        for (let i = 0; i < 6; i++) norm = norm.replace(/(\d)\s+(?=\d)/g, "$1");
        const reg = norm.match(/(\d{6})\s*-\s*(\d{2})/);
        const rest = reg ? norm.slice(reg.index + reg[0].length) : norm;
        const rollM = rest.match(/\b(\d{5,6})\b/);
        if (reg || (kind !== "subject-pass" && rollM && coursesOf(norm).length)) {
          page.rows.push({
            reg: reg ? reg[1] + "-" + reg[2] : null,
            roll: rollM ? rollM[1] : null,
            courses: coursesOf(norm),
            raw: line.slice(0, 200),
          });
        }
      }
    }
    if (kind === "retotal") page.rows.push(...retotalRows(lines));
    return page;
  });
}
// Re-totaling / re-evaluation table rows, e.g.
// "1 BAM I-II 039916-25 12022 GEM 231 Business Management F No change"
// OCR may merge part into reg ("1039916-25") or garble part; reg is
// recovered as the last 6 digits before -YY.
function retotalRows(lines) {
  const out = [];
  for (const rawLine of lines) {
    const line = String(rawLine).replace(/\t/g, " ").replace(/\s+/g, " ").trim();
    const m = line.match(/\b(\d{4,7})\s+([A-Z]{2,4})\s?(\d{3})\s+(.+?)\s+([A-F][+-]?)\s+(No change|[A-F][+-]?)\s*$/i);
    if (!m) continue;
    const before = line.slice(0, m.index);
    const regM = before.match(/(\d{6,7})\s*-\s*(\d{2})/);
    const progM = before.match(/\b(BAM|BBA|BBS|BPH|MBE|MPPM|BE|BSc|BArch|BIT|MBBS|BDS)\b/i);
    const partM = before.match(/\b(I{1,3}|IV|V)\s*-\s*(I{1,3}|IV|V)\b/);
    const gradeBefore = m[5].toUpperCase();
    const afterRaw = m[6];
    const noChange = /no change/i.test(afterRaw);
    const gradeAfter = noChange ? "No change" : afterRaw.toUpperCase();
    const finalGrade = noChange ? gradeBefore : gradeAfter;
    const passed = /^[A-D]/.test(finalGrade);
    out.push({
      reg: regM ? regM[1].slice(-6) + "-" + regM[2] : null,
      roll: m[1],
      program: progM ? progM[1].toUpperCase() : null,
      part: partM ? partM[0].replace(/\s/g, "") : null,
      courses: [m[2].toUpperCase() + " " + m[3]],
      courseTitle: m[4].trim(),
      gradeBefore, gradeAfter, finalGrade, passed,
      verdict: "Re-totaling: " + m[2].toUpperCase() + " " + m[3] + " " + m[4].trim() +
        " — grade " + gradeBefore + " before, " + gradeAfter + " after. " +
        (passed ? "Final grade " + finalGrade + " — PASS in this course."
                : "Final grade " + finalGrade + " — FAIL remains in this course."),
      raw: line.slice(0, 200),
    });
  }
  return out;
}
// Some re-totaling PDFs are pure scans with NO OCR text layer
// (e.g. BAM 31 Dec 2026): pdfPages returns []. Fall back to a
// public OCR API for these small notices only, cached as usual.
async function ocrAnyPages(pdfUrl) {
  const body = new URLSearchParams({
    apikey: "helloworld", url: pdfUrl, isTable: "true",
    OCREngine: "2", isOverlayRequired: "false",
  });
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), 45000);
  try {
    const r = await fetch("https://api.ocr.space/parse/image", {
      method: "POST", body, signal: ctrl.signal,
      headers: { "User-Agent": UA },
    });
    if (!r.ok) return [];
    const d = await r.json();
    const text = d && d.ParsedResults && d.ParsedResults[0] &&
      d.ParsedResults[0].ParsedText;
    if (!text) return [];
    const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    return parsePdfPages([lines]);
  } catch { return []; } finally { clearTimeout(t); }
}
async function getPdfPages(url, hint, allowOcr) {
  const hit = pdfCache.get(url);
  if (hit && Date.now() - hit.at < CACHE_MS) return hit.pages;
  const r = await fetchT(url, 30000);
  if (!r.ok) throw new Error("pdf " + r.status);
  const buf = Buffer.from(await r.arrayBuffer());
  if (buf.length > MAX_PDF_BYTES) throw new Error("pdf too large");
  let pages = parsePdf(buf);
  const useful = (ps) => ps.some((p) => (p.rolls && p.rolls.length) ||
    (p.rows && p.rows.length));
  if (!useful(pages)) {
    const inflated = parsePdfPages(await pdfPagesInflated(buf));
    if (useful(inflated)) pages = inflated;
  }
  if (!useful(pages) && allowOcr && buf.length < 5 * 1024 * 1024) {
    // Pure scan, no text layer at all: OCR fallback for ANY result
    // notice (pass/fail/retotal), not only re-totaling.
    const ocr = await ocrAnyPages(url);
    if (useful(ocr)) pages = ocr;
  }
  pdfCache.set(url, { at: Date.now(), pages });
  return pages;
}
// Embedded OCR sometimes misreads a digit cleanly (12753 -> 12773).
// In a sorted roll list, a token breaking order between neighbours
// with exactly one missing number in the gap is almost certainly
// that missing number: alias it, flagged repaired, never silent.
function repairedAliases(rolls) {
  const out = new Map(); // missing roll -> suspect token
  const nums = rolls.map((r) => parseInt(r, 10));
  for (let i = 1; i + 1 < rolls.length; i++) {
    const prev = nums[i - 1], cur = nums[i], next = nums[i + 1];
    if (prev < next && (cur <= prev || cur >= next) && next - prev === 2)
      out.set(String(prev + 1), rolls[i]);
  }
  return out;
}
function sameRoll(a, b) {
  return a === b || a.replace(/^0+/, "") === b.replace(/^0+/, "");
}

module.exports = async function handler(req, res) {
  if (req.method === "OPTIONS") { cors(res); res.statusCode = 204; return res.end(); }
  const q = String((req.query && req.query.q) || "").trim();
  const listOnly = !!(req.query && req.query.list);
  const maxPosts = Math.min(30, Math.max(1, parseInt(req.query && req.query.posts, 10) || 8));
  const postId = parsePostId(req.query && req.query.post);
  if (req.query && req.query.post != null && String(req.query.post).trim() !== "" && !postId)
    return json(res, 400, { ok: false, error: "post must be a result notice id from ?list=1" });
  try {
    let notices;
    if (postId && !listOnly) {
      // Scoped: fetch exactly the chosen notice (works even when it
      // has fallen out of the latest-notices window).
      const oneUrl = "https://exam.ku.edu.np/?rest_route=/wp/v2/posts/" + postId +
        "&_fields=id,date,link,title,content";
      const r = await fetchT(oneUrl, 15000);
      if (r.status === 404)
        return json(res, 404, { ok: false, scoped: true, post: postId, error: "result notice not found" });
      if (!r.ok) return json(res, 502, { ok: false, error: "KU exam site unreachable" });
      const post = await r.json();
      if (!post || post.id !== postId || !isResultPost(post))
        return json(res, 404, { ok: false, scoped: true, post: postId, error: "result notice not found" });
      notices = [noticeOf(post)];
    } else {
      const r = await fetchT(POSTS_URL, 15000);
      if (!r.ok) return json(res, 502, { ok: false, error: "KU exam site unreachable" });
      const posts = (await r.json()).filter(isResultPost).slice(0, maxPosts);
      notices = posts.map(noticeOf);
    }
    if (listOnly) return json(res, 200, { ok: true, notices });
    if (!q) return json(res, 400, { ok: false, error: "q required (roll, registration, or name)" });

    const isReg = /^\d{6}\s*-\s*\d{2}$/.test(q) || /^\d{8}$/.test(q.replace(/-/g, ""));
    const isRoll = !isReg && /^\d{4,7}$/.test(q);
    const qReg = isReg ? q.replace(/[^0-9]/g, "").replace(/(\d{6})(\d{2})/, "$1-$2") : null;
    const qName = (!isReg && !isRoll) ? q.toLowerCase() : null;

    const jobs = [];
    for (const n of notices) for (const pdf of n.pdfs) jobs.push({ notice: n, pdf });
    const scanned = await Promise.all(jobs.slice(0, 14).map(async (j) => {
      try { return { ...j, pages: await getPdfPages(j.pdf, j.notice.title, !!postId || /re-?total|re-?evaluation/i.test(j.notice.title)) }; }
      catch (e) { return { ...j, pages: [], error: String(e.message || e) }; }
    }));

    const matches = [];
    for (const { notice, pdf, pages } of scanned) {
      const passRolls = new Set(), failRolls = new Set();
      for (const pg of pages) {
        if (pg.kind === "pass") pg.rolls.forEach((x) => passRolls.add(x));
        if (pg.kind === "fail") pg.rows.forEach((x) => x.roll && failRolls.add(x.roll));
      }
      for (const pg of pages) {
        const base = {
          noticeId: notice.id,
          notice: notice.title, date: notice.date, link: notice.link,
          pdf, page: pg.page, heading: pg.heading,
        };
        if (isRoll && (pg.kind === "pass" || pg.kind === "subject-pass")) {
          if (pg.rolls.some((x) => sameRoll(x, q)))
            matches.push({ ...base, status: pg.kind, roll: q,
              conflict: [...failRolls].some((x) => sameRoll(x, q)) });
          else if (repairedAliases(pg.rolls).has(q))
            matches.push({ ...base, status: pg.kind, roll: q, repaired: true,
              conflict: [...failRolls].some((x) => sameRoll(x, q)) });
        }
        if (isRoll || isReg) {
          for (const row of pg.rows) {
            const hit = (isRoll && row.roll && sameRoll(row.roll, q)) ||
                        (isReg && row.reg === qReg);
            if (hit) matches.push({ ...base,
              status: pg.kind === "retotal" ? (row.passed ? "retotal-pass" : "retotal-fail") : pg.kind,
              roll: row.roll, reg: row.reg, courses: row.courses,
              ...(pg.kind === "retotal" ? { program: row.program, part: row.part,
                courseTitle: row.courseTitle, gradeBefore: row.gradeBefore,
                gradeAfter: row.gradeAfter, finalGrade: row.finalGrade,
                passed: row.passed, verdict: row.verdict } : {}),
              conflict: row.roll ? [...passRolls].some((x) => sameRoll(x, row.roll)) : false });
          }
        }
        if (qName) {
          const line = pg.lines.find((l) => l.toLowerCase().includes(qName));
          if (line) matches.push({ ...base, status: "name-found", line: line.slice(0, 200) });
        }
      }
    }
    return json(res, 200, {
      ok: true, q, type: isReg ? "registration" : isRoll ? "roll" : "name",
      scoped: !!postId,
      ...(postId ? { post: postId, notice: notices[0] } : {}),
      scannedNotices: notices.length,
      scannedPdfs: scanned.filter((s) => s.pages.length).length,
      matches,
      note: "KU result PDFs list Examination Roll No. (pass) and Reg. No. + roll + failed courses (fail). " +
        "No names in undergraduate results. OCR can misread digits — always verify in the official PDF page shown. " +
        "Not found does not mean failed.",
    });
  } catch (e) {
    return json(res, 502, { ok: false, error: String((e && e.message) || e).slice(0, 200) });
  }
};
module.exports._test = { pdfPages, pdfPagesInflated, parsePdf, parsePdfPages, rollTokens, normDigits, coursesOf, parsePostId, noticeOf, isResultPost, retotalRows, classify };
