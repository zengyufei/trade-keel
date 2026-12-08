import assert from 'node:assert/strict';
import test from 'node:test';

import {
  Decimal,
  STRATEGY_A_V02_PARAMS,
  STRATEGY_A_V02_RULE_VERSION,
  buildBuyLimitPrice,
  computeRTrade,
  feeBreakevenPrice,
  netGainPerUnit,
  quoteForTargetNet,
  replayStrategyAV02,
  resolveSameCoinPriority,
} from '../dist/trade/index.js';
import {
  BREAKOUT_DAY_CLOSE_MS,
  V02_INSTRUMENT,
  V02_SCOPE,
  buildV02Candles,
  buildV02Fixture,
  buildV02HourlyCandles,
  defaultV02Quote,
  postBreakoutFlatBars,
} from './trade-strategy-a-v02-fixtures.mjs';
import {
  buildClosedCandle,
  cleanupReplayDatabases,
  isoUtc,
  withReplayDatabase,
} from './replay-helpers.mjs';

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
const TICK = Decimal.parse(V02_INSTRUMENT.tick_size);
const ANCHOR_KEY =
  '2025-06-30T00:00:00Z:110.60000000->2025-07-20T00:00:00Z:105.60000000';

test.after(() => {
  cleanupReplayDatabases();
});

function runV02(options = {}) {
  return withReplayDatabase(
    { scope: V02_SCOPE, tradingAccount: true, riskState: true },
    ({ driver }) => replayStrategyAV02(buildV02Fixture(driver, options)),
  );
}

function rowsFor(output, table) {
  return output.database_dump.filter(entry => entry.table === table).map(entry => entry.row);
}

function postBarClose(index) {
  return isoUtc(BREAKOUT_DAY_CLOSE_MS + (index + 1) * HOUR_MS);
}

function quoteAt(index, overrides = {}) {
  return defaultV02Quote({ event_time: postBarClose(index), ...overrides });
}

const DECLINE_BARS = [
  { open: '106.00', high: '106.25', low: '105.50', close: '105.50' },
  { open: '105.50', high: '105.75', low: '105.00', close: '105.00' },
  { open: '105.00', high: '105.25', low: '104.50', close: '104.50' },
  { open: '104.50', high: '104.75', low: '104.00', close: '104.00' },
  { open: '104.00', high: '104.25', low: '102.20', close: '102.50' },
];
const DEFAULT_TOUCH_BAR = {
  open: '102.50',
  high: '102.80',
  low: '100.80',
  close: '101.00',
};
const DEFAULT_TRIGGER_BAR = {
  open: '101.00',
  high: '101.40',
  low: '100.60',
  close: '101.20',
};

function defaultPostBars() {
  return [
    ...DECLINE_BARS,
    DEFAULT_TOUCH_BAR,
    DEFAULT_TRIGGER_BAR,
    ...postBreakoutFlatBars(60, 101.2),
  ];
}

function candlesWithPost(postBreakoutBars) {
  return buildV02Candles({ hourly: { postBreakoutBars } });
}

function flatBars(count, price) {
  return Array.from({ length: count }, () => ({
    open: price.toFixed(2),
    high: (price + 0.25).toFixed(2),
    low: (price - 0.25).toFixed(2),
    close: price.toFixed(2),
  }));
}

function flatDaily({ total = 260, breakoutIndex = 220 } = {}) {
  const candles = [];
  for (let index = 0; index < total; index += 1) {
    let values = { open: '100.00', high: '100.20', low: '99.80', close: '100.00' };
    if (index === 180) {
      values = { open: '100.00', high: '101.00', low: '99.80', close: '100.00' };
    } else if (index === 200) {
      values = { open: '100.00', high: '100.50', low: '99.80', close: '100.00' };
    } else if (index === breakoutIndex) {
      values = { open: '100.00', high: '102.50', low: '99.90', close: '102.00' };
    }
    candles.push(
      buildClosedCandle(Date.UTC(2025, 0, 1) + index * DAY_MS, DAY_MS, values),
    );
  }
  return candles;
}

function flatHourlyAround(postBars) {
  const candles = [];
  const startMs = BREAKOUT_DAY_CLOSE_MS - 240 * HOUR_MS;
  for (let index = 0; index < 240; index += 1) {
    candles.push(
      buildClosedCandle(startMs + index * HOUR_MS, HOUR_MS, {
        open: '100.00',
        high: '100.25',
        low: '99.75',
        close: '100.00',
      }),
    );
  }
  postBars.forEach((values, index) => {
    candles.push(buildClosedCandle(BREAKOUT_DAY_CLOSE_MS + index * HOUR_MS, HOUR_MS, values));
  });
  return candles;
}

const BASE_METRICS = {
  actual_average_price: '101.21000000',
  initial_stop_price: '100.44000000',
  taker_fee_rate: '0.00050000',
  funding_rate_used: '0.00000000',
  funding_settlements: 0,
  price_distance: '0.77000000',
  entry_fee_per_unit: '0.05060500',
  exit_fee_per_unit: '0.05022000',
  stop_slippage_per_unit: '0.10044000',
  funding_buffer_per_unit: '0.00000000',
  r_trade: '0.97126500',
  plus_1r_threshold_price: '102.28301151',
  plus_3r_threshold_price: '104.22651326',
  fee_breakeven_price: '101.32000000',
};

test('v0.2 replay is byte-identical across fresh databases and ignores candle input order', () => {
  const first = runV02({ sample_id: '43-determinism' });
  const second = runV02({ sample_id: '43-determinism' });
  assert.equal(first.conclusion, 'PASS');
  assert.equal(first.state, 'managing_position');
  assert.equal(JSON.stringify(first), JSON.stringify(second));
  assert.deepEqual(first, second);

  const reversed = withReplayDatabase(
    { scope: V02_SCOPE, tradingAccount: true, riskState: true },
    ({ driver }) => {
      const fixture = buildV02Fixture(driver, { sample_id: '43-determinism' });
      return replayStrategyAV02({
        ...fixture,
        candles: {
          '1d': [...fixture.candles['1d']].reverse(),
          '1h': [...fixture.candles['1h']].reverse(),
        },
      });
    },
  );
  assert.equal(JSON.stringify(reversed), JSON.stringify(first));
  assert.deepEqual(reversed.database_dump, first.database_dump);
});

