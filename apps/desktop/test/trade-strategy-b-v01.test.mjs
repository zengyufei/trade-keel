import assert from 'node:assert/strict';
import test from 'node:test';

import {
  Decimal,
  STRATEGY_B_PARAMETER_STATUS,
  STRATEGY_B_RESEARCH_PARAMS_V01,
  STRATEGY_B_RULE_VERSION,
  STRATEGY_B_SEMANTICS_VERSION,
  STRATEGY_B_SNAPSHOT_ID,
  buildBuyLimitPrice,
  buildSellLimitPrice,
  ceilToGrid,
  computeRTrade,
  computeStrategyBSnapshotId,
  feeBreakevenPrice,
  planEntry,
  replayStrategyB,
  replayStrategyBV01,
  roundStopPrice,
} from '../dist/trade/index.js';
import { withReplayDatabase, cleanupReplayDatabases } from './replay-helpers.mjs';
import {
  B_DAY_MS,
  B_SCOPE,
  B_START_MS,
  buildBaseFiveMinuteCloses,
  buildCandleB,
  buildBaseQuotes,
  buildBFiveMinuteCandles,
  buildBOneHourCandles,
  buildDefaultSizing,
  buildStrategyBFixture,
  buildStrategyBShortFixture,
} from './strategy-b-fixtures.mjs';

test.after(() => {
  cleanupReplayDatabases();
});

const TICK = '0.01';
const LOT = '0.001';

function runReplay(overrides = {}, dbOptions = {}, short = false) {
  return withReplayDatabase({ scope: B_SCOPE, ...dbOptions }, ({ driver }) => {
    const fixture = short ? buildStrategyBShortFixture(overrides) : buildStrategyBFixture(overrides);
    return replayStrategyBV01({ ...fixture, database: driver });
  });
}

function fiveCandles(mutator, options = {}) {
  const closes = buildBaseFiveMinuteCloses();
  if (mutator) {
    mutator(closes);
  }
  const candles = buildBFiveMinuteCandles({ closes, ...options });
  return options.slice === undefined ? candles : candles.slice(0, options.slice);
}

function quotesWith(mutator) {
  const quotes = buildBaseQuotes();
  mutator(quotes);
  return quotes.filter(Boolean);
}

function dumpRowsForTable(output, tableName) {
  return output.database_dump
    .filter(entry => entry.table === tableName)
    .map(entry => entry.row);
}

function assertPendingMetadata(output, sampleId) {
  assert.equal(output.sample_id, sampleId);
  assert.equal(output.rule_version, STRATEGY_B_RULE_VERSION);
  assert.equal(output.semantics_version, STRATEGY_B_SEMANTICS_VERSION);
  assert.equal(output.snapshot_id, STRATEGY_B_SNAPSHOT_ID);
  assert.equal(output.snapshot_id, computeStrategyBSnapshotId());
  assert.deepEqual(output.parameter_status, STRATEGY_B_PARAMETER_STATUS);
  assert.deepEqual(output.parameter_status, {
    state: 'pending_owner_decision',
    frozen: false,
    owner_decision_ref: null,
  });
  assert.deepEqual(output.params, STRATEGY_B_RESEARCH_PARAMS_V01);
  assert.equal(Object.isFrozen(output.params), true);
}

