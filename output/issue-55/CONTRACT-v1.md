# trade-keel #55 实现契约 v1（策略 B v0.1 规则与待冻结参数基线，REQ-T4-01）

- 状态：生效，供 BackendBot 实现、ReviewBot 独立复核。
- 基线：`origin/main = b955522a5086a97b5344c5080f6066c1e11839c4`（#63 合并后）。
- 依据：issue #55 正文与准入评论 `issuecomment-7929864349`；`交易策略与产品方案.md` §3.2（原文为准）；`docs/requirements/01-requirements-by-sequence.md` REQ-T4-01、§7.3、§9 Q3；`docs/architecture/t2-execution-contract.md` §2、§5、§6、§7、§9.2、§9.3、§10.1、§11、§12、§13；既有 `strategy-a-v01.ts` / `strategy-a-v02.ts`、`same-coin-priority.ts`、`sizing.ts`、`rounding.ts`、`protection.ts`、`exit-plan.ts`、`r-trade.ts`、`sandbox-*`。
- 范围：在隔离的确定性沙盘回放中实现策略 B v0.1 规则链（关键区、背离、触发、失效、风险退出）与不可变研究参数快照；仅使用既有本地 SQLite 端口/沙盘撮合原语与受控行情样本。
- 明确不做：不做参数寻优、不宣称有已验证收益、不自行把参数写成已批准/已冻结；不接真实账户或交易所写接口；不新增 IPC、不改 schema/迁移、不改 renderer；不做 B 证据解释界面（#57/REQ-T4-03）、不做 A/B 共用预算账本与唯一开仓所有者接线（#58/REQ-T4-04）、不做 AI/T8、不部署发布。
- 本票与 #56 边界：#55 必须把无未来函数、确认延迟、报价成交作为接口与必测断言交付；#56 在其上做独立前缀性质/时序验证，不另建一套引擎。
- 领域码：不新增任何 §9.2 码。规则不成立、失效、降级等属于决策/过程原因（`StrategyBDecisionReason` / `rule_trace`），**不是领域码，不得写入 `reason_code` 或审计 `reason_code`**。`rejection_reason` 只允许既有 §9.2 码。

## 1. 不可变参数快照与 owner 决策门（Q3）

### 1.1 代码锁定方式

新增 `apps/desktop/src/trade/strategy-b-params.ts`：

- `STRATEGY_B_RULE_VERSION = 'B-v0.1'`。
- `STRATEGY_B_SEMANTICS_VERSION = 'B-v0.1-contract-v1'`（本契约固定的判定机制；变更即新版本）。
- `STRATEGY_B_RESEARCH_PARAMS_V01 : Readonly<StrategyBParams>`：以固定键顺序 `Object.freeze` 的单一参数对象，禁止环境变量、配置文件、IPC 或夹具覆盖单个参数。
- `snapshot_id = 'B-v0.1-research-' + sha256Hex(canonicalJson({ semantics: STRATEGY_B_SEMANTICS_VERSION, params: STRATEGY_B_RESEARCH_PARAMS_V01 })).slice(0, 16)`。`canonicalJson` 为递归按键名升序、无额外空白的 JSON；`sha256Hex` 复用 `protection.ts` 的纯 TS 实现。
- 每次回放输出与证据包都携带 `rule_version`、`semantics_version`、`snapshot_id`、`params` 与 `parameter_status`。参数或任一机制改动必须新建规则版本与快照 id，不得修改旧快照或重写历史样本结果。
- `parameter_status` 默认恒为：
  `{ state: 'pending_owner_decision', frozen: false, owner_decision_ref: null }`。
  代码不得自动生成 `frozen: true`；只有 Evidence 的 owner 决定记录通过纯函数校验且引用本 `snapshot_id` 时才可在验收包显示 `owner_confirmed`，产品回放默认仍如实显示研究快照。

### 1.2 参数对象（全部为源文 §3.2 的“首版回测基线 v0.1”，研究快照、未冻结）

