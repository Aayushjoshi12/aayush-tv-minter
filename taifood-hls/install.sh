#!/bin/bash
# Installs the taifood-hls service on the Azure VM (run as root/sudo).
# Mirrors the existing minters: systemd service on 127.0.0.1:8810,
# exposed by Caddy as https://mret.balenshah.tech/taifood-api/
set -e
SRC="$(cd "$(dirname "$0")" && pwd)"
DEST=/opt/taifood-hls
echo "node: $(node --version)  (need >= 20)"
mkdir -p "$DEST"
cp "$SRC/server.js" "$SRC/run.js" "$SRC/mint-once.js" "$SRC/package.json" "$DEST/"
cd "$DEST"
npm install --omit=dev --no-audit --no-fund
cat > /etc/systemd/system/taifood-hls.service << 'UNIT'
[Unit]
Description=Taifood HLS minter + proxy (PPV native server)
After=network.target

[Service]
WorkingDirectory=/opt/taifood-hls
ExecStart=/usr/bin/env node server.js
Environment=PORT=8810
Environment=BASE_PATH=/taifood-api
Restart=always
RestartSec=3

[Install]
WantedBy=multi-user.target
UNIT
systemctl daemon-reload
systemctl enable --now taifood-hls
sleep 2
systemctl --no-pager status taifood-hls | head -5
curl -s http://127.0.0.1:8810/health || true
echo
echo "LAST STEP — add this block inside the mret.balenshah.tech site"
echo "block of /etc/caddy/Caddyfile, then: systemctl reload caddy"
echo
echo "    handle /taifood-api/* {"
echo "        uri strip_prefix /taifood-api"
echo "        reverse_proxy 127.0.0.1:8810"
echo "    }"
