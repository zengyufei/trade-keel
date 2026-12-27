# 门禁 09-drill-health — drill:live-health

- command: `npm run drill:live-health`
- head_sha: `148f64b4f207b86cc48ef04e8d0b5d10e5f4acd8`（父 `76e585d2baf7c39aa10dc32f589100b75425b4ba`；门禁在该提交的干净工作树上实跑）
- generated_at: 2026-12-27T09:48:52Z → 2026-12-27T09:48:52Z（UTC）
- exit_code: 0
- sandbox: `sandbox-exec -p '(version 1) (deny network*) (allow default)'`

## 关键读数

- - 写入: 零（不落业务表、不写 audit_events、不进 IPC）
- - 六个业务表与 audit_events 行数: 0 → 0
- - 十个场景全部通过；事件流上限 100 生效；业务表与 audit_events 0 → 0

## 完整日志

```text

> trade-keel-desktop@0.1.0 drill:live-health
> node scripts/drill-live-health.mjs

# drill-live-health

- scope: 实盘/acct#17
- mode: 只读健康快照 + 可追踪告警 + 最后成功对账时间（纯进程内存）
- 写入: 零（不落业务表、不写 audit_events、不进 IPC）

## 1. 一致且新鲜
- level: healthy
- alerts: 0；green_safety_allowed: true
- last_successful_reconcile_at: 2026-12-27T00:00:00Z

## 2. 首次无历史
- last_successful_reconcile_at: null；has_reconcile_result: false
- green_safety_allowed: false（缺少结果不显示绿色「安全」）

## 3. 读取失败（断网）
- alerts: freshness/snapshot_time_invalid, connection/query_failed, completeness/rule_checks_not_evaluated
- level: unknown；green_safety_allowed: false

## 4. 数据过期
- alerts: freshness/snapshot_stale, completeness/rule_checks_not_evaluated
- level: unknown

## 5. 观测时间无效
- alerts: freshness/snapshot_time_invalid, completeness/rule_checks_not_evaluated
- level: unknown

## 6. 未知条目
- consistency 告警条数: 2（与 #65 unknowns[] 条数相等）
- 诊断 / 实体 / 文案逐条沿用 #65 同名字段
- level: unknown

## 7. 对账未实际执行
- alerts: completeness/rule_checks_not_evaluated
- level: unknown

## 8. 恢复重连
- level: healthy；green_safety_allowed: true
- last_successful_reconcile_at: 2026-12-27T00:00:40Z（≥ 断网前 2026-12-27T00:00:00Z）

## 9. 失败不清空历史
- last_successful_reconcile_at: 2026-12-27T00:00:40Z（保留断网前值）
- green_safety_allowed: false（历史成功时间存在 ≠ 当前安全）

## 10. 脱敏
- 注入：合成凭证 canary + 凭证形态字面量（只在进程内存中出现）
- 快照 / 告警 / 日志 canary 命中: 0
- 阳性对照命中: 1（证明零命中不是空转）

## 附：事件流容量上限
- 注入 120 次评估后 history 条数: 100（上限 100）

## 全场景不变式
- new_risk_allowed: false（全部场景）
- managed: false（全部场景）
- 六个业务表与 audit_events 行数: 0 → 0

## 结论
- 十个场景全部通过；事件流上限 100 生效；业务表与 audit_events 0 → 0
- 证据文件对凭证 canary 与凭证形态字面量零命中
(node:74166) ExperimentalWarning: SQLite is an experimental feature and might change at any time
(Use `node --trace-warnings ...` to show where the warning was created)
```
