# Issue #17 evidence — OKX history collection, normalization and idempotent upsert

All evidence in this directory was produced by the scripts next to it.
The database secret only ever came from `TRADE_KEEL_DB_PASSWORD`; the proxy
secret only ever comes from `TRADE_KEEL_OKX_PROXY_PASSWORD`. Every file here
was scanned for both, for the home directory and for temporary paths before
the run finished.

| Item | Value |
| :--- | :--- |
| Branch | `zengyufei/tk17-okx` |
| Head sha | `git rev-parse HEAD` (implementation and gates were verified on this branch) |
| Base | `origin/main` = `ec6b3a9c1fa3764cea9853a326222e2bc306efca` (PR #125, `1d` to OKX `1Dutc`) |
| Host | Darwin 27.0.0 arm64 (macOS Apple Silicon) |
| Go | go version go1.27.4 darwin/arm64 |
| Docker engine | 29.8.2 |
| PostgreSQL 18 | image `postgres:18`, digest `sha256:64c8b0d31e4ab6ea665e8426ea406a94bf52de3c05b3a4a8bf713704eefa9328`, server `PostgreSQL 18.7 (Debian 18.7-1.pgdg13+5)` |
| PostgreSQL 19 | image `postgres:19`, digest `sha256:4ea94de574c17f0372722806c949757050fbb1cd7648410fe45d6bba275cc00e`, server `PostgreSQL 19.0 (Debian 19.0-2.pgdg13+1)` |

## Commands actually run

```sh
# hermetic gate: gofmt, go vet, go test ./...
TRADE_KEEL_DB_PASSWORD=*** ./output/issue-17/run-evidence.sh unit

# PostgreSQL 18 and 19, each in its own isolated container on a dynamic port
TRADE_KEEL_DB_PASSWORD=*** PG_IMAGE=postgres:18 LABEL=pg18 ./output/issue-17/run-evidence.sh pg
TRADE_KEEL_DB_PASSWORD=*** PG_IMAGE=postgres:19 LABEL=pg19 ./output/issue-17/run-evidence.sh pg

# the quote_volume adjudication, on its own container and its own dynamic port
TRADE_KEEL_DB_PASSWORD=*** PG_IMAGE=postgres:18 LABEL=quote-volume \
  ./output/issue-17/run-quote-volume-evidence.sh

# command line surface and the real OKX endpoint
TRADE_KEEL_DB_PASSWORD=*** PG_HOST=... PG_PORT=... PG_DATABASE=... PG_CONTAINER=... \
OKX_PROXY_HOST=... OKX_PROXY_PORT=... ./output/issue-17/run-cli-evidence.sh
```

## Gate results

| Gate | Result | Evidence |
| :--- | :--- | :--- |
| `gofmt -l .` | PASS — no output | `gofmt.log` |
| `go vet ./...` | PASS — no output | `vet.log` |
| `go test ./...` (no network, no PostgreSQL) | PASS — 6 packages | `unit-tests.log` |
| PostgreSQL 18.7 integration | PASS | `pg18-integration.log` |
| PostgreSQL 19.0 integration | PASS | `pg19-integration.log` |
| `quote_volume` adjudication, PostgreSQL 18.7 | PASS | `quote-volume-evidence.log` |
| `validate` / `health` / `migrate up` / `run` / graceful stop | PASS — exit 0 | `cli-evidence.log` |
| Unreachable proxy fails closed | PASS — exit 1, one line, no direct connection | `cli-evidence.log` |
| Spot check against the OKX public page | PASS — exact match | `cli-evidence.log` |

## The `1d` stop condition and its ruling

The first live probe found that OKX `bar=1D` does not open at 00:00 UTC.
Every sample opened at 16:00 UTC (00:00 UTC+8), i.e. `ts % 86400000 ==
57600000`; the same endpoint returned epoch-aligned rows for `5m`, `1H` and
`4H`. No re-bucketing or shifting was applied and the result was reported for
an ArchBot ruling.

The ruling kept the contract unchanged: the contract bar `1d` maps to OKX
`1Dutc`, never `1D`. A second live probe of `1Dutc` on all four instruments
returned `code=0` and `ts % 86400000 == 0` on every row (for example
`1796515200000`, `2026-12-06T00:00:00Z`). The ruling is implemented in
`services/kline/internal/okx/bar.go`: `GuardBarParam` explicitly refuses a
request carrying `1D`, and every response row is still checked by the
normalizer against `epoch_ms % duration_ms == 0`. A forged 16:00-UTC daily
row is therefore rejected by the validation layer, not merely avoided at the
request layer. There is no fallback from `1Dutc` to `1D` and no aggregation;
an instrument whose `1Dutc` is unavailable or unaligned fails that
combination as unsupported.

The two probes, their raw rows, the per-row modulo results and the four
instrument lines are in `okx-1d-alignment-probe.txt`. The negative `1D`
sample is retained there as a test fixture. Unit tests cover aligned `1Dutc`
and misaligned `1D`-style rows for all four instruments in
`collect/collect_test.go` and `okx/normalize_test.go`.

## The `quote_volume` adjudication

The review of this pull request found the implementation stricter than the
frozen contract. `docs/architecture/k1-postgres-schema.md` states that
`quote_volume` is a decimal string that must be stored when the exchange
provides it and may be `null` when it does not, but the normalizer rejected
the whole row as soon as the field was missing. That dropped a K line that
was otherwise valid and would have shown up as a gap in the coverage
statistics of #19.

The adjudication keeps that contract and settles the two remaining cases:

| Case | Rule | Result |
| :--- | :--- | :--- |
| `quote_volume` missing (the field is absent, a JSON null or an empty string) | the row is kept | the candle is written and `quote_volume` reads back as `NULL` |
| `quote_volume` present but invalid (not a number, negative, unparseable) | the whole row is rejected | nothing is written for that `candle_key`; the record never appears in the database |
| `trade_count` | always absent | the column is always `NULL`; K1 never invents a value and never stores `0` |

Nothing else in the contract changed. Every other field keeps its
normalization and validation rule, the row width rule still refuses a
malformed row, the REST contract is untouched and the database schema
already allowed a `NULL` quote volume (`candle_quote_volume_decimal_check`),
so no migration was needed.

The implementation stays in the existing normalize and insert path:
`okx.quoteVolumeValue` reads the slot and returns no value for a missing
one, `okx.Candle.QuoteVolume` became a `*string`, `collect.write` passes
that value straight into `store.UpsertCandle`, which writes `NULL` for a
missing quote volume, and `collect.sameCandle` treats two missing quote
volumes as the same content. The decoder reads a JSON `null` as an empty
string, so a `null` and an empty value are the same case in the validator; a
row that does not carry the field at all is padded with an empty quote
volume, and only when its last field is the confirm flag — the confirm flag
is required, so a short row without it is still a malformed row.

`quote-volume-evidence.log` holds the database-backed proof on PostgreSQL
18.7: the row without a quote volume is stored and reads back with
`quote_volume IS NULL` and `trade_count IS NULL`, and the row with the
invalid quote volume `-1` is rejected as a whole, so
`SELECT count(*)` for its `candle_key` is `0`. The image digest, the dynamic
port and the server version are in `quote-volume-environment.txt`. The same
scenario also runs in `pg18-integration.log` and `pg19-integration.log`.

## Configuration contract (#124 classes 15–22)

`okx` is optional; when present all five fields are required. `proxy.okx` is
optional. Unknown keys are rejected with a single line
`config error: <file>:<line>:<col>: <field path>: <reason>` and exit code 2.
Proxy credentials never appear in output; failures name only the link
category. The proxy password is read only from `TRADE_KEEL_OKX_PROXY_PASSWORD`:
present and non-empty when `username` is set, and unset when there is no
`username`.

| Class | Fixture(s) in `services/kline/testdata/bad/` |
| :--- | :--- |
| 15 — `okx` present but incomplete | `okx-missing-field.json` |
| 16 — `rest_base_url` | `okx-rest-base-url-http.json`, `okx-rest-base-url-trailing-slash.json`, `okx-rest-base-url-empty.json` |
| 17 — timeout / rate range | `okx-timeout-zero.json`, `okx-timeout-121.json`, `okx-rps-zero.json`, `okx-rps-eleven.json` |
| 18 — proxy fields / port range | `proxy-missing-type.json`, `proxy-missing-host.json`, `proxy-missing-port.json`, `proxy-port-zero.json`, `proxy-port-65536.json` |
| 19 — proxy type enum | `proxy-type-invalid.json` |
| 20 — unknown keys | `okx-unknown-key.json`, `proxy-unknown-key.json` |
| 21 — `inst_ids` | `okx-inst-ids-empty.json`, `okx-inst-ids-unknown.json`, `okx-inst-ids-duplicate.json` |
| 22 — `bars` | `okx-bars-empty.json`, `okx-bars-unknown.json`, `okx-bars-duplicate.json` |

`TestBadConfigMatrixOKXAndProxy` asserts the field path, line, column and a
non-empty reason for every fixture. `TestProxySecretPairing` covers the
missing-secret and unexpected-secret cases, and
`TestValidConfigAndNoSecretDisclosure` asserts that no credential leaks.

## Collection, normalization and upsert

The initial sync fetches `GET {rest_base_url}/api/v5/market/history-candles`
with `limit=100` and `after=<oldest ts>`. It issues at most three requests per
combination: OKX returns the forming candle first, so two full pages carry
199 closed candles and the third page completes 200 (or confirms an empty
tail). Only closed candles enter the initial window; 200 is the initial
window only and does not include later poll revisions. Polls read the two
newest rows, so a provisional candle is stored and later overwritten by a
higher-revision closed one; a closed row never regresses to provisional.
The `requests_per_second` value is one global quota shared by every
instrument/bar combination, not a per-combination rate.

The direct path retries up to four attempts (the first call plus three
exponential backoffs of 1 s, 2 s and 4 s). A configured proxy is fail-closed:
connection, authentication and interruption errors are reported by category
only, are not retried against the proxy and never fall back to a direct
connection. HTTP, HTTPS and SOCKS5 each have a minimal test proxy; the tests
assert that the direct target received zero requests on failure.

Normalization keeps decimals as strings and never parses them as floats: it
validates syntax only (optional sign, no exponent, no NaN/Inf), requires
`low <= open,close <= high` and `volume >= 0`, treats a missing
`quote_volume` as a `NULL` value and rejects an invalid one, maps `confirm`
1/0 to `closed`/`provisional`, rejects any other value, sets `trade_count` to
NULL and derives `close_time` for validation without storing it. Any invalid
row produces one single-line redacted warning, increments the rejected count
and is skipped; no partial row is written.

Upsert reuses `store.ReadCandle` and `store.UpsertCandle`. A new row starts at
revision 1; an identical row is a no-op that leaves `updated_at` unchanged;
a changed row gets the stored revision plus 1; a closed-to-provisional
change is skipped and warned. The revision is computed before the upsert and
`applied=false` counts as a no-op, not a failure.

## PostgreSQL integration

Both integration runs used a fresh isolated `tk_test_` database, `migrate up`
to the embedded head, then `SyncOnce` twice with a fake OKX endpoint. The
first run covered eight combinations (two instruments times `5m`, `1h`,
`4h`, `1d`) and the second proved idempotency:

| Phase | Result |
| :--- | :--- |
| First sync | `combinations=8 collected=1600 written=1600 noop=0 skipped=0 rejected=0` |
| Second sync | `combinations=8 collected=1600 written=0 noop=1600 skipped=0 rejected=0` |
| Row fingerprint | identical before and after the second sync (includes `updated_at`) |
| Third sync, one modified closed candle | `written=1`, revision `1` → `2`, `updated_at` advanced |
| Poll, closed candle reported as provisional | `written=1 noop=98 skipped=1`, warning `closed candle must not regress to provisional`, stored state stayed `closed` |
| Poll, forming candle | stored as `provisional` at revision 1 |
| All stored rows | `trade_count` NULL and `quote_volume` a decimal or NULL (the fake source provides one for every row, so none is NULL here) |

`pg18-integration.log` and `pg19-integration.log` contain the unedited test
output; the image digests, dynamic ports and server versions are in the
corresponding `-environment.txt` files. The collector verifies the migration
head read-only before it connects to OKX and never migrates automatically.

## Command line and the real endpoint

`cli-evidence.log` records the executable surface against a local database.
`validate` accepts the proxy configuration and prints one redacted line;
`health` still reports `okx: not_connected` and `postgres: not_connected`
without connecting; `migrate up` applies version 1; `run` with `okx`
configured requires a `database` section (exit 2); a missing
`TRADE_KEEL_DB_PASSWORD` or a schema behind head exits 1 without touching
the schema. The successful `run` collected 200 closed candles plus one
forming candle for BTC-USDT `5m` through the configured proxy, then exited 0
within `shutdown_timeout_seconds` on SIGTERM. The unreachable-proxy run
exited 1 with the single line `collect BTC-USDT 5m: okx proxy_unreachable`
and left the row count unchanged.

The manual spot check matched the OKX public page exactly for
`2026-12-06T18:55:00Z` on BTC-USDT `5m`: open `45992.6`, high `46103.8`, low
`45992.6`, close `46066.8`, volume `189.03994475`, quote volume
`8708064.269742261`.

## Not verified

- Linux and Windows builds and their proxy behaviour.
- PostgreSQL `sslmode=verify-ca` and `verify-full`; the integration runs used
  the test container's snakeoil certificate.
- Third-party proxy products; only the in-repo minimal HTTP, HTTPS and
  SOCKS5 test proxies and the workstation's outbound proxy were exercised.
- A direct outbound route from this workstation: it was unavailable, so the
  live OKX and CLI runs used `proxy.okx`. Fail-closed behaviour was still
  verified with an unreachable proxy.
