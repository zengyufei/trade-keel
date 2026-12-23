# 策略 B v0.1 可复算合成样本（REQ-T4-01 / 契约 §6.2）

**owner 已确认：曾玉飞于 2026-12-22 确认并冻结快照 `B-v0.1-research-2040ff951dbca4d8`（规则 `B-v0.1`）；`OWNER-DECISION` 校验为 `owner_confirmed` / `frozen: true`，而回放输出默认 `parameter_status` 仍为 `pending_owner_decision`**

- `rule_version`：`B-v0.1`
- `semantics_version`：`B-v0.1-contract-v1`
- `snapshot_id`：`B-v0.1-research-2040ff951dbca4d8`
- OWNER-DECISION 校验状态：`owner_confirmed`（`frozen: true`；decision_ref `https://github.com/zengyufei/trade-keel/issues/55#issuecomment-7976687311`）
- 产品回放默认参数状态：`pending_owner_decision`（`frozen: false`，`owner_decision_ref: null`，契约 v1 §1.1；42 个样本输出不改写此默认）
- 样本输入全部来自 `apps/desktop/test/strategy-b-fixtures.mjs` 的受控合成 K 线/报价；每个回放样本使用全新临时 SQLite 库，不含真实账户、交易所、凭证、网络或绝对路径。

## 复算方式

```bash
# 仓库根目录；需先完成 apps/desktop 构建并具备既有离线依赖
cd apps/desktop && npm run build
cd ../..
sandbox-exec -p '(version 1) (deny network*) (allow default)' \
  node output/issue-55/samples/generate-samples.mjs
```

脚本会重新执行 42 个合成回放样本并在脚本内同步断言，重写本目录全部 `sample-S*.json`、`indicators-snapshot.json`、`params-and-owner-gate.json`；任一断言不符会非零退出。每个 `sample-S*.json` 包含：

- `sample_id` / `scenario` / `input_summary`：样本标识、场景、输入摘要；
- `assertions`：脚本内已断言的期望与实际摘要（失败即不产出）；
- `output`：`StrategyBReplayOutput` 原样 JSON（含 `rule_version` / `semantics_version` / `snapshot_id` / `parameter_status` / `params` / `signal` / `entry` / `exits` / `trailing_moves` / `dust` / `rule_trace` / `not_run_reasons` / `database_dump`）。

## 必测映射（契约 §6.1 / §6.2）

