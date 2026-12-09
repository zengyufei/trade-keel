import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { SqliteDriver, migrateUp } from '../dist/storage/index.js';
import { TradeRepository, makeScope } from '../dist/trade/index.js';

export const DEFAULT_REPLAY_SCOPE = makeScope('sandbox', 'acct_issue_42');

export const DEFAULT_REPLAY_INSTRUMENT = Object.freeze({
  instId: 'BTC-USDT',
  base_ccy: 'BTC',
  quote_ccy: 'USDT',
  tick_size: '0.01',
  lot_size: '0.001',
  min_qty: '0.001',
  maker_fee_rate: '0.0002',
  taker_fee_rate: '0.0005',
});

const DEFAULT_SEEDED_AT = '2026-01-10T00:00:00Z';

const trackedHandles = new Set();

const FIVE_MINUTES_MS = 5 * 60_000;
const ONE_HOUR_MS = 60 * 60_000;
const FOUR_HOURS_MS = 4 * 60 * 60_000;
const TWENTY_FOUR_HOURS_MS = 24 * 60 * 60_000;
const FIXED_T0_MS = Date.UTC(2026, 0, 10, 8, 0, 0);

export function isoUtc(epochMs) {
  return new Date(epochMs).toISOString().replace('.000Z', 'Z');
}

export function buildClosedCandle(openMs, stepMs, values) {
  return {
    open_time: isoUtc(openMs),
    close_time: isoUtc(openMs + stepMs),
    open: values.open,
    high: values.high,
    low: values.low,
    close: values.close,
    state: 'closed',
  };
}

/** 所有回放样本共用的基准 K 线（200 根 warm-up + 触发段）。 */
export function buildFixedSmokeCandles() {
  const fourHourCandles = [];
  const fourHourStartMs = FIXED_T0_MS - 200 * FOUR_HOURS_MS;
  for (let index = 0; index < 200; index += 1) {
    const basePrice = 96 + index * 0.02;
    fourHourCandles.push(
      buildClosedCandle(fourHourStartMs + index * FOUR_HOURS_MS, FOUR_HOURS_MS, {
        open: basePrice.toFixed(2),
        high: (basePrice + 0.06).toFixed(2),
        low: (basePrice - 0.04).toFixed(2),
        close: (basePrice + 0.02).toFixed(2),
      }),
    );
  }

  const oneHourCandles = [];
  const oneHourStartMs = FIXED_T0_MS - 200 * ONE_HOUR_MS;
  for (let index = 0; index < 199; index += 1) {
    const basePrice = 96.02 + index * 0.02;
    oneHourCandles.push(
      buildClosedCandle(oneHourStartMs + index * ONE_HOUR_MS, ONE_HOUR_MS, {
        open: basePrice.toFixed(2),
        high: (basePrice + 0.06).toFixed(2),
        low: (basePrice - 0.04).toFixed(2),
        close: (basePrice + 0.02).toFixed(2),
      }),
    );
  }
  oneHourCandles.push(
    buildClosedCandle(FIXED_T0_MS - ONE_HOUR_MS, ONE_HOUR_MS, {
      open: '100.00',
      high: '100.04',
      low: '99.75',
      close: '99.95',
    }),
  );

  const fiveMinuteCandles = [];
  const fiveMinuteStartMs = FIXED_T0_MS - 200 * FIVE_MINUTES_MS;
  for (let index = 0; index <= 200; index += 1) {
    fiveMinuteCandles.push(
      buildClosedCandle(fiveMinuteStartMs + index * FIVE_MINUTES_MS, FIVE_MINUTES_MS, {
        open: '99.90',
        high: '99.95',
        low: '99.85',
        close: '99.92',
      }),
    );
  }

  const postT0FiveMinuteBars = [
    { open: '99.92', high: '99.95', low: '99.88', close: '99.93' },
    { open: '99.93', high: '99.96', low: '99.89', close: '99.94' },
    { open: '99.94', high: '100.00', low: '99.90', close: '99.96' },
    { open: '99.94', high: '99.96', low: '99.88', close: '99.91' },
    { open: '99.91', high: '99.97', low: '99.89', close: '99.95' },
    { open: '99.95', high: '100.08', low: '99.92', close: '100.05' },
  ];
  postT0FiveMinuteBars.forEach((barValues, offset) => {
    const openMs = FIXED_T0_MS + (offset + 1) * FIVE_MINUTES_MS;
    fiveMinuteCandles.push(buildClosedCandle(openMs, FIVE_MINUTES_MS, barValues));
  });

  return {
    '5m': fiveMinuteCandles,
    '1h': oneHourCandles,
    '4h': fourHourCandles,
  };
}

/**
 * §3.1.2 rule 5「首笔成交满 24 小时市价退剩余仓位」样本：
 * 从触发后的下一根起连续补到到期那根（含），全部 `closed`。
 */
