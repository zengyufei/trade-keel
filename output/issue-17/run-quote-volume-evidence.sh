#!/bin/sh
# Produces the #17 quote_volume adjudication evidence in this directory.
#
# The scenario runs against a real PostgreSQL server in an isolated
# container on a dynamic port:
#
#   (a) a missing quote_volume keeps the row and stores a NULL quote_volume
#   (b) an invalid quote_volume rejects the whole row, so no record for that
#       candle_key is written
#
# Usage:
#   TRADE_KEEL_DB_PASSWORD=*** PG_IMAGE=postgres:18 LABEL=quote-volume \
#     ./output/issue-17/run-quote-volume-evidence.sh
#
# The database secret only ever comes from TRADE_KEEL_DB_PASSWORD and is
# never written to a file in this directory.
set -eu

image="${PG_IMAGE:-postgres:18}"
label="${LABEL:-quote-volume}"
repo="$(cd "$(dirname "$0")/../.." && pwd)"
out="$repo/output/issue-17"

if [ -z "${TRADE_KEEL_DB_PASSWORD:-}" ]; then
	echo "TRADE_KEEL_DB_PASSWORD must be set" >&2
	exit 1
fi

container="tk17-${label}"
user="kline"
# The run id becomes part of a database name, so it keeps only word
# characters.
run_id="$(printf '%s' "$label" | tr -c 'a-zA-Z0-9' '_')"

docker rm -f "$container" >/dev/null 2>&1 || true
docker run -d --name "$container" \
	-e POSTGRES_USER="$user" \
	-e POSTGRES_PASSWORD="$TRADE_KEEL_DB_PASSWORD" \
	-e POSTGRES_DB=postgres \
	-p 127.0.0.1::5432 \
	"$image" >/dev/null

ready=0
for _ in $(seq 1 60); do
	if docker exec "$container" pg_isready -U "$user" -d postgres >/dev/null 2>&1; then
		ready=1
		break
	fi
	sleep 1
done
if [ "$ready" -ne 1 ]; then
	echo "the container did not become ready" >&2
	docker rm -f "$container" >/dev/null 2>&1 || true
	exit 1
fi

port="$(docker port "$container" 5432/tcp | sed -n 's/^127.0.0.1://p' | head -1)"
{
	echo "image: $image"
	echo "image digest: $(docker image inspect --format '{{index .RepoDigests 0}}' "$image")"
	echo "container: $container"
	echo "mapped endpoint: 127.0.0.1:$port"
	echo "server version: $(docker exec "$container" postgres --version)"
	echo "host: $(uname -srm)"
	echo "go: $(go version)"
} >"$out/${label}-environment.txt"

cd "$repo/services/kline"
TRADE_KEEL_IT_PG_HOST=127.0.0.1 \
TRADE_KEEL_IT_PG_PORT="$port" \
TRADE_KEEL_IT_PG_USER="$user" \
TRADE_KEEL_IT_PG_ADMIN_DB=postgres \
TRADE_KEEL_IT_RUN_ID="$run_id" \
TRADE_KEEL_DB_PASSWORD="$TRADE_KEEL_DB_PASSWORD" \
go test ./internal/itest/ -run TestCollectQuoteVolumeAdjudication -v -count=1 2>&1 | tee "$out/${label}-evidence.log"

docker rm -f "$container" >/dev/null 2>&1 || true
echo "quote volume evidence written to $out/${label}-evidence.log"
