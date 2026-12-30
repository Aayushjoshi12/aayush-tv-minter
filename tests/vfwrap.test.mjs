import test from "node:test";
import assert from "node:assert/strict";
import handler from "../api/stream.js";

// vfwrap v4 (30 Dec, sv72: Server 8 picture ok but CC click
// popunder): v3 absorb-1 shield only ate the first click, so
// CC/seek/settings clicks fired the popunder. v4 sandboxes
// the player (allow-scripts+same-origin+presentation, NO
// allow-popups/top-navigation, Server 5/9 tokens): browser
// blocks popunder on EVERY click, controls reachable, no
// shield double-click. Self-heal: click reached player but
// no playing/timeupdate in 6s (or error event) -> one swap
// to v3 unsandboxed absorb-1 shield, picture never lost.
// autoPlay=true&sub=en forced.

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

test("movie: player origin, autoPlay+sub forced, sandboxed all-clicks, self-heal shield", async () => {
  const res = await wrap("https://vidfast.vc/movie/603");
  assert.equal(res.code, 200);
  assert.ok(res.body.includes("https://player.vidfast.vc/movie/603?autoPlay=true&amp;sub=en"));
  assert.match(res.body, /sandbox="allow-scripts allow-same-origin allow-presentation"/, "sandbox blocks popunder every click");
  assert.ok(!/allow-popups|allow-top-navigation|allow-downloads/.test(res.body), "no popup/top-nav escape");
  assert.ok(res.body.indexOf("sandbox=") < res.body.indexOf("src="), "sandbox before src");
  assert.match(res.body, /id="s"/);
  // shield hidden while sandboxed; only self-heal shows it
  assert.match(res.body, /#s\{[^}]*display:none/);
  assert.match(res.body, /function heal\(\)\{if\(alive\|\|healed\)return;healed=true;p\.removeAttribute\('sandbox'\);s\.style\.display='block';p\.src=p\.src;\}/);
  assert.match(res.body, /alive=true/);
  assert.match(res.body, /setTimeout\(heal,6000\)/, "heal only after a click with no playback");
  assert.match(res.body, /s\.addEventListener\('pointerdown'/);
  assert.match(res.body, /visibilitychange/);
  // v2 shield-all/restart must be gone (paused regression)
  assert.ok(!/restart|startAt=|interaction_required|autoplayblocked/.test(res.body));
  assert.match(res.body, /e\.origin!=='https:\/\/player\.vidfast\.vc'/);
  assert.match(res.body, /allow="autoplay; encrypted-media; fullscreen; picture-in-picture"/);
  assert.match(res.headers["content-security-policy"] || "", /frame-src https:\/\/player\.vidfast\.vc/);
});

test("tv episode keeps season/episode, autoPlay cannot be turned off", async () => {
  const res = await wrap("https://player.vidfast.vc/tv/1399/1/2?autoPlay=false");
  assert.equal(res.code, 200);
  assert.ok(res.body.includes("https://player.vidfast.vc/tv/1399/1/2?autoPlay=true&amp;sub=en"));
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
