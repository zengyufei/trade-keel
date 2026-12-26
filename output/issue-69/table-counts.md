# #69 六业务表行数前后对比 — 账户模式只读兼容核对

来源：`npm run drill:account-mode-compat`（原始数据见 `logs/drill-table-counts.json`）。
临时 SQLite 跑完即删除。

| 表 | 演练前 | 演练后 | 变化 |
| --- | ---: | ---: | ---: |
| positions | 0 | 0 | 0 |
| orders | 0 | 0 | 0 |
| order_intents | 0 | 0 | 0 |
| fills | 0 | 0 | 0 |
| risk_state | 0 | 0 | 0 |
| trading_accounts | 0 | 0 | 0 |
| audit_events | 0 | 10 | +10 |

结论：只增 `audit_events`（10 条：3 条 `config.change` + 7 条 `risk.reject`），
六个业务表行数 0→0，未落任何本地快照行（契约 §8 A-12）。

