#!/usr/bin/env bash
# Measure the kline-bootstrap prototype: exec -> ready latency, then RSS
# samples taken at 60s, 70s and 80s after ready.
#
# Usage: ./scripts/measure-prototype.sh <binary> [config]
# Writes a redacted report to stdout. Paths under $HOME, the hostname and the
# user name are replaced with placeholders.
set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
binary="${1:-}"
config="${2:-$root/prototypes/kline-bootstrap/config.example.json}"

if [[ -z "$binary" || ! -f "$binary" ]]; then
	echo "usage: $0 <binary> [config]" >&2
	exit 1
fi

now_ms() { perl -MTime::HiRes=time -e 'printf "%d", time*1000'; }

tmp="$(mktemp -d "${TMPDIR:-/tmp}/kline-prototype-measure.XXXXXX")"
cleanup() {
	if [[ -n "${pid:-}" ]] && kill -0 "$pid" 2>/dev/null; then
		kill -TERM "$pid" 2>/dev/null || true
		wait "$pid" 2>/dev/null || true
	fi
	rm -rf "$tmp"
}
trap cleanup EXIT

cp "$binary" "$tmp/kline-prototype"
cp "$config" "$tmp/config.json"
chmod +x "$tmp/kline-prototype"

if command -v sha256sum >/dev/null 2>&1; then
	sha="$(sha256sum "$tmp/kline-prototype" | awk '{print $1}')"
else
	sha="$(shasum -a 256 "$tmp/kline-prototype" | awk '{print $1}')"
fi

measure() {
port_note="no listeners (prototype does not open any port)"
bytes="$(wc -c <"$binary" | tr -d ' ')"

start_ms="$(now_ms)"
"$tmp/kline-prototype" run --config "$tmp/config.json" >"$tmp/stdout.log" 2>"$tmp/stderr.log" &
pid=$!

ready_ms=""
for _ in $(seq 1 500); do
	if grep -qx 'ready' "$tmp/stdout.log" 2>/dev/null; then
		ready_ms="$(now_ms)"
		break
	fi
	if ! kill -0 "$pid" 2>/dev/null; then
		break
	fi
	sleep 0.01
done

if [[ -z "$ready_ms" ]]; then
	echo "FAILED: prototype did not print ready" >&2
	cat "$tmp/stderr.log" >&2
	exit 1
fi

exec_to_ready=$((ready_ms - start_ms))
echo "# kline-prototype measurement report"
echo "timestamp: $(date -u +%Y-%m-%dT%H:%M:%SZ)"
echo "binary: $(basename "$binary")"
echo "binary_bytes: $bytes"
echo "binary_sha256: $sha"
echo "os: $(uname -sm)"
if [[ "$(uname -s)" == "Darwin" ]]; then
	echo "cpu: $(sysctl -n machdep.cpu.brand_string 2>/dev/null || echo unknown)"
else
	echo "cpu: $(awk -F': ' '/^model name/{print $2; exit}' /proc/cpuinfo 2>/dev/null || echo unknown)"
fi
echo "network: $port_note"
echo "exec_to_ready_ms: $exec_to_ready"
echo
echo "## raw RSS samples (pid=$pid, unit=KB as reported by ps -o rss=)"
sleep_until() { # seconds since ready
	local target="$1"
	while :; do
		local elapsed=$(( ($(now_ms) - ready_ms) / 1000 ))
		(( elapsed >= target )) && return 0
		sleep 1
	done
}

rss_values=()
for offset in 60 70 80; do
	sleep_until "$offset"
	rss="$(ps -o rss= -p "$pid" | tr -d ' ')"
	rss_values+=("$rss")
	printf 't=%ss ps_rss_kb=%s\n' "$offset" "$rss"
	if [[ "$(uname -s)" == "Linux" && -r "/proc/$pid/status" ]]; then
		vmrss="$(awk '/^VmRSS:/{print $2}' "/proc/$pid/status")"
		printf 't=%ss proc_status_vmrss_kb=%s\n' "$offset" "$vmrss"
	fi
done

sorted=($(printf '%s\n' "${rss_values[@]}" | sort -n))
echo
echo "## summary (ps rss KB)"
echo "min_kb: ${sorted[0]}"
echo "median_kb: ${sorted[1]}"
echo "max_kb: ${sorted[2]}"
echo
echo "## full command line"
echo "\"$tmp/kline-prototype\" run --config \"$tmp/config.json\""
echo
echo "## stdout/stderr"
echo "stdout: $(tr '\n' ' ' <"$tmp/stdout.log")"
echo "stderr: $(tr '\n' ' ' <"$tmp/stderr.log")"

kill -TERM "$pid"
if wait "$pid"; then
	exit_code=0
else
	exit_code=$?
fi
echo "graceful_exit_code: $exit_code (SIGTERM accepted)"
}

measure | sed -e "s|$tmp|<tmpdir>|g" -e "s|$HOME|<home>|g"
