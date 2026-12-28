import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import { createRequire } from "node:module";

const handler = createRequire(import.meta.url)("../api/sources.js");
const src = fs.readFileSync(new URL("../api/sources.js", import.meta.url), "utf8");

// Minimal identity unwrapBytes WASM (copies 0x100 -> 0x3000,
// returns len): same export/memory shape as the page gate.
function leb(n) { const o = []; do { let b = n & 0x7f; n >>= 7; if (n) b |= 0x80; o.push(b); } while (n); return o; }
function sleb(n) { const o = []; let more = true; while (more) { let b = n & 0x7f; n >>= 7; if ((n === 0 && !(b & 0x40)) || (n === -1 && (b & 0x40))) more = false; else b |= 0x80; o.push(b); } return o; }
const sec = (id, payload) => [id, ...leb(payload.length), ...payload];
const vec = (items) => [...leb(items.length), ...items.flat()];
const name = (s) => [...leb(s.length), ...Buffer.from(s)];
function identityWasm() {
  const body = [
    0x41, ...sleb(0), 0x21, 0x02,             // i = 0
    0x02, 0x40, 0x03, 0x40,                   // block { loop {
    0x20, 0x02, 0x20, 0x00, 0x4f, 0x0d, 0x01, //   if i>=len break
    0x41, ...sleb(0x3000), 0x20, 0x02, 0x6a,  //   dst = 0x3000+i
    0x41, ...sleb(0x100), 0x20, 0x02, 0x6a,   //   src = 0x100+i
    0x2d, 0x00, 0x00, 0x3a, 0x00, 0x00,       //   mem[dst]=mem[src]
    0x20, 0x02, 0x41, 0x01, 0x6a, 0x21, 0x02, //   i++
    0x0c, 0x00, 0x0b, 0x0b,                   // } }
    0x20, 0x00, 0x0b,                         // return len
  ];
  const funcBody = [...leb(1 + 2 + body.length), 1, 1, 0x7f, ...body];
  return Buffer.from([
    0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00,
    ...sec(1, vec([[0x60, 2, 0x7f, 0x7f, 1, 0x7f]])),
    ...sec(3, vec([[0]])),
    ...sec(5, vec([[0, 1]])),
    ...sec(7, vec([[...name("memory"), 2, 0], [...name("unwrapBytes"), 0, 0]])),
    ...sec(10, vec([funcBody])),
  ]);
}

const box = (type, payload) => {
  const b = Buffer.alloc(8 + payload.length);
  b.writeUInt32BE(b.length, 0); b.write(type, 4, "latin1");
  payload.copy(b, 8); return b;
};
const u32 = (n) => { const b = Buffer.alloc(4); b.writeUInt32BE(n >>> 0); return b; };

const KID = "00112233445566778899aabbccddeeff";
const KEY = Buffer.from("0123456789abcdef0123456789abcdef", "hex");
const IV = Buffer.from("0102030405060708", "hex");

function dashFixture(keyForEncrypt) {
  // Plain sample: two length-prefixed NALs filling the sample.
  const nal = (type, len) => {
    const b = Buffer.alloc(4 + len); b.writeUInt32BE(len, 0); b[4] = type;
    b.fill(0x88, 5); return b;
  };
  const plain = Buffer.concat([nal(6, 3), nal(5, 24)]);
  const cipher = crypto.createCipheriv("aes-128-ctr", keyForEncrypt,
    Buffer.concat([IV, Buffer.alloc(8)]));
  const enc = Buffer.concat([cipher.update(plain), cipher.final()]);
  const tenc = box("tenc", Buffer.concat([
    u32(0), Buffer.from([0, 0, 1, 8]), Buffer.from(KID, "hex")]));
  const init = Buffer.concat([
    box("ftyp", Buffer.from("isom0000isomavc1", "latin1")),
    box("moov", tenc),
  ]);
  const tfhd = box("tfhd", Buffer.concat([u32(0), u32(1)]));
  const senc = box("senc", Buffer.concat([
    u32(2), u32(1), IV,
    Buffer.from([0, 1, 0, 0]), u32(plain.length),
  ]));
  const buildMoof = (dataOffset) => box("moof", Buffer.concat([
    box("mfhd", Buffer.concat([u32(0), u32(1)])),
    box("traf", Buffer.concat([
      tfhd,
      box("trun", Buffer.concat([
        u32(0x201), u32(1), u32(dataOffset), u32(plain.length)])),
      senc,
    ])),
  ]));
  const moof = buildMoof(buildMoof(0).length + 8);
  const media = Buffer.concat([moof, box("mdat", enc)]);
  const mpd = `<?xml version="1.0"?><MPD type="dynamic"><Period>` +
    `<AdaptationSet mimeType="video/mp4">` +
    `<ContentProtection schemeIdUri="urn:mpeg:dash:mp4protection:2011" ` +
    `value="cenc" default_KID="${KID}"/>` +
    `<SegmentTemplate timescale="25000" media="seg$Number$.m4s" ` +
    `initialization="init.mp4" startNumber="1">` +
    `<SegmentTimeline><S t="0" d="100000" r="0"/></SegmentTimeline>` +
    `</SegmentTemplate><Representation id="1" bandwidth="1000"/>` +
    `</AdaptationSet></Period></MPD>`;
  return { init, media, mpd };
}

