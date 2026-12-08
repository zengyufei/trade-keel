# Fixed samples and assertions — Issue #46

All samples are local SQLite + `sandbox_sim` replays. No live or OKX demo
write requests are made.

## A. Deterministic replay

- `test/trade-strategy-a-v01.test.mjs`
  - `same fixture replay is byte-identical and preserves observable-only state`
  - `smoke test: fixed-sample SQLite replay produces byte-identical JSON and database_dump`
  - `#46 v0.1: same-bar stop and +1R adjudicate stop first regardless of quote order`
- Asserted: repeated replay of the same fixed fixture produces byte-identical
  JSON and DB dump; swapping the order of two same-timestamp exit quotes
  produces the same output.

## B. Fee-aware `+nR`

- Existing #148 sample B tests remain green:
  - gross price distance reaches 1R but net gain does not -> no `+1R`;
  - net gain reaches 1R at the higher quote -> `+1R` fires;
  - gross reaches 3R but net does not -> only `+1R`;
  - net reaches 3R -> full close at `+3R`.
- The #46 exit decisions reuse `computeRTrade` / `netGainPerUnit` /
  `feeBreakevenPrice`; no local fee formula is introduced.

## C. v0.1 exit samples

| # | Input facts | Expected / asserted |
| :--- | :--- | :--- |
| 1 | Q0 `0.149`, quotes `100.70` then `101.80` | `+1R` planned/filled `0.074`; `+3R` planned/filled `0.075`; final flat; both plans completed; protection `canceled`/quantity `0`; recovery `unknown_state=false`; other account has 0 rows |
| 2 | Half exit quote fill plans `0.030` then `0.044` | Two `plus_1R` exits with planned `0.074` then `0.044`; position `0.075`; protection quantity `0.075`; stop `>= 100.16`; half confirmed `0.074`; dust sold `0.074`, remaining `0.075`, dust `0`, reconciled `true` |
| 3 | Instrument `min_qty=0.005`, sizing max quantity `0.006` | One `plus_1R` full-close, planned/filled `0.006`, `close_position=true`; position closed; no full plan row; dust 0 |
| 4 | Half partial `0.030`; expiry quote fill `0.050`; retry fill `0.069` | `plus_1R` `0.074` (filled `0.030`), `time_limit` `0.119` (filled `0.050`), `time_limit` `0.069` (filled `0.069`); full target/confirmed `0.119`; final flat; recovery known |
| 5 | Seeded Q0 `0.1005`, stop quote `99.70` | Stop plan `0.100`, close-only; sold `0.100`; remaining `0.0005`; dust `0.0005`; unfilled exit `0`; position still open with `0.0005`; entry reason `sub_lot_remainder` |
| 6 | Same timestamp quotes `99.70` and `100.70` | Stop wins; one `stop_loss` exit; `same_bar_stop_first=true`; both quote orders byte-identical |
| 7 | Seeded entry `0.149`, prior half sell `0.074`, protection `0.075` | No new `+1R`; one `+3R` planned/filled `0.075`; original Q0 `0.149`; half confirmed `0.074` completed; final flat |
| 8 | Exit order with a recorded `0.074` fill but order state reset to `new` | Replay blocks management: conclusion `NOT RUN`, 0 exits, `exit_plan=null`, `rule_trace` contains `exit_unreconciled_setup:BTC-USDT`; no new exit order |
| 9 | Pre-existing `partially_filled` reduce order for `0.074` (filled `0.030`) | Replay blocks management: conclusion `NOT RUN`, 0 exits, `exit_plan=null`, `rule_trace` contains `exit_order_open_setup:BTC-USDT`; no new exit order |

## D. Unit-level quantity/reconciliation assertions

`test/trade-exit-plan.test.mjs`:

- `planFirstTargetQuantity(0.149)` -> partial `0.074`; calling `beginFirstTarget`
  again returns the same completed plan, never the remainder's half.
- `planFirstTargetQuantity(0.006, min=0.005)` -> `full_close` `0.006`.
- `planFullExitQuantity(0.1005)` -> `full_close` `0.100`, dust `0.0005`.
- `trimFillPlanToQuantity` trims `0.030 + 0.050` to `0.030 + 0.014` for a
  `0.044` refill; all sub-lot slices fall back to the requested budget, not
  the original full order.
- `reconcilePlanFills` with an order in `new` state -> confirmed `0`,
  unreconciled `0.030`.
- Full-exit plan is immutable; its later `beginFullExit` call returns the same
  plan, and `beginFirstTarget` throws.
- `adoptPriorHalfExit(0.030)` seeds the half plan and a later `0.044` fill
  completes `0.074`.
- Exit-plan summaries expose `half_unreconciled_quantity` /
  `full_unreconciled_quantity`; normal samples assert `0`.
- `SandboxExecutor` rejects oversell/reverse reduce-only orders with
  `trade_reduce_only_violation`; below-min close-only is allowed only with
  `close_position=true`.
- Exit plan rows are scope-bound (`trade_scope_violation` for another account).

`test/trade-protection.test.mjs`:

- Retiring a `pending` protection with requested `triggered` records
  `canceled`, quantity `0`, without faking `active -> triggered`.
