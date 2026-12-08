#!/bin/sh
# Produces the #23 evidence in this directory.
#
# Usage:
#   TRADE_KEEL_DB_PASSWORD=<PASSWORD_*> ./output/issue-23/run-evidence.sh unit
#   TRADE_KEEL_DB_PASSWORD=<PASSWORD_*> PG_IMAGE=postgres:18 LABEL=pg18 ./output/issue-23/run-evidence.sh pg
#
# The database secret only ever comes from TRADE_KEEL_DB_PASSWORD and is never
# written to a file. The backup key comes from TRADE_KEEL_BACKUP_KEY when it is
# set; otherwise the script draws one in memory and never stores it.
#
# The restore target is a second disposable container. Every database is named
# tk_test_*, every listen port is assigned by Docker, and nothing outside these
# two containers is touched.
set -eu

mode="${1:-unit}"
repo="$(cd "$(dirname "$0")/../.." && pwd)"
out="$repo/output/issue-23"
work="$(mktemp -d "${TMPDIR:-/tmp}/tk23.XXXXXX")"
source_id=""
target_id=""

cleanup() {
	if [ "${KEEP:-0}" = "1" ]; then
		echo "KEEP=1: leaving $work and the containers in place"
		return
	fi
	rm -rf "$work"
	if [ -n "$source_id" ]; then docker rm -fv "$source_id" >/dev/null 2>&1 || true; fi
	if [ -n "$target_id" ]; then docker rm -fv "$target_id" >/dev/null 2>&1 || true; fi
}
trap cleanup EXIT

if [ -z "${TRADE_KEEL_DB_PASSWORD:-}" ]; then
	echo "TRADE_KEEL_DB_PASSWORD must be set" >&2
	exit 1
fi
if [ -z "${TRADE_KEEL_BACKUP_KEY:-}" ]; then
	TRADE_KEEL_BACKUP_KEY="$(openssl rand -hex 32)"
	export TRADE_KEEL_BACKUP_KEY
	echo "the drill drew an ephemeral backup key in memory; it is not written to disk" >&2
fi
export TRADE_KEEL_DB_PASSWORD

case "$mode" in
unit)
	cd "$repo/services/kline"
	echo "== go build ==" >"$out/build.log"
	go build ./... >>"$out/build.log" 2>&1
	echo "build: exit 0" >>"$out/build.log"
	echo "== gofmt ==" >"$out/gofmt.log"
	gofmt -l . >>"$out/gofmt.log" 2>&1
	test -z "$(gofmt -l .)"
	echo "gofmt: exit 0, the file list above must be empty" >>"$out/gofmt.log"
	echo "== go vet ==" >"$out/vet.log"
	go vet ./... >>"$out/vet.log" 2>&1
	echo "vet: exit 0" >>"$out/vet.log"
	echo "== go test ==" >"$out/unit-tests.log"
	go test ./... -count=1 >>"$out/unit-tests.log" 2>&1
	echo "test: exit 0" >>"$out/unit-tests.log"
	echo "unit evidence written to $out"
	;;
