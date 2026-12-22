/**
 * 策略 B v0.1 指标、摆动点与成交量辅助（REQ-T4-01 / 契约 §2.1、§2.3）。
 *
 * 只复用既有 `indicators/ema.ts`、`indicators/atr.ts` 与 warm-up 窗口选择；
 * 指标值为 IEEE754 number，价格/成交量比较始终走 `Decimal`。数据不足、
 * 未收盘、缺口一律返回 `observable_only`，不静默少算，也不回填确认时间。
 */

import { Decimal } from './decimal';
import {
  IndicatorInputError,
  WARMUP_BARS,
  emaSeries,
  atrSeries,
  selectWarmupWindow,
  type CandleInput,
  type IndicatorRequest,
  type NormalizedCandle,
  type ObservableReason,
} from './indicators';
import { STRATEGY_B_RESEARCH_PARAMS_V01 } from './strategy-b-params';

export interface StrategyBMacdSeries {
  readonly dif: readonly (number | null)[];
  readonly dea: readonly (number | null)[];
  readonly hist: readonly (number | null)[];
}

export interface BIndicatorPoint {
  readonly index: number;
  readonly openTime: string;
  readonly closeTime: string;
  readonly close: number;
  readonly dif: number | null;
  readonly dea: number | null;
  readonly hist: number | null;
  readonly rsi14: number | null;
  readonly atr14: number | null;
}

export interface BIndicatorWindowInfo {
  readonly bars: number;
  readonly fromOpenTime: string;
  readonly toOpenTime: string;
}

export interface StrategyBIndicatorOk {
  readonly status: 'ok';
  readonly reason: null;
  readonly detail: null;
  readonly window: BIndicatorWindowInfo;
  readonly series: readonly BIndicatorPoint[];
  readonly point: BIndicatorPoint;
}

export interface StrategyBIndicatorObservableOnly {
  readonly status: 'observable_only';
  readonly reason: ObservableReason;
  readonly detail: string;
  readonly window: null;
  readonly series: null;
  readonly point: null;
}

export type StrategyBIndicatorOutcome =
  | StrategyBIndicatorOk
  | StrategyBIndicatorObservableOnly;

function assertPositivePeriod(period: number, name: string): void {
  if (!Number.isInteger(period) || period <= 0) {
    throw new IndicatorInputError('invalid_period', `${name} 周期必须是正整数`, { period });
  }
}

/** MACD(12,26,9)：DIF = EMA12 − EMA26；DEA 以首 9 个已定义 DIF 简单平均初始化，再 EMA9。 */
export function macdSeries(
  closes: readonly number[],
  fast: number = STRATEGY_B_RESEARCH_PARAMS_V01.macd_fast,
  slow: number = STRATEGY_B_RESEARCH_PARAMS_V01.macd_slow,
  signal: number = STRATEGY_B_RESEARCH_PARAMS_V01.macd_signal,
): StrategyBMacdSeries {
  assertPositivePeriod(fast, 'MACD fast');
  assertPositivePeriod(slow, 'MACD slow');
  assertPositivePeriod(signal, 'MACD signal');
  const fastEma = emaSeries(closes, fast);
  const slowEma = emaSeries(closes, slow);
  const dif: (number | null)[] = closes.map((_, index) => {
    const fastValue = fastEma[index];
    const slowValue = slowEma[index];
    if (fastValue === null || fastValue === undefined || slowValue === null || slowValue === undefined) {
      return null;
    }
    return fastValue - slowValue;
  });

  const firstDefined = dif.findIndex(value => value !== null);
  const dea: (number | null)[] = new Array<number | null>(closes.length).fill(null);
  if (firstDefined >= 0) {
    const defined: number[] = [];
    for (let index = firstDefined; index < dif.length; index += 1) {
      const value = dif[index];
      if (value !== null && value !== undefined) {
        defined.push(value);
      }
    }
    const deaDefined = emaSeries(defined, signal);
    for (let offset = 0; offset < deaDefined.length; offset += 1) {
      const value = deaDefined[offset];
      if (value !== null && value !== undefined) {
        dea[firstDefined + offset] = value;
      }
    }
  }
  const hist: (number | null)[] = dif.map((value, index) => {
    if (value === null || value === undefined) {
      return null;
    }
    const deaValue = dea[index];
    return deaValue === null || deaValue === undefined ? null : value - deaValue;
  });
  return { dif, dea, hist };
}

