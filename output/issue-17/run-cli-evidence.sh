#!/bin/sh
# Produces the command line and network evidence for #17.
#
# Usage:
#   TRADE_KEEL_DB_PASSWORD=*** \
#   PG_HOST=127.0.0.1 PG_PORT=32782 PG_DATABASE=tk_test_cli_evidence \
#   PG_CONTAINER=tk17-pg18 \
#   OKX_PROXY_HOST=<host> OKX_PROXY_PORT=<port> \
#   ./output/issue-17/run-cli-evidence.sh
#
# The database secret only comes from TRADE_KEEL_DB_PASSWORD. The proxy
# address is passed in and never reaches a file in this directory: only the
# failure category is reported.
set -eu

repo="$(cd "$(dirname "$0")/../.." && pwd)"
out="$repo/output/issue-17"
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT

for name in TRADE_KEEL_DB_PASSWORD PG_HOST PG_PORT PG_DATABASE PG_CONTAINER OKX_PROXY_HOST OKX_PROXY_PORT; do
	eval "value=\${$name:-}"
	if [ -z "$value" ]; then
		echo "$name must be set" >&2
		exit 1
	fi
done

log="$out/cli-evidence.log"
: >"$log"

say() {
	echo "$*" | tee -a "$log"
}

write_config() {
	cat >"$1" <<CONFIG
{
  "version": 1,
  "service": {"name": "kline", "environment": "dev"},
  "logging": {"level": "info", "format": "text"},
  "shutdown_timeout_seconds": 10,
  "database": {"host": "${PG_HOST}", "port": ${PG_PORT}, "dbname": "${PG_DATABASE}", "user": "kline", "sslmode": "disable"},
  "okx": {"rest_base_url": "https://www.okx.com", "request_timeout_seconds": 30, "requests_per_second": 5, "inst_ids": ["BTC-USDT"], "bars": ["5m"]},
  "proxy": {"okx": {"type": "http", "host": "${OKX_PROXY_HOST}", "port": ${OKX_PROXY_PORT}}}
}
CONFIG
}

write_config "$work/okx-proxy.json"
write_config "$work/okx-proxy-down.json"
sed 's/"port": '"${OKX_PROXY_PORT}"'/"port": 9/' "$work/okx-proxy.json" >"$work/okx-proxy-down.json.tmp"
mv "$work/okx-proxy-down.json.tmp" "$work/okx-proxy-down.json"

cd "$repo/services/kline"
go build -o "$work/kline" ./cmd/kline

say "== validate =="
"$work/kline" validate --config "$work/okx-proxy.json" >>"$log" 2>&1
say "exit=$?"

say "== health =="
"$work/kline" health --config "$work/okx-proxy.json" >>"$log" 2>&1
say "exit=$?"

say "== migrate up =="
"$work/kline" migrate up --config "$work/okx-proxy.json" >>"$log" 2>&1
say "exit=$?"

say "== run (single worker, SIGTERM after the initial window) =="
"$work/kline" run --config "$work/okx-proxy.json" >"$work/run.out" 2>"$work/run.err" &
run_pid=$!
sleep 10
kill -TERM "$run_pid"
run_exit=0
wait "$run_pid" || run_exit=$?
say "exit=$run_exit"
say "-- stdout --"
cat "$work/run.out" | tee -a "$log"
say "-- stderr --"
cat "$work/run.err" | tee -a "$log"

say "== stored rows =="
docker exec "$PG_CONTAINER" psql -U kline -d "$PG_DATABASE" -tAc \
	"SELECT 'total=' || count(*) FROM candle" | tee -a "$log"
docker exec "$PG_CONTAINER" psql -U kline -d "$PG_DATABASE" -tAc \
	"SELECT 'state=' || state || ' count=' || count(*) FROM candle GROUP BY state ORDER BY state" | tee -a "$log"
docker exec "$PG_CONTAINER" psql -U kline -d "$PG_DATABASE" -tAc \
	"SELECT 'trade_count_not_null=' || count(*) FROM candle WHERE trade_count IS NOT NULL" | tee -a "$log"
docker exec "$PG_CONTAINER" psql -U kline -d "$PG_DATABASE" -tAc \
	"SELECT 'quote_volume_null=' || count(*) FROM candle WHERE quote_volume IS NULL" | tee -a "$log"
docker exec "$PG_CONTAINER" psql -U kline -d "$PG_DATABASE" -tAc \
	"SELECT 'revision_gt_1=' || count(*) FROM candle WHERE revision > 1" | tee -a "$log"

say "== spot check against the OKX public page =="
stored="$(docker exec "$PG_CONTAINER" psql -U kline -d "$PG_DATABASE" -tAc \
	"SELECT open_time || '|' || open || '|' || high || '|' || low || '|' || close || '|' || volume || '|' || quote_volume FROM candle WHERE state='closed' ORDER BY open_time DESC LIMIT 1")"
say "stored: $stored"
timestamp="$(docker exec "$PG_CONTAINER" psql -U kline -d "$PG_DATABASE" -tAc \
	"SELECT (EXTRACT(EPOCH FROM open_time)*1000)::bigint FROM candle WHERE state='closed' ORDER BY open_time DESC LIMIT 1")"
after=$((timestamp + 1))
public="$(curl -s --max-time 30 "https://www.okx.com/api/v5/market/history-candles?instId=BTC-USDT&bar=5m&limit=100&after=${after}" \
	| python3 -c "
import json
import sys

target = '${timestamp}'
payload = json.load(sys.stdin)
for row in payload.get('data', []):
    if row[0] == target:
        print('|'.join(row))
        break
else:
    print('NOT_FOUND')
")"
say "public: $public"

say "== unreachable proxy fails closed =="
set +e
"$work/kline" run --config "$work/okx-proxy-down.json" >"$work/down.out" 2>"$work/down.err"
down_exit=$?
set -e
say "exit=$down_exit"
say "-- stdout --"
cat "$work/down.out" | tee -a "$log"
say "-- stderr --"
cat "$work/down.err" | tee -a "$log"

say "== rows after the failed run =="
docker exec "$PG_CONTAINER" psql -U kline -d "$PG_DATABASE" -tAc \
	"SELECT 'total=' || count(*) FROM candle" | tee -a "$log"

# The configuration path is a temporary directory, so it is replaced before
# the log is kept.
redacted="$log.redacted"
awk -v work="$work" '{ gsub(work, "<config>"); print }' "$log" >"$redacted"
mv "$redacted" "$log"
say "cli evidence written to output/issue-17/cli-evidence.log"