test('v0.2 without daily bars is NOT RUN and never fabricates a setup', () => {
  const output = runV02({
    sample_id: '43-observable-only',
    candles: { '1d': [], '1h': [] },
    quotes: [],
  });
  assert.equal(output.conclusion, 'NOT RUN');
  assert.equal(output.rejection_reason, 'observable_only');
  assert.equal(output.state, 'waiting_pullback');
  assert.equal(output.setup, null);
  assert.equal(output.signal, null);
  assert.equal(output.entry.order, null);
  assert.deepEqual(rowsFor(output, 'orders'), []);
  assert.ok(output.not_run_reasons.length > 0);
});

test('v0.2 freezes the two anchors, A0/B, pullback zone, stop, plan and nearest target', () => {
  const output = runV02({ sample_id: '43-geometry' });
  const signal = output.signal;

  assert.equal(output.rule_version, STRATEGY_A_V02_RULE_VERSION);
  assert.deepEqual(output.params, { ...STRATEGY_A_V02_PARAMS });
  assert.equal(output.params.anchor_lookback_days, 180);
  assert.equal(output.params.anchor_confirm_bars, 3);
  assert.equal(output.params.anchor_min_day_gap, 5);
  assert.equal(output.params.waiting_window_hours, 720);
  assert.equal(output.params.max_holding_hours, 72);

  assert.equal(output.conclusion, 'PASS');
  assert.equal(output.state, 'managing_position');
  assert.equal(output.rejection_reason, null);
  assert.notEqual(signal, null);
  assert.equal(signal.breakout_day_open_time, '2025-08-09T00:00:00Z');
  assert.equal(signal.breakout_day_close_time, '2025-08-10T00:00:00Z');
  assert.equal(signal.breakout_high, '106.50');
  assert.equal(signal.older_anchor_open_time, '2025-06-30T00:00:00Z');
  assert.equal(signal.newer_anchor_open_time, '2025-07-20T00:00:00Z');
  assert.equal(signal.older_anchor_high, '110.60000000');
  assert.equal(signal.newer_anchor_high, '105.60000000');
  assert.equal(signal.day_gap, 20);
  assert.equal(signal.anchor_key, ANCHOR_KEY);
  assert.equal(signal.a0, '1.59589084');
  assert.equal(signal.b, '100.99897271');
  assert.equal(signal.pullback_zone_low, '100.60000000');
  assert.equal(signal.pullback_zone_high, '101.39794542');
  assert.equal(signal.lower_edge, '100.60000000');
  assert.equal(output.setup.lower_edge, signal.pullback_zone_low);
  assert.equal(signal.first_touch_close_time, '2025-08-10T06:00:00Z');
  assert.equal(signal.trigger_open_time, '2025-08-10T06:00:00Z');
  assert.equal(signal.trigger_close_time, '2025-08-10T07:00:00Z');
  assert.equal(signal.close, '101.20');
  assert.equal(signal.stop_price, '100.44000000');
  assert.equal(signal.plan_price, '101.30000000');
  assert.equal(signal.plan_price, buildBuyLimitPrice(Decimal.parse(signal.close), TICK).toString());
  assert.equal(signal.submit_time, '2025-08-10T07:00:01.000Z');

  assert.equal(signal.first_target_price, '105.21000000');
  assert.equal(signal.target_admission.outcome, 'accepted');
  assert.equal(signal.target_admission.target_swing_day, '2025-07-20T00:00:00Z');
  assert.equal(signal.target_admission.target_swing_high, '105.60000000');
  assert.equal(signal.target_admission.planned_risk_per_unit, '1.06131000');
  assert.equal(signal.target_admission.planned_net_gain_per_unit, '3.80674500');
  assert.equal(signal.target_admission.target_to_risk_ratio, '3.58683608');
  assert.equal(signal.target_admission.required_ratio, '1.50000000');
  // The breakout day is not confirmed by three right-side daily bars at the signal,
  // so its 106.50 high must not supply the target (106.50 - 0.25*A0 = 106.10).
  assert.notEqual(signal.first_target_price, '106.10000000');

  assert.equal(output.entry.sizing.ok, true);
  assert.equal(output.entry.quantity, '0.14800000');
  assert.equal(output.entry.average_price, '101.21000000');
  assert.notEqual(output.entry.average_price, signal.close);
  assert.notEqual(output.entry.average_price, signal.plan_price);
  assert.equal(output.entry.order.order_state, 'filled');
  assert.equal(output.entry.order.limit_price, '101.30000000');
  assert.equal(output.entry.order.matched_at, '2025-08-10T07:00:01.000Z');
  assert.deepEqual(output.entry.protection, {
    state: 'active',
    covered_quantity: '0.14800000',
    uncovered_quantity: '0.00000000',
    reason_code: null,
  });
  assert.equal(rowsFor(output, 'protections')[0].trigger_price, '100.44000000');
  assert.deepEqual(output.risk_metrics, BASE_METRICS);
  assert.deepEqual(output.exits, []);
  assert.deepEqual(output.protection_moves, []);
  assert.equal(output.same_bar_stop_first, false);
  assert.equal(rowsFor(output, 'positions')[0].quantity, '0.14800000');

  for (const line of [
    'breakout:2025-08-09T00:00:00Z',
    `anchors:${ANCHOR_KEY}`,
    'a0:1.59589084',
    'b:100.99897271',
    'zone:100.60000000..101.39794542',
    'pullback:2025-08-10T06:00:00Z',
    'trigger:2025-08-10T07:00:00Z',
    'signal:2025-08-10T07:00:00Z',
    'submit:2025-08-10T07:00:01.000Z',
    'target:105.21000000',
  ]) {
    assert.ok(output.rule_trace.includes(line), `missing trace line ${line}`);
  }
});