function rsiValue(averageGain: number, averageLoss: number): number {
  if (averageGain === 0 && averageLoss === 0) {
    return 50;
  }
  if (averageLoss === 0) {
    return 100;
  }
  if (averageGain === 0) {
    return 0;
  }
  return 100 - 100 / (1 + averageGain / averageLoss);
}

/** RSI(14)：首值取前 14 个涨跌幅均值，之后 Wilder 递推。 */
export function rsiSeries(
  closes: readonly number[],
  period: number = STRATEGY_B_RESEARCH_PARAMS_V01.rsi_period,
): (number | null)[] {
  assertPositivePeriod(period, 'RSI');
  const result: (number | null)[] = new Array<number | null>(closes.length).fill(null);
  if (closes.length <= period) {
    return result;
  }
  let gainSum = 0;
  let lossSum = 0;
  for (let index = 1; index <= period; index += 1) {
    const change = (closes[index] as number) - (closes[index - 1] as number);
    if (change > 0) {
      gainSum += change;
    } else if (change < 0) {
      lossSum += -change;
    }
  }
  let averageGain = gainSum / period;
  let averageLoss = lossSum / period;
  result[period] = rsiValue(averageGain, averageLoss);
  for (let index = period + 1; index < closes.length; index += 1) {
    const change = (closes[index] as number) - (closes[index - 1] as number);
    const gain = change > 0 ? change : 0;
    const loss = change < 0 ? -change : 0;
    averageGain = (averageGain * (period - 1) + gain) / period;
    averageLoss = (averageLoss * (period - 1) + loss) / period;
    result[index] = rsiValue(averageGain, averageLoss);
  }
  return result;
}

function buildPoint(window: readonly NormalizedCandle[]): BIndicatorPoint[] {
  const closes = window.map(candle => candle.close);
  const highs = window.map(candle => candle.high);
  const lows = window.map(candle => candle.low);
  const params = STRATEGY_B_RESEARCH_PARAMS_V01;
  const macd = macdSeries(closes, params.macd_fast, params.macd_slow, params.macd_signal);
  const rsi = rsiSeries(closes, params.rsi_period);
  const atr = atrSeries(highs, lows, closes, params.key_zone_atr_period).atr;
  return window.map((candle, index) => ({
    index,
    openTime: candle.openTime,
    closeTime: candle.closeTime,
    close: candle.close,
    dif: macd.dif[index] ?? null,
    dea: macd.dea[index] ?? null,
    hist: macd.hist[index] ?? null,
    rsi14: rsi[index] ?? null,
    atr14: atr[index] ?? null,
  }));
}

/**
 * 在目标 K 线处计算 MACD / RSI / ATR(14)。
 *
 * warm-up 与既有指标一致：目标 + 之前 199 根连续已收盘 K 线；任何不足或
 * 缺口返回 `observable_only`。目标之后的 K 线只读 `open_time` 用于定位。
 */
export function computeStrategyBIndicators(request: IndicatorRequest): StrategyBIndicatorOutcome {
  const selection = selectWarmupWindow(request);
  if (!selection.ok) {
    return {
      status: 'observable_only',
      reason: selection.reason,
      detail: selection.detail,
      window: null,
      series: null,
      point: null,
    };
  }
  const series = buildPoint(selection.window);
  const first = series[0];
  const point = series[series.length - 1];
  if (first === undefined || point === undefined || series.length !== WARMUP_BARS) {
    return {
      status: 'observable_only',
      reason: 'insufficient_window',
      detail: `窗口不足 ${WARMUP_BARS} 根`,
      window: null,
      series: null,
      point: null,
    };
  }
  return {
    status: 'ok',
    reason: null,
    detail: null,
    window: {
      bars: series.length,
      fromOpenTime: first.openTime,
      toOpenTime: point.openTime,
    },
    series,
    point,
  };
}

