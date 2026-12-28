# #224 审计挂点清单（供 #210 消费）

> 契约：`docs/architecture/issue-224-implementation-contract.md` v1.1 §7。
> 本票**不新增 action、不写新表、不改迁移**：只复用既有 `host.toggle` action 与既有六值 action 集合，
> `entity_type` 只新增取值 `managed_hosting`，`payload.kind` 只用下面 5 个常量。
> `LATEST_SCHEMA_VERSION` 保持 8（#72 后基线），本票零迁移。

## 1. 本服务自写的转换行（5 个 `payload.kind`）

| 转换 | action | entity_type | payload.kind | before_state | after_state |
| :--- | :--- | :--- | :--- | :--- | :--- |
| disabled→enabled（enable） | `host.toggle` | `managed_hosting` | `managed_hosting_enable` | `{state:"disabled"}` | `{state:"enabled"}` |
| enabled→stopped（disable） | `host.toggle` | `managed_hosting` | `managed_hosting_disable` | `{state:"enabled"}` | `{state:"stopped"}` |
| enabled→estop（estop） | `host.toggle` | `managed_hosting` | `managed_hosting_estop` | `{state:"enabled"}` | `{state:"estop"}` |
| enabled→stopped / pending_recovery（halt assess） | `host.toggle` | `managed_hosting` | `managed_hosting_halt` | `{state:"enabled"}` | `{state:"stopped"\|"pending_recovery", halt_status, reason_code}` |
| stopped / estop / pending_recovery→disabled（resume） | `host.toggle` | `managed_hosting` | `managed_hosting_settled` | `{state:<原状态>}` | `{state:"disabled", watermark}` |

与代码常量一一对应：`apps/desktop/src/trade/managed-hosting.ts` 的
`MANAGED_HOSTING_AUDIT_KINDS`（5 值）；转换表 `MANAGED_HOSTING_TRANSITIONS` 共 9 行，
其中 `halt_none` 无写（`kind: null`），故写行恰 5 种 kind。

## 2. 字段来源

| 字段 | 来源 |
| :--- | :--- |
| `action` | 常量 `ACTION = 'host.toggle'`（服务层唯一写入值） |
| `entity_type` | 常量 `ENTITY_TYPE = 'managed_hosting'` |
| `payload.kind` | 按入口固定为第 1 节 5 个常量之一（enable / disable / estop / halt / settled） |
| `before_state` | 服务内存态（转换前 `ManagedHostingState`；`settled` 为原停机态） |
| `after_state` | 转换目标态；`halt` 追加 `halt_status` 与 `reason_code`，`settled` 追加 `watermark` |
| `actor` | 入口上下文 `ManagedHostingContext.actor`（形态与 #72/#74 同口径） |
| `request_id` | 入口上下文 `request_id`；`enable` 与 #72 `consume` 共用，`disable`/`estop`/`halt`/`resume` 与 #74 链路共用（契约 §6 设计内） |
| `entity_id` | `<mode>:<maskLiveAccountId(account)>`，不含 `account_id` 明文 |
| `payload` | 只放 `state`、`halt_status`、`reason_code`、`cancelled_count`、`kept_count`、`pending_count`、`watermark` |

## 3. 由既有服务写、本服务不重复写的行

- 消费行：`config.change` / `managed_config_confirmation` / `kind='managed_confirmation_consume'`，由 #72 `consume` 写。
- 停机行：`host.toggle` / `trading_arm_gate` / `kind='managed_halt'`（`trigger='manual_estop'` 或 `assess` 判定），
  以及 `config.change` / `managed_halt` / `kind='managed_halt_cancel'`，由 #74 写。
- 未知证据拒绝行：`risk.reject` / `managed_halt` / `kind='managed_halt_unknown'`，由 #74 写。
- resume 行：`host.toggle` / `trading_arm_gate` / `kind='manual_resume'`，由 #74 `resume` 写。

## 4. 声明

- **不新增 action**：本票写入只用 `host.toggle`；`reason_code` 只用既有码（`risk_daily_stop` 等）。
- **不写新表**：状态只存进程内，重启默认 `disabled`；`LATEST_SCHEMA_VERSION` 不变，无新迁移。
- **不新增 IPC / UI**：入口只在主进程内可达。
- 幂等锚点 `(request_id, 'host.toggle', 'managed_hosting')`；同 kind 重放不写新行，kind 不符抛 `trade_duplicate_id`。

## 5. #210 建议补字段（本票不改口径）

1. `payload.from_state` / `payload.to_state`（当前放在 before/after，便于按列检索）；
2. `payload.halt_status` 的枚举约束（`none/stop/unknown`）；
3. `payload.watermark` 的独立列（恢复水印与 `occurred_at` 区分）；
4. `payload.intent`（`disable` 与 `estop` 在 #74 侧审计形状相同，仅本服务 kind 可区分，见 Q-224-1）。
