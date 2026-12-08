# #43 策略 A v0.2 日线下降趋势线突破回踩回放

- 基线：`origin/main` `4886196e7176ef3b4316965d334dd974c857d4bc`
- 分支：`zengyufei/ae-issue43-v02`
- 规则版本：`A-v0.2`（`STRATEGY_A_V02_RULE_VERSION`）
- 运行方式：本地 `sandbox_sim` 回放；不联网、不调用 OKX 实盘/虚拟盘写接口、不读取 `.env`

## 1. 本次交付

新增 `apps/desktop/src/trade/strategy-a-v02.ts`（纯 TypeScript 回放模块）并在
`apps/desktop/src/trade/index.ts` 导出：

- `replayStrategyAV02(fixture)`：日线双锚点趋势线突破 → 冻结回踩区 → 等待 1h 确认 →
  本地模拟入场 → 持仓退出管理；
- `resolveSameCoinPriority(...)`：契约 §11 的 v0.1/v0.2 同币同刻优先级判定；
- `STRATEGY_A_V02_RULE_VERSION` / `STRATEGY_A_V02_PARAMS`：规则版本与冻结参数；
- 固定样本：`apps/desktop/test/trade-strategy-a-v02.test.mjs`（24 个测试）与
  `apps/desktop/test/trade-strategy-a-v02-fixtures.mjs`（确定性 fixture）。

未改动 `r-trade.ts`、v0.1 行为、`output/issue-42/**`、`docs/architecture/**`、
`contracts/**`、`GLOSSARY.md`、`交易策略与产品方案.md` 或需求清单；未实现 #46 的
分批退出对账/批次管理代码，只实现本票要求的 v0.2 退出语义与阈值判定。

## 2. 契约口径映射

| 契约 | 落地 |
| :--- | :--- |
| §7.1 保护只收紧 | `+1R` 的扣费保本候选与第一目标后的 1h 摆动候选都先比较当前止损；候选不高于当前值记 `unchanged`，落在最新 bid 错误一侧记 `rejected_wrong_side`，不写库、原保护不动 |
| §7.3 `R_trade` / `+nR` / 扣费保本 | 直接 import `computeRTrade` / `netGainPerUnit` / `feeBreakevenPrice` / `quoteForTargetNet`；`R_trade` 的平仓费按 `S × taker`，`+nR` 的逐报价净收益按 `X × taker`；`+1R` 与 `+3R` 判定都用 `netGainPerUnit` 与 `n × r_trade` 比较，不反解价位；保本价按 tick 向收紧方向取整 |
| §10.3 双锚点 setup | 180 根 UTC 日线、左右各 3 根确认、日序号差 ≥5、较新 < 较旧、不跳过最近锚点；`H = max(L(day)+0.25×ATR(14,1d), 较新锚点 high)`；只用已收盘日线比较前收/突破收；盘中刺穿不算 |
| §10.3 冻结量 | `A0 = 突破日 ATR`；`B = L(突破日)+0.25×A0`；回踩区 `[B−0.25×A0, B+0.25×A0]`；区间下沿即失效边界，不随趋势线外推 |
| §10.3 等待/取消 | 突破日 UTC 收盘后的 1h 起算，固定 30×24h 截止；首次触及不续期；首次触及前 `1h high > 突破日 high + A0` 取消（同根回踩+冲高按取消）；任一已收盘日线 `close < 下沿` 取消，与 1h 触发同刻先取消 |
| §10.3 触发/止损 | 首次触及（含该根）后第一根已收盘 1h 满足 `close > open` 且 `close > B + 0.1×ATR(14,1h)`；止损为首次触及至触发（两端均计）最低 low − `0.2×ATR(14,1h)`（取触发值），再 `roundStopPrice` |
| §10.3 第一目标 | 信号时已知最近 180 根日线摆动高点中 `P_plan` 上方最近一处（同价取较新）− `0.25×最新日线 ATR`，向上取 tick；低于 `P_plan` 或预计净收益不足 1.5×最不利计划风险即拒单，不切换更远目标 |
| §10.3 退出 | v0.2 `+1R` 只把止损抬到扣费保本、不减仓；第一目标减 50%（不足最小交易单位则全平可交易余仓）；`+3R` / 日线 close < 下沿 / 保护止损 / 首笔成交满 72h 任一全平；`+3R` 先到直接全平；目标后按已确认 1h 摆动低点（左右各 2 根、中心收盘在首笔成交后）− `0.2×ATR` 只收紧 |
| §11 优先级 | v0.2 已确认突破并进入等待/1h 确认时优先，v0.1 待触发作废；v0.1 已成交则 v0.2 只展示；v0.2 结束后同一锚点不得再次开 setup |
| §9.3 rule trace | 输出 `rule_trace` 记录 `breakout` / `anchors` / `a0` / `b` / `zone` / `pullback` / `trigger` / `signal` / `submit` / `target` / `cancel` / `expired` / `anchor_used` / `priority` / `protection_move` / `exit`；`same_bar_stop_first` 是过程布尔，不写 `reason_code` |

