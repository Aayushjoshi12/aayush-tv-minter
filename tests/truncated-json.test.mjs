import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
test("node host gzip+content-length, worker content-length", () => {
  const srv = fs.readFileSync(new URL("../node-server/server.js", import.meta.url), "utf8");
  assert.match(srv, /gzipSync/); assert.match(srv, /content-length/);
  const wk = fs.readFileSync(new URL("../worker/src/index.js", import.meta.url), "utf8");
  assert.match(wk, /BUILD = "sv205"/); assert.match(wk, /content-length/);
});
