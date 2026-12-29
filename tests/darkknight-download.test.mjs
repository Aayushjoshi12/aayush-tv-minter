// Dark Knight download tap: direct file, no mediator landing,
// exact title/quality, one deadline. Mocked fetch only.
// Run: node tests/darkknight-download.test.mjs
import assert from "node:assert";

process.env.ARCHIVE_FALLBACK_BASE = "";
process.env.DIRECT_FALLBACK_BASE = "https://minter.example";

const rot13 = (s) => s.replace(/[a-zA-Z]/g, (c) =>
  String.fromCharCode(((c.charCodeAt(0) - (c <= "Z" ? 65 : 97) + 13) % 26) +
    (c <= "Z" ? 65 : 97)));
const b64 = (s) => Buffer.from(s, "utf8").toString("base64");
// Inverse of hubFilePage's greenmotors decode.
function greenPage(filePage) {
  const o = b64(JSON.stringify({ o: b64(filePage) }));
  return `<script>s('o','${b64(b64(rot13(o)))}')</script>`;
}
const CAND = (n, q = "1080p") =>
  `https://cand${n}.example.workers.dev/The.Dark.Knight.2008.${q}.mkv`;
let genCalls = 0;
let mode = {};
function mockFetch(url, init = {}) {
  const u = new URL(String(url));
  const host = u.hostname;
  const respond = (status, body, headers = {}) =>
    Promise.resolve(new Response(body, { status, headers }));
  if (host === "raw.githubusercontent.com") {
    if (u.pathname.includes("driveseed-index"))
      return respond(200, JSON.stringify(mode.dsIndex || {}),
        { "content-type": "application/json" });
    return respond(200, "{}", { "content-type": "application/json" });
  }
  if (host === "driveseed.org")
    return respond(200,
      "<title>The.Dark.Knight.(2008).1080p.mkv</title>Size: 1.4GB",
      { "content-type": "text/html" });
  if (host === "greenmotors.club") {
    if (mode.greenBlocked) return respond(403, "blocked");
    const id = u.searchParams.get("id");
    const page = id === "hub"
      ? "https://hubcloud.mov/drive/abc123"
      : "https://hubdrive.blog/file/4969509875";
    return respond(200, greenPage(page), { "content-type": "text/html" });
  }
  if (host === "hubcloud.mov")
    return respond(200,
      `<a href="https://gamerxyt.com/hubcloud.php?host=x&id=1">Generate</a>`,
      { "content-type": "text/html" });
  if (host === "gamerxyt.com") {
    genCalls++;
    return respond(200,
      `<a href="${CAND(genCalls, mode.quality)}">Download File [6 GB]</a>`,
      { "content-type": "text/html" });
  }
  if (host === "hubdrive.blog")
    return respond(200, JSON.stringify({ code: "408", file: "unavailable" }),
      { "content-type": "application/json" });
  if (host === "minter.example")
    return respond(302, "", { location: CAND(99, mode.quality) });
  if (host.endsWith(".workers.dev")) {
    if (mode.candidateDead)
      return respond(403, '{"error":{"code":403,"message":"quota"}}',
        { "content-type": "text/html" });
    return respond(206, Buffer.alloc(1024, 0x1a), {
      "content-type": "video/x-matroska",
      "content-range": "bytes 0-1023/6444624898",
      "content-length": "1024",
    });
  }
  return respond(404, "unmocked " + host);
}
globalThis.fetch = mockFetch;

function mockRes() {
  return {
    headers: {}, statusCode: 0, body: "",
    on() {}, setHeader(k, v) { this.headers[k.toLowerCase()] = v; },
    status(c) { this.statusCode = c; return this; },
    json(b) { this.body = JSON.stringify(b); return this; },
    send(b) { this.body = String(b); return this; },
    write() {}, end() { return this; },
  };
}
async function tap(caseName, query) {
  const mod = await import(`../api/resolve-movie.js?case=${caseName}`);
  const res = mockRes();
  const t0 = Date.now();
  await mod.default(
    { query, headers: {}, method: "GET",
      socket: { remoteAddress: "10.0.0.1" } }, res);
  return { res, ms: Date.now() - t0, mod };
}
const GREEN2 =
  "https://greenmotors.club/?id=hub|https://greenmotors.club/?id=drive";