## 3. 固定值（默认 fixture，spot）

| 量 | 值 |
| :--- | :--- |
| 突破日 | `2025-08-09T00:00:00Z` → `2025-08-10T00:00:00Z` |
| 锚点 | `2025-06-30` high `110.60` → `2025-07-20` high `105.60`，日序号差 20 |
| `A0` | `1.59589084` |
| `B` | `100.99897271` |
| 回踩区 | `100.60000000` .. `101.39794542` |
| 首次触及 / 触发 | `2025-08-10T06:00:00Z` / `2025-08-10T07:00:00Z` |
| 止损 / 计划价 / 第一目标 | `100.44000000` / `101.30000000` / `105.21000000` |
| 入场 | `0.148 BTC @ 101.21000000`（ask 101.21，不是信号收盘 101.20，也不是计划价 101.30） |
| `R_trade` | `0.97126500` |
| `+1R` 价位 / `+3R` 价位 | `102.28301151` / `104.22651326` |
| 扣费保本价 | `101.32000000` |
| 第一目标净收益 / 最不利计划风险 | `3.80674500` / `1.06131000`（3.5868×，≥1.5） |

## 4. 命令与门禁

在 `apps/desktop` 执行（Node 内置 SQLite 仅用于本地 `sandbox_sim` 数据库）：

| 检查 | 结果 | 原始输出 |
| :--- | :--- | :--- |
| `npm test`（build + `node --test test/*.test.mjs` + 三项 scan） | 305 tests / 305 pass / 0 fail / 0 skipped；三项 scan 0 违规 | `npm-test.txt` |
| `npm run typecheck` | 通过（无输出） | `typecheck.txt` |
| `npm run scan:ipc` | 0 违规 | `scan-ipc.txt` |
| `npm run scan:storage` | 0 违规 | `scan-storage.txt` |
| `npm run scan:trade` | 0 违规 | `scan-trade.txt` |
| `node --test test/trade-strategy-a-v02.test.mjs` | 24 tests / 24 pass / 0 fail / 0 skipped | `v02-test-summary.txt` |
| `git diff --check 4886196e..HEAD` | 退出 0（无输出） | `git-diff-check.txt` |

完整测试列表与逐样本断言见 `fixed-samples.md`。

## 5. 确定性与无未来函数

- 同一 fixture 在两个**独立** SQLite 临时库上回放，`JSON.stringify` 逐字节一致（含
  `database_dump`）；反转 `1d` / `1h` 输入数组后仍一致。
- 日线摆动只在右侧 3 根收盘后确认；突破日收盘、当日 ATR、前日收盘与门槛都在日线
  收盘后读取；1h 触发只看已收盘 K 线；第一目标只取信号时点已收盘日线中已确认的
  摆动高点；突破日 high 在信号时尚未确认，不能回填为锚点或目标。
- 入场不在信号收盘价成交：`P_plan` 由 `buildBuyLimitPrice(close)` 生成，成交使用提交
  时点 quote 的 ask + `slippage_rate` 经 sandbox 撮合，示例成交均价 `101.21`。
- 固定样本的 `same_bar_stop_first` 只作为同事件时点报价组的过程标记；真实逐笔数据
  下的同根顺序仍属未验证范围。

## 6. NOT VERIFIED

- 真实 OKX REST/WebSocket 行情、真实费率/资金费、实盘或 OKX 虚拟盘成交；本票所有
  订单只落在本地 `sandbox_sim` SQLite。
- 真实时间禁入窗（#38）的生产接线；本票用 fixture `blocks` 验证了被拦时不补单。
- 跨产品争同一自动位的完整优先级（#45）与手动/外部持仓排除；本票只覆盖同一 fixture
  内的 v0.1/v0.2 优先级和已有策略仓拒绝。
- #46 的分批退出/对账实现；本票只实现 §10.3 的 v0.2 退出语义与阈值判定。
- v0.2 的 perp `contract_value` / 资金费样本；§7.3 原语与 v0.1 perp 覆盖由 #148/#155
  负责，本票 spot 固定样本未覆盖 perp 数量口径。
- 真实行情的缺口、重复 K 线、未收盘 bar 清理和交易所拒单/部分成交；本票只验证已收盘
  fixture 与本地 sandbox 撮合。
- 策略收益/优势；`A-v0.2` 参数是冻结的研究口径，不是盈利证据。

## 7. 结论边界

这是**本地确定性回放**的 A/B 级证据：说明 v0.2 的规则、阈值与退出语义按契约实现，
并且同一输入可逐字节复现。它不证明实盘可执行性、数据质量或收益。
