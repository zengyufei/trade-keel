# Issue #35 verification

- Worktree: `/Users/Zhuanz1/orca/workspaces/trade-keel/wt-be-35`, branch `feat/be-35-instrument-auth`.
- Merge: `git merge --no-ff --no-edit 6eacafecbd9c4be6c321e43455c8ecb73d84edc4`; exit 0, merge commit `a834083`; no conflicts. Parents: previous PR head `b2c36c29ad0b58dc902f0ceb30e9b27486183b0e` and main `6eacafecbd9c4be6c321e43455c8ecb73d84edc4`; merge-base `0c948c8432f5fd4db0895f5767783113af8efeb5`.
- Red-before: `node --test --test-name-pattern='#35' test/trade-strategy-a-entry.test.mjs` — exit 1, actual `filled` rather than expected `risk_rejected` for SOL perp when only the same account's SOL spot and another account's SOL perp are authorized.
- `npm run typecheck` — exit 0.
- `npm run build` — exit 0.
- `node --test test/trade-strategy-a-entry.test.mjs test/trade-instrument-authorization.test.mjs test/trade-manual-desk.test.mjs test/trade-account-risk.test.mjs` — exit 0, 30 passed.
- `npm run migrate -- up --db /tmp/trade-keel-issue-35.sqlite3` — exit 0, versions 1–4 applied; status exit 0 at version 4 with no pending migrations; Down to 3 exit 0; re-Up exit 0.
- `npm test` — exit 1, 481 tests: 478 passed / 3 failed. All failures are existing `trade-ipc.test.mjs` manual flow tests receiving `trade_invalid_argument`; the common session uses an unregistered account and the production `trade-session.ts` initialization is a #34 forbidden file. No renderer IPC or session snapshot changes were made.
- `npm run scan:ipc`, `npm run scan:storage`, `npm run scan:trade` — all exit 0 (zero violations).
- `git diff --check -- apps/desktop` — exit 0.
- Commit/push: `a59910d3eb2c865983ab2a2eea298cf9ec68efcc`, pushed as fast-forward to `origin/feat/be-35-instrument-auth`; PR #185 now points to this exact head. Branch status clean after push.
- Forbidden #34 files and read-side session snapshot untouched; no renderer IPC added. PR #185 remains open, not merge-ready; no merge authorization requested before same-SHA ReviewBot and QABot gates.
