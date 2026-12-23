# 策略 B v0.1 参数快照说明（REQ-T4-01 / 契约 §1）

- `rule_version`：`B-v0.1`
- `semantics_version`：`B-v0.1-contract-v1`
- `snapshot_id`：`B-v0.1-research-2040ff951dbca4d8`（以 `STRATEGY_B_SNAPSHOT_ID` 与测试复算结果为准）
- 产品回放默认参数状态：`pending_owner_decision`（`frozen: false`，`owner_decision_ref: null`，契约 v1 §1.1；代码不得自动生成冻结态）
- OWNER-DECISION 校验状态：`owner_confirmed` / `frozen: true`（owner 曾玉飞，2026-12-22；decision_ref 见 `OWNER-DECISION.json`）
- 分类：**研究快照基线、owner 已确认冻结（绑定本快照）**（全部参数均源自源文 §3.2「首版回测基线 v0.1」）；六项 owner 决定字段见 `OWNER-DECISION.json` 并逐项转录 owner 在 issue #55 的公开确认评论，研发、测试、ReviewBot 或验收结果不得改写。
- 可配置范围：**本快照固定，运行时不可覆盖**。参数对象以固定键顺序 `Object.freeze`；不读取环境变量、配置文件、IPC 或夹具单参数。任何参数或规则机制变更都必须新建规则版本与快照 id，不得原地改常量或重写历史样本结果。

## 逐项参数

| 键 | 默认值 | 来源章节 / 用途 | 分类 |
| :--- | :--- | :--- | :--- |
| `key_zone_timeframes` | `["1h","1d"]` | 源文 §3.2 / 契约 §2.2：高周期关键区来源 | 研究快照·owner 已确认冻结（绑定本快照） |
| `key_zone_sources` | `["confirmed_swing_high","confirmed_swing_low","previous_utc_day_high","previous_utc_day_low"]` | 源文 §3.2 / 契约 §2.2：关键位来源 | 研究快照·owner 已确认冻结（绑定本快照） |
| `swing_left_bars` | `3` | 源文 §3.2 / 契约 §2.1：摆动点左侧确认根数 | 研究快照·owner 已确认冻结（绑定本快照） |
| `swing_right_bars` | `3` | 源文 §3.2 / 契约 §2.1：摆动点右侧确认根数 | 研究快照·owner 已确认冻结（绑定本快照） |
| `swing_strict` | `true` | 源文 §3.2 / 契约 §2.1：严格比较，平高/平低不算摆动点 | 研究快照·owner 已确认冻结（绑定本快照） |
| `key_zone_atr_bar` | `"1h"` | 源文 §3.2 / 契约 §2.2：关键区宽度所用 ATR 周期 | 研究快照·owner 已确认冻结（绑定本快照） |
| `key_zone_atr_period` | `14` | 源文 §3.2 / 契约 §2.2：关键区宽度 ATR 回看 | 研究快照·owner 已确认冻结（绑定本快照） |
| `key_zone_width_atr_multiple` | `"0.25"` | 源文 §3.2 / 契约 §2.2：区域宽度 ±0.25×ATR(14,1h) | 研究快照·owner 已确认冻结（绑定本快照） |
| `entry_bar` | `"5m"` | 源文 §3.2 / 契约 §2.3–§2.4：背离、触发与入场周期 | 研究快照·owner 已确认冻结（绑定本快照） |
| `macd_fast` | `12` | 源文 §3.2 / 契约 §2.3：MACD(12,26,9) 快线 | 研究快照·owner 已确认冻结（绑定本快照） |
| `macd_slow` | `26` | 源文 §3.2 / 契约 §2.3：MACD(12,26,9) 慢线 | 研究快照·owner 已确认冻结（绑定本快照） |
| `macd_signal` | `9` | 源文 §3.2 / 契约 §2.3：MACD DEA 信号线 | 研究快照·owner 已确认冻结（绑定本快照） |
| `rsi_period` | `14` | 源文 §3.2 / 契约 §2.3：RSI(14) 仅用于辅助等级 | 研究快照·owner 已确认冻结（绑定本快照） |
| `volume_lookback_bars` | `20` | 源文 §3.2 / 契约 §2.3：量减弱中位数回看 20 根 | 研究快照·owner 已确认冻结（绑定本快照） |
| `volume_median_ratio` | `"0.9"` | 源文 §3.2 / 契约 §2.3：量 <0.9×20 根中位数（严格小于） | 研究快照·owner 已确认冻结（绑定本快照） |
| `fib_trigger_ratio` | `"0.236"` | 源文 §3.2 / 契约 §2.4：已收盘 5m 收盘价穿越 23.6% 触发 | 研究快照·owner 已确认冻结（绑定本快照） |
| `fib_first_target_ratio` | `"0.382"` | 源文 §3.2 / 契约 §2.4 / §2.6：38.2% 第一目标减原仓一半 | 研究快照·owner 已确认冻结（绑定本快照） |
| `fib_final_target_ratio` | `"0.667"` | 源文 §3.2 / 契约 §2.4 / §2.6：66.7% 余仓目标全平 | 研究快照·owner 已确认冻结（绑定本快照） |
| `invalidation_new_extreme` | `true` | 源文 §3.2 / 契约 §2.5：突破前再创新极值失效 | 研究快照·owner 已确认冻结（绑定本快照） |
| `invalidation_zone_leave_atr_multiple` | `"1"` | 源文 §3.2 / 契约 §2.5：收盘离开关键区超过 1×ATR(14,1h) 失效 | 研究快照·owner 已确认冻结（绑定本快照） |
| `wait_max_5m_bars` | `12` | 源文 §3.2 / 契约 §2.4–§2.5：第 12 根可触发，第 13 根无效 | 研究快照·owner 已确认冻结（绑定本快照） |
| `stop_atr_bar` | `"5m"` | 源文 §3.2 / 契约 §2.4：初始/移动止损缓冲周期 | 研究快照·owner 已确认冻结（绑定本快照） |
| `stop_atr_period` | `14` | 源文 §3.2 / 契约 §2.4：止损缓冲 ATR(14,5m) | 研究快照·owner 已确认冻结（绑定本快照） |
| `stop_atr_multiple` | `"0.2"` | 源文 §3.2 / 契约 §2.4 / §2.6：极值外 0.2×ATR(14,5m)，移动止盈同缓冲 | 研究快照·owner 已确认冻结（绑定本快照） |
| `max_stop_distance_ratio` | `"0.01"` | 源文 §3.2 / 契约 §2.4 / §4：止损距离 >1% 返回 `risk_stop_too_wide` | 研究快照·owner 已确认冻结（绑定本快照） |
| `default_risk_per_trade_rate` | `"0.005"` | 源文 §3.2 / 契约 §2.4 / §4：默认 0.5%×E，预算/最小量沿用既有 sizing | 研究快照·owner 已确认冻结（绑定本快照） |
| `first_target_reduce_fraction` | `"0.5"` | 源文 §3.2 / 契约 §2.6：38.2% 目标减原仓一半 | 研究快照·owner 已确认冻结（绑定本快照） |
| `trailing_swing_bars_left` | `3` | 源文 §3.2 / 契约 §2.6：余仓确认 5m 摆动点左侧根数 | 研究快照·owner 已确认冻结（绑定本快照） |
| `trailing_swing_bars_right` | `3` | 源文 §3.2 / 契约 §2.6：余仓确认 5m 摆动点右侧根数 | 研究快照·owner 已确认冻结（绑定本快照） |
| `trailing_atr_multiple` | `"0.2"` | 源文 §3.2 / 契约 §2.6：确认摆动点 ±0.2×ATR(14,5m) 移动止盈缓冲 | 研究快照·owner 已确认冻结（绑定本快照） |
| `breakeven_after_first_target` | `true` | 源文 §3.2 / 契约 §2.6：半仓确认后止损只收紧至扣费保本价或更紧 | 研究快照·owner 已确认冻结（绑定本快照） |
| `max_holding_bars` | `null` | 源文 §3.2 / 契约 §2.6：源文未给持仓时限，不自行增加时间退出 | 研究快照·owner 已确认冻结（绑定本快照） |

