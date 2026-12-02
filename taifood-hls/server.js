// taifood-hls service: mints PPV/taifood (taifood-blog.asia) streams
// server-side and proxies them so they play in any browser player.
//
// Why a proxy: the stream CDN (vishnu.indianservers.st) refuses any
// request whose Origin/Referer is not taifood-blog.asia itself (403),
// and every segment is prefixed with a 33-byte fake WebP header that
// must be stripped. The mint itself is open HTTP + a public WASM
// decrypt step, run by mint-once.js (jsdom harness) — no captcha,
// no proof-of-work, no account.
//
// Routes:
//   GET /health          -> {ok, service, cached}
//   GET /hls?slug=<slug> -> master playlist (rewritten to /tf URLs)
//   GET /tf?u=<url>      -> proxied playlist (rewritten) or segment
//                           (fake-header stripped), ACAO *
const http = require('http');
const { spawn } = require('child_process');
const path = require('path');
const fs = require('fs');
const os = require('os');

const PORT = process.env.PORT || process.env.SERVER_PORT || 8810;
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
// The stream CDN fingerprints the TLS stack: the pixi/conda curl passes,
// the system curl and Node's fetch get 403 (verified on Uppcoder 2026-12-02).
const CURL = (() => {
  if (process.env.CURL_BIN) return process.env.CURL_BIN;
  const candidates = ['/opt/pixi/.pixi/envs/default/bin/curl', '/home/uppcoder/.local/bin/curl'];
  for (const c of candidates) { try { if (fs.existsSync(c)) return c; } catch {} }
  return 'curl';
})();
const CDN_SUFFIX = '.indianservers.st';
// When the service sits behind the VM's Caddy under /taifood-api/,
// rewritten playlist URLs must carry that prefix (they resolve
// against the origin root in the player).
const BASE = process.env.BASE_PATH || '';

const cache = new Map(); // slug -> {url, end}
let minting = Promise.resolve();

function signedUrlEnd(u) {
  // /secure/<tok>/<a>/<b>/<feed>/index.m3u8 — channels: a=0, b=expiry;
  // events: a=window start, b=window end. Either way b is the end.
  const m = String(u).match(/\/secure\/[^/]+\/\d+\/(\d+)\//);
  return m ? parseInt(m[1], 10) : 0;
}

function mint(slug) {
  const hit = cache.get(slug);
  const now = Math.floor(Date.now() / 1000);
  if (hit && hit.end - now > 600) return Promise.resolve(hit.url);
  const job = minting.then(
    () =>
      new Promise((resolve, reject) => {
        const child = spawn(process.execPath, [path.join(__dirname, 'mint-once.js'), slug], {
          cwd: __dirname,
        });
        let out = '';
        const timer = setTimeout(() => {
          try { child.kill('SIGKILL'); } catch {}
          reject(new Error('mint timeout'));
        }, 70000);
        child.stdout.on('data', (d) => (out += d.toString()));
        child.on('error', (e) => { clearTimeout(timer); reject(e); });
        child.on('exit', (code) => {
          clearTimeout(timer);
          const url = (out.match(/https:\/\/[^\s]+\.m3u8/) || [])[0];
          if (code === 0 && url) {
            cache.set(slug, { url, end: signedUrlEnd(url) });
            resolve(url);
          } else reject(new Error('mint failed'));
        });
      })
  );
  minting = job.catch(() => {});
  return job;
}

function upfetch(u) {
  // Server-side fetch via a curl subprocess. The stream CDN's nginx refuses
  // Node's fetch (undici TLS fingerprint -> 403) but accepts curl with the
  // same headers — verified on the Uppcoder host 2026-12-02. Buffered: for
  // playlists and probes (small bodies).
  return new Promise((resolve, reject) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tf-'));
    const hdrFile = path.join(dir, 'h');
    const bodyFile = path.join(dir, 'b');
    const p = spawn(CURL, ['-sS', '-L', '--max-time', '60', '-A', UA, '-H', 'Accept: */*', '-D', hdrFile, '-o', bodyFile, '-w', '%{http_code}', u]);
    let wout = '';
    let werr = '';
    p.stdout.on('data', (d) => (wout += d.toString()));
    p.stderr.on('data', (d) => (werr += d.toString()));
    p.on('error', (e) => { cleanup(); reject(e); });
    p.on('exit', () => {
      try {
        const status = parseInt(wout.trim(), 10) || 0;
        const hdrText = fs.existsSync(hdrFile) ? fs.readFileSync(hdrFile, 'utf8') : '';
        const headers = {
          get: (name) => {
            const m = hdrText.match(new RegExp('^' + name + ':\\s*(.+)$', 'im'));
            return m ? m[1].trim() : null;
          },
        };
        const body = fs.existsSync(bodyFile) ? fs.readFileSync(bodyFile) : Buffer.alloc(0);
        cleanup();
        resolve({
          ok: status >= 200 && status < 300,
          status,
          headers,
          text: async () => body.toString('utf8'),
        });
      } catch (e) { cleanup(); reject(e); }
    });
    function cleanup() { try { fs.rmSync(dir, { recursive: true, force: true }); } catch {} }
  });
}

