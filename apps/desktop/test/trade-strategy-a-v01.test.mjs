import assert from 'node:assert/strict';
import test from 'node:test';

import {
  Decimal,
  ProtectionManager,
  SandboxExecutor,
  TradeRepository,
  buildBuyLimitPrice,
  buildSellLimitPrice,
  ceilToGrid,
  computeRTrade,
  createSqlProtectionEvidence,
  feeBreakevenPrice,
  floorToGrid,
  makeScope,
  netGainPerUnit,
  quoteForTargetNet,
  recoverAfterRestart,
  replayStrategyAV01,
} from '../dist/trade/index.js';
import {
  DEFAULT_REPLAY_INSTRUMENT,
  DEFAULT_REPLAY_SCOPE,
  buildExpiryCandles,
  buildLooseSwingCandles,
  buildPlus1RTightenCandles,
  cleanupReplayDatabases,
  withReplayDatabase,
} from './replay-helpers.mjs';

const instrument = DEFAULT_REPLAY_INSTRUMENT;

const FIVE_MINUTES_MS = 5 * 60_000;
const ONE_HOUR_MS = 60 * 60_000;
const FOUR_HOURS_MS = 4 * 60 * 60_000;
const FIXED_T0_MS = Date.UTC(2026, 0, 10, 8, 0, 0);

test.after(() => {
  cleanupReplayDatabases();
});

function database() {
  return {
    all() {
      return [];
    },
    get() {
      return undefined;
    },
    run() {
      return { changes: 0 };
    },
  };
}

function fixture() {
  return {
    sample_id: '42-observable-window',
    scope: makeScope('sandbox', 'acct_issue_42'),
    instrument,
    candles: { '5m': [], '1h': [], '4h': [] },
    quotes: [],
    direction: 'long',
    sizing: {
      product: 'spot',
      taker_fee_rate: '0.0005',
      equity: '1000',
      total_risk_remaining: '15',
      sub_budget_remaining: '15',
      available_balance: '1000',
      leverage: 1,
    },
    database: database(),
  };
}

function isoUtc(epochMs) {
  return new Date(epochMs).toISOString().replace('.000Z', 'Z');
}

