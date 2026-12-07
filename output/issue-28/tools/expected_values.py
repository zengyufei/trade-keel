#!/usr/bin/env python3
"""#28 独立预期值生成器（独立于 TypeScript 实现）。

用途：给 `apps/desktop/test/trade-indicators.test.mjs` 提供**逐根预期值**。
本脚本按 `交易策略与产品方案.md` §3.1.1 的文字公式，用 Python 的
`decimal.Decimal`（60 位精度，无二进制浮点误差）**独立重写**一遍，
与 `apps/desktop/src/trade/indicators/**` 不共享任何代码。

生成物：
  - `fixtures/series-1h-seed.json`  260 根 1h 合成 K 线 + 前 200 根的逐根预期值
  - `fixtures/flat-1h.json`        200 根恒定价格 K 线 + 逐根预期值（零分母路径）

运行：
  python3 output/issue-28/tools/expected_values.py

合成数据是**确定性**的（自带 LCG，固定种子），不含任何真实行情或凭证。
"""

from __future__ import annotations

import datetime
import json
import os
from decimal import Decimal, getcontext

getcontext().prec = 60

EMA20_PERIOD = 20
EMA50_PERIOD = 50
ATR_PERIOD = 14
ADX_PERIOD = 14
WARMUP_BARS = 200

OUTPUT_DIR = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "fixtures")


# --------------------------------------------------------------------------
# 独立公式实现（逐条照 §3.1.1 文字翻译，全部用 Decimal）
# --------------------------------------------------------------------------


def ema_series(closes: list[Decimal], period: int) -> list[Decimal | None]:
    """EMA：首 N 个 close 的简单平均初始化，之后按 2/(N+1) 递推。"""
    out: list[Decimal | None] = [None] * len(closes)
    if len(closes) < period:
        return out
    previous = sum(closes[:period], Decimal(0)) / Decimal(period)
    out[period - 1] = previous
    factor = Decimal(2) / Decimal(period + 1)
    for index in range(period, len(closes)):
        previous = previous + factor * (closes[index] - previous)
        out[index] = previous
    return out


def true_range(high: Decimal, low: Decimal, previous_close: Decimal | None) -> Decimal:
    """TR = max(high-low, |high-前 close|, |low-前 close|)；首根无前收时取 high-low。"""
    span = high - low
    if previous_close is None:
        return span
    return max(span, abs(high - previous_close), abs(low - previous_close))


def wilder_smooth(values: list[Decimal], period: int) -> list[Decimal | None]:
    """Wilder 平滑：首 period 个值取简单平均，之后 (prev*(period-1)+current)/period。"""
    out: list[Decimal | None] = [None] * len(values)
    if len(values) < period:
        return out
    previous = sum(values[:period], Decimal(0)) / Decimal(period)
    out[period - 1] = previous
    for index in range(period, len(values)):
        previous = (previous * Decimal(period - 1) + values[index]) / Decimal(period)
        out[index] = previous
    return out


def atr_series(
    highs: list[Decimal], lows: list[Decimal], closes: list[Decimal], period: int
) -> tuple[list[Decimal], list[Decimal | None]]:
    """ATR：首 14 个 TR 均值初始化，之后 Wilder 递推。"""
    tr: list[Decimal] = []
    for index in range(len(closes)):
        previous_close = None if index == 0 else closes[index - 1]
        tr.append(true_range(highs[index], lows[index], previous_close))
    atr = wilder_smooth(tr, period)
    return tr, atr


def directional_movement(
    highs: list[Decimal], lows: list[Decimal]
) -> tuple[list[Decimal], list[Decimal]]:
    """+DM/-DM 按 §3.1.1 的「不大于则 0」规则；首根无前高/前低，按 0 计。"""
    plus_dm: list[Decimal] = [Decimal(0)] * len(highs)
    minus_dm: list[Decimal] = [Decimal(0)] * len(highs)
    for index in range(1, len(highs)):
        up_move = highs[index] - highs[index - 1]
        down_move = lows[index - 1] - lows[index]
        plus = up_move if up_move > 0 else Decimal(0)
        if plus <= down_move:
            plus = Decimal(0)
        minus = down_move if down_move > 0 else Decimal(0)
        if minus <= up_move:
            minus = Decimal(0)
        plus_dm[index] = plus
        minus_dm[index] = minus
    return plus_dm, minus_dm