| 契约要求 | 样本 id | 关键输入摘要 | 关键断言与输出 |
| :--- | :--- | :--- | :--- |
| 指标手工可复算、未收盘/缺根/窗口不足 `observable_only`、未来 K 线不改变历史值 | `indicators-snapshot.json`（脚本断言） | 基础 5m 合成 K 线，目标 index 260 | `closed.status=ok`；`unclosed/gap/insufficient_window.status=observable_only`；追加 60 根未来 K 线后 `point`/`series` 深相等；独立手工前缀逐项对照见 `trade-strategy-b-indicators.test.mjs` |
| 摆动点严格 3+3、平高平低不算、右侧第 3 根收盘前无 setup | `S08-swing-before-confirm`、`S09-swing-after-confirm`、指标测试 | 5m 截断至 index 297 前/后 | 截断前无 `swing_confirm`/`setup_confirm`、无 `waiting_trigger`；index 297 收盘确认 `2026-01-02T00:50:00Z` 后才形成 wait-trigger setup |
| 关键区 1h/1d 已确认摆动点、前一日高低点、宽度 ±0.25×ATR(14,1h)、确认前不可用、方向过滤、多区选择确定 | `S01`、`S02`、`S03`、`S04`、`S05`、`S06`、`S07`、`S42` | 基础 1h/1d、合成 1h 摆动低 94.4、合成 1d 摆动低/高、只含 1d 摆动高的反向样本 | 1d 前一日低/高 → `previous_utc_day_low/high`；1h 确认区 [93.98152242, 94.81847758] 宽 ±0.41847758；确认前 `zone:none`；1d 确认区 `confirmed_swing_low/high`；长向忽略 1d 高点且 `no_confirmed_extreme_in_key_zone`；重复回放 `zone` 流水深相等 |
| 底/顶背离镜像；价格或 DIF 相等不算；无 MACD 即使 RSI+量满足也不入场 | `S01`、`S02`、`S10`、`S11` | 等低点 94.0；抬高 264–269 使 DIF 失败 | `S10` `price=false:dif=true`、`no_macd_divergence`；`S11` `price=true:dif=false`、`signal=null`、`entry.order=null`、`exits=0`，且未出现 `rsi_divergence_absent`/`volume_weakening_absent` |
| RSI/量等级各自与组合可核对；量 `<0.9×20 根中位数` 严格边界（等于不算） | `S01`、`S12`、`S13`、`S14` | N=294 量 800 / 900 / 950，中位数 1000，阈值 900；RSI 平台样本 | `S12` 900=阈值 → 量不减弱、`macd_plus_rsi`；`S13` `macd_plus_volume`；`S14` 950>900 → `macd_only`；`S01` `macd_plus_rsi_volume` |
| Fibonacci 多空 0%/100% 镜像、23.6/38.2/66.7 可复算；仅收盘穿越 23.6 触发、影线不触发 | `S01`、`S02`、`S15`、`S16` | 长向锚点 96.45/94.0；空向 103.55/106.0；bar298 影线 94.90 收盘 94.45 | 长向 fib 23.6=94.5782、38.2=94.9359、66.7=95.63415，目标取整 94.94/95.64；镜像价和均为 200；`S15` 影线不触发保持 `waiting_trigger`、无 signal 流水 |
| 第 12 根可触发、第 13 根无效 | `S16`、`S17` | bar 309 收盘 94.60 对 bar 310 才收盘 94.60 | `S16` `wait_bar_index=12`、触发入场、成交价 94.61 来自报价而非 close 94.60；`S17` `invalidated_wait_timeout` 于 bar 309、不触发 |
| 三类失效与失效先于同根触发、失效后继续扫描新 setup | `S17`、`S18`、`S19`、`S20` | 新低 93.90 同根收盘 94.60；收盘 91.50 离开区；第 13 根后再新低 93.60 | `S18` `invalidated_new_extreme` 且无 `signal:`；`S19` `invalidated_left_key_zone`（下界 94 − 1×ATR=92）；`S20` 先 wait-timeout 后第二 setup 确认 02:20Z、316 触发，因缺报价 NOT RUN |
| 止损取整与 0.2×ATR(14,5m)；>1% 拒绝；0.5%E 默认与 sizing 拒绝；做空现货拒绝 | `S01`、`S21`、`S22`、`S23`、`S24`、`S25`、`S26` | 宽止损样本；sizing 预算/权益/余额为零；short+spot | `S01` stop=93.92；`S21` `risk_stop_too_wide`、数量/订单为空；`S22` 夹具 1% 不得覆盖默认 `0.005`、限额 5；`S23/24/25` 分别 `risk_budget_exhausted`/`risk_below_min_qty`/`risk_insufficient_balance`；`S26` `short_not_supported` |
| `intent_expired`、`stale_market_data`、`time_window_blocked`、既有持仓/意图 `duplicate_intent` | `S27`、`S28`、`S29`、`S30`、`S31`、`S32` | submit_offset 30s；报价老 3s；新闻窗口；缺 ask；seed 持仓/意图 | 前五类均无订单行；`S30` 缺 ask 为 NOT RUN 且无价量；`S31/S32` `duplicate_intent`、`orders=0`、意图样本有 `occupancy:occupied:BTC` |
| 成交价来自报价与滑点模型（非信号 close） | `S01`、`S16`、`S33` | 首条 quote ask=94.70/slippage=0.001 等 | `S01` 成交 94.70 vs close 94.65；`S33` 成交 94.70（ask 94.60 ×(1+0.001) 取整）vs close 94.65；均不等于 close |
| 保护未确认 fail closed | `S34` | `protection_unconfirmed=true` | NOT RUN、`state=entry_reconciled`、`rejection_reason=protection_unconfirmed`、`gate.allowed=false`、`protection.state=none`、无退出 |
| 38.2% 原 Q0 半仓、66.7% 余仓全平、dust/min 整仓全平 | `S01`、`S02`、`S39` | 默认 Q0=0.158；Q0=0.001 | `S01` 0.079+0.079；`S02` 永续 Q0 对半；`S39` 半仓低于最小量时 38.2% `close_position=true` 全平 0.001、dust=0 |
| 半仓后扣费保本、确认 5m 摆动点/ATR 移动只收紧不放宽、无持仓时限 | `S40`、`S01` | 扣费保本 94.80；摆动候选 94.95；后期更宽保本候选 | `S40` 保本 applied 从 93.92→94.80；摆动 applied→94.95；01:45 更宽候选 `rejected_would_loosen`；所有 applied 触发价严格递增；`time_limit_at` 全 null、`max_holding_bars=null` |
| 同一报价事件止损先于目标 `same_bar_stop_first` | `S35` | 同事件序列 94.96/95.70/93.90 | `same_bar_stop_first=true`、仅 `stop_loss` 一笔全平 0.158、`reduce_only=true`、流水 `same_bar_stop_first:2026-01-02T00:56:00Z` |
| 同时到 66.7 直接全平不重复减半 | `S36` | 同事件 94.96+95.70 | 仅一笔 `final_target_66_7` 全平 0.158、不存在 `first_target_38_2` |
| 部分成交/重复报价不重复下单且缩量幂等 | `S37`、`S38` | 半仓首笔只成 0.040，随后两次同价 94.96；入场只成 0.050 | `S37` 退出计划 0.079→补 0.039→余仓 0.079，orders=fills=4，总成交 0.158、dust 对清；`S38` 实际 Q0=0.05 后两份退出各 0.025 |
| 无未来函数：截断前缀/追加未来一致；同输入新库重复 JSON 深相等 | `S41`、`S42` | 截断 299 根+首报价；追加 30 根 75/125 波动；两次全新库 | `S41` 前缀/追加与完整 `signal`、`entry.order` 深相等；`S42` 两次输出深相等且 JSON 字符串相等 |
| 参数门：`snapshot_id` 固定、默认 pending、fail closed、不覆盖 | `params-and-owner-gate.json` | `STRATEGY_B_RESEARCH_PARAMS_V01` 与 17 种非法/伪造 owner 记录 | `snapshot_id` 复算一致；15 种 pending 失败模式（含 `frozen:true` 自填、错快照/错规则、空引用）全部 `pending_owner_decision`；仅完整有效记录为 `owner_confirmed`；证据包 `OWNER-DECISION.json` 校验为 `owner_confirmed`/`frozen=true`，而样本内 `output.parameter_status` 仍为 `pending_owner_decision`（契约 v1 §1.1） |