| 键 | 值 | 来源/用途 |
| :--- | :--- | :--- |
| `key_zone_timeframes` | `["1h","1d"]` | 高周期关键区来源 |
| `key_zone_sources` | `["confirmed_swing_high","confirmed_swing_low","previous_utc_day_high","previous_utc_day_low"]` | 关键位来源 |
| `swing_left_bars` / `swing_right_bars` | `3` / `3` | 所有周期摆动点确认 |
| `swing_strict` | `true` | 严格比较，平高/平低不算 |
| `key_zone_atr_bar` / `key_zone_atr_period` / `key_zone_width_atr_multiple` | `"1h"` / `14` / `"0.25"` | 区域宽度 `±0.25×ATR(14,1h)` |
| `entry_bar` | `"5m"` | 入场/背离/触发周期 |
| `macd_fast` / `macd_slow` / `macd_signal` | `12` / `26` / `9` | MACD(12,26,9)，DIF 硬条件 |
| `rsi_period` | `14` | RSI(14) 仅辅助等级 |
| `volume_lookback_bars` / `volume_median_ratio` | `20` / `"0.9"` | 量减弱辅助等级 |
| `fib_trigger_ratio` | `"0.236"` | 已收盘 5m 收盘价穿越触发 |
| `fib_first_target_ratio` | `"0.382"` | 第一目标减半 |
| `fib_final_target_ratio` | `"0.667"` | 余仓目标全平 |
| `invalidation_new_extreme` | `true` | 突破前再创新极值失效 |
| `invalidation_zone_leave_atr_multiple` | `"1"` | 离开关键区超过 `1×ATR(14,1h)` 失效 |
| `wait_max_5m_bars` | `12` | 等待窗口 |
| `stop_atr_bar` / `stop_atr_period` / `stop_atr_multiple` | `"5m"` / `14` / `"0.2"` | 初始/移动止损缓冲 |
| `max_stop_distance_ratio` | `"0.01"` | 价格距离超过 1% 跳过 |
| `default_risk_per_trade_rate` | `"0.005"` | 数量按既有风险规则，默认 `0.5%×E` |
| `first_target_reduce_fraction` | `"0.5"` | 38.2% 目标减原仓一半 |
| `trailing_swing_bars_left` / `trailing_swing_bars_right` | `3` / `3` | 余仓确认摆动点 |
| `trailing_atr_multiple` | `"0.2"` | 移动止盈缓冲，取确认处最新 ATR(14,5m) |
| `breakeven_after_first_target` | `true` | 半仓确认后止损只收紧至扣费保本价或更紧 |
| `max_holding_bars` | `null` | 源文未给持仓时限，不自行增加时间退出 |

### 1.3 字段分类与验收包展示

- **研究快照基线、不冻结**：上表全部参数值及源文规则给出的阈值；界面/证据标注“研究快照·未冻结（源自 §3.2）”，不得出现“已验证最优/已批准默认”。
- **待 owner 决策（Q3）**：`decision_owner`（谁冻结）、`decided_at`（何时冻结）、`approved_snapshot_id`（采用哪份版本化快照）、`approved_rule_version`、`approval_of_values`（是否批准本快照实际参数/规则版本）、`binding_samples`（绑定哪些验收样例）。这些字段不得由研发、测试、ReviewBot 或验收结果代填。
- **验收包拒绝口径**：
  - `strategy-b-params.ts` 导出纯函数 `evaluateOwnerDecision(record, snapshotId)`，返回 `{ state: 'pending_owner_decision' | 'owner_confirmed', frozen: boolean, missing: readonly string[], mismatch: readonly string[] }`；不读环境变量/时钟/文件，不接受部分字段默认通过。
  - `output/issue-55/OWNER-DECISION.json` 初始固定为 `{ "status": "pending_owner_decision", "decision_owner": null, "decided_at": null, "approved_snapshot_id": null, "approved_rule_version": null, "approval_of_values": null, "binding_samples": [], "decision_ref": null }`，并在 `README.md` 顶部醒目标注“**待 owner 决策：参数未冻结，本票不得宣称参数已批准或验收通过**”。`decision_ref` 必须是 issue #55 评论或等价 owner 书面决定的可核对引用（URL/ID），不得填写研发自述。
  - 仅当存在 owner 在 issue #55 或等价 owner 书面渠道的明确决定引用，且 `status='owner_confirmed'`、六项决策字段齐全、`approved_snapshot_id` 与本快照 id 完全一致、`approved_rule_version='B-v0.1'`，校验函数才返回 `owner_confirmed`；任一缺失、错配或仅测试通过均返回 `pending_owner_decision`（fail closed），验收包必须显示待决策且不得宣称通过。
  - 若 owner 选择修改任何参数或机制：停止当前快照验收，由 ArchBot 出新版本契约/快照并重新复核，不得原地改常量或绕过快照 id。