test('基础做多回放：规则链、关键区、Fib 价位、止损取整与输出元数据', () => {
  const out = runReplay();
  assertPendingMetadata(out, 'issue55-long-base');
  assert.equal(out.conclusion, 'PASS');
  assert.equal(out.state, 'completed');
  assert.equal(out.rejection_reason, null);
  assert.equal(out.signal.direction, 'long');
  assert.equal(out.signal.signal_grade, 'macd_plus_rsi_volume');
  assert.equal(out.signal.setup_confirm_time, '2026-01-02T00:50:00Z');
  assert.equal(out.signal.trigger_close_time, '2026-01-02T00:55:00Z');
  assert.equal(out.signal.submit_time, '2026-01-02T00:55:01.000Z');
  assert.equal(out.signal.trigger_index, 298);
  assert.equal(out.signal.wait_bar_index, 1);

  // 关键区：前一日 UTC 低点 ±0.25×ATR(14,1h) = ±0.5，确认后冻结可用。
  assert.deepEqual(out.signal.zone, {
    source: 'previous_utc_day_low',
    timeframe: '1d',
    source_time: '2026-01-01T00:00:00Z',
    confirm_time: '2026-01-02T00:00:00Z',
    available_at: '2026-01-02T00:00:00Z',
    center_price: '94.50000000',
    atr_1h: '2.00000000',
    lower: '94.00000000',
    upper: '95.00000000',
  });

  // 两个已确认 5m 摆动低点与底背离（MACD 硬条件 + RSI/量辅助等级）。
  assert.equal(out.signal.previous_extreme.kind, 'low');
  assert.equal(out.signal.previous_extreme.center_open_time, '2026-01-01T22:30:00Z');
  assert.equal(out.signal.previous_extreme.confirm_time, '2026-01-01T22:50:00Z');
  assert.equal(out.signal.previous_extreme.price, '95.00000000');
  assert.equal(out.signal.new_extreme.center_open_time, '2026-01-02T00:30:00Z');
  assert.equal(out.signal.new_extreme.confirm_time, '2026-01-02T00:50:00Z');
  assert.equal(out.signal.new_extreme.price, '94.00000000');
  assert.equal(out.signal.macd_divergence.direction, 'bottom');
  assert.equal(out.signal.macd_divergence.price_condition, true);
  assert.equal(out.signal.macd_divergence.dif_condition, true);
  assert.equal(out.signal.macd_divergence.satisfied, true);
  assert.ok(out.signal.macd_divergence.new_dif > out.signal.macd_divergence.previous_dif);
  assert.equal(out.signal.rsi_divergence.satisfied, true);
  assert.ok(out.signal.rsi_divergence.new_rsi > out.signal.rsi_divergence.previous_rsi);
  assert.equal(out.signal.volume_weakening.satisfied, true);
  assert.equal(out.signal.volume_weakening.previous_volume, '1000.00000000');
  assert.equal(out.signal.volume_weakening.new_volume, '800.00000000');
  assert.equal(out.signal.volume_weakening.median_20, '1000.00000000');
  assert.equal(out.signal.volume_weakening.threshold, '900.00000000');

  // Fibonacci 锚点与 23.6/38.2/66.7 可复算。
  assert.equal(out.signal.fib_anchor_a, '96.45000000');
  assert.equal(out.signal.fib_anchor_b, '94.00000000');
  assert.equal(out.signal.fib_range, '2.45000000');
  assert.equal(out.signal.fib_23_6, '94.57820000');
  assert.equal(out.signal.fib_38_2, '94.93590000');
  assert.equal(out.signal.fib_66_7, '95.63415000');
  assert.equal(out.signal.trigger_threshold, '94.57820000');
  assert.equal(out.signal.target_38_2, '94.94000000');
  assert.equal(out.signal.target_66_7, '95.64000000');
  assert.equal(
    out.signal.target_38_2,
    ceilToGrid(Decimal.parse(out.signal.fib_38_2), Decimal.parse(TICK)).toString(),
  );

  // 止损：极值 - 0.2×ATR(14,5m)，按 tick 向不利方向取整。
  assert.equal(out.signal.atr_5m, '0.39842526');
  assert.equal(out.signal.stop_buffer, '0.07968505');
  assert.equal(out.signal.stop_raw, '93.92031495');
  assert.equal(out.signal.stop_price, '93.92000000');
  assert.equal(
    out.signal.stop_price,
    roundStopPrice(
      Decimal.parse(out.signal.stop_raw),
      Decimal.parse(TICK),
      'long',
    ).toString(),
  );
  assert.equal(out.signal.close, '94.6500');
  assert.equal(
    out.signal.limit_price,
    buildBuyLimitPrice(Decimal.parse(out.signal.close), Decimal.parse(TICK)).toString(),
  );
  assert.equal(out.signal.limit_price, '94.74000000');
  assert.ok(Decimal.parse(out.signal.stop_distance_ratio).compare(Decimal.parse('0.01')) <= 0);

  // 入场来自提交时点报价（不是信号收盘价），默认 0.5%E 与既有 sizing。
  assert.equal(out.entry.order.order_state, 'filled');
  assert.equal(out.entry.quantity, '0.15800000');
  assert.equal(out.entry.average_price, '94.70000000');
  assert.equal(out.entry.order.average_price, '94.70000000');
  assert.notEqual(out.entry.average_price, out.signal.close);
  assert.equal(
    Decimal.parse(out.entry.average_price).compare(Decimal.parse(buildBaseQuotes()[0].ask)),
    0,
  );
  assert.equal(out.entry.sizing.ok, true);
  assert.equal(out.entry.sizing.budget_breakdown.single_trade_risk_rate, '0.00500000');
  assert.equal(out.entry.protection.state, 'active');
  assert.equal(out.entry.protection.covered_quantity, '0.15800000');
  assert.equal(out.entry.protection.uncovered_quantity, '0.00000000');
  assert.equal(out.entry.gate.allowed, true);

  // 38.2% 原 Q0 半仓、66.7% 余仓全平。
  assert.deepEqual(
    out.exits.map(exit => exit.kind),
    ['first_target_38_2', 'final_target_66_7'],
  );
  assert.equal(out.exits[0].planned_quantity, '0.07900000');
  assert.equal(out.exits[0].confirmed_quantity, '0.07900000');
  assert.equal(out.exits[0].close_position, false);
  assert.equal(out.exits[0].reduce_only, true);
  assert.equal(out.exits[0].order.order_state, 'filled');
  assert.equal(out.exits[0].event_time, '2026-01-02T00:55:30Z');
  assert.equal(out.exits[1].planned_quantity, '0.07900000');
  assert.equal(out.exits[1].confirmed_quantity, '0.07900000');
  assert.equal(out.exits[1].close_position, true);
  assert.equal(out.exits[1].order.order_state, 'filled');
  assert.equal(out.exits[1].event_time, '2026-01-02T01:40:00Z');
  assert.equal(out.dust.q0, '0.15800000');
  assert.equal(out.dust.sold_quantity, '0.15800000');
  assert.equal(out.dust.remaining_quantity, '0.00000000');
  assert.equal(out.dust.reconciled, true);

  // 半仓确认后扣费保本价只收紧；确认摆动点若更宽被拒绝。
  const feeMove = out.trailing_moves.find(move => move.source === 'fee_breakeven' && move.applied);
  assert.ok(feeMove);
  const rTrade = computeRTrade({
    actual_average_price: Decimal.parse('94.70000000'),
    initial_stop_price: Decimal.parse('93.92000000'),
    taker_fee_rate: Decimal.parse('0.0005'),
    product: 'spot',
  });
  const expectedBreakeven = feeBreakevenPrice(
    'long',
    Decimal.parse('94.70000000'),
    rTrade,
    Decimal.parse(TICK),
  ).toString();
  assert.equal(feeMove.candidate_price, expectedBreakeven);
  assert.equal(feeMove.candidate_price, '94.80000000');
  assert.equal(feeMove.previous_stop, '93.92000000');
  assert.equal(feeMove.trigger_price, '94.80000000');
  assert.ok(
    out.trailing_moves
      .filter(move => !move.applied)
      .every(move => Decimal.parse(move.trigger_price).compare(Decimal.parse('94.80000000')) >= 0),
  );
  const rejectedSwing = out.trailing_moves.find(
    move => move.source === 'confirmed_swing' && !move.applied,
  );
  assert.ok(rejectedSwing);
  assert.equal(rejectedSwing.candidate_price, '94.57000000');
  assert.equal(rejectedSwing.previous_stop, '94.80000000');
  assert.equal(rejectedSwing.decision, 'rejected_would_loosen');
  assert.equal(rejectedSwing.trigger_price, '94.80000000');

  // 无持仓时限：exit_plans.time_limit_at 恒为 null，无 time_limit 退出类型。
  const exitPlans = dumpRowsForTable(out, 'exit_plans');
  assert.equal(exitPlans.length, 2);
  assert.equal(exitPlans.every(row => row.time_limit_at === null), true);
  assert.equal(exitPlans.every(row => row.state === 'completed'), true);
  assert.equal(out.exits.some(exit => exit.kind === 'time_limit'), false);
  assert.equal(out.params.max_holding_bars, null);

  // 输出 JSON 可序列化且规则流水非领域码。
  const roundTrip = JSON.parse(JSON.stringify(out));
  assert.deepEqual(roundTrip, out);
  assert.ok(out.rule_trace.some(item => item.startsWith('swing_confirm:5m:low:')));
  assert.ok(out.rule_trace.some(item => item.startsWith('zone:previous_utc_day_low:1d:')));
  assert.ok(out.rule_trace.some(item => item.startsWith('divergence_bottom:')));
  assert.ok(out.rule_trace.some(item => item.startsWith('grade:macd_plus_rsi_volume:')));
  assert.ok(out.rule_trace.some(item => item.startsWith('setup_confirm:')));
  assert.ok(out.rule_trace.some(item => item.startsWith('signal:')));
  assert.ok(out.rule_trace.some(item => item.startsWith('submit:')));
  assert.equal(replayStrategyB, replayStrategyBV01);
});

test('做空镜像：顶背离、锚点与目标镜像、止损取整与永续 Q0 全平', () => {
  const longOut = runReplay();
  const shortOut = runReplay({}, {}, true);
  assertPendingMetadata(shortOut, 'issue55-short-base');
  assert.equal(shortOut.conclusion, 'PASS');
  assert.equal(shortOut.state, 'completed');
  const signal = shortOut.signal;
  assert.equal(signal.direction, 'short');
  assert.equal(signal.signal_grade, 'macd_plus_rsi_volume');
  assert.equal(signal.zone.source, 'previous_utc_day_high');
  assert.equal(signal.zone.center_price, '105.50000000');
  assert.equal(signal.zone.lower, '105.00000000');
  assert.equal(signal.zone.upper, '106.00000000');
  assert.equal(signal.previous_extreme.kind, 'high');
  assert.equal(signal.new_extreme.kind, 'high');
  assert.equal(signal.previous_extreme.price, '105.00000000');
  assert.equal(signal.new_extreme.price, '106.00000000');
  assert.equal(signal.macd_divergence.direction, 'top');
  assert.equal(signal.macd_divergence.price_condition, true);
  assert.equal(signal.macd_divergence.dif_condition, true);
  assert.equal(signal.macd_divergence.satisfied, true);
  assert.ok(signal.macd_divergence.new_dif < signal.macd_divergence.previous_dif);
  assert.equal(signal.rsi_divergence.satisfied, true);
  assert.ok(signal.rsi_divergence.new_rsi < signal.rsi_divergence.previous_rsi);
  assert.equal(signal.volume_weakening.satisfied, true);

  // 锚点与价位按 200 镜像可复算。
  assert.equal(signal.fib_anchor_a, '103.55000000');
  assert.equal(signal.fib_anchor_b, '106.00000000');
  assert.equal(signal.fib_23_6, '105.42180000');
  assert.equal(signal.fib_38_2, '105.06410000');
  assert.equal(signal.fib_66_7, '104.36585000');
  assert.equal(
    Decimal.parse(signal.fib_anchor_a).add(Decimal.parse(longOut.signal.fib_anchor_a)).toString(),
    '200.00000000',
  );
  assert.equal(
    Decimal.parse(signal.fib_anchor_b).add(Decimal.parse(longOut.signal.fib_anchor_b)).toString(),
    '200.00000000',
  );
  assert.equal(
    Decimal.parse(signal.fib_23_6).add(Decimal.parse(longOut.signal.fib_23_6)).toString(),
    '200.00000000',
  );
  assert.equal(signal.target_38_2, '105.06000000');
  assert.equal(signal.target_66_7, '104.36000000');
  assert.equal(
    Decimal.parse(signal.target_38_2).add(Decimal.parse(longOut.signal.target_38_2)).toString(),
    '200.00000000',
  );
  assert.equal(
    Decimal.parse(signal.target_66_7).add(Decimal.parse(longOut.signal.target_66_7)).toString(),
    '200.00000000',
  );

  assert.equal(signal.stop_raw, '106.07968505');
  assert.equal(signal.stop_price, '106.08000000');
  assert.equal(
    signal.stop_price,
    roundStopPrice(Decimal.parse(signal.stop_raw), Decimal.parse(TICK), 'short').toString(),
  );
  assert.equal(signal.close, '105.35000000');
  assert.equal(signal.limit_price, '105.25000000');
  assert.equal(
    signal.limit_price,
    buildSellLimitPrice(Decimal.parse(signal.close), Decimal.parse(TICK)).toString(),
  );
  assert.equal(shortOut.entry.sizing.product, 'perp');
  assert.equal(shortOut.entry.order.order_state, 'filled');
  assert.equal(shortOut.entry.quantity, '14.23100000');
  assert.equal(shortOut.entry.average_price, '105.30000000');
  assert.notEqual(shortOut.entry.average_price, signal.close);
  assert.deepEqual(
    shortOut.exits.map(exit => exit.kind),
    ['first_target_38_2', 'final_target_66_7'],
  );
  assert.equal(shortOut.exits[0].confirmed_quantity, '7.11500000');
  assert.equal(shortOut.exits[1].confirmed_quantity, '7.11600000');
  assert.equal(
    Decimal.parse(shortOut.exits[0].confirmed_quantity)
      .add(Decimal.parse(shortOut.exits[1].confirmed_quantity))
      .toString(),
    shortOut.dust.q0,
  );
  assert.equal(shortOut.dust.reconciled, true);
});

