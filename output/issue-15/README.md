# Issue #15 evidence — K1 PostgreSQL schema v1 and reversible migrations

All evidence in this directory was produced by the two scripts next to it. The
database secret only ever came from `TRADE_KEEL_DB_PASSWORD`; every file here was
scanned for it before the run finished (`grep -rI -F`). Binaries are not
committed: `sha256.txt` records the binary that produced `cli-evidence.log`.

## Commands actually run

```sh
# database-free surface (unit tests, vet, bad-config matrix, health, migrate usage)
TRADE_KEEL_DB_PASSWORD=*** ./output/issue-15/run-cli-evidence.sh

# PostgreSQL 18 and 19, each in its own isolated container on a dynamic port
TRADE_KEEL_DB_PASSWORD=*** PG_IMAGE=postgres:18 LABEL=pg18 ./output/issue-15/run-integration.sh
TRADE_KEEL_DB_PASSWORD=*** PG_IMAGE=postgres:19 LABEL=pg19 ./output/issue-15/run-integration.sh
```

`run-integration.sh` starts `docker run -d -p 127.0.0.1::5432` (dynamic host
port), waits for `pg_isready`, creates only `tk_test_*` databases, runs
`go test ./internal/itest/ -run TestIntegration -v -count=1`, then rebuilds the
binary with a modified Up and a modified Down to prove checksum drift, restores
the embedded SQL, and removes the container.

## Environment

| Item | Value |
| :--- | :--- |
| Host | Darwin 27.0.0 arm64 (macOS Apple Silicon) |
| Go | go version go1.27.4 darwin/arm64 |
| Docker engine | 29.8.2 (OrbStack) |
| PostgreSQL 18 | image `postgres:18`, digest `sha256:64c8b0d31e4ab6ea665e8426ea406a94bf52de3c05b3a4a8bf713704eefa9328`, server `PostgreSQL 18.7 (Debian 18.7-1.pgdg13+5)` |
| PostgreSQL 19 | image `postgres:19`, digest `sha256:4ea94de574c17f0372722806c949757050fbb1cd7648410fe45d6bba275cc00e`, server `PostgreSQL 19.0 (Debian 19.0-2.pgdg13+1)` |
| Linux x86_64 | cross-build only (`GOOS=linux GOARCH=amd64 CGO_ENABLED=0`), sha256 `137390cf9b77b7b6166225f318daacbb03d5115999f2a81c4c82675f02187e6f`; not run on a physical Linux host |

Per-version details: `pg18-environment.txt`, `pg19-environment.txt`.

## Results per scenario (identical on 18 and 19)

| Scenario | Result | Evidence |
| :--- | :--- | :--- |
| empty database `up` | PASS — `applied version 1 (k1_schema_v1)`, four tables present, one `schema_migration` row with the embedded checksums | `pg18-integration.log`, `pg19-integration.log` |
| already-migrated `up` | PASS — exit `0`, `already up to date`, `applied_at` unchanged, still one row | same |
| schema shape | PASS — `candle_key` PK `(exchange, inst_id, bar, open_time)`, `task_key` UNIQUE on the seven columns, `backfill_cursor_key` UNIQUE `(inst_id, bar, task_id)`, no `close_time`, `trade_count` column present, unknown state and non-decimal OHLCV rejected with SQLSTATE `23514` | same |
| candle no-op keeps `updated_at` | PASS — equal revision, lower revision and closed→provisional regression are no-ops with `updated_at` unchanged; a higher revision applies and refreshes it; `trade_count` reads back `NULL`; decimal strings round-trip exactly; duplicate `candle_key` raises `23505` | same |
| `task_key` idempotency | PASS — duplicate submit returns the existing row (`created=false`, one row), retry increments `attempt` on the same row, a different `range_end` creates a second row | same |
| cursor continuation | PASS — cursor advances, an older `open_time` is ignored, a new session after a restart reads the same cursor, duplicate cursor key raises `23505` | same |
| `down` with data, no `--force` | PASS — exit `1`, plan printed with row counts, nothing dropped | same |
| `down --force` | PASS — exit `0`, three tables dropped, `schema_migration` kept, `status` reports `current_version: 0` | same |
| `down` at base | PASS — exit `0`, `already at base` | same |
| `down --to` bounds | PASS — `--to 1` at applied version 1 prints `already at version 1` (exit `0`); `--to 1` at base exits `2`; `--to 9` exits `2` without connecting | same |
| up → down → up | PASS — full cycle including a no-`--force` down on empty tables | same |
| checksum drift (recorded side) | PASS — `status`, `up` and `down` all exit `1` with `checksum drift: ...`, schema untouched | same |
| checksum drift (modified Up/Down) | PASS — binaries rebuilt with an appended comment in `0001_k1_schema_v1.up.sql` and `.down.sql` both fail hard; embedded SQL restored (`git diff --quiet` clean) | `pg18-drift.log`, `pg19-drift.log` |
| failure injection | PASS — see below | same |
| concurrent `up` | PASS — one run prints `applied version 1`, the other `already up to date`, exactly one `schema_migration` row | same |
| advisory lock timeout | PASS — exit `1` after 30 s while another session holds the lock | same |
| `sslmode=require` + SCRAM over a real container endpoint | PASS — see below | same |

