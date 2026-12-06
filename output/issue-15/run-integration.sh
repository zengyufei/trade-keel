#!/bin/sh
# Issue #15 evidence runner: starts an isolated PostgreSQL container, runs the
# K1 integration scenarios against it, then proves checksum drift by rebuilding
# the binary with a modified Up/Down. Ports are dynamic; the database secret
# only ever comes from TRADE_KEEL_DB_PASSWORD and is never written to evidence.
#
# usage: PG_IMAGE=postgres:18 LABEL=pg18 ./output/issue-15/run-integration.sh
set -eu

repo=$(cd "$(dirname "$0")/../.." && pwd)
out="$repo/output/issue-15"
label=${LABEL:?set LABEL, for example pg18}
image=${PG_IMAGE:?set PG_IMAGE, for example postgres:18}
host=${PG_HOST:-127.0.0.1}
user=${PG_USER:-kline}
: "${TRADE_KEEL_DB_PASSWORD:?TRADE_KEEL_DB_PASSWORD must be set}"

container="tk15-${label}-$$"
probe="${container}-probe"
work=$(mktemp -d)
up_sql="$repo/services/kline/internal/migrate/sql/0001_k1_schema_v1.up.sql"
down_sql="$repo/services/kline/internal/migrate/sql/0001_k1_schema_v1.down.sql"

restore_sql() {
	if [ -f "$work/up.sql.bak" ]; then
		cp "$work/up.sql.bak" "$up_sql"
	fi
	if [ -f "$work/down.sql.bak" ]; then
		cp "$work/down.sql.bak" "$down_sql"
	fi
	return 0
}

cleanup() {
	restore_sql
	docker rm -f "$container" "$probe" >/dev/null 2>&1 || true
	rm -rf "$work"
}
trap cleanup EXIT INT TERM

mkdir -p "$out"

# query_value runs one statement inside a container, retrying while the
# entrypoint is still restarting the server during its init phase.
query_value() {
	target=$1
	statement=$2
	attempt=0
	while [ "$attempt" -lt 45 ]; do
		attempt=$((attempt + 1))
		value=$(docker exec "$target" psql -U "$user" -d postgres -Atc "$statement" 2>/dev/null || true)
		if [ -n "$value" ]; then
			printf '%s' "$value"
			return 0
		fi
		sleep 1
	done
	printf 'unavailable'
	return 0
}

wait_ready() {
	target=$1
	attempt=0
	until [ "$(query_value "$target" 'SELECT 1')" = "1" ]; do
		attempt=$((attempt + 1))
		if [ "$attempt" -gt 90 ]; then
			echo "container $target did not become ready" >&2
			return 1
		fi
		sleep 1
	done
	return 0
}

# The PGDG images ship ssl=off with ssl_cert_file=server.crt, which does not
# exist in a fresh cluster. Probe that default for the record, then start the
# run container with SSL enabled on the image's own snakeoil certificate so the
# sslmode=require scenario has a real TLS endpoint.
docker run -d --name "$probe" \
	-e POSTGRES_PASSWORD="$TRADE_KEEL_DB_PASSWORD" \
	-e POSTGRES_USER="$user" \
	-e POSTGRES_DB=postgres \
	"$image" >/dev/null
if ! wait_ready "$probe"; then
	docker rm -f "$probe" >/dev/null 2>&1 || true
	exit 1
fi
default_ssl=$(query_value "$probe" "SHOW ssl")
default_cert=$(query_value "$probe" "SHOW ssl_cert_file")
default_key=$(query_value "$probe" "SHOW ssl_key_file")
docker rm -f "$probe" >/dev/null 2>&1 || true

docker run -d --name "$container" \
	-e POSTGRES_PASSWORD="$TRADE_KEEL_DB_PASSWORD" \
	-e POSTGRES_USER="$user" \
	-e POSTGRES_DB=postgres \
	-p "${host}::5432" \
	"$image" \
	-c ssl=on \
	-c ssl_cert_file=/etc/ssl/certs/ssl-cert-snakeoil.pem \
	-c ssl_key_file=/etc/ssl/private/ssl-cert-snakeoil.key >/dev/null

if ! wait_ready "$container"; then
	exit 1
fi

port=$(docker port "$container" 5432/tcp | sed -n "s/^${host}://p" | head -1)
if [ -z "$port" ]; then
	echo "unable to resolve the mapped port" >&2
	exit 1
fi

