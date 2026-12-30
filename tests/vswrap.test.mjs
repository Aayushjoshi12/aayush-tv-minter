import test from "node:test";
import assert from "node:assert/strict";
import handler from "../api/stream.js";

// Server 8 vswrap v6 (30 Dec): v5 assigned window.open and
// intercepted attached anchors only, and its fallback shield
// expired after 3 clicks + one re-arm, so a CC/subtitle click
// still fired the AliExpress popunder. v6 locks window.open,
// no-ops detached-anchor/form popunders, shields every click
// type, removes dynamically injected ad scripts, retries the
// proxied mint before the shielded outer, and re-arms the
// fallback shield on every blur. v4 sandboxed every inner frame
// and the embed was BLOCKED (vidsrc sbx.js sandbox detector +
// Referer-bound inner session 403; abyss SW cannot register in
// a sandboxed document). v5 proxies the player page server-side
// with the correct Referer chain, strips popunder/ad code, and
// neuters window.open — no sandbox anywhere, so picture,
// controls and the subtitle menu work and no click pops under.

function mockRes() {
  const res = { headers: {}, code: 0, body: "" };
  res.setHeader = (k, v) => { res.headers[k.toLowerCase()] = v; };
  res.status = (c) => { res.code = c; return res; };
  res.json = (o) => { res.body = JSON.stringify(o); return res; };
  res.send = (b) => { res.body = String(b); return res; };
  res.end = () => res;
  return res;
}
async function wrap(query) {
  const res = mockRes();
  await handler({ method: "GET", query, headers: {}, socket: {} }, res);
  return res;
}
function assertNoSandboxNoPopup(res) {
  assert.equal(res.code, 200);
  assert.ok(!/sandbox=/.test(res.body), "no sandbox attribute anywhere");
  assert.ok(!/allow-popups/.test(res.body), "no popup escape");
}

test("holly play page proxied: popup config stripped, SW same-origin, open neutered", async () => {
  const realFetch = globalThis.fetch;
  globalThis.fetch = async () => ({ ok: true, text: async () =>
    `<html><head><script src="https://iamcdn.net/player-v5/abyssplayer.js"></script></head><body><div id="player"></div>` +
    `<script>const options={worker:'/sw.import.v5.js',retireWorkers:['/sw.import.js','/sw.import.v3.js'],setup:{advertising:{popup:{urls:['about:blank'],order:'random',playClicks:2,onExitFullscreen:true,method:'anchor'},adblock:{action:'limit'}}}};</script></body></html>` });
  try {
    const res = await wrap({ vswrap: "https://holly-resolver.aayushjoshi592.workers.dev/?play=1&title=X&year=2008" });
    assertNoSandboxNoPopup(res);
    assert.match(res.body, /advertising:\{\}/);
    assert.ok(!/playClicks:2|onExitFullscreen:true/.test(res.body), "popup config gone");
    assert.match(res.body, /\/api\/stream\?vssw=1/);
    assert.match(res.body, /retireWorkers: \[\]/);
    assert.match(res.body, /Object\.defineProperty\(w,'open',\{value:NO,writable:false,configurable:false\}\)/, "open locked, not just assigned");
    assert.match(res.body, /HTMLAnchorElement\.prototype\.click/, "detached-anchor popunder no-oped");
    assert.match(res.body, /HTMLFormElement\.prototype\.submit/, "form popunder no-oped");
    assert.match(res.body, /'auxclick'/, "all click types shielded");
    assert.match(res.body, /MutationObserver/, "dynamic ad scripts removed");
    assert.match(res.body, /aliexpress/i, "AliExpress popunder pattern blocked");
    assert.match(res.body, /abyssplayer\.js/, "player kept");
  } finally { globalThis.fetch = realFetch; }
});