def adx_series(
    highs: list[Decimal], lows: list[Decimal], tr: list[Decimal], period: int
) -> dict[str, list[Decimal | None]]:
    """ADX：Wilder 平滑 14 期 TR/+DM/-DM → DI → DX → 首 14 个 DX 均值后 Wilder。"""
    length = len(tr)
    plus_dm, minus_dm = directional_movement(highs, lows)
    smoothed_tr = wilder_smooth(tr, period)
    smoothed_plus_dm = wilder_smooth(plus_dm, period)
    smoothed_minus_dm = wilder_smooth(minus_dm, period)

    plus_di: list[Decimal | None] = [None] * length
    minus_di: list[Decimal | None] = [None] * length
    dx: list[Decimal | None] = [None] * length
    for index in range(period - 1, length):
        if smoothed_tr[index] == 0:
            plus_di[index] = Decimal(0)
            minus_di[index] = Decimal(0)
        else:
            plus_di[index] = Decimal(100) * smoothed_plus_dm[index] / smoothed_tr[index]
            minus_di[index] = Decimal(100) * smoothed_minus_dm[index] / smoothed_tr[index]
        denominator = plus_di[index] + minus_di[index]
        if denominator == 0:
            dx[index] = Decimal(0)
        else:
            dx[index] = Decimal(100) * abs(plus_di[index] - minus_di[index]) / denominator

    adx: list[Decimal | None] = [None] * length
    first_dx = period - 1
    last_init = first_dx + period - 1
    if length > last_init:
        previous = sum(dx[first_dx : last_init + 1], Decimal(0)) / Decimal(period)
        adx[last_init] = previous
        for index in range(last_init + 1, length):
            previous = (previous * Decimal(period - 1) + dx[index]) / Decimal(period)
            adx[index] = previous

    return {
        "plus_dm": plus_dm,
        "minus_dm": minus_dm,
        "smoothed_tr": smoothed_tr,
        "smoothed_plus_dm": smoothed_plus_dm,
        "smoothed_minus_dm": smoothed_minus_dm,
        "plus_di": plus_di,
        "minus_di": minus_di,
        "dx": dx,
        "adx": adx,
    }


# --------------------------------------------------------------------------
# 合成样本（确定性 LCG，无真实行情）
# --------------------------------------------------------------------------


class Lcg:
    """线性同余发生器：固定种子 ⇒ 完全可重复的合成价格路径。"""

    def __init__(self, seed: int) -> None:
        self.state = seed & 0xFFFFFFFFFFFFFFFF

    def next_unit(self) -> Decimal:
        self.state = (self.state * 6364136223846793005 + 1442695040888963407) & 0xFFFFFFFFFFFFFFFF
        return Decimal(self.state) / Decimal(1 << 64)


def quantize_price(value: Decimal) -> Decimal:
    return value.quantize(Decimal("0.1"))


def build_candles(count: int, start_epoch_s: int, step_s: int, seed: int) -> list[dict[str, str]]:
    """合成 count 根 1h K 线：价格路径由 LCG 决定，四舍五入到 0.1。"""
    rng = Lcg(seed)
    price = Decimal("100000.00")
    candles: list[dict[str, str]] = []
    for index in range(count):
        drift = (rng.next_unit() - Decimal("0.5")) * Decimal("0.006")
        close = price * (Decimal(1) + drift)
        open_price = price * (Decimal(1) + (rng.next_unit() - Decimal("0.5")) * Decimal("0.001"))
        span = price * (Decimal("0.0004") + rng.next_unit() * Decimal("0.003"))
        high = max(open_price, close) + span * rng.next_unit()
        low = min(open_price, close) - span * rng.next_unit()
        if low <= 0:
            low = Decimal("0.1")
        if high < low:
            high = low
        open_q = quantize_price(open_price)
        close_q = quantize_price(close)
        high_q = quantize_price(high)
        low_q = quantize_price(low)
        if high_q < max(open_q, close_q):
            high_q = max(open_q, close_q)
        if low_q > min(open_q, close_q):
            low_q = min(open_q, close_q)
        open_time = start_epoch_s + index * step_s
        candles.append(
            {
                "open_time": iso_utc(open_time),
                "close_time": iso_utc(open_time + step_s),
                "open": str(open_q),
                "high": str(high_q),
                "low": str(low_q),
                "close": str(close_q),
                "state": "closed",
            }
        )
        price = close
    return candles


def build_flat_candles(count: int, start_epoch_s: int, step_s: int, price: str) -> list[dict[str, str]]:
    """恒定价格序列：TR 恒为 0 ⇒ 平滑 TR 为 0 ⇒ DI/DX 分母为 0 的路径。"""
    candles: list[dict[str, str]] = []
    for index in range(count):
        open_time = start_epoch_s + index * step_s
        candles.append(
            {
                "open_time": iso_utc(open_time),
                "close_time": iso_utc(open_time + step_s),
                "open": price,
                "high": price,
                "low": price,
                "close": price,
                "state": "closed",
            }
        )
    return candles


