#!/bin/bash
# Installs the taifood-hls service on the Azure VM (run as root/sudo).
# Mirrors the existing minters: systemd service on 127.0.0.1:8810,
# exposed by Caddy as https://mret.balenshah.tech/taifood-api/
#
# The mint harness (jsdom 31 + undici) needs zlib zstd support,
# which only exists in Node >= 22.15 — the VM's system Node is 20,
# so this service brings its OWN Node 22 under /opt/node22 and the
# systemd unit points at it. System Node and the other services
# are not touched.
set -e
SRC="$(cd "$(dirname "$0")" && pwd)"
DEST=/opt/taifood-hls
NODEDIR=/opt/node22
if [ ! -x "$NODEDIR/bin/node" ]; then
  echo "installing bundled Node 22 LTS into $NODEDIR ..."
  ARCH=x64; [ "$(uname -m)" = "aarch64" ] && ARCH=arm64
  VER=$(curl -fsSL https://nodejs.org/dist/index.json | python3 -c "import json,sys; d=json.load(sys.stdin); print(next(e['version'] for e in d if e['version'].startswith('v22.') and e.get('lts')))")
  echo "node version: $VER (linux-$ARCH)"
  mkdir -p "$NODEDIR"
  curl -fsSL "https://nodejs.org/dist/$VER/node-$VER-linux-$ARCH.tar.gz" | tar -xz -C "$NODEDIR" --strip-components=1
fi
"$NODEDIR/bin/node" --version
mkdir -p "$DEST"
cp "$SRC/server.js" "$SRC/run.js" "$SRC/mint-once.js" "$SRC/package.json" "$DEST/"
cd "$DEST"
"$NODEDIR/bin/npm" install --omit=dev --no-audit --no-fund
cat > /etc/systemd/system/taifood-hls.service << UNIT
[Unit]
Description=Taifood HLS minter + proxy (PPV native server)
After=network.target

[Service]
WorkingDirectory=/opt/taifood-hls
ExecStart=$NODEDIR/bin/node server.js
Environment=PORT=8810
Environment=BASE_PATH=/taifood-api
Restart=always
RestartSec=3

[Install]
WantedBy=multi-user.target
UNIT
systemctl daemon-reload
systemctl enable taifood-hls
systemctl restart taifood-hls
sleep 2
systemctl --no-pager status taifood-hls | head -5
curl -s http://127.0.0.1:8810/health || true
echo
echo "CADDY (only if not already added) — inside the"
echo "mret.aayushlife.live, mret.balenshah.tech block of"
echo "/etc/caddy/Caddyfile, then: systemctl reload caddy"
echo
echo "    handle /taifood-api/* {"
echo "        uri strip_prefix /taifood-api"
echo "        reverse_proxy 127.0.0.1:8810"
echo "    }"
