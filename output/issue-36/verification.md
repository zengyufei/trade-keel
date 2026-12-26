# Issue #36 verification (incremental candidate)

## Scope and candidate

- Fixed baseline: `0c39f01b6680db7f9a7efba8ba5bf31747067b40`.
- Previous candidate / parent: `1df1d8f7493e3e6ede21af84e073976032a638e`.
- This increment changes only tests in `services/kline/internal/history/service_test.go`, `services/kline/internal/stream/poller_test.go`, `services/kline/internal/streamclient/recovery_e2e_test.go`, and this evidence file.
- No CLI, external module, shared documentation, migration, credential, public endpoint, or out-of-allowlist production code changed. No dependency added.

## Commands and exit codes

| Command | Exit | Result |
|---|---:|---|
| `cd services/kline && go test ./...` | 0 | All packages passed. |
| `cd services/kline && go test -race ./...` | 1 | Existing race in `internal/cli/TestRunExitsOnSIGTERM` at `cli_test.go:162-169` (shared `bytes.Buffer` accessed by `os/exec` and test). Candidate diff does not include CLI. |
| `python3 scripts/check-kline-contract.py --check-sync` | 0 | Contract schema sync passed. |
| `git diff --check` | 0 | No whitespace errors. |
| `cd services/kline && go test ./internal/history ./internal/stream ./internal/streamclient ./internal/consumer` | 0 | Health/consumer focused packages passed. |

The CLI race provenance check compared SHA-256 of `services/kline/internal/cli/cli_test.go` at fixed baseline, previous candidate, and current worktree; all three are `0ef23af7675ae86f5d8de0cd73156b9e6c5342e54f1eeb7aeff0d3aead7e9c2e`.

## Test coverage evidence

- `internal/history.TestQueryReportsTheDataAgeAndTheHealth`: controlled clock, REST freshness at 9,999ms healthy, 10,000ms delayed, 29,999ms delayed, and 30,000ms stale; no sleeps.
- `internal/stream.TestPollerServiceStatusUsesRESTFreshnessBoundaries`: controlled clock verifies versioned service.status at the same four boundaries; `internal/stream.TestHealthThresholdsMatchTheRestSurface` also asserts WS thresholds equal REST constants.
- `internal/streamclient.TestRestoreDoesNotResumeOnDelayedOrStaleHealth`: versioned REST response with empty gaps and delayed/stale health yields complete coverage but no resubscription.
- `internal/streamclient.TestRestoreDoesNotResumeOnUnavailableHealth`: unavailable with empty gaps blocks resubscription.
- `internal/streamclient.TestRestoreRefusesToResumeWhileTheCoverageHasAGap`: unresolved REST coverage gap blocks resubscription.
- `internal/streamclient.TestRestoreAfterDisconnectHasNoDuplicateAndNoGap`: versioned REST/WS recovery path covers provisional event, duplicate closed event, older revision, and higher revision closed event; after recovery the gap is absent only after REST coverage fill, and store revision is checked.
- Existing `internal/consumer.Test...` contract validation cases include provisional candles and stale health; focused consumer tests passed.

## Not verified / boundaries

- `go test -race ./...` remains failing solely on the pre-existing CLI race documented above; it was not modified because CLI is outside scope.
- No real exchange, external public endpoint, database package, device, or opening gate was exercised or connected.
- This is not a claim that all gates pass. No push, PR, or merge performed.
