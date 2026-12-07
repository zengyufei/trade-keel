import { IndicatorInputError } from './errors';

/**
 * EMA 序列（§3.1.1「EMA 以该窗口首 N 个 close 的简单平均初始化，随后逐根按 `2/(N+1)` 递推」）。
 *
 * - 第 `N-1` 根（下标从 0 起）= 首 N 个 close 的简单平均；
 * - 之后每根 `ema = ema_prev + k × (close − ema_prev)`，`k = 2/(N+1)`；
 * - 第 `N-1` 根之前没有定义，返回 `null`（不做 0 填充）。
 *
 * 纯函数：不修改入参，无全局可变状态。
 */
export function emaSeries(closes: readonly number[], period: number): (number | null)[] {
  if (!Number.isInteger(period) || period <= 0) {
    throw new IndicatorInputError('invalid_period', 'EMA 周期必须是正整数', { period });
  }

  const result: (number | null)[] = new Array<number | null>(closes.length).fill(null);
  if (closes.length < period) {
    return result;
  }

  let sum = 0;
  for (let index = 0; index < period; index += 1) {
    sum += closes[index] as number;
  }
  let previous = sum / period;
  result[period - 1] = previous;

  const factor = 2 / (period + 1);
  for (let index = period; index < closes.length; index += 1) {
    const close = closes[index] as number;
    previous = previous + factor * (close - previous);
    result[index] = previous;
  }
  return result;
}