test('摆动点确认时序：右侧第 3 根收盘前无 setup，确认后才形成等待触发 setup', () => {
  const beforeConfirm = runReplay({
    candles: { '5m': fiveCandles(undefined, { slice: 297 }) },
    quotes: [],
  });
  assert.equal(beforeConfirm.signal, null);
  assert.equal(beforeConfirm.conclusion, 'PASS');
  assert.equal(beforeConfirm.decision_reasons.includes('waiting_trigger'), false);
  assert.equal(
    beforeConfirm.rule_trace.some(item =>
      item.startsWith('swing_confirm:5m:low:2026-01-02T00:30:00Z:'),
    ),
    false,
  );
  assert.equal(beforeConfirm.rule_trace.some(item => item.startsWith('setup_confirm:')), false);

  const afterConfirm = runReplay({
    candles: { '5m': fiveCandles(undefined, { slice: 298 }) },
    quotes: [],
  });
  assert.equal(afterConfirm.signal, null);
  assert.equal(afterConfirm.conclusion, 'PASS');
  assert.equal(afterConfirm.decision_reasons.includes('waiting_trigger'), true);
  assert.ok(
    afterConfirm.rule_trace.includes(
      'swing_confirm:5m:low:2026-01-02T00:30:00Z:2026-01-02T00:50:00Z',
    ),
  );
  assert.ok(afterConfirm.rule_trace.includes('setup_confirm:2026-01-02T00:50:00Z'));
});

function oneHourSwingLow() {
  const bars = buildBOneHourCandles();
  for (let index = 0; index <= 283; index += 1) {
    if (index === 270) {
      Object.assign(bars[index], {
        open: '94.60',
        high: '94.70',
        low: '94.40',
        close: '94.50',
      });
    } else if (index >= 267 && index <= 273) {
      Object.assign(bars[index], {
        open: '95.00',
        high: '95.40',
        low: '94.80',
        close: '95.20',
      });
    }
  }
  return bars;
}

test('关键区：1h 已确认摆动点来源、±0.25×ATR 冻结合成，确认前不可用', () => {
  const oneHour = oneHourSwingLow();
  const out = runReplay({ candles: { '1h': oneHour } });
  const zone = out.signal.zone;
  assert.equal(zone.source, 'confirmed_swing_low');
  assert.equal(zone.timeframe, '1h');
  assert.equal(zone.source_time, '2026-01-01T16:00:00Z');
  assert.equal(zone.confirm_time, '2026-01-01T19:00:00Z');
  assert.equal(zone.available_at, '2026-01-01T19:00:00Z');
  assert.equal(zone.center_price, '94.40000000');
  assert.equal(zone.atr_1h, '1.67391032');
  assert.equal(zone.lower, '93.98152242');
  assert.equal(zone.upper, '94.81847758');
  const expectedWidth = Decimal.parse(zone.atr_1h)
    .multiply(Decimal.parse('0.25'))
    .roundToScale(8, 'half_up');
  assert.equal(
    Decimal.parse(zone.upper).subtract(Decimal.parse(zone.center_price)).toString(),
    expectedWidth.toString(),
  );
  assert.equal(
    Decimal.parse(zone.center_price).subtract(Decimal.parse(zone.lower)).toString(),
    expectedWidth.toString(),
  );
  // 新极值 94.0 同时落入 1h 摆动区与前一 UTC 日区时，按更近中心 + 更晚可用确定选择 1h 摆动区。
  assert.ok(Decimal.parse('94.0').compare(Decimal.parse(zone.lower)) >= 0);
  assert.ok(Decimal.parse('94.0').compare(Decimal.parse(zone.upper)) <= 0);

  const unconfirmed = runReplay({
    candles: { '1h': oneHour.slice(0, 273) },
  });
  assert.equal(unconfirmed.signal, null);
  assert.equal(
    unconfirmed.rule_trace.some(item => item.includes(':confirmed_swing_low:1h:')),
    false,
  );
  assert.ok(unconfirmed.rule_trace.includes('zone:none:2026-01-02T00:35:00Z'));
});

function oneDaySwingLow() {
  const days = [
    { open: '97.00', high: '98.00', low: '96.00', close: '97.50' },
    { open: '96.50', high: '97.50', low: '95.80', close: '96.00' },
    { open: '96.00', high: '97.00', low: '95.60', close: '96.20' },
    { open: '95.00', high: '95.50', low: '94.00', close: '94.50' },
    { open: '95.50', high: '97.00', low: '96.10', close: '96.50' },
    { open: '96.50', high: '98.00', low: '96.20', close: '97.00' },
    { open: '97.00', high: '98.00', low: '96.00', close: '97.50' },
  ];
  return days.map((values, index) =>
    buildCandleB(B_START_MS + (index - 6) * B_DAY_MS, B_DAY_MS, values),
  );
}

function oneDaySwingHighOnly() {
  const days = [
    { open: '92.50', high: '93.00', low: '91.00', close: '92.00' },
    { open: '92.20', high: '93.20', low: '91.20', close: '92.50' },
    { open: '92.50', high: '93.40', low: '91.50', close: '92.80' },
    { open: '93.00', high: '94.00', low: '91.40', close: '93.80' },
    { open: '93.50', high: '93.20', low: '91.60', close: '92.50' },
    { open: '92.50', high: '93.10', low: '91.70', close: '92.40' },
    { open: '92.40', high: '93.00', low: '80.00', close: '92.00' },
  ];
  return days.map((values, index) =>
    buildCandleB(B_START_MS + (index - 6) * B_DAY_MS, B_DAY_MS, values),
  );
}

