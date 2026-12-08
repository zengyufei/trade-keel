# Issue #42 evidence

This directory records deterministic replay evidence for REQ-T2-11. Inputs are
synthetic and contain no credentials, network data, or production paths.

> **冻结说明（#148）**：从 #148 起，setup 第 13 根 5m 到期口径由 `intent_expired` 改为 `setup_expired`（契约 §9.2 / §10.4）；本目录保留 #42 合并当时的快照，不再可由当前代码复现。

## Scope matrix

| Rule/sample | Expected conclusion | Ownership |
| --- | --- | --- |
| v0.1 rule 1: 12th 5m trigger / 13th expiry | `PASS` / `intent_expired` | #42, §3.1.4 row 1 |
| v0.1 rule 2: swing confirmation on right-side bar 2 | no trigger from new swing | #42, §3.1.4 row 2 |
| v0.1 rule 3: trend gate and pullback | signal only after all five gates persist | #42 |
| v0.1 rule 4: initial stop | tick-adverse stop passed to `planEntry` | #42 |
| v0.1 rule 5: `+1R` partial exit, then stop tightening | `PASS` / `plus_1R`, stop only tightened to the breakeven/swing price, protection quantity equals the remaining position quantity | #42, §3.1.2 rule 5 |
| v0.1 rule 5: `+3R` full close | `PASS` / `plus_3R`, full position closed | #42, §3.1.2 rule 5 |
| v0.1 rule 5: 24h holding limit | `PASS` / `time_limit`, remaining position market-exited once the expiry 5m bar is closed | #42, §3.1.2 rule 5 |
| `P_plan=100`, `S=98.99` | `PASS` / `risk_stop_too_wide`, no `quantity` | #42, §3.1.4 row 5a |
| Trigger in injected block | `PASS` / `time_window_blocked`, no retry | #42, §3.1.4 row 5b compliance half |
| Partial IOC, restart, uncovered protection | `PASS` / `protection_unconfirmed`, no new risk | #42, §3.1.4 row 6 |
| First target below minimum, +3R quote | full remaining quantity only | #42, §3.1.4 row 8 |
| Existing position in injected block | risk exit remains allowed | #42, §3.1.4 row 9 compliance half |
| Pre-existing position risk exit in injected block (row 9b) | `PASS` / `stop_loss` executed, new entry stays blocked | #42, §3.1.4 row 9b |
| Buy-side limit outside band | `PASS` / `exchange_rejected`, no IOC | derived §3.1.1 |
| Sell-side limit outside band | `PASS` / `exchange_rejected`, no IOC | derived §3.1.1 |
| Quote age >2s | `PASS` / `stale_market_data`, no IOC | derived §3.1.1 |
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
with Node `v24.11.1`. `base_commit` is the **merge base with `origin/main`**,
not the current `HEAD`: committing the generated artifacts therefore does not
move the recorded base, and regenerating on the same base reproduces the
committed bytes exactly. `replay-artifact-hashes.txt` records the SHA-256 of
the manifest and summary themselves.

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
| `row-9b-existing-position-in-block` | `PASS` / `time_window_blocked` for the new entry; pre-existing position risk exit executed during the injected block |
| `rule-5-24h-time-limit-expiry` | `PASS` / completed; `time_limit` market exit of the remaining `0.149` after the 24h expiry bar closed |
| `rule-5-plus-1r-breakeven-trailing-tighten` | `PASS` / `plus_1R` sells `0.074`; remaining `0.075`; stop tightened `99.73` → `100.15` (fee-adjusted breakeven) → `100.27` (swing-derived), never loosened; protection quantity `0.075` equals position quantity |
| `derived-limit-outside-band` | `PASS` / `exchange_rejected`, no IOC |
| `derived-sell-outside-limit-band` | `PASS` / `exchange_rejected`, no IOC (short side) |
| `derived-zero-fill-no-retry` | `PASS` / zero fill, no retry |
| `derived-stale-quote` | `PASS` / `stale_market_data`, no IOC |
| `same-bar-stop-vs-3r` | `PASS` / `same_bar_stop_first`, stop wins |
| `same-time-close-valid` | `PASS` / intake → invalidation → priority → trigger |
| `same-time-close-invalidated` | `PASS` / simultaneous high-period invalidation, no trigger |
| `missing-all-quotes` | `NOT RUN`, no close-price fallback |

