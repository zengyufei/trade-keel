# Issue #139 — Remove unused OKX heartbeat field

## Decision and scope

Implemented the adjudicated option 2: remove `okx.WSConfig.HeartbeatInterval`. The heartbeat cadence remains owned by `realtime.Options.Heartbeat`; configuration validation and the realtime session behavior are unchanged.

Changed files:

- `services/kline/internal/okx/ws.go`
- `services/kline/internal/okx/ws_test.go`
- `services/kline/internal/cli/realtime.go`
- `services/kline/internal/cli/realtime_test.go`
- `output/issue-139/README.md`

## Regression coverage

- `TestWSConfigCarriesNoHeartbeatField` pins the `WSConfig` API surface and fails if an extra field is added.
- CLI tests verify realtime client creation at the configured heartbeat bounds, disabled realtime behavior, and fail-closed proxy secret handling.
- The separate `realtime.Options.Heartbeat` wiring remains unchanged in `executeRealtimeRun`.

## Verification

Commands run from `services/kline/`:

| Command | Result |
| --- | --- |
| `go vet ./...` | PASS (exit 0) |
| `go test ./...` | PASS (all packages) |

The initial pre-change regression run `go test ./internal/okx/ -run TestWSConfigCarriesNoHeartbeatField -v` failed as expected because `WSConfig` still exposed the field.

## Search evidence

`grep -rn "HeartbeatInterval" services/kline/` finds only `realtime.DefaultHeartbeatInterval` and its defaulting use in `internal/realtime/session.go`, plus the test name/message that guards the WSConfig surface. There are no `okx.WSConfig.HeartbeatInterval` references. `realtime.DefaultHeartbeatInterval` is intentionally retained.

Configuration `okx.realtime.heartbeat_seconds` and the range 1–30 remain untouched. No subscription/stream behavior, frozen contracts, architecture docs, or desktop files were modified.

## Diff check

`git diff --check 7e98a1221485b1e8026f645738fee3beee8048bd` passed (exit 0) after staging all deliverables.
