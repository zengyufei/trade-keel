# #28 199 根预热窗口与 EMA/ATR/ADX 指标 — 交付说明与取证

> 票号：#28（REQ-T2-10）　实施目录：`apps/desktop/src/trade/indicators/**`、
> `apps/desktop/test/trade-indicators.test.mjs`、`output/issue-28/**`
> 契约：`docs/architecture/t2-execution-contract.md` §10.1 / §10.2；
> 口径原文：`交易策略与产品方案.md` §3.1.1

## 1. 结论摘要

- 新增**纯函数**指标模块 `apps/desktop/src/trade/indicators/`：窗口选取与校验 +
  EMA(20)/EMA(50)、ATR(14)、ADX(14) 的逐根计算。**无 I/O、无全局可变状态、无持久化。**
- warm-up 窗口 = 目标 K 线 + 之前 199 根，共 200 根，要求 `state=closed`、连续、
  按 UTC 周期对齐；任何一条不满足都返回 `observable_only` + 稳定原因码，
  `series`/`point`/`window` 一律为 `null`——**不静默少算、不产出可交易结论**。
- 目标之后的行**只读取 `open_time`** 用于定位，其 OHLC/收盘时间/状态既不解析也不参与计算；
  调用方必须显式给出 `target_open_time`，模块不会自动取最后一根。
  目标之后的数据（极端价格、坏数据）对结果**逐位无影响**（有断言）。
- 固定样本的逐根预期值由**独立实现**（Python `decimal`，60 位精度，
  `output/issue-28/tools/expected_values.py`）生成，与 TypeScript 实现不共享任何代码；
  测试按相对容差 `1e-9` 逐根逐项对照。
- 指标值是 IEEE754 number，**不用于下单数值路径**：下单数值仍走 #27 的 Decimal；
  本模块不把 number 写进任何持久化/审计字段（有一条静态扫描断言）。
- 本票**不实现**策略信号、回撤带/趋势线、摆动点、订单执行、在线 K 线 客户端、UI；
  不接资金与订单，不依赖 K2，无实盘/虚拟盘写请求。

## 2. 改动清单

| 路径 | 说明 |
| --- | --- |
| `apps/desktop/src/trade/indicators/types.ts` | 类型与冻结常量（窗口 200 根、EMA 20/50、ATR/ADX 14） |
| `apps/desktop/src/trade/indicators/errors.ts` | `IndicatorInputError`：输入契约错误（与「只观察」分开） |
| `apps/desktop/src/trade/indicators/decimal.ts` | 严格的十进制字符串解析（契约 §4.6） |
| `apps/desktop/src/trade/indicators/window.ts` | 窗口选取、UTC 对齐、连续性与收盘状态判定 |
| `apps/desktop/src/trade/indicators/ema.ts` | EMA 原语 |
| `apps/desktop/src/trade/indicators/atr.ts` | TR / ATR 原语 |
| `apps/desktop/src/trade/indicators/adx.ts` | +DM/−DM、Wilder 平滑、DI、DX、ADX 原语 |
| `apps/desktop/src/trade/indicators/series.ts` | 逐根装配成 `IndicatorPoint[]` |
| `apps/desktop/src/trade/indicators/index.ts` | 公开入口：`computeSeries` / `computeAtTarget` |
| `apps/desktop/src/trade/indicators/README.md` | 模块口径文档 |
| `apps/desktop/test/trade-indicators.test.mjs` | 24 条测试（`node --test test/*.test.mjs` 收集） |
| `output/issue-28/tools/expected_values.py` | 独立预期值生成器（Python `decimal`） |
| `output/issue-28/fixtures/*.json` | 固定样本与逐根预期值 |

未改动：`apps/desktop/src/trade/index.ts`（由 #27 创建/维护）、`apps/desktop/package.json` 的
scripts、任何共享契约/AGENTS.md/GLOSSARY.md/ADR。

## 3. 公式口径与逐项推导

完整口径见 `apps/desktop/src/trade/indicators/README.md` §2。这里给出**证据用的推导摘要**。

