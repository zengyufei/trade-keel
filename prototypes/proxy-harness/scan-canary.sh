#!/usr/bin/env bash
# Scan evidence for the proxy auth canary. The value is generated per matrix
# run and passed only through the environment (matrix writes it to
# raw/.canary, which is gitignored), so neither the repo nor this command line
# contains it.
#
# Usage: CANARY=<value> ./scan-canary.sh [path ...]
set -euo pipefail

canary="${CANARY:-}"
if [[ -z "$canary" ]]; then
	echo "CANARY is required (read it from output/issue-10/raw/.canary)" >&2
	exit 2
fi
if [[ $# -eq 0 ]]; then
	set -- "$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)/output/issue-10"
fi

hits=0
for path in "$@"; do
	[[ -e "$path" ]] || continue
	# raw/.canary is the seed file for this run, not evidence; skip it.
	found="$(grep -rIl --exclude-dir=.git --exclude=.canary -- "$canary" "$path" 2>/dev/null || true)"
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