export interface BConfirmedSwingOptions {
  readonly left_bars?: number;
  readonly right_bars?: number;
  readonly strict?: boolean;
}

export interface BConfirmedSwing {
  readonly kind: 'high' | 'low';
  readonly center_index: number;
  readonly center_open_time: string;
  readonly center_close_time: string;
  readonly confirm_index: number;
  readonly confirm_time: string;
  readonly price: string;
}

interface PositionedCandle {
  readonly candle: CandleInput;
  readonly openMs: number;
  readonly closeMs: number;
  readonly originalIndex: number;
}

function compareDecimals(
  left: Decimal,
  right: Decimal,
  strict: boolean,
  kind: 'high' | 'low',
): boolean {
  if (kind === 'high') {
    return strict ? left.compare(right) > 0 : left.compare(right) >= 0;
  }
  return strict ? left.compare(right) < 0 : left.compare(right) <= 0;
}

/**
 * 严格左右各 N 根已收盘 K 线确认摆动点；平高/平低不算。
 *
 * 确认时刻固定为中心右侧第 3 根（`right_bars`）的 `close_time`；返回的
 * `center_index` / `confirm_index` 是传入序列按 `open_time` 升序、只保留
 * `state='closed'` 后的下标。目标之后的 K 线不影响已确认的摆动点。
 */
export function detectConfirmedSwings(
  candles: readonly CandleInput[],
  options: BConfirmedSwingOptions = {},
): readonly BConfirmedSwing[] {
  const leftBars = options.left_bars ?? STRATEGY_B_RESEARCH_PARAMS_V01.swing_left_bars;
  const rightBars = options.right_bars ?? STRATEGY_B_RESEARCH_PARAMS_V01.swing_right_bars;
  const strict = options.strict ?? STRATEGY_B_RESEARCH_PARAMS_V01.swing_strict;
  if (!Number.isInteger(leftBars) || leftBars < 1 || !Number.isInteger(rightBars) || rightBars < 1) {
    throw new IndicatorInputError('invalid_period', '摆动点左右确认根数必须是正整数', {
      left: leftBars,
      right: rightBars,
    });
  }
  const positioned: PositionedCandle[] = candles
    .map((candle, originalIndex) => {
      const openMs = Date.parse(candle.open_time);
      const closeMs = Date.parse(candle.close_time);
      return { candle, openMs, closeMs, originalIndex };
    })
    .filter(entry => entry.candle.state === 'closed')
    .sort((left, right) => {
      if (left.openMs !== right.openMs) {
        return left.openMs - right.openMs;
      }
      return left.originalIndex - right.originalIndex;
    });

  const results: BConfirmedSwing[] = [];
  if (positioned.length < leftBars + rightBars + 1) {
    return results;
  }
  const highValues = positioned.map(entry => Decimal.parse(entry.candle.high));
  const lowValues = positioned.map(entry => Decimal.parse(entry.candle.low));

  for (let center = leftBars; center + rightBars < positioned.length; center += 1) {
    const centerHigh = highValues[center] as Decimal;
    const centerLow = lowValues[center] as Decimal;
    let highSwing = true;
    let lowSwing = true;
    for (let offset = -leftBars; offset <= rightBars; offset += 1) {
      if (offset === 0) {
        continue;
      }
      const neighborHigh = highValues[center + offset] as Decimal;
      const neighborLow = lowValues[center + offset] as Decimal;
      if (!compareDecimals(centerHigh, neighborHigh, strict, 'high')) {
        highSwing = false;
      }
      if (!compareDecimals(centerLow, neighborLow, strict, 'low')) {
        lowSwing = false;
      }
    }
    const centerBar = positioned[center] as PositionedCandle;
    const confirmBar = positioned[center + rightBars] as PositionedCandle;
    const common = {
      center_index: center,
      center_open_time: centerBar.candle.open_time,
      center_close_time: centerBar.candle.close_time,
      confirm_index: center + rightBars,
      confirm_time: confirmBar.candle.close_time,
    };
    if (highSwing) {
      results.push({ kind: 'high', ...common, price: centerHigh.toString() });
    }
    if (lowSwing) {
      results.push({ kind: 'low', ...common, price: centerLow.toString() });
    }
  }
  return results.sort((left, right) => {
    if (left.confirm_index !== right.confirm_index) {
      return left.confirm_index - right.confirm_index;
    }
    if (left.center_index !== right.center_index) {
      return left.center_index - right.center_index;
    }
    return left.kind < right.kind ? -1 : left.kind > right.kind ? 1 : 0;
  });
}

