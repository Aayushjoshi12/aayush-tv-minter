# taifood-hls — native HD server for PPV/taifood streams

Mints taifood-blog.asia (PPV partner) streams on the server and
proxies them so they play directly in the site's own player:
1080p, no ads, no embed.

- `server.js` — HTTP service. `/hls?slug=` mints (cached) and
  returns a rewritten master playlist; `/tf?u=` proxies playlists
  and segments (strips the CDN's fake WebP segment prefix and the
  Origin guard is bypassed because fetches are server-side).
- `mint-once.js` + `run.js` — the mint worker: runs the embed
  page's own player stack under jsdom, captures the signed CDN
  URL the page's WASM produces. ~5s per fresh mint; signed URLs
  are cached until near their expiry (channels 24h, events their
  match window).

## Install on the Azure VM

```bash
cd aayush-tv-minter/taifood-hls   # after a git pull of this repo
sudo bash install.sh
```

Then add the Caddy block the script prints and reload Caddy.
Check: `curl https://mret.balenshah.tech/taifood-api/health`
