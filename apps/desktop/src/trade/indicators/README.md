# trade/indicators — 策略 A 共用预热窗口与指标（#28 / REQ-T2-10）

纯函数模块：输入目标 K 线及之前 199 根**连续、已确认收盘、UTC 对齐**的 K 线，
输出 EMA(20)/EMA(50)、ATR(14)、ADX(14) 的逐根序列与目标根单点。

口径来源：`交易策略与产品方案.md` §3.1.1（原文为准）与
`docs/architecture/t2-execution-contract.md` §10.1。

## 1. 边界

**做**：warm-up 窗口选取与校验、EMA/TR/ATR/DM/DI/DX/ADX 的逐根计算、只观察状态。

**不做**：策略信号、回撤带/趋势线、摆动点、订单执行、在线 K 线 客户端、UI、资金与 K2。
本模块**不产出信号**，也不读任何行情源。

**数值纪律**：输入只接受十进制字符串（K 线契约 §4.6），内部才转成 IEEE754 number。
指标值**不用于下单数值路径**——下单数值仍走 #27 的 Decimal；本模块不写任何持久化/审计字段，
没有 I/O、没有全局可变状态（同输入必得同输出）。

## 2. 公式口径

记窗口下标 `0..199`（`0` = 窗口首根，`199` = 目标 K 线），
`close[i]`/`high[i]`/`low[i]` 为该根的收盘价、最高价、最低价。

### 2.1 TR / ATR(14)

```text
TR[0] = high[0] - low[0]                                    // 首根无前收
TR[i] = max(high[i]-low[i], |high[i]-close[i-1]|, |low[i]-close[i-1]|)   (i >= 1)
ATR[13] = mean(TR[0..13])                                   // 首 14 个 TR 的简单平均
ATR[i] = (ATR[i-1] * 13 + TR[i]) / 14                       // Wilder 递推 (i >= 14)
```

**首根 TR 口径**：首根没有前收，`TR[0]` 取 `high - low`（在证据与测试里显式记录）。

### 2.2 +DM / -DM / Wilder 平滑 / DI / DX / ADX(14)

```text
upMove   = high[i] - high[i-1]
downMove = low[i-1] - low[i]
+DM[i] = max(upMove, 0);  若 +DM[i] <= downMove 则 +DM[i] = 0
-DM[i] = max(downMove, 0);  若 -DM[i] <= upMove 则 -DM[i] = 0
```

首根没有前一根，`+DM[0] = -DM[0] = 0`（按 0 计入首个 14 根均值）。

Wilder 平滑（首 `period` 个取简单平均，之后 `(prev * (period-1) + current) / period`）：

```text
smoothedTR[13]  = mean(TR[0..13]);   smoothedTR[i]  = (smoothedTR[i-1]*13 + TR[i]) / 14
smoothed+DM[13] = mean(+DM[0..13]);  smoothed+DM[i] = (smoothed+DM[i-1]*13 + +DM[i]) / 14
smoothed-DM[13] = mean(-DM[0..13]);  smoothed-DM[i] = (smoothed-DM[i-1]*13 + -DM[i]) / 14
```

DI / DX / ADX：

```text
若 smoothedTR[i] == 0:  +DI[i] = -DI[i] = 0
否则: +DI[i] = 100 * smoothed+DM[i] / smoothedTR[i]，-DI[i] = 100 * smoothed-DM[i] / smoothedTR[i]
DX[i] = 100 * |+DI[i] - (-DI[i])| / (+DI[i] + (-DI[i]));  分母为 0 时 DX[i] = 0
ADX[26] = mean(DX[13..26])                                // 首 14 个 DX 的简单平均
ADX[i]  = (ADX[i-1] * 13 + DX[i]) / 14                    // i >= 27
```

**下标对齐（period = 14）**：下标 `0..12` 的平滑值、DI、DX 尚未定义（返回 `null`）；
下标 `13` 是首个平滑值与首个 DX；下标 `26` 是首个 ADX。

### 2.3 EMA(20) / EMA(50)

```text
EMA(N)[N-1] = mean(close[0..N-1])                           // 首 N 个 close 的简单平均
EMA(N)[i]   = EMA(N)[i-1] + (2/(N+1)) * (close[i] - EMA(N)[i-1])   (i >= N)
```

