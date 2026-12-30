import test from "node:test";
import assert from "node:assert/strict";
import handler from "../api/stream.js";

// Server 5 vfwrap v3 (30 Dec): v2 shield-all-clicks regressed
// in Chrome (stayed paused: autoPlay with sound blocked and
// the real Play click never reached the player; popunder
// still fired). v3 mirrors the Server 8 fallback shield
// (vsShieldedOuter, verified ok): absorb 1 click, then
// controls reachable; every blur/visibility loss re-arms
// unlimited after 800ms so the return click is absorbed.
// autoPlay=true&amp;sub=en forced, unsandboxed (player refuses
// sandboxed frames and stays paused).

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

test("movie: player origin, autoPlay+sub forced, unsandboxed, Server8 fallback shield", async () => {
  const res = await wrap("https://vidfast.vc/movie/603");
  assert.equal(res.code, 200);
  assert.ok(res.body.includes("https://player.vidfast.vc/movie/603?autoPlay=true&amp;sub=en"));
  assert.ok(!/sandbox=/.test(res.body), "sandboxed player stays paused");
  assert.match(res.body, /id="s"/);
  // absorb-1 shield, identical to vsShieldedOuter
  assert.match(res.body, /s\.addEventListener\('pointerdown',function\(e\)\{e\.preventDefault\(\);e\.stopPropagation\(\);s\.style\.display='none';\}\)/);
  assert.match(res.body, /function rearm\(\)\{setTimeout\(function\(\)\{s\.style\.display='block';\},800\);\}/);
  assert.match(res.body, /window\.addEventListener\('blur',rearm\)/);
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
