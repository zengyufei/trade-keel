#!/bin/sh
# Produces the #17 evidence in this directory.
#
# Usage:
#   TRADE_KEEL_DB_PASSWORD=*** ./output/issue-17/run-evidence.sh unit
#   TRADE_KEEL_DB_PASSWORD=*** PG_IMAGE=postgres:18 LABEL=pg18 ./output/issue-17/run-evidence.sh pg
#
# The database secret only ever comes from TRADE_KEEL_DB_PASSWORD and is
# never written to a file in this directory.
set -eu

mode="${1:-unit}"
repo="$(cd "$(dirname "$0")/../.." && pwd)"
out="$repo/output/issue-17"

if [ -z "${TRADE_KEEL_DB_PASSWORD:-}" ]; then
	echo "TRADE_KEEL_DB_PASSWORD must be set" >&2
	exit 1
fi

case "$mode" in
unit)
	cd "$repo/services/kline"
	echo "== gofmt =="
	gofmt -l . | tee "$out/gofmt.log"
	echo "== go vet =="
	go vet ./... 2>&1 | tee "$out/vet.log"
	echo "== go test =="
	go test ./... -count=1 2>&1 | tee "$out/unit-tests.log"
	echo "unit evidence written"
	;;
pg)
	image="${PG_IMAGE:-postgres:18}"
	label="${LABEL:-pg}"
	container="tk17-${label}"
	database="tk_test_${label}_evidence"
	user="kline"

	docker rm -f "$container" >/dev/null 2>&1 || true
	docker run -d --name "$container" \
		-e POSTGRES_USER="$user" \
		-e POSTGRES_PASSWORD="$TRADE_KEEL_DB_PASSWORD" \
		-e POSTGRES_DB=postgres \
		-p 127.0.0.1::5432 \
		"$image" \
		-c ssl=on \
		-c ssl_cert_file=/etc/ssl/certs/ssl-cert-snakeoil.pem \
		-c ssl_key_file=/etc/ssl/private/ssl-cert-snakeoil.key >/dev/null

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
	TRADE_KEEL_IT_RUN_ID="${label}" \
	TRADE_KEEL_DB_PASSWORD="$TRADE_KEEL_DB_PASSWORD" \
	go test ./internal/itest/ -run TestCollect -v -count=1 2>&1 | tee "$out/${label}-integration.log"

	docker exec "$container" psql -U "$user" -d postgres -tAc \
		"DROP DATABASE IF EXISTS $database" >/dev/null 2>&1 || true
	docker exec "$container" psql -U "$user" -d postgres -tAc \
		"CREATE DATABASE $database" >/dev/null
	docker rm -f "$container" >/dev/null 2>&1 || true
	echo "postgres evidence written to $out/${label}-integration.log"
	;;
*)
	echo "usage: $0 unit|pg" >&2
	exit 1
	;;
esac
