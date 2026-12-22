# Minter host migration (off Vercel, 22 Dec 2026)
Vercel free Fast Origin Transfer hit 100%; pause due 23 Dec.
Same handlers in api/, two hosts:
1. Cloudflare Workers: worker/ (wrangler.toml, nodejs_compat).
   Deploy: dashboard Workers -> Create -> Import Git repo
   Aayushjoshi12/aayush-tv-minter, root directory worker, or
   `cd worker && npx wrangler deploy` with account login.
   Base: https://aayush-tv-minter.aayushjoshi592.workers.dev
   Free limits: 100k req/day, 10ms CPU/req, 50 subrequests —
   heavy endpoints (sources list, index parse) may hit CPU cap.
2. Node on Azure VM aayushbot (no CPU cap, recommended if
   Workers 1102s): git pull, then
   PORT=8811 SELF_BASE=https://<public-host> node node-server/server.js
   behind Caddy reverse_proxy, systemd unit for restart.
Static indexes: served from public/ (Node) or GitHub raw (Worker),
same cache headers as vercel.json. SELF_BASE env sets self-calls;
unset = Vercel URL (rollback: point site base back to Vercel).
