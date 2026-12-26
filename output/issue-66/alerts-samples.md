# #66 告警样例（十场景，脱敏）

来源：`npm run drill:live-health` 的 `logs/drill-alerts.json` 与 `logs/drill-snapshots.json`。全部为**本地合成**数据：账户号只以命名空间标签出现（`实盘/acct#17` = 模式名 + 账户号长度），实体标识取自 #65 合成数据集（`ord_live_local_0001` 等），无真实凭证、无价格、无数量。

告警字段口径：`category`（connection / freshness / consistency / completeness）、`diagnostic`（#65 既有标签 + 本层唯一的 `rule_checks_not_evaluated`）、`mode`、`occurred_at`（ISO 8601 UTC）、`entity`（无实体时固定串 `invalid`）、`detail`（固定文案）、`request_id`（追踪标识，不含凭证键名）。

## 场景 1 — 一致且新鲜（healthy）

无告警。`level=healthy`、`green_safety_allowed=true`、`last_successful_reconcile_at=2026-12-27T00:00:00Z`。

## 场景 2 — 首次无历史（unknown）

| category | diagnostic | entity | detail | request_id |
| --- | --- | --- | --- | --- |
| freshness | snapshot_time_invalid | invalid | 快照观测时刻不可解析或落在判定时刻之后 | drill-02-first |
| connection | query_failed | invalid | 实盘只读健康输入读取失败 | drill-02-first |
| completeness | rule_checks_not_evaluated | invalid | 交叉对账未实际执行 | drill-02-first |

`last_successful_reconcile_at=null`、`has_reconcile_result=false`、`green_safety_allowed=false`。

## 场景 3 — 读取失败（断网，unknown）

| category | diagnostic | entity | detail | request_id |
| --- | --- | --- | --- | --- |
| freshness | snapshot_time_invalid | invalid | 快照观测时刻不可解析或落在判定时刻之后 | drill-03-offline |
| connection | query_failed | invalid | 实盘只读健康输入读取失败 | drill-03-offline |
| completeness | rule_checks_not_evaluated | invalid | 交叉对账未实际执行 | drill-03-offline |

告警文案是**固定文案**：端口抛出的原始异常文本（含合成凭证 canary）**不出现**在 `detail`、快照与日志行中。

## 场景 4 — 数据过期（unknown）

| category | diagnostic | entity | detail | request_id |
| --- | --- | --- | --- | --- |
| freshness | snapshot_stale | invalid | 快照超出最大数据年龄 | drill-04-stale |
| completeness | rule_checks_not_evaluated | invalid | 交叉对账未实际执行 | drill-04-stale |

阈值取自 #65 的 `LIVE_SYNC_MAX_DATA_AGE_MS = 30_000`（**上界**：恰好 30_000 不判过期）。

## 场景 5 — 观测时间无效（unknown）

| category | diagnostic | entity | detail | request_id |
| --- | --- | --- | --- | --- |
| freshness | snapshot_time_invalid | invalid | 快照观测时刻不可解析或落在判定时刻之后 | drill-05-invalid-time |
| completeness | rule_checks_not_evaluated | invalid | 交叉对账未实际执行 | drill-05-invalid-time |

## 场景 6 — 未知条目（unknown）

一致性告警**逐条**沿用 #65 `unknowns[]` 的诊断 / 实体 / 文案，条数相等（2 = 2）：

| category | diagnostic | entity | detail | request_id |
| --- | --- | --- | --- | --- |
| consistency | entity_not_confirmed | ord_live_local_0001 | 实体未标记为已确认 | drill-06-unknowns |
| consistency | position_quantity_mismatch | pos_live_local_0001 | 持仓数量与关联成交不自洽 | drill-06-unknowns |

## 场景 7 — 对账未实际执行（unknown）

| category | diagnostic | entity | detail | request_id |
| --- | --- | --- | --- | --- |
| completeness | rule_checks_not_evaluated | invalid | 交叉对账未实际执行 | drill-07-incomplete |

`rule_checks_not_evaluated` 是**本层唯一新增的标签**：不进入 `LiveSyncDiagnostic`，不进入对外 `reason_code`。

## 场景 8 — 恢复重连（healthy）

无告警。`level=healthy`、`green_safety_allowed=true`、`last_successful_reconcile_at=2026-12-27T00:00:40Z`（≥ 断网前的 `2026-12-27T00:00:00Z`）。

## 场景 9 — 失败不清空历史（unknown）

| category | diagnostic | entity | detail | request_id |
| --- | --- | --- | --- | --- |
| freshness | snapshot_time_invalid | invalid | 快照观测时刻不可解析或落在判定时刻之后 | drill-09-offline-again |
| connection | query_failed | invalid | 实盘只读健康输入读取失败 | drill-09-offline-again |
| completeness | rule_checks_not_evaluated | invalid | 交叉对账未实际执行 | drill-09-offline-again |

`last_successful_reconcile_at` 仍为 `2026-12-27T00:00:40Z`（保留断网前的成功时刻），但 `green_safety_allowed=false`：**历史成功时间存在 ≠ 当前安全**。

## 场景 10 — 脱敏（unknown）

注入合成凭证 canary 与凭证形态字面量后，告警如下：

| category | diagnostic | entity | detail | request_id |
| --- | --- | --- | --- | --- |
| freshness | snapshot_time_invalid | invalid | 快照观测时刻不可解析或落在判定时刻之后 | req_health_dbe866eead0b4363 |
| connection | query_failed | invalid | 实盘只读健康输入读取失败 | req_health_dbe866eead0b4363 |
| completeness | rule_checks_not_evaluated | invalid | 交叉对账未实际执行 | req_health_dbe866eead0b4363 |

- 注入的 canary 与凭证形态字面量在快照 / 告警 / 日志中命中 **0**；
- 原始 `request_id` 含凭证键名，被改写为派生标识 `req_health_<sha256 前 16 位>`：不回显原文、不含凭证键名；
- 阳性对照命中 ≥ 1（证明零命中不是空转）。

## 附：事件流上限

连续 120 次评估（每次时刻不同）后，进程内事件流只剩 **100** 条（超出丢最旧）；同一次评估内告警按 `(category, diagnostic, entity, occurred_at)` 唯一，重复评估不产生重复条目。