export function buildExpiryCandles() {
  const baseCandles = buildFixedSmokeCandles();
  const expiryOpenMs = FIXED_T0_MS + TWENTY_FOUR_HOURS_MS + 7 * FIVE_MINUTES_MS;
  const fiveMinuteCandles = [...baseCandles['5m']];
  for (
    let openMs = FIXED_T0_MS + 7 * FIVE_MINUTES_MS;
    openMs <= expiryOpenMs;
    openMs += FIVE_MINUTES_MS
  ) {
    fiveMinuteCandles.push(
      buildClosedCandle(openMs, FIVE_MINUTES_MS, {
        open: '100.00',
        high: '100.06',
        low: '99.94',
        close: '100.00',
      }),
    );
  }
  return {
    '5m': fiveMinuteCandles,
    '1h': baseCandles['1h'],
    '4h': baseCandles['4h'],
  };
}

/**
 * §3.1.2 rule 5「+1R 减半后收紧止损」样本（摆动候选更紧，会被采纳）：
 * 入场后先冲到 +1R，随后走出一段抬高的摆动低点。
 */
export function buildPlus1RTightenCandles() {
  const baseCandles = buildFixedSmokeCandles();
  const postEntryBars = [
    { open: '99.95', high: '100.50', low: '99.92', close: '100.45' },
    { open: '100.45', high: '100.55', low: '100.42', close: '100.50' },
    { open: '100.50', high: '100.58', low: '100.48', close: '100.49' },
    { open: '100.49', high: '100.52', low: '100.30', close: '100.50' },
    { open: '100.50', high: '100.60', low: '100.48', close: '100.55' },
    { open: '100.55', high: '100.65', low: '100.52', close: '100.60' },
  ];
  const fiveMinuteCandles = [...baseCandles['5m']];
  postEntryBars.forEach((barValues, offset) => {
    fiveMinuteCandles.push(
      buildClosedCandle(
        FIXED_T0_MS + (7 + offset) * FIVE_MINUTES_MS,
        FIVE_MINUTES_MS,
        barValues,
      ),
    );
  });
  return {
    '5m': fiveMinuteCandles,
    '1h': baseCandles['1h'],
    '4h': baseCandles['4h'],
  };
}

/**
 * §3.1.2 rule 5「+1R 减半后收紧止损」样本（摆动候选更松，会被拒绝）：
 * 摆动低点比扣费保本价低，移动候选属于放宽，必须被拒绝且不写库。
 */
export function buildShortPullbackCandles() {
  const fourHourCandles = [];
  const fourHourStartMs = FIXED_T0_MS - 200 * FOUR_HOURS_MS;
  for (let index = 0; index < 200; index += 1) {
    const basePrice = 104 - index * 0.02;
    fourHourCandles.push(
      buildClosedCandle(fourHourStartMs + index * FOUR_HOURS_MS, FOUR_HOURS_MS, {
        open: basePrice.toFixed(2),
        high: (basePrice + 0.04).toFixed(2),
        low: (basePrice - 0.06).toFixed(2),
        close: (basePrice - 0.02).toFixed(2),
      }),
    );
  }

  const oneHourCandles = [];
  const oneHourStartMs = FIXED_T0_MS - 200 * ONE_HOUR_MS;
  for (let index = 0; index < 199; index += 1) {
    const basePrice = 103.98 - index * 0.02;
    oneHourCandles.push(
      buildClosedCandle(oneHourStartMs + index * ONE_HOUR_MS, ONE_HOUR_MS, {
        open: basePrice.toFixed(2),
        high: (basePrice + 0.04).toFixed(2),
        low: (basePrice - 0.06).toFixed(2),
        close: (basePrice - 0.02).toFixed(2),
      }),
    );
  }
  oneHourCandles.push(
    buildClosedCandle(FIXED_T0_MS - ONE_HOUR_MS, ONE_HOUR_MS, {
      open: '100.00',
      high: '100.25',
      low: '99.96',
      close: '100.05',
    }),
  );

  const fiveMinuteCandles = [];
  const fiveMinuteStartMs = FIXED_T0_MS - 200 * FIVE_MINUTES_MS;
  for (let index = 0; index <= 200; index += 1) {
    fiveMinuteCandles.push(
      buildClosedCandle(fiveMinuteStartMs + index * FIVE_MINUTES_MS, FIVE_MINUTES_MS, {
        open: '100.10',
        high: '100.15',
        low: '100.05',
        close: '100.08',
      }),
    );
  }

  const postT0Bars = [
    { open: '100.08', high: '100.12', low: '100.05', close: '100.07' },
    { open: '100.07', high: '100.11', low: '100.04', close: '100.06' },
    { open: '100.06', high: '100.10', low: '100.00', close: '100.04' },
    { open: '100.06', high: '100.12', low: '100.04', close: '100.09' },
    { open: '100.09', high: '100.11', low: '100.03', close: '100.05' },
    { open: '100.05', high: '100.08', low: '99.92', close: '99.95' },
  ];
  postT0Bars.forEach((barValues, offset) => {
    const openMs = FIXED_T0_MS + (offset + 1) * FIVE_MINUTES_MS;
    fiveMinuteCandles.push(buildClosedCandle(openMs, FIVE_MINUTES_MS, barValues));
  });

  return {
    '5m': fiveMinuteCandles,
    '1h': oneHourCandles,
    '4h': fourHourCandles,
  };
}

