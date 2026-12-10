# Issue #35 evidence

- Unregistered sandbox account: authorization bootstrap runs through `ensureDefaultSandboxAccountInTransaction` inside the existing local execution write transaction. A new account row and all four fixed grants commit atomically with the first manual risk increase; failed authorization or downstream execution rolls back the bootstrap. No `trade-session.ts` change.
- Fixed authorization consistency: `ManualDesk.verifyConsistency()` reports `instrument_authorization_fixed_missing` with the exact missing `(base_ccy, product)` for persisted accounts; no risk-state read/write behavior is changed.
- IPC boundary: the existing three trade-domain codes `product_unauthorized`, `short_not_supported`, and `whitelist_denied` have fixed sanitized messages in the existing IPC manifest. Existing handlers/channels remain unchanged.
- Authorization update idempotency: within the scoped write transaction, an existing `config.change` / `instrument_authorization` audit for the same `request_id` is compared against the same target and decision; an identical successful replay returns successfully without another audit/write, while conflicting reuse is rejected. Fixed-grant removal replay preserves its original denial.
- `change()` rejects blank actor/request IDs. `OrderIntentSubmitInput.source` is a closed union (`sandbox_sim` or `strategy_a`) and is validated at runtime before writes.
- `upsertTradingAccountInTransaction()` is the transaction-owning-safe entry; `upsertTradingAccount()` remains the outer convenience that starts a transaction and delegates. First-use bootstrap calls the in-transaction variant, avoiding nested `BEGIN IMMEDIATE`.
- Account grant checks and manual/automatic authorization gate retain `(mode, account_id)` isolation; automatic risk admission remains the existing #34 callback and is not copied or bypassed.
- No new IPC channel and no writes to #34-owned files or forbidden session snapshot / risk-state code.