const MOD = "mm|the-dark-knight-2008-hindi-480p-720p-1080p";

// Unit: exact-quality greens + signed-R2-first rank.
{
  const { exactGreens, directRank } =
    await import("../api/resolve-movie.js?case=unit");
  const g = ["a", "b", "c", "d"];
  assert.deepEqual(exactGreens(g, 2, "1080p"), ["a", "b"]);
  assert.deepEqual(exactGreens(g, 0, "2160p"), ["a"],
    "no own + qual must not widen into other qualities");
  assert.ok(directRank("https://x.r2.cloudflarestorage.com/f.mkv") <
    directRank("https://x.workers.dev/f.mkv"), "signed R2 before workers");
  assert.ok(directRank("https://x.workers.dev/f.mkv") <
    directRank("https://x.r2.dev/f.mkv"), "r2.dev last");
}

// 1. Dark Knight 1080p tap: direct file wins over archive,
//    wide parallel minting, no landing, fast.
mode = {}; genCalls = 0;
{
  const { res, ms } = await tap("dk1080",
    { green: GREEN2, mod: MOD, qual: "1080p", own: "2" });
  assert.equal(res.statusCode, 302);
  assert.match(res.headers.location, /\.workers\.dev\/The\.Dark\.Knight\.2008\.1080p\.mkv/);
  assert.ok(!/driveseed|thenaukriadda|moviesmod/.test(res.headers.location),
    "no mediator/landing");
  assert.ok(genCalls >= 3, `wide minting, got ${genCalls} generates`);
  assert.ok(ms < 5000, `tap took ${ms}ms`);
  console.log("dk1080 direct", ms + "ms", "generates", genCalls);
}

// 2. Worker egress: green decode blocked locally ->
//    cross-egress direct, still exact quality, no landing.
mode = { greenBlocked: true }; genCalls = 0;
{
  const { res, ms } = await tap("dkworker",
    { green: GREEN2, mod: MOD, qual: "1080p", own: "2" });
  assert.equal(res.statusCode, 302);
  assert.match(res.headers.location, /cand99\.example\.workers\.dev\/.*1080p\.mkv/);
  assert.ok(ms < 5000, `tap took ${ms}ms`);
  console.log("dkworker cross-egress direct", ms + "ms");
}

// 3. 2160p tap (slug only lists up to 1080p): direct 2160p
//    file, never the modlist landing the old code returned.
mode = { quality: "2160p" }; genCalls = 0;
{
  const { res } = await tap("dk2160",
    { green: GREEN2, mod: MOD, qual: "2160p", own: "2" });
  assert.equal(res.statusCode, 302);
  assert.match(res.headers.location, /2160p\.mkv/);
  assert.ok(!/moviesmod|thenaukriadda/.test(res.headers.location));
  console.log("dk2160 direct exact quality ok");
}

// 4. Direct quota-dead everywhere: exact-quality DriveSeed
//    page is the last resort (never mediator/modlist).
mode = { candidateDead: true,
  dsIndex: { "the dark knight 2008 1080p": "5lC6AlUDqqGbU801zpvf" } };
genCalls = 0;
{
  const { res, ms } = await tap("dkfallback",
    { green: GREEN2, mod: MOD, qual: "1080p", own: "2" });
  assert.equal(res.statusCode, 302);
  assert.equal(res.headers.location,
    "https://driveseed.org/file/5lC6AlUDqqGbU801zpvf");
  assert.ok(ms < 20000, `fallback tap took ${ms}ms`);
  console.log("dkfallback driveseed last resort", ms + "ms");
}

// 5. Direct dead + archive miss: honest 502 retry page,
//    no landing redirect at all.
mode = { candidateDead: true }; genCalls = 0;
{
  const { res, ms } = await tap("dk502",
    { green: GREEN2, mod: MOD, qual: "1080p", own: "2" });
  assert.equal(res.statusCode, 502);
  assert.ok(!res.headers.location, "no landing redirect");
  assert.match(res.body, /Retry download/);
  assert.ok(ms < 20000, `502 tap took ${ms}ms`);
  console.log("dk502 no landing", ms + "ms");
}

console.log("darkknight-download tests ok");
