import test from "node:test";
import assert from "node:assert/strict";
import handler from "../api/stream.js";

// Server 8 vswrap v4 (30 Dec): every control click (subtitle /
// audio / settings / play / seek / fullscreen) must be shielded
// from popup/popunder ads while still reaching the control.
// That means a sandboxed inner iframe on EVERY path — no
// click-eating shield, no unsandboxed fallback — and parallel
// unwrap so the wrapper itself is not the ~20s buffering.

function mockRes() {
  const res = { headers: {}, code: 0, body: "" };
  res.setHeader = (k, v) => { res.headers[k.toLowerCase()] = v; };
  res.status = (c) => { res.code = c; return res; };
  res.json = (o) => { res.body = JSON.stringify(o); return res; };
  res.send = (b) => { res.body = String(b); return res; };
  res.end = () => res;
  return res;
}
async function wrap(vswrap) {
  const res = mockRes();
  await handler({ method: "GET", query: { vswrap }, headers: {}, socket: {} }, res);
  return res;
}
function assertShielded(res, srcPart) {
  assert.equal(res.code, 200);
  assert.match(res.body, /sandbox="allow-scripts allow-same-origin allow-presentation"/);
  assert.ok(!/allow-popups|allow-top-navigation/.test(res.body), "no popup/top-nav escape");
  assert.ok(!/id="s"|pointerdown/.test(res.body), "no click-eating shield");
  assert.ok(res.body.includes(srcPart), "frame src: " + srcPart);
  assert.match(res.headers["content-security-policy"] || "", /form-action 'none'/);
}

test("catalogue embed (goodstream) is sandboxed directly, not shielded", async () => {
  const res = await wrap("https://goodstream.cc/embed/AbC123xYz");
  assertShielded(res, "https://goodstream.cc/embed/AbC123xYz");
});

test("catalogue play page is sandboxed directly", async () => {
  const res = await wrap("https://holly-resolver.aayushjoshi592.workers.dev/?play=1&id=42");
  assertShielded(res, "holly-resolver.aayushjoshi592.workers.dev");
});

test("vidsrc unwrap races in parallel and sandboxes the inner", async () => {
  const realFetch = globalThis.fetch;
  let vsCalls = 0;
  globalThis.fetch = async (url) => {
    const u = String(url);
    if (u.includes("vs_src.php")) {
      vsCalls++;
      await new Promise((r) => setTimeout(r, 300)); // slow mint
      return { ok: true, json: async () => ({ src: "https://inner.example/embed/xyz" }) };
    }
    return { ok: true, text: async () => "<html>player</html>" }; // inner probe
  };
  try {
    const t0 = Date.now();
    const res = await wrap("https://vidsrc.me/embed/movie/603?autoplay=1");
    const dt = Date.now() - t0;
    assertShielded(res, "https://inner.example/embed/xyz");
    assert.ok(vsCalls >= 2, "unwrap attempts started in parallel, got " + vsCalls);
    assert.ok(dt < 750, "parallel unwrap, not sequential 3x300ms+: " + dt + "ms");
  } finally { globalThis.fetch = realFetch; }
});

test("unwrap failure still sandboxes the outer (never unsandboxed shield)", async () => {
  const realFetch = globalThis.fetch;
  globalThis.fetch = async () => ({ ok: false, json: async () => null, text: async () => "" });
  try {
    const res = await wrap("https://vidsrc.me/embed/tv/1399/1/2");
    assertShielded(res, "https://vidsrc.me/embed/tv/1399/1/2");
    assert.match(res.body, /location\.reload\(\);},2500\)/); // fresh re-mint once
  } finally { globalThis.fetch = realFetch; }
});

test("expired-session inner is rejected, outer stays sandboxed", async () => {
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url) => String(url).includes("vs_src.php")
    ? { ok: true, json: async () => ({ src: "https://inner.example/embed/xyz" }) }
    : { ok: true, text: async () => "<html>Session expired</html>" };
  try {
    const res = await wrap("https://vidsrc.sh/embed/movie/603");
    assertShielded(res, "https://vidsrc.sh/embed/movie/603");
    assert.ok(!res.body.includes("inner.example"), "expired inner not handed to browser");
  } finally { globalThis.fetch = realFetch; }
});

test("non-allowlisted targets are rejected", async () => {
  for (const bad of [
    "https://evil.example/embed/movie/1",
    "https://goodstream.cc/watch/AbC123",
    "http://goodstream.cc/embed/AbC123",
    "https://vidsrc.me/embed/movie/abc",
  ]) {
    const res = await wrap(bad);
    assert.equal(res.code, 400, bad);
  }
});
