#!/bin/sh
set -eu
repo=$(cd "$(dirname "$0")/../.." && pwd)
cd "$repo/services/kline"
go build -o "$repo/output/issue-13/kline-darwin-arm64" ./cmd/kline
GOOS=linux GOARCH=amd64 CGO_ENABLED=0 go build -o "$repo/output/issue-13/kline-linux-amd64" ./cmd/kline
cd "$repo"
shasum -a 256 output/issue-13/kline-darwin-arm64 output/issue-13/kline-linux-amd64 > output/issue-13/sha256.txt
