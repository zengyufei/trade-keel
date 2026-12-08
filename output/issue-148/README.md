# Issue #148 evidence

本目录记录 #148 的实现与固定样本证据。全部输入为合成 K 线 / 报价与合成费率，
不含凭证、真实行情或生产路径。契约条款一律按节号引用（§7.3 / §9.2 / §9.3 / §10.4），
不引用 commit sha。

## 改了什么

| 文件 | 改动 |
| :--- | :--- |
| `apps/desktop/src/trade/r-trade.ts`（新增） | 契约 §7.3 的三个原语写成导出纯函数：`computeRTrade`（`R_trade`）、`netGainPerUnit`（`net_gain_per_unit`）、`feeBreakevenPrice`（`fee_breakeven_price`），外加 `quoteForTargetNet`（任意 `nR` 门槛的报价解，**仅证据/诊断**）。只吃值参数，无 fixture / repository / DB / 时钟 / I/O。 |
| `apps/desktop/src/trade/index.ts` | 只新增上述原语与类型的导出，未改既有导出。 |
| `apps/desktop/src/trade/strategy-a-v01.ts` | ① `+1R` / `+3R` / 扣费保本价改为调用 §7.3 原语，删除旧的 `distance = |entryPrice − initialStop|` 直接加减目标价与 `entry × (1 ± 2×fee)` 简化式；② 第 13 根 5m 到期只结束该 setup，继续用新的 1h 收盘扫描；③ `rejection_reason` 改 `setup_expired`（§6 的 `intent_expired` 30 秒路径不动）；④ 回放输出新增 `risk_metrics`（`R_trade` 锁定值 + 逐分量 + 阈值/保本价，供证据）。 |
| `apps/desktop/test/trade-strategy-a-v01.test.mjs` | 到期口径断言改 `setup_expired`；把旧的「无费目标价」报价抬到含费门槛之上；新增固定样本 A / B、阈值一致性单测、perp 单位口径单测。 |
| `apps/desktop/scripts/generate-issue-42-evidence.mjs` | 仅在文件头加一行冻结注释，未改断言。 |
| `output/issue-42/README.md` | 仅加一行 #42 取证冻结说明。 |

`sizing.ts`、契约文档三件套、`output/issue-42/` 取证快照、v0.2 代码均未改动。

## 契约条款对照

| 条款 | 实现落点 | 证据 |
| :--- | :--- | :--- |
| §7.3 `R_trade = |P − S| + 入场费分摊 + 预计平仓吃单费(S × taker) + 止损滑点缓冲(0.1% × S) + 永续资金费缓冲`，入场对账后锁定一次 | `r-trade.ts: computeRTrade`；`strategy-a-v01.ts` 管理持仓前锁定一次 | 本文件「R_trade 数字算例」；`samples-a-b-and-rtrade.log` B0/A2 |
| §7.3 `+nR` 逐报价评估，不反解价位；平仓费按 `X × taker` | `r-trade.ts: netGainPerUnit`；`strategy-a-v01.ts` 对每个候选报价比较 `n × R_trade` | 样本 B1–B4；`threshold-consistency` 单测 |
| §7.3 扣费保本价 = 同一公式 `n = 0` 的解，按 tick 取整、只收紧不放宽 | `r-trade.ts: feeBreakevenPrice` | B0 算例（raw 100.15010005 → 100.15） |
| §7.3 单位：每标的单位，不乘 `basePerOrderUnit` | `r-trade.ts` 全部按 per-base；`strategy-a-v01.ts` 不乘 `contract_value` | perp 单测（`contract_value = 10`） |
| §10.4 到期只结束该 setup，继续扫描；新 setup 来自新的 1h 收盘；一轮最多一次入场 | `findCandidate` 第 13 根 `break` + 锁回到该 setup 的 `t0`；首个 trigger 即返回 | 样本 A1 / A2 |
| §9.2 / §10.4 `setup_expired`（不写 intent 行），`intent_expired` 只留给 §6 30 秒超时 | `findCandidate` 返回 `setup_expired`；§6 路径未改 | A1：`order_intents` 0 行；代码中 `intent_expired` 仅剩 §6 一处 |
| §9.3 `rule_trace` 是过程留痕，不写 `reason_code` | 新增 `intake:1h:<t0>` 与既有 `expired:<bar>` | A1 / A2 的 `rule_trace` |
| §7 同刻多目标顺序不变；`same_bar_stop_first` 仍是布尔字段 | 顺序未改（stop → time → 3R → 1R） | 既有 `same-bar stop and +3R conflict` 测试 |