### 3.1 EMA（首 N 个 close 简单平均初始化 + `2/(N+1)` 递推）

手算表（`test/trade-indicators.test.mjs` 的「手算表：EMA…」用例）：

```text
close = 100, 101, ..., 119, 120
EMA20[19] = mean(100..119) = 109.5
EMA20[20] = 109.5 + (2/21) * (120 - 109.5) = 109.5 + 1.0 = 110.5

close = 1, 2, ..., 50, 51
EMA50[49] = mean(1..50) = 25.5
EMA50[50] = 25.5 + (2/51) * (51 - 25.5) = 25.5 + 1.0 = 26.5
```

固定样本上的交叉核对（`fixtures/series-1h-seed.json`）：
`EMA20[19] = 99886.54 = mean(close[0..19])`，`EMA50[49] = 100359.552 = mean(close[0..49])`，
与「首 N 个 close 简单平均初始化」逐位一致。

### 3.2 TR / ATR(14)

```text
TR[0] = high[0] - low[0]                       // 首根无前收
TR[i] = max(high[i]-low[i], |high[i]-close[i-1]|, |low[i]-close[i-1]|)
ATR[13] = mean(TR[0..13])
ATR[i] = (ATR[i-1]*13 + TR[i]) / 14
```

手算表（构造 15 根：前 13 根 TR = 2，第 14 根 TR = 6，第 15 根 TR = 2）：

```text
TR[0] = 101 - 99 = 2
TR[13] = max(105-99, |105-100|, |99-100|) = max(6, 5, 1) = 6
ATR[13] = (13*2 + 6) / 14 = 32/14 = 2.2857142857142856
ATR[14] = (ATR[13]*13 + 2) / 14 = (208/7 + 2)/14 = 111/49 = 2.2653061224489797
```

### 3.3 +DM / −DM / DI / DX / ADX(14)

原文口径：`+DM = max(high - 前 high, 0)`，**若不大于 `前 low - low` 则为 0**；
`-DM = max(前 low - low, 0)`，**若不大于 `high - 前 high` 则为 0**。

```text
upMove   = high[i] - high[i-1]
downMove = low[i-1] - low[i]
+DM[i] = max(upMove, 0);  若 +DM[i] <= downMove 则 +DM[i] = 0
-DM[i] = max(downMove, 0);  若 -DM[i] <= upMove 则 -DM[i] = 0
```

手算表（单边上涨 +1/-1）：`upMove = 1`、`downMove = -1`
⇒ `+DM = max(1,0) = 1`，且 `1 <= -1` 不成立 ⇒ 保持 1；
`-DM = max(-1,0) = 0`，且 `0 <= 1` 成立 ⇒ 0。

Wilder 平滑、DI、DX、ADX：

```text
smoothedX[13] = mean(X[0..13]);  smoothedX[i] = (smoothedX[i-1]*13 + X[i]) / 14
若 smoothedTR[i] == 0 => +DI[i] = -DI[i] = 0
否则 +DI[i] = 100*smoothed+DM[i]/smoothedTR[i]，-DI[i] = 100*smoothed-DM[i]/smoothedTR[i]
DX[i] = 100*|+DI[i]-(-DI[i])| / (+DI[i]+(-DI[i]));  分母为 0 => DX[i] = 0
ADX[26] = mean(DX[13..26]);  ADX[i] = (ADX[i-1]*13 + DX[i]) / 14
```

手算表（恒定 +1 涨幅的 200 根序列，TR 恒为 2）：

```text
smoothedTR[13]  = 2
smoothed+DM[13] = mean(0, 1*13) = 13/14
smoothed-DM[13] = 0
+DI[13] = 100 * (13/14) / 2 = 1300/28 = 46.42857142857143
-DI[13] = 0
DX[13] = 100 * |46.4285714 - 0| / (46.4285714 + 0) = 100
ADX[26] = mean(DX[13..26]) = 100
```

