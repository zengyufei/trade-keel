# Issue #35 verification

- Branch/worktree: `feat/be-35-instrument-auth`, `/Users/Zhuanz1/orca/workspaces/trade-keel/wt-be-35`.
- Prior reviewed head: `4c304a2be34b773d867f9dd2782444fbc8994853`; ReviewBot/QABot blockers corrected in this revision. PR #185 remains draft.
- Base: `main` at `6eacafecbd9c4be6c321e43455c8ecb73d84edc4`. Merge-base with base: `6eacafecbd9c4be6c321e43455c8ecb73d84edc4` (main merge commit `a834083` is already in history).
- New regression proofs: before repair the IPC manual paths failed with `product_unauthorized` folded to `trade_invalid_argument`; before repair auth replay raised `storage_sql_error`, missing fixed grant returned consistency `ok=true`, and blank actor was accepted. After repair: first-use manual submission is filled; both auth IPC codes traverse the existing channel with fixed sanitized text; retry creates one grant and one audit event; missing BTC spot is explicit consistency issue; unknown source and blank identity fail closed.
- `npm ci` — exit 0 (log `npm-ci.log`).
- `npm run typecheck` — exit 0 (`typecheck.log`); `npm run build` — exit 0 (`build.log`).
- Migration up/status/down-to-3/re-up against `/tmp/trade-keel-issue-35.sqlite3` — all exit 0; version 4 status had no pending migrations (`migration-*.log`).
- `npm test` — exit 0, 489 tests / 489 passed / 0 failed (`full-test.log`). This includes the 3 IPC regressions; base 6eacafe IPC baseline was 8/8 per QABot evidence.
- Targeted regression suite `node --test test/trade-strategy-a-entry.test.mjs test/trade-instrument-authorization.test.mjs test/trade-manual-desk.test.mjs test/trade-account-risk.test.mjs` — exit 0, 30 passed (`targeted-tests.log`). Additional IPC/auth focused checks each exit 0: 3/3 and 6/6 (`new-ipc-targeted.log`, `new-auth-targeted.log`); source enum test 1/1 is included in the full suite.
- `npm run scan:ipc`, `npm run scan:storage`, `npm run scan:trade` — all exit 0, zero findings (`scan-*.log`).
- `git diff --check 6eacafecbd9c4be6c321e43455c8ecb73d84edc4..HEAD` — exit 0 after trimming trailing whitespace and blank EOF lines from all text/log evidence. The check is rerun against the final head before push.
- No edits to `trade-session.ts`, #34 risk-state/E/halt implementation/read side, `strategy-a-entry.ts`, `recovery.ts`, `capital-budget.ts`, shared docs/contracts/glossary, or renderer IPC registrations.
- This revision is not merge-ready; no merge performed. Re-request ReviewBot/QABot on the new SHA after push.