## 2. 规则链与代码归属

新增纯 TypeScript 领域文件（均不得 import Electron/Node API、不得读环境变量/时钟/网络）：

1. `apps/desktop/src/trade/strategy-b-params.ts`：参数、快照 id、参数状态与 owner 决定校验。
2. `apps/desktop/src/trade/strategy-b-indicators.ts`：只使用既有 `indicators/ema.ts`、`indicators/atr.ts` 的原语实现 MACD/RSI/摆动点/量中位数辅助；200 根连续已收盘 K 线 warm-up 约定与既有指标一致；不足/未收盘/缺口返回 `observable_only`，不静默少算。指标值可用 IEEE754 number，但价格/数量/量比较与一切下单数值必须用 `Decimal`；指标值不得进入下单 Decimal 路径。
3. `apps/desktop/src/trade/strategy-b-v01.ts`：确定回放引擎、输出、原因与复用沙盘执行/保护/退出原语。
4. `apps/desktop/src/trade/index.ts`：仅追加导出上述公开 API。

### 2.1 指标与摆动点

- EMA 首 N 个 close 简单平均初始化后 `2/(N+1)` 递推；ATR(14) 首 14 个 TR 均值后 Wilder（沿用既有实现，不复制公式）。`ATR(14,1h)` 取当前已收盘 5m 时点之前最近一根已收盘 1h K 线的值；`ATR(14,5m)` 取触发/确认 5m K 线处的值。
- MACD(12,26,9)：`DIF = EMA12(close) − EMA26(close)`；`DEA = EMA9(DIF)`（以首 9 个已定义 DIF 的简单平均初始化）；`hist = DIF − DEA`。背离只比较极值中心 K 线处的 `DIF`。
- RSI(14)：Wilder 平滑；首值取前 14 个涨跌幅均值；无涨且无跌时 RSI=50；仅作辅助等级。
- 摆动点（1h、1d、5m 同一口径）：中心 K 线 `high` 严格大于左右各 3 根已收盘 K 线的 `high` 为摆动高点；`low` 严格小于左右各 3 根的 `low` 为摆动低点；平高/平低不算。中心索引 `c` 的确认时刻固定为 `c+3` K 线的 `close_time`，**确认前不得使用，不得回填到中心时刻**。所有计算只读 `close_time <= 当前评估时点` 的 `closed` K 线；`provisional` 忽略。

### 2.2 关键区（1h / 1d）

- 区域来源：
  - 1h 已确认摆动低点/高点（当日/历史已收盘 1h K 线）；
  - 1d 已确认摆动低点/高点（UTC 日线）；
  - 最近一个已收盘 UTC 日线的 `high` / `low`（前一日高低点），仅在随后当前 UTC 日有效，跨日后替换。
- 方向：做多只匹配支撑区（来源为摆动低点或前一日 low）；做空只匹配阻力区（来源为摆动高点或前一日 high）。
- 宽度：区域在 `available_at`（摆动确认收盘时刻；前一日高低点在当日首根 1h/5m 可评估时点）以当时最近已收盘 1h 的 ATR(14,1h) 计算并**冻结**：`w = 0.25 × ATR(14,1h)`，`[center − w, center + w]`。记录 `source`, `source_time`, `confirm_time`, `available_at`, `atr_1h`, `lower`, `upper`。
- 可用性：`zone.available_at <= 5m 极值中心 K 线 close_time` 才可用于该极值；之后一直有效到回放结束（前一日高低点区仅当日）。同一极值匹配多个区时，按 `|extreme − center|` 最小 → `available_at` 最新 → 稳定字符串键字典序最小选定，并写 trace。

### 2.3 5m 背离与信号等级

