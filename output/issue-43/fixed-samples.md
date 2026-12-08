# #43 固定样本与断言

测试文件：`apps/desktop/test/trade-strategy-a-v02.test.mjs`

fixture 文件：`apps/desktop/test/trade-strategy-a-v02-fixtures.mjs`

所有样本使用本地 `sandbox_sim` SQLite；不发起任何外部请求。

## A/B 对照

| 对照 | A | B | 断言 |
| :--- | :--- | :--- | :--- |
| 已用锚点 | 默认 fixture 正常入场 `0.148 @ 101.21` | `used_anchor_pairs=[anchor_key]` | B 无 signal、无 orders，`setup.outcome=anchor_used`，trace 含 `anchor_used:<key>` |
| `+1R` 费用门槛 | bid `102.27` | bid `102.30` | A 无保护移动；B 仅把止损 `100.44 → 101.32`（扣费保本），数量仍 `0.148` |
| 第一目标准入 | 默认 nearest swing `105.60` → target `105.21` | 加旧 swing `102.20` → target `101.81` | B `rejected_target_below_1_5r`（ratio `0.3848 < 1.5`），无 orders；目标未切到 `105.6/110.6` |
| 入场可成交性 | ask `101.21 ≤ plan 101.30` | ask `101.31 > plan 101.30` | A 成交 `101.21`；B `exchange_rejected`，0 orders |
| 同根冲突 | 单一 bid `100.00` | 同一 event_time bid `100.00` + `105.30` | A `same_bar_stop_first=false`；B `true` 且只执行 `stop_loss` |
| v0.1 状态 | `pending_trigger` | `filled` | A v0.2 `take_slot` 并作废 v0.1；B v0.2 只展示，0 orders |
| 触及后冲高 | 首次触及前的 1h high `109 > 106.50+1.5959` | 首次触及后的 1h high `109` | A 取消；B 允许，后续触发 |
| 日线失效与触发 | 失效日线在 1h 触发之前/同刻 | 1h 触发已满足 | 同刻时取消优先，无 `trigger:`、无 orders |

## 逐样本

| # | 测试 | 场景 | 关键断言 |
| :--- | :--- | :--- | :--- |
| 1 | `byte-identical across fresh databases` | 默认 fixture × 两个独立库 + 反转输入数组 | `JSON.stringify` 相等（含 `database_dump`） |
| 2 | `without daily bars` | `1d=[]` | `NOT RUN`、`observable_only`、无 setup/orders |
| 3 | `freezes the two anchors...` | 默认 fixture | 锚点/A0/B/zone/stop/plan/target/风险指标/入场/保护全部精确断言 |
| 4 | `ignores an intrabar pierce...` | 突破日 high 刺穿但 close 不过门槛；连续突破日前收高于门槛 | 无 setup；连续样本只出现一次 `breakout:` |
| 5 | `anchor rules` | 较新不低于较旧；gap 4；不跳过最近的更高 swing | 三例均无 setup/orders |
| 6 | `requires a closed 1h...` | 触及根 close>阈值但 close<open；下一根 close>open 但 close≤阈值 | 分别在下一根 07:00 / 08:00 触发 |
| 7 | `cancels same-bar pullback+rally...` | 同根触及+冲高；触及前冲高；触及后冲高 | 前两例 `cancelled_breakout_extension`；第三例正常触发 |
| 8 | `cancels on a daily close below the lower edge...` | 日线 close 99 先于触发；日线 close 与 1h 触发同刻 | 均 `cancelled_daily_close`；同刻无 `trigger:` |
| 9 | `waiting window is fixed at 30 days...` | 第 480h 触及，第 745h 才满足触发 | `expired_window` 于 `2025-09-09T00:00:00Z`；首次触及仍记录 |
| 10 | `used anchor pairs cannot reopen...` | 输入台账；本轮 expiry 后同锚点候选 | `anchor_used`；expiry 样本 0 orders，`anchor_used` 在 `setup_end` 之后 |
| 11 | `first target uses the nearest known swing...` | 更远 swing 108；同价旧 swing 105.60；180 根窗口外的旧 swing 105 | 三例均选 `2025-07-20` 的 `105.60`，target `105.21` |
| 12 | `rejects a missing or too-close first target...` | 无 swing 高于 plan；swing 101.50 减 ATR 后 ≤ plan | `rejected_no_target_above_plan` / `rejected_target_not_above_plan`，均 0 orders |
| 13 | `rejects a first target below 1.5x...` | swing 102.20 → target 101.81 | `rejected_target_below_1_5r`；原语复算净收益 `0.408445 < 1.5×1.06131` |
| 14 | `entry is explicit...` | ask 101.21；ask 101.31；stale quote；缺 ask；submit +30s；禁用窗 block | 成交 101.21 / `exchange_rejected` / `stale_market_data` / `NOT RUN` / `intent_expired` / `time_window_blocked` |
| 15 | `+1R is a fee-aware per-quote gate...` | bid 102.27 vs 102.30 | 前者无移动；后者 `feeBreakevenPrice=101.32` 且 `applied`，无减仓 |
| 16 | `first target reduces 50%...` | target 103.81；之后 1h 摆动低点候选 101.84，bid 101.70 / 102.50 | 先减 0.074；bid 101.70 记 `rejected_wrong_side` 且止损仍 101.32；bid 102.50 收紧到 101.84 |
| 17 | `first-target quantity below the minimum...` | `min_qty=0.100`，半仓 0.074 < min | 对 0.148 全平，仓位 closed |
| 18 | `+3R before the first target...` | bid 104.30（默认）；bid 105.30（target 103.81 同时命中） | 两者都只执行 `plus_3R` 全平，无 `first_target` |
| 19 | `target then +3R...` | bid 103.90 → 104.30 | 先 `first_target 0.074`，再 `plus_3R 0.074`，最终 flat |
| 20 | `stop, daily close..., 72h` | bid 100.00；日线 221 close 99；72h 后报价 | `stop_loss` / `trendline_invalidation` / `time_limit` 全平 |
| 21 | `same-bar stop...` | bid 100.00 与 105.30 同 event_time；时间到期与 `+3R` 同刻 | 止损先、`same_bar_stop_first=true`；时间到期先于 `+3R` |
| 22 | `priority: v0.1 pending...` | v0.1 pending / filled | pending 被作废且 v0.2 入场；filled 时 v0.2 `display_only`、0 orders |
| 23 | `resolveSameCoinPriority...` | 直接单测 waiting/triggered/ended/no_setup × pending/filled/absent | 六个返回对象逐字段断言 |
| 24 | `output preserves rule version...` | 默认与 target override | 两样本都带 `A-v0.2` 与同一组冻结参数 |

## 边界说明

- `+1R` 的扣费保本价在 `R_trade > 0` 的多头里必然低于 `+1R` 价位，因此
  "保本候选落在最新 bid 错误一侧" 的 `+1R` 分支是防御性代码；可触发的保护候选
  错误一侧路径由第 16 个样本（第一目标后的 1h 摆动候选）覆盖。
- 同一 `event_time` 的多条 quote 表示该时点的冲突报价组；它不等价于真实逐笔数据
  的同根顺序。逐笔数据下的 `same_bar_stop_first` 仍未验证。
- `output/issue-42/**` 的 v0.1 冻结快照未改动；本目录只放 #43 v0.2 的本地证据。