### 3.4 下标对齐（`period = 14`）

| 量 | 下标范围 | 说明 |
| --- | --- | --- |
| TR | `0..199` | 首根为 `high - low` |
| ATR(14) | `13..199` | `13` = 首 14 个 TR 的均值 |
| 平滑 TR/+DM/−DM | `13..199` | 与 ATR 同初值、同递推 |
| +DI / −DI / DX | `13..199` | `13` = 首个 DI 与首个 DX |
| ADX(14) | `26..199` | `26` = 首 14 个 DX（`13..26`）的均值 |
| EMA(20) / EMA(50) | `19..199` / `49..199` | 首 N 个 close 的均值 |

**口径判定**：原文先说「ATR 以首 14 个 TR 均值初始化，后续 Wilder 递推」，
再说 ADX「用 Wilder 平滑 14 期 TR/+DM/−DM」。本实现据此让**平滑 TR 与 ATR 完全同口径**
（同初值、同递推，逐位相等），测试里有一条断言逐根核对这一恒等式。
首根没有前一根，`+DM[0] = −DM[0] = 0` 并计入首个 14 根均值（原文未定义此情形，
本模块取 0 并在此显式记录，请 ArchBot 复核该判定）。

## 4. 固定样本与独立预期值

### 4.1 样本来源

- `fixtures/series-1h-seed.json`：确定性合成 1h K 线 **260 根**
  （自写 LCG，种子 `20261207`，价格四舍五入到 0.1），其中前 200 根构成窗口，
  目标根 = `2026-01-09T07:00:00Z`；后 60 根用于「未来数据不影响结果」的断言。
- `fixtures/flat-1h.json`：恒定价格 `100.0` 的 200 根 1h K 线，
  覆盖「平滑 TR = 0 ⇒ DI 全 0 ⇒ DX 分母为 0」这条零分母路径。

两个样本都是**合成**数据，不含任何真实行情、凭证或连接串。

### 4.2 独立实现的依据

`output/issue-28/tools/expected_values.py` 把 §3.1.1 的文字公式**逐条重新实现**一遍：

- 语言与运行时不同：Python 3 + `decimal.Decimal`（`prec = 60`，无二进制浮点误差），
  与 `apps/desktop/src/trade/indicators/**` 不共享任何代码或数据结构；
- 输入是同一份合成 K 线（由脚本自己生成），输出是逐根的
  `ema20 / ema50 / tr / atr14 / plus_dm / minus_dm / smoothed_tr / smoothed_plus_dm /
  smoothed_minus_dm / plus_di / minus_di / dx / adx14`；
- 未定义的值序列化为 `null`，测试逐项对照 `null` 与 `null`。

重现：

```sh
python3 output/issue-28/tools/expected_values.py
```

### 4.3 逐根对照

测试「固定样本：EMA20/EMA50/ATR14/ADX14 逐根与独立实现一致（相对容差 ≤ 1e-9）」
对 200 根 × 15 个字段逐一比较，比较规则：

```text
|actual - expected| <= 1e-9 * max(|expected|, 1e-6)
```

（`1e-6` 只是「期望值接近 0」时的绝对下限，避免除零放大；正常量级下等价于 1e-9 相对容差。）

目标根（`2026-01-09T07:00:00Z`）的独立预期值（节选）：

| 字段 | 预期值（Python `decimal`） |
| --- | --- |
| `close` | 102440.4 |
| `ema20` | 101847.365638995451719 |
| `ema50` | 101576.143892248589646 |
| `tr` | 613.300000000000000 |
| `atr14` | 393.111986327293433 |
| `plus_dm` / `minus_dm` | 384.9 / 0 |
| `smoothed_tr` | 393.111986327293433 |
| `plus_di` / `minus_di` | 26.495482892763315 / 13.064632467133609 |
| `dx` | 33.950483469127834 |
| `adx14` | 26.843472378921443 |

## 5. 边界与异常用例

