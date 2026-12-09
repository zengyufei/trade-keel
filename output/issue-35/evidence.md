# Issue #35 evidence

- Reproduction: create sandbox desk with `SOL-USDT-SWAP` in the instrument catalog and submit a market buy without a matching authorization. Before the change, the test failed with `Missing expected exception`; after the authorization gate, it throws `product_unauthorized` before intent/order/position writes.
- Migration v4 creates `instrument_authorizations` with `(mode, account_id, base_ccy, product)` primary key, strict spot/perp constraint, uppercase base currency, account FK, seeds four grants for existing trading_accounts rows, and refuses Down when any authorization row exists.
- New account upsert inserts BTC/ETH spot/perp grants in the same transaction. Missing authorization rows never imply permission; manual checks additionally fail closed when the scope has no authorization state.
- Covered fixed grants cannot be removed; change/rejection audit events include scope, instrument, before/after, actor, time, request id; isolation, unauthorized product and spot short behavior verified.
- NOT VERIFIED: automated strategy A path; existing session initialization is in the #34 forbidden file and #34's admission API is absent from exact base.