test('关键区：1d 已确认摆动点多空镜像来源、方向过滤与多区选择确定', () => {
  const daily = oneDaySwingLow();
  const longOut = runReplay({ candles: { '1d': daily } });
  assert.equal(longOut.conclusion, 'PASS');
  const longZone = longOut.signal.zone;
  assert.equal(longZone.source, 'confirmed_swing_low');
  assert.equal(longZone.timeframe, '1d');
  assert.equal(longZone.source_time, '2025-12-30T00:00:00Z');
  assert.equal(longZone.confirm_time, '2026-01-02T00:00:00Z');
  assert.equal(longZone.available_at, '2026-01-02T00:00:00Z');
  assert.equal(longZone.center_price, '94.00000000');
  assert.equal(longZone.atr_1h, '2.00000000');
  assert.equal(longZone.lower, '93.50000000');
  assert.equal(longZone.upper, '94.50000000');
  assert.ok(longOut.rule_trace.includes(
    'zone:confirmed_swing_low:1d:2025-12-30T00:00:00Z:2026-01-02T00:00:00Z:2026-01-02T00:00:00Z:2.00000000:93.50000000:94.00000000:94.50000000',
  ));
  assert.equal(
    longOut.rule_trace.some(item => item.includes(':confirmed_swing_high:1d:')),
    false,
  );

  const shortOut = runReplay({ candles: { '1d': daily } }, {}, true);
  assert.equal(shortOut.conclusion, 'PASS');
  const shortZone = shortOut.signal.zone;
  assert.equal(shortZone.source, 'confirmed_swing_high');
  assert.equal(shortZone.timeframe, '1d');
  assert.equal(shortZone.center_price, '106.00000000');
  assert.equal(shortZone.lower, '105.50000000');
  assert.equal(shortZone.upper, '106.50000000');

  // 方向过滤：长向样本只有 1d 已确认摆动高点候选时必须忽略，不得借高点成区入场。
  const filtered = runReplay({ candles: { '1d': oneDaySwingHighOnly() } });
  assert.equal(filtered.signal, null);
  assert.equal(filtered.conclusion, 'PASS');
  assert.equal(filtered.decision_reasons.includes('no_confirmed_extreme_in_key_zone'), true);
  assert.equal(
    filtered.rule_trace.some(item => item.includes(':confirmed_swing_high:1d:')),
    false,
  );

  // 多区选择确定：同一输入重复回放得到相同关键区与 zone 流水。
  const repeated = runReplay({ candles: { '1d': daily } });
  assert.deepEqual(repeated.signal.zone, longZone);
  assert.deepEqual(
    repeated.rule_trace.filter(item => item.startsWith('zone:')),
    longOut.rule_trace.filter(item => item.startsWith('zone:')),
  );
});

test('背离：价格相等或 MACD DIF 不满足均不形成 setup，即使 RSI 与量满足', () => {
  // 价格相等（P 低点也改为 94.0）：严格比较不成立。
  const equalPrice = runReplay({
    candles: {
      '5m': fiveCandles(undefined, {
        mutate: { 270: { low: '94.00' } },
        slice: 299,
      }),
    },
  });
  assert.equal(equalPrice.signal, null);
  assert.equal(equalPrice.decision_reasons.includes('no_macd_divergence'), true);
  assert.ok(
    equalPrice.rule_trace.some(item =>
      item.includes('divergence_bottom:') && item.includes('price=false:dif=true'),
    ),
  );

  // RSI 与量均满足，但 DIF 不满足（price=true:dif=false），不得形成 setup/入场。
  const noMacd = runReplay({
    candles: {
      '5m': fiveCandles(
        closes => {
          for (let index = 264; index <= 269; index += 1) {
            closes[index] += 0.4;
          }
        },
        { slice: 298 },
      ),
    },
  });
  assert.equal(noMacd.signal, null);
  assert.equal(noMacd.conclusion, 'PASS');
  assert.equal(noMacd.entry.order, null);
  assert.equal(noMacd.exits.length, 0);
  assert.equal(noMacd.decision_reasons.includes('no_macd_divergence'), true);
  assert.equal(noMacd.decision_reasons.includes('rsi_divergence_absent'), false);
  assert.equal(noMacd.decision_reasons.includes('volume_weakening_absent'), false);
  assert.ok(
    noMacd.rule_trace.some(item =>
      item.includes('divergence_bottom:') && item.includes('price=true:dif=false'),
    ),
  );
});

function rsiFailCandles(volumeOverrides) {
  return fiveCandles(
    closes => {
      [94.70, 94.69, 94.68, 94.67].forEach((value, offset) => {
        closes[290 + offset] = value;
      });
    },
    volumeOverrides === undefined ? {} : { volumeOverrides },
  );
}

test('RSI 与量辅助等级各自与组合可核对；量 0.9×中位数严格边界', () => {
  const both = runReplay();
  assert.equal(both.signal.signal_grade, 'macd_plus_rsi_volume');
  assert.equal(both.signal.rsi_divergence.satisfied, true);
  assert.equal(both.signal.volume_weakening.satisfied, true);

  const rsiOnly = runReplay({
    candles: { '5m': fiveCandles(undefined, { volumeOverrides: { 294: '900' } }) },
  });
  assert.equal(rsiOnly.signal.signal_grade, 'macd_plus_rsi');
  assert.equal(rsiOnly.signal.rsi_divergence.satisfied, true);
  assert.equal(rsiOnly.signal.volume_weakening.satisfied, false);
  assert.equal(rsiOnly.signal.volume_weakening.new_volume, '900.00000000');
  assert.equal(rsiOnly.signal.volume_weakening.threshold, '900.00000000');
  assert.equal(rsiOnly.decision_reasons.includes('volume_weakening_absent'), true);
  assert.equal(rsiOnly.decision_reasons.includes('rsi_divergence_absent'), false);

  const volumeOnly = runReplay({ candles: { '5m': rsiFailCandles() } });
  assert.equal(volumeOnly.signal.signal_grade, 'macd_plus_volume');
  assert.equal(volumeOnly.signal.rsi_divergence.satisfied, false);
  assert.equal(volumeOnly.signal.volume_weakening.satisfied, true);
  assert.equal(volumeOnly.decision_reasons.includes('rsi_divergence_absent'), true);
  assert.equal(volumeOnly.decision_reasons.includes('volume_weakening_absent'), false);

  const macdOnly = runReplay({
    candles: { '5m': rsiFailCandles({ 294: '950' }) },
  });
  assert.equal(macdOnly.signal.signal_grade, 'macd_only');
  assert.equal(macdOnly.signal.rsi_divergence.satisfied, false);
  assert.equal(macdOnly.signal.volume_weakening.satisfied, false);
  assert.equal(macdOnly.decision_reasons.includes('rsi_divergence_absent'), true);
  assert.equal(macdOnly.decision_reasons.includes('volume_weakening_absent'), true);
  assert.equal(macdOnly.signal.macd_divergence.satisfied, true);
});