- 维护按确认时间排序的 5m 已确认同型摆动点。对新的 5m 摆动低点（做多）比较**紧邻前一个有效已确认摆动低点**；摆动高点（做空）同理。前一个极值必须 DIF 已定义，否则不跳过它去找更早极值，直接不构成背离（fail closed）。
- 底背离（做多）：`新 low < 前 low` 且 `DIF_新 > DIF_前`；顶背离（做空）：`新 high > 前 high` 且 `DIF_新 < DIF_前`。任一相等不算背离。**MACD 背离是硬条件，没有它不得形成 setup、不得入场。**
- 辅助等级（只提高等级，不替代 MACD）：
  - RSI 同向背离：做多 `RSI_新 > RSI_前` 且价格新低；做空 `RSI_新 < RSI_前` 且价格新高（两处 RSI 必须已定义）。
  - 成交量减弱：新极值中心 K 线成交量 `<` 前极值中心 K 线成交量，且 `< 0.9 × median(新极值中心 K 线之前 20 根已收盘 5m 成交量)`；中位数为第 10/11 小值均值，用 Decimal 严格比较，等于阈值不算减弱。
  - `signal_grade` 枚举：`macd_only` / `macd_plus_rsi` / `macd_plus_volume` / `macd_plus_rsi_volume`；证据逐项输出对应时间、价格、DIF、RSI、成交量与阈值。
- Setup 形成条件（全部满足）：新极值中心 K 线价格（做多 low / 做空 high）落在选定关键区 `[lower,upper]` 内（含边界）；关键区在该中心 K 线收盘时已可用；与前一极值构成 MACD 背离。形成时刻 = 确认时刻 = 中心右侧第 3 根 5m 的 `close_time`；此前输出 `waiting_trigger` 或根本无 setup。

### 2.4 Fibonacci 锚点、触发与失效

- 锚点：
  - 做空（顶背离）：在两极值中心 K 线之间（含两端）所有已收盘 5m 中取最低 `low` 为 `0%`（`A`），新极值 `high` 为 `100%`（`B`），`range = B − A`；`level(r) = B − r × range`。
  - 做多（镜像）：同区间取最高 `high` 为 `A`，新极值 `low` 为 `B`，`range = A − B`；`level(r) = B + r × range`。
  - `r = 0.236 / 0.382 / 0.667`；23.6% 为触发阈值，38.2% 与 66.7% 为锁定目标价。触发阈值用 Decimal 原值比较；目标价按 tick 向有利方向取整（做多 `ceilToGrid`，做空 `floorToGrid`），下单前锁定，不随行情改线。
- 等待与触发：确认后从**下一根**已收盘 5m 起算第 1–12 根（第 12 根可触发）。做多：前一根 5m `close <= 23.6%阈值` 且当根 `close > 阈值`；做空：前一根 `close >= 阈值` 且当根 `close < 阈值`。只看收盘价，影线穿越不算。
- 每根等待 K 线先判失效再判触发：
  1. 再创新极值：做多当根 `low < 背离极值 low`，做空当根 `high > 背离极值 high` → `invalidated_new_extreme`。
  2. 离开关键区：做多当根 `close < zone.lower − 1 × ATR(14,1h)当前值`，做空当根 `close > zone.upper + 1 × ATR(14,1h)当前值`（严格大于）→ `invalidated_left_key_zone`；ATR 取该 5m 收盘时最近已收盘 1h 值。
  3. 第 12 根仍未触发 → 在第 12 根收盘记为 `invalidated_wait_timeout`（第 13 根不再有效）。
- 失效后结束该 setup 并继续扫描后续 K 线；新合格 setup 可替换仍在等待的旧 setup（trace `replace_setup:<time>`）。首次触发后锁定本轮唯一入场机会，不再扫描新信号。无信号收尾反映最后一个 setup/事件，历史过程保留在 `rule_trace`。

### 2.5 入场、止损与数量