test('v0.2 ignores an intrabar pierce and a second breakout day whose previous close is above H', () => {
  const pierce = runV02({
    sample_id: '43-intrabar-pierce',
    candles: buildV02Candles({
      daily: {
        overrides: {
          220: { open: '104.50', high: '106.50', low: '104.00', close: '105.00' },
        },
      },
    }),
  });
  assert.equal(pierce.conclusion, 'PASS');
  assert.equal(pierce.state, 'waiting_pullback');
  assert.equal(pierce.signal, null);
  assert.equal(pierce.setup.outcome, 'no_setup');
  assert.equal(rowsFor(pierce, 'orders').length, 0);
  assert.equal(pierce.rule_trace.some(line => line.startsWith('breakout:')), false);

  const daily219Breakout = buildV02Candles({
    daily: {
      overrides: {
        219: { open: '104.50', high: '106.20', low: '104.00', close: '106.00' },
      },
    },
  });
  const hourly = [];
  const startMs = BREAKOUT_DAY_CLOSE_MS - 240 * HOUR_MS;
  for (let index = 0; index < 240; index += 1) {
    hourly.push(
      buildClosedCandle(
        startMs + index * HOUR_MS,
        HOUR_MS,
        index === 216
          ? { open: '106.00', high: '109.00', low: '105.50', close: '108.00' }
          : { open: '106.00', high: '106.25', low: '105.75', close: '106.00' },
      ),
    );
  }
  defaultPostBars().forEach((values, index) => {
    hourly.push(buildClosedCandle(BREAKOUT_DAY_CLOSE_MS + index * HOUR_MS, HOUR_MS, values));
  });
  const consecutive = runV02({
    sample_id: '43-consecutive-breakout',
    candles: { '1d': daily219Breakout['1d'], '1h': hourly },
  });
  assert.equal(consecutive.signal, null);
  assert.equal(consecutive.setup.outcome, 'cancelled_breakout_extension');
  assert.deepEqual(
    consecutive.rule_trace.filter(line => line.startsWith('breakout:')),
    ['breakout:2025-08-08T00:00:00Z'],
  );
  assert.ok(
    consecutive.rule_trace.includes(
      'cancel:breakout_high_extension:2025-08-09T01:00:00Z',
    ),
  );
  assert.equal(rowsFor(consecutive, 'orders').length, 0);
});

test('v0.2 anchor rules: newest lower, day gap >= 5, and no skipping the newest swing', () => {
  const cases = [
    {
      sample_id: '43-anchor-newer-not-lower',
      options: { daily: { anchorHighWicks: { 180: '110.60', 200: '110.70' } } },
    },
    {
      sample_id: '43-anchor-gap-below-5',
      options: { daily: { overrides: { 215: { high: '108.00' }, 219: { high: '107.00' } } } },
    },
    {
      sample_id: '43-anchor-no-skip',
      options: { daily: { overrides: { 205: { high: '108.00' } } } },
    },
  ];
  for (const entry of cases) {
    const output = runV02({
      sample_id: entry.sample_id,
      candles: buildV02Candles(entry.options),
    });
    assert.equal(output.conclusion, 'PASS');
    assert.equal(output.signal, null);
    assert.equal(output.state, 'waiting_pullback');
    assert.equal(output.setup.outcome, 'no_setup');
    assert.equal(rowsFor(output, 'orders').length, 0);
    assert.equal(output.rule_trace.some(line => line.startsWith('breakout:')), false);
  }
});

test('v0.2 requires a closed 1h with close > open AND close > B + 0.1*ATR(14,1h)', () => {
  const touchClosesAbove = [
    ...DECLINE_BARS,
    { open: '103.00', high: '103.20', low: '100.80', close: '101.20' },
    DEFAULT_TRIGGER_BAR,
    ...postBreakoutFlatBars(30, 101.2),
  ];
  const closeBelowOpen = runV02({
    sample_id: '43-trigger-close-below-open',
    candles: candlesWithPost(touchClosesAbove),
    quotes: [quoteAt(6)],
  });
  assert.notEqual(closeBelowOpen.signal, null);
  assert.equal(closeBelowOpen.signal.first_touch_close_time, '2025-08-10T06:00:00Z');
  assert.equal(closeBelowOpen.signal.trigger_close_time, '2025-08-10T07:00:00Z');

  const bullishButBelowThreshold = [
    ...DECLINE_BARS,
    DEFAULT_TOUCH_BAR,
    { open: '100.90', high: '101.10', low: '100.70', close: '101.00' },
    DEFAULT_TRIGGER_BAR,
    ...postBreakoutFlatBars(30, 101.2),
  ];
  const belowThreshold = runV02({
    sample_id: '43-trigger-below-threshold',
    candles: candlesWithPost(bullishButBelowThreshold),
    quotes: [quoteAt(7)],
  });
  assert.notEqual(belowThreshold.signal, null);
  assert.equal(belowThreshold.signal.first_touch_close_time, '2025-08-10T06:00:00Z');
  assert.equal(belowThreshold.signal.trigger_close_time, '2025-08-10T08:00:00Z');
  assert.equal(belowThreshold.signal.close, '101.20');
  assert.equal(belowThreshold.signal.b, '100.99897271');
});

test('v0.2 cancels same-bar pullback+rally and pre-touch extension, but allows post-touch extension', () => {
  const sameBar = runV02({
    sample_id: '43-cancel-same-bar',
    candles: candlesWithPost([
      { open: '106.00', high: '109.00', low: '100.80', close: '101.00' },
      ...postBreakoutFlatBars(30, 101.2),
    ]),
  });
  assert.equal(sameBar.signal, null);
  assert.equal(sameBar.state, 'ended');
  assert.equal(sameBar.setup.outcome, 'cancelled_breakout_extension');
  assert.equal(sameBar.setup.first_touch_close_time, null);
  assert.ok(sameBar.rule_trace.includes('cancel:breakout_high_extension:2025-08-10T01:00:00Z'));
  assert.equal(rowsFor(sameBar, 'orders').length, 0);

  const highBeforeTouch = runV02({
    sample_id: '43-cancel-high-before-touch',
    candles: candlesWithPost([
      { open: '106.00', high: '109.00', low: '103.00', close: '104.00' },
      ...postBreakoutFlatBars(30, 101.2),
    ]),
  });
  assert.equal(highBeforeTouch.signal, null);
  assert.equal(highBeforeTouch.setup.outcome, 'cancelled_breakout_extension');
  assert.equal(highBeforeTouch.setup.first_touch_close_time, null);

  const afterTouch = runV02({
    sample_id: '43-post-touch-extension-allowed',
    candles: candlesWithPost([
      ...DECLINE_BARS,
      DEFAULT_TOUCH_BAR,
      { open: '101.00', high: '109.00', low: '100.70', close: '100.90' },
      DEFAULT_TRIGGER_BAR,
      ...postBreakoutFlatBars(30, 101.2),
    ]),
    quotes: [quoteAt(7)],
  });
  assert.notEqual(afterTouch.signal, null);
  assert.equal(afterTouch.signal.first_touch_close_time, '2025-08-10T06:00:00Z');
  assert.equal(afterTouch.signal.trigger_close_time, '2025-08-10T08:00:00Z');
  assert.equal(
    afterTouch.rule_trace.some(line => line.startsWith('cancel:breakout_high_extension')),
    false,
  );
});

