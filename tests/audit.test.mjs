import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";

process.env.DEBUG_TOKEN = "test-debug";
const handler = createRequire(import.meta.url)("../api/sources.js");

const start = new Date(Date.now() + 3 * 3600e3).toISOString();
const falconRow = (h, a, ref) => JSON.stringify({
  category: "EFL Championship",
  details: { text1: start, text2: h, text3: a, note: "x".repeat(260) },
  iframeStreams: [{ src: ref }],
  status: "upcoming",
}).replace(/\//g, "\\/");
const falconHtml = "<html><script>self.__next_f.push([1,\"" +
  [falconRow("Wrexham", "Blackburn Rovers", "https://kingdome.top/embed/abc"),
   falconRow("Burnley", "Lincoln City", "https://kingdome.top/embed/abc"),
   falconRow("Watford", "Wolverhampton Wanderers", "https://streamec.st/embed/xyz")]
    .join(",").replace(/"/g, "\\\"") + "\"])</script></html>";
const tap4Json = JSON.stringify({ data: { events: [
  { eventId: "wrexham-blackburn_1", name: "Wrexham vs Blackburn Rovers",
    competition: "EFL Championship", category: "Football",
    startTime: Date.now() + 3 * 3600e3, status: "upcoming" },
  { eventId: "burnley-lincoln_2", name: "Burnley vs Lincoln City",
    competition: "EFL Championship", category: "Football",
    startTime: Date.now() + 3 * 3600e3, status: "upcoming" },
] } });

globalThis.fetch = async (url) => {
  const u = new URL(String(url));
  if (u.hostname.endsWith("falconstreams.st"))
    return new Response(falconHtml, { status: 200 });
  if (u.hostname.endsWith("tap4sport.st"))
    return new Response(tap4Json, { status: 200 });
  if (u.hostname === "streamer.st")
    return new Response(
      "<html><head></head><body><script>var PopUnder={};PopUnder.init=function(){};</script>" +
      "<video></video><script>var player=1;</script></body></html>",
      { status: 200, headers: { "content-type": "text/html" } });
  if (u.hostname === "reedstreams.pk")
    return new Response("<html><video></video></html>", { status: 200 });
  if (u.hostname === "minter.balenshah.tech")
    return new Response(JSON.stringify(
      { kind: "dash", url: "https://cdn.example.test/m.mpd", key: ["aa", "bb"] }),
      { status: 200, headers: { "content-type": "application/json" } });
  return new Response("no", { status: 404 });
};

let ipSeq = 40;
async function call(query) {
  let body = "";
  const headers = {};
  const res = {
    statusCode: 0,
    setHeader(k, v) { headers[k.toLowerCase()] = v; },
    end(b) { body = b || ""; },
  };
  await handler({
    method: "GET", query,
    headers: { host: "local", "x-debug-token": "test-debug",
               "x-real-ip": `203.0.113.${ipSeq++}` },
  }, res);
  return { status: res.statusCode, headers, body,
           json: () => JSON.parse(body) };
}

test("falcon/tap4 collectors parse live shapes, shared falcon ref conflicts", async () => {
  const r = await call({ list: "1", debug: "1", nofallback: "1" });
  const j = r.json();
  assert.equal(j.debug.falcon.n, 3);
  assert.equal(j.debug.tap4.n, 2);
  const kinds = {};
  for (const m of j.matches) for (const s of m.sources)
    kinds[s.kind] = (kinds[s.kind] || 0) + 1;
  // Shared kingdome ref on two same-time fixtures: conflict-
  // rejected for both; unique falcon + both tap4 serve.
  assert.deepEqual(kinds, { tap4: 2, falcon: 1 });
});

test("fx2 and falcon unknown embeds resolve via ad-strip proxy", async () => {
  const fx2 = await call({ resolve: "1", kind: "fx2",
    ref: "https://rigiy.st/event/abc?source=manual&stream=1" });
  assert.equal(fx2.json().kind, "iframe");
  assert.match(fx2.json().url, /player=1/);
  assert.match(fx2.json().url, /phost=rigiy\.st/);
  const falcon = await call({ resolve: "1", kind: "falcon",
    ref: "https://kingdome.top/embed/abc" });
  assert.match(falcon.json().url, /player=1/);
  assert.match(falcon.json().url, /phost=kingdome\.top/);
});

test("player proxy strips PopUnder lib, keeps player", async () => {
  const r = await call({ player: "1", phost: "streamer.st",
                         ppath: "/embed/abc" });
  assert.equal(r.status, 200);
  assert.doesNotMatch(r.body, /PopUnder/);
  assert.match(r.body, /<video>/);
  assert.match(r.headers["content-security-policy"], /rigiy\.st/);
});

test("reed alpha iframe falls back to peer dash", async () => {
  const r = await call({ resolve: "1", kind: "reed",
    ref: "https://reedstreams.pk/embed/game/a-vs-b-9" });
  assert.equal(r.json().kind, "dash");
  assert.equal(r.json().url, "https://cdn.example.test/m.mpd");
});
