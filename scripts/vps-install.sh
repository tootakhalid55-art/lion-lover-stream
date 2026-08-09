#!/usr/bin/env bash
# Nova TV — one-shot VPS installer.
#
# Installs the app (node .output) + the media relay on your own server and
# puts nginx in front of both. All video traffic then egresses from THIS
# machine only (the browser never talks to the Xtream provider directly).
#
#   sudo NOVA_HOST=186.240.150.241 bash scripts/vps-install.sh
#   sudo NOVA_HOST=tv.example.com NOVA_TLS=1 bash scripts/vps-install.sh
set -euo pipefail

NOVA_HOST="${NOVA_HOST:?NOVA_HOST is required (IP or domain)}"
NOVA_TLS="${NOVA_TLS:-0}"
APP_DIR="${APP_DIR:-/srv/nova-tv}"
APP_PORT="${APP_PORT:-3000}"
RELAY_PORT="${RELAY_PORT:-8787}"

echo "==> Installing system packages"
apt-get update -y
apt-get install -y --no-install-recommends ca-certificates curl nginx ffmpeg rsync unzip
NODE_MAJOR="$(node -p 'process.versions.node.split(".")[0]' 2>/dev/null || echo 0)"
if ! command -v node >/dev/null || [ "$NODE_MAJOR" -lt 22 ]; then
  echo "==> Installing Node.js 22 (required for native WebSocket support)"
  curl -fsSL https://deb.nodesource.com/setup_22.x | bash -
  apt-get install -y nodejs
fi
NODE_MAJOR="$(node -p 'process.versions.node.split(".")[0]')"
if [ "$NODE_MAJOR" -lt 22 ]; then
  echo "ERROR: Node.js 22+ is required; found $(node --version)" >&2
  exit 1
fi
if ! command -v bun >/dev/null; then
  echo "==> Installing Bun"
  BUN_INSTALL=/usr/local bash -c 'curl -fsSL https://bun.sh/install | bash'
fi
if ! command -v bun >/dev/null; then
  echo "ERROR: Bun installation failed or /usr/local/bin is not in PATH" >&2
  exit 1
fi

echo "==> Preparing $APP_DIR"
install -d -m 755 "$APP_DIR" "$APP_DIR/.output" "$APP_DIR/scripts"
[ -f "$APP_DIR/.env.production" ] || {
  cp "$(dirname "$0")/../.env.example" "$APP_DIR/.env.production"
  echo "!! Fill in $APP_DIR/.env.production before starting the service"
}
cp "$(dirname "$0")/nova-relay.mjs" "$APP_DIR/scripts/nova-relay.mjs"

RELAY_TOKEN="${NOVA_RELAY_TOKEN:-$(head -c 32 /dev/urandom | base64 | tr -d '/+=' | cut -c1-40)}"

echo "==> systemd units"
cat >/etc/systemd/system/nova-tv.service <<EOF
[Unit]
Description=Nova TV app
After=network-online.target
ConditionPathExists=$APP_DIR/.output/server/index.mjs

[Service]
Type=simple
WorkingDirectory=$APP_DIR
EnvironmentFile=$APP_DIR/.env.production
Environment=PORT=$APP_PORT
ExecStart=/usr/bin/node $APP_DIR/.output/server/index.mjs
Restart=always
RestartSec=3

[Install]
WantedBy=multi-user.target
EOF

cat >/etc/systemd/system/nova-relay.service <<EOF
[Unit]
Description=Nova TV media relay (egress node)
After=network-online.target

[Service]
Type=simple
WorkingDirectory=$APP_DIR
Environment=PORT=$RELAY_PORT
Environment=NOVA_RELAY_TOKEN=$RELAY_TOKEN
ExecStart=/usr/bin/node $APP_DIR/scripts/nova-relay.mjs
Restart=always
RestartSec=3

[Install]
WantedBy=multi-user.target
EOF

echo "==> nginx site"
cat >/etc/nginx/sites-available/nova-tv <<EOF
proxy_cache_path /var/cache/nginx/nova levels=1:2 keys_zone=nova_seg:50m max_size=4g inactive=2m use_temp_path=off;

upstream nova_app   { server 127.0.0.1:$APP_PORT; keepalive 32; }
upstream nova_relay { server 127.0.0.1:$RELAY_PORT; keepalive 32; }

server {
  listen 80;
  server_name $NOVA_HOST;
  server_tokens off;
  client_max_body_size 25m;
  proxy_read_timeout 300s;
  proxy_send_timeout 300s;
  proxy_buffering off;

  # HLS / TS segments proxied by the app — short edge cache for smooth playback
  location ~* ^/api/public/stream/ {
    proxy_pass http://nova_app;
    proxy_http_version 1.1;
    proxy_set_header Host \$host;
    proxy_set_header X-Forwarded-For \$proxy_add_x_forwarded_for;
    proxy_set_header X-Forwarded-Proto \$scheme;
    proxy_cache nova_seg;
    proxy_cache_valid 200 206 10s;
    proxy_cache_lock on;
    add_header X-Nova-Cache \$upstream_cache_status always;
  }

  # Internal egress relay (token protected inside the app)
  location /relay {
    proxy_pass http://nova_relay;
    proxy_http_version 1.1;
    proxy_set_header Host \$host;
    proxy_buffering off;
  }

  location = /healthz { proxy_pass http://nova_app/api/v1/health/live; }

  location / {
    proxy_pass http://nova_app;
    proxy_http_version 1.1;
    proxy_set_header Host \$host;
    proxy_set_header X-Real-IP \$remote_addr;
    proxy_set_header X-Forwarded-For \$proxy_add_x_forwarded_for;
    proxy_set_header X-Forwarded-Proto \$scheme;
    proxy_set_header Upgrade \$http_upgrade;
    proxy_set_header Connection "upgrade";
  }
}
EOF
ln -sf /etc/nginx/sites-available/nova-tv /etc/nginx/sites-enabled/nova-tv
rm -f /etc/nginx/sites-enabled/default
mkdir -p /var/cache/nginx/nova
nginx -t && systemctl reload nginx

systemctl daemon-reload
systemctl enable --now nova-relay.service
systemctl enable nova-tv.service
if [ -s "$APP_DIR/.output/server/index.mjs" ]; then
  systemctl start nova-tv.service
else
  echo "!! Nova TV app was not started because no build is installed yet"
  echo "!! From the source checkout run: bun install --frozen-lockfile && bun run deploy:vps"
fi

if [ "$NOVA_TLS" = "1" ]; then
  apt-get install -y certbot python3-certbot-nginx
  certbot --nginx -d "$NOVA_HOST" --non-interactive --agree-tos -m "admin@$NOVA_HOST" || \
    echo "!! certbot failed (a domain, not an IP, is required for TLS)"
fi

echo
echo "==> Done."
echo "    App     : http://$NOVA_HOST"
echo "    Relay   : http://127.0.0.1:$RELAY_PORT  (register in /admin/vpn)"
echo "    Token   : $RELAY_TOKEN"
echo "    Deploy from this VPS with: bun run deploy:vps"
echo "    Deploy from CI/workstation with: bash scripts/deploy.sh production"
