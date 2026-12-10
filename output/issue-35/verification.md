# Issue #35 verification

- Branch/worktree: `feat/be-35-instrument-auth`, `/Users/Zhuanz1/orca/workspaces/trade-keel/wt-be-35`.
- Validation source/test commit: `5d0a9cc89619ec2c71ce8bb7dfef47f55e6a9f13`; prior reviewed head `4c304a2be34b773d867f9dd2782444fbc8994853` findings addressed. The final pushed head additionally includes evidence-only updates; PR #185 remains draft.
- Base: `main` at `6eacafecbd9c4be6c321e43455c8ecb73d84edc4`. Merge-base with base: `6eacafecbd9c4be6c321e43455c8ecb73d84edc4` (main merge commit `a834083` is already in history).
- New regression proofs: before repair the IPC manual paths failed with `product_unauthorized` folded to `trade_invalid_argument`; before repair auth replay raised `storage_sql_error`, missing fixed grant returned consistency `ok=true`, and blank actor was accepted. After repair: first-use manual submission is filled; both auth IPC codes traverse the existing channel with fixed sanitized text; retry creates one grant and one audit event; missing BTC spot is explicit consistency issue; unknown source and blank identity fail closed.
- `cd apps/desktop && npm ci` — exit 0 (log `npm-ci.log`).
- `cd apps/desktop && npm run typecheck` — exit 0 (`typecheck.log`); `npm run build` — exit 0 (`build.log`).
- Migration up/status/down-to-3/re-up against `/tmp/trade-keel-issue-35.sqlite3` — all exit 0; version 4 status had no pending migrations (`migration-*.log`).
- `cd apps/desktop && npm test` — exit 0, 489 tests / 489 passed / 0 failed (`full-test.log`). This includes the three first-use IPC regressions; base `6eacafec` IPC baseline was 8/8 per QABot evidence. The three failures on reviewed head `4c304a2` were regressions introduced by this PR, not pre-existing failures.
- Targeted: `node --test test/trade-strategy-a-entry.test.mjs test/trade-instrument-authorization.test.mjs test/trade-manual-desk.test.mjs test/trade-account-risk.test.mjs test/trade-ipc.test.mjs test/trade-order-intent.test.mjs` — exit 0, 88 passed (`targeted-tests.log`). Additional focused IPC checks 3/3 and auth checks 6/6 passed (`new-ipc-targeted.log`, `new-auth-targeted.log`).
- `cd apps/desktop && npm run scan:ipc`, `npm run scan:storage`, `npm run scan:trade` — all exit 0, zero findings (`scan-*.log`).
- `git diff --check 6eacafecbd9c4be6c321e43455c8ecb73d84edc4..HEAD` — exit 0; command was run after normalizing all `output/issue-35/*.log` trailing whitespace and blank EOF lines. Log `diff-check.log` records the exact command and result.
- No edits to `trade-session.ts`, #34 risk-state/E/halt implementation/read side, `strategy-a-entry.ts`, `recovery.ts`, `capital-budget.ts`, shared docs/contracts/glossary, or renderer IPC registrations.
- This revision is not merge-ready; no merge performed. ReviewBot/QABot must review the final pushed head; earlier SHA results are not reused.
