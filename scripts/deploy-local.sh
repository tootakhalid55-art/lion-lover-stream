#!/usr/bin/env bash
# Build and deploy Nova TV directly on the VPS hosting the source checkout.
set -euo pipefail

SOURCE_DIR="${SOURCE_DIR:-$(cd "$(dirname "$0")/.." && pwd)}"
APP_DIR="${APP_DIR:-/srv/nova-tv}"
ENTRYPOINT="$SOURCE_DIR/.output/server/index.mjs"

cd "$SOURCE_DIR"

if ! command -v bun >/dev/null; then
  echo "ERROR: Bun is not installed." >&2
  echo "Install it as root with:" >&2
  echo "  apt-get update && apt-get install -y curl unzip rsync" >&2
  echo "  BUN_INSTALL=/usr/local bash -c 'curl -fsSL https://bun.sh/install | bash'" >&2
  exit 1
fi

if ! command -v rsync >/dev/null; then
  echo "ERROR: rsync is not installed. Run: apt-get install -y rsync" >&2
  exit 1
fi

NODE_MAJOR="$(node -p 'process.versions.node.split(".")[0]' 2>/dev/null || echo 0)"
if [ "$NODE_MAJOR" -lt 22 ]; then
  echo "ERROR: Node.js 22+ is required for the backend WebSocket transport; found $(node --version 2>/dev/null || echo missing)." >&2
  echo "Upgrade with: curl -fsSL https://deb.nodesource.com/setup_22.x | bash - && apt-get install -y nodejs" >&2
  exit 1
fi

echo "==> Building the Node server bundle"
rm -rf .output
bun run build:vps

if [ ! -s "$ENTRYPOINT" ]; then
  echo "ERROR: VPS build did not create $ENTRYPOINT" >&2
  echo "Inspect the build output above; deployment was not attempted." >&2
  exit 1
fi

echo "==> Installing the verified bundle into $APP_DIR"
sudo systemctl stop nova-tv.service 2>/dev/null || true
sudo install -d -m 755 "$APP_DIR/.output"
sudo rsync -a --delete "$SOURCE_DIR/.output/" "$APP_DIR/.output/"
sudo test -s "$APP_DIR/.output/server/index.mjs"
sudo systemctl reset-failed nova-tv.service || true
sudo systemctl start nova-tv.service

echo "==> Waiting for Nova TV on localhost"
for attempt in $(seq 1 30); do
  if curl -fsS http://127.0.0.1:3000/api/v1/health/live >/dev/null; then
    echo "==> Local deployment succeeded"
    exit 0
  fi
  sleep 1
done

echo "ERROR: Nova TV did not become healthy within 30 seconds" >&2
sudo systemctl status nova-tv.service --no-pager >&2 || true
sudo journalctl -u nova-tv.service -n 80 --no-pager >&2 || true
exit 1