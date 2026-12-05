#!/usr/bin/env bash
# Scan evidence for the proxy auth canary. The canary value is passed through
# the environment so the command line itself never contains it.
#
# Usage: CANARY=<value> ./scan-canary.sh [path ...]
set -euo pipefail

canary="${CANARY:-proxy_auth_canary}"
if [[ $# -eq 0 ]]; then
	set -- "$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)/output/issue-10"
fi

hits=0
for path in "$@"; do
	[[ -e "$path" ]] || continue
	found="$(grep -rIl --exclude-dir=.git -- "$canary" "$path" 2>/dev/null || true)"
	if [[ -n "$found" ]]; then
		while IFS= read -r file; do
			n="$(grep -c -- "$canary" "$file" || true)"
			echo "hit $file count=$n"
			hits=$((hits + n))
		done <<<"$found"
	fi
done

echo "canary_hits=$hits"
if [[ "$hits" -ne 0 ]]; then
	exit 1
fi