- 触发后信号时间：`trigger_close_time`；`submit_time = trigger_close_time + submit_offset_seconds`（默认 1s，夹具可配）。`submit_time − trigger_close_time >= 30s` → `intent_expired`；触发或提交时点命中 `blocks` 事实 → `time_window_blocked`（沿用既有时间禁入语义，不新增时间规则）。
- 止损：做多 `S_raw = 背离极值 low − 0.2 × ATR(14,5m)触发时值`；做空 `S_raw = 背离极值 high + 0.2 × ATR(14,5m)`；用 `roundStopPrice` 向风险不利方向取 tick。
- `P_plan` 与限价：沿用策略 A 既有规则，以触发 5m `close` 为 `C`：`buildBuyLimitPrice`（`C×1.001` 向下 tick）/`buildSellLimitPrice`（`C×0.999` 向上 tick）。**信号 close 不是成交价**。
- 数量与拒单：调用既有 `planEntry`；风险比例默认取 `default_risk_per_trade_rate = 0.005`，仓位/预算/总风险/可成交余额输入由夹具显式提供；价格距离用取整后 `S` 与 `P_plan`，超过 1% 由既有 `risk_stop_too_wide` 拒绝（不缩量、不缩窄止损）；`short` 现货由既有 `short_not_supported` 拒绝；其余尺寸/权限/预算码全部沿用 `sizing.ts` 现有码。
- 同币占用：入场前用既有 `readSameCoinOccupancy` 读取 `(mode, account_id, base_ccy)`；`occupied=true`（已有任何归属的持仓或未对清增风险意图，现货与永续同基础币合计）时拒绝，`rejection_reason='duplicate_intent'`，不叠仓、不改变既有归属判定。B 意图 payload 写 `strategy_version:'B-v0.1', source:'strategy_b'`；本票不改 `same-coin-priority.ts`，不实现 A/B 优先级或唯一开仓所有者（#58），既有 REQ-T2-13 / v0.2 优先于 v0.1 语义保持不变。
- 报价与撮合：提交时点取 `event_time <= submit_time` 的最近 `ReplayQuote`，年龄须 `0..2s`，过期/缺失按既有 `stale_market_data` 或 NOT RUN 处理；可成交方向（做多 ask / 做空 bid）缺失不猜价；价格超出限价 → `exchange_rejected`。成交只经既有 `SandboxExecutor` 按该报价的 `reference_price/fill_plan/slippage_rate` 撮合，经 `ProtectionManager.ensure` 建初始保护并核对确认；入场回报未对清/保护未确认沿用既有门拒绝与 `protection_unconfirmed` / 未知态码，不入场。

### 2.6 风险退出与数量幂等

- 入场成交确认后锁定 `Q0`（真实确认成交量）与初始止损；不设持仓时限。
- 只在入场成交后的报价事件（按 `event_time` 升序分组）评估退出，全部使用既有 `SandboxExecutor` reduce-only 执行与 `reconcileFills` 对账；退出可成交方向为做多 bid / 做空 ask，缺失或未对清不补单、不猜价。
- 每次报价事件顺序：
  1. 若 38.2% 半仓已确认完成，先用 `computeRTrade` + `feeBreakevenPrice`（既有 §7.3 原语，输入实际成交均价、初始止损、费率、资金费）把止损只收紧到扣费保本价；再用入场成交后中心 K 线起、截至当前事件已确认的最近 5m 摆动点计算候选：做多 `摆动低点 − 0.2×ATR(14,5m)`，做空 `摆动高点 + 0.2×ATR(14,5m)`（ATR 取右侧第 3 根确认处值，用 `roundStopPrice`）。候选必须比当前止损更紧且位于最新成交价正确一侧，只收紧不放宽；拒绝不写库。
  2. 止损触发：做多可成交价 `<= current_stop`，做空 `>=` → 全平剩余仓位。
  3. 66.7% 最终目标触发（可成交价达到锁定目标）优先于首次半仓：直接全平剩余仓位，不发第一次减半。
  4. 38.2% 首次目标触发且半仓计划未完成：按 `planFirstTargetQuantity(Q0, spec)` 原量基数计算本次减半（向下取交易单位；低于最小量但整仓可交易时按既有规则整仓全平；不可交易只记零头）。半仓确认完成后不再重复减半。
  5. 同一报价事件同时命中止损与任一目标：**先止损**，输出 `same_bar_stop_first=true`（独立布尔过程标记，非领域码）；同时命中 38.2% 与 66.7% 时按第 3 步直接全平。
- 余仓最终目标 66.7% 与移动止损/初始止损任一触发即全平剩余仓位，无额外时间退出。
- 缩量幂等：沿用 `planFirstTargetQuantity` / `planFullExitQuantity` / `trimFillPlanToQuantity` / `reconcileFills` 与既有零头口径；同一计划存在未完成/未对清订单时只补确认缺量，不新建第二张同计划单；重复报价事件/重放不得重复减半或超卖；整仓低于最小量按 close-only/reduce-only 收尾或列零头。退出计划状态可用既有 `exit_plans` 表记录（`time_limit_at` 为 `NULL`，不改 schema）；权威事实仍是订单/成交对账。
- 同根报价冲突/先止损口径沿用 T2 契约 §7、§11；所有退出输出 `kind`（`stop_loss` / `trailing_stop` / `first_target_38_2` / `final_target_66_7`）、结果、订单、计划量、已确认量、零头与原因。

