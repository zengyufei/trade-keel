import { adxSeries } from './adx';
import { atrSeries } from './atr';
import { emaSeries } from './ema';
import {
  ADX_PERIOD,
  ATR_PERIOD,
  EMA20_PERIOD,
  EMA50_PERIOD,
} from './types';
import type { IndicatorPoint } from './types';
import type { NormalizedCandle } from './window';

/**
 * 把窗口内的 K 线算成逐根指标序列。
 *
 * 只依赖入参（窗口），不读全局状态、不做 I/O，因此同一窗口必然得到同一结果。
 */
export function computeIndicatorSeries(window: readonly NormalizedCandle[]): IndicatorPoint[] {
  const closes = window.map((candle) => candle.close);
  const highs = window.map((candle) => candle.high);
  const lows = window.map((candle) => candle.low);

  const ema20 = emaSeries(closes, EMA20_PERIOD);
  const ema50 = emaSeries(closes, EMA50_PERIOD);
  const { tr, atr } = atrSeries(highs, lows, closes, ATR_PERIOD);
  const adx = adxSeries(highs, lows, tr, ADX_PERIOD);

  return window.map((candle, index) => ({
    index,
    openTime: candle.openTime,
    closeTime: candle.closeTime,
    close: candle.close,
    ema20: ema20[index] ?? null,
    ema50: ema50[index] ?? null,
    tr: tr[index] as number,
    atr14: atr[index] ?? null,
    plusDm: adx.plusDm[index] as number,
    minusDm: adx.minusDm[index] as number,
    smoothedTr: adx.smoothedTr[index] ?? null,
    smoothedPlusDm: adx.smoothedPlusDm[index] ?? null,
    smoothedMinusDm: adx.smoothedMinusDm[index] ?? null,
    plusDi: adx.plusDi[index] ?? null,
    minusDi: adx.minusDi[index] ?? null,
    dx: adx.dx[index] ?? null,
    adx14: adx.adx[index] ?? null,
  }));
}
