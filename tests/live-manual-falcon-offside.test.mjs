import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";

const handler = createRequire(import.meta.url)("../api/sources.js");

// --- fixtures -------------------------------------------------
const tsSeg = () => {
  const ts = Buffer.alloc(188 * 4, 0x11);
  ts[0] = 0x47; ts[188] = 0x47; ts[376] = 0x47; ts[564] = 0x47;
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4]), ts]);
};
const webpSeg = Buffer.concat([
  Buffer.from("RIFFxxxxWEBPVP8X", "latin1"), Buffer.alloc(1024, 0x22)]);
const kingPlaylist = (seg) =>
  "#EXTM3U\n#EXT-X-TARGETDURATION:2\n#EXTINF:2.000,\n" + seg + "\n";
const PNG_SEG = "https://p19-common-sign.tiktokcdn.com/x/a~tplv-tiktokx-origin.image?sig=1";
const WEBP_SEG = "https://p16-common-sign.tiktokcdn-us.com/x/b~tplv-tiktokx-origin.image?sig=2";

// Offside PC blob: same construction as the league player
// (HMAC-SHA256 secret -> AES-GCM key, iv.ct b64url).
const PC_SECRET = "test-pc-secret-0123456789";
const b64url = (b) => Buffer.from(b).toString("base64")
  .replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
