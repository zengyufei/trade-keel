# 演练审计摘要（#67）

来源：`output/issue-67/logs/drill-audit-events.json`（本地临时 SQLite 演练库，跑完已删除）。

| # | action | entity_type | event_id | request_id | occurred_at | reason_code |
| --- | --- | --- | --- | --- | --- | --- |
| 1 | config.change | credential_profile | config.change:rotation:drill-rotation-001 | drill-rotation-001 | 2026-12-26T00:00:00Z | null |
| 2 | config.change | live_reconcile | config.change:reconcile:drill-reconcile-unknown-001 | drill-reconcile-unknown-001 | 2026-12-26T00:00:00Z | null |
| 3 | config.change | live_reconcile | config.change:reconcile:drill-reconcile-consistent-001 | drill-reconcile-consistent-001 | 2026-12-26T00:00:00Z | null |
| 4 | host.toggle | trading_arm_gate | host.toggle:drill-halt-disengage-001 | drill-halt-disengage-001 | 2026-12-26T00:00:00Z | null |
| 5 | risk.reject | trading_arm_gate | risk.reject:halt:drill-halt-reengage-unknown-001 | drill-halt-reengage-unknown-001 | 2026-12-26T00:00:00Z | unknown_state_reconcile_required |
| 6 | risk.reject | trading_arm_gate | risk.reject:halt:drill-halt-reengage-uncovered-001 | drill-halt-reengage-uncovered-001 | 2026-12-26T00:00:00Z | protection_unconfirmed |
| 7 | config.change | live_reconcile | config.change:reconcile:drill-halt-reengage-clean-001 | drill-halt-reengage-clean-001 | 2026-12-26T00:00:00Z | null |
| 8 | host.toggle | trading_arm_gate | host.toggle:drill-halt-reengage-clean-001 | drill-halt-reengage-clean-001 | 2026-12-26T00:00:00Z | null |

- 事件数：8；`event_id` 唯一；非凭证键名字段经 `redact` 前后相等。
- 审计摘要不含任何凭证值、账户号明文、价格与数量。