test('Fibonacci 触发：仅已收盘 5m 收盘价穿越，影线不触发；第 12 根可触发、第 13 根无效', () => {
  // 上影触及 94.90（> 阈值 94.5782）但收盘 94.45 未穿越：不触发。
  const wick = runReplay({
    candles: {
      '5m': fiveCandles(
        closes => {
          closes[298] = 94.45;
        },
        {
          mutate: {
            298: { open: '94.45', high: '94.90', low: '94.40', close: '94.45' },
          },
          slice: 299,
        },
      ),
    },
    quotes: [],
  });
  assert.equal(wick.signal, null);
  assert.equal(wick.invalidation, null);
  assert.equal(wick.state, 'waiting_trigger');
  assert.equal(wick.decision_reasons.includes('waiting_trigger'), true);
  assert.equal(wick.rule_trace.some(item => item.startsWith('signal:')), false);

  // 第 12 根（bar index 309）收盘 94.60 穿越 94.5782：可触发并入场。
  const wait12 = runReplay({
    candles: {
      '5m': fiveCandles(
        closes => {
          for (let index = 298; index <= 308; index += 1) {
            closes[index] = 94.5;
          }
          closes[309] = 94.6;
        },
        { slice: 310 },
      ),
    },
    quotes: [
      {
        event_time: '2026-01-02T01:50:01Z',
        bid: '94.60',
        ask: '94.61',
        reference_price: '94.61',
        slippage_rate: '0',
        source: 'fixture',
      },
    ],
  });
  assert.equal(wait12.signal.signal_grade, 'macd_plus_rsi_volume');
  assert.equal(wait12.signal.trigger_index, 309);
  assert.equal(wait12.signal.wait_bar_index, 12);
  assert.equal(wait12.signal.trigger_close_time, '2026-01-02T01:50:00Z');
  assert.equal(wait12.signal.submit_time, '2026-01-02T01:50:01.000Z');
  assert.equal(wait12.signal.trigger_threshold, '94.57820000');
  assert.equal(wait12.signal.close, '94.6000');
  assert.equal(wait12.rejection_reason, null);
  assert.equal(wait12.entry.order.order_state, 'filled');
  assert.equal(wait12.entry.average_price, '94.61000000');
  assert.notEqual(wait12.entry.average_price, wait12.signal.close);

  // 第 13 根（bar index 309 之后的 bar 310）：等待超 12 根先失效，不再触发。
  const wait13 = runReplay({
    candles: {
      '5m': fiveCandles(
        closes => {
          for (let index = 298; index <= 309; index += 1) {
            closes[index] = 94.5;
          }
          closes[310] = 94.6;
        },
        { slice: 311 },
      ),
    },
    quotes: [],
  });
  assert.equal(wait13.signal, null);
  assert.equal(wait13.state, 'invalidated');
  assert.equal(wait13.invalidation.type, 'invalidated_wait_timeout');
  assert.equal(wait13.invalidation.bar_index, 309);
  assert.equal(wait13.invalidation.time, '2026-01-02T01:50:00Z');
  assert.equal(wait13.decision_reasons.includes('invalidated_wait_timeout'), true);
  assert.equal(wait13.rule_trace.some(item => item.startsWith('signal:')), false);
});

test('失效：再创新极值、收盘离开关键区超 1×ATR、失效先于同根触发', () => {
  // bar298 同时满足收盘 94.60 > 阈值 94.5782 与最低 93.90 < 前极值 94.0：失效先于触发。
  const newExtreme = runReplay({
    candles: {
      '5m': fiveCandles(undefined, {
        mutate: {
          298: { open: '94.45', high: '94.70', low: '93.90', close: '94.60' },
        },
      }),
    },
    quotes: [],
  });
  assert.equal(newExtreme.signal, null);
  assert.equal(newExtreme.state, 'invalidated');
  assert.equal(newExtreme.invalidation.type, 'invalidated_new_extreme');
  assert.equal(newExtreme.invalidation.bar_index, 298);
  assert.equal(newExtreme.invalidation.time, '2026-01-02T00:55:00Z');
  assert.equal(newExtreme.decision_reasons.includes('invalidated_new_extreme'), true);
  assert.ok(newExtreme.rule_trace.some(item => item.startsWith('invalidate:invalidated_new_extreme:')));
  assert.equal(newExtreme.rule_trace.some(item => item.startsWith('signal:')), false);

  // 收盘 91.5 低于 关键区下界 94 − 1×ATR(14,1h)=92：归类为离开关键区。
  const leftZone = runReplay({
    candles: {
      '5m': fiveCandles(undefined, {
        mutate: {
          298: { open: '94.45', high: '94.55', low: '91.40', close: '91.50' },
        },
      }),
    },
    quotes: [],
  });
  assert.equal(leftZone.signal, null);
  assert.equal(leftZone.state, 'invalidated');
  assert.equal(leftZone.invalidation.type, 'invalidated_left_key_zone');
  assert.equal(leftZone.invalidation.bar_index, 298);
  assert.equal(leftZone.invalidation.time, '2026-01-02T00:55:00Z');
  assert.equal(leftZone.decision_reasons.includes('invalidated_left_key_zone'), true);
  assert.equal(leftZone.rule_trace.some(item => item.startsWith('signal:')), false);
});

test('失效后可继续扫描新 setup（第二个 setup 确认并触发）', () => {
  const closes = buildBaseFiveMinuteCloses();
  for (let index = 298; index <= 309; index += 1) {
    closes[index] = 94.5;
  }
  closes[310] = 94.3;
  closes[311] = 94.1;
  closes[312] = 93.8;
  closes[313] = 93.80;
  closes[314] = 93.82;
  closes[315] = 93.84;
  closes[316] = 94.0;
  const five = buildBFiveMinuteCandles({ closes, slice: 317 });
  const wideOneHour = buildBOneHourCandles().map(candle => ({
    ...candle,
    open: '100.00',
    high: '105.00',
    low: '95.00',
    close: '100.00',
  }));
  const out = runReplay({
    candles: { '5m': five, '1h': wideOneHour },
    quotes: [],
  });
  assert.equal(out.invalidation.type, 'invalidated_wait_timeout');
  assert.equal(out.invalidation.time, '2026-01-02T01:50:00Z');
  assert.ok(out.signal);
  assert.equal(out.signal.setup_confirm_time, '2026-01-02T02:20:00Z');
  assert.equal(out.signal.previous_extreme.price, '94.00000000');
  assert.equal(out.signal.new_extreme.price, '93.60000000');
  assert.equal(out.signal.trigger_close_time, '2026-01-02T02:25:00Z');
  assert.equal(out.signal.trigger_index, 316);
  assert.equal(out.signal.wait_bar_index, 1);
  assert.equal(out.signal.signal_grade, 'macd_only');
  assert.equal(out.signal.zone.atr_1h, '10.00000000');
  assert.equal(out.signal.zone.lower, '92.00000000');
  assert.equal(out.signal.zone.upper, '97.00000000');
  const invalidateIndex = out.rule_trace.indexOf(
    'invalidate:invalidated_wait_timeout:2026-01-02T01:50:00Z',
  );
  const secondSetupIndex = out.rule_trace.lastIndexOf('setup_confirm:2026-01-02T02:20:00Z');
  const signalIndex = out.rule_trace.indexOf('signal:2026-01-02T02:25:00Z');
  assert.ok(invalidateIndex >= 0 && secondSetupIndex > invalidateIndex);
  assert.ok(signalIndex > secondSetupIndex);
  assert.equal(out.decision_reasons.includes('invalidated_wait_timeout'), true);
  assert.equal(out.decision_reasons.includes('triggered'), true);
  assert.equal(out.conclusion, 'NOT RUN');
  assert.equal(out.state, 'triggered');
  assert.ok(out.not_run_reasons.some(item => item.includes('缺少提交时点报价')));
});