## 3. 接口、输出与原因层次

- 输入 `StrategyBReplayFixture`：`sample_id`、`scope`、`instrument`、`candles: { '5m': readonly BReplayCandle[]; '1h': ...; '1d': ... }`（`BReplayCandle` 沿用 `ReplayCandle` 且 5m 必填十进制 `volume` 字符串）、`quotes: readonly ReplayQuote[]`、`blocks?`、`submit_offset_seconds?`、`direction: 'long'|'short'`、`sizing`（与 A 同结构，显式提供 E/预算/风险余量/余额/产品）、`database: TradeSqlPort`。夹具使用独立新 SQLite 库与独立 `sample_id`，不得复用生产库或读真实凭证。
- 输出 `StrategyBReplayOutput`（不可变、可 JSON 序列化、确定性）：`sample_id`, `rule_version`, `semantics_version`, `snapshot_id`, `parameter_status`, `params`, `conclusion` (`PASS`/`NOT RUN`), `state` (`waiting_trigger`/`triggered`/`entry_reconciled`/`managing_position`/`completed`/`invalidated`/`ended`), `signal: BSignal|null`（含关键区、两极值、MACD/RSI/量证据、grade、锚点 A/B、23.6/38.2/66.7 价位、止损、限价、时间）、`invalidation`（type/time/bar）、`decision_reasons: readonly BDecisionReason[]`、`rejection_reason: §9.2码|null`、`entry`（同 A 输出结构）、`exits`、`same_bar_stop_first`、`trailing_moves`、`dust`、`rule_trace`、`not_run_reasons`、`database_dump`。
- `BDecisionReason`（决策/过程原因，显式类型名与注释标明**非领域码**）：至少覆盖 `observable_only`, `no_key_zone_touch`, `no_confirmed_extreme_in_key_zone`, `no_macd_divergence`, `rsi_divergence_absent`, `volume_weakening_absent`, `waiting_trigger`, `triggered`, `invalidated_new_extreme`, `invalidated_left_key_zone`, `invalidated_wait_timeout`, `superseded_by_newer_setup` 等。输出必须能逐项说明为何无信号/触发/失效/拒单；不得输出胜率或无据收益结论。
- `rule_trace` 继续使用 `<动词>:<参数>` 流水（如 `swing_confirm:...`, `zone:...`, `divergence_bottom:...`, `setup_confirm:...`, `invalidate:...`, `signal:...`, `submit:...`, `grade:...`）；不是领域码、不写 `reason_code`。

## 4. 与既有策略 A / 账户基线衔接

- 复用而非重建：`Decimal`、`indicators/ema.ts`/`atr.ts`、`rounding.ts`、`planEntry`、`SandboxExecutor`、`SandboxMatch`、`ProtectionManager`、`Recovery`/`TradeSession` 只用只读/既有端口、`planFirstTargetQuantity`/`planFullExitQuantity`/`trimFillPlanToQuantity`/`reconcileFills`、`computeRTrade`/`feeBreakevenPrice`、`readSameCoinOccupancy`、`ReplayQuote`/报价新鲜度/限价/撮合与证据导出方式。
- 不修改策略 A 回放行为、不改 `same-coin-priority.ts` 的 A 归属/优先级判定、不改 `sizing.ts`/`time-gate.ts`/`indicators/*` 既有输出；本票不把 B 接入主进程、IPC、共享账户账本、A/B 唯一开仓所有者或产品授权接线（#58），不新增跨策略优先级规则。B 在独立夹具作用域内只按既有同币占用键阻止叠仓，因此与 REQ-T2-13 不冲突。
- 数据迁移：无新增表/列/配置/迁移脚本；`output/issue-55/README.md` 的“配置迁移”写明不适用及理由。若实现发现必须改 schema/IPC/共享文件或需要新增领域码，停止并回报 ArchBot，不得自行扩展。

## 5. 无未来函数与信号时序（接口与必测断言）