function upfetchStream(u, redirs = 0) {
  // Streaming variant for segments: resolves once the response headers are
  // known; body flows from the curl process stdout.
  // No -L here (it would race the header parse): redirects are followed
  // manually, max 5 hops. The CDN answers segment URLs with a 302 to the
  // real file (observed 2026-12-02 on a live NFL Network segment), and
  // the old code returned "upstream 302" instead of the video.
  return new Promise((resolve, reject) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tfs-'));
    const hdrFile = path.join(dir, 'h');
    const p = spawn(CURL, ['-sS', '--max-time', '300', '-A', UA, '-H', 'Accept: */*', '-D', hdrFile, u]);
    let settled = false;
    const cleanup = () => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch {} };
    p.on('error', (e) => { if (!settled) { settled = true; cleanup(); reject(e); } });
    p.stdout.on('close', cleanup);
    const iv = setInterval(() => {
      try {
        const hdrText = fs.existsSync(hdrFile) ? fs.readFileSync(hdrFile, 'utf8') : '';
        const m = hdrText.match(/^HTTP\/\S+\s+(\d+)/);
        if (m && hdrText.includes('\r\n\r\n')) {
          clearInterval(iv);
          if (settled) return;
          settled = true;
          const status = parseInt(m[1], 10);
          const locMatch = hdrText.match(/^location:\s*(.+)$/im);
          if (status >= 300 && status < 400 && locMatch && redirs < 5) {
            try { p.kill('SIGKILL'); } catch {}
            cleanup();
            let next;
            try { next = new URL(locMatch[1].trim(), u).toString(); } catch { return reject(new Error('bad redirect')); }
            return upfetchStream(next, redirs + 1).then(resolve, reject);
          }
          resolve({
            ok: status >= 200 && status < 300,
            status,
            headers: {
              get: (name) => {
                const mm = hdrText.match(new RegExp('^' + name + ':\\s*(.+)$', 'im'));
                return mm ? mm[1].trim() : null;
              },
            },
            stream: p.stdout,
            kill: () => { try { p.kill('SIGKILL'); } catch {} },
          });
        }
      } catch {}
    }, 25);
    setTimeout(() => { if (!settled) { settled = true; clearInterval(iv); try { p.kill('SIGKILL'); } catch {} cleanup(); reject(new Error('upstream headers timeout')); } }, 30000);
  });
}

function tfUrl(abs) {
  return BASE + '/tf?u=' + encodeURIComponent(abs);
}

function rewritePlaylist(text, baseUrl) {
  const abs = (l) => {
    try { return new URL(l, baseUrl).toString(); } catch { return l; }
  };
  return text
    .split('\n')
    .map((line) => {
      const t = line.trim();
      if (!t) return line;
      if (t.startsWith('#')) {
        return line.replace(/URI="([^"]+)"/g, (m, uri) =>
          uri.includes('/tf?u=') ? m : 'URI="' + tfUrl(abs(uri)) + '"'
        );
      }
      if (t.includes('/tf?u=')) return line;
      return tfUrl(abs(t));
    })
    .join('\n');
}