test("vidsrc proxied player: correct Referer chain, ad script stripped, gate via vsproxy, cc kept", async () => {
  const realFetch = globalThis.fetch;
  const seen = [];
  globalThis.fetch = async (url, opts = {}) => {
    const u = String(url); seen.push([u, (opts.headers || {}).Referer || ""]);
    if (u.includes("vs_src.php")) return { ok: true, json: async () => ({ src: "https://inner.example/embed/movie/603?vs=tok&autoplay=1" }) };
    if (u.includes("/embed/movie/603")) return { ok: true, text: async () =>
      `<html><head></head><body><script>window.CFG={"playerUrl":"/embed/player/movie/603?vs=tok2&autoplay=1"};</script></body></html>` };
    if (u.includes("/embed/player/movie/603")) return { ok: true, text: async () =>
      `<html><head><link rel="stylesheet" href="/embed/iframe_player/assets/player.css"></head><body>` +
      `<script src="https://vidsrc.sh/assets/adcheck.js"></script>` +
      `<script data-ssr="1" async src="//hs.vodkasgnetums.cyou/r6b34099a80fb8/131608"></script>` +
      `<video id="video"></video><button id="ccBtn" aria-label="Subtitles"></button>` +
      `<script>window.CONFIG={"turnstileVerify":"/embed/verify.php","cstBase":"/vs_captcha/public","spinnerSrc":"/embed/iframe_player/rings.svg?v=1"};</script>` +
      `<script src="/embed/iframe_player/assets/subtitles.js"></script></body></html>` };
    return { ok: false, text: async () => "", json: async () => null };
  };
  try {
    const res = await wrap({ vswrap: "https://vidsrc.me/embed/movie/603?autoplay=1" });
    assertNoSandboxNoPopup(res);
    assert.ok(!/vodkasgnetums|adcheck/.test(res.body), "popunder/ad scripts stripped");
    assert.match(res.body, /ccBtn/, "subtitle button kept");
    assert.match(res.body, /subtitles\.js/, "subtitle bundle kept");
    assert.match(res.body, /vsproxy=inner\.example&path=%2Fembed%2Fverify\.php/, "gate verify proxied");
    assert.match(res.body, /"cstBase":"\/vs_captcha\/public"/, "captcha base untouched");
    assert.match(res.body, /<base href="https:\/\/inner\.example\/">/);
    assert.match(res.body, /writable:false,configurable:false/, "open locked");
    assert.match(res.body, /vsretry=1/, "gate error retries proxied mint before shielded outer");
    assert.ok(seen.some(([u, r]) => u.includes("vs_src.php") && r === "https://vidsrc.sh/embed/movie/603?autoplay=1"), "mint Referer is outer embed host");
    assert.ok(seen.some(([u, r]) => u.includes("/embed/player/") && r === "https://inner.example/"), "player Referer is inner origin");
  } finally { globalThis.fetch = realFetch; }
});

test("unwrap failure falls back to vfwrap player (picture+CC, no popunder), never dead frame", async () => {
  const realFetch = globalThis.fetch;
  globalThis.fetch = async () => ({ ok: false, json: async () => null, text: async () => "" });
  try {
    const res = await wrap({ vswrap: "https://vidsrc.me/embed/tv/1399/1/2" });
    assertNoSandboxNoPopup(res);
    assert.match(res.body, /vfwrap=https%3A%2F%2Fplayer\.vidfast\.vc%2Ftv%2F1399%2F1%2F2/, "fallback keyed by same tmdb/season/episode");
    assert.ok(!/turnstile|Verification failed/i.test(res.body), "no Turnstile gate in fallback");
  } finally { globalThis.fetch = realFetch; }
});

test("turnstile:true proxied player -> immediate vfwrap fallback, gate never served", async () => {
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    const u = String(url);
    if (u.includes("vs_src.php")) return { ok: true, json: async () => ({ src: "https://inner.example/embed/tv/279393/1/1?vs=tok" }) };
    if (u.includes("/embed/tv/279393")) return { ok: true, text: async () =>
      `<html><body><script>window.CFG={"playerUrl":"/embed/player/tv/279393?vs=tok2"};</script></body></html>` };
    if (u.includes("/embed/player/")) return { ok: true, text: async () =>
      `<html><head></head><body><video id="video"></video><button id="ccBtn"></button>` +
      `<div id="tsGate"><div id="tsWidget"></div></div>` +
      `<script>window.CONFIG={"turnstile":true,"turnstileSiteKey":"k","turnstileVerify":"/embed/verify.php"};</script></body></html>` };
    return { ok: false, text: async () => "", json: async () => null };
  };
  try {
    const res = await wrap({ vswrap: "https://vidsrc.me/embed/tv/279393/1/1?autoplay=1" });
    assertNoSandboxNoPopup(res);
    assert.match(res.body, /vfwrap=https%3A%2F%2Fplayer\.vidfast\.vc%2Ftv%2F279393%2F1%2F1/);
    assert.ok(!/tsGate|turnstile/i.test(res.body), "gated player not served from minter origin");
    const fb = await wrap({ vswrap: "https://vidsrc.me/embed/movie/155?autoplay=1", vsfb: "1" });
    assert.match(fb.body, /vfwrap=https%3A%2F%2Fplayer\.vidfast\.vc%2Fmovie%2F155/, "vsfb also lands on fallback player");
  } finally { globalThis.fetch = realFetch; }
});

