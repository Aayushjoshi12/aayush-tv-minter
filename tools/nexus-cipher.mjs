// Nexus v8 cipher helper (30 Dec 2026): nxsha.space replaced
// CryptoJS AES with a WASM XChaCha20-Poly1305 cipher ("v8." wire).
// nexus-server.py (stdlib Python, no WASM runtime) shells here:
//   stdin  {"op":"enc","data":{...payload}}  -> stdout "v8...."
//   stdin  {"op":"dec","data":"v8...."}      -> stdout JSON string
// WASM is fetched once and cached next to this file (cipher.wasm);
// NEXUS_WASM_URL overrides on filename rotation.
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";

const dir = path.dirname(fileURLToPath(import.meta.url));
const cacheFile = path.join(dir, "cipher.wasm");
const wasmUrl = process.env.NEXUS_WASM_URL ||
  "https://nxsha.space/24cf4298479ae452.wasm";

let buf;
try { buf = fs.readFileSync(cacheFile); } catch { buf = null; }
if (!buf || buf.length < 10000) {
  const r = await fetch(wasmUrl, {
    headers: { "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131 Safari/537.36" },
  });
  if (!r.ok) { console.error("wasm fetch", r.status); process.exit(1); }
  buf = Buffer.from(await r.arrayBuffer());
  try { fs.writeFileSync(cacheFile, buf); } catch {}
}
let memory;
const { instance } = await WebAssembly.instantiate(buf, {
  env: { z4(a, c) {
    const d = new Uint8Array(memory.buffer, a, c);
    for (let i = 0; i < d.length; i += 65536)
      crypto.getRandomValues(d.subarray(i, i + 65536));
  } },
});
const ex = instance.exports;
memory = ex.memory;
const enc = new TextEncoder(), dec = new TextDecoder();
function call(fn, str) {
  const d = enc.encode(str), g = ex.k0(d.length);
  new Uint8Array(memory.buffer, g, d.length).set(d);
  let h = 0, j = 0;
  try {
    h = fn(g, d.length); j = ex.u8();
    if (!h || !j) return null;
    return dec.decode(new Uint8Array(memory.buffer, h, j).slice());
  } finally { ex.w3(g, d.length); if (h) ex.w3(h, j); }
}
const input = JSON.parse(fs.readFileSync(0, "utf8"));
const out = input.op === "enc"
  ? call(ex.f6, JSON.stringify(input.data))
  : call(ex.d1, String(input.data || ""));
if (!out) { console.error("cipher failed"); process.exit(1); }
process.stdout.write(out);