The row 9b pre-existing-position exit and the sell-side band rejection now
have standalone raw artifacts under `output/issue-42/replay/`, alongside the
rest of the matrix. The complete unit suite additionally covers the matrix
paths that are not standalone raw artifacts: the row 3 trend/pullback gates
(exercised by every scenario that produces a signal) and the rejected
loosening stop candidate, which must never write the stop back down.

`NOT RUN` is independent of `PASS` and `FAIL`; a missing quote is recorded as
`NOT RUN` and cannot be used as a close-price substitute. Database dumps are
compared byte-for-byte across two fresh isolated databases. When a sample
produces rows in a table, the dump includes `orders`, `fills`, `positions`,
`protections`, `ledger_entries`, and `risk_state` as applicable.

## NOT VERIFIED / NOT RUN list

`NOT RUN` is a third conclusion state, independent of `PASS` and `FAIL`. No
scenario inside the fixed-sample table ends in `NOT RUN`, so this ticket can
be judged `PASS`.

| Sample | State | Missing fact |
| --- | --- | --- |
| `missing-all-quotes` | `NOT RUN` | No tradable-direction quote exists at the submit timepoint, so there is no entry reference price. No close-price fallback is used. |
| `observable-only` | `NOT RUN` | The indicator window is insufficient or unobservable, so the setup is never observable. |

Items outside this ticket's scope are recorded as `NOT VERIFIED`:

- Real exchange connectivity, live orders, and OKX sandbox runs are not
  exercised; the replay runs entirely against `sandbox_sim` fixtures.
- The real time-window gate from #38 is not wired in. This ticket only
  consumes injected block facts and obeys them.
- The `#38` regression that must reproduce these samples byte-for-byte
  against the real gate port is not run here.
- The general exit executor and residual-quantity reconciliation
  (REQ-T2-17) are not implemented; `exit_plans` is read-only in this ticket.
- Cross-setup, cross-product, and manual-position mutual exclusion is not
  implemented here; only the one-trigger / one-entry-opportunity rule of
  §4.1 C is verified.

## Cross-ticket list

| Item | Owner | Note |
| --- | --- | --- |
| §3.1.4 rows 3 and 4 (v0.2 breakout, same-coin priority) | #43 | Not verified here. |
| §3.1.4 row 7 (manual or external position changes) | #45 | Not verified here. |
| Time-window rule and the real gate port shape | #38 | Rule ownership is #38; only compliance is exercised here. |
| Mutual exclusion and priority (`:100`) | Contract §11, verified by #43 / #45 | Only §4.1 C ("one trigger gives one entry opportunity") is verified in this ticket. |
| General exit execution and residual reconciliation | REQ-T2-17 | `exit_plans` is read-only in this ticket. |

## Gate results

All gates were run from `apps/desktop/` with
`PATH=/Users/Zhuanz1/.nvm/versions/node/v24.11.1/bin:$PATH`.

| Gate | Command | Result | Log |
| --- | --- | --- | --- |
| Typecheck | `npm run typecheck` | PASS | `typecheck.txt` |
| Build | `npm run build` | PASS | `build.txt` |
| Unit/integration tests | `npm test` | PASS, 269 tests, 0 failures | `npm-test.txt` |
| IPC boundary scan | `npm run scan:ipc` | PASS, 0 violations | `scan-ipc.txt` |
| Storage boundary scan | `npm run scan:storage` | PASS, 0 violations | `scan-storage.txt` |
| Trade boundary scan | `npm run scan:trade` | PASS, 0 violations | `scan-trade.txt` |
| Whitespace check | `git diff --check` | PASS | `git-diff-check.txt` |

`npm test` also runs `npm run build` and all three boundary scans, so its log
contains the combined result.