test("goodstream proxied with base + open blocker; fetch failure shielded outer", async () => {
  const realFetch = globalThis.fetch;
  globalThis.fetch = async () => ({ ok: true, text: async () =>
    `<html><head></head><body><video></video><!--xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx--><script src="//hs.vodkasgnetums.cyou/abc/123"></script><script src="/player.js"></script></body></html>` });
  try {
    const res = await wrap({ vswrap: "https://goodstream.cc/embed/AbC123xYz" });
    assertNoSandboxNoPopup(res);
    assert.ok(!/vodkasgnetums/.test(res.body));
    assert.match(res.body, /<base href="https:\/\/goodstream\.cc\/">/);
  } finally { globalThis.fetch = realFetch; }
});

test("vsproxy forwards gate POST with inner Referer/Origin; bad params rejected", async () => {
  const realFetch = globalThis.fetch;
  let seen = null;
  globalThis.fetch = async (url, opts) => { seen = [String(url), opts]; return { status: 200, headers: { get: () => "application/json" }, text: async () => '{"ok":true}' }; };
  try {
    const res = mockRes();
    await handler({ method: "POST", query: { vsproxy: "inner.example", path: "/embed/verify.php" },
      headers: { "content-type": "application/x-www-form-urlencoded" }, body: "token=x&ticket=y", socket: {} }, res);
    assert.equal(res.code, 200);
    assert.equal(seen[0], "https://inner.example/embed/verify.php");
    assert.equal(seen[1].headers.Referer, "https://inner.example/");
    assert.equal(seen[1].body, "token=x&ticket=y");
    const bad = await wrap({ vsproxy: "inner.example", path: "/admin/secret" });
    assert.equal(bad.code, 400);
  } finally { globalThis.fetch = realFetch; }
});

test("vssw serves abyss SW from this origin", async () => {
  const res = await wrap({ vssw: "1" });
  assert.equal(res.code, 200);
  assert.match(res.body, /abyssplayer\.sw\.js/);
  assert.equal(res.headers["service-worker-allowed"], "/");
});

test("non-allowlisted targets are rejected", async () => {
  for (const bad of [
    "https://evil.example/embed/movie/1",
    "https://goodstream.cc/watch/AbC123",
    "http://goodstream.cc/embed/AbC123",
    "https://vidsrc.me/embed/movie/abc",
  ]) {
    const res = await wrap({ vswrap: bad });
    assert.equal(res.code, 400, bad);
  }
});

test("v8: slow proxied mint caps at 4.5s to vfwrap fallback, never ~20s waves", async () => {
  const realFetch = globalThis.fetch;
  globalThis.fetch = () => new Promise(() => {}); // mint hangs
  try {
    const t0 = Date.now();
    const res = await wrap({ vswrap: "https://vidsrc.me/embed/movie/603?autoplay=1" });
    assert.ok(Date.now() - t0 < 9000, "capped mint, got " + (Date.now() - t0) + "ms");
    assert.match(res.body, /vfwrap=https%3A%2F%2Fplayer\.vidfast\.vc%2Fmovie%2F603/, "fallback player starts instead of waiting");
  } finally { globalThis.fetch = realFetch; }
});

test("v8: holly proxy failure retries proxied once before shielded outer", async () => {
  const realFetch = globalThis.fetch;
  globalThis.fetch = async () => ({ ok: false, text: async () => "" });
  try {
    const res = await wrap({ vswrap: "https://holly-resolver.aayushjoshi592.workers.dev/?play=1&title=X" });
    assert.match(res.body, /vsretry=1/, "fresh proxied retry first");
    assert.ok(!/id="s"/.test(res.body), "shielded outer is last resort only");
    const res2 = await wrap({ vswrap: "https://holly-resolver.aayushjoshi592.workers.dev/?play=1&title=X", vsretry: "1" });
    assert.match(res2.body, /id="s"/, "second failure lands on shielded outer");
  } finally { globalThis.fetch = realFetch; }
});
