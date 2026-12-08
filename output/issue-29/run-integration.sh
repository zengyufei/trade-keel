#!/bin/sh
set -eu

cd "$(dirname "$0")/../.."
root=$PWD
major=${1:?pass PostgreSQL major version 18 or 19}
case "$major" in 18|19) ;; *) exit 2 ;; esac
run_id="issue29_$(date +%s)_$$"
container="tk-$run_id"
export POSTGRES_PASSWORD=$(openssl rand -hex 24)
export TRADE_KEEL_DB_PASSWORD="$POSTGRES_PASSWORD"
export TRADE_KEEL_IT_PG_HOST=127.0.0.1 TRADE_KEEL_IT_PG_USER=kline
export TRADE_KEEL_IT_PG_ADMIN_DB=postgres TRADE_KEEL_IT_RUN_ID="$run_id"
export TRADE_KEEL_HTTP_HOST=127.0.0.1
trap 'docker rm -fv "$container" >/dev/null 2>&1 || :' EXIT
trap 'exit 1' HUP INT TERM
docker run -d --name "$container" -p 127.0.0.1::5432 -e POSTGRES_PASSWORD -e POSTGRES_USER=kline "postgres:$major" \
    -c ssl=on -c ssl_cert_file=/etc/ssl/certs/ssl-cert-snakeoil.pem \
    -c ssl_key_file=/etc/ssl/private/ssl-cert-snakeoil.key >/dev/null
attempts=0
until docker exec "$container" pg_isready -h 127.0.0.1 -U kline -d postgres >/dev/null 2>&1; do
    attempts=$((attempts + 1))
    [ "$attempts" -lt 40 ] || exit 1
    sleep 1
done
TRADE_KEEL_IT_PG_PORT=$(docker port "$container" 5432/tcp | cut -d: -f2)
export TRADE_KEEL_IT_PG_PORT
cd services/kline
if go test -count=1 -v ./internal/itest -run '^(TestIntegration|TestRestHistoryQueryIntegration)$' >"$root/output/issue-29/pg$major.log" 2>&1; then
    cat "$root/output/issue-29/pg$major.log"
else
    cat "$root/output/issue-29/pg$major.log" >&2
    exit 1
fi