## 样本索引

| 样本 id | 场景 | 主要覆盖 |
| :--- | :--- | :--- |
| `S01-long-base` | 基础做多 | §3.2 主链、前一日低点关键区、底背离、组合等级、Fib、止损、报价成交、38.2/66.7、无时限 |
| `S02-short-mirror` | 做空镜像 | 顶背离、前一日高点、锚点/目标镜像、永续 Q0 全平 |
| `S03-key-zone-1h-swing` | 1h 摆动关键区 | 1h 已确认摆动低点、ATR 宽度冻结、多区距离选择 |
| `S04-key-zone-1h-before-confirm` | 1h 未确认 | 确认前不可用、`zone:none` |
| `S05-key-zone-1d-swing-long` | 1d 摆动低点 | `confirmed_swing_low` 1d |
| `S06-key-zone-1d-swing-short` | 1d 摆动高点 | `confirmed_swing_high` 1d |
| `S07-key-zone-direction-filter` | 方向过滤 | 长向忽略高点、`no_confirmed_extreme_in_key_zone` |
| `S08-swing-before-confirm` | 摆动确认前 | 3+3 确认时序 |
| `S09-swing-after-confirm` | 摆动确认后 | 右侧第 3 根收盘确认、等待触发 |
| `S10-divergence-equal-price` | 价格相等 | 严格不等、`price=false:dif=true` |
| `S11-no-macd-rsi-volume-satisfied` | 无 MACD | RSI+量满足仍不入场、`price=true:dif=false` |
| `S12-grade-macd-rsi-volume-boundary-900` | 量严格边界 | 900=阈值不算、`macd_plus_rsi` |
| `S13-grade-macd-volume` | 等级组合 | `macd_plus_volume` |
| `S14-grade-macd-only-950` | 等级降级 | 950>900 仍不减弱、`macd_only` |
| `S15-fib-wick-no-trigger` | 影线穿越 | 仅收盘穿越有效 |
| `S16-fib-wait12-trigger` | 第 12 根 | 12 根触发、报价成交 |
| `S17-invalidation-wait-timeout-13` | 第 13 根 | `invalidated_wait_timeout` |
| `S18-invalidation-new-extreme-before-trigger` | 再创新极值 | 失效先于同根触发 |
| `S19-invalidation-left-key-zone` | 离开关键区 | 收盘离开超 1×ATR |
| `S20-invalidation-rescan-second-setup` | 失效后重扫 | 第二 setup 确认触发、缺报价 NOT RUN |
| `S21-entry-risk-stop-too-wide` | 宽止损 | `risk_stop_too_wide` |
| `S22-sizing-default-0.5pct` | 默认风险率 | 0.5%E 不被夹具覆盖 |
| `S23-sizing-reject-budget` | 预算不足 | `risk_budget_exhausted` |
| `S24-sizing-reject-min-qty` | 最小量不足 | `risk_below_min_qty` |
| `S25-sizing-reject-balance` | 余额不足 | `risk_insufficient_balance` |
| `S26-short-spot-not-supported` | 现货做空 | `short_not_supported` |
| `S27-gate-intent-expired` | 意图过期 | `intent_expired` |
| `S28-gate-stale-market-data` | 行情过期 | `stale_market_data` |
| `S29-gate-time-window-blocked` | 时间窗口 | `time_window_blocked` |
| `S30-gate-missing-direction-quote` | 缺方向报价 | NOT RUN、无价量 |
| `S31-gate-duplicate-intent-position` | 既有持仓 | `duplicate_intent` |
| `S32-gate-duplicate-intent-order-intent` | 既有意图 | `duplicate_intent` |
| `S33-fill-price-from-quote-slippage` | 报价与滑点 | 成交价非 close |
| `S34-protection-unconfirmed` | 保护未确认 | fail closed NOT RUN |
| `S35-exit-same-bar-stop-first` | 同事件止损优先 | `same_bar_stop_first=true` |
| `S36-exit-simultaneous-66-7-direct-full` | 同时到终目标 | 直接全平不重复减半 |
| `S37-exit-partial-fill-replenish-idempotent` | 部分成交补量 | 缩量幂等、orders=fills=4 |
| `S38-exit-partial-entry-q0-half` | 入场部分成交 | 实际 Q0 减半 |
| `S39-exit-dust-min-whole-close` | 最小量整仓 | 38.2% 全平 dust |
| `S40-exit-trailing-only-tighten` | 移动止盈 | 只收紧不放宽、无时限 |
| `S41-no-future-prefix` | 无未来函数 | 前缀/追加一致 |
| `S42-determinism-new-db` | 确定性 | 新库重复 JSON 深相等 |

补充：`trade-strategy-b-indicators.test.mjs` 另以独立手写 EMA/RSI/ATR 前缀逐项核对 MACD/RSI/ATR，并对平高/平低、偶数窗口中位数第 10/11 小值均值等边界做自动化断言；`trade-strategy-b-v01.test.mjs` 有同名对应断言。