def iso_utc(epoch_s: int) -> str:
    return (
        datetime.datetime.fromtimestamp(epoch_s, tz=datetime.timezone.utc)
        .strftime("%Y-%m-%dT%H:%M:%SZ")
    )


# --------------------------------------------------------------------------
# 预期值序列化
# --------------------------------------------------------------------------


def format_decimal(value: Decimal | None) -> str | None:
    if value is None:
        return None
    quantized = value.quantize(Decimal("1e-15"))
    return format(quantized, "f")


def build_expected(candles: list[dict[str, str]]) -> list[dict[str, object]]:
    closes = [Decimal(candle["close"]) for candle in candles]
    highs = [Decimal(candle["high"]) for candle in candles]
    lows = [Decimal(candle["low"]) for candle in candles]
    ema20 = ema_series(closes, EMA20_PERIOD)
    ema50 = ema_series(closes, EMA50_PERIOD)
    tr, atr = atr_series(highs, lows, closes, ATR_PERIOD)
    adx = adx_series(highs, lows, tr, ADX_PERIOD)
    expected: list[dict[str, object]] = []
    for index, candle in enumerate(candles):
        expected.append(
            {
                "index": index,
                "open_time": candle["open_time"],
                "close_time": candle["close_time"],
                "close": candle["close"],
                "ema20": format_decimal(ema20[index]),
                "ema50": format_decimal(ema50[index]),
                "tr": format_decimal(tr[index]),
                "atr14": format_decimal(atr[index]),
                "plus_dm": format_decimal(adx["plus_dm"][index]),
                "minus_dm": format_decimal(adx["minus_dm"][index]),
                "smoothed_tr": format_decimal(adx["smoothed_tr"][index]),
                "smoothed_plus_dm": format_decimal(adx["smoothed_plus_dm"][index]),
                "smoothed_minus_dm": format_decimal(adx["smoothed_minus_dm"][index]),
                "plus_di": format_decimal(adx["plus_di"][index]),
                "minus_di": format_decimal(adx["minus_di"][index]),
                "dx": format_decimal(adx["dx"][index]),
                "adx14": format_decimal(adx["adx"][index]),
            }
        )
    return expected


def write_fixture(name: str, payload: dict[str, object]) -> None:
    os.makedirs(OUTPUT_DIR, exist_ok=True)
    path = os.path.join(OUTPUT_DIR, name)
    with open(path, "w", encoding="utf-8") as handle:
        json.dump(payload, handle, ensure_ascii=False, indent=1, sort_keys=False)
        handle.write("\n")
    print(f"wrote {os.path.relpath(path)}")


def main() -> None:
    hour = 3600
    start = 1767225600  # 2026-01-01T00:00:00Z

    seeded = build_candles(260, start, hour, seed=20261207)
    seeded_window = seeded[:WARMUP_BARS]
    write_fixture(
        "series-1h-seed.json",
        {
            "description": (
                "确定性合成 1h K 线（LCG 种子 20261207）；目标根为前 200 根中的最后一根，"
                "其后 60 根用于验证『未来数据不影响结果』。"
            ),
            "generator": "output/issue-28/tools/expected_values.py",
            "inst_id": "BTC-USDT-SWAP",
            "bar": "1h",
            "window_bars": WARMUP_BARS,
            "window_open_time": seeded_window[0]["open_time"],
            "target_open_time": seeded_window[-1]["open_time"],
            "candles": seeded,
            "expected": build_expected(seeded_window),
        },
    )

    flat = build_flat_candles(WARMUP_BARS, start, hour, "100.0")
    write_fixture(
        "flat-1h.json",
        {
            "description": (
                "恒定价格 100.0 的 1h K 线：TR 恒为 0 ⇒ 平滑 TR 为 0 ⇒ +DI/-DI 为 0 ⇒ "
                "DX 分母为 0 ⇒ DX/ADX 为 0（零分母路径）。"
            ),
            "generator": "output/issue-28/tools/expected_values.py",
            "inst_id": "BTC-USDT-SWAP",
            "bar": "1h",
            "window_bars": WARMUP_BARS,
            "window_open_time": flat[0]["open_time"],
            "target_open_time": flat[-1]["open_time"],
            "candles": flat,
            "expected": build_expected(flat),
        },
    )


if __name__ == "__main__":
    main()