export function buildLooseSwingCandles() {
  const baseCandles = buildFixedSmokeCandles();
  const postEntryBars = [
    { open: '99.95', high: '100.50', low: '99.92', close: '100.45' },
    { open: '100.45', high: '100.55', low: '100.42', close: '100.50' },
    { open: '100.50', high: '100.58', low: '100.30', close: '100.32' },
    { open: '100.32', high: '100.38', low: '100.12', close: '100.35' },
    { open: '100.35', high: '100.55', low: '100.30', close: '100.50' },
    { open: '100.50', high: '100.62', low: '100.48', close: '100.60' },
  ];
  const fiveMinuteCandles = [...baseCandles['5m']];
  postEntryBars.forEach((barValues, offset) => {
    fiveMinuteCandles.push(
      buildClosedCandle(
        FIXED_T0_MS + (7 + offset) * FIVE_MINUTES_MS,
        FIVE_MINUTES_MS,
        barValues,
      ),
    );
  });
  return {
    '5m': fiveMinuteCandles,
    '1h': baseCandles['1h'],
    '4h': baseCandles['4h'],
  };
}

export function buildDeterministicRiskState(scope = DEFAULT_REPLAY_SCOPE, overrides = {}) {
  return {
    mode: scope.mode,
    account_id: scope.account_id,
    base_equity: '1000.00000000',
    ratio: '1.00000000',
    total_equity: '1000.00000000',
    realized_pnl: '0.00000000',
    net_deposit: '1000.00000000',
    day_reserved: '0.00000000',
    swing_reserved: '0.00000000',
    day_anchor: '1000.00000000',
    week_anchor: '1000.00000000',
    high_water: '1000.00000000',
    halt_flags: 'none',
    updated_at: DEFAULT_SEEDED_AT,
    ...overrides,
  };
}

export function buildDeterministicTradingAccount(scope = DEFAULT_REPLAY_SCOPE, overrides = {}) {
  return {
    mode: scope.mode,
    account_id: scope.account_id,
    display_name: 'Issue 42 Sandbox Replay',
    venue: 'sandbox_sim',
    connection_state: 'connected',
    base_currency: 'USDT',
    created_at: DEFAULT_SEEDED_AT,
    updated_at: DEFAULT_SEEDED_AT,
    ...overrides,
  };
}

export function openReplayDatabase(options = {}) {
  const scope = options.scope ?? DEFAULT_REPLAY_SCOPE;
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'tk-t42-replay-'));
  const filePath = path.join(directory, 'trade-keel.sqlite3');
  const driver = new SqliteDriver({ filePath });
  let cleaned = false;

  const handle = {
    directory,
    filePath,
    scope,
    driver,
    repository: null,
    close() {
      driver.close();
    },
    cleanup() {
      if (cleaned) {
        return;
      }
      cleaned = true;
      trackedHandles.delete(handle);
      driver.close();
      fs.rmSync(directory, { recursive: true, force: true });
    },
  };

  trackedHandles.add(handle);

  try {
    driver.open();
    migrateUp(driver);
    const repository = new TradeRepository(driver, scope);
    handle.repository = repository;

    repository.upsertTradingAccount(scope, buildDeterministicTradingAccount(scope));

    if (options.tradingAccount) {
      const accountOverrides = options.tradingAccount === true ? {} : options.tradingAccount;
      repository.upsertTradingAccount(scope, buildDeterministicTradingAccount(scope, accountOverrides));
    }

    if (options.riskState) {
      const riskOverrides = options.riskState === true ? {} : options.riskState;
      repository.upsertRiskState(scope, buildDeterministicRiskState(scope, riskOverrides));
    }

    if (typeof options.seed === 'function') {
      options.seed({ driver, repository, scope });
    }

    return handle;
  } catch (error) {
    handle.cleanup();
    throw error;
  }
}

export function withReplayDatabase(optionsOrCallback, maybeCallback) {
  const hasOptions = typeof optionsOrCallback !== 'function';
  const options = hasOptions ? optionsOrCallback : {};
  const callback = hasOptions ? maybeCallback : optionsOrCallback;
  const handle = openReplayDatabase(options);
  try {
    return callback(handle);
  } finally {
    handle.cleanup();
  }
}

export function cleanupReplayDatabases() {
  for (const handle of [...trackedHandles]) {
    handle.cleanup();
  }
}