## 固定样本结论

### 样本 A：到期后继续扫描

- **A1（只有第一个 setup）**：第 13 根 `5m` 到期无触发 → `rejection_reason = setup_expired`、`state = ended`、`signal = null`；`rule_trace` 同时含 `intake:1h:2026-01-10T08:00:00Z`（setup 1 起点）、`intake:1h:2026-01-10T09:00:00Z`（新 setup 起点）与 `expired:2026-01-10T09:05:00Z`；`order_intents` / `orders` / `fills` / `positions` 全为 0 行。
- **A2（到期 + 后续新的 1h 回撤触发）**：命中**第二次**回撤，`signal.t0 = 2026-01-10T09:00:00Z`（不是第一个 setup 的 08:00）、`trigger_index = 7`、`trigger_close_time = 2026-01-10T09:40:00Z`；同一轮回放的 `rule_trace` 里 `expired:2026-01-10T09:05:00Z` 与新 setup 起点 `intake:1h:2026-01-10T09:00:00Z` 都在，且 `signal:` 在 `expired:` 之后；只落 1 笔 entry intent / order / position（一轮最多一次入场）。

### 样本 B：含费 `+nR`

以固定 smoke 样本（`P_actual = 100.05`、`S = 99.73`、`taker = 0.0005`）为例，`R_trade = 0.51962`：

| 报价 X | 毛价差 `X − P` | 扣费净收益 | 判定 |
| :--- | :--- | :--- | :--- |
| 100.60 | 0.55 ≥ 1R | 0.449675 < 1R | **不触发 +1R**（毛价差已达 1R，但费用把它压到 1R 以下） |
| 100.70 | 0.65 | 0.549625 ≥ 1R | 触发 +1R 减半 |
| 101.70 | 1.65 ≥ 3R | 1.549125 < 3R | **不触发 +3R**（只按 +1R 减半） |
| 101.80 | 1.75 | 1.649075 ≥ 3R | 触发 +3R 全平 |

净收益与毛价差之差正是费用：`入场费分摊 + X × taker + 资金费缓冲`（B1 日志逐项列出）。

## R_trade 数字算例（现货，可见费用确实进了公式）

固定 smoke 样本，实际成交 `price = 100.05`、`quantity = 0.149`、`fee_amount = 0.00745373 USDT`、
`taker = 0.0005`；`S = 99.73`（`roundStopPrice` 后，多头向下取 tick）；`P_plan = 100.15`（只用于下单位数）。

```text
|P − S|                 = 100.05 − 99.73            = 0.32000000
入场费分摊 P × taker     = 100.05 × 0.0005          = 0.05002500   (§3.7 算法 a)
预计平仓吃单费 S × taker = 99.73 × 0.0005           = 0.04986500   (按止损价 S 估)
止损滑点缓冲 S × 0.001   = 99.73 × 0.001            = 0.09973000
永续资金费缓冲           = 现货显式为 0             = 0.00000000
R_trade                = 0.32 + 0.050025 + 0.049865 + 0.09973 = 0.51962000
```

