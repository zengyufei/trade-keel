import { IndicatorInputError } from './errors';

/**
 * True Range（§3.1.1「TR 为 `max(high−low, |high−前 close|, |low−前 close|)`」）。
 *
 * **首根没有前收**，此时 TR 取 `high − low`（口径在 README 与证据里显式记录）。
 */
export function trueRange(high: number, low: number, previousClose: number | undefined): number {
  const range = high - low;
  if (previousClose === undefined) {
    return range;
  }
  return Math.max(range, Math.abs(high - previousClose), Math.abs(low - previousClose));
}

export interface AtrSeries {
  /** 逐根 TR。 */
  readonly tr: readonly number[];
  /** 逐根 ATR(14)；第 `period-1` 根之前没有定义。 */
  readonly atr: readonly (number | null)[];
}

/**
 * ATR 序列（§3.1.1「ATR 以首 14 个 TR 均值初始化，后续 Wilder 递推」）。
 *
 * - `atr[period-1] = mean(TR[0..period-1])`；
 * - `atr[i] = (atr[i-1] × (period-1) + TR[i]) / period`（Wilder 递推）；
 * - 第 `period-1` 根之前返回 `null`。
 */
export function atrSeries(
  highs: readonly number[],
  lows: readonly number[],
  closes: readonly number[],
  period: number,
): AtrSeries {
  if (!Number.isInteger(period) || period <= 0) {
    throw new IndicatorInputError('invalid_period', 'ATR 周期必须是正整数', { period });
  }

  const length = Math.min(highs.length, lows.length, closes.length);
  const tr: number[] = new Array<number>(length);
  for (let index = 0; index < length; index += 1) {
    const previousClose = index === 0 ? undefined : (closes[index - 1] as number);
    tr[index] = trueRange(highs[index] as number, lows[index] as number, previousClose);
  }

  const atr: (number | null)[] = new Array<number | null>(length).fill(null);
  if (length < period) {
    return { tr, atr };
  }

  let sum = 0;
  for (let index = 0; index < period; index += 1) {
    sum += tr[index] as number;
  }
  let previous = sum / period;
  atr[period - 1] = previous;

  for (let index = period; index < length; index += 1) {
    previous = (previous * (period - 1) + (tr[index] as number)) / period;
    atr[index] = previous;
  }
  return { tr, atr };
}