test('v0.2 cancels on a daily close below the lower edge, including at the 1h trigger instant', () => {
  const dailyCancel = buildV02Candles({
    daily: {
      overrides: {
        221: { open: '101.00', high: '101.50', low: '98.50', close: '99.00' },
      },
    },
    hourly: {
      postBreakoutBars: [
        ...DECLINE_BARS,
        DEFAULT_TOUCH_BAR,
        ...flatBars(20, 100.9).map(() => ({
          open: '101.00',
          high: '101.30',
          low: '100.70',
          close: '100.90',
        })),
      ],
    },
  });
  const beforeTrigger = runV02({ sample_id: '43-daily-cancel', candles: dailyCancel });
  assert.equal(beforeTrigger.signal, null);
  assert.equal(beforeTrigger.state, 'ended');
  assert.equal(beforeTrigger.setup.outcome, 'cancelled_daily_close');
  assert.equal(beforeTrigger.setup.first_touch_close_time, '2025-08-10T06:00:00Z');
  assert.ok(
    beforeTrigger.rule_trace.includes('cancel:daily_close_below_edge:2025-08-10T00:00:00Z'),
  );
  assert.equal(rowsFor(beforeTrigger, 'orders').length, 0);

  const sameInstant = buildV02Candles({
    daily: {
      overrides: {
        221: { open: '101.00', high: '101.50', low: '98.50', close: '99.00' },
      },
    },
    hourly: {
      postBreakoutBars: [
        ...DECLINE_BARS,
        DEFAULT_TOUCH_BAR,
        ...flatBars(17, 100.9).map(() => ({
          open: '101.00',
          high: '101.30',
          low: '100.70',
          close: '100.90',
        })),
        { open: '101.00', high: '101.40', low: '100.70', close: '101.20' },
      ],
    },
  });
  const cancelBeatsTrigger = runV02({
    sample_id: '43-daily-cancel-same-instant',
    candles: sameInstant,
  });
  assert.equal(cancelBeatsTrigger.signal, null);
  assert.equal(cancelBeatsTrigger.setup.outcome, 'cancelled_daily_close');
  assert.ok(
    cancelBeatsTrigger.rule_trace.includes(
      'cancel:daily_close_below_edge:2025-08-10T00:00:00Z',
    ),
  );
  assert.equal(
    cancelBeatsTrigger.rule_trace.some(line => line.startsWith('trigger:')),
    false,
  );
  assert.equal(rowsFor(cancelBeatsTrigger, 'orders').length, 0);
});

test('v0.2 waiting window is fixed at 30 days from the breakout close and the touch does not extend it', () => {
  const thirtyDayBars = [];
  for (let index = 0; index < 746; index += 1) {
    if (index < 480) {
      thirtyDayBars.push({
        open: '106.00',
        high: '106.25',
        low: '105.75',
        close: '106.00',
      });
    } else if (index === 480) {
      thirtyDayBars.push({
        open: '106.00',
        high: '106.20',
        low: '100.80',
        close: '101.00',
      });
    } else if (index < 745) {
      thirtyDayBars.push({
        open: '101.00',
        high: '101.30',
        low: '100.70',
        close: '100.90',
      });
    } else {
      thirtyDayBars.push({
        open: '100.90',
        high: '101.40',
        low: '100.70',
        close: '101.20',
      });
    }
  }
  const output = runV02({
    sample_id: '43-window-30d',
    candles: candlesWithPost(thirtyDayBars),
  });
  assert.equal(output.signal, null);
  assert.equal(output.state, 'ended');
  assert.equal(output.setup.outcome, 'expired_window');
  assert.equal(output.setup.first_touch_close_time, '2025-08-30T01:00:00Z');
  assert.ok(output.rule_trace.includes('expired:window:2025-09-09T00:00:00Z'));
  assert.equal(rowsFor(output, 'orders').length, 0);
});

test('v0.2 used anchor pairs cannot reopen the same setup (input ledger and in-run ledger)', () => {
  const baseline = runV02({ sample_id: '43-used-anchor-baseline' });
  assert.notEqual(baseline.signal, null);
  assert.equal(baseline.entry.quantity, '0.14800000');

  const preUsed = runV02({
    sample_id: '43-used-anchor-input',
    used_anchor_pairs: [ANCHOR_KEY],
  });
  assert.equal(preUsed.signal, null);
  assert.equal(preUsed.setup.outcome, 'anchor_used');
  assert.ok(preUsed.rule_trace.includes(`anchor_used:${ANCHOR_KEY}`));
  assert.equal(rowsFor(preUsed, 'orders').length, 0);

  const expired = runV02({
    sample_id: '43-used-anchor-after-expiry',
    candles: buildV02Candles({
      daily: {
        overrides: {
          221: { open: '106.00', high: '106.50', low: '104.50', close: '105.00' },
          255: { open: '101.00', high: '106.50', low: '100.50', close: '106.00' },
        },
      },
      hourly: { postBreakoutBars: flatBars(800, 106) },
    }),
  });
  assert.equal(expired.signal, null);
  assert.equal(expired.setup.outcome, 'expired_window');
  assert.ok(expired.rule_trace.includes('expired:window:2025-09-09T00:00:00Z'));
  const setupEndIndex = expired.rule_trace.findIndex(line => line.startsWith('setup_end:expired_window'));
  const anchorUsedIndex = expired.rule_trace.findIndex(line => line.startsWith('anchor_used:'));
  assert.ok(setupEndIndex >= 0);
  assert.ok(anchorUsedIndex > setupEndIndex);
  assert.equal(rowsFor(expired, 'orders').length, 0);
});

