// Plain Node host for Aayush TV minter (Azure VM fallback, no CPU
// cap). Same /api/<name> paths + handlers as Vercel/Workers.
// Run: PORT=8811 SELF_BASE=https://<host> node node-server/server.js
const http = require("http");
const zlib = require("zlib");
const fs = require("fs");
const path = require("path");
const { pathToFileURL } = require("url");

const NAMES = ["entertainment","latent","npltest","onexbet","resolve-movie","resolve","sources","stream","ku-result","cinejoy","xpass","lightserv","vidrift"];
const handlers = {};
async function load() {
  for (const n of NAMES) {
    const p = path.join(__dirname, "..", "api", n + ".js");
    try { handlers[n] = require(p); }
    catch { const m = await import(pathToFileURL(p).href); handlers[n] = m.default || m; }
    if (typeof handlers[n] !== "function" && handlers[n] && handlers[n].default) handlers[n] = handlers[n].default;
  }
}
const STATIC = {
  "/modlist-index.json": "public, max-age=3600, s-maxage=604800, stale-while-revalidate=86400",
  "/modpro-archive-index.json": "public, max-age=3600, s-maxage=604800, stale-while-revalidate=86400",
  "/modlist-new.json": "public, max-age=3600, s-maxage=604800, stale-while-revalidate=86400",
  "/driveseed-index.json": "public, max-age=300, s-maxage=3600, stale-while-revalidate=86400",
};
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, "http://x");
  // Vercel-style helpers
  res.status = (c) => { res.statusCode = c; return res; };
  // Always Content-Length, gzip when accepted: chunked identity
  // JSON was arriving truncated mid-string on some paths
  // (download/channels checks), and without a length neither
  // client nor proxy could tell. Gzip also shrinks big lists.
  const sendBody = (buf) => {
    if (!Buffer.isBuffer(buf)) buf = Buffer.from(String(buf));
    const ae = String(req.headers["accept-encoding"] || "");
    if (buf.length > 1024 && /\bgzip\b/.test(ae) && !res.getHeader("content-encoding")) {
      buf = zlib.gzipSync(buf);
      res.setHeader("content-encoding", "gzip");
      res.setHeader("vary", "Accept-Encoding");
    }
    res.setHeader("content-length", buf.length);
    res.end(req.method === "HEAD" ? undefined : buf);
    return res;
  };
  res.json = (o) => { if (!res.getHeader("content-type")) res.setHeader("content-type", "application/json; charset=utf-8"); return sendBody(JSON.stringify(o)); };
  res.send = (d) => { if (d && typeof d === "object" && !Buffer.isBuffer(d)) return res.json(d); if (d == null) { res.end(); return res; } return sendBody(d); };
  if (STATIC[url.pathname]) {
    const f = path.join(__dirname, "..", "public", url.pathname);
    res.setHeader("content-type", "application/json; charset=utf-8");
    res.setHeader("cache-control", STATIC[url.pathname]);
    res.setHeader("access-control-allow-origin", "*");
    try { res.setHeader("content-length", fs.statSync(f).size); } catch {}
    return fs.createReadStream(f).on("error", () => { res.statusCode = 404; res.end("{}"); }).pipe(res);
  }
  if (url.pathname === "/" || url.pathname === "/health")
    return res.json({ ok: true, service: "aayush-tv-minter", host: "node" });
  const m = url.pathname.match(/^\/api\/([a-z-]+)\/?$/);
  if (!m || !handlers[m[1]]) { res.statusCode = 404; return res.json({ error: "not found" }); }
  req.query = Object.fromEntries(url.searchParams);
  if (!req.headers["x-real-ip"]) req.headers["x-real-ip"] = req.socket.remoteAddress || "";
  if (req.method !== "GET" && req.method !== "HEAD" && req.method !== "OPTIONS") {
    const chunks = []; for await (const c of req) chunks.push(c);
    const text = Buffer.concat(chunks).toString("utf8");
    const ct = req.headers["content-type"] || "";
    if (ct.includes("application/json")) { try { req.body = JSON.parse(text); } catch { req.body = text; } }
    else if (ct.includes("application/x-www-form-urlencoded")) req.body = Object.fromEntries(new URLSearchParams(text));
    else req.body = text;
  }
  try { await handlers[m[1]](req, res); }
  catch (e) { if (!res.headersSent) { res.statusCode = 500; res.json({ error: "internal" }); } else res.end(); }
  if (!res.writableEnded) res.end();
});
load().then(() => server.listen(process.env.PORT || 8811, () =>
  console.log("minter node host on", process.env.PORT || 8811)));