test('入场风控：止损 1% 拒绝、0.5%E 默认、预算/最小量/余额拒绝沿用既有 sizing', () => {
  const wide = runReplay({
    candles: {
      '5m': fiveCandles(
        closes => {
          closes[298] = 95.3;
        },
        {
          mutate: {
            285: { high: '99.00' },
            298: { open: '94.45', low: '94.40', high: '95.50', close: '95.30' },
          },
        },
      ),
    },
  });
  assert.ok(wide.signal);
  assert.ok(Decimal.parse(wide.signal.stop_distance_ratio).compare(Decimal.parse('0.01')) > 0);
  assert.equal(wide.rejection_reason, 'risk_stop_too_wide');
  assert.equal(wide.entry.sizing.ok, false);
  assert.equal(wide.entry.sizing.reason_code, 'risk_stop_too_wide');
  assert.equal(wide.entry.quantity, null);
  assert.equal(wide.entry.order, null);
  assert.equal(wide.exits.length, 0);
  assert.equal(dumpRowsForTable(wide, 'orders').length, 0);
  assert.equal(wide.state, 'ended');
  assert.ok(wide.rule_trace.includes('entry_reject:risk_stop_too_wide:2026-01-02T00:55:01.000Z'));

  // 默认 0.5%E：夹具传入 single_trade_risk_rate=0.01 不得覆盖快照默认。
  const singleBinding = buildDefaultSizing({
    sub_budget_remaining: '100000',
    total_risk_remaining: '100000',
    single_trade_risk_rate: '0.01',
  });
  const defaultRisk = runReplay({ sizing: singleBinding });
  assert.equal(defaultRisk.rejection_reason, null);
  assert.equal(defaultRisk.entry.sizing.ok, true);
  assert.equal(defaultRisk.entry.sizing.budget_breakdown.single_trade_risk_rate, '0.00500000');
  assert.equal(defaultRisk.entry.sizing.budget_breakdown.single_trade_risk_limit, '5.00000000');
  assert.equal(defaultRisk.entry.sizing.budget_breakdown.binding_constraint, 'single_trade_risk');
  assert.equal(defaultRisk.entry.quantity, '4.95900000');
  const expectedSizing = planEntry({
    ...buildDefaultSizing({ sub_budget_remaining: '100000', total_risk_remaining: '100000' }),
    side: 'long',
    product: 'spot',
    plan_price: defaultRisk.signal.limit_price,
    stop_price: defaultRisk.signal.stop_price,
    tick_size: TICK,
    lot_size: LOT,
    min_qty: LOT,
    single_trade_risk_rate: STRATEGY_B_RESEARCH_PARAMS_V01.default_risk_per_trade_rate,
    max_holding_hours: 24,
  });
  assert.equal(expectedSizing.ok, true);
  assert.equal(defaultRisk.entry.quantity, expectedSizing.quantity);

  const budgetRejected = runReplay({
    sizing: buildDefaultSizing({ sub_budget_remaining: '0' }),
  });
  assert.equal(budgetRejected.rejection_reason, 'risk_budget_exhausted');
  assert.equal(budgetRejected.entry.sizing.ok, false);
  assert.equal(budgetRejected.entry.order, null);
  assert.equal(dumpRowsForTable(budgetRejected, 'orders').length, 0);

  const minRejected = runReplay({
    sizing: buildDefaultSizing({ equity: '0.1' }),
  });
  assert.equal(minRejected.rejection_reason, 'risk_below_min_qty');
  assert.equal(minRejected.entry.sizing.ok, false);
  assert.equal(minRejected.entry.order, null);

  const balanceRejected = runReplay({
    sizing: buildDefaultSizing({ available_balance: '0' }),
  });
  assert.equal(balanceRejected.rejection_reason, 'risk_insufficient_balance');
  assert.equal(balanceRejected.entry.sizing.ok, false);
  assert.equal(balanceRejected.entry.order, null);

  const shortSpot = runReplay({ sizing: buildDefaultSizing() }, {}, true);
  assert.ok(shortSpot.signal);
  assert.equal(shortSpot.rejection_reason, 'short_not_supported');
  assert.equal(shortSpot.entry.sizing.ok, false);
  assert.equal(shortSpot.entry.sizing.reason_code, 'short_not_supported');
  assert.equal(shortSpot.entry.order, null);
  assert.equal(dumpRowsForTable(shortSpot, 'orders').length, 0);
});

test('入场门禁：intent_expired、stale_market_data、time_window_blocked、exchange_rejected 与缺方向报价', () => {
  const expired = runReplay({ submit_offset_seconds: 30 });
  assert.equal(expired.rejection_reason, 'intent_expired');
  assert.equal(expired.entry.order, null);
  assert.equal(expired.state, 'ended');
  assert.equal(expired.conclusion, 'PASS');
  assert.equal(dumpRowsForTable(expired, 'orders').length, 0);

  const stale = runReplay({
    quotes: quotesWith(quotes => {
      quotes[0].event_time = '2026-01-02T00:54:58Z';
    }),
  });
  assert.equal(stale.rejection_reason, 'stale_market_data');
  assert.equal(stale.entry.order, null);
  assert.equal(stale.exits.length, 0);
  assert.equal(dumpRowsForTable(stale, 'orders').length, 0);

  const blocked = runReplay({
    blocks: [
      {
        event_time: '2026-01-02T00:55:00Z',
        blocked: true,
        reason: 'news_window',
        expected_unlock: '2026-01-02T01:00:00Z',
      },
    ],
  });
  assert.equal(blocked.rejection_reason, 'time_window_blocked');
  assert.equal(blocked.entry.order, null);
  assert.equal(dumpRowsForTable(blocked, 'orders').length, 0);
  assert.ok(
    blocked.rule_trace.includes(
      'entry_reject:time_window_blocked:2026-01-02T00:55:01.000Z',
    ),
  );

  const rejected = runReplay({
    quotes: [
      {
        event_time: '2026-01-02T00:55:01Z',
        bid: '95.00',
        ask: '95.01',
        reference_price: '95.01',
        source: 'fixture',
      },
    ],
  });
  assert.equal(rejected.rejection_reason, 'exchange_rejected');
  assert.equal(rejected.entry.order, null);
  assert.equal(dumpRowsForTable(rejected, 'orders').length, 0);

  const missingAsk = runReplay({
    quotes: [
      {
        event_time: '2026-01-02T00:55:01Z',
        bid: '94.69',
        reference_price: '94.69',
        source: 'fixture',
      },
    ],
  });
  assert.equal(missingAsk.rejection_reason, null);
  assert.equal(missingAsk.conclusion, 'NOT RUN');
  assert.equal(missingAsk.state, 'triggered');
  assert.ok(missingAsk.signal);
  assert.equal(missingAsk.entry.order, null);
  assert.equal(missingAsk.entry.quantity, null);
  assert.ok(missingAsk.not_run_reasons.some(item => item.includes('缺少入场可成交方向报价(ask)')));
});

test('入场门禁：既有持仓与未对清意图均 duplicate_intent，不得管理或下单', () => {
  const existingPosition = runReplay(
    {},
    {
      seed({ repository }) {
        repository.upsertPosition(B_SCOPE, {
          mode: 'sandbox',
          account_id: 'acct_issue_55',
          position_id: 'seed-existing',
          instId: 'BTC-USDT',
          base_ccy: 'BTC',
          quote_ccy: 'USDT',
          ownership: 'strategy',
          direction: 'long',
          state: 'open',
          quantity: '0.01000000',
          average_entry_price: '90.00000000',
          realized_pnl: '0',
          margin: '1',
          leverage: '1',
          opened_at: '2026-01-01T00:00:00Z',
          updated_at: '2026-01-01T00:00:00Z',
        });
      },
    },
  );
  assert.equal(existingPosition.rejection_reason, 'duplicate_intent');
  assert.equal(existingPosition.entry.order, null);
  assert.equal(existingPosition.entry.quantity, null);
  assert.equal(existingPosition.exits.length, 0);
  assert.equal(existingPosition.same_bar_stop_first, false);
  assert.equal(dumpRowsForTable(existingPosition, 'orders').length, 0);

  const existingIntent = runReplay(
    {},
    {
      seed({ repository, scope }) {
        repository.ensureOrderIntent(
          scope,
          'seed-intent-only',
          JSON.stringify({ side: 'buy', instId: 'BTC-USDT', reduce_only: false }),
          '2026-01-01T00:00:00Z',
        );
      },
    },
  );
  assert.equal(existingIntent.rejection_reason, 'duplicate_intent');
  assert.equal(existingIntent.entry.order, null);
  assert.equal(existingIntent.exits.length, 0);
  assert.equal(dumpRowsForTable(existingIntent, 'orders').length, 0);
  assert.ok(existingIntent.rule_trace.includes('occupancy:occupied:BTC'));
  assert.ok(
    existingIntent.rule_trace.includes(
      'entry_reject:duplicate_intent:2026-01-02T00:55:01.000Z',
    ),
  );
});