### 2.4 口径判定说明（与 §3.1.1 原文的对应）

- **平滑 TR 与 ATR 同源**：原文先定义「ATR 以首 14 个 TR 均值初始化，后续 Wilder 递推」，
  再说 ADX「用 Wilder 平滑 14 期 TR/+DM/-DM」。本模块据此让 **平滑 TR 与 ATR 完全同口径**
  （同初值、同递推，逐位相等），测试里有一条断言逐根核对这一恒等式。
- **首根 +DM/-DM 按 0**：原文没有定义「没有前一根」时的 +DM/-DM，本模块取 0，
  并让它进入首个 14 根均值，使平滑 DM 与平滑 TR 的窗口对齐（同为下标 `0..13`）。
- **未定义的指标返回 `null`**，不做 0 填充，避免下游把「还没算出来」误读成「算出来是 0」。

## 3. 窗口与「只观察」状态

窗口 = 目标 K 线 + 之前 199 根，共 **200 根**（`WARMUP_BARS`），逐条判定：

| 条件 | 结果 |
| --- | --- |
| 目标 K 线不在输入里 | `observable_only` / `target_missing` |
| 目标及之前不足 200 根 | `observable_only` / `insufficient_window` |
| 窗口内存在 `state != closed` | `observable_only` / `unclosed_candle` |
| 起点不在该周期的 UTC 对齐网格上 | `observable_only` / `not_utc_aligned` |
| `close_time != open_time + 周期时长` | `observable_only` / `period_mismatch` |
| 相邻间隔 > 一个周期 | `observable_only` / `window_gap` |
| 相邻间隔 < 一个周期 | `observable_only` / `period_mismatch` |

`observable_only` 时 `series`/`point`/`window` 一律为 `null`：**不返回任何数值**，
绝不静默用更短的窗口少算。

周期与时长：`5m` = 5 分钟、`1h` = 1 小时、`4h` = 4 小时、`1d` = 24 小时（`00:00 UTC` 收盘）。

## 4. 时间安全

- 调用方必须显式给出 `target_open_time`；模块**不会**自动取最后一根。
- 目标之后的行**只读取 `open_time`** 用于定位（排序与截断）；其 OHLC、收盘时间与状态
  **既不解析也不参与计算**。因此目标之后的数据（哪怕是极端价格、哪怕是坏数据）
  对结果**逐位无影响**，也不会让目标根的计算报错。
- 例外：**时间戳字段本身必须可解析**——即使是目标之后的行，`open_time` 非法仍抛
  `IndicatorInputError`（`invalid_timestamp`），因为它要参与定位。
- 计算只读 `open_time <= target_open_time` 的行。
- 本模块不实现摆动点，因此不存在「把确认时间回填到中心 K 线」的面。

## 5. API

```ts
import { computeSeries, computeAtTarget } from './indicators';

const outcome = computeSeries({
  inst_id: 'BTC-USDT-SWAP',
  bar: '1h',
  target_open_time: '2026-01-09T07:00:00Z',
  candles: [], // kline.contract/v1 的 candle 结构子集
});

if (outcome.status === 'ok') {
  outcome.series; // 200 项逐根指标（末项 = 目标 K 线）
  outcome.point; // 目标根单点
} else {
  outcome.reason; // 'insufficient_window' | 'window_gap' | ...
  outcome.detail; // 定位信息：根数、下标与时间，不含价格与凭证
}
```

导出的原语（供复用与单测）：`emaSeries`、`atrSeries`、`trueRange`、`adxSeries`、
`directionalMovement`、`wilderSmooth`、`selectWarmupWindow`、`BAR_DURATION_MS`。

## 6. 运行与验证

```sh
cd apps/desktop
npm run typecheck
npm run build
npm test                    # 含 test/trade-indicators.test.mjs
```

预期值由**独立实现**生成（Python `decimal`，60 位精度，不共享本模块代码）：

```sh
python3 output/issue-28/tools/expected_values.py
```

固定样本与逐项推导见 `output/issue-28/README.md`。