function buildClosedCandle(openMs, stepMs, values) {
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

function buildFixedSmokeCandles() {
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

function buildFixedSmokeReplayFixture(sqliteDriver) {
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
    sizing: {
      product: 'spot',
      taker_fee_rate: '0.0005',
      equity: '1000',
      total_risk_remaining: '15',
      sub_budget_remaining: '15',
      available_balance: '1000',
      leverage: 1,
    },
    database: sqliteDriver,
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

function dumpRowsForTable(output, tableName) {
  return output.database_dump
    .filter(entry => entry.table === tableName)
    .map(entry => entry.row);
}

test('same fixture replay is byte-identical and preserves observable-only state', () => {
  const first = replayStrategyAV01(fixture());
  const second = replayStrategyAV01(fixture());

  assert.equal(first.conclusion, 'NOT RUN');
  assert.equal(first.rejection_reason, 'observable_only');
  assert.deepEqual(first, second);
  assert.equal(JSON.stringify(first), JSON.stringify(second));
  assert.equal(first.entry.quantity, null);
});

test('smoke test: fixed-sample SQLite replay produces byte-identical JSON and database_dump', () => {
  const runOnce = () =>
    withReplayDatabase({ tradingAccount: true, riskState: true }, ({ driver, filePath }) => ({
      filePath,
      output: replayStrategyAV01(buildFixedSmokeReplayFixture(driver)),
    }));

  const firstRun = runOnce();
  const secondRun = runOnce();

  assert.notEqual(firstRun.filePath, secondRun.filePath);
  assert.equal(firstRun.output.conclusion, 'PASS');
  assert.ok(firstRun.output.signal !== null);
  assert.ok(firstRun.output.entry.quantity !== null);

  const dumpedTables = new Set(firstRun.output.database_dump.map(entry => entry.table));
  assert.deepEqual(
    [...dumpedTables],
    ['orders', 'fills', 'positions', 'protections', 'exit_plans', 'ledger_entries', 'risk_state'],
  );

  assert.deepEqual(firstRun.output, secondRun.output);
  assert.equal(JSON.stringify(firstRun.output), JSON.stringify(secondRun.output));
  assert.equal(
    JSON.stringify(firstRun.output.database_dump),
    JSON.stringify(secondRun.output.database_dump),
  );
});

test('row 5a: P_plan=100 / S=98.99 yields risk_stop_too_wide and rejection result has no quantity field', () => {
  withReplayDatabase({ tradingAccount: true, riskState: true }, ({ driver }) => {
    const baseFixture = buildFixedSmokeReplayFixture(driver);
    const output = replayStrategyAV01({
      ...baseFixture,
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
    });

    assert.notEqual(output.signal, null);
    const planPrice = buildBuyLimitPrice(
      Decimal.parse(output.signal.close),
      Decimal.parse(instrument.tick_size),
    );
    assert.equal(planPrice.toString(), '100.00000000');
    assert.equal(output.signal.stop_price, '98.99000000');
    assert.equal(output.conclusion, 'PASS');
    assert.equal(output.state, 'ended');
    assert.equal(output.rejection_reason, 'risk_stop_too_wide');
    assert.notEqual(output.entry.sizing, null);
    assert.equal(output.entry.sizing.ok, false);
    assert.equal(output.entry.sizing.reason_code, 'risk_stop_too_wide');
    assert.equal(Object.hasOwn(output.entry.sizing, 'quantity'), false);
    assert.equal('quantity' in output.entry.sizing, false);
    assert.equal(Object.hasOwn(output, 'quantity'), false);
    assert.equal(output.entry.order, null);
    assert.equal(output.entry.quantity, null);
    assert.equal(dumpRowsForTable(output, 'orders').length, 0);
    assert.equal(dumpRowsForTable(output, 'fills').length, 0);
    assert.equal(dumpRowsForTable(output, 'positions').length, 0);
  });
});

test('row 6: IOC partial fill + restart with uncovered stop protection yields protection_unconfirmed and adds no entry or risk intent', () => {
  withReplayDatabase({ tradingAccount: true, riskState: true }, ({ driver, scope }) => {
    const baseFixture = buildFixedSmokeReplayFixture(driver);
    const initialRun = replayStrategyAV01({
      ...baseFixture,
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
    });

    assert.notEqual(initialRun.entry.order, null);
    assert.equal(initialRun.entry.order.order_state, 'partially_filled');
    assert.equal(initialRun.entry.order.filled_quantity, '0.10000000');
    assert.equal(initialRun.entry.order.remaining_quantity, '0.04900000');
    assert.equal(dumpRowsForTable(initialRun, 'protections').length, 0);

    const intentsBeforeRestart = driver.all(
      'SELECT client_intent_id, state FROM order_intents WHERE mode = ? AND account_id = ? ORDER BY rowid ASC',
      [scope.mode, scope.account_id],
    );
    assert.equal(intentsBeforeRestart.length, 1);

    const postRestartRun = replayStrategyAV01({
      ...baseFixture,
      sample_id: '42-row-6-post-restart',
    });

    assert.equal(postRestartRun.conclusion, 'PASS');
    assert.equal(postRestartRun.state, 'ended');
    assert.equal(postRestartRun.rejection_reason, 'protection_unconfirmed');
    assert.equal(postRestartRun.entry.order, null);
    assert.equal(postRestartRun.entry.quantity, null);
    assert.notEqual(postRestartRun.entry.protection, null);
    assert.equal(postRestartRun.entry.protection.reason_code, 'protection_unconfirmed');
    assert.equal(postRestartRun.entry.protection.uncovered_quantity, '0.10000000');
    assert.equal(Number(postRestartRun.entry.protection.uncovered_quantity), 0.1);
    assert.notEqual(postRestartRun.entry.gate, null);
    assert.equal(postRestartRun.entry.gate.allowed, false);
    assert.equal(postRestartRun.entry.gate.reason_code, 'protection_unconfirmed');
    assert.equal(Number(postRestartRun.entry.gate.uncovered_quantity), 0.1);

    assert.equal(dumpRowsForTable(postRestartRun, 'orders').length, 1);
    assert.equal(dumpRowsForTable(postRestartRun, 'fills').length, 1);
    assert.equal(dumpRowsForTable(postRestartRun, 'positions').length, 1);

    const intentsAfterRestart = driver.all(
      'SELECT client_intent_id, state FROM order_intents WHERE mode = ? AND account_id = ? ORDER BY rowid ASC',
      [scope.mode, scope.account_id],
    );
    assert.deepEqual(intentsAfterRestart, intentsBeforeRestart);
  });
});

test('row 5b/9 compliance: injected block prevents new entry, represents cancel of open entry intent, allows exits/protection maintenance, and does not retry after unlock', async t => {
  await t.test('row 5b: injected block blocks new entry, cancels open entry intent in output, and does not retry after unlock', () => {
    withReplayDatabase(
      {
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
      ({ driver, scope }) => {
        const baseCandles = buildFixedSmokeCandles();
        const postUnlockBar = buildClosedCandle(
          FIXED_T0_MS + 7 * FIVE_MINUTES_MS,
          FIVE_MINUTES_MS,
          { open: '99.98', high: '100.12', low: '99.95', close: '100.10' },
        );
        const output = replayStrategyAV01({
          ...buildFixedSmokeReplayFixture(driver),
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
        });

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
        const cancelRepresentedInOutput =
          openOrderInDump?.state === 'canceled' ||
          output.rule_trace.some(traceItem => traceItem.includes('cancel'));
        assert.equal(cancelRepresentedInOutput, true);

        const persistedIntent = driver.get(
          'SELECT state FROM order_intents WHERE mode = ? AND account_id = ? AND client_intent_id = ?',
          [scope.mode, scope.account_id, 'intent_sandbox_acct_issue_42_openentry01'],
        );
        assert.equal(persistedIntent?.state, 'canceled');
      },
    );
  });

  await t.test('row 9a: post-entry stop exit and +1R protection maintenance remain allowed during injected block', () => {
    withReplayDatabase({ tradingAccount: true, riskState: true }, ({ driver }) => {
      const stopExitDuringBlock = replayStrategyAV01({
        ...buildFixedSmokeReplayFixture(driver),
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
      });

      assert.equal(stopExitDuringBlock.conclusion, 'PASS');
      assert.equal(stopExitDuringBlock.exits.length, 1);
      assert.equal(stopExitDuringBlock.exits[0].kind, 'stop_loss');
      assert.equal(stopExitDuringBlock.exits[0].result, 'executed');
    });

    withReplayDatabase({ tradingAccount: true, riskState: true }, ({ driver, scope }) => {
      const partialExitDuringBlock = replayStrategyAV01({
        ...buildFixedSmokeReplayFixture(driver),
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
            bid: '100.70',
            ask: '100.71',
            reference_price: '100.70',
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
      });

      assert.equal(partialExitDuringBlock.conclusion, 'PASS');
      assert.equal(partialExitDuringBlock.exits.length, 1);
      assert.equal(partialExitDuringBlock.exits[0].kind, 'plus_1R');
      assert.equal(partialExitDuringBlock.exits[0].result, 'executed');

      const positions = dumpRowsForTable(partialExitDuringBlock, 'positions');
      const protections = dumpRowsForTable(partialExitDuringBlock, 'protections');
      assert.equal(positions.length, 1);
      assert.equal(protections.length, 1);
      assert.equal(protections[0].quantity, positions[0].quantity);

      const recoveryReport = recoverAfterRestart(driver, scope);
      assert.equal(recoveryReport.unknown_state, false);
    });
  });

  await t.test('row 9b: pre-existing open position executes risk exit during injected block', () => {
    withReplayDatabase(
      {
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
            audit: { actor: 'strategy_a', request_id: 'test:trade-strategy-a-v01:01' },
          });
        },
      },
      ({ driver }) => {
        const existingPositionOutput = replayStrategyAV01({
          ...buildFixedSmokeReplayFixture(driver),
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
        });

        assert.equal(existingPositionOutput.entry.order, null);
        assert.equal(existingPositionOutput.exits.length, 1);
        assert.equal(existingPositionOutput.exits[0].kind, 'stop_loss');
        assert.equal(existingPositionOutput.exits[0].result, 'executed');
      },
    );
  });
});

test('missing tradable-direction quote yields NOT RUN and no close-price fallback', () => {
  withReplayDatabase({ tradingAccount: true, riskState: true }, ({ driver }) => {
    const noQuotesOutput = replayStrategyAV01({
      ...buildFixedSmokeReplayFixture(driver),
      sample_id: '42-missing-all-quotes',
      quotes: [],
    });

    assert.equal(noQuotesOutput.conclusion, 'NOT RUN');
    assert.equal(noQuotesOutput.rejection_reason, null);
    assert.ok(noQuotesOutput.not_run_reasons.length > 0);
    assert.equal(noQuotesOutput.entry.order, null);
    assert.equal(noQuotesOutput.entry.quantity, null);
    assert.equal(noQuotesOutput.entry.average_price, null);
    assert.equal(dumpRowsForTable(noQuotesOutput, 'orders').length, 0);
    assert.equal(dumpRowsForTable(noQuotesOutput, 'fills').length, 0);
    assert.equal(dumpRowsForTable(noQuotesOutput, 'positions').length, 0);
  });

  withReplayDatabase({ tradingAccount: true, riskState: true }, ({ driver }) => {
    const missingAskOutput = replayStrategyAV01({
      ...buildFixedSmokeReplayFixture(driver),
      sample_id: '42-missing-ask-quote',
      quotes: [
        {
          event_time: '2026-01-10T08:35:00Z',
          bid: '100.04',
          reference_price: '100.05',
          source: 'fixture',
        },
      ],
    });

    assert.equal(missingAskOutput.entry.order, null);
    assert.equal(missingAskOutput.entry.quantity, null);
    assert.equal(missingAskOutput.entry.average_price, null);
    assert.equal(dumpRowsForTable(missingAskOutput, 'orders').length, 0);
    assert.equal(dumpRowsForTable(missingAskOutput, 'fills').length, 0);
    assert.equal(dumpRowsForTable(missingAskOutput, 'positions').length, 0);
    assert.equal(missingAskOutput.conclusion, 'NOT RUN');
    assert.equal(missingAskOutput.rejection_reason, null);
    assert.ok(missingAskOutput.not_run_reasons.length > 0);
  });
});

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

function buildShortPullbackCandles() {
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

function buildSameTimeCloseCandles({ invalidateAtSimultaneousClose }) {
  const t0Ms = FIXED_T0_MS - ONE_HOUR_MS; // 2026-01-10T07:00:00Z; simultaneous 4h/1h/5m close at 08:00:00Z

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

test('row 1: 12th 5m valid crossing produces an entry opportunity; only 13th crossing expires with setup_expired and no entry', () => {
  const runTwelfth = () =>
    withReplayDatabase({ tradingAccount: true, riskState: true }, ({ driver }) =>
      replayStrategyAV01({
        ...buildFixedSmokeReplayFixture(driver),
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

  const twelfthFirst = runTwelfth();
  const twelfthSecond = runTwelfth();

  assert.equal(twelfthFirst.conclusion, 'PASS');
  assert.notEqual(twelfthFirst.signal, null);
  assert.equal(twelfthFirst.signal.trigger_index, 12);
  assert.equal(twelfthFirst.signal.trigger_close_time, '2026-01-10T09:05:00Z');
  assert.equal(twelfthFirst.rejection_reason, null);
  assert.notEqual(twelfthFirst.entry.order, null);
  assert.equal(twelfthFirst.entry.order.order_state, 'filled');
  assert.equal(twelfthFirst.entry.average_price, '100.06000000');
  assert.notEqual(twelfthFirst.entry.average_price, Decimal.parse(twelfthFirst.signal.close).toString());
  assert.equal(dumpRowsForTable(twelfthFirst, 'orders').length, 1);
  assert.equal(dumpRowsForTable(twelfthFirst, 'fills').length, 1);
  assert.equal(dumpRowsForTable(twelfthFirst, 'positions').length, 1);
  assert.equal(JSON.stringify(twelfthFirst), JSON.stringify(twelfthSecond));
  assert.equal(
    JSON.stringify(twelfthFirst.database_dump),
    JSON.stringify(twelfthSecond.database_dump),
  );

  withReplayDatabase({ tradingAccount: true, riskState: true }, ({ driver }) => {
    const thirteenth = replayStrategyAV01({
      ...buildFixedSmokeReplayFixture(driver),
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
    });

    assert.equal(thirteenth.conclusion, 'PASS');
    assert.equal(thirteenth.state, 'ended');
    assert.equal(thirteenth.signal, null);
    assert.equal(thirteenth.rejection_reason, 'setup_expired');
    assert.equal(thirteenth.entry.order, null);
    assert.equal(thirteenth.entry.quantity, null);
    assert.equal(dumpRowsForTable(thirteenth, 'orders').length, 0);
    assert.equal(dumpRowsForTable(thirteenth, 'fills').length, 0);
    assert.equal(dumpRowsForTable(thirteenth, 'positions').length, 0);
  });
});

test('row 2: swing confirmed on right-side second bar at trigger moment is not used and confirmation time is not backfilled', () => {
  withReplayDatabase({ tradingAccount: true, riskState: true }, ({ driver }) => {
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

    const noTriggerOutput = replayStrategyAV01({
      ...buildFixedSmokeReplayFixture(driver),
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
    });

    assert.equal(noTriggerOutput.conclusion, 'PASS');
    assert.equal(noTriggerOutput.signal, null);
    assert.equal(noTriggerOutput.rejection_reason, null);
    assert.equal(noTriggerOutput.entry.order, null);
    assert.equal(noTriggerOutput.entry.quantity, null);
    assert.equal(dumpRowsForTable(noTriggerOutput, 'orders').length, 0);
  });

  withReplayDatabase({ tradingAccount: true, riskState: true }, ({ driver }) => {
    const postConfirmationTrigger = replayStrategyAV01({
      ...buildFixedSmokeReplayFixture(driver),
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
    });

    assert.equal(postConfirmationTrigger.conclusion, 'PASS');
    assert.notEqual(postConfirmationTrigger.signal, null);
    assert.notEqual(postConfirmationTrigger.signal.trigger_close_time, '2026-01-10T08:20:00Z');
    assert.notEqual(postConfirmationTrigger.signal.trigger_close_time, '2026-01-10T08:30:00Z');
    assert.equal(postConfirmationTrigger.signal.trigger_open_time, '2026-01-10T08:30:00Z');
    assert.equal(postConfirmationTrigger.signal.trigger_close_time, '2026-01-10T08:35:00Z');
    assert.equal(postConfirmationTrigger.signal.trigger_index, 6);
    assert.notEqual(postConfirmationTrigger.entry.order, null);
    assert.equal(postConfirmationTrigger.entry.order.matched_at, '2026-01-10T08:35:01.000Z');
  });
});

test('derived §3.1.1: quote outside buy/sell limit band or quote age >2s submits no IOC; zero fill is not retried', () => {
  withReplayDatabase({ tradingAccount: true, riskState: true }, ({ driver }) => {
    const buyOutsideBand = replayStrategyAV01({
      ...buildFixedSmokeReplayFixture(driver),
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
    });

    assert.notEqual(buyOutsideBand.signal, null);
    const buyLimit = buildBuyLimitPrice(
      Decimal.parse(buyOutsideBand.signal.close),
      Decimal.parse(instrument.tick_size),
    );
    assert.equal(buyLimit.toString(), '100.15000000');
    assert.equal(buyOutsideBand.conclusion, 'PASS');
    assert.equal(buyOutsideBand.state, 'ended');
    assert.equal(buyOutsideBand.rejection_reason, 'exchange_rejected');
    assert.equal(buyOutsideBand.entry.order, null);
    assert.equal(buyOutsideBand.entry.quantity, null);
    assert.equal(dumpRowsForTable(buyOutsideBand, 'orders').length, 0);
  });

  withReplayDatabase({ tradingAccount: true, riskState: true }, ({ driver }) => {
    const sellOutsideBand = replayStrategyAV01({
      ...buildFixedSmokeReplayFixture(driver),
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
    });

    assert.notEqual(sellOutsideBand.signal, null);
    const sellLimit = buildSellLimitPrice(
      Decimal.parse(sellOutsideBand.signal.close),
      Decimal.parse(instrument.tick_size),
    );
    assert.equal(sellLimit.toString(), '99.86000000');
    assert.equal(sellOutsideBand.conclusion, 'PASS');
    assert.equal(sellOutsideBand.state, 'ended');
    assert.equal(sellOutsideBand.rejection_reason, 'exchange_rejected');
    assert.equal(sellOutsideBand.entry.order, null);
    assert.equal(sellOutsideBand.entry.quantity, null);
    assert.equal(dumpRowsForTable(sellOutsideBand, 'orders').length, 0);
  });

  withReplayDatabase({ tradingAccount: true, riskState: true }, ({ driver }) => {
    const staleQuoteOutput = replayStrategyAV01({
      ...buildFixedSmokeReplayFixture(driver),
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
    });

    assert.equal(staleQuoteOutput.conclusion, 'PASS');
    assert.equal(staleQuoteOutput.state, 'ended');
    assert.equal(staleQuoteOutput.rejection_reason, 'stale_market_data');
    assert.equal(staleQuoteOutput.entry.order, null);
    assert.equal(staleQuoteOutput.entry.quantity, null);
    assert.equal(dumpRowsForTable(staleQuoteOutput, 'orders').length, 0);
  });

  withReplayDatabase({ tradingAccount: true, riskState: true }, ({ driver }) => {
    const baseCandles = buildFixedSmokeCandles();
    const extraCrossingBar = buildClosedCandle(
      FIXED_T0_MS + 7 * FIVE_MINUTES_MS,
      FIVE_MINUTES_MS,
      { open: '99.96', high: '100.12', low: '99.95', close: '100.09' },
    );
    const zeroFillOutput = replayStrategyAV01({
      ...buildFixedSmokeReplayFixture(driver),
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
    });

    assert.equal(zeroFillOutput.conclusion, 'PASS');
    assert.equal(zeroFillOutput.state, 'ended');
    assert.equal(zeroFillOutput.rejection_reason, null);
    assert.notEqual(zeroFillOutput.entry.order, null);
    assert.equal(zeroFillOutput.entry.order.filled_quantity, '0.00000000');
    assert.equal(zeroFillOutput.entry.order.fills.length, 0);
    assert.equal(zeroFillOutput.entry.quantity, null);
    assert.equal(zeroFillOutput.entry.average_price, null);
    assert.equal(dumpRowsForTable(zeroFillOutput, 'orders').length, 1);
    assert.equal(dumpRowsForTable(zeroFillOutput, 'fills').length, 0);
    assert.equal(dumpRowsForTable(zeroFillOutput, 'positions').length, 0);
  });
});

test('derived §3.1.1: same-time 1h/4h/5m close yields unique conclusion following intake -> invalidation -> priority -> trigger', () => {
  const invalidatingCandles = buildSameTimeCloseCandles({
    invalidateAtSimultaneousClose: true,
  });
  const runInvalidated = reversed =>
    withReplayDatabase({ tradingAccount: true, riskState: true }, ({ driver }) =>
      replayStrategyAV01({
        ...buildFixedSmokeReplayFixture(driver),
        sample_id: '42-same-time-close-invalidated',
        candles: reversed
          ? {
              '5m': [...invalidatingCandles['5m']].reverse(),
              '1h': [...invalidatingCandles['1h']].reverse(),
              '4h': [...invalidatingCandles['4h']].reverse(),
            }
          : invalidatingCandles,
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

  const invalidatedOrdered = runInvalidated(false);
  const invalidatedReversed = runInvalidated(true);

  assert.equal(invalidatedOrdered.conclusion, 'PASS');
  assert.equal(invalidatedOrdered.state, 'ended');
  assert.equal(invalidatedOrdered.signal, null);
  assert.equal(invalidatedOrdered.entry.order, null);
  assert.equal(dumpRowsForTable(invalidatedOrdered, 'orders').length, 0);
  const intake4hInvalidIdx = invalidatedOrdered.rule_trace.indexOf('intake:4h:2026-01-10T08:00:00Z');
  const intake1hInvalidIdx = invalidatedOrdered.rule_trace.indexOf('intake:1h:2026-01-10T08:00:00Z');
  const invalidationIdx = invalidatedOrdered.rule_trace.findIndex(item =>
    item.startsWith('invalidation:') && item.endsWith(':2026-01-10T08:00:00Z'),
  );
  assert.ok(intake4hInvalidIdx >= 0);
  assert.ok(intake1hInvalidIdx > intake4hInvalidIdx);
  assert.ok(invalidationIdx > intake1hInvalidIdx);
  assert.equal(
    invalidatedOrdered.rule_trace.includes('trigger:2026-01-10T08:00:00Z'),
    false,
  );
  assert.equal(JSON.stringify(invalidatedOrdered), JSON.stringify(invalidatedReversed));

  const validSameTimeCandles = buildSameTimeCloseCandles({
    invalidateAtSimultaneousClose: false,
  });
  const runValid = reversed =>
    withReplayDatabase({ tradingAccount: true, riskState: true }, ({ driver }) =>
      replayStrategyAV01({
        ...buildFixedSmokeReplayFixture(driver),
        sample_id: '42-same-time-close-valid',
        candles: reversed
          ? {
              '5m': [...validSameTimeCandles['5m']].reverse(),
              '1h': [...validSameTimeCandles['1h']].reverse(),
              '4h': [...validSameTimeCandles['4h']].reverse(),
            }
          : validSameTimeCandles,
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

  const validOrdered = runValid(false);
  const validReversed = runValid(true);

  assert.equal(validOrdered.conclusion, 'PASS');
  assert.notEqual(validOrdered.signal, null);
  assert.equal(validOrdered.signal.t0, '2026-01-10T07:00:00Z');
  assert.equal(validOrdered.signal.trigger_close_time, '2026-01-10T08:00:00Z');
  assert.notEqual(validOrdered.entry.order, null);
  assert.equal(validOrdered.entry.order.order_state, 'filled');
  const intake4hIdx = validOrdered.rule_trace.indexOf('intake:4h:2026-01-10T08:00:00Z');
  const intake1hIdx = validOrdered.rule_trace.indexOf('intake:1h:2026-01-10T08:00:00Z');
  const invalidationPassIdx = validOrdered.rule_trace.indexOf(
    'invalidation:pass:2026-01-10T08:00:00Z',
  );
  const priorityIdx = validOrdered.rule_trace.indexOf(
    'priority:active_setup:2026-01-10T07:00:00Z',
  );
  const triggerIdx = validOrdered.rule_trace.indexOf('trigger:2026-01-10T08:00:00Z');
  assert.ok(intake4hIdx >= 0);
  assert.ok(intake1hIdx > intake4hIdx);
  assert.ok(invalidationPassIdx > intake1hIdx);
  assert.ok(priorityIdx > invalidationPassIdx);
  assert.ok(triggerIdx > priorityIdx);
  assert.equal(JSON.stringify(validOrdered), JSON.stringify(validReversed));
  assert.equal(
    JSON.stringify(validOrdered.database_dump),
    JSON.stringify(validReversed.database_dump),
  );

  withReplayDatabase(
    {
      tradingAccount: true,
      riskState: true,
      seed({ driver, repository, scope }) {
        const seeded = new SandboxExecutor(repository).execute({
          scope,
          intent_id: 'intent_sandbox_acct_issue_42_sametimepos',
          client_order_id: 'seeded-sametime-pos-entry',
          instrument,
          request: {
            client_order_id: 'seeded-sametime-pos-entry',
            instId: instrument.instId,
            side: 'buy',
            order_type: 'limit',
            limit_price: '99.95000000',
            quantity: '0.10000000',
            reference_price: '99.94000000',
            matched_at: '2026-01-10T07:00:00Z',
            liquidity: 'taker',
          },
        });
        new ProtectionManager(repository, createSqlProtectionEvidence(driver)).ensure({
          scope,
          position: seeded.position,
          kind: 'stop_loss',
          trigger_price: '99.50000000',
          now: '2026-01-10T07:00:00Z',
          audit: { actor: 'strategy_a', request_id: 'test:trade-strategy-a-v01:02' },
        });
      },
    },
    ({ driver }) => {
      const occupiedOutput = replayStrategyAV01({
        ...buildFixedSmokeReplayFixture(driver),
        sample_id: '42-same-time-close-occupied-priority',
        candles: validSameTimeCandles,
        quotes: [
          {
            event_time: '2026-01-10T08:00:00Z',
            bid: '100.05',
            ask: '100.06',
            reference_price: '100.06',
            source: '5m:2026-01-10T07:55:00Z:simultaneous_close_quote',
          },
        ],
      });

      assert.equal(occupiedOutput.conclusion, 'PASS');
      assert.equal(occupiedOutput.rejection_reason, 'duplicate_intent');
      assert.equal(occupiedOutput.entry.order, null);
      assert.equal(dumpRowsForTable(occupiedOutput, 'orders').length, 1);
      assert.equal(
        occupiedOutput.rule_trace.some(item => item.startsWith('priority:existing_position:')),
        true,
      );
    },
  );
});

test('same-bar stop and +3R conflict is marked same_bar_stop_first and stop wins', () => {
  const stopQuote = {
    event_time: '2026-01-10T08:40:00Z',
    bid: '99.70',
    ask: '99.72',
    reference_price: '99.70',
    source: '5m:2026-01-10T08:35:00Z:bar_low_quote',
  };
  const plusThreeRQuote = {
    event_time: '2026-01-10T08:40:00Z',
    bid: '101.80',
    ask: '101.81',
    reference_price: '101.80',
    source: '5m:2026-01-10T08:35:00Z:bar_high_quote',
  };
  const entryQuote = {
    event_time: '2026-01-10T08:35:00Z',
    bid: '100.05',
    ask: '100.06',
    reference_price: '100.06',
    source: '5m:2026-01-10T08:30:00Z:entry_quote',
  };

  const runWithExitQuotes = exitQuotes =>
    withReplayDatabase({ tradingAccount: true, riskState: true }, ({ driver }) =>
      replayStrategyAV01({
        ...buildFixedSmokeReplayFixture(driver),
        sample_id: '42-same-bar-stop-vs-3r',
        quotes: [entryQuote, ...exitQuotes],
      }),
    );

  const targetFirstOrder = runWithExitQuotes([plusThreeRQuote, stopQuote]);
  const stopFirstOrder = runWithExitQuotes([stopQuote, plusThreeRQuote]);

  assert.equal(targetFirstOrder.conclusion, 'PASS');
  assert.equal(targetFirstOrder.state, 'completed');
  assert.equal(targetFirstOrder.same_bar_stop_first, true);
  assert.equal(targetFirstOrder.exits.length, 1);
  assert.equal(targetFirstOrder.exits[0].kind, 'stop_loss');
  assert.equal(targetFirstOrder.exits[0].result, 'executed');
  assert.equal(targetFirstOrder.exits[0].order.average_price, '99.70000000');
  const positions = dumpRowsForTable(targetFirstOrder, 'positions');
  assert.equal(positions.length, 1);
  assert.equal(positions[0].state, 'closed');
  assert.equal(positions[0].quantity, '0.00000000');
  assert.equal(JSON.stringify(targetFirstOrder), JSON.stringify(stopFirstOrder));
  assert.equal(
    JSON.stringify(targetFirstOrder.database_dump),
    JSON.stringify(stopFirstOrder.database_dump),
  );
});

test('row 8: first-target quantity below minimum closes full remaining position; direct +3R quote closes all without prior partial', () => {
  withReplayDatabase({ tradingAccount: true, riskState: true }, ({ driver }) => {
    const baseFixture = buildFixedSmokeReplayFixture(driver);
    const minQtyFullClose = replayStrategyAV01({
      ...baseFixture,
      sample_id: '42-row-8-first-target-below-min',
      sizing: {
        ...baseFixture.sizing,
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
          bid: '100.70',
          ask: '100.71',
          reference_price: '100.70',
          source: '5m:2026-01-10T08:35:00Z:plus_1r_quote',
        },
        {
          event_time: '2026-01-10T08:45:00Z',
          bid: '101.80',
          ask: '101.81',
          reference_price: '101.80',
          source: '5m:2026-01-10T08:40:00Z:plus_3r_quote',
        },
      ],
    });

    assert.equal(minQtyFullClose.conclusion, 'PASS');
    assert.equal(minQtyFullClose.state, 'completed');
    assert.equal(minQtyFullClose.entry.quantity, '0.00100000');
    assert.equal(minQtyFullClose.exits.length, 1);
    assert.equal(minQtyFullClose.exits[0].kind, 'plus_1R');
    assert.equal(minQtyFullClose.exits[0].result, 'executed');
    assert.equal(minQtyFullClose.exits[0].order.filled_quantity, '0.00100000');
    const positions = dumpRowsForTable(minQtyFullClose, 'positions');
    assert.equal(positions.length, 1);
    assert.equal(positions[0].state, 'closed');
    assert.equal(positions[0].quantity, '0.00000000');
    assert.equal(dumpRowsForTable(minQtyFullClose, 'orders').length, 2);
  });

  withReplayDatabase({ tradingAccount: true, riskState: true }, ({ driver }) => {
    const directPlusThreeR = replayStrategyAV01({
      ...buildFixedSmokeReplayFixture(driver),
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
          bid: '101.80',
          ask: '101.81',
          reference_price: '101.80',
          source: '5m:2026-01-10T08:35:00Z:direct_plus_3r_quote',
        },
      ],
    });

    assert.equal(directPlusThreeR.conclusion, 'PASS');
    assert.equal(directPlusThreeR.state, 'completed');
    assert.equal(directPlusThreeR.exits.length, 1);
    assert.equal(directPlusThreeR.exits[0].kind, 'plus_3R');
    assert.equal(directPlusThreeR.exits[0].result, 'executed');
    assert.equal(directPlusThreeR.exits[0].order.filled_quantity, directPlusThreeR.entry.quantity);
    assert.equal(
      directPlusThreeR.exits.some(exit => exit.kind === 'plus_1R'),
      false,
    );
    const positions = dumpRowsForTable(directPlusThreeR, 'positions');
    assert.equal(positions.length, 1);
    assert.equal(positions[0].state, 'closed');
    assert.equal(positions[0].quantity, '0.00000000');
    assert.equal(dumpRowsForTable(directPlusThreeR, 'orders').length, 2);
  });
});

test('§3.1.2 rule 5: first fill reaching 24h market-exits the remaining position with kind time_limit', () => {
  withReplayDatabase({ tradingAccount: true, riskState: true }, ({ driver }) => {
    const expiryOutput = replayStrategyAV01({
      ...buildFixedSmokeReplayFixture(driver),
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
    });

    assert.equal(expiryOutput.conclusion, 'PASS');
    assert.equal(expiryOutput.state, 'completed');
    assert.equal(expiryOutput.rejection_reason, null);
    assert.equal(expiryOutput.entry.quantity, '0.14900000');
    assert.equal(expiryOutput.exits.length, 1);
    assert.equal(expiryOutput.exits[0].kind, 'time_limit');
    assert.equal(expiryOutput.exits[0].result, 'executed');
    assert.equal(expiryOutput.exits[0].event_time, '2026-01-11T08:40:00Z');
    // 到期退的是**剩余仓位**（全额市价退出）。
    assert.equal(expiryOutput.exits[0].order.filled_quantity, expiryOutput.entry.quantity);
    assert.equal(expiryOutput.exits[0].order.order_type, 'market');

    const positions = dumpRowsForTable(expiryOutput, 'positions');
    assert.equal(positions.length, 1);
    assert.equal(positions[0].state, 'closed');
    assert.equal(positions[0].quantity, '0.00000000');
  });
});

test('§3.1.2 rule 5: after +1R the stop only tightens to the breakeven/swing price and covers the remaining quantity', async t => {
  await t.test('swing-derived candidate tightens further and never loosens the stop', () => {
    withReplayDatabase({ tradingAccount: true, riskState: true }, ({ driver }) => {
      const tightenedOutput = replayStrategyAV01({
        ...buildFixedSmokeReplayFixture(driver),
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
            bid: '100.70',
            ask: '100.71',
            reference_price: '100.70',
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
      });

      assert.equal(tightenedOutput.conclusion, 'PASS');
      assert.equal(tightenedOutput.state, 'managing_position');
      assert.equal(tightenedOutput.exits.length, 1);
      assert.equal(tightenedOutput.exits[0].kind, 'plus_1R');
      assert.equal(tightenedOutput.exits[0].result, 'executed');
      // +1R 只减原仓 50%（向下取交易单位）。
      assert.equal(tightenedOutput.entry.quantity, '0.14900000');
      assert.equal(tightenedOutput.exits[0].order.filled_quantity, '0.07400000');

      const positions = dumpRowsForTable(tightenedOutput, 'positions');
      const protections = dumpRowsForTable(tightenedOutput, 'protections');
      assert.equal(positions.length, 1);
      assert.equal(positions[0].quantity, '0.07500000');
      assert.equal(protections.length, 1);
      // 保护数量等于剩余持仓数量。
      assert.equal(protections[0].quantity, positions[0].quantity);

      const initialStop = '99.73000000';
      const breakevenStop = '100.16000000';
      const tightenedStop = protections[0].trigger_price;
      // 只收紧不放宽：止损价高于初始止损，且不低于扣费保本价。
      assert.ok(Decimal.parse(tightenedStop).compare(Decimal.parse(initialStop)) > 0);
      assert.ok(Decimal.parse(tightenedStop).compare(Decimal.parse(breakevenStop)) >= 0);
      // 收紧后的止损仍在市场正确一侧（低于最近一次成交价 100.70）。
      assert.ok(Decimal.parse(tightenedStop).compare(Decimal.parse('100.70000000')) < 0);
      // 最后一次写入来自摆动低点收紧（09:05），保本收紧发生在 +1R 减仓当刻（08:40）。
      assert.equal(protections[0].updated_at, '2026-01-10T09:05:00Z');
    });
  });

  await t.test('a looser swing candidate is rejected and never writes the stop back down', () => {
    withReplayDatabase({ tradingAccount: true, riskState: true }, ({ driver }) => {
      const rejectedOutput = replayStrategyAV01({
        ...buildFixedSmokeReplayFixture(driver),
        sample_id: '42-rule-5-plus-1r-breakeven-only',
        candles: buildLooseSwingCandles(),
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
            bid: '100.70',
            ask: '100.71',
            reference_price: '100.70',
            source: '5m:2026-01-10T08:35:00Z:plus_1r_quote',
          },
          {
            event_time: '2026-01-10T09:05:00Z',
            bid: '100.60',
            ask: '100.62',
            reference_price: '100.60',
            source: '5m:2026-01-10T09:00:00Z:loose_swing_quote',
          },
        ],
      });

      assert.equal(rejectedOutput.conclusion, 'PASS');
      assert.equal(rejectedOutput.exits.length, 1);
      assert.equal(rejectedOutput.exits[0].kind, 'plus_1R');
      assert.equal(rejectedOutput.exits[0].result, 'executed');

      const positions = dumpRowsForTable(rejectedOutput, 'positions');
      const protections = dumpRowsForTable(rejectedOutput, 'protections');
      assert.equal(protections.length, 1);
      assert.equal(protections[0].quantity, positions[0].quantity);
      // 保本价 = 入场均价 100.05 的扣费保本解按 tick 向内（多头向上）取整 = 100.16。
      assert.equal(protections[0].trigger_price, '100.16000000');
      // 摆动候选更松，只收紧不放宽，因此没有再写库（最后写入仍是 +1R 当刻）。
      assert.equal(protections[0].updated_at, '2026-01-10T08:40:00Z');
    });
  });
});

// ---------------------------------------------------------------------------
// #148: 含费 `R_trade` / `+nR` / 扣费保本价（契约 §7.3）与到期后继续扫描（§10.4）
// ---------------------------------------------------------------------------

const ONE_TICK = Decimal.parse(instrument.tick_size);
const ONE_EPSILON = Decimal.parse('0.00000002');
// 成交记录 fee_amount 先按 8 位取整，再除以标的数量，残差可达 ~4e-8；这里给 1e-7。
const FILL_FEE_EPSILON = Decimal.parse('0.00000010');

function entryQuoteAt(eventTime, bid, ask) {
  return { event_time: eventTime, bid, ask, reference_price: ask, source: 'fixture:entry' };
}

function directionQuoteAt(eventTime, bid) {
  return {
    event_time: eventTime,
    bid,
    ask: Decimal.parse(bid).add(ONE_TICK).toString(),
    reference_price: bid,
    source: `fixture:${eventTime}`,
  };
}

/**
 * 固定样本 A：第一个 1h 回撤在第 13 根 5m 到期无触发，之后出现新的 1h 回撤并有效触发。
 *
 * setup 1 的 t0 = 08:00，13 根 5m 全是平盘（平高不构成摆动点 → 无法触发）→ 第 13 根到期；
 * 1h 收盘 09:00 回撤进入 EMA 带 → 形成 setup 2；setup 2 在第 7 根 5m 上破摆动高点触发。
 */
function buildExpiredThenSecondPullbackCandles({ includeSecondSetupBars }) {
  const baseCandles = buildFixedSmokeCandles();
  const oneHourCandles = [
    ...baseCandles['1h'],
    buildClosedCandle(FIXED_T0_MS, ONE_HOUR_MS, {
      open: '99.95',
      high: '100.06',
      low: '99.60',
      close: '99.90',
    }),
  ];
  const fiveMinuteWarmup = baseCandles['5m'].slice(0, 201);
  const flat = { open: '99.90', high: '99.95', low: '99.85', close: '99.92' };
  const postBars = [];
  for (let barNumber = 1; barNumber <= 13; barNumber += 1) {
    postBars.push(
      buildClosedCandle(FIXED_T0_MS + barNumber * FIVE_MINUTES_MS, FIVE_MINUTES_MS, flat),
    );
  }
  if (includeSecondSetupBars) {
    const secondSetupBars = [
      { open: '99.92', high: '99.95', low: '99.88', close: '99.93' },
      { open: '99.93', high: '99.96', low: '99.89', close: '99.94' },
      { open: '99.94', high: '100.00', low: '99.90', close: '99.96' },
      { open: '99.94', high: '99.96', low: '99.88', close: '99.91' },
      { open: '99.91', high: '99.97', low: '99.89', close: '99.95' },
      { open: '99.95', high: '100.08', low: '99.92', close: '100.05' },
    ];
    secondSetupBars.forEach((values, offset) => {
      postBars.push(
        buildClosedCandle(
          FIXED_T0_MS + (14 + offset) * FIVE_MINUTES_MS,
          FIVE_MINUTES_MS,
          values,
        ),
      );
    });
  }
  return {
    '5m': [...fiveMinuteWarmup, ...postBars],
    '1h': oneHourCandles,
    '4h': baseCandles['4h'],
  };
}

/** A0：只保留第一个 setup（去掉 09:00 的第二根 1h 收盘）。 */
function buildExpiredOnlyCandles() {
  const candles = buildExpiredThenSecondPullbackCandles({ includeSecondSetupBars: false });
  return {
    ...candles,
    '1h': candles['1h'].filter(candle => candle.close_time !== '2026-01-10T09:00:00Z'),
  };
}

/** 从回放输出还原 §7.3 的输入，并用公开原语独立复算 `R_trade`。 */
function riskFrameFromOutput(output) {
  const metrics = output.risk_metrics;
  assert.notEqual(metrics, null, '管理持仓时应锁定 R_trade 并输出 risk_metrics');
  const input = {
    actual_average_price: Decimal.parse(metrics.actual_average_price),
    initial_stop_price: Decimal.parse(metrics.initial_stop_price),
    taker_fee_rate: Decimal.parse(metrics.taker_fee_rate),
    product: output.entry.sizing.product,
    funding_rate: Decimal.parse(metrics.funding_rate_used),
    funding_settlements: metrics.funding_settlements,
  };
  return { metrics, input, breakdown: computeRTrade(input) };
}

test('sample A: setup expiry ends only that setup; a later new 1h pullback is still scanned', async t => {
  await t.test('A0: the only setup expires -> setup_expired + ended and no intent row', () => {
    withReplayDatabase({ tradingAccount: true, riskState: true }, ({ driver, scope }) => {
      const output = replayStrategyAV01({
        ...buildFixedSmokeReplayFixture(driver),
        sample_id: '148-sample-a0-expired-only',
        candles: buildExpiredOnlyCandles(),
        quotes: [],
      });

      assert.equal(output.conclusion, 'PASS');
      assert.equal(output.state, 'ended');
      assert.equal(output.signal, null);
      assert.equal(output.rejection_reason, 'setup_expired');
      assert.equal(output.entry.order, null);
      assert.equal(output.entry.quantity, null);
      assert.ok(output.rule_trace.includes('expired:2026-01-10T09:05:00Z'));
      assert.equal(
        output.rule_trace.some(item => item.startsWith('intake:1h:2026-01-10T09:00:00Z')),
        false,
      );
      const intents = driver.all(
        'SELECT client_intent_id FROM order_intents WHERE mode = ? AND account_id = ?',
        [scope.mode, scope.account_id],
      );
      assert.equal(intents.length, 0);
      assert.equal(dumpRowsForTable(output, 'orders').length, 0);
      assert.equal(dumpRowsForTable(output, 'fills').length, 0);
      assert.equal(dumpRowsForTable(output, 'positions').length, 0);
    });
  });

  await t.test('A1: new setup formed but data ends before its expiry -> waiting_pullback + null reason', () => {
    withReplayDatabase({ tradingAccount: true, riskState: true }, ({ driver, scope }) => {
      const output = replayStrategyAV01({
        ...buildFixedSmokeReplayFixture(driver),
        sample_id: '148-sample-a-new-setup-unfinished',
        candles: buildExpiredThenSecondPullbackCandles({ includeSecondSetupBars: false }),
        quotes: [],
      });

      assert.equal(output.conclusion, 'PASS');
      assert.equal(output.state, 'waiting_pullback');
      assert.equal(output.signal, null);
      assert.equal(output.rejection_reason, null);
      assert.equal(output.entry.order, null);
      assert.equal(output.entry.quantity, null);
      // 到期只留回放输出与 rule_trace：既有 expired:<bar>，也有两个 setup 起点 intake:1h:<close_time>
      assert.ok(output.rule_trace.includes('expired:2026-01-10T09:05:00Z'));
      assert.ok(output.rule_trace.includes('intake:1h:2026-01-10T08:00:00Z'));
      assert.ok(output.rule_trace.includes('intake:1h:2026-01-10T09:00:00Z'));
      // 到期发生在没有 intent 之前：不产生任何 order_intents 行，也没有下单/成交/持仓
      const intents = driver.all(
        'SELECT client_intent_id FROM order_intents WHERE mode = ? AND account_id = ?',
        [scope.mode, scope.account_id],
      );
      assert.equal(intents.length, 0);
      assert.equal(dumpRowsForTable(output, 'orders').length, 0);
      assert.equal(dumpRowsForTable(output, 'fills').length, 0);
      assert.equal(dumpRowsForTable(output, 'positions').length, 0);
    });
  });

  await t.test('A2: the second pullback triggers; the expired record survives in the same replay', () => {
    withReplayDatabase({ tradingAccount: true, riskState: true }, ({ driver, scope }) => {
      const output = replayStrategyAV01({
        ...buildFixedSmokeReplayFixture(driver),
        sample_id: '148-sample-a-second-pullback',
        candles: buildExpiredThenSecondPullbackCandles({ includeSecondSetupBars: true }),
        quotes: [entryQuoteAt('2026-01-10T09:40:00Z', '100.04', '100.05')],
      });

      assert.equal(output.conclusion, 'PASS');
      assert.notEqual(output.signal, null);
      // 命中的是第二次回撤：t0 是 09:00 的新 1h 收盘，而不是第一个 setup 的 08:00
      assert.equal(output.signal.t0, '2026-01-10T09:00:00Z');
      assert.equal(output.signal.trigger_close_time, '2026-01-10T09:40:00Z');
      assert.equal(output.signal.trigger_index, 7);
      assert.equal(output.rejection_reason, null);
      assert.equal(output.state, 'managing_position');
      assert.notEqual(output.entry.order, null);

      // 同一轮回放里：expired:<bar> 与新 setup 起点 intake:1h:<close_time> 都在
      const expiredIdx = output.rule_trace.indexOf('expired:2026-01-10T09:05:00Z');
      const newIntakeIdx = output.rule_trace.indexOf('intake:1h:2026-01-10T09:00:00Z');
      const firstIntakeIdx = output.rule_trace.indexOf('intake:1h:2026-01-10T08:00:00Z');
      const signalIdx = output.rule_trace.indexOf('signal:2026-01-10T09:40:00Z');
      assert.ok(firstIntakeIdx >= 0);
      assert.ok(newIntakeIdx >= 0);
      assert.ok(expiredIdx > newIntakeIdx);
      assert.ok(signalIdx > expiredIdx);

      // 一轮回放最多一次自动入场机会：只落一笔 entry intent / order / position
      const intents = driver.all(
        'SELECT client_intent_id, state FROM order_intents WHERE mode = ? AND account_id = ?',
        [scope.mode, scope.account_id],
      );
      assert.equal(intents.length, 1);
      assert.equal(dumpRowsForTable(output, 'orders').length, 1);
      assert.equal(dumpRowsForTable(output, 'positions').length, 1);
    });
  });
});

test('sample B: +nR is a fee-aware per-quote net-gain test, not a gross price distance', async t => {
  const entryQuote = entryQuoteAt('2026-01-10T08:35:00Z', '100.04', '100.05');
  const runWith = (sampleId, quotes) =>
    withReplayDatabase({ tradingAccount: true, riskState: true }, ({ driver }) =>
      replayStrategyAV01({
        ...buildFixedSmokeReplayFixture(driver),
        sample_id: sampleId,
        quotes,
      }),
    );

  await t.test('B1: gross distance already reaches 1R, but net gain under fees does not -> no +1R', () => {
    const grossQuote = directionQuoteAt('2026-01-10T08:40:00Z', '100.60');
    const output = runWith('148-sample-b1-gross-1r-net-below', [entryQuote, grossQuote]);
    const { metrics, input, breakdown } = riskFrameFromOutput(output);

    assert.equal(metrics.r_trade, '0.51962000');
    assert.equal(breakdown.r_trade.toString(), metrics.r_trade);
    const quote = Decimal.parse(grossQuote.bid);
    const gross = quote.subtract(input.actual_average_price);
    const net = netGainPerUnit('long', quote, input.actual_average_price, breakdown);

    // 毛价差已达 1R
    assert.ok(gross.compare(breakdown.r_trade) >= 0, '毛价差应达到 1R');
    // 扣费后净收益 < 1R：费率 0.0005 非零，扣掉的正是费用
    assert.ok(net.compare(breakdown.r_trade) < 0, '扣费后净收益应低于 1R');
    const fees = breakdown.entry_fee_per_unit
      .add(quote.multiply(input.taker_fee_rate))
      .add(breakdown.funding_buffer_per_unit);
    assert.ok(gross.subtract(net).subtract(fees).abs().compare(ONE_EPSILON) <= 0);

    // §3.7 算法 (a) P×taker 与 (b) Σ fee_amount ÷ 实际成交量 等价（8 位取整残差内）
    const entryFill = output.entry.order.fills[0];
    const allocatedByFill = Decimal.parse(entryFill.fee_amount).divide(
      Decimal.parse(entryFill.quantity),
      'half_up',
    );
    assert.ok(
      allocatedByFill.subtract(breakdown.entry_fee_per_unit).abs().compare(FILL_FEE_EPSILON) <= 0,
    );

    assert.equal(output.exits.filter(exit => exit.kind === 'plus_1R').length, 0);
    assert.equal(output.state, 'managing_position');
  });

  await t.test('B2: net gain reaches 1R at the higher quote -> +1R half exit fires there', () => {
    const grossQuote = directionQuoteAt('2026-01-10T08:40:00Z', '100.60');
    const netQuote = directionQuoteAt('2026-01-10T08:45:00Z', '100.70');
    const output = runWith('148-sample-b2-net-1r', [entryQuote, grossQuote, netQuote]);
    const { input, breakdown } = riskFrameFromOutput(output);
    const net = netGainPerUnit(
      'long',
      Decimal.parse(netQuote.bid),
      input.actual_average_price,
      breakdown,
    );
    assert.ok(net.compare(breakdown.r_trade) >= 0, '净收益应达到 1R');

    assert.equal(output.exits.length, 1);
    assert.equal(output.exits[0].kind, 'plus_1R');
    assert.equal(output.exits[0].event_time, '2026-01-10T08:45:00Z');
    assert.equal(output.exits[0].order.average_price, '100.70000000');
  });

  await t.test('B3: gross distance reaches 3R but net gain does not -> +3R withheld (only +1R)', () => {
    const grossThreeQuote = directionQuoteAt('2026-01-10T08:40:00Z', '101.70');
    const output = runWith('148-sample-b3-gross-3r-net-below', [entryQuote, grossThreeQuote]);
    const { input, breakdown } = riskFrameFromOutput(output);
    const quote = Decimal.parse(grossThreeQuote.bid);
    const gross = quote.subtract(input.actual_average_price);
    const net = netGainPerUnit('long', quote, input.actual_average_price, breakdown);
    const threeTarget = breakdown.r_trade.multiply(Decimal.parse('3'));
    assert.ok(gross.compare(threeTarget) >= 0, '毛价差应达到 3R');
    assert.ok(net.compare(threeTarget) < 0, '扣费后净收益应低于 3R');

    assert.equal(output.exits.filter(exit => exit.kind === 'plus_3R').length, 0);
    assert.equal(output.exits.filter(exit => exit.kind === 'plus_1R').length, 1);
  });

  await t.test('B4: net gain reaches 3R -> full close at +3R', () => {
    const netThreeQuote = directionQuoteAt('2026-01-10T08:40:00Z', '101.80');
    const output = runWith('148-sample-b4-net-3r', [entryQuote, netThreeQuote]);
    const { input, breakdown } = riskFrameFromOutput(output);
    const net = netGainPerUnit(
      'long',
      Decimal.parse(netThreeQuote.bid),
      input.actual_average_price,
      breakdown,
    );
    assert.ok(net.compare(breakdown.r_trade.multiply(Decimal.parse('3'))) >= 0);

    assert.equal(output.exits.length, 1);
    assert.equal(output.exits[0].kind, 'plus_3R');
    assert.equal(output.exits[0].result, 'executed');
    assert.equal(output.exits[0].order.filled_quantity, output.entry.quantity);
    assert.equal(output.exits.some(exit => exit.kind === 'plus_1R'), false);
  });
});

test('#148 §7.3: replay-reported +nR thresholds match the per-quote net-gain boundary (spot)', () => {
  withReplayDatabase({ tradingAccount: true, riskState: true }, ({ driver }) => {
    const output = replayStrategyAV01({
      ...buildFixedSmokeReplayFixture(driver),
      sample_id: '148-threshold-consistency-spot',
      quotes: [entryQuoteAt('2026-01-10T08:35:00Z', '100.04', '100.05')],
    });
    const { metrics, input, breakdown } = riskFrameFromOutput(output);
    assert.equal(metrics.r_trade, breakdown.r_trade.toString());
    // 扣费保本价也就是 n = 0 的解
    assert.equal(
      feeBreakevenPrice('long', input.actual_average_price, breakdown, ONE_TICK).toString(),
      metrics.fee_breakeven_price,
    );

    for (const [thresholdText, multiple] of [
      [metrics.plus_1r_threshold_price, '1'],
      [metrics.plus_3r_threshold_price, '3'],
    ]) {
      const threshold = Decimal.parse(thresholdText);
      const target = breakdown.r_trade.multiply(Decimal.parse(multiple));
      // 阈值处净收益恰等于 n×R_trade
      const atThreshold = netGainPerUnit(
        'long',
        threshold,
        input.actual_average_price,
        breakdown,
      );
      assert.ok(
        atThreshold.subtract(target).abs().compare(ONE_EPSILON) <= 0,
        `阈值处净收益应等于 ${multiple}R_trade`,
      );
      // 阈值下方一个 tick 不达成、上方一个 tick 达成（逐报价判定，等价于不反解价位）
      const below = floorToGrid(threshold, ONE_TICK);
      const above = ceilToGrid(threshold, ONE_TICK);
      if (below.compare(threshold) < 0) {
        assert.ok(
          netGainPerUnit('long', below, input.actual_average_price, breakdown).compare(target) < 0,
        );
      }
      assert.ok(
        netGainPerUnit('long', above, input.actual_average_price, breakdown).compare(target) >= 0,
      );
    }
  });
});

test('#154 §7.3: fee breakeven rounds inward so the pinned price has net gain >= 0', () => {
  const zero = Decimal.parse('0');
  const longPrice = Decimal.parse('100.05');
  const longCosts = {
    taker_fee_rate: Decimal.parse('0.0005'),
    entry_fee_per_unit: Decimal.parse('0.050025'),
    funding_buffer_per_unit: zero,
  };
  const longBreakeven = feeBreakevenPrice('long', longPrice, longCosts, ONE_TICK);
  // 向内（多头向上）取整到 100.16；nearest 与反向取整都会得到 100.15。
  assert.equal(longBreakeven.toString(), '100.16000000');
  assert.ok(netGainPerUnit('long', longBreakeven, longPrice, longCosts).compare(zero) >= 0);
  assert.ok(
    netGainPerUnit('long', longBreakeven.subtract(ONE_TICK), longPrice, longCosts).compare(zero) < 0,
  );

  const shortPrice = Decimal.parse('100.03');
  const shortCosts = {
    taker_fee_rate: Decimal.parse('0.0005'),
    entry_fee_per_unit: Decimal.parse('0.050015'),
    funding_buffer_per_unit: zero,
  };
  const shortBreakeven = feeBreakevenPrice('short', shortPrice, shortCosts, ONE_TICK);
  // 向内（空头向下）取整到 99.93；反向取整会得到 99.94。
  assert.equal(shortBreakeven.toString(), '99.93000000');
  assert.ok(netGainPerUnit('short', shortBreakeven, shortPrice, shortCosts).compare(zero) >= 0);
  assert.ok(
    netGainPerUnit('short', shortBreakeven.add(ONE_TICK), shortPrice, shortCosts).compare(zero) < 0,
  );
});

test('#148 §7.3: perp with contract_value != 1 keeps R_trade and +nR on the per-underlying-unit basis', () => {
  withReplayDatabase({ tradingAccount: true, riskState: true }, ({ driver }) => {
    const baseFixture = buildFixedSmokeReplayFixture(driver);
    const contractValue = Decimal.parse('10');
    const perpSizing = {
      ...baseFixture.sizing,
      product: 'perp',
      contract_value: contractValue.toString(),
      funding: {
        rate_latest_settled: '0.0002',
        rate_estimated: '0.0003',
        interval_hours: 8,
      },
    };
    const output = replayStrategyAV01({
      ...baseFixture,
      sample_id: '148-perp-unit-basis',
      sizing: perpSizing,
      quotes: [entryQuoteAt('2026-01-10T08:35:00Z', '100.04', '100.05')],
    });
    const { metrics, input, breakdown } = riskFrameFromOutput(output);
    assert.equal(output.entry.sizing.product, 'perp');
    assert.equal(metrics.r_trade, breakdown.r_trade.toString());
    assert.equal(metrics.funding_settlements, 4);

    // sizing 的 per_unit_loss 是「每订单单位（每张）」；用 P_plan 的同一 per-base 公式
    // 乘回 contract_value 必须与它一致 —— 证明 R_trade 没有把 basePerOrderUnit 乘进去。
    const planPrice = input.initial_stop_price.add(
      Decimal.parse(output.entry.sizing.price_distance),
    );
    const planPerBase = computeRTrade({
      actual_average_price: planPrice,
      initial_stop_price: input.initial_stop_price,
      taker_fee_rate: input.taker_fee_rate,
      product: 'perp',
      funding_rate: input.funding_rate,
      funding_settlements: input.funding_settlements,
    });
    assert.ok(
      planPerBase.r_trade
        .multiply(contractValue)
        .subtract(Decimal.parse(output.entry.sizing.per_unit_loss))
        .abs()
        .compare(ONE_EPSILON) <= 0,
    );

    // 行为：若误用「每张」R_trade，+1R 门槛会高 contract_value 倍；这里按每标的单位达成。
    const perBaseTrigger = ceilToGrid(Decimal.parse(metrics.plus_1r_threshold_price), ONE_TICK);
    const perContractThreshold = quoteForTargetNet(
      'long',
      input.actual_average_price,
      breakdown,
      breakdown.r_trade.multiply(contractValue),
    );
    assert.ok(perContractThreshold.compare(perBaseTrigger) > 0);
    const withTrigger = replayStrategyAV01({
      ...baseFixture,
      sample_id: '148-perp-unit-basis-trigger',
      sizing: perpSizing,
      quotes: [
        entryQuoteAt('2026-01-10T08:35:00Z', '100.04', '100.05'),
        directionQuoteAt('2026-01-10T08:40:00Z', perBaseTrigger.toPlainString()),
      ],
    });
    const plusOne = withTrigger.exits.filter(exit => exit.kind === 'plus_1R');
    assert.equal(plusOne.length, 1);
    assert.equal(plusOne[0].order.average_price, perBaseTrigger.toString());
  });
});

// ---------------------------------------------------------------------------
// #46: v0.1 分批退出、移动保护与零头对账（REQ-T2-17 / 产品 §3.1.2）
// ---------------------------------------------------------------------------

function plannedQuoteAt(eventTime, bid, quantities) {
  return {
    event_time: eventTime,
    bid,
    ask: Decimal.parse(bid).add(ONE_TICK).toString(),
    reference_price: bid,
    fill_plan: quantities.map(quantity => ({ quantity })),
    source: `fixture:${eventTime}:planned`,
  };
}

test('#46 v0.1: +1R halves original Q0 and +3R closes the remaining position', () => {
  withReplayDatabase({ tradingAccount: true, riskState: true }, ({ driver, scope }) => {
    const output = replayStrategyAV01({
      ...buildFixedSmokeReplayFixture(driver),
      sample_id: '46-plus-1r-then-plus-3r',
      quotes: [
        entryQuoteAt('2026-01-10T08:35:00Z', '100.04', '100.05'),
        directionQuoteAt('2026-01-10T08:40:00Z', '100.70'),
        directionQuoteAt('2026-01-10T08:45:00Z', '101.80'),
      ],
    });

    assert.equal(output.conclusion, 'PASS');
    assert.equal(output.state, 'completed');
    assert.equal(output.entry.quantity, '0.14900000');
    assert.equal(output.exits.length, 2);
    assert.deepEqual(
      output.exits.map(exit => exit.kind),
      ['plus_1R', 'plus_3R'],
    );
    assert.deepEqual(
      output.exits.map(exit => exit.planned_quantity),
      ['0.07400000', '0.07500000'],
    );
    assert.deepEqual(
      output.exits.map(exit => exit.order?.filled_quantity),
      ['0.07400000', '0.07500000'],
    );
    assert.equal(output.exits[0].reduce_only, true);
    assert.equal(output.exits[0].close_position, false);
    assert.equal(output.exits[1].close_position, true);

    assert.equal(output.exit_plan?.state, 'completed');
    assert.equal(output.exit_plan?.q0, '0.14900000');
    assert.equal(output.exit_plan?.half_target_quantity, '0.07400000');
    assert.equal(output.exit_plan?.half_confirmed_quantity, '0.07400000');
    assert.equal(output.exit_plan?.half_unreconciled_quantity, '0.00000000');
    assert.equal(output.exit_plan?.half_state, 'completed');
    assert.equal(output.exit_plan?.full_exit_kind, 'plus_3R');
    assert.equal(output.exit_plan?.full_target_quantity, '0.07500000');
    assert.equal(output.exit_plan?.full_confirmed_quantity, '0.07500000');
    assert.equal(output.exit_plan?.full_unreconciled_quantity, '0.00000000');
    assert.equal(output.exit_plan?.full_state, 'completed');

    assert.deepEqual(
      {
        q0: output.dust.q0,
        sold: output.dust.sold_quantity,
        remaining: output.dust.remaining_quantity,
        dust: output.dust.dust_quantity,
        unfilled: output.dust.unfilled_exit_quantity,
        reconciled: output.dust.reconciled,
      },
      {
        q0: '0.14900000',
        sold: '0.14900000',
        remaining: '0.00000000',
        dust: '0.00000000',
        unfilled: '0.00000000',
        reconciled: true,
      },
    );
    assert.equal(output.dust.entries.length, 0);

    const protections = dumpRowsForTable(output, 'protections');
    assert.equal(protections.length, 1);
    assert.equal(protections[0].state, 'canceled');
    assert.equal(protections[0].quantity, '0.00000000');
    assert.equal(recoverAfterRestart(driver, scope).unknown_state, false);

    for (const table of ['exit_plans', 'orders', 'positions']) {
      const otherAccountRows = driver.all(
        `SELECT 1 AS present FROM ${table} WHERE mode = ? AND account_id = ?`,
        [scope.mode, 'acct_other'],
      );
      assert.equal(otherAccountRows.length, 0, `${table} must not leak across accounts`);
    }
  });
});

test('#46 v0.1: a partial first-target fill only refills the confirmed missing quantity', () => {
  withReplayDatabase({ tradingAccount: true, riskState: true }, ({ driver }) => {
    const output = replayStrategyAV01({
      ...buildFixedSmokeReplayFixture(driver),
      sample_id: '46-plus-1r-partial-refill',
      quotes: [
        entryQuoteAt('2026-01-10T08:35:00Z', '100.04', '100.05'),
        plannedQuoteAt('2026-01-10T08:40:00Z', '100.70', ['0.030']),
        plannedQuoteAt('2026-01-10T08:45:00Z', '100.70', ['0.044']),
      ],
    });

    assert.equal(output.conclusion, 'PASS');
    assert.equal(output.state, 'managing_position');
    assert.equal(output.entry.quantity, '0.14900000');
    assert.equal(output.exits.length, 2);
    assert.deepEqual(
      output.exits.map(exit => exit.kind),
      ['plus_1R', 'plus_1R'],
    );
    assert.deepEqual(
      output.exits.map(exit => exit.planned_quantity),
      ['0.07400000', '0.04400000'],
    );
    assert.deepEqual(
      output.exits.map(exit => exit.order?.filled_quantity),
      ['0.03000000', '0.04400000'],
    );
    assert.equal(output.exit_plan?.half_target_quantity, '0.07400000');
    assert.equal(output.exit_plan?.half_confirmed_quantity, '0.07400000');
    assert.equal(output.exit_plan?.half_unreconciled_quantity, '0.00000000');
    assert.equal(output.exit_plan?.half_state, 'completed');
    assert.equal(output.exit_plan?.full_state, null);

    const positions = dumpRowsForTable(output, 'positions');
    const protections = dumpRowsForTable(output, 'protections');
    assert.equal(positions.length, 1);
    assert.equal(positions[0].quantity, '0.07500000');
    assert.equal(protections.length, 1);
    assert.equal(protections[0].quantity, '0.07500000');
    assert.ok(
      Decimal.parse(protections[0].trigger_price).compare(Decimal.parse('100.16')) >= 0,
    );

    assert.equal(output.dust.q0, '0.14900000');
    assert.equal(output.dust.sold_quantity, '0.07400000');
    assert.equal(output.dust.remaining_quantity, '0.07500000');
    assert.equal(output.dust.dust_quantity, '0.00000000');
    assert.equal(output.dust.unfilled_exit_quantity, '0.07500000');
    assert.equal(output.dust.reconciled, true);
  });
});

test('#46 v0.1: first target below minimum closes the whole tradable position', () => {
  withReplayDatabase({ tradingAccount: true, riskState: true }, ({ driver }) => {
    const baseFixture = buildFixedSmokeReplayFixture(driver);
    const minQtyInstrument = { ...instrument, min_qty: '0.005' };
    const output = replayStrategyAV01({
      ...baseFixture,
      sample_id: '46-first-target-below-min',
      instrument: minQtyInstrument,
      sizing: {
        ...baseFixture.sizing,
        user_limits: {
          max_quantity: '0.006',
        },
      },
      quotes: [
        entryQuoteAt('2026-01-10T08:35:00Z', '100.04', '100.05'),
        directionQuoteAt('2026-01-10T08:40:00Z', '100.70'),
      ],
    });

    assert.equal(output.conclusion, 'PASS');
    assert.equal(output.state, 'completed');
    assert.equal(output.entry.quantity, '0.00600000');
    assert.equal(output.exits.length, 1);
    assert.equal(output.exits[0].kind, 'plus_1R');
    assert.equal(output.exits[0].planned_quantity, '0.00600000');
    assert.equal(output.exits[0].order?.filled_quantity, '0.00600000');
    assert.equal(output.exits[0].close_position, true);
    assert.equal(output.exit_plan?.half_target_quantity, '0.00600000');
    assert.equal(output.exit_plan?.half_state, 'completed');
    assert.equal(output.exit_plan?.full_state, null);

    const positions = dumpRowsForTable(output, 'positions');
    assert.equal(positions.length, 1);
    assert.equal(positions[0].state, 'closed');
    assert.equal(positions[0].quantity, '0.00000000');
    assert.equal(output.dust.sold_quantity, '0.00600000');
    assert.equal(output.dust.remaining_quantity, '0.00000000');
    assert.equal(output.dust.dust_quantity, '0.00000000');
    assert.equal(output.dust.reconciled, true);
  });
});

test('#46 v0.1: time-limit partial fill retries only the same plan missing quantity', () => {
  withReplayDatabase({ tradingAccount: true, riskState: true }, ({ driver, scope }) => {
    const output = replayStrategyAV01({
      ...buildFixedSmokeReplayFixture(driver),
      sample_id: '46-time-limit-partial-refill',
      candles: buildExpiryCandles(),
      quotes: [
        entryQuoteAt('2026-01-10T08:35:00Z', '100.04', '100.05'),
        plannedQuoteAt('2026-01-10T08:40:00Z', '100.70', ['0.030']),
        plannedQuoteAt('2026-01-11T08:40:00Z', '100.02', ['0.050']),
        plannedQuoteAt('2026-01-11T08:45:00Z', '100.02', ['0.069']),
      ],
    });

    assert.equal(output.conclusion, 'PASS');
    assert.equal(output.state, 'completed');
    assert.deepEqual(
      output.exits.map(exit => [exit.kind, exit.planned_quantity, exit.order?.filled_quantity]),
      [
        ['plus_1R', '0.07400000', '0.03000000'],
        ['time_limit', '0.11900000', '0.05000000'],
        ['time_limit', '0.06900000', '0.06900000'],
      ],
    );
    assert.equal(output.exit_plan?.full_exit_kind, 'time_limit');
    assert.equal(output.exit_plan?.full_target_quantity, '0.11900000');
    assert.equal(output.exit_plan?.full_confirmed_quantity, '0.11900000');
    assert.equal(output.exit_plan?.full_state, 'completed');
    assert.equal(output.dust.sold_quantity, '0.14900000');
    assert.equal(output.dust.remaining_quantity, '0.00000000');
    assert.equal(output.dust.dust_quantity, '0.00000000');
    assert.equal(output.dust.reconciled, true);

    const positions = dumpRowsForTable(output, 'positions');
    assert.equal(positions[0].state, 'closed');
    assert.equal(positions[0].quantity, '0.00000000');
    assert.equal(recoverAfterRestart(driver, scope).unknown_state, false);
  });
});

test('#46 v0.1: sub-lot remainder is reported as dust and never as sold', () => {
  withReplayDatabase(
    {
      tradingAccount: true,
      riskState: true,
      seed({ driver, repository, scope }) {
        repository.upsertPosition(scope, {
          mode: scope.mode,
          account_id: scope.account_id,
          position_id: 'pos-46-sub-lot-dust',
          instId: instrument.instId,
          base_ccy: instrument.base_ccy,
          quote_ccy: instrument.quote_ccy,
          ownership: 'strategy',
          direction: 'long',
          state: 'open',
          quantity: '0.10050000',
          average_entry_price: '100.00000000',
          realized_pnl: '0.00000000',
          margin: '10.05000000',
          leverage: '1.00000000',
          opened_at: '2026-01-10T08:00:00Z',
          updated_at: '2026-01-10T08:00:00Z',
        });
        repository.ensureOrderIntent(
          scope,
          'intent_seed_46_sub_lot_entry',
          JSON.stringify({
            source: 'sandbox_sim',
            client_order_id: 'seed-46-sub-lot-entry',
            instId: instrument.instId,
            side: 'buy',
            order_type: 'limit',
          }),
          '2026-01-10T08:00:00Z',
        );
        repository.insertOrder(scope, {
          mode: scope.mode,
          account_id: scope.account_id,
          client_order_id: 'seed-46-sub-lot-entry',
          intent_id: 'intent_seed_46_sub_lot_entry',
          exchange_order_id: null,
          instId: instrument.instId,
          side: 'buy',
          order_type: 'limit',
          state: 'filled',
          price: '100.00000000',
          quantity: '0.10050000',
          filled_quantity: '0.10050000',
          average_price: '100.00000000',
          fee_total: '0.00502500',
          currency: instrument.quote_ccy,
          reason_code: null,
          created_at: '2026-01-10T08:00:00Z',
          updated_at: '2026-01-10T08:00:00Z',
        });
        repository.appendFill(scope, {
          mode: scope.mode,
          account_id: scope.account_id,
          fill_id: 'seed-46-sub-lot-entry-fill',
          client_order_id: 'seed-46-sub-lot-entry',
          instId: instrument.instId,
          side: 'buy',
          quantity: '0.10050000',
          price: '100.00000000',
          notional: '10.05000000',
          fee_rate: '0.0005',
          fee_amount: '0.00502500',
          fee_currency: instrument.quote_ccy,
          liquidity: 'taker',
          filled_at: '2026-01-10T08:00:00Z',
        });
        repository.appendLedgerEntry(scope, {
          mode: scope.mode,
          account_id: scope.account_id,
          entry_id: 'seed-46-sub-lot-entry-fee',
          entry_type: 'fee',
          amount: '-0.00502500',
          currency: instrument.quote_ccy,
          instId: instrument.instId,
          reference_id: 'seed-46-sub-lot-entry',
          occurred_at: '2026-01-10T08:00:00Z',
          created_at: '2026-01-10T08:00:00Z',
        });
        const seededPosition = repository.getPosition(scope, 'pos-46-sub-lot-dust');
        assert.ok(seededPosition);
        new ProtectionManager(repository, createSqlProtectionEvidence(driver)).ensure({
          scope,
          position: seededPosition,
          kind: 'stop_loss',
          trigger_price: '99.73000000',
          now: '2026-01-10T08:00:00Z',
          audit: { actor: 'strategy_a', request_id: 'test:trade-strategy-a-v01:03' },
        });
      },
    },
    ({ driver }) => {
      const output = replayStrategyAV01({
        ...buildFixedSmokeReplayFixture(driver),
        sample_id: '46-sub-lot-dust',
        quotes: [
          entryQuoteAt('2026-01-10T08:35:00Z', '100.04', '100.05'),
          directionQuoteAt('2026-01-10T08:40:00Z', '99.70'),
        ],
      });

      assert.equal(output.conclusion, 'PASS');
      assert.equal(output.state, 'managing_position');
      assert.equal(output.exits.length, 1);
      assert.equal(output.exits[0].kind, 'stop_loss');
      assert.equal(output.exits[0].planned_quantity, '0.10000000');
      assert.equal(output.exits[0].order?.filled_quantity, '0.10000000');
      assert.equal(output.exits[0].close_position, true);
      assert.equal(output.exit_plan?.full_target_quantity, '0.10000000');
      assert.equal(output.exit_plan?.full_confirmed_quantity, '0.10000000');
      assert.equal(output.exit_plan?.full_state, 'completed');

      assert.equal(output.dust.q0, '0.10050000');
      assert.equal(output.dust.sold_quantity, '0.10000000');
      assert.equal(output.dust.remaining_quantity, '0.00050000');
      assert.equal(output.dust.dust_quantity, '0.00050000');
      assert.equal(output.dust.unfilled_exit_quantity, '0.00000000');
      assert.equal(output.dust.reconciled, true);
      assert.deepEqual(
        output.dust.entries.map(entry => [entry.reason, entry.quantity]),
        [['sub_lot_remainder', '0.00050000']],
      );

      const positions = dumpRowsForTable(output, 'positions');
      assert.equal(positions[0].quantity, '0.00050000');
      assert.equal(positions[0].state, 'closing');
    },
  );
});

test('#46 v0.1: same-bar stop and +1R adjudicate stop first regardless of quote order', () => {
  const stopQuote = directionQuoteAt('2026-01-10T08:40:00Z', '99.70');
  const plusOneQuote = directionQuoteAt('2026-01-10T08:40:00Z', '100.70');
  const runWithExitQuotes = exitQuotes =>
    withReplayDatabase({ tradingAccount: true, riskState: true }, ({ driver }) =>
      replayStrategyAV01({
        ...buildFixedSmokeReplayFixture(driver),
        sample_id: '46-same-bar-stop-vs-1r',
        quotes: [
          entryQuoteAt('2026-01-10T08:35:00Z', '100.04', '100.05'),
          ...exitQuotes,
        ],
      }),
    );

  const targetFirst = runWithExitQuotes([plusOneQuote, stopQuote]);
  const stopFirst = runWithExitQuotes([stopQuote, plusOneQuote]);
  assert.equal(targetFirst.conclusion, 'PASS');
  assert.equal(targetFirst.state, 'completed');
  assert.equal(targetFirst.same_bar_stop_first, true);
  assert.equal(targetFirst.exits.length, 1);
  assert.equal(targetFirst.exits[0].kind, 'stop_loss');
  assert.equal(targetFirst.exits[0].order?.average_price, '99.70000000');
  assert.equal(JSON.stringify(targetFirst), JSON.stringify(stopFirst));
  assert.equal(
    JSON.stringify(targetFirst.database_dump),
    JSON.stringify(stopFirst.database_dump),
  );
});

test('#46 v0.1: restart after a confirmed half exit does not halve the remainder again', () => {
  withReplayDatabase(
    {
      tradingAccount: true,
      riskState: true,
      seed({ driver, repository, scope }) {
        const executor = new SandboxExecutor(repository);
        const entry = executor.execute({
          scope,
          intent_id: 'intent_sandbox_acct_issue_42_46_restart_entry',
          client_order_id: '46-restart-entry',
          instrument,
          request: {
            client_order_id: '46-restart-entry',
            instId: instrument.instId,
            side: 'buy',
            order_type: 'limit',
            limit_price: '100.05000000',
            quantity: '0.14900000',
            reference_price: '100.00000000',
            matched_at: '2026-01-10T08:00:00Z',
            liquidity: 'taker',
          },
        });
        assert.notEqual(entry.position, null);
        const partialExit = executor.execute({
          scope,
          intent_id: 'intent_sandbox_acct_issue_42_46_restart_half',
          client_order_id: '46-restart-half',
          instrument,
          request: {
            client_order_id: '46-restart-half',
            instId: instrument.instId,
            side: 'sell',
            order_type: 'market',
            quantity: '0.07400000',
            reference_price: '100.50000000',
            matched_at: '2026-01-10T08:05:00Z',
            reduce_only: true,
            liquidity: 'taker',
          },
        });
        assert.equal(partialExit.position?.quantity, '0.07500000');
        new ProtectionManager(repository, createSqlProtectionEvidence(driver)).ensure({
          scope,
          position: partialExit.position,
          kind: 'stop_loss',
          trigger_price: '99.73000000',
          now: '2026-01-10T08:06:00Z',
          audit: { actor: 'strategy_a', request_id: 'test:trade-strategy-a-v01:04' },
        });
      },
    },
    ({ driver }) => {
      const output = replayStrategyAV01({
        ...buildFixedSmokeReplayFixture(driver),
        sample_id: '46-restart-after-half',
        quotes: [
          entryQuoteAt('2026-01-10T08:35:00Z', '100.04', '100.05'),
          directionQuoteAt('2026-01-10T08:40:00Z', '100.70'),
          directionQuoteAt('2026-01-10T08:45:00Z', '101.80'),
        ],
      });

      assert.equal(output.conclusion, 'PASS');
      assert.equal(output.state, 'completed');
      assert.equal(output.entry.order, null);
      assert.equal(output.rejection_reason, 'duplicate_intent');
      assert.equal(output.exits.length, 1);
      assert.equal(output.exits[0].kind, 'plus_3R');
      assert.equal(output.exits[0].planned_quantity, '0.07500000');
      assert.equal(output.exits[0].order?.filled_quantity, '0.07500000');
      assert.equal(
        output.exits.some(exit => exit.kind === 'plus_1R'),
        false,
      );
      assert.equal(output.exit_plan?.q0, '0.14900000');
      assert.equal(output.exit_plan?.half_target_quantity, '0.07400000');
      assert.equal(output.exit_plan?.half_confirmed_quantity, '0.07400000');
      assert.equal(output.exit_plan?.half_unreconciled_quantity, '0.00000000');
      assert.equal(output.exit_plan?.half_state, 'completed');
      assert.equal(output.exit_plan?.full_target_quantity, '0.07500000');
      assert.equal(output.exit_plan?.full_confirmed_quantity, '0.07500000');
      assert.equal(output.exit_plan?.full_unreconciled_quantity, '0.00000000');
      assert.equal(output.exit_plan?.full_state, 'completed');
      assert.equal(output.dust.sold_quantity, '0.14900000');
      assert.equal(output.dust.remaining_quantity, '0.00000000');
      assert.equal(output.dust.reconciled, true);
      assert.ok(
        output.rule_trace.some(item => item.startsWith('exit_adopt_half:0.07400000:completed')),
      );
    },
  );
});

test('#46 v0.1: an unreconciled exit fill blocks further management after restart', () => {
  withReplayDatabase(
    {
      tradingAccount: true,
      riskState: true,
      seed({ driver, repository, scope }) {
        const executor = new SandboxExecutor(repository);
        const entry = executor.execute({
          scope,
          intent_id: 'intent_sandbox_acct_issue_42_46_unreconciled_entry',
          client_order_id: '46-unreconciled-entry',
          instrument,
          request: {
            client_order_id: '46-unreconciled-entry',
            instId: instrument.instId,
            side: 'buy',
            order_type: 'limit',
            limit_price: '100.05000000',
            quantity: '0.14900000',
            reference_price: '100.00000000',
            matched_at: '2026-01-10T08:00:00Z',
            liquidity: 'taker',
          },
        });
        assert.notEqual(entry.position, null);
        const partialExit = executor.execute({
          scope,
          intent_id: 'intent_sandbox_acct_issue_42_46_unreconciled_half',
          client_order_id: '46-unreconciled-half',
          instrument,
          request: {
            client_order_id: '46-unreconciled-half',
            instId: instrument.instId,
            side: 'sell',
            order_type: 'market',
            quantity: '0.07400000',
            reference_price: '100.50000000',
            matched_at: '2026-01-10T08:05:00Z',
            reduce_only: true,
            liquidity: 'taker',
          },
        });
        assert.equal(partialExit.position?.quantity, '0.07500000');
        const exitOrder = repository.getOrder(scope, '46-unreconciled-half');
        assert.ok(exitOrder);
        repository.updateOrder(scope, {
          ...exitOrder,
          state: 'new',
          filled_quantity: '0.00000000',
          average_price: null,
          updated_at: '2026-01-10T08:05:00Z',
        });
        // 订单回报未对清时，保护仍按已对清的 0.149 建立，因此覆盖缺口为 0；
        // 退出管理必须由成交对账闸门而不是保护缺口拦住。
        new ProtectionManager(repository, createSqlProtectionEvidence(driver)).ensure({
          scope,
          position: partialExit.position,
          kind: 'stop_loss',
          trigger_price: '99.73000000',
          now: '2026-01-10T08:06:00Z',
          audit: { actor: 'strategy_a', request_id: 'test:trade-strategy-a-v01:05' },
        });
      },
    },
    ({ driver }) => {
      const output = replayStrategyAV01({
        ...buildFixedSmokeReplayFixture(driver),
        sample_id: '46-unreconciled-exit-restart',
        quotes: [
          entryQuoteAt('2026-01-10T08:35:00Z', '100.04', '100.05'),
          directionQuoteAt('2026-01-10T08:40:00Z', '100.70'),
        ],
      });

      assert.equal(output.conclusion, 'NOT RUN');
      assert.equal(output.exits.length, 0);
      assert.equal(output.exit_plan, null);
      assert.ok(output.not_run_reasons.includes('成交回报未对清:BTC-USDT'));
      assert.ok(output.rule_trace.includes('exit_unreconciled_setup:BTC-USDT'));
      const exitOrders = dumpRowsForTable(output, 'orders').filter(
        row => row.client_order_id.startsWith('46-unreconciled-exit-restart-exit-'),
      );
      assert.equal(exitOrders.length, 0);
    },
  );
});

test('#46 v0.1: an outstanding partial exit order blocks a resubmit after restart', () => {
  withReplayDatabase(
    {
      tradingAccount: true,
      riskState: true,
      seed({ driver, repository, scope }) {
        const executor = new SandboxExecutor(repository);
        const entry = executor.execute({
          scope,
          intent_id: 'intent_sandbox_acct_issue_42_46_open_exit_entry',
          client_order_id: '46-open-exit-entry',
          instrument,
          request: {
            client_order_id: '46-open-exit-entry',
            instId: instrument.instId,
            side: 'buy',
            order_type: 'limit',
            limit_price: '100.05000000',
            quantity: '0.14900000',
            reference_price: '100.00000000',
            matched_at: '2026-01-10T08:00:00Z',
            liquidity: 'taker',
          },
        });
        assert.notEqual(entry.position, null);
        const partialExit = executor.execute({
          scope,
          intent_id: 'intent_sandbox_acct_issue_42_46_open_exit_half',
          client_order_id: '46-open-exit-half',
          instrument,
          request: {
            client_order_id: '46-open-exit-half',
            instId: instrument.instId,
            side: 'sell',
            order_type: 'market',
            quantity: '0.07400000',
            reference_price: '100.50000000',
            matched_at: '2026-01-10T08:05:00Z',
            reduce_only: true,
            liquidity: 'taker',
            fill_plan: [{ quantity: '0.03000000' }],
          },
        });
        assert.equal(partialExit.position?.quantity, '0.11900000');
        assert.equal(partialExit.order.state, 'partially_filled');
        new ProtectionManager(repository, createSqlProtectionEvidence(driver)).ensure({
          scope,
          position: partialExit.position,
          kind: 'stop_loss',
          trigger_price: '99.73000000',
          now: '2026-01-10T08:06:00Z',
          audit: { actor: 'strategy_a', request_id: 'test:trade-strategy-a-v01:06' },
        });
      },
    },
    ({ driver }) => {
      const output = replayStrategyAV01({
        ...buildFixedSmokeReplayFixture(driver),
        sample_id: '46-open-exit-restart',
        quotes: [
          entryQuoteAt('2026-01-10T08:35:00Z', '100.04', '100.05'),
          directionQuoteAt('2026-01-10T08:40:00Z', '100.70'),
        ],
      });

      assert.equal(output.conclusion, 'NOT RUN');
      assert.equal(output.exits.length, 0);
      assert.equal(output.exit_plan, null);
      assert.ok(output.not_run_reasons.includes('存在未完成退出订单:BTC-USDT'));
      assert.ok(output.rule_trace.includes('exit_order_open_setup:BTC-USDT'));
      const newExitOrders = dumpRowsForTable(output, 'orders').filter(
        row => row.client_order_id.startsWith('46-open-exit-restart-exit-'),
      );
      assert.equal(newExitOrders.length, 0);
    },
  );
});
