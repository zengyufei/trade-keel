import { makeScope } from '../dist/trade/index.js';
import { DEFAULT_REPLAY_INSTRUMENT, buildClosedCandle, isoUtc } from './replay-helpers.mjs';

export const V02_SCOPE = makeScope('sandbox', 'acct_issue_43');
export const V02_INSTRUMENT = Object.freeze({ ...DEFAULT_REPLAY_INSTRUMENT });

const DAY_MS = 24 * 60 * 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;

export const DAILY_START_MS = Date.UTC(2025, 0, 1, 0, 0, 0);
export const BREAKOUT_INDEX = 220;
export const BREAKOUT_DAY_OPEN_MS = DAILY_START_MS + BREAKOUT_INDEX * DAY_MS;
export const BREAKOUT_DAY_CLOSE_MS = BREAKOUT_DAY_OPEN_MS + DAY_MS;

/** 默认 1h 触发：突破日收盘后第 7 小时（06:00 开盘、07:00 收盘的那根）。 */
export const DEFAULT_TRIGGER_CLOSE_MS = BREAKOUT_DAY_CLOSE_MS + 7 * HOUR_MS;
export const DEFAULT_TRIGGER_QUOTE_TIME = isoUtc(DEFAULT_TRIGGER_CLOSE_MS);

function baseDailyClose(index) {
  if (index <= 160) {
    return 100;
  }
  if (index <= 180) {
    return 100 + (index - 160) * 0.5;
  }
  if (index <= 190) {
    return 110 - (index - 180) * 1.0;
  }
  if (index <= 200) {
    return 100 + (index - 190) * 0.5;
  }
  if (index <= 210) {
    return 105 - (index - 200) * 0.5;
  }
  if (index <= 219) {
    return 100 + (index - 210) * 0.5;
  }
  if (index === BREAKOUT_INDEX) {
    return 106;
  }
  return 101;
}

function baseDailyOpen(index, closes) {
  return index === 0 ? 100 : closes[index - 1];
}

/**
 * 固定日线形状：
 * - 180 根前形成 110.5 的已确认摆动高点；
 * - 200 根前形成 105.5 的已确认摆动高点（较新且更低，日序号差 20）；
 * - 211–219 单调抬升，220 为突破日（收盘 106 > 门槛 105.5）。
 *
 * 这样突破日 high 尚未被右侧 3 根确认，不能回填成锚点或目标。
 */
export function buildV02DailyCandles(options = {}) {
  const total = options.total ?? 260;
  const overrides = options.overrides ?? {};
  const defaultHighWicks = options.anchorHighWicks ?? {
    180: '110.60',
    200: '105.60',
  };
  const candles = [];
  const closes = [];
  for (let index = 0; index < total; index += 1) {
    const override = overrides[index] ?? {};
    const open = override.open ?? baseDailyOpen(index, closes).toFixed(2);
    const close = override.close ?? baseDailyClose(index).toFixed(2);
    const high =
      override.high ??
      defaultHighWicks[index] ??
      (Math.max(Number(open), Number(close)) + 0.5).toFixed(2);
    const low =
      override.low ?? (Math.min(Number(open), Number(close)) - 0.5).toFixed(2);
    candles.push(
      buildClosedCandle(DAILY_START_MS + index * DAY_MS, DAY_MS, {
        open,
        high,
        low,
        close,
      }),
    );
    closes.push(Number(close));
  }
  return candles;
}

function flatHour(price) {
  return {
    open: price.toFixed(2),
    high: (price + 0.25).toFixed(2),
    low: (price - 0.25).toFixed(2),
    close: price.toFixed(2),
  };
}

function defaultPostBreakoutBars() {
  const bars = [
    { open: '106.00', high: '106.25', low: '105.50', close: '105.50' },
    { open: '105.50', high: '105.75', low: '105.00', close: '105.00' },
    { open: '105.00', high: '105.25', low: '104.50', close: '104.50' },
    { open: '104.50', high: '104.75', low: '104.00', close: '104.00' },
    { open: '104.00', high: '104.25', low: '102.20', close: '102.50' },
    // 首次触及：low 100.80 与回踩区相交，但 close < open，不触发。
    { open: '102.50', high: '102.80', low: '100.80', close: '101.00' },
    // 触发：close > open 且 close > B + 0.1×ATR(14,1h)。
    { open: '101.00', high: '101.40', low: '100.60', close: '101.20' },
  ];
  while (bars.length < 200) {
    bars.push(flatHour(101.2));
  }
  return bars;
}

/**
 * 固定 1h 形状：突破日收盘前 240 根 flat 106，之后 7 根完成回踩与触发。
 * `postBreakoutBars` 可覆盖突破日收盘后的 1h 序列。
 */
export function buildV02HourlyCandles(options = {}) {
  const postBars = options.postBreakoutBars ?? defaultPostBreakoutBars();
  const preBars = options.preBreakoutBars ?? 240;
  const candles = [];
  const startMs = BREAKOUT_DAY_CLOSE_MS - preBars * HOUR_MS;
  for (let index = 0; index < preBars; index += 1) {
    candles.push(
      buildClosedCandle(startMs + index * HOUR_MS, HOUR_MS, flatHour(106)),
    );
  }
  postBars.forEach((values, index) => {
    candles.push(
      buildClosedCandle(BREAKOUT_DAY_CLOSE_MS + index * HOUR_MS, HOUR_MS, values),
    );
  });
  return candles;
}

export function buildV02Candles(options = {}) {
  return {
    '1d': buildV02DailyCandles(options.daily ?? {}),
    '1h': buildV02HourlyCandles(options.hourly ?? {}),
  };
}

export function defaultV02Sizing(overrides = {}) {
  return {
    product: 'spot',
    taker_fee_rate: '0.0005',
    equity: '1000',
    total_risk_remaining: '15',
    sub_budget_remaining: '15',
    available_balance: '1000',
    leverage: 1,
    ...overrides,
  };
}

export function defaultV02Quote(overrides = {}) {
  return {
    event_time: DEFAULT_TRIGGER_QUOTE_TIME,
    bid: '101.20',
    ask: '101.21',
    reference_price: '101.21',
    source: 'fixture:trigger_quote',
    ...overrides,
  };
}

export function buildV02Fixture(database, options = {}) {
  return {
    sample_id: options.sample_id ?? '43-v02-sample',
    scope: options.scope ?? V02_SCOPE,
    instrument: options.instrument ?? V02_INSTRUMENT,
    candles: options.candles ?? buildV02Candles(),
    quotes: options.quotes ?? [defaultV02Quote()],
    sizing: defaultV02Sizing(options.sizing),
    database,
    ...(options.blocks === undefined ? {} : { blocks: options.blocks }),
    ...(options.protection_unconfirmed === undefined
      ? {}
      : { protection_unconfirmed: options.protection_unconfirmed }),
    ...(options.v01_state === undefined ? {} : { v01_state: options.v01_state }),
    ...(options.used_anchor_pairs === undefined
      ? {}
      : { used_anchor_pairs: options.used_anchor_pairs }),
    ...(options.submit_offset_seconds === undefined
      ? {}
      : { submit_offset_seconds: options.submit_offset_seconds }),
  };
}

export function postBreakoutFlatBars(count, price = 101.2) {
  return Array.from({ length: count }, () => flatHour(price));
}

export function withPostBars(prefix, count, price = 101.2) {
  return [...prefix, ...postBreakoutFlatBars(count, price)];
}