### Down refusal (verbatim, PostgreSQL 18)

```
$ kline migrate down --config <test config>
exit=1 stdout="down plan: version 1 (k1_schema_v1)\n  drop table backfill_cursor (rows=1)\n  drop table collect_task (rows=3)\n  drop table candle (rows=1)" stderr="refusing to drop non-empty objects without --force: backfill_cursor, collect_task, candle"
```

### Failure injection (verbatim, PostgreSQL 18)

A conflicting `backfill_cursor` table is created first, so v1 fails on its third
table. The whole migration must roll back:

```
$ kline migrate up --config <test config>
exit=1 stdout="" stderr="apply version 1 (k1_schema_v1): postgres: ERROR: relation \"backfill_cursor\" already exists (SQLSTATE 42P07)"
$ kline migrate status --config <test config>
exit=0 stdout="schema_migration: absent\ncurrent_version: 0\napplied: none\npending: 1 (k1_schema_v1)" stderr=""
```

`candle` and `collect_task` do not exist afterwards, and the pre-existing
`backfill_cursor` still has only its original `blocker` column.

### TLS and SCRAM over a real container endpoint (verbatim, PostgreSQL 18)

The PGDG images do **not** enable SSL by default. The run probes a throwaway
container first and records the default, then starts the run container with the
image's own snakeoil certificate:

```
image default ssl: off (ssl_cert_file=server.crt, ssl_key_file=server.key)
run container ssl: on
run container ssl_cert_file: /etc/ssl/certs/ssl-cert-snakeoil.pem
run container ssl_key_file: /etc/ssl/private/ssl-cert-snakeoil.key
```

`server.crt` / `server.key` do not exist in a fresh cluster, which is why the
container is started with `-c ssl=on -c ssl_cert_file=… -c ssl_key_file=…`
(the `postgres` user is in the `ssl-cert` group and can read the snakeoil key).
With that endpoint in place:

```
$ kline migrate up --config <test config>          # sslmode=require
exit=0 stdout="applied version 1 (k1_schema_v1)" stderr=""
$ kline migrate status --config <test config>       # sslmode=require
exit=0 stdout="schema_migration: present\ncurrent_version: 1\napplied: 1 (k1_schema_v1)\npending: none" stderr=""
tls session: ssl=t version=TLSv1.3 cipher=TLS_AES_256_GCM_SHA384
client is non-loopback; catch-all host auth_method=scram-sha-256; catch-all trust rules=0
wrong secret over TLS rejected: 28P01
```

The negotiated parameters come from `pg_stat_ssl` on the same session, so the
handshake is proven rather than assumed. SCRAM is proven by the catch-all
`pg_hba` rule that applies to a non-loopback client plus the negative control:
a wrong secret over the same TLS endpoint fails with SQLSTATE `28P01`, which a
`trust` rule would have accepted.

