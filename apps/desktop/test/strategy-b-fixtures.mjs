/**
 * 策略 B v0.1 受控合成夹具（REQ-T4-01 / 契约 §6.1）。
 *
 * 仅使用合成 K 线、报价与本地临时 SQLite；不访问网络、真实账户或凭证。
 * 基础样本构造：
 * - 5m：200+ 根 warm-up；P=270 为前一已确认摆动低点（95.0），
 *   N=294 为新低（94.0，恰在关键区下边界）；N 确认于 297，298 收盘穿越 23.6%。
 * - 1h：常量 99/101 区间 ATR(14,1h)=2，关键区宽 ±0.5。
 * - 1d：前一日（UTC Jan 1）low=94.5 → 关键区 [94.0, 95.0]。
 * - 报价：提交时点 94.70（明显高于信号 close 94.65 之外，验证成交价来自报价）。
 */

import { Decimal, makeScope } from '../dist/trade/index.js';
import { DEFAULT_REPLAY_INSTRUMENT, isoUtc } from './replay-helpers.mjs';

export const B_SCOPE = makeScope('sandbox', 'acct_issue_55');
export const B_START_MS = Date.UTC(2026, 0, 1, 0, 0, 0);
export const B_FIVE_MS = 5 * 60_000;
export const B_HOUR_MS = 60 * 60_000;
export const B_DAY_MS = 24 * 60 * 60 * 1000;
export const B_P_INDEX = 270;
export const B_N_INDEX = 294;

export function buildCandleB(openMs, stepMs, values, volume) {
  const candle = {
    open_time: isoUtc(openMs),
    close_time: isoUtc(openMs + stepMs),
    open: values.open,
    high: values.high,
    low: values.low,
    close: values.close,
    state: values.state ?? 'closed',
    source: 'fixture',
  };
  if (volume !== undefined) {
    candle.volume = volume;
  }
  return candle;
}

function fmt4(value) {
  return value.toFixed(4);
}

function makeBar(open, close) {
  const rising = close >= open;
  const highBase = Math.max(open, close);
  const lowBase = Math.min(open, close);
  // 上行 K 线：上影 0.2、下影 0.05；下行 K 线反之。保证拐点严格摆动。
  return {
    open: fmt4(open),
    high: fmt4(highBase + (rising ? 0.2 : 0.05)),
    low: fmt4(lowBase - (rising ? 0.05 : 0.2)),
    close: fmt4(close),
  };
}

/** 默认 5m 收盘序列；测试可直接改某几根后再生成 K 线。 */
export function buildBaseFiveMinuteCloses() {
  const closes = [];
  for (let index = 0; index <= 263; index += 1) {
    closes.push(index % 2 === 0 ? 100.1 : 99.9);
  }
  // 264..270: 急跌到 P=270 的 95.2（low=95.0）。
  const drop = [99.4, 98.8, 98.2, 97.6, 97.0, 96.4, 95.2];
  drop.forEach(value => closes.push(value));
  // 271..278: 反弹到 96.0（区间最高 high=96.2）。
  for (let index = 0; index < 8; index += 1) {
    closes.push(Number((95.3 + index * 0.1).toFixed(4)));
  }
  // 279..294: 缓跌到 N=294 的 94.2（low=94.0）。
  for (let index = 0; index < 16; index += 1) {
    closes.push(Number((96.0 - (index + 1) * 0.1125).toFixed(4)));
  }
  // 295..339: 确认、触发与触发后温和上行。
  const tail = [
    94.25, 94.35, 94.45, 94.65, 94.8, 94.95, 95.1, 95.0, 94.85, 95.0,
    95.15, 95.3, 95.45, 95.32, 95.5, 95.6, 95.55, 95.7, 95.62, 95.75,
    95.8, 95.72, 95.85, 95.9, 95.82, 95.95, 96.0, 95.9, 96.05, 96.0,
    96.1, 96.02, 96.15, 96.08, 96.2, 96.12, 96.25, 96.18, 96.3, 96.22,
    96.35, 96.28, 96.4, 96.32, 96.45,
  ];
  tail.forEach(value => closes.push(value));
  return closes;
}

export function buildBFiveMinuteCandles(options = {}) {
  const closes = options.closes ?? buildBaseFiveMinuteCloses();
  const startMs = options.startMs ?? B_START_MS;
  const volumes = Array.from({ length: closes.length }, () => '1000');
  if (closes.length > B_N_INDEX) {
    volumes[B_N_INDEX] = '800';
  }
  if (options.volumeOverrides) {
    for (const [index, volume] of Object.entries(options.volumeOverrides)) {
      volumes[Number(index)] = volume;
    }
  }
  const candles = [];
  for (let index = 0; index < closes.length; index += 1) {
    const open = index === 0 ? closes[0] : closes[index - 1];
    const candle = buildCandleB(
      startMs + index * B_FIVE_MS,
      B_FIVE_MS,
      makeBar(open, closes[index]),
      volumes[index],
    );
    if (options.mutate && options.mutate[index]) {
      Object.assign(candle, options.mutate[index]);
    }
    candles.push(candle);
  }
  return candles;
}

