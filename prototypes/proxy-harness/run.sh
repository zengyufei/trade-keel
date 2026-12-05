#!/usr/bin/env bash
# Start the #10 proxy test surface for manual poking. Ports come from the
# environment (0 lets the kernel assign); the harness prints one JSON line with
# the actual ports and the test CA path, then stays in the foreground.
set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
bin_dir="${BIN_DIR:-$here/.bin}"
mkdir -p "$bin_dir"

(cd "$here" && go build -o "$bin_dir/harness" ./cmd/harness)

export RUN_ID="${RUN_ID:-manual-$(date +%s)}"
export EP_A_ADDR="${EP_A_ADDR:-127.0.0.1}"
export EP_B_ADDR="${EP_B_ADDR:-127.0.0.2}"
export PROXY_SOURCE_ADDR="${PROXY_SOURCE_ADDR:-127.0.0.3}"
export PROXY_AUTH_USER="${PROXY_AUTH_USER:-proxy_user}"
# The canary is generated per run and only travels through the environment;
# the repository never contains its literal value.
if [[ -z "${PROXY_AUTH_PASS:-}" ]]; then
	PROXY_AUTH_PASS="canary_$(od -An -tx1 -N12 /dev/urandom | tr -d ' \n')"
	export PROXY_AUTH_PASS
fi
export PROXY_FAULT="${PROXY_FAULT:-none}"

if [[ "$(uname -s)" == "Darwin" ]]; then
	for addr in "$EP_B_ADDR" "$PROXY_SOURCE_ADDR"; do
		if ! ifconfig lo0 | grep -q "inet $addr "; then
			echo "warning: $addr is not bound on lo0; run: sudo ifconfig lo0 alias $addr up" >&2
		fi
	done
fi

exec "$bin_dir/harness"
