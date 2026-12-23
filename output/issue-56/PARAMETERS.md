# 策略 B v0.1 参数与 Q3 owner 门（#56 / REQ-T4-02，实现契约 v1 §1、§2.6）

- `rule_version`：`B-v0.1`
- `semantics_version`：`B-v0.1-contract-v1`
- `snapshot_id`：`B-v0.1-research-2040ff951dbca4d8`（由 `computeStrategyBSnapshotId()` 对 `canonicalJson({semantics, params})` 做 sha256 取前 16 位，测试内复算一致）
- 分类：**沿用 #55 owner 已确认快照（绑定本快照）**。本票**不自行冻结、不改参数、不自填新冻结时间**；任何参数或机制变化都必须由 ArchBot 出新版本契约/快照并重新走 Q3 决策门。
- 产品回放默认 `parameter_status`：`pending_owner_decision` / `frozen: false` / `owner_decision_ref: null`（`STRATEGY_B_PARAMETER_STATUS`，与 #55 一致；回放不自动升级为冻结）。
- OWNER-DECISION 校验：`owner_confirmed` / `frozen: true`（owner 曾玉飞，2026-12-22；记录见 `OWNER-DECISION.json`）。
- 可配置范围：**本快照固定、运行时不可覆盖**；参数对象固定键顺序 `Object.freeze`，不读环境变量、文件、IPC 或夹具单参数。

## 逐项参数（`STRATEGY_B_RESEARCH_PARAMS_V01`，沿用 #55）

| 键 | 默认值 | 用途 |
| :--- | :--- | :--- |
| `key_zone_timeframes` | `["1h","1d"]` | 高周期关键区来源 |
| `key_zone_sources` | `["confirmed_swing_high","confirmed_swing_low","previous_utc_day_high","previous_utc_day_low"]` | 关键位来源 |
| `swing_left_bars` | `3` | 摆动点左侧确认根数 |
| `swing_right_bars` | `3` | 摆动点右侧确认根数（确认时刻 = 中心右侧第 3 根收盘） |
| `swing_strict` | `true` | 严格比较，平高/平低不算 |
| `key_zone_atr_bar` | `"1h"` | 关键区宽度 ATR 周期 |
| `key_zone_atr_period` | `14` | 关键区宽度 ATR 回看 |
| `key_zone_width_atr_multiple` | `"0.25"` | ±0.25×ATR(14,1h) |
| `entry_bar` | `"5m"` | 背离/触发/入场周期 |
| `macd_fast` | `12` | MACD 快线 |
| `macd_slow` | `26` | MACD 慢线 |
| `macd_signal` | `9` | MACD DEA |
| `rsi_period` | `14` | RSI（辅助等级） |
| `volume_lookback_bars` | `20` | 量减弱中位数回看 |
| `volume_median_ratio` | `"0.9"` | 量 < 0.9×中位数（严格小于） |
| `fib_trigger_ratio` | `"0.236"` | 收盘穿越 23.6% 触发 |
| `fib_first_target_ratio` | `"0.382"` | 38.2% 第一目标 |
| `fib_final_target_ratio` | `"0.667"` | 66.7% 余仓全平 |
| `invalidation_new_extreme` | `true` | 突破前再创新极值失效 |
| `invalidation_zone_leave_atr_multiple` | `"1"` | 收盘离开关键区超 1×ATR(14,1h) 失效 |
| `wait_max_5m_bars` | `12` | 第 12 根可触发、第 13 根无效 |
| `stop_atr_bar` | `"5m"` | 止损缓冲周期 |
| `stop_atr_period` | `14` | ATR(14,5m) |
| `stop_atr_multiple` | `"0.2"` | 极值外 0.2×ATR |
| `max_stop_distance_ratio` | `"0.01"` | 止损距离 > 1% 拒绝 |
| `default_risk_per_trade_rate` | `"0.005"` | 默认 0.5%×E |
| `first_target_reduce_fraction` | `"0.5"` | 38.2% 减原仓一半 |
| `trailing_swing_bars_left` | `3` | 移动止损摆动左侧根数 |
| `trailing_swing_bars_right` | `3` | 移动止损摆动右侧根数 |
| `trailing_atr_multiple` | `"0.2"` | 移动止损缓冲 |
| `breakeven_after_first_target` | `true` | 首目标后保本 |
| `max_holding_bars` | `null` | 无持仓时限 |

> 逐项来源、分类与 `snapshot_id` 复算口径详见 `output/issue-55/PARAMETERS.md`；本票未修改任何参数值或规则机制。

## Q3 决策门（测试内校验）

- `evaluateOwnerDecision(#55 OWNER-DECISION.json, B-v0.1-research-2040ff951dbca4d8)` → `owner_confirmed` / `frozen=true` / `missing=[]` / `mismatch=[]`。
- `evaluateOwnerDecision` 对错快照、缺字段、自填 `frozen`、拒绝 `approval_of_values` 一律 fail closed 为 `pending_owner_decision` / `frozen=false`。
- 本票不产生新快照，不由研发或测试代填 owner 决定。
