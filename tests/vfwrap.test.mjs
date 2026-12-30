import test from "node:test";
import assert from "node:assert/strict";
import handler from "../api/stream.js";

// Server 5 vfwrap (30 Dec): popunder + paused play. Player
// refuses sandboxed iframes (stays paused), so the wrapper must
// NOT sandbox; it forces autoPlay=true on the player origin and
// shields the first click, auto-removing on PLAYER_EVENT playing
// so controls reach the player directly.

function mockRes() {
  const res = { headers: {}, code: 0, body: "" };
  res.setHeader = (k, v) => { res.headers[k.toLowerCase()] = v; };
  res.status = (c) => { res.code = c; return res; };
  res.json = (o) => { res.body = JSON.stringify(o); return res; };
  res.send = (b) => { res.body = String(b); return res; };
  res.end = () => res;
  return res;
}
async function wrap(vfwrap) {
  const res = mockRes();
  await handler({ method: "GET", query: { vfwrap }, headers: {}, socket: {} }, res);
  return res;
}

test("movie: player origin, autoPlay forced, unsandboxed, shielded", async () => {
  const res = await wrap("https://vidfast.vc/movie/603");
  assert.equal(res.code, 200);
  assert.ok(res.body.includes("https://player.vidfast.vc/movie/603?autoPlay=true"));
  assert.ok(!/sandbox=/.test(res.body), "sandboxed player stays paused");
  assert.match(res.body, /id="s"/);
  assert.match(res.body, /PLAYER_EVENT|playing/);
  assert.match(res.body, /allow="autoplay; encrypted-media; fullscreen; picture-in-picture"/);
  assert.match(res.headers["content-security-policy"] || "", /frame-src https:\/\/player\.vidfast\.vc/);
});

test("tv episode keeps season/episode, autoPlay cannot be turned off", async () => {
  const res = await wrap("https://player.vidfast.vc/tv/1399/1/2?autoPlay=false");
  assert.equal(res.code, 200);
  assert.ok(res.body.includes("https://player.vidfast.vc/tv/1399/1/2?autoPlay=true"));
  assert.ok(!res.body.includes("autoPlay=false"));
});

test("non-allowlisted targets are rejected", async () => {
  for (const bad of [
    "https://evil.example/movie/603",
    "http://player.vidfast.vc/movie/603",
    "https://player.vidfast.vc/movie/abc",
    "https://player.vidfast.vc/tv/1399/1",
    "https://player.vidfast.vc:8443/movie/603",
  ]) {
    const res = await wrap(bad);
    assert.equal(res.code, 400, bad);
  }
});