- 可选 K 线只取 `state='closed'`；所有决定只依赖 `close_time <= 决策时点` 的数据，未来 K 线不得影响任何前缀决定。摆动点确认时间固定中心右侧第 3 根收盘；`setup_confirm_time`、`trigger_close_time`、`submit_time`、`fill_time` 分开输出并可核对，信号不得回填到极值中心。
- 前缀性质：同一历史前缀截断运行与追加未来 K 线后运行，在截断时点前已产生的 setup/触发/失效/入场/退出决定逐项一致；不足右侧 3 根或未收盘只等待/不读取后续。
- 回放成交不直接取信号收盘价：入场必须由提交时点报价经 `SandboxExecutor` 撮合，测试样本让报价与信号 close 明显不同并断言成交均价来自报价/滑点模型；确认延迟（右侧 3 根）、费用、滑点按既有模型计入。

## 6. 必测断言与 REQ-G-06 证据包

### 6.1 自动化测试（`apps/desktop/test/`，真实可执行断言）

必含文件：`strategy-b-fixtures.mjs`、`trade-strategy-b-indicators.test.mjs`、`trade-strategy-b-params.test.mjs`、`trade-strategy-b-v01.test.mjs`。fixtures 全部为受控合成数据，无真实行情直连/凭证。

至少断言：
1. 指标：MACD/RSI/ATR 与 hand 可复算前缀一致；未收盘/缺根/窗口不足返回 `observable_only`；未来 K 线不改变历史值。
2. 摆动点：严格 3+3，平高/平低不确认；右侧第 3 根收盘前无 setup，确认后才可用。
3. 关键区：1h/1d 已确认摆动点与前一日高低点三类来源、宽度 `±0.25×ATR(14,1h)` 冻结、确认前不可用、方向过滤与多区选择确定。
4. 背离：底/顶背离长空镜像、价格/DIF 相等不算；**无 MACD 背离即使 RSI 与量都满足也不得形成 setup/入场**；RSI/量等级各自与组合可核对；量 `<0.9×20 根中位数` 的严格边界（等于不算）。
5. Fibonacci：多空锚点 `0%/100%` 镜像、23.6/38.2/66.7 价位可复算；仅收盘穿越 23.6 触发，影线穿越不触发；第 12 根可触发、第 13 根无效。
6. 失效：再创新极值、收盘离开区超 1×ATR、等待超 12 根三种各有样本；失效先于同根触发；失效后可继续扫描新 setup。
7. 入场与风控：止损取整与 `0.2×ATR(14,5m)`；距离 >1% 返回 `risk_stop_too_wide` 且无数量；0.5%E 默认与预算/最小量拒绝沿用既有 sizing；做空现货 `short_not_supported`；`intent_expired`、`stale_market_data`、`time_window_blocked`、既有持仓/意图 `duplicate_intent` 各有样本；成交价不等于信号 close。
8. 退出：38.2% 按原 Q0 半仓（含 dust/min 整仓全平）、66.7% 余仓全平、半仓后扣费保本价只收紧、确认 5m 摆动点/ATR 移动只收紧不放宽、同一报价事件止损先于目标置 `same_bar_stop_first`、同时到 66.7 直接全平不重复减半、部分成交/重复报价不重复下单且缩量幂等、无持仓时限。
9. 无未来函数与确定性：截断前缀/追加未来 K 线前缀决定一致；同一输入同一参数快照在同一新库多次回放输出 JSON 深相等。
10. 参数门：`snapshot_id` 固定可复算；每个输出带 `rule_version/snapshot_id/parameter_status`；未提供/缺字段/错快照/自填已冻结的 owner 记录一律判 `pending_owner_decision`；参数对象无环境变量/夹具覆盖；证据包 OWNER-DECISION 初始为 pending 且 README/测试禁止宣称已冻结或验收通过。
11. 既有回归：`npm test` 全套通过，A v0.1/v0.2、same-coin-priority、sizing/exit 既有测试无改动通过；证明未新增 IPC/schema/迁移（文件清单检查）。

### 6.2 验收包 `output/issue-55/`（REQ-G-06）