test('v0.2 first target uses the nearest known swing above P_plan and never switches to a farther one', () => {
  const fartherSwing = runV02({
    sample_id: '43-target-nearest',
    candles: buildV02Candles({
      daily: { overrides: { 150: { high: '108.00' } } },
    }),
  });
  assert.equal(fartherSwing.signal.first_target_price, '105.21000000');
  assert.equal(fartherSwing.signal.target_admission.target_swing_high, '105.60000000');
  assert.equal(fartherSwing.signal.target_admission.target_swing_day, '2025-07-20T00:00:00Z');

  const samePriceNewer = runV02({
    sample_id: '43-target-tie-newer',
    candles: buildV02Candles({
      daily: { overrides: { 170: { high: '105.60' } } },
    }),
  });
  assert.equal(samePriceNewer.signal.target_admission.target_swing_high, '105.60000000');
  assert.equal(
    samePriceNewer.signal.target_admission.target_swing_day,
    '2025-07-20T00:00:00Z',
  );

  const outsideWindow = runV02({
    sample_id: '43-target-window',
    candles: buildV02Candles({
      daily: { overrides: { 30: { high: '105.00' } } },
    }),
  });
  assert.equal(outsideWindow.signal.target_admission.target_swing_high, '105.60000000');
  assert.equal(
    outsideWindow.signal.target_admission.target_swing_day,
    '2025-07-20T00:00:00Z',
  );
});

test('v0.2 rejects a missing or too-close first target without switching targets', () => {
  const noTarget = runV02({
    sample_id: '43-no-target-above-plan',
    candles: {
      '1d': flatDaily(),
      '1h': flatHourlyAround([
        { open: '102.00', high: '102.10', low: '101.50', close: '101.60' },
        { open: '101.60', high: '101.80', low: '100.80', close: '101.00' },
        { open: '101.00', high: '101.20', low: '100.00', close: '100.10' },
        { open: '100.10', high: '101.20', low: '100.05', close: '101.00' },
        ...postBreakoutFlatBars(30, 101.0),
      ]),
    },
    quotes: [defaultV02Quote({ event_time: isoUtc(BREAKOUT_DAY_CLOSE_MS + 4 * HOUR_MS) })],
  });
  assert.notEqual(noTarget.signal, null);
  assert.equal(noTarget.signal.plan_price, '101.10000000');
  assert.equal(noTarget.signal.first_target_price, null);
  assert.equal(noTarget.signal.target_admission.outcome, 'rejected_no_target_above_plan');
  assert.equal(noTarget.state, 'ended');
  assert.ok(noTarget.rule_trace.includes('reject:rejected_no_target_above_plan'));
  assert.equal(rowsFor(noTarget, 'orders').length, 0);

  const targetBelowPlan = runV02({
    sample_id: '43-target-not-above-plan',
    candles: buildV02Candles({
      daily: { overrides: { 100: { high: '101.50' } } },
    }),
  });
  assert.notEqual(targetBelowPlan.signal, null);
  assert.equal(targetBelowPlan.signal.first_target_price, null);
  assert.equal(
    targetBelowPlan.signal.target_admission.outcome,
    'rejected_target_not_above_plan',
  );
  assert.equal(targetBelowPlan.signal.target_admission.target_swing_high, '101.50000000');
  assert.equal(targetBelowPlan.state, 'ended');
  assert.equal(rowsFor(targetBelowPlan, 'orders').length, 0);
});

test('v0.2 rejects a first target below 1.5x the worst-case planned risk and does not switch targets', () => {
  const output = runV02({
    sample_id: '43-target-below-1.5r',
    candles: buildV02Candles({
      daily: { overrides: { 100: { high: '102.20' } } },
    }),
  });
  const signal = output.signal;
  assert.notEqual(signal, null);
  assert.equal(signal.first_target_price, '101.81000000');
  assert.equal(signal.target_admission.outcome, 'rejected_target_below_1_5r');
  assert.equal(signal.target_admission.target_swing_high, '102.20000000');
  assert.equal(signal.target_admission.target_to_risk_ratio, '0.38484986');
  assert.equal(Number(signal.target_admission.target_to_risk_ratio) < 1.5, true);
  assert.equal(output.state, 'ended');
  assert.equal(output.rejection_reason, null);
  assert.ok(output.rule_trace.includes('reject:rejected_target_below_1_5r'));
  assert.equal(rowsFor(output, 'orders').length, 0);
  assert.equal(rowsFor(output, 'fills').length, 0);
  assert.equal(rowsFor(output, 'positions').length, 0);

  const planned = computeRTrade({
    actual_average_price: Decimal.parse('101.30'),
    initial_stop_price: Decimal.parse('100.44'),
    taker_fee_rate: Decimal.parse('0.0005'),
    product: 'spot',
  });
  const netAtTarget = netGainPerUnit(
    'long',
    Decimal.parse('101.81'),
    Decimal.parse('101.30'),
    planned,
  );
  assert.equal(netAtTarget.toString(), signal.target_admission.planned_net_gain_per_unit);
  assert.ok(netAtTarget.compare(planned.r_trade.multiply(Decimal.parse('1.5'))) < 0);
});

test('v0.2 entry is explicit: plan/limit/quote are separate, and no fallback fill is invented', () => {
  const abovePlan = runV02({
    sample_id: '43-no-fill-above-plan',
    quotes: [defaultV02Quote({ ask: '101.31' })],
  });
  assert.notEqual(abovePlan.signal, null);
  assert.equal(abovePlan.signal.plan_price, '101.30000000');
  assert.equal(abovePlan.rejection_reason, 'exchange_rejected');
  assert.equal(abovePlan.entry.order, null);
  assert.equal(abovePlan.entry.quantity, null);
  assert.equal(rowsFor(abovePlan, 'orders').length, 0);

  const slipped = runV02({
    sample_id: '43-entry-slippage',
    quotes: [defaultV02Quote({ ask: '101.20', slippage_rate: '0.0005' })],
  });
  assert.equal(slipped.conclusion, 'PASS');
  assert.equal(slipped.entry.order.limit_price, '101.30000000');
  assert.equal(slipped.entry.average_price, '101.26000000');
  assert.notEqual(slipped.entry.average_price, slipped.signal.close);

  const stale = runV02({
    sample_id: '43-stale-quote',
    quotes: [defaultV02Quote({ event_time: '2025-08-10T06:59:58Z' })],
  });
  assert.equal(stale.rejection_reason, 'stale_market_data');
  assert.equal(rowsFor(stale, 'orders').length, 0);

  const missingAsk = runV02({
    sample_id: '43-missing-ask',
    quotes: [defaultV02Quote({ ask: undefined })],
  });
  assert.equal(missingAsk.conclusion, 'NOT RUN');
  assert.equal(missingAsk.state, 'triggered');
  assert.equal(missingAsk.rejection_reason, null);
  assert.ok(missingAsk.not_run_reasons.some(reason => reason.includes('ask')));
  assert.equal(rowsFor(missingAsk, 'orders').length, 0);

  const delayed = runV02({
    sample_id: '43-submit-delay',
    submit_offset_seconds: 30,
  });
  assert.equal(delayed.rejection_reason, 'intent_expired');
  assert.equal(delayed.entry.order, null);
  assert.equal(rowsFor(delayed, 'orders').length, 0);

  const blocked = runV02({
    sample_id: '43-time-window-block',
    blocks: [
      {
        event_time: '2025-08-10T00:00:00Z',
        blocked: true,
        reason: 'test_window',
        expected_unlock: '2025-08-12T00:00:00Z',
      },
    ],
  });
  assert.equal(blocked.rejection_reason, 'time_window_blocked');
  assert.ok(blocked.rule_trace.includes('blocked:test_window'));
  assert.equal(rowsFor(blocked, 'orders').length, 0);
});