pg)
	image="${PG_IMAGE:-postgres:18}"
	target_image="${TARGET_IMAGE:-$image}"
	label="${LABEL:-pg}"
	case "$label" in *[!a-z0-9_]*|?????????????????*) echo 'invalid LABEL' >&2; exit 2;; esac
	source_container="tk23-${label}-$(basename "$work")-src"
	target_container="tk23-${label}-$(basename "$work")-dst"
	source_database="tk_test_issue23_${label}_source"
	target_database="tk_test_issue23_${label}_restore_target"
	user="kline"

	source_id="$(POSTGRES_PASSWORD="$TRADE_KEEL_DB_PASSWORD" docker run -d --name "$source_container" \
		-e POSTGRES_USER="$user" \
		-e POSTGRES_PASSWORD \
		-e POSTGRES_DB=postgres \
		-p 127.0.0.1::5432 \
		"$image")"
	target_id="$(POSTGRES_PASSWORD="$TRADE_KEEL_DB_PASSWORD" docker run -d --name "$target_container" \
		-e POSTGRES_USER="$user" \
		-e POSTGRES_PASSWORD \
		-e POSTGRES_DB=postgres \
		-p 127.0.0.1::5432 \
		"$target_image")"

	for container in "$source_container" "$target_container"; do
		ready=0
		for _ in $(seq 1 60); do
			if docker exec "$container" pg_isready -U "$user" -d postgres >/dev/null 2>&1; then
				ready=1
				break
			fi
			sleep 1
		done
		if [ "$ready" -ne 1 ]; then
			echo "the container $container did not become ready" >&2
			exit 1
		fi
	done

	source_port="$(docker port "$source_container" 5432/tcp | sed -n 's/^127.0.0.1://p' | head -1)"
	target_port="$(docker port "$target_container" 5432/tcp | sed -n 's/^127.0.0.1://p' | head -1)"
	{
		echo "label: $label"
		echo "source image: $image"
		echo "source image digest: $(docker image inspect --format '{{index .RepoDigests 0}}' "$image")"
		echo "target image: $target_image"
		echo "target image digest: $(docker image inspect --format '{{index .RepoDigests 0}}' "$target_image")"
		echo "source server: $(docker exec "$source_container" postgres --version)"
		echo "target server: $(docker exec "$target_container" postgres --version)"
		echo "source endpoint: <redacted>:$source_port"
		echo "target endpoint: <redacted>:$target_port"
		echo "source database: $source_database"
		echo "target database: $target_database"
		echo "host: $(uname -srm)"
		echo "go: $(go version)"
		echo "docker engine: $(docker version --format '{{.Server.Version}}')"
	} >"$out/${label}-environment.txt"

	write_config() {
		config_path="$1"
		config_port="$2"
		config_database="$3"
		{
			echo "{"
			echo "  \"version\": 1,"
			echo "  \"service\": {\"name\": \"kline\", \"environment\": \"dev\"},"
			echo "  \"logging\": {\"level\": \"info\", \"format\": \"text\"},"
			echo "  \"shutdown_timeout_seconds\": 2,"
			echo "  \"database\": {\"host\": \"127.0.0.1\", \"port\": $config_port, \"dbname\": \"$config_database\", \"user\": \"$user\", \"sslmode\": \"disable\"}"
			echo "}"
		} >"$config_path"
	}
	write_config "$work/source.json" "$source_port" "$source_database"
	write_config "$work/target.json" "$target_port" "$target_database"
	for side in source target; do
		sed -E 's/"host": "[^" ]+", "port": [0-9]+, "dbname": "[^" ]+"/"host": "<redacted>", "port": "<redacted>", "dbname": "<redacted>"/' \
			"$work/$side.json" >"$out/${label}-${side}-config.json"
	done
	diff -u "$out/${label}-source-config.json" "$out/${label}-target-config.json" >"$out/${label}-config.diff"

	docker exec "$source_container" psql -U "$user" -d postgres -tAc "CREATE DATABASE $source_database" >/dev/null
	docker exec "$target_container" psql -U "$user" -d postgres -tAc "CREATE DATABASE $target_database" >/dev/null

	cd "$repo/services/kline"
	go build -o "$work/kline" ./cmd/kline
	go build -o "$work/kline-drill" ./cmd/kline-drill
	"$work/kline" migrate up --config "$work/source.json" >"$out/${label}-migrate-up.log" 2>&1
	"$work/kline-drill" seed-sample --config "$work/source.json" --candles 24 >"$out/${label}-seed.json" 2>"$out/${label}-seed.log"
	"$work/kline-drill" snapshot --config "$work/source.json" >"$out/${label}-source-before.json" 2>"$out/${label}-snapshot-before.log"

	set +e
	"$work/kline-drill" drill --source-config "$work/source.json" --target-config "$work/target.json" --artifact-dir "$work/artifacts" --key-label "k1-drill-${label}" --report "$out/${label}-report.json" --pg-dump docker --pg-dump-arg=exec --pg-dump-arg=-i --pg-dump-arg="$source_container" --pg-dump-arg=pg_dump --pg-dump-connect=socket --pg-restore docker --pg-restore-arg=exec --pg-restore-arg=-i --pg-restore-arg="$target_container" --pg-restore-arg=pg_restore --pg-restore-connect=socket >"$out/${label}-drill.json" 2>"$out/${label}-drill.log"
	drill_status=$?
	set -e
	echo "drill exit status: $drill_status" >>"$out/${label}-drill.log"

	"$work/kline-drill" snapshot --config "$work/source.json" >"$out/${label}-source-after.json" 2>"$out/${label}-snapshot-after.log"
	set +e
	# database_bytes is a volatile size metric (autovacuum and statistics move
	# it without touching any row), so the before/after equality check covers
	# every reconciliation field except that one. Both raw snapshots are kept.
	grep -v '"database_bytes"' "$out/${label}-source-before.json" >"$work/source-before.semantic.json"
	grep -v '"database_bytes"' "$out/${label}-source-after.json" >"$work/source-after.semantic.json"
	diff -u "$work/source-before.semantic.json" "$work/source-after.semantic.json" >"$out/${label}-source-unchanged.diff" 2>&1
	source_diff_status=$?
	"$work/kline-drill" snapshot --config "$work/target.json" >"$out/${label}-target-after.json" 2>"$out/${label}-snapshot-target.log"
	target_snapshot_status=$?
	"$work/kline-drill" reconcile --source-config "$work/source.json" --target-config "$work/target.json" >"$out/${label}-reconciliation.json" 2>"$out/${label}-reconciliation.log"
	reconcile_status=$?
	set -e
	echo "source before/after snapshot diff: $source_diff_status (0 means identical)" >>"$out/${label}-drill.log"
	echo "reconcile exit status: $reconcile_status" >>"$out/${label}-drill.log"

	cp "$work/artifacts/manifest.json" "$out/${label}-manifest.json"
	cat "$work/artifacts/"*.sha256 >"$out/${label}-artifact.sha256"

	set +e
	TRADE_KEEL_DRILL_IT_SOURCE_HOST=127.0.0.1 TRADE_KEEL_DRILL_IT_SOURCE_PORT="$source_port" TRADE_KEEL_DRILL_IT_TARGET_HOST=127.0.0.1 TRADE_KEEL_DRILL_IT_TARGET_PORT="$target_port" TRADE_KEEL_DRILL_IT_SOURCE_CONTAINER="$source_container" TRADE_KEEL_DRILL_IT_TARGET_CONTAINER="$target_container" TRADE_KEEL_IT_PG_USER="$user" TRADE_KEEL_IT_PG_ADMIN_DB=postgres TRADE_KEEL_IT_RUN_ID="$label" go test -tags=drill_integration ./internal/drilltest/ -v -count=1 >"$out/${label}-integration.log" 2>&1
	integration_status=$?
	set -e

	set +e
	set --
	for evidence in "$out/${label}-"*; do
		case "$evidence" in *-redaction-scan.log) continue;; esac
		set -- "$@" --path "$evidence"
	done
	"$work/kline-drill" scan "$@" --secret-env TRADE_KEEL_DB_PASSWORD >"$out/${label}-redaction-scan.log" 2>&1
	scan_status=$?
	"$work/kline-drill" scan "$@" --secret-env TRADE_KEEL_BACKUP_KEY >>"$out/${label}-redaction-scan.log" 2>&1
	key_scan_status=$?
	set -e

	if [ "$drill_status" -ne 0 ] || [ "$source_diff_status" -ne 0 ] || [ "$target_snapshot_status" -ne 0 ] || [ "$reconcile_status" -ne 0 ] || [ "$integration_status" -ne 0 ] || [ "$scan_status" -ne 0 ] || [ "$key_scan_status" -ne 0 ]; then
		echo "evidence run FAILED: drill=$drill_status source_diff=$source_diff_status reconcile=$reconcile_status integration=$integration_status scan=$scan_status key_scan=$key_scan_status" >&2
		exit 1
	fi
	echo "postgres evidence written to $out for $label"
	;;
*)
	echo "usage: $0 unit|pg" >&2
	exit 1
	;;
esac
