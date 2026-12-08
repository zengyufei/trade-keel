// 冻结于 #42 合并时刻：本脚本断言 row-1-bar-13 为 `intent_expired`；从 #148 起该行口径改为 `setup_expired`（契约 §9.2 / §10.4），当前代码已无法复现本脚本产出的快照，保留原断言作为审计记录。
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import {
  Decimal,
  ProtectionManager,
  SandboxExecutor,
  createSqlProtectionEvidence,
  replayStrategyAV01,
} from '../dist/trade/index.js';
import {
  DEFAULT_REPLAY_INSTRUMENT,
  DEFAULT_REPLAY_SCOPE,
  buildClosedCandle,
  buildExpiryCandles,
  buildFixedSmokeCandles,
  buildPlus1RTightenCandles,
  buildShortPullbackCandles,
  withReplayDatabase,
} from '../test/replay-helpers.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '../../..');
const outputRoot = path.join(repoRoot, 'output', 'issue-42');
const replayRoot = path.join(outputRoot, 'replay');

const instrument = DEFAULT_REPLAY_INSTRUMENT;
const FIVE_MINUTES_MS = 5 * 60_000;
const ONE_HOUR_MS = 60 * 60_000;
const FOUR_HOURS_MS = 4 * 60 * 60_000;
const FIXED_T0_MS = Date.UTC(2026, 0, 10, 8, 0, 0);

const baseSizing = Object.freeze({
  product: 'spot',
  taker_fee_rate: '0.0005',
  equity: '1000',
  total_risk_remaining: '15',
  sub_budget_remaining: '15',
  available_balance: '1000',
  leverage: 1,
});

function buildFixture(sqliteDriver, overrides = {}) {
  return {
    sample_id: '42-sqlite-fixed-smoke',
    scope: DEFAULT_REPLAY_SCOPE,
    instrument,
    candles: buildFixedSmokeCandles(),
    quotes: [
      {
        event_time: '2026-01-10T08:35:00Z',
        bid: '100.04',
        ask: '100.05',
        reference_price: '100.05',
        source: 'fixture',
      },
    ],
    direction: 'long',
    sizing: { ...baseSizing },
    database: sqliteDriver,
    ...overrides,
  };
}

function buildRow1Candles({ crossAtBar }) {
  const baseCandles = buildFixedSmokeCandles();
  const oneHourCandles = [
    ...baseCandles['1h'],
    buildClosedCandle(FIXED_T0_MS, ONE_HOUR_MS, {
      open: '99.95',
      high: '100.06',
      low: '99.90',
      close: '100.02',
    }),
  ];
  const fiveMinuteWarmup = baseCandles['5m'].slice(0, 201);
  const totalPostBars = Math.max(crossAtBar, 12);
  const postBars = [];
  for (let barNumber = 1; barNumber <= totalPostBars; barNumber += 1) {
    let values;
    if (barNumber === 1) {
      values = { open: '99.92', high: '99.95', low: '99.88', close: '99.93' };
    } else if (barNumber === 2) {
      values = { open: '99.93', high: '99.96', low: '99.89', close: '99.94' };
    } else if (barNumber === 3) {
      values = { open: '99.94', high: '100.00', low: '99.90', close: '99.96' };
    } else if (barNumber === 4) {
      values = { open: '99.94', high: '99.96', low: '99.88', close: '99.91' };
    } else if (barNumber === crossAtBar) {
      values = { open: '99.95', high: '100.08', low: '99.92', close: '100.05' };
    } else {
      values = { open: '99.94', high: '99.97', low: '99.89', close: '99.95' };
    }
    postBars.push(
      buildClosedCandle(FIXED_T0_MS + barNumber * FIVE_MINUTES_MS, FIVE_MINUTES_MS, values),
    );
  }
  return {
    '5m': [...fiveMinuteWarmup, ...postBars],
    '1h': oneHourCandles,
    '4h': baseCandles['4h'],
  };
}

function buildRow5aWideStopCandles() {
  const baseCandles = buildFixedSmokeCandles();
  const oneHourCandles = baseCandles['1h'].slice(0, -1);
  oneHourCandles.push(
    buildClosedCandle(FIXED_T0_MS - ONE_HOUR_MS, ONE_HOUR_MS, {
      open: '100.00',
      high: '100.04',
      low: '99.01',
      close: '99.95',
    }),
  );

  const fiveMinuteCandles = [];
  const fiveMinuteStartMs = FIXED_T0_MS - 200 * FIVE_MINUTES_MS;
  for (let index = 0; index <= 200; index += 1) {
    fiveMinuteCandles.push(
      buildClosedCandle(fiveMinuteStartMs + index * FIVE_MINUTES_MS, FIVE_MINUTES_MS, {
        open: '99.86',
        high: '99.93',
        low: '99.83',
        close: '99.86',
      }),
    );
  }

  const postT0Bars = [
    { open: '99.86', high: '99.88', low: '99.78', close: '99.85' },
    { open: '99.85', high: '99.88', low: '99.78', close: '99.86' },
    { open: '99.86', high: '99.89', low: '99.79', close: '99.87' },
    { open: '99.87', high: '99.88', low: '99.78', close: '99.86' },
    { open: '99.86', high: '99.88', low: '99.78', close: '99.88' },
    { open: '99.88', high: '99.93', low: '99.83', close: '99.91' },
  ];
  postT0Bars.forEach((barValues, offset) => {
    const openMs = FIXED_T0_MS + (offset + 1) * FIVE_MINUTES_MS;
    fiveMinuteCandles.push(buildClosedCandle(openMs, FIVE_MINUTES_MS, barValues));
  });

  return {
    '5m': fiveMinuteCandles,
    '1h': oneHourCandles,
    '4h': baseCandles['4h'],
  };
}