test('v0.2 +1R is a fee-aware per-quote gate that only raises the stop to fee breakeven', () => {
  const below = runV02({
    sample_id: '43-plus1-below',
    quotes: [
      defaultV02Quote(),
      {
        event_time: '2025-08-10T12:00:00Z',
        bid: '102.27',
        ask: '102.28',
        reference_price: '102.28',
        source: 'plus1-below',
      },
    ],
  });
  assert.deepEqual(below.exits, []);
  assert.deepEqual(below.protection_moves, []);
  assert.equal(rowsFor(below, 'positions')[0].quantity, '0.14800000');

  const applied = runV02({
    sample_id: '43-plus1-applied',
    quotes: [
      defaultV02Quote(),
      {
        event_time: '2025-08-10T12:00:00Z',
        bid: '102.30',
        ask: '102.31',
        reference_price: '102.31',
        source: 'plus1-applied',
      },
    ],
  });
  assert.deepEqual(applied.exits, []);
  assert.equal(rowsFor(applied, 'positions')[0].quantity, '0.14800000');
  assert.equal(applied.protection_moves.length, 1);
  const move = applied.protection_moves[0];
  assert.equal(move.kind, 'plus_1R_breakeven');
  assert.equal(move.previous_trigger_price, '100.44000000');
  assert.equal(move.candidate_trigger_price, '101.32000000');
  assert.equal(move.effective_trigger_price, '101.32000000');
  assert.equal(move.decision, 'tightened');
  assert.equal(move.applied, true);
  assert.equal(rowsFor(applied, 'protections')[0].trigger_price, '101.32000000');
  assert.ok(
    applied.rule_trace.includes('protection_move:plus_1R:tightened:2025-08-10T12:00:00Z'),
  );

  const costs = computeRTrade({
    actual_average_price: Decimal.parse('101.21'),
    initial_stop_price: Decimal.parse('100.44'),
    taker_fee_rate: Decimal.parse('0.0005'),
    product: 'spot',
  });
  assert.equal(costs.r_trade.toString(), BASE_METRICS.r_trade);
  assert.equal(
    feeBreakevenPrice('long', Decimal.parse('101.21'), costs, TICK).toString(),
    move.candidate_trigger_price,
  );
  assert.ok(
    netGainPerUnit('long', Decimal.parse('102.27'), Decimal.parse('101.21'), costs).compare(
      costs.r_trade,
    ) < 0,
  );
  assert.ok(
    netGainPerUnit('long', Decimal.parse('102.30'), Decimal.parse('101.21'), costs).compare(
      costs.r_trade,
    ) >= 0,
  );
  assert.equal(
    quoteForTargetNet('long', Decimal.parse('101.21'), costs, costs.r_trade).toString(),
    BASE_METRICS.plus_1r_threshold_price,
  );
  assert.equal(
    quoteForTargetNet(
      'long',
      Decimal.parse('101.21'),
      costs,
      costs.r_trade.multiply(Decimal.parse('3')),
    ).toString(),
    BASE_METRICS.plus_3r_threshold_price,
  );
});

test('v0.2 first target reduces 50% and afterwards only tightens via confirmed 1h swing lows', () => {
  const targetDaily = buildV02Candles({
    daily: { overrides: { 100: { high: '104.20' } } },
  })['1d'];
  const postSwingBars = [
    ...DECLINE_BARS,
    DEFAULT_TOUCH_BAR,
    DEFAULT_TRIGGER_BAR,
    { open: '101.20', high: '103.50', low: '101.10', close: '103.00' },
    { open: '103.00', high: '103.20', low: '102.80', close: '103.00' },
    { open: '103.00', high: '103.10', low: '102.00', close: '102.40' },
    { open: '102.40', high: '103.00', low: '102.40', close: '102.80' },
    { open: '102.80', high: '103.20', low: '102.60', close: '103.00' },
  ];
  for (let index = 0; index < 12; index += 1) {
    postSwingBars.push({ open: '103.60', high: '104.00', low: '103.40', close: '103.80' });
  }
  postSwingBars.push({ open: '103.60', high: '103.80', low: '102.00', close: '102.50' });
  postSwingBars.push({ open: '102.50', high: '103.00', low: '102.40', close: '102.80' });
  postSwingBars.push({ open: '102.80', high: '103.20', low: '102.60', close: '103.00' });
  postSwingBars.push(...postBreakoutFlatBars(10, 103.0));
  const hourly = buildV02HourlyCandles({ postBreakoutBars: postSwingBars });

  const wrongSide = runV02({
    sample_id: '43-post-target-wrong-side',
    candles: { '1d': targetDaily, '1h': hourly },
    quotes: [
      defaultV02Quote(),
      {
        event_time: '2025-08-10T09:00:00Z',
        bid: '103.90',
        ask: '103.91',
        reference_price: '103.91',
        source: 'target',
      },
      {
        event_time: '2025-08-11T03:00:00Z',
        bid: '101.70',
        ask: '101.71',
        reference_price: '101.71',
        source: 'wrong-side',
      },
    ],
  });
  assert.equal(wrongSide.signal.first_target_price, '103.81000000');
  assert.equal(wrongSide.exits.length, 1);
  assert.equal(wrongSide.exits[0].kind, 'first_target');
  assert.equal(wrongSide.exits[0].order.filled_quantity, '0.07400000');
  assert.equal(rowsFor(wrongSide, 'positions')[0].quantity, '0.07400000');
  const rejectedMove = wrongSide.protection_moves.find(
    move => move.kind === 'post_target_swing',
  );
  assert.equal(rejectedMove.candidate_trigger_price, '101.84000000');
  assert.equal(rejectedMove.previous_trigger_price, '101.32000000');
  assert.equal(rejectedMove.effective_trigger_price, '101.32000000');
  assert.equal(rejectedMove.decision, 'rejected_wrong_side');
  assert.equal(rejectedMove.applied, false);
  assert.equal(rowsFor(wrongSide, 'protections')[0].trigger_price, '101.32000000');

  const applied = runV02({
    sample_id: '43-post-target-applied',
    candles: { '1d': targetDaily, '1h': hourly },
    quotes: [
      defaultV02Quote(),
      {
        event_time: '2025-08-10T09:00:00Z',
        bid: '103.90',
        ask: '103.91',
        reference_price: '103.91',
        source: 'target',
      },
      {
        event_time: '2025-08-11T03:00:00Z',
        bid: '102.50',
        ask: '102.51',
        reference_price: '102.51',
        source: 'tighten',
      },
    ],
  });
  const appliedMove = applied.protection_moves.find(
    move => move.kind === 'post_target_swing',
  );
  assert.equal(appliedMove.candidate_trigger_price, '101.84000000');
  assert.equal(appliedMove.effective_trigger_price, '101.84000000');
  assert.equal(appliedMove.decision, 'tightened');
  assert.equal(appliedMove.applied, true);
  assert.equal(rowsFor(applied, 'protections')[0].trigger_price, '101.84000000');
  assert.equal(rowsFor(applied, 'protections')[0].quantity, '0.07400000');
});

