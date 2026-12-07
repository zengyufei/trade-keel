import { IndicatorInputError } from './errors';

export interface AdxSeries {
  /** 逐根 +DM；首根无前高/前低，按 0 计。 */
  readonly plusDm: readonly number[];
  /** 逐根 −DM；首根无前高/前低，按 0 计。 */
  readonly minusDm: readonly number[];
  /** Wilder 平滑 14 期 TR。 */
  readonly smoothedTr: readonly (number | null)[];
  /** Wilder 平滑 14 期 +DM。 */
  readonly smoothedPlusDm: readonly (number | null)[];
  /** Wilder 平滑 14 期 −DM。 */
  readonly smoothedMinusDm: readonly (number | null)[];
  /** +DI；平滑 TR 为 0 时为 0。 */
  readonly plusDi: readonly (number | null)[];
  /** −DI；平滑 TR 为 0 时为 0。 */
  readonly minusDi: readonly (number | null)[];
  /** DX；`+DI + −DI` 为 0 时为 0。 */
  readonly dx: readonly (number | null)[];
  /** ADX；首 14 个 DX 均值初始化后 Wilder 递推。 */
  readonly adx: readonly (number | null)[];
}

/**
 * +DM / −DM（§3.1.1 原文口径）：
 *
 * - `+DM = max(high − 前 high, 0)`，**若不大于 `前 low − low` 则为 0**；
 * - `−DM = max(前 low − low, 0)`，**若不大于 `high − 前 high` 则为 0**。
 *
 * 首根没有前一根，`+DM = −DM = 0`，并按 0 计入首个 14 根均值。
 */
export function directionalMovement(
  high: number,
  low: number,
  previousHigh: number | undefined,
  previousLow: number | undefined,
): { plusDm: number; minusDm: number } {
  if (previousHigh === undefined || previousLow === undefined) {
    return { plusDm: 0, minusDm: 0 };
  }
  const upMove = high - previousHigh;
  const downMove = previousLow - low;

  let plusDm = upMove > 0 ? upMove : 0;
  if (plusDm <= downMove) {
    plusDm = 0;
  }
  let minusDm = downMove > 0 ? downMove : 0;
  if (minusDm <= upMove) {
    minusDm = 0;
  }
  return { plusDm, minusDm };
}

/**
 * ADX 序列（§3.1.1）。
 *
 * 口径：
 * - Wilder 平滑 14 期 TR/+DM/−DM：首 14 个值取简单平均，之后
 *   `smoothed = (smoothed_prev × (period-1) + current) / period`（与 ATR 同一口径）；
 * - 平滑 TR 为 0 时 `+DI`、`−DI` 全为 0；否则 `+DI = 100 × 平滑 +DM / 平滑 TR`，`−DI` 镜像；
 * - `DX = 100 × |+DI − −DI| / (+DI + −DI)`，分母为 0 时 DX = 0；
 * - ADX 取首 14 个 DX 的简单平均初始化，之后同样 Wilder 递推。
 *
 * 下标对齐（`period = 14`）：
 * - 下标 `0..12`：平滑值与 DI/DX 尚未定义，返回 `null`；
 * - 下标 `13`：首个平滑 TR/+DM/−DM 与首个 DX；
 * - 下标 `26`：首个 ADX（首 14 个 DX = 下标 `13..26` 的平均）。
 */
export function adxSeries(
  highs: readonly number[],
  lows: readonly number[],
  tr: readonly number[],
  period: number,
): AdxSeries {
  if (!Number.isInteger(period) || period <= 0) {
    throw new IndicatorInputError('invalid_period', 'ADX 周期必须是正整数', { period });
  }

  const length = Math.min(highs.length, lows.length, tr.length);
  const plusDm: number[] = new Array<number>(length);
  const minusDm: number[] = new Array<number>(length);
  for (let index = 0; index < length; index += 1) {
    const movement = directionalMovement(
      highs[index] as number,
      lows[index] as number,
      index === 0 ? undefined : (highs[index - 1] as number),
      index === 0 ? undefined : (lows[index - 1] as number),
    );
    plusDm[index] = movement.plusDm;
    minusDm[index] = movement.minusDm;
  }

  const smoothedTr = wilderSmooth(tr, period);
  const smoothedPlusDm = wilderSmooth(plusDm, period);
  const smoothedMinusDm = wilderSmooth(minusDm, period);

  const plusDi: (number | null)[] = new Array<number | null>(length).fill(null);
  const minusDi: (number | null)[] = new Array<number | null>(length).fill(null);
  const dx: (number | null)[] = new Array<number | null>(length).fill(null);

  for (let index = period - 1; index < length; index += 1) {
    const smoothedTrValue = smoothedTr[index] as number;
    if (smoothedTrValue === 0) {
      plusDi[index] = 0;
      minusDi[index] = 0;
    } else {
      plusDi[index] = (100 * (smoothedPlusDm[index] as number)) / smoothedTrValue;
      minusDi[index] = (100 * (smoothedMinusDm[index] as number)) / smoothedTrValue;
    }
    const denominator = (plusDi[index] as number) + (minusDi[index] as number);
    dx[index] =
      denominator === 0
        ? 0
        : (100 * Math.abs((plusDi[index] as number) - (minusDi[index] as number))) / denominator;
  }

  const adx: (number | null)[] = new Array<number | null>(length).fill(null);
  const firstDxIndex = period - 1;
  const lastInitIndex = firstDxIndex + period - 1;
  if (length > lastInitIndex) {
    let sum = 0;
    for (let index = firstDxIndex; index <= lastInitIndex; index += 1) {
      sum += dx[index] as number;
    }
    let previous = sum / period;
    adx[lastInitIndex] = previous;
    for (let index = lastInitIndex + 1; index < length; index += 1) {
      previous = (previous * (period - 1) + (dx[index] as number)) / period;
      adx[index] = previous;
    }
  }

  return {
    plusDm,
    minusDm,
    smoothedTr,
    smoothedPlusDm,
    smoothedMinusDm,
    plusDi,
    minusDi,
    dx,
    adx,
  };
}

/**
 * Wilder 平滑：首 `period` 个值取简单平均，之后
 * `smoothed = (smoothed_prev × (period-1) + current) / period`。
 */
export function wilderSmooth(values: readonly number[], period: number): (number | null)[] {
  const result: (number | null)[] = new Array<number | null>(values.length).fill(null);
  if (values.length < period) {
    return result;
  }
  let sum = 0;
  for (let index = 0; index < period; index += 1) {
    sum += values[index] as number;
  }
  let previous = sum / period;
  result[period - 1] = previous;
  for (let index = period; index < values.length; index += 1) {
    previous = (previous * (period - 1) + (values[index] as number)) / period;
    result[index] = previous;
  }
  return result;
}