export function buildBOneHourCandles(options = {}) {
  const candles = [];
  // 1h index 255 opens at Jan 1 00:00; 279 opens Jan 2 00:00; 283 opens Jan 2 04:00.
  for (let index = 0; index <= 283; index += 1) {
    const openMs = B_START_MS + (index - 255) * B_HOUR_MS;
    candles.push(
      buildCandleB(openMs, B_HOUR_MS, {
        open: '100.00',
        high: '101.00',
        low: '99.00',
        close: '100.00',
      }),
    );
  }
  if (options.mutate) {
    for (const [index, values] of Object.entries(options.mutate)) {
      Object.assign(candles[Number(index)], values);
    }
  }
  return candles;
}

export function buildBOneDayCandles(options = {}) {
  // 仅前一日 UTC Jan 1 为已收盘日线；无 1d 摆动点。
  const candles = [
    buildCandleB(
      B_START_MS,
      B_DAY_MS,
      options.previousDay ?? {
        open: '100.00',
        high: '105.00',
        low: '94.50',
        close: '100.00',
      },
    ),
  ];
  return candles;
}

/** 默认报价序列（做多）。 */
export function buildBaseQuotes() {
  return [
    {
      event_time: '2026-01-02T00:55:01Z',
      bid: '94.69',
      ask: '94.70',
      reference_price: '94.70',
      source: 'fixture',
    },
    {
      event_time: '2026-01-02T00:55:30Z',
      bid: '94.96',
      ask: '94.97',
      reference_price: '94.96',
      source: 'fixture',
    },
    {
      event_time: '2026-01-02T00:56:00Z',
      bid: '95.00',
      ask: '95.01',
      reference_price: '95.00',
      source: 'fixture',
    },
    {
      event_time: '2026-01-02T01:40:00Z',
      bid: '95.70',
      ask: '95.71',
      reference_price: '95.70',
      source: 'fixture',
    },
  ];
}

export function buildDefaultSizing(overrides = {}) {
  return {
    product: 'spot',
    taker_fee_rate: DEFAULT_REPLAY_INSTRUMENT.taker_fee_rate,
    equity: '1000',
    total_risk_remaining: '15',
    sub_budget_remaining: '15',
    available_balance: '1000',
    leverage: 1,
    ...overrides,
  };
}

export function buildPerpSizing(overrides = {}) {
  return buildDefaultSizing({
    product: 'perp',
    contract_value: '0.01',
    funding: {
      rate_latest_settled: '0.0001',
      rate_estimated: '0.0001',
      interval_hours: 8,
    },
    max_holding_hours: 24,
    ...overrides,
  });
}

export function buildStrategyBFixture(overrides = {}) {
  const {
    candles: candleOverrides = {},
    ...rest
  } = overrides;
  return {
    sample_id: rest.sample_id ?? 'issue55-long-base',
    scope: rest.scope ?? B_SCOPE,
    instrument: rest.instrument ?? DEFAULT_REPLAY_INSTRUMENT,
    candles: {
      '5m': candleOverrides['5m'] ?? buildBFiveMinuteCandles(),
      '1h': candleOverrides['1h'] ?? buildBOneHourCandles(),
      '1d': candleOverrides['1d'] ?? buildBOneDayCandles(),
    },
    quotes: rest.quotes ?? buildBaseQuotes(),
    blocks: rest.blocks,
    submit_offset_seconds: rest.submit_offset_seconds ?? 1,
    direction: rest.direction ?? 'long',
    sizing: rest.sizing ?? buildDefaultSizing(),
    database: rest.database,
    protection_unconfirmed: rest.protection_unconfirmed,
    restart_after_entry: rest.restart_after_entry,
  };
}

/** 围绕 100 镜像价格（用于做空镜像样本）。 */
export function mirrorPriceText(text) {
  return Decimal.parse('200').subtract(Decimal.parse(text)).toString();
}

export function mirrorCandleB(candle) {
  return {
    ...candle,
    open: mirrorPriceText(candle.open),
    high: mirrorPriceText(candle.low),
    low: mirrorPriceText(candle.high),
    close: mirrorPriceText(candle.close),
  };
}

export function mirrorQuotes(quotes) {
  return quotes.map(quote => {
    const mirrored = {
      ...quote,
      reference_price: mirrorPriceText(quote.reference_price),
    };
    if (quote.bid !== undefined) {
      mirrored.ask = mirrorPriceText(quote.bid);
    }
    if (quote.ask !== undefined) {
      mirrored.bid = mirrorPriceText(quote.ask);
    }
    return mirrored;
  });
}

/** 做空镜像基础夹具（默认永续，避免 spot 做空被 sizing 拒绝）。 */
export function buildStrategyBShortFixture(overrides = {}) {
  const longFixture = buildStrategyBFixture(overrides);
  return {
    ...longFixture,
    sample_id: overrides.sample_id ?? 'issue55-short-base',
    instrument:
      overrides.instrument ?? {
        ...DEFAULT_REPLAY_INSTRUMENT,
        instId: 'BTC-USDT-SWAP',
      },
    direction: 'short',
    sizing: overrides.sizing ?? buildPerpSizing(),
    candles: {
      '5m': longFixture.candles['5m'].map(mirrorCandleB),
      '1h': longFixture.candles['1h'].map(mirrorCandleB),
      '1d': longFixture.candles['1d'].map(mirrorCandleB),
    },
    quotes: mirrorQuotes(longFixture.quotes),
  };
}
