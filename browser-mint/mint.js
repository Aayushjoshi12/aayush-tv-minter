// Stealth Playwright mint test (Browserless recipe):
// playwright-extra + puppeteer-extra-plugin-stealth, persistent profile,
// realistic fingerprint. Opens a DaddyLive stream page, listens for the
// wedd48c playlist request (the mint), and prints what it captured.
// Usage: node mint.js <stream-page-url> [waitSeconds]
const fs = require('fs');
const path = require('path');
const { chromium } = require('playwright-extra');
const stealth = require('puppeteer-extra-plugin-stealth')();
chromium.use(stealth);

const url = process.argv[2];
const waitS = parseInt(process.argv[3] || '30', 10);
if (!url) { console.error('usage: node mint.js <url> [waitSeconds]'); process.exit(2); }

(async () => {
  const profileDir = path.join(__dirname, 'profile');
  fs.mkdirSync(profileDir, { recursive: true });
  // Route through the sandbox egress proxy when one is configured (Chromium
  // does not read env proxies by itself).
  let proxy;
  const pu = process.env.https_proxy || process.env.HTTPS_PROXY;
  if (pu) {
    try {
      const u = new URL(pu);
      proxy = { server: `${u.protocol}//${u.hostname}:${u.port}` };
      if (u.username) proxy.username = decodeURIComponent(u.username);
      if (u.password) proxy.password = decodeURIComponent(u.password);
    } catch {}
  }
  const context = await chromium.launchPersistentContext(profileDir, {
    headless: true,
    proxy,
    viewport: { width: 1366, height: 768 },
    userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
    locale: 'en-US',
    timezoneId: 'Asia/Kathmandu',
    args: ['--no-sandbox', '--disable-dev-shm-usage', '--autoplay-policy=no-user-gesture-required'],
  });
  const page = context.pages()[0] || (await context.newPage());
  const hits = [];
  const interesting = [];
  page.on('request', (req) => {
    const u = req.url();
    if (/wedd48c|\.m3u8|playlist-token|dembed/.test(u)) {
      hits.push(u);
      console.log('REQ', u.slice(0, 220));
    } else if (/turnstile|challenges\.cloudflare/.test(u)) {
      interesting.push(u);
    }
  });
  page.on('response', (res) => {
    const u = res.url();
    if (/wedd48c/.test(u)) console.log('RESP', res.status(), u.slice(0, 200));
  });
  try {
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 45000 });
  } catch (e) { console.log('GOTO:', e.message.split('\n')[0]); }
  // give Turnstile + the player time to mint
  await page.waitForTimeout(Math.min(waitS, 20) * 1000);
  // players often mint/start on click
  try { await page.mouse.click(683, 384); console.log('clicked center'); } catch {}
  await page.waitForTimeout(Math.max(5, waitS - 20) * 1000);
  const title = await page.title().catch(() => '');
  const bodyText = await page.evaluate(() => (document.body ? document.body.innerText.slice(0, 300) : '')).catch(() => '');
  console.log('TITLE:', title);
  console.log('BODY:', JSON.stringify(bodyText.replace(/\s+/g, ' ').slice(0, 240)));
  const playlist = hits.find((u) => /wedd48c.*\.m3u8/.test(u)) || hits.find((u) => /\.m3u8/.test(u));
  console.log('PLAYLIST:', playlist || 'NONE');
  console.log('TURNSTILE_SEEN:', interesting.length > 0);
  await context.close();
  process.exit(playlist ? 0 : 1);
})().catch((e) => { console.error('FATAL', e.message); process.exit(3); });
