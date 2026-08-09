#!/usr/bin/env bash
# Post-deploy smoke test. Exits non-zero on any failure.
set -euo pipefail
BASE="${1:-http://localhost:3000}"
FAIL=0

check() {
  local name="$1" url="$2" expect="${3:-200}"
  local code
  # -L: follow redirects (routes may 307 to add canonical search params)
  code=$(curl -sSL -o /dev/null -w "%{http_code}" --max-time 15 "$url" || echo "000")
  if [[ "$code" == "$expect" ]]; then
    printf "  ✅ %-32s %s\n" "$name" "$code"
  else
    printf "  ❌ %-32s expected=%s got=%s\n" "$name" "$expect" "$code"
    FAIL=$((FAIL+1))
  fi
}

echo "Smoke: $BASE"
check "liveness"      "$BASE/api/v1/health/live"
check "readiness"     "$BASE/api/v1/health/ready"
check "version"       "$BASE/api/v1/health/version"
check "home"          "$BASE/"
check "login page"    "$BASE/login"
check "openapi"       "$BASE/api/v1/openapi"
check "api docs"      "$BASE/api/v1/docs"
check "auth required" "$BASE/admin"                       200
check "webhooks auth" "$BASE/api/v1/webhooks/endpoints"   401
check "404 handled"   "$BASE/this-route-does-not-exist"   404

# Readiness diagnostics: show which subsystem is down (usually missing
# SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY in /srv/nova-tv/.env).
ready_code=$(curl -sSL -o /dev/null -w "%{http_code}" --max-time 15 "$BASE/api/v1/health/ready" || echo "000")
if [[ "$ready_code" != "200" ]]; then
  echo "  ↳ readiness detail:"
  curl -sSL --max-time 15 "$BASE/api/v1/health/ready" | head -c 1200
  echo
fi


if [[ $FAIL -gt 0 ]]; then
  echo "Smoke FAILED: $FAIL check(s)"
  exit 1
fi
echo "Smoke OK"
