# 门禁 12-drill-recovery — drill:recovery

- command: `npm run drill:recovery`
- head_sha: `148f64b4f207b86cc48ef04e8d0b5d10e5f4acd8`（父 `76e585d2baf7c39aa10dc32f589100b75425b4ba`；门禁在该提交的干净工作树上实跑）
- generated_at: 2026-12-27T09:48:52Z → 2026-12-27T09:48:53Z（UTC）
- exit_code: 0
- sandbox: `sandbox-exec -p '(version 1) (deny network*) (allow default)'`

## 关键读数

- - audit_events: 4（host.toggle 1 + config.change 3）
- - 业务表: 0 → 0；audit_events: 0 → 4

## 完整日志

```text

> trade-keel-desktop@0.1.0 drill:recovery
> node scripts/drill-live-recovery.mjs

# drill-live-recovery

- scope: 实盘/acct#19
- 驱动: fake_power_lifecycle（无网络、无真实凭证、无交易写接口）

## 1. suspend
- armed: true → false；disarm 先于审计（违规 0）
- 审计: 1 条 host.toggle（before armed=true → after armed=false）

## 2. resume
- armed 保持 false；只写 1 条 config.change/live_reconcile
- 健康持有者失效：has_reconcile_result=false

## 3. 重复事件
- 同秒重放 resume×2 + suspend×1 ⇒ 审计 2 → 2

## 4. 唤醒后 evaluate 失败
- level=unknown；green_safety_allowed=false；has_reconcile_result=false；armed=false

## 5. 恢复中途再 suspend
- evaluate 成功但 armed 仍 false；再次 suspend 后仍 false

## 退订与释放
- listenerCount: 1 → 0；重复退订无损失；dispose 幂等；退订后事件零落库

## 审计与脱敏
- audit_events: 4（host.toggle 1 + config.change 3）
- payload/before/after 与日志：账户号明文 0、凭证 canary 0
- 审计抛错注入：仍 disarm、无异常原文外泄（阳性对照命中 ≥1）

## 零写接口与表计数
- 端口成员: name, writable, subscribe, emit, listenerCount（无写方法）
- 业务表: 0 → 0；audit_events: 0 → 4

## 结论
- 五场景全部按契约结论；审计 4 条；业务表 0 → 0；端口无写方法；证据零明文 / 零 canary
(node:74258) ExperimentalWarning: SQLite is an experimental feature and might change at any time
(Use `node --trace-warnings ...` to show where the warning was created)
```
