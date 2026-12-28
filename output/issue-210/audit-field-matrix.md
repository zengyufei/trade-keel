# #210 审计字段实测矩阵（五入口 × 字段 + #74 并存行）

- 合成 scope：`mode=live`、`account_id=acct_issue_210_audit`；`entity_id` 实测为 `live:acct_***********udit`（脱敏，保留末 4 位）。
- `actor=audit-operator`；`occurred_at=2026-12-27T02:00:00Z`；`request_id` 见各行。
- 数据来源：`logs/AUD-*.log` 断言通过 + 同夹具实跑导出；计数为 `number`，本夹具下取值随观测集（空/含挂单）不同。

## 五入口（本服务行）

| 入口 | event_id | action | entity_type | before_state | after_state | 行级 reason_code | payload（除 kind 外） |
|---|---|---|---|---|---|---|---|
| `enable` | `host.toggle:managed_hosting:<rid>` | `host.toggle` | `managed_hosting` | `{"state":"disabled"}` | `{"state":"enabled"}` | `null` | `state="enabled"` |
| `disable` | `host.toggle:managed_hosting:<rid>` | `host.toggle` | `managed_hosting` | `{"state":"enabled"}` | `{"state":"stopped"}` | `null` | `state`、`halt_status="stop"`、`cancelled_count`、`kept_count`、`pending_count` |
| `estop` | `host.toggle:managed_hosting:<rid>` | `host.toggle` | `managed_hosting` | `{"state":"enabled"}` | `{"state":"estop"}` | `null` | `state`、`halt_status="stop"`、`cancelled_count`、`kept_count`、`pending_count` |
| `halt`（stop） | `host.toggle:managed_hosting:<rid>` | `host.toggle` | `managed_hosting` | `{"state":"enabled"}` | `{"state":"stopped","halt_status":"stop","reason_code":"risk_daily_stop"}` | `risk_daily_stop` | `state`、`halt_status`、`reason_code`、`cancelled_count`、`kept_count`、`pending_count`；**无 watermark** |
| `halt`（unknown） | `host.toggle:managed_hosting:<rid>` | `host.toggle` | `managed_hosting` | `{"state":"enabled"}` | `{"state":"pending_recovery","halt_status":"unknown","reason_code":"unknown_state_reconcile_required"}` | `unknown_state_reconcile_required` | `state`、`halt_status`、`reason_code`、`cancelled_count`、`kept_count`、`pending_count`；**无 watermark** |
| `resume`（settled） | `host.toggle:managed_hosting:<rid>` | `host.toggle` | `managed_hosting` | `{"state":"<stopped|estop|pending_recovery>"}` | `{"state":"disabled","watermark":"2026-12-27T02:00:00Z"}` | `null` | `state="disabled"`、`watermark="2026-12-27T02:00:00Z"` |

各入口 `payload.kind` 固定为：`managed_hosting_enable` / `managed_hosting_disable` / `managed_hosting_estop` / `managed_hosting_halt` / `managed_hosting_settled`。

`enable` 另落一条 #72 消费行（同一 `request_id`，不同 `entity_id` 科目）：

| 行 | event_id | action | entity_type | before_state | after_state | reason_code | payload |
|---|---|---|---|---|---|---|---|
| 消费确认 | `config.change:managed_confirmation:consume:<rid>` | `config.change` | `managed_config_confirmation` | `{"consumed":false}` | `{"consumed":true}` | `null` | `{"kind":"managed_confirmation_consume","consumed_request_id":"<rid>"}` |

## #74 并存行（与上表同 `request_id`）

| 场景 | event_id | action | entity_type | before_state | after_state | 行级 reason_code | payload |
|---|---|---|---|---|---|---|---|
| `disable` / `estop` 闸门（仅 armed） | `host.toggle:<rid>` | `host.toggle` | `trading_arm_gate` | `{"armed":true}` | `{"armed":false}` | `null` | `{"kind":"managed_halt","trigger":"manual_estop"}` |
| `disable` / `halt` 撤单（有撤单目标） | `config.change:managed_halt:<rid>` | `config.change` | `managed_halt` | `null` | `{"cancel_status":"unconfirmed"}` | `null` | `{"kind":"managed_halt_cancel","cancel_status":"unconfirmed","cancelled_count":0,"kept_count":0,"pending_count":1}` |
| `resume` 闸门 | `host.toggle:<rid>` | `host.toggle` | `trading_arm_gate` | `{"armed":false}` | `{"armed":true}` | `null` | `{"kind":"manual_resume","watermark":"2026-12-27T02:00:00Z"}` |
| `halt` unknown | `risk.reject:managed_halt:<rid>` | `risk.reject` | `managed_halt` | `null` | `null` | `unknown_state_reconcile_required` | `{"kind":"managed_halt_unknown"}` |

## 口径要点（实测）

1. `disable` / `estop` 的 `after_state` **仅** `{"state":<to>}`；`halt_status` 与三个计数只在 `payload`；行级 `reason_code` 为 `null`。
2. `halt` 的 `after_state` 含 `halt_status` / `reason_code`；`after_state` 与 `payload` **均不含** `watermark`（AUD-03 负向断言）。
3. `resume` 的 `after_state.watermark` 与 `payload.watermark` 同值，等于 #74 `outcome.watermark`（`input.occurred_at`）；终态 `disabled`，不回 `enabled`。
4. #74 行与本服务行同 `request_id`、`event_id` 不同，可按 `(action, entity_type)` 分别检索（AUD-11 ①）。
5. 按契约 AUD-11，**不断言** #74 行与 settled 行的 watermark 相等（来源不同：`input.occurred_at` 与 `outcome.watermark`）。
6. 行形态与 `dist` 实测一致；若未来实现改动导致不符，AUD-01…AUD-11 会先打红。