{
	echo "image: $image"
	echo "image digest: $(docker image inspect --format '{{index .RepoDigests 0}}' "$image")"
	echo "container: $container"
	echo "mapped endpoint: ${host}:${port}"
	echo "server version: $(docker exec "$container" postgres --version)"
	echo "image default ssl: $default_ssl (ssl_cert_file=$default_cert, ssl_key_file=$default_key)"
	echo "run container ssl: $(query_value "$container" "SHOW ssl")"
	echo "run container ssl_cert_file: $(query_value "$container" "SHOW ssl_cert_file")"
	echo "run container ssl_key_file: $(query_value "$container" "SHOW ssl_key_file")"
	echo "host: $(uname -srm)"
	echo "go: $(go version)"
} >"$out/${label}-environment.txt"

cd "$repo/services/kline"

integration_status=0
set +e
TRADE_KEEL_IT_PG_HOST="$host" \
TRADE_KEEL_IT_PG_PORT="$port" \
TRADE_KEEL_IT_PG_USER="$user" \
TRADE_KEEL_IT_RUN_ID="${label}$$" \
TRADE_KEEL_DB_PASSWORD="$TRADE_KEEL_DB_PASSWORD" \
	go test ./internal/itest/ -run TestIntegration -v -count=1 -timeout 30m \
	>"$out/${label}-integration.log" 2>&1
integration_status=$?
set -e
echo "integration exit=$integration_status" >>"$out/${label}-integration.log"

drift_status=0
drift_log="$out/${label}-drift.log"
: >"$drift_log"

log_run() {
	binary=$1
	shift
	echo "\$ kline $* --config <drift config> (binary=$(basename "$binary"))" >>"$drift_log"
	set +e
	TRADE_KEEL_DB_PASSWORD="$TRADE_KEEL_DB_PASSWORD" "$binary" "$@" --config "$work/drift-config.json" >>"$drift_log" 2>&1
	code=$?
	set -e
	echo "exit=$code" >>"$drift_log"
	return 0
}

{
	echo "# checksum drift by modifying the embedded Up/Down"
	echo "## baseline binary"
} >>"$drift_log"

go build -o "$work/kline-baseline" ./cmd/kline
drift_database="tk_test_drift_${label}$$"
docker exec "$container" psql -U "$user" -d postgres -c "CREATE DATABASE ${drift_database}" >/dev/null
cat >"$work/drift-config.json" <<JSON
{
  "version": 1,
  "service": {"name": "kline", "environment": "dev"},
  "logging": {"level": "info", "format": "text"},
  "shutdown_timeout_seconds": 2,
  "database": {"host": "$host", "port": $port, "dbname": "$drift_database", "user": "$user", "sslmode": "disable"}
}
JSON

log_run "$work/kline-baseline" migrate up
log_run "$work/kline-baseline" migrate status

cp "$up_sql" "$work/up.sql.bak"
cp "$down_sql" "$work/down.sql.bak"

echo "## binary rebuilt with a modified Up" >>"$drift_log"
printf '\n-- drift probe (up)\n' >>"$up_sql"
set +e
go build -o "$work/kline-drift-up" ./cmd/kline >>"$drift_log" 2>&1
drift_status=$?
set -e
cp "$work/up.sql.bak" "$up_sql"
log_run "$work/kline-drift-up" migrate status
log_run "$work/kline-drift-up" migrate up

echo "## binary rebuilt with a modified Down" >>"$drift_log"
printf '\n-- drift probe (down)\n' >>"$down_sql"
set +e
go build -o "$work/kline-drift-down" ./cmd/kline >>"$drift_log" 2>&1
build_status=$?
set -e
cp "$work/down.sql.bak" "$down_sql"
if [ "$build_status" -ne 0 ]; then
	drift_status=1
fi
log_run "$work/kline-drift-down" migrate status
log_run "$work/kline-drift-down" migrate down --force

echo "## restored tree" >>"$drift_log"
if git -C "$repo" diff --quiet -- "$up_sql" "$down_sql"; then
	echo "embedded sql restored: yes" >>"$drift_log"
else
	echo "embedded sql restored: NO" >>"$drift_log"
	drift_status=1
fi
log_run "$work/kline-baseline" migrate status

if grep -rI -F -q -- "$TRADE_KEEL_DB_PASSWORD" "$out"; then
	echo "database secret leaked into evidence" >&2
	exit 1
fi

{
	echo "label: $label"
	echo "integration exit: $integration_status"
	echo "drift phase exit: $drift_status"
	echo "logs: ${label}-environment.txt, ${label}-integration.log, ${label}-drift.log"
} >"$out/${label}-summary.txt"

if [ "$integration_status" -ne 0 ] || [ "$drift_status" -ne 0 ]; then
	exit 1
fi
