const { JSDOM, VirtualConsole, requestInterceptor } = require('jsdom');

const PAGE = process.argv[2] || 'https://taifood-blog.asia/embed/nfl-network';
const WAIT = parseInt(process.argv[3] || '25', 10) * 1000;
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

function log(...a) { console.log('[LOG]', ...a); }
process.on('uncaughtException', (e) => { log('UNCAUGHT (swallowed)', e.code || '', e.message.slice(0, 200)); });
process.on('unhandledRejection', (e) => { log('UNHANDLED-REJ (swallowed)', (e && e.message || String(e)).slice(0, 200)); });

const interceptor = requestInterceptor(async (request, { element }) => {
  let body = '';
  try {
    if (request.method !== 'GET' && request.method !== 'HEAD') {
      body = ' body=' + (await request.clone().text()).slice(0, 300);
    }
  } catch {}
  log('NET', element ? element.localName : 'xhr/fetch', request.method, request.url + body);
  const hdrs = {};
  request.headers.forEach((v, k) => { hdrs[k] = v; });
  const interesting = ['authorization', 'x-token', 'token', 'referer', 'content-type', 'cookie'];
  const shown = Object.keys(hdrs).filter((k) => interesting.some((i) => k.toLowerCase().includes(i)));
  if (shown.length) log('NET-HDRS', request.url, JSON.stringify(shown.map((k) => k + ': ' + hdrs[k]).join(' | ')).slice(0, 400));
  // Patch the player bundle: neutralize the one dynamic import() that jsdom's vm cannot run
  if (/\/js\/bundle(-jw)?\.js$/.test(request.url)) {
    const r = await fetch(request.url, { headers: { 'User-Agent': UA, 'Referer': PAGE } });
    let txt = await r.text();
    const before = (txt.match(/\bimport\s*\(/g) || []).length;
    txt = txt.replace(/\bimport\s*\(/g, '__dynStub(');
    log('PATCHED bundle', request.url, 'import( count was', before);
    return new Response(txt, { status: 200, headers: { 'Content-Type': 'application/javascript; charset=utf-8' } });
  }
  return undefined; // pass through
});

const vc = new VirtualConsole();
vc.on('jsdomError', (e) => { if (!/Not implemented|Could not load/i.test(e.message)) log('JSDOMERR', e.message.slice(0, 250)); });
vc.on('error', (m) => log('PAGE-ERR', String(m).slice(0, 250)));

(async () => {
  const resp = await fetch(PAGE, { headers: { 'User-Agent': UA, 'Accept': 'text/html' } });
  const html = await resp.text();
  log('initial fetch:', resp.status, resp.url, html.length + 'b');
  const dom = new JSDOM(html, {
    url: PAGE,
    referrer: 'https://ppv.st/',
    resources: { interceptors: [interceptor] },
    runScripts: 'dangerously',
    pretendToBeVisual: true,
    userAgent: UA,
    virtualConsole: vc,
    beforeParse(window) {
      // Transplant real implementations from Node's global that jsdom's window lacks
      const transplant = ['ReadableStream', 'WritableStream', 'TransformStream', 'TextEncoderStream', 'TextDecoderStream', 'CompressionStream', 'DecompressionStream', 'MessageChannel', 'MessagePort', 'BroadcastChannel', 'Request', 'Response', 'structuredClone', 'PerformanceObserver', 'WebSocket', 'Blob', 'File', 'FormData', 'Headers', 'TextEncoder', 'TextDecoder', 'AbortController', 'AbortSignal', 'DOMException', 'Event', 'EventTarget', 'CustomEvent', 'MessageEvent', 'ErrorEvent', 'PromiseRejectionEvent', 'queueMicrotask', 'URL', 'URLSearchParams', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'setImmediate', 'clearImmediate', 'atob', 'btoa', 'crypto', 'performance'];
      for (const k of transplant) {
        try {
          if (typeof window[k] === 'undefined' && typeof globalThis[k] !== 'undefined') {
            window[k] = globalThis[k];
            log('TRANSPLANTED into window:', k);
          }
        } catch {}
      }
      // trace WebAssembly usage
      try {
        const WA = window.WebAssembly;
        if (WA) {
          for (const fn of ['instantiate', 'instantiateStreaming', 'compile', 'compileStreaming']) {
            if (typeof WA[fn] === 'function') {
              const orig = WA[fn];
              WA[fn] = function (arg0, ...rest) {
                let desc = typeof arg0;
                try {
                  if (arg0 && typeof arg0 === 'object') desc += ' ctor=' + (arg0.constructor && arg0.constructor.name) + ' len=' + (arg0.byteLength ?? arg0.length ?? '?');
                  else desc += ' val=' + String(arg0).slice(0, 100);
                } catch {}
                log('WASM', fn, desc);
                // Bridge: code that hands a fetch Response to instantiate() — convert to bytes like the streaming fallback does
                // (streaming variants must receive the Response untouched)
                if (fn === 'instantiate' && arg0 && typeof arg0 === 'object' && arg0.constructor && arg0.constructor.name === 'Response' && typeof arg0.arrayBuffer === 'function') {
                  log('WASM', fn, 'Response url=', arg0.url || '(no url)', 'status=', arg0.status, 'ct=', arg0.headers && arg0.headers.get('content-type'));
                  return arg0.arrayBuffer().then((buf) => {
                    log('WASM', fn, 'converted Response ->', buf.byteLength, 'bytes; magic=', Buffer.from(buf.slice(0, 4)).toString('hex'));
                    return orig.call(WA, buf, ...rest);
                  });
                }
                try {
                  const out = orig.call(WA, arg0, ...rest);
                  if (out && typeof out.catch === 'function') out.catch((e) => log('WASM', fn, 'rejected:', e.message, (e.stack || '').slice(0, 300)));
                  return out;
                } catch (e) { log('WASM', fn, 'threw:', e.message, (e.stack || '').slice(0, 300)); throw e; }
              };
            }
          }
        }
      } catch (e) { log('wasm trace setup failed', e.message); }
      window.__dynStub = async (spec) => {
        const abs = new URL(String(spec), PAGE).href;
        log('DYNIMPORT loading real module:', abs);
        const r = await fetch(abs, { headers: { 'User-Agent': UA, 'Referer': PAGE } });
        let code = await r.text();
        // capture named exports from `export{A, B as default}` and `export function name`
        const named = {};
        const fnExports = [...code.matchAll(/export\s+function\s+([A-Za-z_$][\w$]*)/g)].map((m) => m[1]);
        code = code.replace(/export\s+function\s+/g, 'function ');
        const expMatch = code.match(/export\s*\{([^}]*)\}\s*;?/);
        if (expMatch) {
          for (const part of expMatch[1].split(',')) {
            const p = part.trim(); if (!p) continue;
            const asM = p.match(/^([\w$]+)\s+as\s+([\w$]+)$/);
            if (asM) named[asM[2]] = asM[1]; else named[p] = p;
          }
          code = code.replace(expMatch[0], ';');
        }
        for (const fn of fnExports) named[fn] = fn;
        const capEntries = Object.entries(named).map(([k, v]) => `${JSON.stringify(k)}: (typeof ${v} !== 'undefined' ? ${v} : undefined)`).join(', ');
        code = code.replace(/import\.meta/g, `({ url: ${JSON.stringify(abs)} })`);
        // probe: wrap the string-decoder yyLFH2 to record non-function returns (used as constructors)
        if (code.includes('function yyLFH2(')) {
          code = code.replace('function yyLFH2(', 'function yyLFH2_impl(');
          code = 'function yyLFH2(...a){ const r = yyLFH2_impl(...a); if (typeof r !== "function") { (window.__yyBad = window.__yyBad || []).push([JSON.stringify(a).slice(0,200), typeof r, String(r).slice(0,200)]); } return r; }\n' + code;
          log('DYNIMPORT yyLFH2 probe installed');
        }
        const wrapped = `window.__modReady = (async () => { ${code}\n; window.__modExports = { ${capEntries} }; })();`;
        window.eval(wrapped);
        await window.__modReady;
        const ex = window.__modExports || {};
        log('DYNIMPORT module exports:', Object.keys(ex).join(','));
        // wrap exports to trace app -> gasm calls
        for (const k of Object.keys(ex)) {
          if (typeof ex[k] === 'function') {
            const orig = ex[k];
            ex[k] = function (...args) {
              let argStr = '';
              try { argStr = JSON.stringify(args, (kk, v) => (typeof v === 'function' ? '[fn]' : v)).slice(0, 500); } catch { argStr = '(unserializable)'; }
              log('GASM-CALL', k, argStr);
              try {
                const out = orig.apply(this, args);
                if (out && typeof out.then === 'function') {
                  out.then((v) => log('GASM-RET', k, 'resolved:', String(JSON.stringify(v) || v).slice(0, 400)),
                           (e) => { log('GASM-RET', k, 'rejected type:', typeof e, 'value:', (() => { try { return String(JSON.stringify(e) || e).slice(0, 400); } catch { return String(e).slice(0, 400); } })()); log('GASM-STACK', k, (e && e.stack || '').slice(0, 700)); });
                } else {
                  log('GASM-RET', k, '=>', String(JSON.stringify(out) || out).slice(0, 300));
                }
                return out;
              } catch (e) { log('GASM-THROW', k, e.message); throw e; }
            };
          }
        }
        return ex;
      };
      // Base-resolving fetch (undici rejects relative URLs; browsers resolve against the page)
      {
        const nodeFetch = fetch;
        window.fetch = async (input, opts = {}) => {
          let abs, method = opts.method || 'GET', headers = opts.headers || {}, body = opts.body;
          if (input && typeof input === 'object' && 'url' in input) {
            abs = input.url;
            method = opts.method || input.method || 'GET';
            if (!opts.headers && input.headers) { const h = {}; input.headers.forEach((v, k) => { h[k] = v; }); headers = h; }
            if (body === undefined && method !== 'GET' && method !== 'HEAD') {
              try { body = Buffer.from(await input.clone().arrayBuffer()); } catch {}
            }
          } else {
            abs = new URL(input, PAGE).href;
          }
          if (body !== undefined && body !== null && typeof body !== 'string') {
            try { body = Buffer.from(await new window.Blob([body]).arrayBuffer()); } catch {}
          }
          const isFetchApi = /\/fetch$/.test(abs) && method === 'POST';
          if (isFetchApi && body) {
            try { log('FETCHREQ-B64', Buffer.from(body).toString('base64')); } catch {}
          }
          log('WFETCH', method, abs, body ? ('body=' + String(body).slice(0, 500)) : '');
          if (headers && Object.keys(headers).length) { try { log('WFETCH-HDRS', JSON.stringify(headers).slice(0, 300)); } catch {} }
          return nodeFetch(abs, { method, body, headers: { 'User-Agent': UA, 'Referer': PAGE, ...headers } })
            .then(async (r) => {
              log('WFETCH-RESP', r.status, abs);
              if (isFetchApi) {
                try { const buf = Buffer.from(await r.clone().arrayBuffer()); log('FETCHRESP-B64', buf.toString('base64').slice(0, 6000), 'total', buf.length); } catch {}
              }
              const ct = r.headers.get('content-type') || '';
              if (/json|text|mpegurl|xml/.test(ct)) { try { log('WFETCH-BODY', abs, '=>', (await r.clone().text()).slice(0, 700).replace(/\n/g, '\\n')); } catch {} }
              return r;
            })
            .catch((e) => { log('WFETCH-FAIL', abs, e.message); throw e; });
        };
        // WebSocket tracing (transplanted Node WS client bypasses the dispatcher)
        const OrigWS = window.WebSocket;
        if (OrigWS) {
          window.WebSocket = class extends OrigWS {
            constructor(url, protocols) {
              log('WS-OPEN', String(url));
              super(url, protocols);
              this.addEventListener('open', () => log('WS-OPENED', String(url)));
              this.addEventListener('message', (ev) => log('WS-MSG', String(url), String(ev.data).slice(0, 300)));
              this.addEventListener('error', (ev) => log('WS-ERROR', String(url), (ev && ev.message) || ''));
              this.addEventListener('close', (ev) => log('WS-CLOSE', String(url), ev && ev.code));
            }
            send(data) { log('WS-SEND', String(data).slice(0, 300)); return super.send(data); }
          };
        }
        const OrigRequest = window.Request;
        if (OrigRequest) {
          window.Request = class extends OrigRequest {
            constructor(input, init) {
              if (typeof input === 'string') input = new URL(input, PAGE).href;
              super(input, init);
            }
          };
        }
      }
      const xs = window.XMLHttpRequest.prototype.send;
      window.XMLHttpRequest.prototype.send = function (body) {
        this.addEventListener('load', () => {
          try {
            const t = this.responseText;
            if (t && typeof t === 'string' && t.length) {
              log('XHR-RESP', this.status, this.responseURL || '', '=>', t.slice(0, 700).replace(/\n/g, '\\n'));
            } else {
              log('XHR-RESP', this.status, this.responseURL || '', '(empty/binary)');
            }
          } catch {}
        });
        return xs.call(this, body);
      };
      // performance.timing stub (jsdom lacks Navigation Timing L1 object)
      try {
        if (!window.performance.timing) {
          const t0 = Date.now() - 500;
          const timing = { navigationStart: t0, fetchStart: t0 + 10, domainLookupStart: t0 + 10, domainLookupEnd: t0 + 20, connectStart: t0 + 20, connectEnd: t0 + 40, requestStart: t0 + 40, responseStart: t0 + 80, responseEnd: t0 + 120, domLoading: t0 + 130, domInteractive: t0 + 200, domContentLoadedEventStart: t0 + 210, domContentLoadedEventEnd: t0 + 220, domComplete: t0 + 300, loadEventStart: t0 + 300, loadEventEnd: t0 + 310, redirectStart: 0, redirectEnd: 0, unloadEventStart: 0, unloadEventEnd: 0, secureConnectionStart: t0 + 30 };
          Object.defineProperty(window.performance, 'timing', { value: timing, configurable: true });
        }
      } catch (e) { log('timing stub failed', e.message); }
      // --- stubs for browser tech jsdom lacks (P2P engine / MSE) ---
      if (typeof window.Worker !== 'function') {
        window.Worker = class Worker {
          constructor(url) { log('STUB Worker constructed:', String(url).slice(0, 150)); this.url = url; }
          postMessage(m) { log('STUB Worker.postMessage:', String(JSON.stringify(m) || m).slice(0, 200)); }
          addEventListener() {} removeEventListener() {} terminate() {}
        };
      }
      if (typeof window.RTCPeerConnection !== 'function') {
        window.RTCPeerConnection = class RTCPeerConnection {
          constructor(cfg) { log('STUB RTCPeerConnection constructed'); }
          createDataChannel() { return { addEventListener() {}, send() {}, close() {} }; }
          async createOffer() { return { type: 'offer', sdp: '' }; }
          async createAnswer() { return { type: 'answer', sdp: '' }; }
          async setLocalDescription() {} async setRemoteDescription() {}
          async addIceCandidate() {}
          addEventListener() {} removeEventListener() {} close() {}
        };
        window.RTCSessionDescription = class { constructor(d) { Object.assign(this, d); } };
        window.RTCIceCandidate = class { constructor(d) { Object.assign(this, d); } };
      }
      if (typeof window.MediaSource !== 'function') {
        window.MediaSource = class MediaSource {
          constructor() { this.readyState = 'open'; this.sourceBuffers = []; }
          addSourceBuffer() { return { addEventListener() {}, appendBuffer() {}, abort() {} }; }
          addEventListener() {} removeEventListener() {} endOfStream() {}
          static isTypeSupported(t) { log('STUB MediaSource.isTypeSupported:', t); return true; }
        };
      }
      if (!window.URL.createObjectURL) {
        window.URL.createObjectURL = (obj) => { log('STUB createObjectURL:', obj && obj.type ? obj.type : String(obj).slice(0, 80)); return 'blob:https://taifood-blog.asia/stub-' + Math.random().toString(36).slice(2); };
        window.URL.revokeObjectURL = () => {};
      }
      // Battery of tagged stubs for constructors jsdom may lack — the log will name the one actually constructed
      const stubCandidates = ['IntersectionObserver', 'ResizeObserver', 'AudioContext', 'webkitAudioContext', 'OfflineAudioContext', 'OffscreenCanvas', 'SharedWorker', 'BroadcastChannel', 'PerformanceObserver', 'VideoFrame', 'VideoDecoder', 'AudioDecoder', 'MediaRecorder', 'MediaStream', 'ImageCapture', 'WebGLRenderingContext', 'WebGL2RenderingContext', 'SpeechSynthesisUtterance', 'Notification', 'PaymentRequest', 'MutationObserver'];
      for (const name of stubCandidates) {
        if (typeof window[name] !== 'function') {
          window[name] = class {
            constructor(...a) { log('STUB-CONSTRUCTED', name, (() => { try { return JSON.stringify(a).slice(0, 250); } catch { return '(args)'; } })()); this.__tag = name; }
            observe() {} unobserve() {} disconnect() {} addEventListener() {} removeEventListener() {}
            postMessage() {} start() {} close() {} suspend() { return Promise.resolve(); } resume() { return Promise.resolve(); }
          };
          log('STUB-INSTALLED (was missing):', name);
        }
      }
      if (typeof window.WebSocket !== 'function') {
        window.WebSocket = class WebSocket {
          constructor(url) { log('STUB WebSocket constructed:', String(url).slice(0, 150)); setTimeout(() => { this.onerror && this.onerror(new Error('stub ws')); }, 10); }
          send() {} close() {} addEventListener() {} removeEventListener() {}
        };
      }
      window.open = (...a) => { log('WINDOW.OPEN', a[0]); return null; };
      window.HTMLMediaElement.prototype.play = function () { log('MEDIA.play src=', this.currentSrc || this.src || '(none)'); return Promise.resolve(); };
      window.HTMLMediaElement.prototype.load = function () { log('MEDIA.load src=', this.currentSrc || this.src || '(none)'); };
      if (!window.matchMedia) window.matchMedia = () => ({ matches: false, addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {} });
      const obs = new window.MutationObserver((muts) => {
        for (const m of muts) {
          if (m.type === 'attributes' && m.attributeName === 'src') log('DOM-SRC', m.target.localName, m.target.getAttribute('src'));
          for (const n of m.addedNodes || []) {
            if (n.nodeType === 1 && ['video', 'source', 'iframe'].includes(n.localName)) log('DOM-ADD', n.localName, n.getAttribute && n.getAttribute('src'));
          }
        }
      });
      setTimeout(() => { try { obs.observe(window.document.documentElement, { subtree: true, childList: true, attributes: true, attributeFilter: ['src'] }); } catch {} }, 0);
    },
  });

  log('page loaded, waiting', WAIT, 'ms');
  await new Promise((r) => setTimeout(r, WAIT));

  const w = dom.window;
  try { log('GLOBALS:', ['jwplayer','P2PEngineHls','Clappr','Hls','shaka','videojs'].map((k) => k + '=' + typeof w[k]).join(' ')); } catch {}
  try { log('player div html:', (w.document.getElementById('player') || {}).innerHTML ? w.document.getElementById('player').innerHTML.slice(0, 400) : '(empty)'); } catch {}
  try { if (w.__yyBad) log('YYBAD non-function decoder returns:', JSON.stringify(w.__yyBad).slice(0, 1500)); } catch {}
  try {
    if (typeof w.jwplayer === 'function') {
      const p = w.jwplayer('player');
      if (p && p.getConfig) log('JW-CONFIG', JSON.stringify(p.getConfig()).slice(0, 1000));
      if (p && p.getPlaylist) log('JW-PLAYLIST', JSON.stringify(p.getPlaylist()).slice(0, 1000));
    } else log('no jwplayer global');
  } catch (e) { log('jwplayer probe failed:', e.message); }
  process.exit(0);
})().catch((e) => { console.error('FATAL', e); process.exit(1); });