async function servePlaylist(res, url) {
  // Retry: transient refusals happen, so the same URL is retried up to
  // 3 times. Note (verified 2 Dec 2026): a token's variant serves for
  // only ~2-4 minutes, then the token dies outright — a retry cannot
  // rescue a dead token; recovery is a re-mint via /hls, which the
  // caller (player re-resolve) triggers.
  let r = null;
  let text = '';
  for (let attempt = 1; attempt <= 3; attempt++) {
    r = await upfetch(url);
    console.log('[tf-playlist]', url, '->', r.status, '(attempt ' + attempt + '/3)');
    if (r.ok) {
      text = await r.text();
      if (text.startsWith('#EXTM3U')) {
        return send(res, 200, 'application/vnd.apple.mpegurl', rewritePlaylist(text, url));
      }
    } else if (attempt < 3) {
      await new Promise((resolve) => setTimeout(resolve, 800));
    }
  }
  if (!r.ok) return send(res, r.status, 'text/plain', 'upstream ' + r.status);
  return send(res, 502, 'text/plain', 'bad playlist');
}

function send(res, code, type, body) {
  res.writeHead(code, {
    'Content-Type': type,
    'Access-Control-Allow-Origin': '*',
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

// Stream a segment through, stripping the fake WebP prefix if present:
// the real MPEG-TS starts where 0x47 sync bytes align every 188 bytes.
function serveSegment(res, url) {
  upfetchStream(url)
    .then(async (r) => {
      console.log('[tf-segment]', url, '->', r.status);
      if (!r.ok) { r.kill(); return send(res, r.status, 'text/plain', 'upstream ' + r.status); }
      res.on('close', () => r.kill());
      const it = r.stream[Symbol.asyncIterator]();
      const first = await it.next();
      if (first.done) return send(res, 200, 'video/MP2T', Buffer.alloc(0));
      let chunk = Buffer.from(first.value);
      let strip = 0;
      if (chunk.length > 400 && chunk.toString('latin1', 0, 4) === 'RIFF' && chunk.toString('latin1', 8, 12) === 'WEBP') {
        for (let p = 1; p + 376 < chunk.length; p++) {
          if (chunk[p] === 0x47 && chunk[p + 188] === 0x47 && chunk[p + 376] === 0x47) { strip = p; break; }
        }
      }
      const len = r.headers.get('content-length');
      const headers = {
        'Content-Type': 'video/MP2T',
        'Access-Control-Allow-Origin': '*',
        'Cache-Control': 'no-store',
      };
      if (len) headers['Content-Length'] = String(parseInt(len, 10) - strip);
      res.writeHead(200, headers);
      if (strip) chunk = chunk.subarray(strip);
      res.write(chunk);
      for await (const value of it) {
        res.write(Buffer.from(value));
      }
      res.end();
    })
    .catch(() => { try { send(res, 502, 'text/plain', 'proxy failed'); } catch {} });
}

const server = http.createServer(async (req, res) => {
  try {
    const u = new URL(req.url, 'http://x');
    if (u.pathname === '/health') {
      return send(res, 200, 'application/json', JSON.stringify({ ok: true, service: 'taifood-hls', cached: cache.size }));
    }
    if (u.pathname === '/hls') {
      const slug = (u.searchParams.get('slug') || '').replace(/[^a-zA-Z0-9/_-]/g, '');
      if (!slug) return send(res, 400, 'text/plain', 'pass ?slug=');
      let signed = await mint(slug);
      let probe = await upfetch(signed);
      if (probe.status === 403 || probe.status === 404) {
        cache.delete(slug);
        signed = await mint(slug);
        probe = await upfetch(signed);
      }
      if (!probe.ok) {
        return send(res, 502, 'text/plain', 'upstream ' + probe.status);
      }
      const text = await probe.text();
      if (!text.startsWith('#EXTM3U')) return send(res, 502, 'text/plain', 'bad playlist');
      return send(res, 200, 'application/vnd.apple.mpegurl', rewritePlaylist(text, signed));
    }
    if (u.pathname === '/tf') {
      const target = u.searchParams.get('u') || '';
      let host = '';
      try { host = new URL(target).hostname; } catch {}
      if (!(host === 'indianservers.st' || host.endsWith(CDN_SUFFIX))) return send(res, 400, 'text/plain', 'bad u');
      if (/\.m3u8($|\?)/.test(target)) return servePlaylist(res, target);
      return serveSegment(res, target);
    }
    return send(res, 404, 'application/json', JSON.stringify({ error: 'unknown route' }));
  } catch (e) {
    return send(res, 502, 'text/plain', 'error: ' + (e && e.message || 'failed'));
  }
});
server.listen(PORT, () => console.log('[taifood-hls] listening on ' + PORT));
