import { parseDecimalString } from './decimal';
import { IndicatorInputError } from './errors';
import { INDICATOR_BARS, WARMUP_BARS } from './types';
import type { CandleInput, IndicatorBar, IndicatorRequest, ObservableReason } from './types';

/**
 * 每个冻结周期的时长（毫秒）。
 *
 * `1d` 按 UTC 日线（`00:00 UTC` 收盘，契约 §4.6 与 ADR「map 1d to OKX 1Dutc only」）。
 */
export const BAR_DURATION_MS: Readonly<Record<IndicatorBar, number>> = {
  '5m': 5 * 60_000,
  '1h': 60 * 60_000,
  '4h': 4 * 60 * 60_000,
  '1d': 24 * 60 * 60_000,
};

/** UTC ISO-8601 时间戳（毫秒可选）。 */
const TIMESTAMP_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;

/** 归一化后的一根 K 线：数值已是 number，时间已是 epoch 毫秒。 */
export interface NormalizedCandle {
  readonly openTime: string;
  readonly closeTime: string;
  readonly openMs: number;
  readonly closeMs: number;
  readonly open: number;
  readonly high: number;
  readonly low: number;
  readonly close: number;
  readonly closed: boolean;
}

export type WindowSelection =
  | { readonly ok: true; readonly window: readonly NormalizedCandle[] }
  | { readonly ok: false; readonly reason: ObservableReason; readonly detail: string };

/** 一根 K 线在输入序列里的位置（用于排序、定位与错误信息）。 */
interface CandlePosition {
  readonly candle: CandleInput;
  readonly index: number;
  readonly openMs: number;
}

/** 解析 UTC ISO-8601 时间戳；非 UTC 或非法时刻一律抛输入错误。 */
export function parseTimestamp(value: unknown, field: string): number {
  if (typeof value !== 'string' || !TIMESTAMP_PATTERN.test(value)) {
    throw new IndicatorInputError('invalid_timestamp', `${field} 必须是 UTC ISO-8601 时间戳`, {
      field,
    });
  }
  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed)) {
    throw new IndicatorInputError('invalid_timestamp', `${field} 不是合法时刻`, { field, value });
  }
  return parsed;
}

function normalizeCandle(candle: CandleInput, index: number): NormalizedCandle {
  if (typeof candle !== 'object' || candle === null) {
    throw new IndicatorInputError('invalid_candle_shape', `第 ${index} 根 K 线不是对象`, { index });
  }
  const openMs = parseTimestamp(candle.open_time, `candles[${index}].open_time`);
  const closeMs = parseTimestamp(candle.close_time, `candles[${index}].close_time`);
  const open = parseDecimalString(candle.open, `candles[${index}].open`);
  const high = parseDecimalString(candle.high, `candles[${index}].high`);
  const low = parseDecimalString(candle.low, `candles[${index}].low`);
  const close = parseDecimalString(candle.close, `candles[${index}].close`);

  if (high < low || high < open || high < close || low > open || low > close) {
    throw new IndicatorInputError('invalid_candle_shape', `第 ${index} 根 K 线的 OHLC 关系矛盾`, {
      index,
    });
  }

  return {
    openTime: candle.open_time,
    closeTime: candle.close_time,
    openMs,
    closeMs,
    open,
    high,
    low,
    close,
    closed: candle.state === 'closed',
  };
}

/**
 * 选出 warm-up 窗口。
 *
 * 规则（§3.1.1 + K 线契约 C2/C4）：
 * 1. 窗口 = 目标 K 线 + 之前 199 根，共 200 根；只看 `open_time ≤ target_open_time` 的行。
 * 2. 窗口内每根都必须是 `state=closed`（只使用已确认收盘 K 线）。
 * 3. 周期起点必须落在该周期的 UTC 对齐网格上，收盘时间必须等于起点加周期时长（C4）。
 * 4. 相邻 K 线间隔必须恰好一个周期：大于 → 缺口，小于 → 周期重叠。
 *
 * 任何一条不满足都返回 `observable_only`，**绝不**用更短的窗口少算。
 *
 * 时间安全：目标之后的行**只**读取 `open_time` 用于定位（排序与截断），
 * 其 OHLC、收盘时间与状态既不解析也不参与计算，因此未来数据无法影响结果。
 */
export function selectWarmupWindow(request: IndicatorRequest): WindowSelection {
  const durationMs = BAR_DURATION_MS[request.bar];
  if (durationMs === undefined) {
    throw new IndicatorInputError('invalid_bar', `周期不在冻结清单内：${String(request.bar)}`, {
      bar: String(request.bar),
      supported: INDICATOR_BARS.join(','),
    });
  }

  const targetMs = parseTimestamp(request.target_open_time, 'target_open_time');

  const upToTarget: CandlePosition[] = request.candles
    .map((candle, index) => ({
      candle,
      index,
      openMs: parseTimestamp(candle.open_time, `candles[${index}].open_time`),
    }))
    .filter((entry) => entry.openMs <= targetMs)
    .sort((left, right) => left.openMs - right.openMs);

  if (!upToTarget.some((entry) => entry.openMs === targetMs)) {
    return {
      ok: false,
      reason: 'target_missing',
      detail: `目标 K 线 ${request.target_open_time} 不在输入序列里`,
    };
  }

  if (upToTarget.length < WARMUP_BARS) {
    return {
      ok: false,
      reason: 'insufficient_window',
      detail: `目标及之前只有 ${upToTarget.length} 根连续 K 线，少于 ${WARMUP_BARS} 根`,
    };
  }

  const selected = upToTarget.slice(upToTarget.length - WARMUP_BARS);

  for (let index = 1; index < selected.length; index += 1) {
    const previous = selected[index - 1] as CandlePosition;
    const current = selected[index] as CandlePosition;
    if (current.openMs === previous.openMs) {
      throw new IndicatorInputError('invalid_candle_shape', '同一 open_time 出现多根 K 线', {
        open_time: current.candle.open_time,
      });
    }
  }

  const window = selected.map((entry) => normalizeCandle(entry.candle, entry.index));

  const unclosed = window.find((candle) => !candle.closed);
  if (unclosed !== undefined) {
    return {
      ok: false,
      reason: 'unclosed_candle',
      detail: `窗口内 ${unclosed.openTime} 未确认收盘`,
    };
  }

  for (const candle of window) {
    if (candle.openMs % durationMs !== 0) {
      return {
        ok: false,
        reason: 'not_utc_aligned',
        detail: `${candle.openTime} 不在 ${request.bar} 的 UTC 对齐网格上`,
      };
    }
    if (candle.closeMs !== candle.openMs + durationMs) {
      return {
        ok: false,
        reason: 'period_mismatch',
        detail: `${candle.openTime} 的收盘时间不等于起点加 ${request.bar} 周期时长`,
      };
    }
  }

  for (let index = 1; index < window.length; index += 1) {
    const previous = window[index - 1] as NormalizedCandle;
    const current = window[index] as NormalizedCandle;
    const gapMs = current.openMs - previous.openMs;
    if (gapMs > durationMs) {
      return {
        ok: false,
        reason: 'window_gap',
        detail: `${previous.openTime} 与 ${current.openTime} 之间缺少 ${gapMs - durationMs} 毫秒`,
      };
    }
    if (gapMs < durationMs) {
      return {
        ok: false,
        reason: 'period_mismatch',
        detail: `${previous.openTime} 与 ${current.openTime} 的间隔小于 ${request.bar} 周期时长`,
      };
    }
  }

  return { ok: true, window };
}
