// Harry Potter 2026 S01E01 download: signed R2 starts fast,
// no busy page, exact 1080p, no landing/ads. Mocked fetch.
// Run: node tests/harry-download.test.mjs
import assert from "node:assert";
process.env.ARCHIVE_FALLBACK_BASE = "";
process.env.DIRECT_FALLBACK_BASE = "https://minter.example";
const rot13 = (s) => s.replace(/[a-zA-Z]/g, (c) =>
  String.fromCharCode(((c.charCodeAt(0) - (c <= "Z" ? 65 : 97) + 13) % 26) +
    (c <= "Z" ? 65 : 97)));
const b64 = (s) => Buffer.from(s, "utf8").toString("base64");
function greenPage(filePage) {
  const o = b64(JSON.stringify({ o: b64(filePage) }));
  return `<script>s('o','${b64(b64(rot13(o)))}')</script>`;
}
const R2 = "https://abc123.r2.cloudflarestorage.com/" +
  "Harry.Potter.S01E01.1080p.mkv?sig=x";
let mode = {}, r2Hits = 0, pixelHits = 0;
const delay = (ms, v) => new Promise((r) => setTimeout(() => r(v), ms));
function mockFetch(url, init = {}) {
  const u = new URL(String(url)), host = u.hostname;
  const respond = (status, body, headers = {}) =>
    Promise.resolve(new Response(body, { status, headers }));
  if (host === "greenmotors.club") {
    const page = u.searchParams.get("id") === "hub"
      ? "https://hubcloud.mov/drive/abc123"
      : "https://hubdrive.blog/file/3698689878";
    return respond(200, greenPage(page), { "content-type": "text/html" });
  }
  if (host === "hubcloud.mov" && u.pathname.startsWith("/drive/zd/"))
    return respond(200,
      `<script>var T = "tok1", S = {"name":"Harry.Potter.S01E01.1080p.mkv",` +
      `"size":2506019061,"state":"ready",` +
      `"link":"https://ddl2.example.workers.dev/123/Harry.Potter.S01E01.1080p.mkv.zip",` +
      `"links":["https://ddl2.example.workers.dev/123/Harry.Potter.S01E01.1080p.mkv.zip"]};</script>`,
      { "content-type": "text/html" });
  if (host === "hubcloud.mov")
    return respond(200,
      `<a href="https://gamerxyt.com/hubcloud.php?host=x&id=1">Generate</a>`,
      { "content-type": "text/html" });
  if (host === "gamerxyt.com")
    return respond(200,
      `<a href="https://pixeldrain.dev/u/dead1">Download [PixelServer]</a>` +
      `<a href="${R2}">Download [FSL Server]</a>` +
      `<a href="https://hubcloud.mov/drive/zd/tok1">Download [TBOX Server]</a>` +
      `<a href="https://gofile.io/d/xyz">Download [Gofile Server]</a>`,
      { "content-type": "text/html" });
  if (host === "hubdrive.blog") {
    if (u.pathname.startsWith("/dl"))
      return respond(200,
        `<a href="https://ddl3.example.workers.dev/Harry.Potter.S01E01.1080p.mkv">Download Here</a>`,
        { "content-type": "text/html" });
    if (mode.driveDead)
      return respond(200, JSON.stringify({ code: "408" }),
        { "content-type": "application/json" });
    const ajax = respond(200,
      JSON.stringify({ code: "200", file: "/dl/?id=3698689878" }),
      { "content-type": "application/json" });
    return mode.slowDrive ? delay(3000, ajax) : ajax;
  }
  if (host.endsWith(".r2.cloudflarestorage.com")) {
    r2Hits++;
    if (mode.r2Busy) return respond(429, "slow down", { "retry-after": "30" });
    if (mode.r2Dead) return respond(401, "<Error>Unauthorized</Error>",
      { "content-type": "application/xml" });
    const range = (init.headers && (init.headers.Range || init.headers.range)) || "";
    assert.match(range, /^bytes=/, "client Range forwarded to R2");
    return respond(206, Buffer.alloc(1024, 0x1a), {
      "content-type": "application/octet-stream",
      "content-range": "bytes 0-1023/2506019068",
      "content-length": "1024", "accept-ranges": "bytes",
    });
  }
  if (host === "pixeldrain.dev") { pixelHits++; return delay(2500, new Response("gone", { status: 404 })); }
  if (host === "gofile.io") return respond(200, "<html>landing</html>", { "content-type": "text/html" });
  if (host.endsWith(".workers.dev"))
    return respond(206, Buffer.alloc(1024, 0x1a), {
      "content-type": "video/x-matroska",
      "content-range": "bytes 0-1023/2506019061", "content-length": "1024",
    });
  if (host === "minter.example") return respond(302, "", { location: "https://x.example.workers.dev/f.mkv" });
  return respond(404, "unmocked " + host);
}
globalThis.fetch = mockFetch;
function mockRes() {
  return { headers: {}, statusCode: 0, body: "", chunks: [],
    on() {}, setHeader(k, v) { this.headers[k.toLowerCase()] = v; },
    status(c) { this.statusCode = c; return this; },
    json(b) { this.body = JSON.stringify(b); return this; },
    send(b) { this.body = String(b); return this; },
    write(c) { this.chunks.push(c); }, end() { return this; } };
}
let ip = 1;
async function tap(caseName) {
  const mod = await import(`../api/resolve-movie.js?case=${caseName}`);
  const res = mockRes(), t0 = Date.now();
  await mod.default({ query: {
      green: "https://greenmotors.club/?id=hub|https://greenmotors.club/?id=drive",
      qual: "1080p", sn: "1", ep: "1", own: "2" },
    headers: { range: "bytes=0-1023" }, method: "GET",
    socket: { remoteAddress: "10.0.1." + (ip++) } }, res);
  return { res, ms: Date.now() - t0, mod };
}
// Unit: signed R2 outranks pixeldrain/workers/r2.dev.
{
  const { directRank } = await import("../api/resolve-movie.js?case=unit");
  assert.ok(directRank(R2) < directRank("https://pixeldrain.dev/api/file/x?download"));
  assert.ok(directRank("https://pixeldrain.dev/api/file/x?download") <
    directRank("https://x.workers.dev/f.mkv"));
  assert.ok(directRank("https://x.workers.dev/f.mkv") <
    directRank("https://pub-x.r2.dev/f.mkv"));
}
// 1. Signed R2 live, HubDrive mint slow (3s), pixeldrain dead
//    slow: download starts proxied 206 fast, ONE R2 hit (no
//    probe+proxy double hit), pixeldrain never probed.
mode = { slowDrive: true }; r2Hits = 0; pixelHits = 0;
{
  const { res, ms } = await tap("harryr2");
  assert.equal(res.statusCode, 206, "proxied R2 range, not busy/302");
  assert.equal(res.headers["content-range"], "bytes 0-1023/2506019068");
  assert.match(res.headers["content-disposition"], /Harry\.Potter\.S01E01\.1080p\.mkv/);
  assert.ok(!res.headers.location, "never 302 to R2");
  assert.equal(Buffer.concat(res.chunks).length, 1024);
  assert.equal(r2Hits, 1, `R2 hit once, got ${r2Hits}`);
  assert.equal(pixelHits, 0, "dead pixeldrain not probed before R2");
  assert.ok(ms < 2500, `start took ${ms}ms`);
  console.log("harry signed-R2 proxied start", ms + "ms");
}
// 2. Signed R2 429: same tap falls to live workers mirror
//    302 exact 1080p, no busy page, no landing.
mode = { r2Busy: true }; r2Hits = 0;
{
  const { res, ms } = await tap("harry429");
  assert.equal(res.statusCode, 302);
  assert.match(res.headers.location, /\.workers\.dev\/.*Harry\.Potter\.S01E01\.1080p\.mkv/);
  assert.ok(!/gofile|greenmotors|hubcloud|hubdrive/.test(res.headers.location));
  assert.ok(ms < 8000, `fallback took ${ms}ms`);
  console.log("harry R2-429 -> workers direct", ms + "ms");
}
// 3. Live 29 Dec shape: signed R2 401 (revoked), PixelDrain
//    404, HubDrive dead — only the TBOX ready zip is live.
//    It was filtered out as a mediator, giving the busy
//    page; now it unwraps and wins the race, exact 1080p.
mode = { r2Dead: true, driveDead: true }; r2Hits = 0;
{
  const { res, ms } = await tap("harrytbox");
  assert.equal(res.statusCode, 302, "TBOX direct, not busy page");
  assert.match(res.headers.location,
    /ddl2\.example\.workers\.dev\/123\/Harry\.Potter\.S01E01\.1080p\.mkv\.zip/);
  assert.ok(!/gofile|greenmotors|hubcloud|hubdrive/.test(res.headers.location));
  assert.ok(ms < 8000, `tbox fallback took ${ms}ms`);
  console.log("harry R2-401 -> TBOX zip direct", ms + "ms");
}
console.log("harry-download tests ok");