test('成交价来自报价与滑点模型（非信号 close）；保护未确认 fail closed', () => {
  const base = runReplay();
  assert.equal(base.entry.average_price, '94.70000000');
  assert.equal(base.signal.close, '94.6500');
  assert.notEqual(base.entry.average_price, base.signal.close);

  const slipped = runReplay({
    quotes: quotesWith(quotes => {
      quotes[0] = {
        ...quotes[0],
        bid: '94.47',
        ask: '94.60',
        reference_price: '94.60',
        slippage_rate: '0.001',
      };
    }),
  });
  assert.equal(slipped.rejection_reason, null);
  assert.equal(slipped.entry.order.order_state, 'filled');
  assert.equal(slipped.entry.average_price, '94.70000000');
  assert.notEqual(slipped.entry.average_price, slipped.signal.close);
  assert.notEqual(slipped.entry.average_price, '94.60000000');

  const unconfirmed = runReplay({ protection_unconfirmed: true });
  assert.equal(unconfirmed.conclusion, 'NOT RUN');
  assert.equal(unconfirmed.state, 'entry_reconciled');
  assert.equal(unconfirmed.rejection_reason, 'protection_unconfirmed');
  assert.equal(unconfirmed.entry.order.order_state, 'filled');
  assert.equal(unconfirmed.entry.quantity, '0.15800000');
  assert.equal(unconfirmed.entry.protection.state, 'none');
  assert.equal(unconfirmed.entry.gate.allowed, false);
  assert.equal(unconfirmed.exits.length, 0);
  assert.ok(unconfirmed.not_run_reasons.some(item => item.includes('保护未确认')));
});

test('退出：同一报价事件止损先于目标置 same_bar_stop_first；同时到 66.7 直接全平', () => {
  const sameBarStop = runReplay({
    quotes: quotesWith(quotes => {
      quotes.splice(
        1,
        99,
        {
          event_time: '2026-01-02T00:55:30Z',
          bid: '94.80',
          ask: '94.81',
          reference_price: '94.80',
          source: 'fixture',
        },
        {
          event_time: '2026-01-02T00:56:00Z',
          bid: '94.96',
          ask: '94.97',
          reference_price: '94.96',
          source: 'fixture',
        },
        {
          event_time: '2026-01-02T00:56:00Z',
          bid: '95.70',
          ask: '95.71',
          reference_price: '95.70',
          source: 'fixture',
        },
        {
          event_time: '2026-01-02T00:56:00Z',
          bid: '93.90',
          ask: '93.91',
          reference_price: '93.90',
          source: 'fixture',
        },
      );
    }),
  });
  assert.equal(sameBarStop.conclusion, 'PASS');
  assert.equal(sameBarStop.state, 'completed');
  assert.equal(sameBarStop.same_bar_stop_first, true);
  assert.equal(sameBarStop.exits.length, 1);
  assert.equal(sameBarStop.exits[0].kind, 'stop_loss');
  assert.equal(sameBarStop.exits[0].event_time, '2026-01-02T00:56:00Z');
  assert.equal(sameBarStop.exits[0].planned_quantity, '0.15800000');
  assert.equal(sameBarStop.exits[0].confirmed_quantity, '0.15800000');
  assert.equal(sameBarStop.exits[0].close_position, true);
  assert.equal(sameBarStop.exits[0].reduce_only, true);
  assert.equal(sameBarStop.exits[0].order.order_state, 'filled');
  assert.ok(sameBarStop.rule_trace.includes('same_bar_stop_first:2026-01-02T00:56:00Z'));
  assert.equal(sameBarStop.dust.sold_quantity, '0.15800000');

  const simultaneousFinal = runReplay({
    quotes: quotesWith(quotes => {
      quotes.splice(
        1,
        99,
        {
          event_time: '2026-01-02T00:55:30Z',
          bid: '94.80',
          ask: '94.81',
          reference_price: '94.80',
          source: 'fixture',
        },
        {
          event_time: '2026-01-02T00:56:00Z',
          bid: '94.96',
          ask: '94.97',
          reference_price: '94.96',
          source: 'fixture',
        },
        {
          event_time: '2026-01-02T00:56:00Z',
          bid: '95.70',
          ask: '95.71',
          reference_price: '95.70',
          source: 'fixture',
        },
      );
    }),
  });
  assert.equal(simultaneousFinal.conclusion, 'PASS');
  assert.equal(simultaneousFinal.state, 'completed');
  assert.equal(simultaneousFinal.same_bar_stop_first, false);
  assert.equal(simultaneousFinal.exits.length, 1);
  assert.equal(simultaneousFinal.exits[0].kind, 'final_target_66_7');
  assert.equal(simultaneousFinal.exits[0].event_time, '2026-01-02T00:56:00Z');
  assert.equal(simultaneousFinal.exits[0].planned_quantity, '0.15800000');
  assert.equal(simultaneousFinal.exits[0].confirmed_quantity, '0.15800000');
  assert.equal(simultaneousFinal.exits[0].close_position, true);
  assert.equal(simultaneousFinal.dust.sold_quantity, '0.15800000');
  assert.equal(simultaneousFinal.exits.some(exit => exit.kind === 'first_target_38_2'), false);
});

test('退出：部分成交只补缺量、重复报价不重复下单且缩量幂等；部分入场按实际 Q0 减半', () => {
  const partialHalf = runReplay({
    quotes: quotesWith(quotes => {
      quotes.splice(
        1,
        99,
        {
          event_time: '2026-01-02T00:55:30Z',
          bid: '94.96',
          ask: '94.97',
          reference_price: '94.96',
          source: 'fixture',
          fill_plan: [
            {
              quantity: '0.040',
              price_offset_rate: '0',
              fee_rate: '0.0005',
              liquidity: 'taker',
            },
          ],
        },
        {
          event_time: '2026-01-02T00:56:00Z',
          bid: '94.96',
          ask: '94.97',
          reference_price: '94.96',
          source: 'fixture',
        },
        {
          event_time: '2026-01-02T00:56:30Z',
          bid: '94.96',
          ask: '94.97',
          reference_price: '94.96',
          source: 'fixture',
        },
        {
          event_time: '2026-01-02T01:40:00Z',
          bid: '95.70',
          ask: '95.71',
          reference_price: '95.70',
          source: 'fixture',
        },
      );
    }),
  });
  assert.equal(partialHalf.conclusion, 'PASS');
  assert.equal(partialHalf.state, 'completed');
  assert.deepEqual(
    partialHalf.exits.map(exit => exit.kind),
    ['first_target_38_2', 'first_target_38_2', 'final_target_66_7'],
  );
  assert.equal(partialHalf.exits[0].planned_quantity, '0.07900000');
  assert.equal(partialHalf.exits[0].confirmed_quantity, '0.04000000');
  assert.equal(partialHalf.exits[0].order.order_state, 'partially_filled');
  assert.equal(partialHalf.exits[1].planned_quantity, '0.03900000');
  assert.equal(partialHalf.exits[1].confirmed_quantity, '0.03900000');
  assert.equal(partialHalf.exits[1].order.order_state, 'filled');
  assert.equal(partialHalf.exits[2].planned_quantity, '0.07900000');
  assert.equal(partialHalf.exits[2].confirmed_quantity, '0.07900000');
  assert.equal(partialHalf.exits[2].order.order_state, 'filled');
  assert.equal(
    partialHalf.exits.reduce(
      (sum, exit) => sum.add(Decimal.parse(exit.confirmed_quantity)),
      Decimal.ZERO,
    ).toString(),
    '0.15800000',
  );
  assert.equal(dumpRowsForTable(partialHalf, 'orders').length, 4);
  assert.equal(dumpRowsForTable(partialHalf, 'fills').length, 4);
  assert.equal(partialHalf.dust.sold_quantity, '0.15800000');
  assert.equal(partialHalf.dust.remaining_quantity, '0.00000000');
  assert.equal(partialHalf.dust.reconciled, true);

  const partialEntry = runReplay({
    quotes: quotesWith(quotes => {
      quotes[0].fill_plan = [
        {
          quantity: '0.050',
          price_offset_rate: '0',
          fee_rate: '0.0005',
          liquidity: 'taker',
        },
      ];
    }),
  });
  assert.equal(partialEntry.entry.order.order_state, 'partially_filled');
  assert.equal(partialEntry.entry.order.filled_quantity, '0.05000000');
  assert.equal(partialEntry.entry.quantity, '0.05000000');
  assert.equal(partialEntry.entry.average_price, '94.70000000');
  assert.equal(partialEntry.dust.q0, '0.05000000');
  assert.deepEqual(
    partialEntry.exits.map(exit => exit.kind),
    ['first_target_38_2', 'final_target_66_7'],
  );
  assert.equal(partialEntry.exits[0].planned_quantity, '0.02500000');
  assert.equal(partialEntry.exits[0].confirmed_quantity, '0.02500000');
  assert.equal(partialEntry.exits[1].planned_quantity, '0.02500000');
  assert.equal(partialEntry.exits[1].confirmed_quantity, '0.02500000');
  assert.equal(partialEntry.dust.sold_quantity, '0.05000000');
  assert.equal(partialEntry.dust.reconciled, true);
});