function buildSameTimeCloseCandles({ invalidateAtSimultaneousClose }) {
  const t0Ms = FIXED_T0_MS - ONE_HOUR_MS;

  const fourHourCandles = [];
  const fourHourStartMs = FIXED_T0_MS - 201 * FOUR_HOURS_MS;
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
  fourHourCandles.push(
    buildClosedCandle(FIXED_T0_MS - FOUR_HOURS_MS, FOUR_HOURS_MS, {
      open: '99.98',
      high: '100.10',
      low: invalidateAtSimultaneousClose ? '99.20' : '99.75',
      close: invalidateAtSimultaneousClose ? '99.40' : '100.05',
    }),
  );

  const oneHourCandles = [];
  const oneHourStartMs = t0Ms - 200 * ONE_HOUR_MS;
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
    buildClosedCandle(t0Ms - ONE_HOUR_MS, ONE_HOUR_MS, {
      open: '100.00',
      high: '100.04',
      low: '99.75',
      close: '99.95',
    }),
  );
  oneHourCandles.push(
    buildClosedCandle(t0Ms, ONE_HOUR_MS, {
      open: '99.95',
      high: invalidateAtSimultaneousClose ? '99.96' : '100.08',
      low: invalidateAtSimultaneousClose ? '99.24' : '99.80',
      close: invalidateAtSimultaneousClose ? '99.40' : '100.05',
    }),
  );

  const fiveMinuteCandles = [];
  const fiveMinuteStartMs = t0Ms - 200 * FIVE_MINUTES_MS;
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

  const postT0Bars = invalidateAtSimultaneousClose
    ? [
        { open: '99.92', high: '99.93', low: '99.26', close: '99.30' },
        { open: '99.30', high: '99.32', low: '99.25', close: '99.31' },
        { open: '99.31', high: '99.35', low: '99.27', close: '99.33' },
        { open: '99.31', high: '99.32', low: '99.24', close: '99.29' },
        { open: '99.29', high: '99.31', low: '99.25', close: '99.30' },
        { open: '99.30', high: '99.32', low: '99.26', close: '99.31' },
        { open: '99.31', high: '99.32', low: '99.26', close: '99.30' },
        { open: '99.30', high: '99.32', low: '99.26', close: '99.31' },
        { open: '99.31', high: '99.32', low: '99.26', close: '99.30' },
        { open: '99.30', high: '99.32', low: '99.26', close: '99.31' },
        { open: '99.31', high: '99.42', low: '99.28', close: '99.40' },
      ]
    : [
        { open: '99.92', high: '99.95', low: '99.88', close: '99.93' },
        { open: '99.93', high: '99.96', low: '99.89', close: '99.94' },
        { open: '99.94', high: '100.00', low: '99.90', close: '99.96' },
        { open: '99.94', high: '99.96', low: '99.88', close: '99.91' },
        { open: '99.91', high: '99.97', low: '99.89', close: '99.95' },
        { open: '99.94', high: '99.97', low: '99.89', close: '99.95' },
        { open: '99.94', high: '99.97', low: '99.89', close: '99.95' },
        { open: '99.94', high: '99.97', low: '99.89', close: '99.95' },
        { open: '99.94', high: '99.97', low: '99.89', close: '99.95' },
        { open: '99.94', high: '99.97', low: '99.89', close: '99.95' },
        { open: '99.95', high: '100.08', low: '99.92', close: '100.05' },
      ];
  postT0Bars.forEach((barValues, offset) => {
    const openMs = t0Ms + (offset + 1) * FIVE_MINUTES_MS;
    fiveMinuteCandles.push(buildClosedCandle(openMs, FIVE_MINUTES_MS, barValues));
  });

  return {
    '5m': fiveMinuteCandles,
    '1h': oneHourCandles,
    '4h': fourHourCandles,
  };
}

function dumpRowsForTable(output, tableName) {
  return output.database_dump
    .filter(entry => entry.table === tableName)
    .map(entry => entry.row);
}

