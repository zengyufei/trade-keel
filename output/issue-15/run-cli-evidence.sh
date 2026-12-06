#!/bin/sh
# Issue #15 evidence runner for the database-free surface: unit tests, static
# checks, the bad-config matrix (classes 1-14), health states and the migrate
# usage/exit-code contract. No database is contacted.
set -eu

repo=$(cd "$(dirname "$0")/../.." && pwd)
out="$repo/output/issue-15"
log="$out/cli-evidence.log"
mkdir -p "$out"
cd "$repo/services/kline"

: >"$log"

{
	echo "# unit tests and static checks"
	echo "\$ go vet ./..."
	go vet ./...
	echo "vet exit=$?"
	echo "\$ go test ./... -count=1"
	go test ./... -count=1
	echo "test exit=$?"
} >>"$log" 2>&1

work=$(mktemp -d)
binary="$work/kline-darwin-arm64"
go build -o "$binary" ./cmd/kline
shasum -a 256 "$binary" | sed "s|$work/||" >"$out/sha256.txt"

run() {
	echo "\$ kline $*" >>"$log"
	set +e
	"$binary" "$@" >>"$log" 2>&1
	code=$?
	set -e
	echo "exit=$code" >>"$log"
}

{
	echo "# validate and health"
} >>"$log"
run validate --config testdata/valid.json
run health --config testdata/valid.json
run health --config testdata/valid-database.json
run validate --config testdata/valid-database.json

{
	echo "# bad configuration matrix (classes 1-14)"
} >>"$log"
for file in testdata/bad/*.json; do
	run validate --config "$file"
done
run validate --config testdata/bad/no-such-file.json
run validate --config testdata/bad

{
	echo "# migrate usage and exit-code contract (no database contacted)"
} >>"$log"
run migrate
run migrate sideways --config testdata/valid-database.json
run migrate up
run migrate up --config testdata/valid.json
run migrate up --config testdata/bad/database-port-zero.json
run migrate down --config testdata/valid-database.json --to 9
run migrate down --config testdata/valid-database.json --to abc
run migrate up --config testdata/valid-database.json --force

{
	echo "# migrate without a secret and against an unreachable server"
} >>"$log"
set +e
env -u TRADE_KEEL_DB_PASSWORD "$binary" migrate status --config testdata/valid-database.json >>"$log" 2>&1
echo "exit=$?" >>"$log"
set -e
cat >"$work/unreachable-config.json" <<'JSON'
{
  "version": 1,
  "service": {"name": "kline", "environment": "dev"},
  "logging": {"level": "info", "format": "text"},
  "shutdown_timeout_seconds": 2,
  "database": {"host": "127.0.0.1", "port": 1, "dbname": "tk_test_unreachable", "user": "kline", "sslmode": "disable"}
}
JSON
cp "$work/unreachable-config.json" "$out/unreachable-config.json"
run migrate up --config "$work/unreachable-config.json"

if [ -n "${TRADE_KEEL_DB_PASSWORD:-}" ]; then
	if grep -rI -F -q -- "$TRADE_KEEL_DB_PASSWORD" "$out"; then
		echo "database secret leaked into evidence" >&2
		rm -rf "$work"
		exit 1
	fi
fi
rm -rf "$work"