test('退出：半仓低于最小量时 38.2% 整仓全平；确认摆动点与 ATR 移动只收紧不放宽；无持仓时限', () => {
  const small = runReplay({
    sizing: buildDefaultSizing({ sub_budget_remaining: '0.095' }),
  });
  assert.equal(small.entry.quantity, '0.00100000');
  assert.equal(small.exits.length, 1);
  assert.equal(small.exits[0].kind, 'first_target_38_2');
  assert.equal(small.exits[0].planned_quantity, '0.00100000');
  assert.equal(small.exits[0].confirmed_quantity, '0.00100000');
  assert.equal(small.exits[0].close_position, true);
  assert.equal(small.exits[0].dust_quantity, '0.00000000');
  assert.equal(small.state, 'completed');
  assert.equal(small.dust.sold_quantity, '0.00100000');
  assert.equal(small.dust.remaining_quantity, '0.00000000');

  const trailCloses = [95.20, 95.30, 95.40, 95.35, 95.23, 95.35, 95.45, 95.55];
  const trailCandles = fiveCandles(
    closes => {
      trailCloses.forEach((value, offset) => {
        closes[299 + offset] = value;
      });
    },
    { slice: 307 },
  );
  const trailQuotes = quotesWith(quotes => {
    quotes[1] = { ...quotes[1], bid: '94.96', ask: '94.97', reference_price: '94.96' };
    quotes[2] = {
      ...quotes[2],
      event_time: '2026-01-02T00:56:00Z',
      bid: '95.50',
      ask: '95.51',
      reference_price: '95.50',
    };
    quotes[3] = {
      ...quotes[3],
      event_time: '2026-01-02T01:40:00Z',
      bid: '95.20',
      ask: '95.21',
      reference_price: '95.20',
    };
    quotes.push({
      event_time: '2026-01-02T01:45:00Z',
      bid: '95.20',
      ask: '95.21',
      reference_price: '95.20',
      source: 'fixture',
    });
  });
  const trailing = runReplay({
    candles: { '5m': trailCandles },
    quotes: trailQuotes,
  });
  assert.equal(trailing.conclusion, 'PASS');
  assert.equal(trailing.state, 'managing_position');
  assert.equal(trailing.exits.length, 1);
  assert.equal(trailing.exits[0].kind, 'first_target_38_2');
  const feeTighten = trailing.trailing_moves.find(
    move => move.source === 'fee_breakeven' && move.applied,
  );
  assert.equal(feeTighten.candidate_price, '94.80000000');
  assert.equal(feeTighten.previous_stop, '93.92000000');
  assert.equal(feeTighten.trigger_price, '94.80000000');
  const swingMove = trailing.trailing_moves.find(
    move => move.source === 'confirmed_swing' && move.applied,
  );
  assert.ok(swingMove);
  assert.equal(swingMove.event_time, '2026-01-02T01:40:00Z');
  assert.equal(swingMove.swing_center_open_time, '2026-01-02T01:15:00Z');
  assert.equal(swingMove.swing_confirm_time, '2026-01-02T01:35:00Z');
  assert.equal(swingMove.previous_stop, '94.80000000');
  assert.equal(swingMove.candidate_price, '94.95000000');
  assert.equal(swingMove.trigger_price, '94.95000000');
  const centerCandle = trailCandles.find(
    candle => candle.open_time === '2026-01-02T01:15:00Z',
  );
  assert.ok(centerCandle);
  const expectedSwingCandidate = roundStopPrice(
    Decimal.parse(centerCandle.low).subtract(
      Decimal.parse(swingMove.atr_5m)
        .multiply(Decimal.parse('0.2'))
        .roundToScale(8, 'half_up'),
    ),
    Decimal.parse(TICK),
    'long',
  ).toString();
  assert.equal(swingMove.candidate_price, expectedSwingCandidate);
  assert.ok(
    Decimal.parse(swingMove.trigger_price).compare(Decimal.parse(swingMove.previous_stop)) > 0,
  );
  const lateFee = trailing.trailing_moves.find(
    move => move.source === 'fee_breakeven' && move.event_time === '2026-01-02T01:45:00Z',
  );
  assert.ok(lateFee);
  assert.equal(lateFee.candidate_price, '94.80000000');
  assert.equal(lateFee.previous_stop, '94.95000000');
  assert.equal(lateFee.applied, false);
  assert.equal(lateFee.decision, 'rejected_would_loosen');
  assert.equal(lateFee.trigger_price, '94.95000000');
  assert.equal(
    trailing.trailing_moves
      .filter(move => move.applied)
      .every(move =>
        Decimal.parse(move.trigger_price).compare(Decimal.parse(move.previous_stop)) > 0,
      ),
    true,
  );
  // 无持仓时限：后续报价事件仍为 managing_position，无时间退出计划。
  assert.equal(
    dumpRowsForTable(trailing, 'exit_plans').every(row => row.time_limit_at === null),
    true,
  );
  assert.equal(trailing.params.max_holding_bars, null);
});

test('无未来函数：截断前缀与追加未来 K 线不改变既有信号与入场决定；新库重复回放 JSON 深相等', () => {
  const full = runReplay();
  // 截断到触发根（index 298）并只保留提交时点报价：信号与入场和完整回放一致。
  const prefix = runReplay({
    candles: { '5m': fiveCandles(undefined, { slice: 299 }) },
    quotes: buildBaseQuotes().slice(0, 1),
  });
  assert.ok(prefix.signal);
  assert.deepEqual(prefix.signal, full.signal);
  assert.deepEqual(prefix.entry.order, full.entry.order);
  assert.equal(prefix.entry.quantity, full.entry.quantity);
  assert.equal(prefix.entry.average_price, full.entry.average_price);
  assert.equal(prefix.state, 'entry_reconciled');

  // 追加未来大幅波动 K 线：触发决定不变。
  const extendedCloses = [
    ...buildBaseFiveMinuteCloses(),
    ...Array.from({ length: 30 }, (_, index) => (index % 2 === 0 ? 75 : 125)),
  ];
  const extended = runReplay({
    candles: { '5m': buildBFiveMinuteCandles({ closes: extendedCloses }) },
  });
  assert.deepEqual(extended.signal, full.signal);
  assert.deepEqual(extended.entry.order, full.entry.order);
  assert.equal(extended.entry.average_price, full.entry.average_price);

  // 同一输入、同一快照、各自新 SQLite 库：输出（含 database_dump）JSON 深相等。
  const first = runReplay();
  const second = runReplay();
  assert.deepEqual(first, second);
  assert.equal(JSON.stringify(first), JSON.stringify(second));
});