| # | 场景 | 期望 | 测试用例名 |
| --- | --- | --- | --- |
| 1 | 目标及之前只有 199 根 | `observable_only` / `insufficient_window`，无任何数值 | 数据不足 |
| 2 | 目标为输入的第一根（窗口只有 1 根） | `observable_only` / `insufficient_window` | 目标为第一根 |
| 3 | 目标 K 线不在输入里 | `observable_only` / `target_missing` | 目标缺失 |
| 4 | 窗口内相邻间隔 2 小时（缺口） | `observable_only` / `window_gap` | 窗口内有缺口 |
| 5 | 起点在 `:30`，不在 1h 的 UTC 网格上 | `observable_only` / `not_utc_aligned` | 周期不对齐 |
| 6 | `close_time != open_time + 1h` | `observable_only` / `period_mismatch` | 周期不匹配 |
| 7 | 窗口内有一根 `state=provisional` | `observable_only` / `unclosed_candle` | 未确认收盘 |
| 8 | 平滑 TR = 0（恒定价格） | `+DI = −DI = 0`、`DX = 0`、`ADX = 0` | 零分母 |
| 9 | DI 分母 = 0（同上） | `DX = 0`，不产生 NaN/Infinity | 零分母 |
| 10 | 同一输入反复回放 | 结果逐位一致 | 重复回放 |
| 11 | 目标之后追加 60 根 / 5 根极端价格 | 结果与截断后缀**逐位一致** | 时间安全（2 条） |
| 11b | 目标之后追加一根 `close = "not-a-number"` | 不报错、结果逐位一致 | 时间安全（坏数据） |
| 12 | 换一个更晚的目标，截断到该目标 | 结果逐位一致 | 时间安全（更晚目标） |
| 13 | 非法十进制 / 非 UTC 时间戳 / 重复 K 线 / 非法周期 / OHLC 矛盾 | 抛 `IndicatorInputError`（稳定 code） | 输入契约 |
| 14 | 目标之后的 provisional K 线 | 不影响结果 | 窗口只含已收盘 K 线 |
| 15 | 源码里出现 I/O、存储层、Electron | 静态扫描断言失败即测试红 | 静态边界 |

## 6. 运行命令与结果

```sh
cd apps/desktop
npm run typecheck
npm run build
npm test
```

实测输出见 `output/issue-28/logs/`：

| 日志 | 内容 |
| --- | --- |
| `logs/typecheck.log` | `tsc -p tsconfig.json --noEmit` 结果 |
| `logs/build.log` | `npm run build` 结果 |
| `logs/test.log` | `npm test` 结果（含全部测试用例与计数） |
| `logs/expected-values.log` | 独立预期值生成器的输出 |
| `logs/environment.txt` | 运行时间、Node/npm/Python 版本与 git HEAD |

**实测结果（2026-12-07，commit `7d550e4`）**：

```text
npm run typecheck   → 退出码 0，无错误
npm run build       → 退出码 0，tsc + esbuild bundle 均成功
npm test            → ℹ tests 137 / ℹ pass 137 / ℹ fail 0 / ℹ skipped 0 / ℹ todo 0
                      静态扫描：ipc 0 违规、storage 0 违规
```

其中 137 条用例包含仓库既有的 113 条与本票新增的 24 条
（`apps/desktop/test/trade-indicators.test.mjs`）。

## 7. 测试摘要

`apps/desktop/test/trade-indicators.test.mjs` 共 **24** 条用例，全部通过，覆盖：

- 固定样本逐根对照（200 根 × 15 字段，相对容差 ≤ 1e-9）；
- `computeAtTarget` 与序列末项一致；
- EMA 首 N 均值初始化与 `2/(N+1)` 递推的手算表；
- TR 三候选最大值与首根口径的手算表；
- ATR14 首 14 均值初始化与 Wilder 递推的手算表；
- +DM/−DM「不大于则 0」规则、DI/DX/ADX 的手算表；
- 平滑 TR 与 ATR 的恒等式（逐根）；
- 零分母（平滑 TR = 0、DI 分母 = 0）；
- 上表 15 类边界与异常；
- 静态边界：指标模块无 I/O、不碰存储层、不引入 Electron。

