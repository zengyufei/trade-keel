# #69 审计摘要 — 账户模式只读兼容核对

来源：`npm run drill:account-mode-compat`（原始数据见 `logs/drill-audit-summary.json`）。

只含契约 §12 允许的字段；**不含 `entity_id`、账户号明文、凭证值、价格与数量**
（`entity_id` 依契约 §6 为 `<mode>:<account_id>`，因此不进摘要）。

| action | entity_type | event_id | request_id | reason_code | occurred_at |
| --- | --- | --- | --- | --- | --- |
| config.change | live_account_mode_compat | config.change:account_mode:drill-compat-1 | drill-compat-1 | null | 2026-12-26T00:00:00Z |
| config.change | live_account_mode_compat | config.change:account_mode:drill-compat-2 | drill-compat-2 | null | 2026-12-26T00:00:00Z |
| risk.reject | live_account_mode_compat | risk.reject:account_mode:drill-incompat-1 | drill-incompat-1 | account_mode_incompatible | 2026-12-26T00:00:00Z |
| risk.reject | live_account_mode_compat | risk.reject:account_mode:drill-unknown-1 | drill-unknown-1 | unknown_state_reconcile_required | 2026-12-26T00:00:00Z |
| risk.reject | live_account_mode_compat | risk.reject:account_mode:drill-envelope-1 | drill-envelope-1 | unknown_state_reconcile_required | 2026-12-26T00:00:00Z |
| risk.reject | live_account_mode_compat | risk.reject:account_mode:drill-unsupported-1 | drill-unsupported-1 | account_mode_incompatible | 2026-12-26T00:00:00Z |
| risk.reject | live_account_mode_compat | risk.reject:account_mode:drill-account-unsupported-multi_currency_margin | drill-account-unsupported-multi_currency_margin | account_mode_incompatible | 2026-12-26T00:00:00Z |
| risk.reject | live_account_mode_compat | risk.reject:account_mode:drill-account-unsupported-portfolio_margin | drill-account-unsupported-portfolio_margin | account_mode_incompatible | 2026-12-26T00:00:00Z |
| risk.reject | live_account_mode_compat | risk.reject:account_mode:drill-account-unsupported-other | drill-account-unsupported-other | account_mode_incompatible | 2026-12-26T00:00:00Z |
| config.change | live_account_mode_compat | config.change:account_mode:drill-replay-1 | drill-replay-1 | null | 2026-12-26T00:00:00Z |

口径要点：

- 动作只复用既有 `config.change` / `risk.reject`，**未新增 audit action**。
- `entity_type` 固定 `live_account_mode_compat`。
- `event_id` = `<action>:account_mode:<request_id>`；各段不含凭证值，也不含
  「凭证键名 + `[=:>]` + 值」形态（契约 §6 R3：裸键名单词本身不构成泄露，故不额外强制）。
- `account_mode_incompatible` 只是**审计 reason_code 字符串**，不是 `TradeErrorCode`。
- 兼容事件：`before_state=null` → `after_state={"status":"compatible","products":[...]}`；
  不兼容 / 未知事件：`before_state=after_state=null`。
- `payload` = `{status, account_level, unknown_state, products:[{inst_id, inst_type, compatible}], differences:[...]}`，
  不含账户号明文与凭证值。
- 幂等：同 `request_id` 重放不重复落库，返回同一 `event_id`；**返回结论由落库事件重建**
  （重放端口读到不兼容时，仍返回与落库 `config.change` 一致的兼容结论）。
- 事件总数 10；`event_id` 唯一（演练断言）。