const b64 = (x) => Buffer.from(x).toString("base64");
function packedPage(items) {
  const packed = { v: 424242, s: b64(Buffer.alloc(16, 7)), items };
  return `<html><script>const PACKED_CANDIDATES = ${JSON.stringify(packed)};</script></html>`;
}
const item = (source, provider, url, key = KEY) => ({
  source, provider, kind: "dash", kid: KID, u: b64(url), k: b64(key),
});

const counts = { page: 0, wasm: 0, manifest: 0, segment: 0 };
const good = dashFixture(KEY);
const wrongKey = dashFixture(Buffer.alloc(16, 0xaa));
let pageHtml = "";
globalThis.fetch = async (url) => {
  const u = new URL(String(url));
  const cors = { "access-control-allow-origin": "*" };
  if (u.hostname === "reedstreams.pk" && u.pathname.endsWith("player_gate.wasm")) {
    counts.wasm++;
    return new Response(identityWasm(), { status: 200, headers: cors });
  }
  if (u.hostname === "reedstreams.pk") {
    counts.page++;
    return new Response(pageHtml, { status: 200, headers: cors });
  }
  if (u.pathname.endsWith("/manifest.mpd")) {
    counts.manifest++;
    const fx = u.hostname.startsWith("wrong") ? wrongKey : good;
    return new Response(fx.mpd, { status: 200, headers: cors });
  }
  if (u.pathname.endsWith("/bad.mpd"))
    return new Response("no", { status: 404, headers: cors });
  if (u.pathname.endsWith("/init.mp4") || u.pathname.endsWith(".m4s")) {
    counts.segment++;
    const fx = u.hostname.startsWith("wrong") ? wrongKey : good;
    return new Response(u.pathname.endsWith("init.mp4") ? fx.init : fx.media,
      { status: 200, headers: cors });
  }
  return new Response("no", { status: 404, headers: cors });
};

let ipSeq = 10;
async function resolve(ref) {
  let body = "";
  const res = {
    statusCode: 0,
    setHeader() {},
    end(b) { body = b || ""; },
  };
  await handler({
    method: "GET",
    query: { resolve: "1", kind: "reed", ref },
    headers: { host: "minter.example", "x-real-ip": `203.0.113.${ipSeq++}` },
  }, res);
  return { status: res.statusCode, out: JSON.parse(body) };
}

test("reed alpha: failover to proven dash, generic shape, wasm memo", async () => {
  pageHtml = packedPage([
    item("CHAN A", "alpha", "https://cdn.example.test/bad.mpd"),
    item("CHAN B", "alpha", "https://cdn.example.test/manifest.mpd"),
    item("CHAN B", "alpha", "https://cdn.example.test/manifest.mpd"),
  ]);
  const r1 = await resolve("https://reedstreams.pk/embed/game/a-vs-b-1");
  assert.equal(r1.status, 200);
  assert.deepEqual(Object.keys(r1.out).sort(), ["key", "kind", "url"]);
  assert.equal(r1.out.kind, "dash");
  assert.equal(r1.out.url, "https://cdn.example.test/manifest.mpd");
  assert.deepEqual(r1.out.key, [KID, KEY.toString("hex")]);
  assert.equal(counts.wasm, 1);
  // Different match, same WASM version: page refetched, WASM memoised.
  const pageBefore = counts.page;
  const r2 = await resolve("https://reedstreams.pk/embed/game/c-vs-d-2");
  assert.equal(r2.out.kind, "dash");
  assert.equal(counts.page, pageBefore + 1);
  assert.equal(counts.wasm, 1);
});

test("reed alpha: wrong key falls back to ad-stripped embed, server kept", async () => {
  pageHtml = packedPage([
    item("CHAN A", "alpha", "https://wrong.example.test/manifest.mpd"),
  ]);
  const r = await resolve("https://reedstreams.pk/embed/game/e-vs-f-3");
  assert.equal(r.out.kind, "iframe");
  assert.match(r.out.url, /player=1/);
  assert.match(r.out.url, /phost=reedstreams\.pk/);
});

test("reed alpha: no packed candidates -> embed fallback, negative memo", async () => {
  pageHtml = "<html><video></video></html>";
  const before = counts.page;
  const ref = "https://reedstreams.pk/embed/game/g-vs-h-4";
  const r1 = await resolve(ref);
  assert.equal(r1.out.kind, "iframe");
  const r2 = await resolve(ref);
  assert.equal(r2.out.kind, "iframe");
  assert.equal(counts.page, before + 1); // second hit served from memo
});

test("reed non-alpha embed keeps embed route, no fetch", async () => {
  const before = { ...counts };
  const r = await resolve("https://streamer.st/embed/abc");
  // Existing resolveSourceCached ad-shell post-process proxies it.
  assert.equal(r.out.kind, "iframe");
  assert.match(r.out.url, /player=1/);
  assert.match(r.out.url, /phost=streamer\.st/);
  assert.deepEqual(counts, before);
});

test("reed alpha wiring is present and rank unchanged", () => {
  assert.match(src, /reed: 8\.1/);
  assert.match(src, /PACKED_CANDIDATES/);
  assert.match(src, /player_gate\.wasm\?v=/);
  assert.match(src, /unwrapBytes\(ub\.length, salt\.length\)/);
  assert.match(src, /probeManifestPlayable\(cand\.url/);
});