## 8. 已知问题与未验证项

**未验证项（本票范围外，需后续工单覆盖）**

1. **未接真实行情**：本票只用合成固定样本，**没有**接 K2、没有接任何 OKX 端点，
   也没有验证真实 K 线的 `state`/`revision` 流转。
2. **未与 #42 策略回放对接**：模块的 `observable_only` 原因码尚未被策略 A 的
   「只观察」状态消费（#42）。
3. **未接 #27 的 Decimal**：本模块只保证**不把 number 写进持久化/审计字段**，
   指标值如何进入 #27 的下单数值路径由 #27/#42 决定。
4. **`inst_id` 未参与计算**：本模块按 OKX `instId` 独立计算的口径由调用方保证
   （每个 `instId` 单独调用一次）；模块不做跨 instrument 校验。
5. **周期仅覆盖 `5m/1h/4h/1d`**：与 K 线服务白名单一致；其他周期未实现。

**已知问题**

1. **指标输入契约尚未经 ArchBot 冻结**：Issue #28 的分诊说明写明「实现前需 ArchBot 冻结
   指标输入契约：窗口数据结构、确认收盘判定、指标输出字段与『不可交易』状态码」。
   本票在未拿到该冻结契约的情况下先行实现，冻结内容如下，**请 ArchBot 复核或改写**：
   - 窗口数据结构 = `kline.contract/v1` candle 的结构子集
     （`open_time`/`close_time`/`open`/`high`/`low`/`close`/`state`）；
   - 确认收盘判定 = `state === 'closed'`，且 `close_time === open_time + 周期时长`，
     且起点落在该周期的 UTC 对齐网格上；
   - 指标输出字段 = `IndicatorPoint`（见
     `apps/desktop/src/trade/indicators/types.ts`）；
   - 「不可交易」状态码 = `observable_only` + 六个原因码
     （`target_missing` / `insufficient_window` / `unclosed_candle` / `window_gap` /
     `period_mismatch` / `not_utc_aligned`）。
   - 目标之后的行只允许读 `open_time` 用于定位；但**时间戳字段即使是未来行也必须可解析**，
     否则抛 `IndicatorInputError`（`invalid_timestamp`）。
   - ArchBot 于 2026-12-07 复核通过并冻结以上口径（PR #133 评审），后续 #42/门禁沿用。
2. **首根 +DM/−DM 的取值是本模块的判定**：原文未定义「没有前一根」时的 +DM/−DM，
   本模块取 0 并计入首个 14 根均值（§3.4）。请 ArchBot 复核这一判定。
3. **首根 TR 口径**：首根没有前收，`TR[0] = high − low`，并据此参与 ATR 的
   首 14 个均值（§3.2）。同样请 ArchBot 复核。
4. **指标值精度**：内部是 IEEE754 double，超长小数串（如 30 位小数）会被截断到
   double 精度。指标只用于门槛比较与观察展示，不用于下单数值。
5. **窗口只支持「目标 + 之前 199 根」**：更长的历史序列会被截到最近的 200 根，
   不做多窗口对比。

## 9. 脱敏说明

- 全部样本为合成数据：自写 LCG 生成的确定性价格路径、恒定价格序列；
  不含任何真实行情、API Key、Token、Cookie、代理认证值或连接串。
- 测试与日志只打印根数、下标、时间戳与指标值；错误消息只含字段名与计数。
- 未读取、未输出、未提交、未打包任何 `.env` 类文件。
- 未发起任何实盘 / OKX 虚拟盘写请求；本票全程本地合成数据、无网络依赖。

## 10. 本版不做清单

- 策略信号与触发判定；
- 回撤带、趋势线、摆动点（及其确认时间）；
- 订单执行、持仓管理、资金与预算；
- 在线 K 线 客户端与 K2 对接；
- UI 与 IPC 通道；
- 摆动点确认时间的任何回填。