必须包含并可复现：
- `README.md`：顶部“待 owner 决策”标注；实际运行/验证命令与结果；配置迁移“不适用+理由”；演示步骤（如何运行测试与查看样本输出）；测试摘要（总数/通过/失败/跳过及关键断言）；已知问题；本版不做清单（链接 REQ-T4-02/03/04 与本票明确不做）；脱敏声明。
- `CONTRACT-v1.md`：本契约副本。
- `PARAMETERS.md`：逐项列来源章节、默认值、可配置范围（本快照固定、运行时不可覆盖）、分类（研究基线未冻结 / 待 owner 决策字段）、`snapshot_id`。
- `OWNER-DECISION.json`：初始 pending 记录（字段见 §1.3），与校验脚本/测试绑定；无真实 owner 决定时保持 pending。
- `SAMPLES.md` + 可复算样本（JSON/脚本）：产§3.2 每条硬条件/辅助/失效/风控退出各映射到样本 id、输入 K 线/报价摘要、断言与输出；尤其覆盖无 MACD 不入场、做多做空镜像、量 90% 中位数、第 12/13 根、三类失效、止损 1%、半仓/66.7/移动/缩量幂等、无未来前缀测试。
- `TEST-RESULTS.md`（脱敏输出）与 `OWNER-DECISION` 校验结果：任何“已冻结/验收通过”声明若缺少匹配 owner 记录必须由校验失败并保留 pending 状态。
- 脱敏：仅合成样本，不读取/输出/提交/打包真实凭证，不写绝对路径、密钥、账户隐私；日志/错误栈脱敏。

## 7. 写入边界（串行/并行）

- **BackendBot（唯一实现者，持有唯一集成分支/PR）**：只可写
  - 新增 `apps/desktop/src/trade/strategy-b-params.ts`、`strategy-b-indicators.ts`、`strategy-b-v01.ts`；
  - `apps/desktop/src/trade/index.ts`（仅追加导出）；
  - `apps/desktop/test/strategy-b-fixtures.mjs`、`trade-strategy-b-*.test.mjs`；
  - `output/issue-55/**`。
  不得改既有 `strategy-a-*`、`same-coin-priority.ts`、`sizing.ts`、`time-gate.ts`、`rounding.ts`、`protection.ts`、`exit-plan.ts`、`r-trade.ts`、`sandbox-*`、`indicators/*` 既有文件、schema/migrations、`src/main/**`、`src/renderer/**`、受保护文档（`docs/architecture`、`docs/requirements`、`docs/adr`、`contracts`、`AGENTS.md`、`GLOSSARY.md`）及任何凭证文件。
- **FrontendBot**：本票无界面/IPC 切片（#57 负责信号解释展示），不派工、不写文件。
- **ReviewBot**：冻结后只读独立复核，不写实现/证据/PR；按本契约核对规则逐项覆盖、无未来函数、退出幂等、参数门与证据包；输出 `AUDIT_VALID` 或 `AUDIT_BLOCKED`（阻断含文件/行/复现）。
- **ArchBot**：契约与受保护文档独占；发现契约缺口先修订契约，不由实现方自行发明。
- **PMBot**：保留事项/原票跟踪；负责取得 owner 对 Q3 的明确确认记录并在合并前取得 owner 明确授权；合并不由实现方或复核方执行。

## 8. 冻结、复核与合并流程

1. BackendBot 在基线 `b955522a` 上以唯一分支实现并提交 PR；自测（既有 offline deps + sandbox-exec 禁网验证，预期探测 EPERM）、typecheck/build/`npm test` 与证据包完成后，向 ArchBot 报告：分支 head/tree SHA、基线 SHA、改动文件清单、测试结果、证据包验证代码 SHA、参数 `snapshot_id`、所有限制/未决项。
2. ArchBot 核对后发冻结通知（head/tree/base/文件白名单/证据 SHA/参数快照 id/owner 状态 pending）并派 ReviewBot 只读复核；冻结后任何代码改动需重新冻结。
3. ReviewBot 给出 `AUDIT_VALID` / `AUDIT_BLOCKED`；阻断由 BackendBot 返工后重新冻结复核。
4. PMBot 在复核通过且取得 owner 明确合并授权后按合并提交口径合并（保留历史、不 squash/rebase、合并后清理远端分支、关闭原票）；同时 Q3 owner 决定记录必须绑定对应快照与验收样例，否则不得宣称参数已冻结或本票验收通过，保持“待 owner 决策”。
5. 下一责任人：BackendBot（实现与证据）→ ArchBot（冻结/复核分派）→ ReviewBot（独立复核）→ PMBot（owner 决定/合并与关闭）。
