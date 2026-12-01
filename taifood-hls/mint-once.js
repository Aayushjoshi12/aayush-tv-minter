// Mint worker: runs the proven jsdom harness, prints the first signed
// vishnu playlist URL it sees, and exits. Usage: node mint-once.js <slug>
const { spawn } = require('child_process');
const slug = process.argv[2];
if (!slug) { console.error('usage: node mint-once.js <slug>'); process.exit(2); }
const page = 'https://taifood-blog.asia/embed/' + slug;
const child = spawn(process.execPath, ['run.js', page, '30'], { cwd: __dirname });
let buf = '', done = false;
const kill = () => { try { child.kill('SIGKILL'); } catch {} };
const timer = setTimeout(() => { if (!done) { done = true; kill(); console.error('TIMEOUT'); process.exit(1); } }, 60000);
child.stdout.on('data', (d) => {
  buf += d.toString();
  const m = buf.match(/https:\/\/[a-z0-9-]+\.indianservers\.st\/secure\/[^\s"\\]+\.m3u8/);
  if (m && !done) { done = true; clearTimeout(timer); kill(); console.log(m[0]); process.exit(0); }
});
child.stderr.on('data', () => {});
child.on('exit', () => { if (!done) { done = true; clearTimeout(timer); console.error('HARNESS EXITED WITHOUT URL'); process.exit(1); } });
