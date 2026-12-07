# Issue #42 evidence

This directory records deterministic replay evidence for REQ-T2-11. Inputs are
synthetic and contain no credentials, network data, or production paths.

## Scope matrix

| Rule/sample | Expected conclusion | Ownership |
| --- | --- | --- |
| v0.1 rule 1: 12th 5m trigger / 13th expiry | `PASS` / `intent_expired` | #42, §3.1.4 row 1 |
| v0.1 rule 2: swing confirmation on right-side bar 2 | no trigger from new swing | #42, §3.1.4 row 2 |
| v0.1 rule 3: trend gate and pullback | signal only after all five gates persist | #42 |
| v0.1 rule 4: initial stop | tick-adverse stop passed to `planEntry` | #42 |
| v0.1 rule 5: automatic exits | +1R / +3R / 24h / trailing-stop ordering | #42 |
| `P_plan=100`, `S=98.99` | `PASS` / `risk_stop_too_wide`, no `quantity` | #42, §3.1.4 row 5a |
| Trigger in injected block | `PASS` / `time_window_blocked`, no retry | #42, §3.1.4 row 5b compliance half |
| Partial IOC, restart, uncovered protection | `PASS` / `protection_unconfirmed`, no new risk | #42, §3.1.4 row 6 |
| First target below minimum, +3R quote | full remaining quantity only | #42, §3.1.4 row 8 |
| Existing position in injected block | risk exit remains allowed | #42, §3.1.4 row 9 compliance half |
| Limit outside band / quote age >2s | `PASS` / `exchange_rejected` or `stale_market_data` | derived §3.1.1 |
| Same-time 1h/4h/5m close | high-period intake, invalidation, priority, trigger | derived §3.1.1 |

Rows 3 and 4 in the source §3.1.4 table belong to #43. Row 7 belongs to
#45. Time-window rule ownership and the real gate port belong to #38; this
replay only consumes injected facts. Cross-setup/product/manual-position
mutual exclusion remains owned by contract §11 and #43/#45; this module only
checks the one-trigger/one-entry-opportunity rule.

## Generated replay evidence

`apps/desktop/scripts/generate-issue-42-evidence.mjs` builds the synthetic
candle/quote fixtures, replays each scenario in two fresh isolated SQLite
databases, and writes the raw outputs under:

```text
output/issue-42/replay/<scenario>/run-1/
output/issue-42/replay/<scenario>/run-2/
```

Each run contains:

- `replay.json` — the raw `ReplayOutput` from `replayStrategyAV01`.
- `database_dump.json` — the raw `database_dump` array.

Every replay JSON and database_dump pair is byte-identical across the two
fresh databases. `replay-manifest.json` records the SHA-256 of every file, the
table set for each stage, and `byte_identical: true`; `replay-check.txt` is the
human-readable summary. Generate with:

```sh
cd apps/desktop
npm run build
node scripts/generate-issue-42-evidence.mjs
```

Generated against base commit `44faf2636833c003958eea59e22ca9529bf418aa`
with Node `v24.11.1`. `replay-artifact-hashes.txt` records the SHA-256 of the
manifest and summary themselves.

| Scenario | Raw result |
| --- | --- |
| `observable-only` | `NOT RUN` / `observable_only`, no quantity |
| `fixed-smoke` | `PASS` / managing position; `orders`, `fills`, `positions`, `protections`, `ledger_entries`, `risk_state` all present |
| `row-1-bar-12-valid` | `PASS` / 12th 5m crossing enters; order filled |
| `row-1-bar-13-expired` | `PASS` / `intent_expired`, no order |
| `row-2-no-backfill` | `PASS` / trigger on the post-confirmation bar, not backfilled |
| `row-2-right-bar-2-crossing` | `PASS` / no trigger from the new right-side bar |
| `row-5a-wide-stop` | `PASS` / `risk_stop_too_wide`, no `quantity` |
| `row-5b-blocked-entry` | `PASS` / `time_window_blocked`; open entry intent and order canceled; no retry |
| `row-6-ioc-partial-restart` | stage 1 partial fill `0.100`; stage 2 `PASS` / `protection_unconfirmed`, no new risk |
| `row-8-direct-plus-3r` | `PASS` / completed; direct +3R closes the full position |
| `row-8-first-target-below-min` | `PASS` / completed; below-minimum first target closes the full remaining position |
| `row-9-stop-exit-in-block` | `PASS` / stop exit executed during the injected block |
| `row-9-plus-1r-maintenance-in-block` | `PASS` / +1R exit executed; protection quantity equals position quantity |
| `derived-limit-outside-band` | `PASS` / `exchange_rejected`, no IOC |
| `derived-zero-fill-no-retry` | `PASS` / zero fill, no retry |
| `derived-stale-quote` | `PASS` / `stale_market_data`, no IOC |
| `same-bar-stop-vs-3r` | `PASS` / `same_bar_stop_first`, stop wins |
| `same-time-close-valid` | `PASS` / intake → invalidation → priority → trigger |
| `same-time-close-invalidated` | `PASS` / simultaneous high-period invalidation, no trigger |
| `missing-all-quotes` | `NOT RUN`, no close-price fallback |

The complete unit suite additionally covers the matrix paths not duplicated as
standalone raw artifacts, including the row 9b pre-existing-position exit,
sell-side band rejection, and the row 3 trend/pullback gates.

`NOT RUN` is independent of `PASS` and `FAIL`; a missing quote is recorded as
`NOT RUN` and cannot be used as a close-price substitute. Database dumps are
compared byte-for-byte across two fresh isolated databases. When a sample
produces rows in a table, the dump includes `orders`, `fills`, `positions`,
`protections`, `ledger_entries`, and `risk_state` as applicable.

## Gate results

All gates were run from `apps/desktop/` with
`PATH=/Users/Zhuanz1/.nvm/versions/node/v24.11.1/bin:$PATH`.

| Gate | Command | Result | Log |
| --- | --- | --- | --- |
| Typecheck | `npm run typecheck` | PASS | `typecheck.txt` |
| Build | `npm run build` | PASS | `build.txt` |
| Unit/integration tests | `npm test` | PASS, 265 tests, 0 failures | `npm-test.txt` |
| IPC boundary scan | `npm run scan:ipc` | PASS, 0 violations | `scan-ipc.txt` |
| Storage boundary scan | `npm run scan:storage` | PASS, 0 violations | `scan-storage.txt` |
| Trade boundary scan | `npm run scan:trade` | PASS, 0 violations | `scan-trade.txt` |
| Whitespace check | `git diff --check` | PASS | `git-diff-check.txt` |

`npm test` also runs `npm run build` and all three boundary scans, so its log
contains the combined result.