test('v0.2 first-target quantity below the minimum closes the whole tradable remainder', () => {
  const instrument = { ...V02_INSTRUMENT, min_qty: '0.100' };
  const output = runV02({
    sample_id: '43-target-below-min',
    instrument,
    candles: buildV02Candles({
      daily: { overrides: { 100: { high: '104.20' } } },
    }),
    quotes: [
      defaultV02Quote(),
      {
        event_time: '2025-08-10T09:00:00Z',
        bid: '103.90',
        ask: '103.91',
        reference_price: '103.91',
        source: 'target',
      },
    ],
  });
  assert.equal(output.entry.quantity, '0.14800000');
  assert.equal(output.exits.length, 1);
  assert.equal(output.exits[0].kind, 'first_target');
  assert.equal(output.exits[0].order.filled_quantity, '0.14800000');
  assert.equal(rowsFor(output, 'positions')[0].state, 'closed');
  assert.equal(rowsFor(output, 'positions')[0].quantity, '0.00000000');
});

test('v0.2 +3R before the first target exits everything immediately', () => {
  const direct = runV02({
    sample_id: '43-plus3-direct',
    quotes: [
      defaultV02Quote(),
      {
        event_time: '2025-08-10T08:00:00Z',
        bid: '104.30',
        ask: '104.31',
        reference_price: '104.31',
        source: 'plus3',
      },
    ],
  });
  assert.equal(direct.exits.length, 1);
  assert.equal(direct.exits[0].kind, 'plus_3R');
  assert.equal(direct.exits[0].order.filled_quantity, '0.14800000');
  assert.equal(rowsFor(direct, 'positions')[0].state, 'closed');

  const targetAndPlus3SameQuote = runV02({
    sample_id: '43-plus3-beats-target',
    candles: buildV02Candles({
      daily: { overrides: { 100: { high: '104.20' } } },
    }),
    quotes: [
      defaultV02Quote(),
      {
        event_time: '2025-08-10T09:00:00Z',
        bid: '105.30',
        ask: '105.31',
        reference_price: '105.31',
        source: 'both',
      },
    ],
  });
  assert.equal(targetAndPlus3SameQuote.exits.length, 1);
  assert.equal(targetAndPlus3SameQuote.exits[0].kind, 'plus_3R');
  assert.equal(targetAndPlus3SameQuote.exits[0].order.filled_quantity, '0.14800000');
  assert.equal(
    targetAndPlus3SameQuote.exits.some(exit => exit.kind === 'first_target'),
    false,
  );
});

test('v0.2 target then +3R closes 50% and then the remaining 50%', () => {
  const output = runV02({
    sample_id: '43-target-then-plus3',
    candles: buildV02Candles({
      daily: { overrides: { 100: { high: '104.20' } } },
    }),
    quotes: [
      defaultV02Quote(),
      {
        event_time: '2025-08-10T09:00:00Z',
        bid: '103.90',
        ask: '103.91',
        reference_price: '103.91',
        source: 'target',
      },
      {
        event_time: '2025-08-10T10:00:00Z',
        bid: '104.30',
        ask: '104.31',
        reference_price: '104.31',
        source: 'plus3',
      },
    ],
  });
  assert.deepEqual(
    output.exits.map(exit => [exit.kind, exit.order.filled_quantity]),
    [
      ['first_target', '0.07400000'],
      ['plus_3R', '0.07400000'],
    ],
  );
  assert.equal(rowsFor(output, 'positions')[0].state, 'closed');
  assert.equal(rowsFor(output, 'positions')[0].quantity, '0.00000000');
});

test('v0.2 stop, daily close below the lower edge and 72h each close the remaining position', () => {
  const stop = runV02({
    sample_id: '43-stop-loss',
    quotes: [
      defaultV02Quote(),
      {
        event_time: '2025-08-10T08:00:00Z',
        bid: '100.00',
        ask: '100.01',
        reference_price: '100.01',
        source: 'stop',
      },
    ],
  });
  assert.equal(stop.exits.length, 1);
  assert.equal(stop.exits[0].kind, 'stop_loss');
  assert.equal(stop.exits[0].order.filled_quantity, '0.14800000');
  assert.equal(stop.same_bar_stop_first, false);
  assert.equal(rowsFor(stop, 'positions')[0].state, 'closed');

  const invalidated = runV02({
    sample_id: '43-daily-invalidation-after-entry',
    candles: buildV02Candles({
      daily: {
        overrides: {
          221: { open: '101.00', high: '101.50', low: '98.50', close: '99.00' },
        },
      },
    }),
    quotes: [
      defaultV02Quote(),
      {
        event_time: '2025-08-11T01:00:00Z',
        bid: '101.50',
        ask: '101.51',
        reference_price: '101.51',
        source: 'after-daily-close',
      },
    ],
  });
  assert.equal(invalidated.exits.length, 1);
  assert.equal(invalidated.exits[0].kind, 'trendline_invalidation');
  assert.equal(invalidated.exits[0].order.filled_quantity, '0.14800000');
  assert.ok(
    invalidated.rule_trace.includes(
      'exit:trendline_invalidation:2025-08-10T00:00:00Z',
    ),
  );
  assert.equal(rowsFor(invalidated, 'positions')[0].state, 'closed');

  const expired = runV02({
    sample_id: '43-time-limit',
    quotes: [
      defaultV02Quote(),
      {
        event_time: '2025-08-13T07:00:02Z',
        bid: '101.50',
        ask: '101.51',
        reference_price: '101.51',
        source: 'after-72h',
      },
    ],
  });
  assert.equal(expired.exits.length, 1);
  assert.equal(expired.exits[0].kind, 'time_limit');
  assert.equal(expired.exits[0].order.filled_quantity, '0.14800000');
  assert.ok(expired.rule_trace.includes('exit:time_limit:2025-08-13T07:00:02Z'));
  assert.equal(rowsFor(expired, 'positions')[0].state, 'closed');
});