- §3.7 算法 (a) 与 (b) 等价：`fee_amount ÷ 实际成交量 = 0.00745373 ÷ 0.149 = 0.05002503`，与 `P × taker = 0.05002500` 相差 3e-8（`fee_amount` 先按 8 位取整所致，单测按 1e-7 容差断言）。
- 扣费保本价（`n = 0` 解）：`(P + 入场费 + 资金费) / (1 − taker) = 100.100025 / 0.9995 = 100.15010005` → 按 tick 向下 = `100.15`（旧简化式 `entry × (1 + 2×fee) = 100.15005`，仅作对照，实现已不使用）。
- `+1R` 逐报价边界：`X = 100.66` 时净收益 `0.509645 < 0.51962`；`X = 100.67` 时 `0.519640 ≥ 0.51962`。**决策走的是逐报价比较，不是先解出 100.67 再比较。**

## `quoteForTargetNet` 只用于证据，不进入判定路径

契约 §7.3 要求 `+nR`「按逐报价评估判定，**不反解价位**」。实现里：

- 判定路径：`strategy-a-v01.ts` 对每个候选报价 `X` 调 `netGainPerUnit`，与 `n × R_trade` 比大小（`evaluatedWithNet` 过滤）。
- `quoteForTargetNet` 只在 `risk_metrics` 里输出 `plus_1r_threshold_price` / `plus_3r_threshold_price` 供证据展示，**返回值不进入任何 `plus_1R` / `plus_3R` / 扣费保本判定分支**。
- 反证（单测 `#148 §7.3: replay-reported +nR thresholds match the per-quote net-gain boundary (spot)`）：在同一 `X` 下，`netGainPerUnit(X)` 与 `n × R_trade` 的比较结果，与「先解价再比较」一致；阈值处净收益恰等于 `n × R_trade`，阈值下方一个 tick 不足、上方一个 tick 达成。两种写法结果一致，但代码只走前者。

## 没有第二份内联公式（可复核命令）

```sh
grep -n "taker\|fee\|breakeven\|slippage" apps/desktop/src/trade/strategy-a-v01.ts
```

输出（节选）只有三类：① `ReplayRiskMetrics` 的字段名；② 把 `fixture.instrument.taker_fee_rate` 作为**值**传给 `rTradeInput`；③ 把 `rTrade.*` 分量拷进 `risk_metrics`，以及两处调用 `feeBreakevenPrice` / `computeRTrade` / `netGainPerUnit`。
平仓费、滑点、资金费、保本价的**算术**只出现在 `apps/desktop/src/trade/r-trade.ts`；`strategy-a-v01.ts` 不再有 `distance = |entryPrice − initialStop|`、`doubleFee` 或 `entryPrice` 相关公式（`grep -n "doubleFee\|distance =\|entryPrice" apps/desktop/src/trade/strategy-a-v01.ts` 无输出）。因此 #43 / #46 可直接 `import { computeRTrade, netGainPerUnit, feeBreakevenPrice } from './r-trade'`，不会出现第二套实现。

## #42 取证冻结

从 #148 起，setup 第 13 根 5m 到期口径由 `intent_expired` 改为 `setup_expired`（契约 §9.2 / §10.4）。
`output/issue-42/` 保留 **#42 合并当时**的快照，不再可由当前代码复现；
`apps/desktop/scripts/generate-issue-42-evidence.mjs` 的 `intent_expired` 断言同样冻结，只在文件头加了冻结注释。
本 PR 不重生成 #42 证据。

## 复跑

```sh
cd apps/desktop
npm test          # = npm run build + node --test test/*.test.mjs + scan:ipc / scan:storage / scan:trade
```

完整输出见 `npm-test.txt`，三个边界扫描见 `scan-ipc.txt` / `scan-storage.txt` / `scan-trade.txt`。
`samples-a-b-and-rtrade.log` 由一次性 node 脚本生成，用的固定样本与 `test/trade-strategy-a-v01.test.mjs`
里的 A / B 样本同参同断言（脚本不入库，避免超出本票可改范围）；判定性断言以测试文件为准。

未在真机 / 真实交易所 / 真实行情 / 实盘费率与资金费上验证，见 `NOT-VERIFIED.md`。