## owner 决定字段（Q3，已由 owner 确认）

`OWNER-DECISION.json` 为 owner 确认记录，字段逐项转录 owner 在 issue #55 的书面决定（comment 7976687311），绑定样例为 comment 7930101120：

- `status`：`owner_confirmed`
- `decision_owner`：曾玉飞（谁冻结）
- `decided_at`：2026-12-22（何时冻结）
- `approved_snapshot_id`：`B-v0.1-research-2040ff951dbca4d8`（采用本版本化快照）
- `approved_rule_version`：`B-v0.1`
- `approval_of_values`：`true`（批准本快照实际参数/规则版本）
- `binding_samples`：`https://github.com/zengyufei/trade-keel/issues/55#issuecomment-7930101120`
- `decision_ref`：`https://github.com/zengyufei/trade-keel/issues/55#issuecomment-7976687311`

字段定义与 fail-closed 校验逻辑见 `apps/desktop/src/trade/strategy-b-params.ts` 的 `evaluateOwnerDecision(record, snapshotId)`；`frozen` 仅由该纯函数推导，JSON 记录不含该键。

## 不可覆盖与复算

- `STRATEGY_B_RESEARCH_PARAMS_V01`、冻结数组及 `STRATEGY_B_PARAMETER_STATUS` 均 `Object.freeze`。
- `snapshot_id` 口径：`B-v0.1-research-` + `sha256Hex(canonicalJson({ semantics: STRATEGY_B_SEMANTICS_VERSION, params: STRATEGY_B_RESEARCH_PARAMS_V01 })).slice(0, 16)`。
- 证据包与每次回放输出均携带 `rule_version`、`semantics_version`、`snapshot_id`、`params` 与 `parameter_status`；测试通过或样例复算通过不代表收益、寻优或验收结论。owner 批准记录见 `OWNER-DECISION.json`，且仅绑定该快照、规则版本与所列样例。
