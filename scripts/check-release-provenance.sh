#!/usr/bin/env bash
# Check that a release tag points at the same commit embedded in the artifacts.
#
# Usage: ./scripts/check-release-provenance.sh <tag> <binary> [<binary>...]
# Fails if any artifact's vcs.revision != tag commit, or vcs.modified != false.
set -euo pipefail

if [[ $# -lt 2 ]]; then
	echo "usage: $0 <tag> <binary> [<binary>...]" >&2
	exit 2
fi

tag="$1"
shift
tag_commit="$(git rev-parse "$tag^{commit}")"
status=0
count=0

for bin in "$@"; do
	count=$((count + 1))
	info="$(go version -m "$bin")"
	revision="$(sed -n 's/^[[:space:]]*build[[:space:]]*vcs\.revision=//p' <<<"$info" | head -1)"
	modified="$(sed -n 's/^[[:space:]]*build[[:space:]]*vcs\.modified=//p' <<<"$info" | head -1)"
	printf '%s\ntag=%s\nrevision=%s\nmodified=%s\n' "$bin" "$tag_commit" "${revision:-<missing>}" "${modified:-<missing>}"
	if [[ "$revision" != "$tag_commit" ]]; then
		echo "FAIL: $bin revision does not match tag $tag" >&2
		status=1
	fi
	if [[ "$modified" != "false" ]]; then
		echo "FAIL: $bin was not built from a clean worktree (vcs.modified=$modified)" >&2
		status=1
	fi
done

if [[ $status -eq 0 ]]; then
	echo "PASS: tag and $count artifact(s) match; all are clean-source builds"
fi
exit "$status"
