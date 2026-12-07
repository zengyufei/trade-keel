#!/bin/sh
# Issue #26 evidence runner: the K1 REST collection scenarios against an
# isolated PostgreSQL with a dynamic port.
set -eu
repo=$(cd "$(dirname "$0")/../.." && pwd)
out="$repo/output/issue-26"
label=${LABEL:?set LABEL}
image=${PG_IMAGE:?set PG_IMAGE}
host=${PG_HOST:-127.0.0.1}
user=${PG_USER:-kline}
: "${TRADE_KEEL_DB_PASSWORD:?TRADE_KEEL_DB_PASSWORD must be set}"
container="tk26-rest-${label}-$$"
run_id="${label}_rest_26_$$"
cleanup() { docker rm -f "$container" >/dev/null 2>&1 || true; }
trap cleanup EXIT INT TERM
mkdir -p "$out"
query_value() {
  target=$1; statement=$2; attempt=0
  while [ "$attempt" -lt 45 ]; do
    attempt=$((attempt + 1))
    value=$(docker exec "$target" psql -U "$user" -d postgres -Atc "$statement" 2>/dev/null || true)
    if [ -n "$value" ]; then printf '%s' "$value"; return 0; fi
    sleep 1
  done
  printf 'unavailable'; return 0
}
wait_ready() {
  target=$1; attempt=0
  until [ "$(query_value "$target" 'SELECT 1')" = "1" ]; do
    attempt=$((attempt + 1))
    if [ "$attempt" -gt 90 ]; then echo "container did not become ready" >&2; return 1; fi
    sleep 1
  done
}
docker run -d --name "$container" -e POSTGRES_PASSWORD="$TRADE_KEEL_DB_PASSWORD" \
  -e POSTGRES_USER="$user" -e POSTGRES_DB=postgres -p "${host}::5432" "$image" >/dev/null
wait_ready "$container"
port=$(docker port "$container" 5432/tcp | sed -n "s/^${host}://p" | head -1)
{
  echo "image: $image"
  echo "server version: $(docker exec "$container" postgres --version)"
  echo "mapped endpoint: ${host}:${port}"
  echo "run id: $run_id"
  echo "databases: tk_test_${run_id}_collect, tk_test_${run_id}_revision, tk_test_${run_id}_quotevolume"
} > "$out/${label}-rest-environment.txt"
cd "$repo/services/kline"
TRADE_KEEL_IT_PG_HOST="$host" TRADE_KEEL_IT_PG_PORT="$port" \
TRADE_KEEL_IT_PG_USER="$user" TRADE_KEEL_IT_PG_ADMIN_DB=postgres \
TRADE_KEEL_IT_RUN_ID="$run_id" \
go test ./internal/itest -run 'TestCollectIntegration|TestCollectRevisionIntegration|TestCollectQuoteVolumeAdjudication' -count=1 -v > "$out/${label}-rest.log" 2>&1
