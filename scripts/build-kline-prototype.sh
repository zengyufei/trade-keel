#!/usr/bin/env bash
# Build the M0 kline-bootstrap prototype for the two supported targets.
#
# Usage: ./scripts/build-kline-prototype.sh
# Output: dist/kline-prototype-{darwin-arm64,linux-amd64} and .sha256 files.
set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
proto="$root/prototypes/kline-bootstrap"
dist="$root/dist"

if [[ ! -f "$proto/go.mod" ]]; then
	echo "build-kline-prototype: $proto/go.mod not found" >&2
	exit 1
fi

version="$(git -C "$root" rev-parse --short=8 HEAD 2>/dev/null || true)"
if [[ -z "$version" ]]; then
	version="nogit"
fi

mkdir -p "$dist"
cd "$proto"

build() {
	local goos="$1" goarch="$2" name="kline-prototype-$1-$2"
	echo "building $name (version=$version)"
	CGO_ENABLED=0 GOOS="$goos" GOARCH="$goarch" \
		go build -trimpath -ldflags "-s -w -X main.version=$version" \
		-o "$dist/$name" ./cmd/kline-prototype
	if command -v sha256sum >/dev/null 2>&1; then
		(cd "$dist" && sha256sum "$name" >"$name.sha256")
	else
		(cd "$dist" && shasum -a 256 "$name" >"$name.sha256")
	fi
	echo "  $(cat "$dist/$name.sha256")"
}

build darwin arm64
build linux amd64

echo "artifacts:"
ls -l "$dist"/kline-prototype-* | while read -r line; do echo "  $line"; done