const scenarios = [
  {
    id: 'observable-only',
    run({ driver }) {
      const output = replayStrategyAV01(
        buildFixture(driver, {
          sample_id: '42-observable-only',
          candles: { '5m': [], '1h': [], '4h': [] },
          quotes: [],
        }),
      );
      assert.equal(output.conclusion, 'NOT RUN');
      assert.equal(output.rejection_reason, 'observable_only');
      assert.equal(output.entry.quantity, null);
      return [{ label: 'replay', output }];
    },
  },
  {
    id: 'fixed-smoke',
    run({ driver }) {
      const output = replayStrategyAV01(buildFixture(driver));
      assert.equal(output.conclusion, 'PASS');
      assert.ok(output.signal !== null);
      assert.ok(output.entry.quantity !== null);
      assert.deepEqual(
        new Set(output.database_dump.map(entry => entry.table)),
        new Set(['orders', 'fills', 'positions', 'protections', 'ledger_entries', 'risk_state']),
      );
      return [{ label: 'replay', output }];
    },
  },
  {
    id: 'row-1-bar-12-valid',
    run({ driver }) {
      const output = replayStrategyAV01(
        buildFixture(driver, {
          sample_id: '42-row-1-bar-12-valid',
          candles: buildRow1Candles({ crossAtBar: 12 }),
          quotes: [
            {
              event_time: '2026-01-10T09:05:00Z',
              bid: '100.05',
              ask: '100.06',
              reference_price: '100.06',
              source: '5m:2026-01-10T09:00:00Z:post_close_quote',
            },
          ],
        }),
      );
      assert.equal(output.conclusion, 'PASS');
      assert.equal(output.signal?.trigger_index, 12);
      assert.equal(output.entry.order?.order_state, 'filled');
      return [{ label: 'replay', output }];
    },
  },
  {
    id: 'row-1-bar-13-expired',
    run({ driver }) {
      const output = replayStrategyAV01(
        buildFixture(driver, {
          sample_id: '42-row-1-bar-13-expired',
          candles: buildRow1Candles({ crossAtBar: 13 }),
          quotes: [
            {
              event_time: '2026-01-10T09:10:00Z',
              bid: '100.05',
              ask: '100.06',
              reference_price: '100.06',
              source: '5m:2026-01-10T09:05:00Z:post_close_quote',
            },
          ],
        }),
      );
      assert.equal(output.conclusion, 'PASS');
      assert.equal(output.state, 'ended');
      assert.equal(output.signal, null);
      assert.equal(output.rejection_reason, 'intent_expired');
      assert.equal(output.entry.order, null);
      assert.equal(output.entry.quantity, null);
      assert.equal(dumpRowsForTable(output, 'orders').length, 0);
      return [{ label: 'replay', output }];
    },
  },
  {
    id: 'row-2-no-backfill',
    run({ driver }) {
      const output = replayStrategyAV01(
        buildFixture(driver, {
          sample_id: '42-row-2-no-backfill',
          quotes: [
            {
              event_time: '2026-01-10T08:20:00Z',
              bid: '99.96',
              ask: '99.97',
              reference_price: '99.97',
              source: '5m:2026-01-10T08:15:00Z:swing_center_quote',
            },
            {
              event_time: '2026-01-10T08:30:00Z',
              bid: '99.95',
              ask: '99.96',
              reference_price: '99.96',
              source: '5m:2026-01-10T08:25:00Z:swing_confirm_quote',
            },
            {
              event_time: '2026-01-10T08:35:00Z',
              bid: '100.05',
              ask: '100.06',
              reference_price: '100.06',
              source: '5m:2026-01-10T08:30:00Z:trigger_quote',
            },
          ],
        }),
      );
      assert.equal(output.conclusion, 'PASS');
      assert.equal(output.signal?.trigger_open_time, '2026-01-10T08:30:00Z');
      assert.equal(output.signal?.trigger_close_time, '2026-01-10T08:35:00Z');
      assert.equal(output.signal?.trigger_index, 6);
      assert.equal(output.entry.order?.matched_at, '2026-01-10T08:35:01.000Z');
      return [{ label: 'replay', output }];
    },
  },
  {
    id: 'row-2-right-bar-2-crossing',
    run({ driver }) {
      const baseCandles = buildFixedSmokeCandles();
      const fiveMinuteWarmup = baseCandles['5m'].slice(0, 201);
      const crossingOnRightSecondBar = [
        { open: '99.92', high: '99.95', low: '99.88', close: '99.93' },
        { open: '99.93', high: '99.96', low: '99.89', close: '99.94' },
        { open: '99.94', high: '100.00', low: '99.90', close: '99.96' },
        { open: '99.94', high: '99.96', low: '99.88', close: '99.91' },
        { open: '99.91', high: '100.08', low: '99.89', close: '100.05' },
        { open: '100.05', high: '100.07', low: '100.01', close: '100.06' },
      ].map((barValues, offset) =>
        buildClosedCandle(FIXED_T0_MS + (offset + 1) * FIVE_MINUTES_MS, FIVE_MINUTES_MS, barValues),
      );

      const output = replayStrategyAV01(
        buildFixture(driver, {
          sample_id: '42-row-2-right-bar-2-crossing',
          candles: {
            ...baseCandles,
            '5m': [...fiveMinuteWarmup, ...crossingOnRightSecondBar],
          },
          quotes: [
            {
              event_time: '2026-01-10T08:20:00Z',
              bid: '99.96',
              ask: '99.97',
              reference_price: '99.97',
              source: '5m:2026-01-10T08:15:00Z:center_quote',
            },
            {
              event_time: '2026-01-10T08:30:00Z',
              bid: '100.05',
              ask: '100.06',
              reference_price: '100.06',
              source: '5m:2026-01-10T08:25:00Z:right_bar_2_quote',
            },
            {
              event_time: '2026-01-10T08:35:00Z',
              bid: '100.06',
              ask: '100.07',
              reference_price: '100.07',
              source: '5m:2026-01-10T08:30:00Z:post_quote',
            },
          ],
        }),
      );
      assert.equal(output.conclusion, 'PASS');
      assert.equal(output.signal, null);
      assert.equal(output.rejection_reason, null);
      assert.equal(output.entry.order, null);
      assert.equal(output.entry.quantity, null);
      assert.equal(dumpRowsForTable(output, 'orders').length, 0);
      return [{ label: 'replay', output }];
    },
  },
  {
    id: 'row-5a-wide-stop',
    run({ driver }) {
      const output = replayStrategyAV01(
        buildFixture(driver, {
          sample_id: '42-row-5a-wide-stop',
          candles: buildRow5aWideStopCandles(),
          quotes: [
            {
              event_time: '2026-01-10T08:35:00Z',
              bid: '99.99',
              ask: '100.00',
              reference_price: '100.00',
              source: 'fixture',
            },
          ],
        }),
      );
      assert.equal(output.conclusion, 'PASS');
      assert.equal(output.state, 'ended');
      assert.equal(output.rejection_reason, 'risk_stop_too_wide');
      assert.equal(output.entry.sizing?.reason_code, 'risk_stop_too_wide');
      assert.equal(Object.hasOwn(output.entry.sizing ?? {}, 'quantity'), false);
      assert.equal(output.entry.order, null);
      assert.equal(output.entry.quantity, null);
      assert.equal(dumpRowsForTable(output, 'orders').length, 0);
      return [{ label: 'replay', output }];
    },
  },
  {
    id: 'row-5b-blocked-entry',
    options: {
      tradingAccount: true,
      riskState: true,
      seed({ repository, scope }) {
        repository.ensureOrderIntent(
          scope,
          'intent_sandbox_acct_issue_42_openentry01',
          JSON.stringify({
            source: 'sandbox_sim',
            client_order_id: 'open-entry-order-01',
            instId: instrument.instId,
            side: 'buy',
            order_type: 'limit',
          }),
          '2026-01-10T08:30:00Z',
        );
        repository.insertOrder(scope, {
          mode: scope.mode,
          account_id: scope.account_id,
          client_order_id: 'open-entry-order-01',
          intent_id: 'intent_sandbox_acct_issue_42_openentry01',
          exchange_order_id: null,
          instId: instrument.instId,
          side: 'buy',
          order_type: 'limit',
          state: 'open',
          price: '99.50000000',
          quantity: '0.10000000',
          filled_quantity: '0.00000000',
          average_price: null,
          fee_total: '0.00000000',
          currency: instrument.quote_ccy,
          reason_code: null,
          created_at: '2026-01-10T08:30:00Z',
          updated_at: '2026-01-10T08:30:00Z',
        });
      },
    },
    run({ driver, scope }) {
      const baseCandles = buildFixedSmokeCandles();
      const postUnlockBar = buildClosedCandle(
        FIXED_T0_MS + 7 * FIVE_MINUTES_MS,
        FIVE_MINUTES_MS,
        { open: '99.98', high: '100.12', low: '99.95', close: '100.10' },
      );
      const output = replayStrategyAV01(
        buildFixture(driver, {
          sample_id: '42-row-5b-blocked-entry',
          candles: {
            ...baseCandles,
            '5m': [...baseCandles['5m'], postUnlockBar],
          },
          quotes: [
            {
              event_time: '2026-01-10T08:35:00Z',
              bid: '100.04',
              ask: '100.05',
              reference_price: '100.05',
              source: 'fixture',
            },
            {
              event_time: '2026-01-10T08:40:00Z',
              bid: '100.09',
              ask: '100.10',
              reference_price: '100.10',
              source: 'fixture',
            },
          ],
          blocks: [
            {
              event_time: '2026-01-10T08:35:00Z',
              blocked: true,
              reason: 'cme_maintenance',
              expected_unlock: '2026-01-10T08:38:00Z',
            },
          ],
        }),
      );
      assert.equal(output.conclusion, 'PASS');
      assert.equal(output.state, 'ended');
      assert.equal(output.rejection_reason, 'time_window_blocked');
      assert.equal(output.entry.order, null);
      assert.equal(output.entry.quantity, null);
      assert.equal(dumpRowsForTable(output, 'fills').length, 0);
      assert.equal(dumpRowsForTable(output, 'positions').length, 0);
      const dumpedOrders = dumpRowsForTable(output, 'orders');
      assert.equal(
        dumpedOrders.some(row => row.client_order_id === '42-row-5b-blocked-entry-entry'),
        false,
      );
      const openOrderInDump = dumpedOrders.find(
        row => row.client_order_id === 'open-entry-order-01',
      );
      assert.equal(openOrderInDump?.state, 'canceled');
      const persistedIntent = driver.get(
        'SELECT state FROM order_intents WHERE mode = ? AND account_id = ? AND client_intent_id = ?',
        [scope.mode, scope.account_id, 'intent_sandbox_acct_issue_42_openentry01'],
      );
      assert.equal(persistedIntent?.state, 'canceled');
      return [{ label: 'replay', output }];
    },
  },
  {
    id: 'row-6-ioc-partial-restart',
    run({ driver }) {
      const initialRun = replayStrategyAV01(
        buildFixture(driver, {
          sample_id: '42-row-6-ioc-partial',
          quotes: [
            {
              event_time: '2026-01-10T08:35:00Z',
              bid: '100.04',
              ask: '100.05',
              reference_price: '100.05',
              fill_plan: [{ quantity: '0.100' }],
              source: 'fixture',
            },
          ],
          protection_unconfirmed: true,
          restart_after_entry: true,
        }),
      );
      assert.equal(initialRun.entry.order?.order_state, 'partially_filled');
      assert.equal(initialRun.entry.order?.filled_quantity, '0.10000000');
      assert.equal(initialRun.entry.order?.remaining_quantity, '0.04900000');
      assert.equal(dumpRowsForTable(initialRun, 'protections').length, 0);

      const postRestartRun = replayStrategyAV01(
        buildFixture(driver, {
          sample_id: '42-row-6-post-restart',
        }),
      );
      assert.equal(postRestartRun.conclusion, 'PASS');
      assert.equal(postRestartRun.state, 'ended');
      assert.equal(postRestartRun.rejection_reason, 'protection_unconfirmed');
      assert.equal(postRestartRun.entry.order, null);
      assert.equal(postRestartRun.entry.quantity, null);
      assert.equal(postRestartRun.entry.protection?.reason_code, 'protection_unconfirmed');
      assert.equal(postRestartRun.entry.protection?.uncovered_quantity, '0.10000000');
      assert.equal(postRestartRun.entry.gate?.allowed, false);
      assert.equal(postRestartRun.entry.gate?.reason_code, 'protection_unconfirmed');
      assert.equal(dumpRowsForTable(postRestartRun, 'orders').length, 1);
      assert.equal(dumpRowsForTable(postRestartRun, 'fills').length, 1);
      assert.equal(dumpRowsForTable(postRestartRun, 'positions').length, 1);

      return [
        { label: 'stage-1', output: initialRun },
        { label: 'stage-2', output: postRestartRun },
      ];
    },
  },
  {
    id: 'row-8-direct-plus-3r',
    run({ driver }) {
      const output = replayStrategyAV01(
        buildFixture(driver, {
          sample_id: '42-row-8-direct-plus-3r',
          quotes: [
            {
              event_time: '2026-01-10T08:35:00Z',
              bid: '100.05',
              ask: '100.06',
              reference_price: '100.06',
              source: '5m:2026-01-10T08:30:00Z:entry_quote',
            },
            {
              event_time: '2026-01-10T08:40:00Z',
              bid: '101.20',
              ask: '101.21',
              reference_price: '101.20',
              source: '5m:2026-01-10T08:35:00Z:direct_plus_3r_quote',
            },
          ],
        }),
      );
      assert.equal(output.conclusion, 'PASS');
      assert.equal(output.state, 'completed');
      assert.equal(output.exits.length, 1);
      assert.equal(output.exits[0]?.kind, 'plus_3R');
      assert.equal(output.exits[0]?.result, 'executed');
      assert.equal(output.exits[0]?.order?.filled_quantity, output.entry.quantity);
      const positions = dumpRowsForTable(output, 'positions');
      assert.equal(positions.length, 1);
      assert.equal(positions[0]?.state, 'closed');
      assert.equal(positions[0]?.quantity, '0.00000000');
      return [{ label: 'replay', output }];
    },
  },
  {
    id: 'row-8-first-target-below-min',
    run({ driver }) {
      const output = replayStrategyAV01(
        buildFixture(driver, {
          sample_id: '42-row-8-first-target-below-min',
          sizing: {
            ...baseSizing,
            user_limits: {
              max_quantity: '0.001',
            },
          },
          quotes: [
            {
              event_time: '2026-01-10T08:35:00Z',
              bid: '100.05',
              ask: '100.06',
              reference_price: '100.06',
              source: '5m:2026-01-10T08:30:00Z:entry_quote',
            },
            {
              event_time: '2026-01-10T08:40:00Z',
              bid: '100.45',
              ask: '100.46',
              reference_price: '100.45',
              source: '5m:2026-01-10T08:35:00Z:plus_1r_quote',
            },
            {
              event_time: '2026-01-10T08:45:00Z',
              bid: '101.20',
              ask: '101.21',
              reference_price: '101.20',
              source: '5m:2026-01-10T08:40:00Z:plus_3r_quote',
            },
          ],
        }),
      );
      assert.equal(output.conclusion, 'PASS');
      assert.equal(output.state, 'completed');
      assert.equal(output.entry.quantity, '0.00100000');
      assert.equal(output.exits.length, 1);
      assert.equal(output.exits[0]?.kind, 'plus_1R');
      assert.equal(output.exits[0]?.result, 'executed');
      assert.equal(output.exits[0]?.order?.filled_quantity, '0.00100000');
      const positions = dumpRowsForTable(output, 'positions');
      assert.equal(positions.length, 1);
      assert.equal(positions[0]?.state, 'closed');
      assert.equal(positions[0]?.quantity, '0.00000000');
      return [{ label: 'replay', output }];
    },
  },
  {
    id: 'row-9-stop-exit-in-block',
    run({ driver }) {
      const output = replayStrategyAV01(
        buildFixture(driver, {
          sample_id: '42-row-9-stop-exit-in-block',
          quotes: [
            {
              event_time: '2026-01-10T08:35:00Z',
              bid: '100.04',
              ask: '100.05',
              reference_price: '100.05',
              source: 'fixture',
            },
            {
              event_time: '2026-01-10T09:00:00Z',
              bid: '99.70',
              ask: '99.72',
              reference_price: '99.70',
              source: 'fixture',
            },
          ],
          blocks: [
            {
              event_time: '2026-01-10T09:00:00Z',
              blocked: true,
              reason: 'cme_maintenance',
              expected_unlock: '2026-01-10T10:00:00Z',
            },
          ],
        }),
      );
      assert.equal(output.conclusion, 'PASS');
      assert.equal(output.exits.length, 1);
      assert.equal(output.exits[0]?.kind, 'stop_loss');
      assert.equal(output.exits[0]?.result, 'executed');
      return [{ label: 'replay', output }];
    },
  },
  {
    id: 'row-9-plus-1r-maintenance-in-block',
    run({ driver }) {
      const output = replayStrategyAV01(
        buildFixture(driver, {
          sample_id: '42-row-9-plus-1r-maintenance-in-block',
          quotes: [
            {
              event_time: '2026-01-10T08:35:00Z',
              bid: '100.04',
              ask: '100.05',
              reference_price: '100.05',
              source: 'fixture',
            },
            {
              event_time: '2026-01-10T09:00:00Z',
              bid: '100.45',
              ask: '100.46',
              reference_price: '100.45',
              source: 'fixture',
            },
          ],
          blocks: [
            {
              event_time: '2026-01-10T09:00:00Z',
              blocked: true,
              reason: 'cme_maintenance',
              expected_unlock: '2026-01-10T10:00:00Z',
            },
          ],
        }),
      );
      assert.equal(output.conclusion, 'PASS');
      assert.equal(output.exits.length, 1);
      assert.equal(output.exits[0]?.kind, 'plus_1R');
      assert.equal(output.exits[0]?.result, 'executed');
      const positions = dumpRowsForTable(output, 'positions');
      const protections = dumpRowsForTable(output, 'protections');
      assert.equal(positions.length, 1);
      assert.equal(protections.length, 1);
      assert.equal(protections[0]?.quantity, positions[0]?.quantity);
      return [{ label: 'replay', output }];
    },
  },
  {
    id: 'row-9b-existing-position-in-block',
    options: {
      tradingAccount: true,
      riskState: true,
      seed({ driver, repository, scope }) {
        const seededEntry = new SandboxExecutor(repository).execute({
          scope,
          intent_id: 'intent_sandbox_acct_issue_42_existingpos01',
          client_order_id: 'seeded-existing-pos-entry',
          instrument,
          request: {
            client_order_id: 'seeded-existing-pos-entry',
            instId: instrument.instId,
            side: 'buy',
            order_type: 'limit',
            limit_price: '100.05000000',
            quantity: '0.10000000',
            reference_price: '100.00000000',
            matched_at: '2026-01-10T08:00:00Z',
            liquidity: 'taker',
          },
        });
        assert.notEqual(seededEntry.position, null);
        new ProtectionManager(repository, createSqlProtectionEvidence(driver)).ensure({
          scope,
          position: seededEntry.position,
          kind: 'stop_loss',
          trigger_price: '99.73000000',
          now: '2026-01-10T08:00:00Z',
        });
      },
    },
    run({ driver }) {
      const output = replayStrategyAV01(
        buildFixture(driver, {
          sample_id: '42-row-9-existing-position-in-block',
          quotes: [
            {
              event_time: '2026-01-10T08:35:00Z',
              bid: '99.70',
              ask: '99.72',
              reference_price: '99.70',
              source: 'fixture',
            },
          ],
          blocks: [
            {
              event_time: '2026-01-10T08:35:00Z',
              blocked: true,
              reason: 'cme_maintenance',
              expected_unlock: '2026-01-10T09:00:00Z',
            },
          ],
        }),
      );
      assert.equal(output.conclusion, 'PASS');
      assert.equal(output.entry.order, null);
      assert.equal(output.exits.length, 1);
      assert.equal(output.exits[0]?.kind, 'stop_loss');
      assert.equal(output.exits[0]?.result, 'executed');
      return [{ label: 'replay', output }];
    },
  },
  {
    id: 'rule-5-24h-time-limit-expiry',
    run({ driver }) {
      const output = replayStrategyAV01(
        buildFixture(driver, {
          sample_id: '42-rule-5-24h-time-limit-expiry',
          candles: buildExpiryCandles(),
          quotes: [
            {
              event_time: '2026-01-10T08:35:00Z',
              bid: '100.04',
              ask: '100.05',
              reference_price: '100.05',
              source: '5m:2026-01-10T08:30:00Z:entry_quote',
            },
            {
              event_time: '2026-01-11T08:40:00Z',
              bid: '100.02',
              ask: '100.04',
              reference_price: '100.02',
              source: '5m:2026-01-11T08:35:00Z:expiry_quote',
            },
          ],
        }),
      );
      assert.equal(output.conclusion, 'PASS');
      assert.equal(output.state, 'completed');
      assert.equal(output.exits.length, 1);
      assert.equal(output.exits[0]?.kind, 'time_limit');
      assert.equal(output.exits[0]?.result, 'executed');
      assert.equal(output.exits[0]?.event_time, '2026-01-11T08:40:00Z');
      assert.equal(output.exits[0]?.order?.filled_quantity, output.entry.quantity);
      const positions = dumpRowsForTable(output, 'positions');
      assert.equal(positions.length, 1);
      assert.equal(positions[0]?.state, 'closed');
      assert.equal(positions[0]?.quantity, '0.00000000');
      return [{ label: 'replay', output }];
    },
  },
  {
    id: 'rule-5-plus-1r-breakeven-trailing-tighten',
    run({ driver }) {
      const output = replayStrategyAV01(
        buildFixture(driver, {
          sample_id: '42-rule-5-plus-1r-breakeven-trailing-tighten',
          candles: buildPlus1RTightenCandles(),
          quotes: [
            {
              event_time: '2026-01-10T08:35:00Z',
              bid: '100.04',
              ask: '100.05',
              reference_price: '100.05',
              source: '5m:2026-01-10T08:30:00Z:entry_quote',
            },
            {
              event_time: '2026-01-10T08:40:00Z',
              bid: '100.45',
              ask: '100.47',
              reference_price: '100.45',
              source: '5m:2026-01-10T08:35:00Z:plus_1r_quote',
            },
            {
              event_time: '2026-01-10T09:05:00Z',
              bid: '100.60',
              ask: '100.62',
              reference_price: '100.60',
              source: '5m:2026-01-10T09:00:00Z:trailing_quote',
            },
          ],
        }),
      );
      assert.equal(output.conclusion, 'PASS');
      assert.equal(output.state, 'completed');
      assert.equal(output.exits.length, 1);
      assert.equal(output.exits[0]?.kind, 'plus_1R');
      assert.equal(output.exits[0]?.result, 'executed');
      assert.equal(output.exits[0]?.order?.filled_quantity, '0.07400000');
      assert.equal(output.entry.quantity, '0.14900000');
      const positions = dumpRowsForTable(output, 'positions');
      const protections = dumpRowsForTable(output, 'protections');
      assert.equal(positions.length, 1);
      assert.equal(positions[0]?.quantity, '0.07500000');
      assert.equal(protections.length, 1);
      assert.equal(protections[0]?.quantity, positions[0]?.quantity);
      // 止损只收紧：初始 99.73 → 扣费保本 100.15 → 摆动低点派生价，且不放宽。
      const tightenedStop = Decimal.parse(protections[0]?.trigger_price ?? '0');
      assert.ok(tightenedStop.compare(Decimal.parse('99.73000000')) > 0);
      assert.ok(tightenedStop.compare(Decimal.parse('100.15000000')) >= 0);
      // 收紧后的止损仍在市场正确一侧（低于最近一次成交价 100.45）。
      assert.ok(tightenedStop.compare(Decimal.parse('100.45000000')) < 0);
      // 最后一次写入来自摆动低点收紧（09:05），保本收紧发生在 +1R 减仓当刻（08:40）。
      assert.equal(protections[0]?.updated_at, '2026-01-10T09:05:00Z');
      return [{ label: 'replay', output }];
    },
  },
  {
    id: 'derived-limit-outside-band',
    run({ driver }) {
      const output = replayStrategyAV01(
        buildFixture(driver, {
          sample_id: '42-buy-outside-limit-band',
          quotes: [
            {
              event_time: '2026-01-10T08:35:00Z',
              bid: '100.14',
              ask: '100.16',
              reference_price: '100.16',
              source: '5m:2026-01-10T08:30:00Z:ask_outside_band',
            },
          ],
        }),
      );
      assert.equal(output.conclusion, 'PASS');
      assert.equal(output.state, 'ended');
      assert.equal(output.rejection_reason, 'exchange_rejected');
      assert.equal(output.entry.order, null);
      assert.equal(output.entry.quantity, null);
      assert.equal(dumpRowsForTable(output, 'orders').length, 0);
      return [{ label: 'replay', output }];
    },
  },
  {
    id: 'derived-sell-outside-limit-band',
    run({ driver }) {
      const output = replayStrategyAV01(
        buildFixture(driver, {
          sample_id: '42-sell-outside-limit-band',
          direction: 'short',
          candles: buildShortPullbackCandles(),
          sizing: {
            product: 'swap',
            contract_value: '0.01',
            funding: {
              interval_hours: 8,
              last_settled_rate: '0.0001',
              next_predicted_rate: '0.0001',
            },
            taker_fee_rate: '0.0005',
            equity: '1000',
            total_risk_remaining: '15',
            sub_budget_remaining: '15',
            available_balance: '1000',
            leverage: 1,
          },
          quotes: [
            {
              event_time: '2026-01-10T08:35:00Z',
              bid: '99.85',
              ask: '99.87',
              reference_price: '99.85',
              source: '5m:2026-01-10T08:30:00Z:bid_outside_band',
            },
          ],
        }),
      );
      assert.equal(output.conclusion, 'PASS');
      assert.equal(output.state, 'ended');
      assert.equal(output.rejection_reason, 'exchange_rejected');
      assert.ok(output.signal !== null);
      assert.equal(output.entry.order, null);
      assert.equal(output.entry.quantity, null);
      assert.equal(dumpRowsForTable(output, 'orders').length, 0);
      return [{ label: 'replay', output }];
    },
  },
  {
    id: 'derived-zero-fill-no-retry',
    run({ driver }) {
      const baseCandles = buildFixedSmokeCandles();
      const extraCrossingBar = buildClosedCandle(
        FIXED_T0_MS + 7 * FIVE_MINUTES_MS,
        FIVE_MINUTES_MS,
        { open: '99.96', high: '100.12', low: '99.95', close: '100.09' },
      );
      const output = replayStrategyAV01(
        buildFixture(driver, {
          sample_id: '42-ioc-zero-fill-no-retry',
          candles: {
            ...baseCandles,
            '5m': [...baseCandles['5m'], extraCrossingBar],
          },
          quotes: [
            {
              event_time: '2026-01-10T08:35:00Z',
              bid: '100.09',
              ask: '100.10',
              reference_price: '100.10',
              slippage_rate: '0.002',
              source: '5m:2026-01-10T08:30:00Z:slippage_unmarketable',
            },
            {
              event_time: '2026-01-10T08:35:02Z',
              bid: '100.05',
              ask: '100.06',
              reference_price: '100.06',
              source: '5m:2026-01-10T08:30:00Z:post_submit_favorable_quote',
            },
            {
              event_time: '2026-01-10T08:40:00Z',
              bid: '100.08',
              ask: '100.09',
              reference_price: '100.09',
              source: '5m:2026-01-10T08:35:00Z:next_bar_quote',
            },
          ],
        }),
      );
      assert.equal(output.conclusion, 'PASS');
      assert.equal(output.state, 'ended');
      assert.equal(output.rejection_reason, null);
      assert.equal(output.entry.order?.filled_quantity, '0.00000000');
      assert.equal(output.entry.order?.fills.length, 0);
      assert.equal(output.entry.quantity, null);
      assert.equal(output.entry.average_price, null);
      assert.equal(dumpRowsForTable(output, 'orders').length, 1);
      assert.equal(dumpRowsForTable(output, 'fills').length, 0);
      assert.equal(dumpRowsForTable(output, 'positions').length, 0);
      return [{ label: 'replay', output }];
    },
  },
  {
    id: 'derived-stale-quote',
    run({ driver }) {
      const output = replayStrategyAV01(
        buildFixture(driver, {
          sample_id: '42-quote-age-over-2s',
          quotes: [
            {
              event_time: '2026-01-10T08:34:58Z',
              bid: '100.05',
              ask: '100.06',
              reference_price: '100.06',
              source: '5m:2026-01-10T08:30:00Z:stale_3s_quote',
            },
            {
              event_time: '2026-01-10T08:35:05Z',
              bid: '100.05',
              ask: '100.06',
              reference_price: '100.06',
              source: '5m:2026-01-10T08:30:00Z:late_fresh_quote',
            },
          ],
        }),
      );
      assert.equal(output.conclusion, 'PASS');
      assert.equal(output.state, 'ended');
      assert.equal(output.rejection_reason, 'stale_market_data');
      assert.equal(output.entry.order, null);
      assert.equal(output.entry.quantity, null);
      assert.equal(dumpRowsForTable(output, 'orders').length, 0);
      return [{ label: 'replay', output }];
    },
  },
  {
    id: 'same-bar-stop-vs-3r',
    run({ driver }) {
      const output = replayStrategyAV01(
        buildFixture(driver, {
          sample_id: '42-same-bar-stop-vs-3r',
          quotes: [
            {
              event_time: '2026-01-10T08:35:00Z',
              bid: '100.05',
              ask: '100.06',
              reference_price: '100.06',
              source: '5m:2026-01-10T08:30:00Z:entry_quote',
            },
            {
              event_time: '2026-01-10T08:40:00Z',
              bid: '99.70',
              ask: '99.72',
              reference_price: '99.70',
              source: '5m:2026-01-10T08:35:00Z:bar_low_quote',
            },
            {
              event_time: '2026-01-10T08:40:00Z',
              bid: '101.20',
              ask: '101.21',
              reference_price: '101.20',
              source: '5m:2026-01-10T08:35:00Z:bar_high_quote',
            },
          ],
        }),
      );
      assert.equal(output.conclusion, 'PASS');
      assert.equal(output.state, 'completed');
      assert.equal(output.same_bar_stop_first, true);
      assert.equal(output.exits.length, 1);
      assert.equal(output.exits[0]?.kind, 'stop_loss');
      assert.equal(output.exits[0]?.result, 'executed');
      const positions = dumpRowsForTable(output, 'positions');
      assert.equal(positions.length, 1);
      assert.equal(positions[0]?.state, 'closed');
      return [{ label: 'replay', output }];
    },
  },
  {
    id: 'same-time-close-valid',
    run({ driver }) {
      const output = replayStrategyAV01(
        buildFixture(driver, {
          sample_id: '42-same-time-close-valid',
          candles: buildSameTimeCloseCandles({ invalidateAtSimultaneousClose: false }),
          quotes: [
            {
              event_time: '2026-01-10T08:00:00Z',
              bid: '100.05',
              ask: '100.06',
              reference_price: '100.06',
              source: '5m:2026-01-10T07:55:00Z:simultaneous_close_quote',
            },
          ],
        }),
      );
      assert.equal(output.conclusion, 'PASS');
      assert.equal(output.signal?.t0, '2026-01-10T07:00:00Z');
      assert.equal(output.signal?.trigger_close_time, '2026-01-10T08:00:00Z');
      assert.equal(output.entry.order?.order_state, 'filled');
      assert.ok(output.rule_trace.indexOf('intake:1h:2026-01-10T08:00:00Z') > output.rule_trace.indexOf('intake:4h:2026-01-10T08:00:00Z'));
      assert.ok(output.rule_trace.indexOf('trigger:2026-01-10T08:00:00Z') > output.rule_trace.indexOf('priority:active_setup:2026-01-10T07:00:00Z'));
      return [{ label: 'replay', output }];
    },
  },
  {
    id: 'same-time-close-invalidated',
    run({ driver }) {
      const output = replayStrategyAV01(
        buildFixture(driver, {
          sample_id: '42-same-time-close-invalidated',
          candles: buildSameTimeCloseCandles({ invalidateAtSimultaneousClose: true }),
          quotes: [
            {
              event_time: '2026-01-10T08:00:00Z',
              bid: '99.40',
              ask: '99.41',
              reference_price: '99.41',
              source: '5m:2026-01-10T07:55:00Z:simultaneous_close_quote',
            },
          ],
        }),
      );
      assert.equal(output.conclusion, 'PASS');
      assert.equal(output.state, 'ended');
      assert.equal(output.signal, null);
      assert.equal(output.entry.order, null);
      assert.equal(dumpRowsForTable(output, 'orders').length, 0);
      assert.equal(
        output.rule_trace.includes('trigger:2026-01-10T08:00:00Z'),
        false,
      );
      return [{ label: 'replay', output }];
    },
  },
  {
    id: 'missing-all-quotes',
    run({ driver }) {
      const output = replayStrategyAV01(
        buildFixture(driver, {
          sample_id: '42-missing-all-quotes',
          quotes: [],
        }),
      );
      assert.equal(output.conclusion, 'NOT RUN');
      assert.equal(output.rejection_reason, null);
      assert.ok(output.not_run_reasons.length > 0);
      assert.equal(output.entry.order, null);
      assert.equal(output.entry.quantity, null);
      assert.equal(dumpRowsForTable(output, 'orders').length, 0);
      return [{ label: 'replay', output }];
    },
  },
];

