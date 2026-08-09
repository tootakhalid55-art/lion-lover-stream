#!/usr/bin/env bash
# Build and deploy Nova TV directly on the VPS hosting the source checkout.
set -euo pipefail

SOURCE_DIR="${SOURCE_DIR:-$(cd "$(dirname "$0")/.." && pwd)}"
APP_DIR="${APP_DIR:-/srv/nova-tv}"
ENTRYPOINT="$SOURCE_DIR/.output/server/index.mjs"

cd "$SOURCE_DIR"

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