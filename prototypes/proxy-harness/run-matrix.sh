#!/usr/bin/env bash
# Build harness + probe, run the full matrix, then scan the evidence for the
# proxy auth canary. Desktop cells stay "pending" until #8 lands.
set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
repo="$(cd "$here/../.." && pwd)"
bin_dir="${BIN_DIR:-$here/.bin}"
out="${OUT_DIR:-$repo/output/issue-10}"
mkdir -p "$bin_dir" "$out"

(cd "$here" && go build -o "$bin_dir/harness" ./cmd/harness && go build -o "$bin_dir/matrix" ./cmd/matrix)
(cd "$here/../proxy-probe" && go build -o "$bin_dir/probe" ./cmd/probe)

HARNESS_BIN="$bin_dir/harness" PROBE_BIN="$bin_dir/probe" OUT_DIR="$out" \
	"$bin_dir/matrix"

CANARY="$(cat "$out/raw/.canary")" "$here/scan-canary.sh" "$out"