function serialize(value) {
  return `${JSON.stringify(value, null, 2)}\n`;
}

function sha256(text) {
  return crypto.createHash('sha256').update(text, 'utf8').digest('hex');
}

function writeText(filePath, text) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, text, 'utf8');
}

function tablesFor(output) {
  return [...new Set(output.database_dump.map(entry => entry.table))];
}

function executeScenario(scenario) {
  const options = scenario.options ?? { tradingAccount: true, riskState: true };
  return withReplayDatabase(options, handle => scenario.run(handle));
}

function main() {
  fs.rmSync(replayRoot, { recursive: true, force: true });

  // `base_commit` 必须是**稳定的基线**而不是当前 HEAD：
  // 用 HEAD 会让「提交生成物之后再重新生成」得到不同的 base_commit，
  // 已提交的字节就无法复现。merge-base 才是真正的不变量。
  const baseCommit = execFileSync('git', ['merge-base', 'HEAD', 'origin/main'], {
    cwd: repoRoot,
    encoding: 'utf8',
  }).trim();
  const originMain = execFileSync('git', ['rev-parse', 'origin/main'], {
    cwd: repoRoot,
    encoding: 'utf8',
  }).trim();

  const manifest = {
    issue: 42,
    base_commit: baseCommit,
    origin_main: originMain,
    node: process.version,
    scenario_count: scenarios.length,
    all_byte_identical: true,
    scenarios: [],
  };
  const checkLines = [
    'Issue #42 deterministic replay evidence',
    `base_commit: ${baseCommit}`,
    `origin_main: ${originMain}`,
    `node: ${process.version}`,
    `scenarios: ${scenarios.length}`,
    'all_byte_identical: true',
    '',
    'scenario | stage | conclusion | state | rejection_reason | tables',
  ];

  for (const scenario of scenarios) {
    const firstRun = executeScenario(scenario);
    const secondRun = executeScenario(scenario);
    assert.equal(firstRun.length, secondRun.length, `${scenario.id} stage count differs`);

    const scenarioEntry = {
      id: scenario.id,
      sample_ids: firstRun.map(stage => stage.output.sample_id),
      stages: [],
    };

    for (let index = 0; index < firstRun.length; index += 1) {
      const firstStage = firstRun[index];
      const secondStage = secondRun[index];
      assert.ok(firstStage !== undefined && secondStage !== undefined);
      assert.equal(firstStage.label, secondStage.label);

      const replayText = serialize(firstStage.output);
      const secondReplayText = serialize(secondStage.output);
      const dumpText = serialize(firstStage.output.database_dump);
      const secondDumpText = serialize(secondStage.output.database_dump);
      assert.equal(
        replayText,
        secondReplayText,
        `${scenario.id}/${firstStage.label} replay JSON differs across runs`,
      );
      assert.equal(
        dumpText,
        secondDumpText,
        `${scenario.id}/${firstStage.label} database_dump differs across runs`,
      );

      const replayName =
        firstStage.label === 'replay' ? 'replay.json' : `${firstStage.label}-replay.json`;
      const dumpName =
        firstStage.label === 'replay'
          ? 'database_dump.json'
          : `${firstStage.label}-database_dump.json`;
      const firstReplayPath = path.join(replayRoot, scenario.id, 'run-1', replayName);
      const secondReplayPath = path.join(replayRoot, scenario.id, 'run-2', replayName);
      const firstDumpPath = path.join(replayRoot, scenario.id, 'run-1', dumpName);
      const secondDumpPath = path.join(replayRoot, scenario.id, 'run-2', dumpName);
      writeText(firstReplayPath, replayText);
      writeText(secondReplayPath, secondReplayText);
      writeText(firstDumpPath, dumpText);
      writeText(secondDumpPath, secondDumpText);

      const replayHash = sha256(replayText);
      const dumpHash = sha256(dumpText);
      assert.equal(replayHash, sha256(secondReplayText));
      assert.equal(dumpHash, sha256(secondDumpText));

      const tables = tablesFor(firstStage.output);
      scenarioEntry.stages.push({
        label: firstStage.label,
        conclusion: firstStage.output.conclusion,
        state: firstStage.output.state,
        rejection_reason: firstStage.output.rejection_reason,
        tables,
        byte_identical: true,
        replay: {
          run_1: path.relative(repoRoot, firstReplayPath),
          run_2: path.relative(repoRoot, secondReplayPath),
          sha256: replayHash,
        },
        database_dump: {
          run_1: path.relative(repoRoot, firstDumpPath),
          run_2: path.relative(repoRoot, secondDumpPath),
          sha256: dumpHash,
        },
      });

      checkLines.push(
        `${scenario.id} | ${firstStage.label} | ${firstStage.output.conclusion} | ${firstStage.output.state} | ${firstStage.output.rejection_reason ?? ''} | ${tables.join(',')}`,
      );
    }

    manifest.scenarios.push(scenarioEntry);
  }

  writeText(
    path.join(outputRoot, 'replay-manifest.json'),
    serialize(manifest),
  );
  writeText(
    path.join(outputRoot, 'replay-check.txt'),
    `${checkLines.join('\n')}\n`,
  );
}

main();