### Checksum drift by modifying Up/Down (verbatim, PostgreSQL 18)

```
## binary rebuilt with a modified Up
$ kline migrate status --config <drift config> (binary=kline-drift-up)
schema_migration: present
current_version: 1
applied: 1 (k1_schema_v1)
pending: none
checksum drift: version 1 (k1_schema_v1) checksum_up recorded=6e2421e5... embedded=077ae305...
exit=1
## binary rebuilt with a modified Down
$ kline migrate down --force --config <drift config> (binary=kline-drift-down)
checksum drift: version 1 (k1_schema_v1) checksum_down recorded=600b5a46... embedded=42a5eec4...
exit=1
## restored tree
embedded sql restored: yes
```

## Database-free surface (`cli-evidence.log`)

- `go vet ./...` and `go test ./... -count=1` pass; `internal/itest` skips without
  `TRADE_KEEL_IT_PG_HOST`.
- Bad-config matrix 1–14 all exit `2` with one `config error:` line. Classes 11–14:
  `database.host: required field is missing`, `database.port: must be between 1 and 65535`
  (0 and 65536), `database.sslmode: must be disable, require, verify-ca, or verify-full`,
  `database.timeout_seconds: unknown field`.
- `health` with a `database` section prints `postgres: not_connected`, exit `0`,
  never `ok`/`healthy`/`unreachable`, and does not dial (the config points at a
  closed port).
- `migrate` usage errors exit `2`: no action, unknown action, missing `--config`,
  `--force` on `up`, non-numeric `--to`, unknown `--to`, stray argument, config
  without a `database` section, and invalid config.
- Missing secret exits `1` and names `TRADE_KEEL_DB_PASSWORD`; an unreachable
  server exits `1` and never echoes the secret.

## Not verified

- `sslmode` `verify-ca` / `verify-full`: still **not verified**. `require` is now
  verified against real PostgreSQL 18 and 19 endpoints (TLS + SCRAM above), but
  certificate verification is not, and the snakeoil certificate used here would
  not pass it anyway (self-signed, CN unrelated to the endpoint). `verify-ca` and
  `verify-full` are implemented in `internal/pgwire` and exercised by no test.
- MD5 and cleartext authentication against a real server (unit-tested against a
  scripted fake server only). Container runs used the default SCRAM-SHA-256.
- Physical Linux x86_64 execution (build only).
- PostgreSQL major versions other than 18 and 19 (not promised by the contract).
- Lock-wait timeout is a fixed 30 s; there is no configuration knob for it.

## Rulings received (ArchBot, 2026-12-07) and what this PR does about them

1. **Unknown-key errors now report the full dotted path** (`service.credential`,
   `database.timeout_seconds`) instead of the bare key. This is required by
   `docs/architecture/k1-cli-and-config.md` §3 row 14 and changes the line recorded
   in `output/issue-13/` for `unknown-key.json`. Approved; the issue-13 evidence is
   historical and is not rewritten, the difference is noted here and in the PR.
2. **`down --to <applied version>`** has no ADR row; it exits `0` and prints
   `already at version <n>`. Approved with that exact literal; ArchBot owns the
   docs increment that freezes it, this PR does not touch docs.
3. **`closed` → `provisional` regression is refused** in the canonical candle
   upsert (`NOT (candle.state = 'closed' AND EXCLUDED.state = 'provisional')`),
   reading "closed 可被更高 revision 覆盖，不得回退" as a state-regression guard.
   Approved.
4. **`trade_count` is written as `NULL` by the store layer only**; there is no
   `CHECK (trade_count IS NULL)` so a later ticket can start collecting it.
   Approved.
5. **PostgreSQL client is standard-library only** (`internal/pgwire`, simple query
   protocol, literals quoted with `standard_conforming_strings` semantics), so
   `go.mod` gains no dependency and no ADR entry is required. Approved; the
   correctness risk is now covered by the real `sslmode=require` + SCRAM scenario
   above, on both 18 and 19.
