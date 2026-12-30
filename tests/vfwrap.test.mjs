import test from "node:test";
import assert from "node:assert/strict";
import handler from "../api/stream.js";

// Server 5 vfwrap v2 (30 Dec): picture click popunder + paused.
// Player refuses sandboxed iframes (stays paused), so the
// wrapper must NOT sandbox; it forces autoPlay=true&sub=en on
// the player origin and shields ALL clicks permanently (v1
// dropped the shield on first click/playing, so later picture
// and subtitle clicks reached the player and fired the
// popunder). A shield click while paused restarts the player
// with autoPlay at the last position; while playing it is
// absorbed. The shield must never be removed.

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

test("movie: player origin, autoPlay+sub forced, unsandboxed, all clicks shielded", async () => {
  const res = await wrap("https://vidfast.vc/movie/603");
  assert.equal(res.code, 200);
  assert.ok(res.body.includes("https://player.vidfast.vc/movie/603?autoPlay=true&sub=en"));
  assert.ok(!/sandbox=/.test(res.body), "sandboxed player stays paused");
  assert.match(res.body, /id="s"/);
  assert.match(res.body, /playing/);
  // shield-all-clicks: permanent shield, every click type absorbed
  assert.ok(!/\.remove\(\)|drop\(\)|addEventListener\('blur'/.test(res.body), "shield must never drop");
  for (const ev of ["pointerdown", "click", "touchstart", "wheel", "contextmenu", "dblclick", "keydown"])
    assert.ok(res.body.includes("addEventListener('" + ev + "'"), ev + " shielded");
  // paused recovery without a click reaching the player
  assert.match(res.body, /interaction_required/);
  assert.match(res.body, /autoplayblocked/);
  assert.match(res.body, /startAt=/);
  assert.match(res.body, /e\.origin!=='https:\/\/player\.vidfast\.vc'/);
  assert.match(res.body, /requestFullscreen/);
  assert.match(res.body, /allow="autoplay; encrypted-media; fullscreen; picture-in-picture"/);
  assert.match(res.headers["content-security-policy"] || "", /frame-src https:\/\/player\.vidfast\.vc/);
});

test("tv episode keeps season/episode, autoPlay cannot be turned off", async () => {
  const res = await wrap("https://player.vidfast.vc/tv/1399/1/2?autoPlay=false");
  assert.equal(res.code, 200);
  assert.ok(res.body.includes("https://player.vidfast.vc/tv/1399/1/2?autoPlay=true&sub=en"));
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
