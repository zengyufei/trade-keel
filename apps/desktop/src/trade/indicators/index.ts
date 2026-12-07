/**
 * 策略 A 共用指标模块（#28 / REQ-T2-10）的公开入口。
 *
 * 提供两件事：
 * 1. **warm-up 窗口**：目标 K 线 + 之前 199 根连续已收盘 K 线，按 UTC 周期对齐；
 * 2. **指标值**：EMA(20)/EMA(50)、ATR(14)、ADX(14)，逐根序列与目标根单点。
 *
 * 边界（§3.1.1 + T2 契约 §10.1）：
 * - 数据不足/缺口/周期不匹配 → `observable_only`，**不产生可交易结论**，也不静默少算；
 * - 只使用下标 ≤ 目标 K 线的数据，未来 K 线不影响结果；
 * - 指标值是 IEEE754 number，**不进入下单数值路径**（下单数值仍走 #27 的 Decimal），
 *   也不写任何持久化/审计字段。
 */
import { computeIndicatorSeries } from './series';
import { selectWarmupWindow } from './window';
import type {
  IndicatorOutcome,
  IndicatorPoint,
  IndicatorRequest,
  IndicatorTargetOutcome,
  ObservableReason,
} from './types';

export {
  ADX_PERIOD,
  ATR_PERIOD,
  EMA20_PERIOD,
  EMA50_PERIOD,
  INDICATOR_BARS,
  WARMUP_BARS,
} from './types';
export type {
  CandleInput,
  IndicatorBar,
  IndicatorOutcome,
  IndicatorPoint,
  IndicatorRequest,
  IndicatorSeriesOk,
  IndicatorTargetOutcome,
  IndicatorTargetOk,
  IndicatorWindowInfo,
  ObservableReason,
} from './types';
export { IndicatorInputError, isIndicatorInputError } from './errors';
export type { IndicatorInputErrorCode } from './errors';
export { BAR_DURATION_MS, selectWarmupWindow } from './window';
export type { NormalizedCandle, WindowSelection } from './window';
export { emaSeries } from './ema';
export { atrSeries, trueRange } from './atr';
export type { AtrSeries } from './atr';
export { adxSeries, directionalMovement, wilderSmooth } from './adx';
export type { AdxSeries } from './adx';

function observableOnly(reason: ObservableReason, detail: string): IndicatorOutcome {
  return {
    status: 'observable_only',
    reason,
    detail,
    window: null,
    series: null,
    point: null,
  };
}

/**
 * 计算目标 K 线上的逐根指标序列。
 *
 * 成功时 `series` 恒为 200 项（下标 0 = 窗口首根，下标 199 = 目标 K 线）。
 */
export function computeSeries(request: IndicatorRequest): IndicatorOutcome {
  const selection = selectWarmupWindow(request);
  if (!selection.ok) {
    return observableOnly(selection.reason, selection.detail);
  }

  const series = computeIndicatorSeries(selection.window);
  const first = series[0] as IndicatorPoint;
  const point = series[series.length - 1] as IndicatorPoint;
  return {
    status: 'ok',
    reason: null,
    window: {
      bars: series.length,
      fromOpenTime: first.openTime,
      toOpenTime: point.openTime,
    },
    series,
    point,
  };
}

/**
 * 只取目标 K 线那一点的指标值（不返回整段序列）。
 */
export function computeAtTarget(request: IndicatorRequest): IndicatorTargetOutcome {
  const outcome = computeSeries(request);
  if (outcome.status === 'observable_only') {
    return outcome;
  }
  return {
    status: 'ok',
    reason: null,
    window: outcome.window,
    series: null,
    point: outcome.point,
  };
}