test('v0.2 same-bar stop vs +1R/+3R/target marks same_bar_stop_first and stop wins', () => {
  const output = runV02({
    sample_id: '43-stop-first',
    quotes: [
      defaultV02Quote(),
      {
        event_time: '2025-08-10T08:00:00Z',
        bid: '100.00',
        ask: '100.01',
        reference_price: '100.01',
        source: 'stop',
      },
      {
        event_time: '2025-08-10T08:00:00Z',
        bid: '105.30',
        ask: '105.31',
        reference_price: '105.31',
        source: 'plus3-same-time',
      },
    ],
  });
  assert.equal(output.exits.length, 1);
  assert.equal(output.exits[0].kind, 'stop_loss');
  assert.equal(output.same_bar_stop_first, true);
  assert.equal(rowsFor(output, 'positions')[0].state, 'closed');

  const timeVersusPlus3 = runV02({
    sample_id: '43-time-beats-plus3',
    quotes: [
      defaultV02Quote(),
      {
        event_time: '2025-08-13T07:00:02Z',
        bid: '104.30',
        ask: '104.31',
        reference_price: '104.31',
        source: 'both',
      },
    ],
  });
  assert.equal(timeVersusPlus3.exits.length, 1);
  assert.equal(timeVersusPlus3.exits[0].kind, 'time_limit');
});

test('v0.2 priority: v0.1 pending is invalidated, v0.1 filled leaves v0.2 display-only', () => {
  const pending = runV02({
    sample_id: '43-priority-pending',
    v01_state: 'pending_trigger',
  });
  assert.equal(pending.entry.quantity, '0.14800000');
  assert.equal(pending.priority.winner, 'v0.2');
  assert.equal(pending.priority.v02_action, 'take_slot');
  assert.equal(pending.priority.invalidate_v01_pending, true);
  assert.ok(
    pending.rule_trace.includes('priority:v02_takes_slot:2025-08-10T00:00:00Z'),
  );
  assert.ok(
    pending.rule_trace.includes('priority:v01_pending_invalidated:2025-08-10T00:00:00Z'),
  );

  const filled = runV02({
    sample_id: '43-priority-filled',
    v01_state: 'filled',
  });
  assert.notEqual(filled.signal, null);
  assert.equal(filled.entry.order, null);
  assert.equal(filled.entry.quantity, null);
  assert.equal(filled.priority.winner, 'v0.1');
  assert.equal(filled.priority.v02_action, 'display_only');
  assert.equal(filled.priority.invalidate_v01_pending, false);
  assert.ok(filled.rule_trace.includes('priority:display_only:v01_already_filled'));
  assert.equal(rowsFor(filled, 'orders').length, 0);
});

test('v0.2 resolveSameCoinPriority covers waiting, ended and no-setup states', () => {
  assert.deepEqual(
    resolveSameCoinPriority({
      v02_state: 'waiting_pullback',
      v01_state: 'pending_trigger',
    }),
    {
      winner: 'v0.2',
      v02_action: 'take_slot',
      invalidate_v01_pending: true,
      v01_requires_new_1h_pullback: false,
      reason: 'v02_confirmed_breakout_priority',
    },
  );
  assert.deepEqual(
    resolveSameCoinPriority({ v02_state: 'triggered', v01_state: 'absent' }),
    {
      winner: 'v0.2',
      v02_action: 'take_slot',
      invalidate_v01_pending: false,
      v01_requires_new_1h_pullback: false,
      reason: 'v02_confirmed_breakout_priority',
    },
  );
  assert.deepEqual(
    resolveSameCoinPriority({
      v02_state: 'ended',
      v01_state: 'pending_trigger',
      v02_had_confirmed_breakout: true,
    }),
    {
      winner: 'v0.2',
      v02_action: 'inactive',
      invalidate_v01_pending: true,
      v01_requires_new_1h_pullback: true,
      reason: 'v02_ended_v01_must_restart',
    },
  );
  assert.deepEqual(
    resolveSameCoinPriority({
      v02_state: 'ended',
      v01_state: 'absent',
      v02_had_confirmed_breakout: true,
    }),
    {
      winner: 'none',
      v02_action: 'inactive',
      invalidate_v01_pending: false,
      v01_requires_new_1h_pullback: false,
      reason: 'v02_ended',
    },
  );
  assert.deepEqual(
    resolveSameCoinPriority({
      v02_state: 'no_setup',
      v01_state: 'pending_trigger',
    }),
    {
      winner: 'v0.1',
      v02_action: 'inactive',
      invalidate_v01_pending: false,
      v01_requires_new_1h_pullback: false,
      reason: 'v01_pending_holds_slot',
    },
  );
  assert.deepEqual(
    resolveSameCoinPriority({ v02_state: 'no_setup', v01_state: 'filled' }),
    {
      winner: 'v0.1',
      v02_action: 'display_only',
      invalidate_v01_pending: false,
      v01_requires_new_1h_pullback: false,
      reason: 'v01_already_filled',
    },
  );
});

test('v0.2 output preserves rule version and params across different samples', () => {
  const base = runV02({ sample_id: '43-version-base' });
  const variant = runV02({
    sample_id: '43-version-variant',
    candles: buildV02Candles({
      daily: { overrides: { 100: { high: '104.20' } } },
    }),
  });
  for (const output of [base, variant]) {
    assert.equal(output.rule_version, 'A-v0.2');
    assert.equal(output.rule_version, STRATEGY_A_V02_RULE_VERSION);
    assert.deepEqual(output.params, { ...STRATEGY_A_V02_PARAMS });
  }
});
