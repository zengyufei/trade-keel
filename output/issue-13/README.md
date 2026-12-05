# K1 #13 evidence (redacted)

## Environment
macOS Apple Silicon: Darwin 27.0.0 arm64
Go: go version go1.27.4 darwin/arm64
Linux x86_64: cross-compiled; container smoke below; physical run not verified

## Build
services/kline: go build ./... and go test ./... passed
linux build: GOOS=linux GOARCH=amd64 CGO_ENABLED=0

## macOS Apple Silicon measured (relative --config path)
binary/kline-darwin-arm64 config/services/kline/testdata/valid.json
$ ./kline validate --config services/kline/testdata/valid.json
ok config=services/kline/testdata/valid.json
$ ./kline health --config services/kline/testdata/valid.json
process_ready: ready
config_valid: valid
postgres: unconfigured
okx: unconfigured
$ ./kline run --config services/kline/testdata/valid.json (SIGINT after ready)
run exit=0

## Bad config matrix (binary exits, stderr lines redacted to field paths)
empty.json: exit=2 config error: services/kline/testdata/bad/empty.json:1:1: $: configuration is empty
invalid-enum.json: exit=2 config error: services/kline/testdata/bad/invalid-enum.json:1:40: service.environment: must be dev, staging, or prod
missing-field.json: exit=2 config error: services/kline/testdata/bad/missing-field.json:1:1: service.environment: must be dev, staging, or prod
syntax-error.json: exit=2 config error: services/kline/testdata/bad/syntax-error.json:3:3: service: invalid JSON
timeout-301.json: exit=2 config error: services/kline/testdata/bad/timeout-301.json:1:104: shutdown_timeout_seconds: must be between 1 and 300
timeout-zero.json: exit=2 config error: services/kline/testdata/bad/timeout-zero.json:1:104: shutdown_timeout_seconds: must be between 1 and 300
top-level-array.json: exit=2 config error: services/kline/testdata/bad/top-level-array.json:1:3: $: invalid type
type-error.json: exit=2 config error: services/kline/testdata/bad/type-error.json:1:137: version: invalid type
unknown-key.json: exit=2 config error: services/kline/testdata/bad/unknown-key.json:1:161: credential: unknown field
missing-file: exit=2 config error: services/kline/testdata/bad/no-such-file.json:1:1: $: unable to read configuration
directory-path: exit=2 config error: services/kline/testdata/bad:1:1: $: unable to read configuration
## Linux x86_64 build + container smoke
docker build -f output/issue-13/Dockerfile.smoke -t kline-k1-smoke .
$ docker run --rm kline-k1-smoke validate --config /etc/kline/valid.json
ok config=/etc/kline/valid.json
$ docker run --rm kline-k1-smoke health --config /etc/kline/valid.json
process_ready: ready
config_valid: valid
postgres: unconfigured
okx: unconfigured
physical Linux x86_64 run: not verified

## Redaction assertions
go test ./... asserts validation errors and all three commands never echo synthetic credential values.
evidence uses relative config paths; no home directory, username, token, or absolute sensitive paths.
