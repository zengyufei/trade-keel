# 六类样本判定表（#38）

样本 JSON 位于 `samples/`，测试直接读取同一份文件断言，不手抄第二份期望值（`trade-time-gate-service.test.mjs` 与 `trade-strategy-a-entry.test.mjs`）。样本只含输入摘要与期望字段，脱敏、无路径与凭证。

| 样本 | 场景 | 期望（直读 JSON） | 覆盖测试 |
| :--- | :--- | :--- | :--- |
| S38-01 | 冬令时每日窗口（北京时间 04:45–05:15 内） | `blocked=true`、`reason='daily_window'`、`domain='time_window_blocked'`、`unlock_at_beijing='2026-01-13 05:15 +08:00'`、`clock_status='trusted'` | `A2/S38-01 冬令时每日窗口样本（直读 JSON）` |
| S38-02 | 夏令时窗口按 `America/New_York` 前移一小时 | 同上，`unlock_at_beijing='2026-07-14 04:15 +08:00'`；`calculateSchedule` 期望值不变 | `A2/A3/S38-02 夏令时窗口样本（直读 JSON）` |
| S38-03 | 北京时间周末锁定（周六 00:00–周一 00:00） | `reason='weekend_lock'`、同上领域码、`unlock_at_beijing='2026-01-19 00:00 +08:00'`；周末内不重复判定每日窗口 | `A2/S38-03 周末锁定样本（直读 JSON）` |
| S38-04 | 触发在窗外、交付在窗内（手动 / A / B） | 提交被拒 `daily_window` + `time_window_blocked`，`unlock_at_beijing='2026-12-17 05:15 +08:00'`；不补单；未成交入场单撤销、保护保留 | `#38 A5/S38-04`（直读本样本期望值：策略 A display_only、撤单释放占用）+ `#38/S58-04`（直读本样本期望值：策略 B display_only、撤 strategy_b 入场单、swing 10→0、零新意图零成交）+ `#38 S38-04 保护保留`（会话 `refreshTimeGate` 只撤目标入场单，保护行与 reduce-only 单逐列不变） |
| S38-05 | 时钟缺失/未知来源/过期/超前/同步不健康/偏差超限/同步过旧/日程异常 | 全部 `blocked=true`、`reason='clock_unavailable'`、`domain='unknown_state_reconcile_required'`、`unlock=null`、`clock_status='unavailable'`；不为候选推算解锁 | `A8/S38-05 时钟不可信与日程异常一律 fail closed（直读 JSON 用例）` |
| S38-06 | 显式关闭后窗口内提交，再恢复启用 | 关闭：`blocked=false`、`reason='disabled'`、`domain=null`、`unlock=null`；恢复：窗口内重新拒绝；两次 `config.change` 各一条；失败注入状态与审计不变 | `A10/S38-06`、`A10 开关`、`A10 关闭后手动新增风险放行` |

## 补充不变量

- 三个入口（手动新增风险、策略 A、策略 B）读同一 `TimeGateResult`；阻断时的 `reason` / `domain_code` / `unlock` 一致。
- 降险路径（手动撤单、平仓、`reduce_only`、A/B 退出）不进门禁；阻断分支永不进入。
- 策略 A/B 阻断沿用既有 `cancelPendingEntries`：只撤 `reduce_only=0` 且无交易所单号的待成交单；仅对 `source` 与本策略匹配的意图释放占用。`reduce_only=true` 或 payload 未声明 `reduce_only`（未知，fail closed）的单不撤；本返工用这两类手动单证明非入场单不被误伤。
- 宿主 `refreshTimeGate` 只撤手动来源入场单，保留保护行与降险单；策略来源由各自入口既有取消路径处理，不另算预算释放。
- 样本未覆盖 `demo` / `live`：本票不接其时钟证据，缺证据即 fail closed（见 `KNOWN-ISSUES.md`）。
