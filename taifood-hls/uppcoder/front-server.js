// Uppcoder front door — sits where the CineSrc mint API's server.js used to
// sit (supervisor program "cinesrc-mint" runs `node server.js` in ~/app on
// port 8000, reached publicly through nginx on :80).
//
// It preserves the CineSrc service EXACTLY: the original server.js is kept
// as cinesrc-server.js next to this file and is spawned as a child on port
// 8001; every route except the taifood ones is proxied to it untouched
// (/mint, /health, and its 404 {"error":"unknown route"} included).
//
// Added routes (taifood-hls sports minter on 127.0.0.1:3000, supervised as
// program "taifood-hls"):
//   /hls?slug=...  and  /tf?u=...
//
// Zero dependencies — node: builtins only, same style as the original.
const http = require('node:http');
const { spawn } = require('node:child_process');

const PORT = Number(process.env.SERVER_PORT || process.env.PORT || 8000);
const CINESRC_PORT = 8001;
const TAIFOOD_PORT = 3000;

// --- spawn + babysit the original CineSrc app on its own port -------------
let child = null;
function startChild() {
  const env = { ...process.env, SERVER_PORT: String(CINESRC_PORT), PORT: String(CINESRC_PORT) };
  child = spawn(process.execPath, ['cinesrc-server.js'], { cwd: __dirname, env, stdio: 'inherit' });
  child.on('exit', (code) => {
    console.log('[front] cinesrc-server exited (' + code + '), restarting in 1s');
    setTimeout(startChild, 1000);
  });
}
startChild();

// --- tiny streaming proxy ---------------------------------------------------
function proxy(req, res, port) {
  const up = http.request(
    { host: '127.0.0.1', port, path: req.url, method: req.method, headers: { ...req.headers, host: '127.0.0.1:' + port } },
    (upRes) => {
      res.writeHead(upRes.statusCode || 502, upRes.headers);
      upRes.pipe(res);
    }
  );
  up.setTimeout(150000, () => up.destroy(new Error('upstream timeout')));
  up.on('error', () => {
    if (!res.headersSent) res.writeHead(502, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'upstream unavailable' }));
  });
  req.pipe(up);
}

const server = http.createServer((req, res) => {
  const path = (req.url || '/').split('?')[0];
  if (path === '/hls' || path === '/tf') return proxy(req, res, TAIFOOD_PORT);
  return proxy(req, res, CINESRC_PORT);
});
server.listen(PORT, () => console.log('[front] listening on ' + PORT + ' (cinesrc->' + CINESRC_PORT + ', taifood->' + TAIFOOD_PORT + ')'));