export interface BVolumeWeakeningInput {
  readonly previous_volume: string;
  readonly new_volume: string;
  readonly prior_volumes: readonly string[];
  readonly median_ratio?: string;
}

export interface BVolumeWeakeningOutcome {
  readonly status: 'ok' | 'observable_only';
  readonly reason: ObservableReason | null;
  readonly detail: string | null;
  readonly lookback_bars: number;
  readonly previous_volume: string | null;
  readonly new_volume: string | null;
  readonly median: string | null;
  readonly threshold_ratio: string | null;
  readonly threshold: string | null;
  readonly weaker: boolean;
}

function isUsableVolume(value: unknown): value is string {
  return typeof value === 'string' && value.trim() !== '';
}

/**
 * 成交量减弱：新极值中心量 < 前一极值中心量，且严格小于
 * `0.9 × median(新极值中心之前 20 根已收盘 5m 成交量)`（中位数为第 10/11
 * 小值均值，用 Decimal 精确比较；等于阈值不算减弱）。
 */
export function evaluateVolumeWeakening(
  input: BVolumeWeakeningInput,
): BVolumeWeakeningOutcome {
  const lookback = STRATEGY_B_RESEARCH_PARAMS_V01.volume_lookback_bars;
  const ratio = input.median_ratio ?? STRATEGY_B_RESEARCH_PARAMS_V01.volume_median_ratio;
  const base = {
    lookback_bars: lookback,
    threshold_ratio: ratio,
  };
  if (!isUsableVolume(input.previous_volume) || !isUsableVolume(input.new_volume)) {
    return {
      ...base,
      status: 'observable_only',
      reason: 'insufficient_window',
      detail: '极值中心 K 线成交量缺失',
      previous_volume: null,
      new_volume: null,
      median: null,
      threshold: null,
      weaker: false,
    };
  }
  if (!Array.isArray(input.prior_volumes) || input.prior_volumes.length < lookback) {
    return {
      ...base,
      status: 'observable_only',
      reason: 'insufficient_window',
      detail: `之前已收盘 5m 成交量不足 ${lookback} 根`,
      previous_volume: Decimal.parse(input.previous_volume).toString(),
      new_volume: Decimal.parse(input.new_volume).toString(),
      median: null,
      threshold: null,
      weaker: false,
    };
  }
  const priorSlice = input.prior_volumes.slice(input.prior_volumes.length - lookback);
  if (priorSlice.some(volume => !isUsableVolume(volume))) {
    return {
      ...base,
      status: 'observable_only',
      reason: 'insufficient_window',
      detail: '成交量窗口存在缺失值',
      previous_volume: Decimal.parse(input.previous_volume).toString(),
      new_volume: Decimal.parse(input.new_volume).toString(),
      median: null,
      threshold: null,
      weaker: false,
    };
  }
  const values = priorSlice.map(volume => Decimal.parse(volume));
  const sorted = [...values].sort((left, right) => left.compare(right));
  const middle = Math.floor(lookback / 2);
  const lower = sorted[middle - 1] as Decimal;
  const upper = sorted[middle] as Decimal;
  // 20 根中位数 = 第 10/11 小值均值；保留 9 位标度做精确严格比较。
  const medianExact = Decimal.fromScaledUnits((lower.units + upper.units) * 5n, 9);
  const thresholdExact = medianExact.multiply(Decimal.parse(ratio));
  const previous = Decimal.parse(input.previous_volume);
  const current = Decimal.parse(input.new_volume);
  const weaker =
    current.compare(previous) < 0 && current.compare(thresholdExact) < 0;
  return {
    ...base,
    status: 'ok',
    reason: null,
    detail: null,
    previous_volume: previous.toString(),
    new_volume: current.toString(),
    median: medianExact.toString(),
    threshold: thresholdExact.toString(),
    weaker,
  };
}