async function pcEnc(sourceId, obj) {
  const enc = new TextEncoder();
  const hk = await crypto.subtle.importKey("raw", enc.encode(PC_SECRET),
    { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const kb = await crypto.subtle.sign("HMAC", hk,
    enc.encode("pcblob:" + sourceId));
  const ak = await crypto.subtle.importKey("raw", kb,
    { name: "AES-GCM" }, false, ["encrypt"]);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, ak,
    enc.encode(JSON.stringify(obj)));
  return b64url(iv) + "." + b64url(ct);
}
const KID = "a".repeat(32), KEY = "b".repeat(32);
const pcBlob = await pcEnc("src_pc1", {
  url: "https://cdn.example.test/live/manifest.mpd",
  type: "dash", kid: KID, key: KEY,
});
const leaguePage = "<html><head></head><body><script>" +
  "const PC_BLOB_SECRET = '" + PC_SECRET + "';" +
  "</script><video></video></body></html>";
const offsideSources = [
  { id: "src_normal", name: "Home vs Away", type: "dash" },
  { id: "src_pc1", name: "Home vs Away — PC only", type: "dash",
    pc_only: true, enc: pcBlob },
  { id: "src_tim", name: "Bravo", type: "iframe", tim: true,
    url: "https://offside.st/embed/tim/x-0" },
];

globalThis.fetch = async (url, init) => {
  const u = new URL(String(url));
  const h = u.hostname;
  if (h === "dovomin.cyou") {
    if (u.pathname === "/web714")
      return new Response(kingPlaylist(PNG_SEG), { status: 200 });
    if (u.pathname === "/web728")
      return new Response(kingPlaylist(WEBP_SEG), { status: 200 });
    return new Response("unknown channel", { status: 404 });
  }
  if (h.endsWith("tiktokcdn.com"))
    return new Response(tsSeg(), { status: 206,
      headers: { "content-type": "image/png" } });
  if (h.endsWith("tiktokcdn-us.com"))
    return new Response(webpSeg, { status: 206,
      headers: { "content-type": "image/webp" } });
  if (h === "offside.st" && u.pathname === "/api/v1/events/resolve")
    return new Response(JSON.stringify({ success: true, data: {
      clean_slug: u.searchParams.get("slug"), sources: offsideSources,
    } }), { status: 200, headers: { "content-type": "application/json" } });
  if (h === "offside.st" && u.pathname.startsWith("/embed/"))
    return new Response(leaguePage, { status: 200,
      headers: { "content-type": "text/html" } });
  // sf legs fail -> deterministic ad-stripped embed fallback
  if (h === "strmfree.st" || h === "mret.balenshah.tech")
    return new Response("no", { status: 404 });
  return new Response("no", { status: 404 });
};

let ipSeq = 90;
async function call(query) {
  const chunks = [];
  const headers = {};
  const res = {
    statusCode: 0,
    setHeader(k, v) { headers[k.toLowerCase()] = v; },
    write(c) { chunks.push(Buffer.from(c)); },
    end(b) { if (b) chunks.push(Buffer.from(b)); },
  };
  await handler({
    method: "GET", query,
    headers: { host: "local", "x-real-ip": `203.0.113.${ipSeq++}` },
  }, res);
  const body = Buffer.concat(chunks);
  return { status: res.statusCode, headers, body,
           text: body.toString("utf8"),
           json: () => JSON.parse(body.toString("utf8")) };
}

test("falcon validator: embdlol/strmfree accepted, evil host rejected", async () => {
  const emb = await call({ resolve: "1", kind: "falcon", nopeer: "1",
    ref: "https://embdlol.st/embed/01a2d173-e70c-7587-96ef-3596d576cb45" });
  assert.equal(emb.status, 200);
  assert.equal(emb.json().kind, "pit");
  assert.equal(emb.json().watchId, "01a2d173-e70c-7587-96ef-3596d576cb45");
  assert.match(emb.json().iframe, /embdlol\.st\/embed\//);

  const sf = await call({ resolve: "1", kind: "falcon", nopeer: "1",
    ref: "https://strmfree.st/embed/soccer/ipswich-town-vs-arsenal1080p" });
  assert.equal(sf.status, 200);
  assert.equal(sf.json().kind, "iframe");
  assert.match(sf.json().url, /player=1/);
  assert.match(sf.json().url, /phost=strmfree\.st/);

  const evil = await call({ resolve: "1", kind: "falcon", nopeer: "1",
    ref: "https://evil.example.test/embed/abc" });
  assert.equal(evil.status, 400);
});

test("falcon kingdome PNG/TS: direct HLS strip proxy", async () => {
  const r = await call({ resolve: "1", kind: "falcon", nopeer: "1",
    ref: "https://kingdome.top/new-stream-embed/web714" });
  assert.equal(r.status, 200);
  assert.equal(r.json().kind, "hls");
  assert.match(r.json().url, /kingplay=1&ch=web714/);

  const pl = await call({ kingplay: "1", ch: "web714" });
  assert.equal(pl.status, 200);
  assert.match(pl.text, /^#EXTM3U/);
  assert.match(pl.text, /kingseg=1&mu=/);
  assert.doesNotMatch(pl.text, /tiktokcdn\.com\/x\/a/);

  const seg = await call({ kingseg: "1", mu: PNG_SEG });
  assert.equal(seg.status, 200);
  assert.equal(seg.body[0], 0x47); // PNG prefix stripped server-side
  assert.equal(seg.body[188], 0x47);

  const badSeg = await call({ kingseg: "1",
    mu: "https://evil.example.test/x.image" });
  assert.equal(badSeg.status, 400);
});

test("falcon kingdome WebP/ALPH + dead channel: embed fallback kept", async () => {
  const webp = await call({ resolve: "1", kind: "falcon", nopeer: "1",
    ref: "https://kingdome.top/new-stream-embed/web728" });
  assert.equal(webp.json().kind, "iframe");
  assert.match(webp.json().url, /player=1/);
  assert.match(webp.json().url, /phost=kingdome\.top/);

  const dead = await call({ resolve: "1", kind: "falcon", nopeer: "1",
    ref: "https://kingdome.top/new-stream-embed/web745" });
  assert.equal(dead.json().kind, "iframe");
  assert.match(dead.json().url, /phost=kingdome\.top/);
});

test("offside league pc_only enc: AES-GCM dash extraction", async () => {
  const pc = await call({ resolve: "1", kind: "offside", nopeer: "1",
    ref: "https://offside.st/embed/laliga/2027-01-02/home-away/2" });
  assert.equal(pc.status, 200);
  assert.equal(pc.json().kind, "dash");
  assert.equal(pc.json().url, "https://cdn.example.test/live/manifest.mpd");
  assert.deepEqual(pc.json().key, [KID, KEY]);
});

test("offside league non-pc row: ad-stripped embed fallback", async () => {
  const normal = await call({ resolve: "1", kind: "offside", nopeer: "1",
    ref: "https://offside.st/embed/laliga/2027-01-02/home-away/1" });
  assert.equal(normal.json().kind, "iframe");
  assert.match(normal.json().url, /player=1/);
  assert.match(normal.json().url, /phost=offside\.st/);
  // slug/sourceIndex carried for the league player
  assert.match(normal.json().url, /slug=home-away/);
  assert.match(normal.json().url, /sourceIndex=0/);
});
