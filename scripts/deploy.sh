#!/usr/bin/env bash
# Deploy helper — invoked by CI after build artifact is downloaded.
# Actual deploy target is environment-specific; this is the contract.
set -euo pipefail
TARGET="${1:?usage: deploy.sh <staging|production>}"

case "$TARGET" in
  staging)
    HOST="${STAGING_HOST:?STAGING_HOST is required}"
    ;;
  production)
    HOST="${PROD_HOST:?PROD_HOST is required}"
    ;;
  *)
    echo "Unknown target: $TARGET" >&2
    exit 2
    ;;
esac

echo "==> Deploying to $TARGET ($HOST)"
if [ ! -s .output/server/index.mjs ]; then
  echo "ERROR: .output/server/index.mjs is missing." >&2
  echo "Run 'bun run build:vps' successfully before remote deployment." >&2
  echo "When deploying from the VPS itself, run 'bun run deploy:vps' instead." >&2
  exit 1
fi
rsync -az --delete .output/ "$HOST:/srv/nova-tv/.output/"
ssh "$HOST" 'set -e; test -s /srv/nova-tv/.output/server/index.mjs; sudo systemctl reset-failed nova-tv.service || true; sudo systemctl restart nova-tv.service'
echo "==> Deploy done"
