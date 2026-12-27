# 门禁 10-drill-safety — drill:live-safety

- command: `npm run drill:live-safety`
- head_sha: `148f64b4f207b86cc48ef04e8d0b5d10e5f4acd8`（父 `76e585d2baf7c39aa10dc32f589100b75425b4ba`；门禁在该提交的干净工作树上实跑）
- generated_at: 2026-12-27T09:48:52Z → 2026-12-27T09:48:52Z（UTC）
- exit_code: 0
- sandbox: `sandbox-exec -p '(version 1) (deny network*) (allow default)'`

## 关键读数

- - audit_events: 8（event_id 唯一: true）
- - conclusion: pass

## 完整日志

```text

> trade-keel-desktop@0.1.0 drill:live-safety
> node scripts/drill-live-safety.mjs

# drill-live-safety

- scope: live:acct#15
- occurred_at: 2026-12-26T00:00:00Z
- mode: 只读模式下的安全演练与闸门就绪件（未联网、未读真实凭证、无写接口）

## 2. 轮换演练
- before_readable: true
- after_readable: true
- stale_rejected: true（旧凭证失效 → 只读同步 unknown）
- active_profile_ref: synthetic_b
- values_emitted: 0
- audit_event_id: config.change:rotation:drill-rotation-001

- reconcile unknown event: 已写入
- reconcile consistent event: 已写入
- reconcile event ids: config.change:reconcile:drill-reconcile-unknown-001 / config.change:reconcile:drill-reconcile-consistent-001

## 3. 人工急停
- armed: false / halted: true
- new_risk_allowed: false（reason_code=risk_trading_disarmed）
- increase_risk: 拒；reduce_risk/cancel/protection_maintenance/reconcile: 放行
- audit_event_id: host.toggle:drill-halt-disengage-001

## 4. 保护保留（只读呈现）
- protection_orders: 2（live stop_loss: 1）
- S0 与 S1 deepEqual: true
- 端口写调用: 0；只读查询: 2

## 5. 解除 fail-closed
- 未知态解除: 拒（unknown_state_reconcile_required），保持 disarmed
- 保护缺口解除: 拒（protection_unconfirmed），保持 disarmed
- risk.reject event ids: risk.reject:halt:drill-halt-reengage-unknown-001 / risk.reject:halt:drill-halt-reengage-uncovered-001

## 6. 显式解除
- changed: true / armed: true / new_risk_allowed: true
- audit_event_id: host.toggle:drill-halt-reengage-clean-001
- 新进程默认 disarmed（不自动恢复）: true

## 6.5 保护未读 / 未确认 fail-closed
- protectionSnapshot（端口抛错）: unread（未上抛）
- armed + unread: new_risk_allowed=false（protection_unconfirmed）
- armed + unconfirmed: new_risk_allowed=false（protection_unconfirmed）
- 未读时 reengage: 拒且不 arm

## 7. 审计与落库
- audit_events: 8（event_id 唯一: true）
- 业务表行数: positions=0, orders=0, order_intents=0, fills=0, risk_state=0, trading_accounts=0
- LiveSyncResult.persisted: false / new_risk_allowed: false

## 8. 凭证值零出现
- 检索凭证值: 9 个（只比较长度，不输出原值）
- stdout 命中: 0；审计 payload 命中: 0
- 阳性对照命中: 9/9

- conclusion: pass
```
