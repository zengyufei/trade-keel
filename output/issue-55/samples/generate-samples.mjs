#!/usr/bin/env node
/**
 * Issue #55 / REQ-T4-01 受控合成样本重算脚本（无网络、无真实账户/凭证）。
 *
 * 运行方式（仓库根目录，先完成 apps/desktop 构建且其离线依赖可用）：
 *   node output/issue-55/samples/generate-samples.mjs
 *
 * 输出：本目录下 sample-*.json 与 indicators-snapshot.json、params-and-owner-gate.json。
 * 所有回放均使用全新临时 SQLite 库，输入为 strategy-b-fixtures.mjs 的合成 K 线/报价，
 * 输出为 StrategyBReplayOutput 原样 JSON 与脚本内同步断言的摘要。
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  Decimal,
  STRATEGY_B_PARAMETER_STATUS,
  STRATEGY_B_RESEARCH_PARAMS_V01,
  STRATEGY_B_RULE_VERSION,
  STRATEGY_B_SEMANTICS_VERSION,
  STRATEGY_B_SNAPSHOT_ID,
  computeStrategyBIndicators,
  computeStrategyBSnapshotId,
  evaluateOwnerDecision,
  replayStrategyBV01,
} from '../../../apps/desktop/dist/trade/index.js';
import {
  cleanupReplayDatabases,
  withReplayDatabase,
} from '../../../apps/desktop/test/replay-helpers.mjs';
import {
  B_DAY_MS,
  B_SCOPE,
  B_START_MS,
  buildBOneHourCandles,
  buildBaseFiveMinuteCloses,
  buildBaseQuotes,
  buildBFiveMinuteCandles,
  buildCandleB,
  buildDefaultSizing,
  buildStrategyBFixture,
  buildStrategyBShortFixture,
} from '../../../apps/desktop/test/strategy-b-fixtures.mjs';

const OUT_DIR = path.dirname(fileURLToPath(import.meta.url));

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

function dumpRowsForTable(output, tableName) {
  return output.database_dump
    .filter(entry => entry.table === tableName)
    .map(entry => entry.row);
}

const samples = [];

function addReplaySample({
  id,
  title,
  scenario,
  input_summary,
  overrides = {},
  dbOptions = {},
  short = false,
  check,
  extra = {},
}) {
  const output = runReplay(overrides, dbOptions, short);
  const assertions = check(output);
  samples.push({
    sample_id: id,
    title,
    scenario,
    input_summary,
    assertions,
    output,
    ...extra,
  });
}

const BASE_INPUT =
  '5m 340 根合成 K 线（P=270 摆动低点 95.0，N=294 新低 94.0 确认于 297）；1h 284 根常量 99–101；1d 前一日（UTC Jan 1）low=94.5/high=105.0；4 条合成报价（首条 ask=94.70）';
const SHORT_INPUT =
  '做空镜像：200 − 价格；5m/1h/1d 同向镜像为顶背离；永续 BTC-USDT-SWAP 与 perp sizing；4 条镜像报价（首条 bid=105.30）';

/* ------------------------- 基础多空与关键区来源 ------------------------- */

addReplaySample({
  id: 'S01-long-base',
  title: '基础做多回放：规则链、关键区、Fib、入场与 38.2/66.7 退出',
  scenario: 'long_base',
  input_summary: BASE_INPUT,
  check(out) {
    assert.equal(out.conclusion, 'PASS');
    assert.equal(out.rule_version, STRATEGY_B_RULE_VERSION);
    assert.equal(out.snapshot_id, STRATEGY_B_SNAPSHOT_ID);
    assert.deepEqual(out.parameter_status, STRATEGY_B_PARAMETER_STATUS);
    assert.deepEqual(out.params, STRATEGY_B_RESEARCH_PARAMS_V01);
    assert.equal(out.signal.signal_grade, 'macd_plus_rsi_volume');
    assert.equal(out.signal.zone.source, 'previous_utc_day_low');
    assert.equal(out.signal.fib_anchor_a, '96.45000000');
    assert.equal(out.signal.fib_anchor_b, '94.00000000');
    assert.equal(out.signal.fib_38_2, '94.93590000');
    assert.equal(out.signal.target_38_2, '94.94000000');
    assert.equal(out.signal.stop_price, '93.92000000');
    assert.equal(out.entry.order.order_state, 'filled');
    assert.equal(out.entry.quantity, '0.15800000');
    assert.equal(out.entry.average_price, '94.70000000');
    assert.notEqual(out.entry.average_price, out.signal.close);
    assert.deepEqual(
      out.exits.map(exit => exit.kind),
      ['first_target_38_2', 'final_target_66_7'],
    );
    assert.equal(out.exits[0].confirmed_quantity, '0.07900000');
    assert.equal(out.exits[1].confirmed_quantity, '0.07900000');
    assert.equal(out.dust.reconciled, true);
    assert.equal(out.params.max_holding_bars, null);
    assert.equal(out.state, 'completed');
    return {
      conclusion: out.conclusion,
      state: out.state,
      snapshot_id: out.snapshot_id,
      signal_grade: out.signal.signal_grade,
      zone_source: out.signal.zone.source,
      entry_average_price_from_quote: out.entry.average_price,
      signal_close: out.signal.close,
      exits: out.exits.map(exit => ({
        kind: exit.kind,
        confirmed_quantity: exit.confirmed_quantity,
      })),
      dust_reconciled: out.dust.reconciled,
    };
  },
});

addReplaySample({
  id: 'S02-short-mirror',
  title: '做空镜像：顶背离、关键区镜像、锚点镜像与永续 Q0 全平',
  scenario: 'short_mirror',
  input_summary: SHORT_INPUT,
  short: true,
  check(out) {
    assert.equal(out.conclusion, 'PASS');
    assert.equal(out.signal.direction, 'short');
    assert.equal(out.signal.zone.source, 'previous_utc_day_high');
    assert.equal(out.signal.macd_divergence.direction, 'top');
    assert.equal(out.signal.fib_anchor_a, '103.55000000');
    assert.equal(out.signal.fib_anchor_b, '106.00000000');
    assert.equal(
      Decimal.parse(out.signal.fib_anchor_a).add(Decimal.parse('96.45')).toString(),
      '200.00000000',
    );
    assert.equal(out.entry.average_price, '105.30000000');
    assert.notEqual(out.entry.average_price, out.signal.close);
    assert.equal(out.dust.reconciled, true);
    return {
      conclusion: out.conclusion,
      direction: out.signal.direction,
      zone_source: out.signal.zone.source,
      divergence_direction: out.signal.macd_divergence.direction,
      fib_anchor_a: out.signal.fib_anchor_a,
      fib_anchor_b: out.signal.fib_anchor_b,
      entry_average_price: out.entry.average_price,
      exits: out.exits.map(exit => ({
        kind: exit.kind,
        confirmed_quantity: exit.confirmed_quantity,
      })),
    };
  },
});

addReplaySample({
  id: 'S03-key-zone-1h-swing',
  title: '关键区：1h 已确认摆动低点来源、±0.25×ATR 冻结与多区距离选择',
  scenario: 'key_zone_1h_confirmed_swing',
  input_summary:
    '5m/1d 同基础样本；1h 在 index 270（2026-01-01T15:00–16:00Z）合成摆动低点 low=94.40，确认于 2026-01-01T19:00Z，ATR(14,1h)=1.67391032',
  overrides: { candles: { '1h': oneHourSwingLow() } },
  check(out) {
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
    return {
      source: zone.source,
      timeframe: zone.timeframe,
      available_at: zone.available_at,
      center_price: zone.center_price,
      atr_1h: zone.atr_1h,
      lower: zone.lower,
      upper: zone.upper,
      selection: '新极值 94.0 同时落入 1h 摆动区与前一 UTC 日区时，按更近中心选 1h 摆动区',
    };
  },
});

addReplaySample({
  id: 'S04-key-zone-1h-before-confirm',
  title: '关键区：1h 摆动点确认前不可用',
  scenario: 'key_zone_1h_unconfirmed',
  input_summary:
    '同 S03，但 1h K 线截断到 index 272（2026-01-01T18:00Z 收盘），摆动低点右侧 3 根尚未全部收盘',
  overrides: { candles: { '1h': oneHourSwingLow().slice(0, 273) } },
  check(out) {
    assert.equal(out.signal, null);
    assert.equal(
      out.rule_trace.some(item => item.includes(':confirmed_swing_low:1h:')),
      false,
    );
    assert.ok(out.rule_trace.includes('zone:none:2026-01-02T00:35:00Z'));
    return {
      signal: out.signal,
      confirmed_swing_low_1h_trace_absent: true,
      zone_trace: 'zone:none:2026-01-02T00:35:00Z',
    };
  },
});

addReplaySample({
  id: 'S05-key-zone-1d-swing-long',
  title: '关键区：1d 已确认摆动低点来源（做多）',
  scenario: 'key_zone_1d_confirmed_swing_long',
  input_summary:
    '5m/1h 同基础样本；1d 由 2025-12-26 至 2026-01-01 共 7 根合成日线，中心 2025-12-29 low=94.0，两侧低点严格更高，确认于 2026-01-02T00:00Z',
  overrides: { candles: { '1d': oneDaySwingLow() } },
  check(out) {
    const zone = out.signal.zone;
    assert.equal(zone.source, 'confirmed_swing_low');
    assert.equal(zone.timeframe, '1d');
    assert.equal(zone.source_time, '2025-12-30T00:00:00Z');
    assert.equal(zone.confirm_time, '2026-01-02T00:00:00Z');
    assert.equal(zone.available_at, '2026-01-02T00:00:00Z');
    assert.equal(zone.center_price, '94.00000000');
    assert.equal(zone.lower, '93.50000000');
    assert.equal(zone.upper, '94.50000000');
    return {
      source: zone.source,
      timeframe: zone.timeframe,
      source_time: zone.source_time,
      confirm_time: zone.confirm_time,
      center_price: zone.center_price,
      lower: zone.lower,
      upper: zone.upper,
    };
  },
});

addReplaySample({
  id: 'S06-key-zone-1d-swing-short',
  title: '关键区：1d 已确认摆动高点来源（做空镜像）',
  scenario: 'key_zone_1d_confirmed_swing_short',
  input_summary: '同 S05 的 1d 序列，经 200 − 价格镜像并切换 short/perp 后回放',
  overrides: { candles: { '1d': oneDaySwingLow() } },
  short: true,
  check(out) {
    const zone = out.signal.zone;
    assert.equal(zone.source, 'confirmed_swing_high');
    assert.equal(zone.timeframe, '1d');
    assert.equal(zone.center_price, '106.00000000');
    assert.equal(zone.lower, '105.50000000');
    assert.equal(zone.upper, '106.50000000');
    return {
      source: zone.source,
      timeframe: zone.timeframe,
      center_price: zone.center_price,
      lower: zone.lower,
      upper: zone.upper,
    };
  },
});

addReplaySample({
  id: 'S07-key-zone-direction-filter',
  title: '关键区：做多忽略 1d 已确认摆动高点（方向过滤）',
  scenario: 'key_zone_direction_filter',
  input_summary:
    '5m/1h 同基础样本；1d 仅合成 1d 已确认摆动高点（中心 high=94.0，两侧高点更低），前一日 low=80.0 不在 94.0 附近',
  overrides: { candles: { '1d': oneDaySwingHighOnly() } },
  check(out) {
    assert.equal(out.signal, null);
    assert.equal(out.conclusion, 'PASS');
    assert.equal(out.decision_reasons.includes('no_confirmed_extreme_in_key_zone'), true);
    assert.equal(
      out.rule_trace.some(item => item.includes(':confirmed_swing_high:1d:')),
      false,
    );
    return {
      signal: out.signal,
      decision_reason: 'no_confirmed_extreme_in_key_zone',
      confirmed_swing_high_1d_trace_absent: true,
    };
  },
});

/* ------------------------- 摆动点时序 ------------------------- */

addReplaySample({
  id: 'S08-swing-before-confirm',
  title: '摆动点：右侧第 3 根收盘前不确认，不形成 setup',
  scenario: 'swing_before_confirm',
  input_summary: '基础 5m 合成 K 线截断到 index 296（2026-01-02T00:40Z 收盘），新低尚未确认',
  overrides: { candles: { '5m': fiveCandles(undefined, { slice: 297 }) }, quotes: [] },
  check(out) {
    assert.equal(out.signal, null);
    assert.equal(out.decision_reasons.includes('waiting_trigger'), false);
    assert.equal(
      out.rule_trace.some(item => item.startsWith('swing_confirm:5m:low:2026-01-02T00:30:00Z:')),
      false,
    );
    return {
      signal: out.signal,
      waiting_trigger: false,
      setup_confirm_trace_absent: true,
    };
  },
});

addReplaySample({
  id: 'S09-swing-after-confirm',
  title: '摆动点：右侧第 3 根收盘确认后形成等待触发 setup',
  scenario: 'swing_after_confirm',
  input_summary: '基础 5m 合成 K 线截断到 index 297（2026-01-02T00:50Z 收盘）',
  overrides: { candles: { '5m': fiveCandles(undefined, { slice: 298 }) }, quotes: [] },
  check(out) {
    assert.equal(out.signal, null);
    assert.equal(out.decision_reasons.includes('waiting_trigger'), true);
    assert.ok(
      out.rule_trace.includes(
        'swing_confirm:5m:low:2026-01-02T00:30:00Z:2026-01-02T00:50:00Z',
      ),
    );
    assert.ok(out.rule_trace.includes('setup_confirm:2026-01-02T00:50:00Z'));
    return {
      signal: out.signal,
      waiting_trigger: true,
      swing_confirm: '2026-01-02T00:50:00Z',
      setup_confirm: '2026-01-02T00:50:00Z',
    };
  },
});

/* ------------------------- 背离、等级与量边界 ------------------------- */

addReplaySample({
  id: 'S10-divergence-equal-price',
  title: '背离：前后极值价格相等不算',
  scenario: 'divergence_price_equal',
  input_summary: '基础 5m 样本把 P=270 的 low 改为 94.00，与 N=294 的 low=94.00 相等；截断至 299 根',
  overrides: {
    candles: {
      '5m': fiveCandles(undefined, { mutate: { 270: { low: '94.00' } }, slice: 299 }),
    },
  },
  check(out) {
    assert.equal(out.signal, null);
    assert.equal(out.decision_reasons.includes('no_macd_divergence'), true);
    assert.ok(
      out.rule_trace.some(
        item => item.includes('divergence_bottom:') && item.includes('price=false:dif=true'),
      ),
    );
    return {
      signal: out.signal,
      decision_reason: 'no_macd_divergence',
      trace_flag: 'price=false:dif=true',
    };
  },
});

addReplaySample({
  id: 'S11-no-macd-rsi-volume-satisfied',
  title: '背离：RSI 与量都满足但无 MACD 背离，不得形成 setup/入场',
  scenario: 'divergence_no_macd',
  input_summary:
    '基础 5m 样本将 index 264–269 收盘各抬高 0.4，使底部 DIF 不满足；RSI 与量仍满足；截断至 298 根',
  overrides: {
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
  },
  check(out) {
    assert.equal(out.signal, null);
    assert.equal(out.entry.order, null);
    assert.equal(out.exits.length, 0);
    assert.equal(out.decision_reasons.includes('no_macd_divergence'), true);
    assert.equal(out.decision_reasons.includes('rsi_divergence_absent'), false);
    assert.equal(out.decision_reasons.includes('volume_weakening_absent'), false);
    assert.ok(
      out.rule_trace.some(
        item => item.includes('divergence_bottom:') && item.includes('price=true:dif=false'),
      ),
    );
    return {
      signal: out.signal,
      entry_order: out.entry.order,
      exits: out.exits.length,
      decision_reason: 'no_macd_divergence',
      rsi_and_volume_not_absent: true,
      trace_flag: 'price=true:dif=false',
    };
  },
});

addReplaySample({
  id: 'S12-grade-macd-rsi-volume-boundary-900',
  title: '等级：量 900 = 0.9×1000 中位数不算减弱，等级降为 macd_plus_rsi',
  scenario: 'grade_volume_strict_boundary',
  input_summary: '基础 5m 样本把 N=294 成交量改为 900，其余 1000；20 根中位数=1000，阈值=900',
  overrides: {
    candles: { '5m': fiveCandles(undefined, { volumeOverrides: { 294: '900' } }) },
  },
  check(out) {
    assert.equal(out.signal.signal_grade, 'macd_plus_rsi');
    assert.equal(out.signal.volume_weakening.satisfied, false);
    assert.equal(out.signal.volume_weakening.new_volume, '900.00000000');
    assert.equal(out.signal.volume_weakening.median_20, '1000.00000000');
    assert.equal(out.signal.volume_weakening.threshold, '900.00000000');
    assert.equal(out.decision_reasons.includes('volume_weakening_absent'), true);
    assert.equal(out.decision_reasons.includes('rsi_divergence_absent'), false);
    return {
      signal_grade: out.signal.signal_grade,
      volume_satisfied: out.signal.volume_weakening.satisfied,
      new_volume: out.signal.volume_weakening.new_volume,
      median_20: out.signal.volume_weakening.median_20,
      threshold: out.signal.volume_weakening.threshold,
    };
  },
});

addReplaySample({
  id: 'S13-grade-macd-volume',
  title: '等级：RSI 不满足、量减弱满足 → macd_plus_volume',
  scenario: 'grade_macd_plus_volume',
  input_summary: '基础 5m 样本把 index 290–293 收盘改为高位平台使底部 RSI 不背离；成交量保持 1000 中 294=800',
  overrides: { candles: { '5m': rsiFailCandles() } },
  check(out) {
    assert.equal(out.signal.signal_grade, 'macd_plus_volume');
    assert.equal(out.signal.rsi_divergence.satisfied, false);
    assert.equal(out.signal.volume_weakening.satisfied, true);
    assert.equal(out.decision_reasons.includes('rsi_divergence_absent'), true);
    assert.equal(out.decision_reasons.includes('volume_weakening_absent'), false);
    return {
      signal_grade: out.signal.signal_grade,
      rsi_satisfied: out.signal.rsi_divergence.satisfied,
      volume_satisfied: out.signal.volume_weakening.satisfied,
    };
  },
});

addReplaySample({
  id: 'S14-grade-macd-only-950',
  title: '等级：RSI 不满足、量 950 > 900 阈值也不减弱 → macd_only',
  scenario: 'grade_macd_only',
  input_summary:
    '同 S13 的 RSI 不背离 K 线，同时把 N=294 成交量改为 950（中位数 1000，阈值 900，950 严格不大于边界）',
  overrides: { candles: { '5m': rsiFailCandles({ 294: '950' }) } },
  check(out) {
    assert.equal(out.signal.signal_grade, 'macd_only');
    assert.equal(out.signal.rsi_divergence.satisfied, false);
    assert.equal(out.signal.volume_weakening.satisfied, false);
    assert.equal(out.signal.macd_divergence.satisfied, true);
    assert.equal(out.decision_reasons.includes('rsi_divergence_absent'), true);
    assert.equal(out.decision_reasons.includes('volume_weakening_absent'), true);
    return {
      signal_grade: out.signal.signal_grade,
      macd_satisfied: out.signal.macd_divergence.satisfied,
      rsi_satisfied: out.signal.rsi_divergence.satisfied,
      volume_satisfied: out.signal.volume_weakening.satisfied,
      new_volume: out.signal.volume_weakening.new_volume,
    };
  },
});

/* ------------------------- Fibonacci 触发与失效 ------------------------- */

addReplaySample({
  id: 'S15-fib-wick-no-trigger',
  title: 'Fibonacci：影线穿越 23.6% 但收盘未穿越不触发',
  scenario: 'fib_wick_only',
  input_summary:
    '基础 5m 样本 bar 298 改为 open=94.45/high=94.90/low=94.40/close=94.45（阈值 94.5782），截断至 299 根，无报价',
  overrides: {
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
  },
  check(out) {
    assert.equal(out.signal, null);
    assert.equal(out.invalidation, null);
    assert.equal(out.state, 'waiting_trigger');
    assert.equal(out.decision_reasons.includes('waiting_trigger'), true);
    assert.equal(out.rule_trace.some(item => item.startsWith('signal:')), false);
    return {
      signal: out.signal,
      invalidation: out.invalidation,
      state: out.state,
      trigger_threshold: '94.57820000',
      bar_298: { high: '94.90', close: '94.45' },
    };
  },
});

addReplaySample({
  id: 'S16-fib-wait12-trigger',
  title: 'Fibonacci：第 12 根收盘穿越 23.6% 可触发并入场',
  scenario: 'fib_wait12_trigger',
  input_summary:
    '基础 5m 样本 index 298–308 收盘 94.5，index 309 收盘 94.60 穿越阈值 94.5782；截断至 310 根；提交时点报价 ask=94.61',
  overrides: {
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
  },
  check(out) {
    assert.ok(out.signal);
    assert.equal(out.signal.trigger_index, 309);
    assert.equal(out.signal.wait_bar_index, 12);
    assert.equal(out.signal.close, '94.6000');
    assert.equal(out.entry.order.order_state, 'filled');
    assert.equal(out.entry.average_price, '94.61000000');
    assert.notEqual(out.entry.average_price, out.signal.close);
    return {
      wait_bar_index: out.signal.wait_bar_index,
      trigger_index: out.signal.trigger_index,
      trigger_threshold: out.signal.trigger_threshold,
      signal_close: out.signal.close,
      entry_average_price_from_quote: out.entry.average_price,
    };
  },
});

addReplaySample({
  id: 'S17-invalidation-wait-timeout-13',
  title: '失效：等待第 13 根超时前触，不触发',
  scenario: 'invalidated_wait_timeout',
  input_summary:
    '基础 5m 样本 index 298–309 收盘 94.5，index 310 才收盘 94.60；截断至 311 根，无报价',
  overrides: {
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
  },
  check(out) {
    assert.equal(out.signal, null);
    assert.equal(out.state, 'invalidated');
    assert.equal(out.invalidation.type, 'invalidated_wait_timeout');
    assert.equal(out.invalidation.bar_index, 309);
    assert.equal(out.invalidation.time, '2026-01-02T01:50:00Z');
    assert.equal(out.rule_trace.some(item => item.startsWith('signal:')), false);
    return {
      signal: out.signal,
      state: out.state,
      invalidation: out.invalidation,
    };
  },
});

addReplaySample({
  id: 'S18-invalidation-new-extreme-before-trigger',
  title: '失效：同根再创新极值且收盘越过触发线，失效先于触发',
  scenario: 'invalidated_new_extreme_same_bar',
  input_summary:
    '基础 5m 样本 bar 298 同时 low=93.90 < 前极值 94.0 且 close=94.60 > 阈值 94.5782，无报价',
  overrides: {
    candles: {
      '5m': fiveCandles(undefined, {
        mutate: {
          298: { open: '94.45', high: '94.70', low: '93.90', close: '94.60' },
        },
      }),
    },
    quotes: [],
  },
  check(out) {
    assert.equal(out.signal, null);
    assert.equal(out.state, 'invalidated');
    assert.equal(out.invalidation.type, 'invalidated_new_extreme');
    assert.equal(out.invalidation.bar_index, 298);
    assert.equal(out.rule_trace.some(item => item.startsWith('signal:')), false);
    return {
      signal: out.signal,
      state: out.state,
      invalidation: out.invalidation,
      invalidation_precedes_trigger: true,
    };
  },
});

addReplaySample({
  id: 'S19-invalidation-left-key-zone',
  title: '失效：收盘离开关键区超过 1×ATR(14,1h)',
  scenario: 'invalidated_left_key_zone',
  input_summary:
    '基础 5m 样本 bar 298 改为 close=91.50，低于关键区下界 94.0 − 1×ATR(14,1h)=92.0，无报价',
  overrides: {
    candles: {
      '5m': fiveCandles(undefined, {
        mutate: {
          298: { open: '94.45', high: '94.55', low: '91.40', close: '91.50' },
        },
      }),
    },
    quotes: [],
  },
  check(out) {
    assert.equal(out.signal, null);
    assert.equal(out.state, 'invalidated');
    assert.equal(out.invalidation.type, 'invalidated_left_key_zone');
    assert.equal(out.invalidation.bar_index, 298);
    assert.equal(out.rule_trace.some(item => item.startsWith('signal:')), false);
    return {
      signal: out.signal,
      state: out.state,
      invalidation: out.invalidation,
      zone_lower_minus_1atr: '92.00000000',
    };
  },
});

addReplaySample({
  id: 'S20-invalidation-rescan-second-setup',
  title: '失效后继续扫描并确认第二个 setup，触发后因缺报价 NOT RUN',
  scenario: 'invalidation_then_second_setup',
  input_summary:
    '基础 5m 样本 index 298–309 收盘 94.5（第 13 根失效），310–316 继续下探至 low=93.6 并在 316 收盘 94.0 穿越新阈值；1h 常量 95–105（ATR=10）',
  overrides: {
    candles: {
      '5m': fiveCandles(
        closes => {
          for (let index = 298; index <= 309; index += 1) {
            closes[index] = 94.5;
          }
          closes[310] = 94.3;
          closes[311] = 94.1;
          closes[312] = 93.8;
          closes[313] = 93.8;
          closes[314] = 93.82;
          closes[315] = 93.84;
          closes[316] = 94.0;
        },
        { slice: 317 },
      ),
      '1h': buildBOneHourCandles().map(candle => ({
        ...candle,
        open: '100.00',
        high: '105.00',
        low: '95.00',
        close: '100.00',
      })),
    },
    quotes: [],
  },
  check(out) {
    assert.equal(out.invalidation.type, 'invalidated_wait_timeout');
    assert.ok(out.signal);
    assert.equal(out.signal.setup_confirm_time, '2026-01-02T02:20:00Z');
    assert.equal(out.signal.previous_extreme.price, '94.00000000');
    assert.equal(out.signal.new_extreme.price, '93.60000000');
    assert.equal(out.signal.trigger_index, 316);
    assert.equal(out.signal.wait_bar_index, 1);
    assert.equal(out.conclusion, 'NOT RUN');
    assert.equal(out.state, 'triggered');
    const invalidateIndex = out.rule_trace.indexOf(
      'invalidate:invalidated_wait_timeout:2026-01-02T01:50:00Z',
    );
    const secondSetupIndex = out.rule_trace.lastIndexOf('setup_confirm:2026-01-02T02:20:00Z');
    assert.ok(secondSetupIndex > invalidateIndex);
    return {
      conclusion: out.conclusion,
      state: out.state,
      first_invalidation: out.invalidation,
      second_setup_confirm_time: out.signal.setup_confirm_time,
      second_new_extreme: out.signal.new_extreme.price,
      trigger_index: out.signal.trigger_index,
      not_run_reasons: out.not_run_reasons,
    };
  },
});

/* ------------------------- 入场风控与门禁 ------------------------- */

addReplaySample({
  id: 'S21-entry-risk-stop-too-wide',
  title: '入场风控：止损距离 >1% 返回 risk_stop_too_wide 且无数量/订单',
  scenario: 'risk_stop_too_wide',
  input_summary:
    '基础 5m 样本 bar 298 收盘 95.30（high=95.50）拉高入场价，同时 index 285 high=99.00 使止损距离超过入场价 1%',
  overrides: {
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
  },
  check(out) {
    assert.ok(out.signal);
    assert.ok(Decimal.parse(out.signal.stop_distance_ratio).compare(Decimal.parse('0.01')) > 0);
    assert.equal(out.rejection_reason, 'risk_stop_too_wide');
    assert.equal(out.entry.sizing.ok, false);
    assert.equal(out.entry.quantity, null);
    assert.equal(out.entry.order, null);
    assert.equal(dumpRowsForTable(out, 'orders').length, 0);
    return {
      rejection_reason: out.rejection_reason,
      stop_distance_ratio: out.signal.stop_distance_ratio,
      entry_quantity: out.entry.quantity,
      entry_order: out.entry.order,
      orders_rows: 0,
    };
  },
});

addReplaySample({
  id: 'S22-sizing-default-0.5pct',
  title: '入场 sizing：默认 0.5%×E 且夹具传入 1% 不得覆盖快照参数',
  scenario: 'sizing_default_risk_rate',
  input_summary:
    '基础样本；sizing 传入 single_trade_risk_rate=0.01、sub_budget_remaining/total_risk_remaining=100000、equity=1000',
  overrides: {
    sizing: buildDefaultSizing({
      sub_budget_remaining: '100000',
      total_risk_remaining: '100000',
      single_trade_risk_rate: '0.01',
    }),
  },
  check(out) {
    assert.equal(out.rejection_reason, null);
    assert.equal(out.entry.sizing.ok, true);
    assert.equal(
      out.entry.sizing.budget_breakdown.single_trade_risk_rate,
      '0.00500000',
    );
    assert.equal(out.entry.sizing.budget_breakdown.single_trade_risk_limit, '5.00000000');
    assert.equal(out.entry.sizing.budget_breakdown.binding_constraint, 'single_trade_risk');
    assert.equal(out.entry.quantity, '4.95900000');
    return {
      rejection_reason: out.rejection_reason,
      single_trade_risk_rate: out.entry.sizing.budget_breakdown.single_trade_risk_rate,
      single_trade_risk_limit: out.entry.sizing.budget_breakdown.single_trade_risk_limit,
      binding_constraint: out.entry.sizing.budget_breakdown.binding_constraint,
      quantity: out.entry.quantity,
    };
  },
});

addReplaySample({
  id: 'S23-sizing-reject-budget',
  title: '入场 sizing：子预算为 0 沿用既有 risk_budget_exhausted',
  scenario: 'sizing_budget_exhausted',
  input_summary: '基础样本；sizing.sub_budget_remaining=0',
  overrides: { sizing: buildDefaultSizing({ sub_budget_remaining: '0' }) },
  check(out) {
    assert.equal(out.rejection_reason, 'risk_budget_exhausted');
    assert.equal(out.entry.sizing.ok, false);
    assert.equal(out.entry.order, null);
    assert.equal(dumpRowsForTable(out, 'orders').length, 0);
    return {
      rejection_reason: out.rejection_reason,
      sizing_reason_code: out.entry.sizing.reason_code,
      entry_order: out.entry.order,
    };
  },
});

addReplaySample({
  id: 'S24-sizing-reject-min-qty',
  title: '入场 sizing：权益过小低于最小数量沿用 risk_below_min_qty',
  scenario: 'sizing_below_min_qty',
  input_summary: '基础样本；sizing.equity=0.1',
  overrides: { sizing: buildDefaultSizing({ equity: '0.1' }) },
  check(out) {
    assert.equal(out.rejection_reason, 'risk_below_min_qty');
    assert.equal(out.entry.sizing.ok, false);
    assert.equal(out.entry.order, null);
    return {
      rejection_reason: out.rejection_reason,
      sizing_reason_code: out.entry.sizing.reason_code,
      entry_order: out.entry.order,
    };
  },
});

addReplaySample({
  id: 'S25-sizing-reject-balance',
  title: '入场 sizing：可用余额为 0 沿用 risk_insufficient_balance',
  scenario: 'sizing_insufficient_balance',
  input_summary: '基础样本；sizing.available_balance=0',
  overrides: { sizing: buildDefaultSizing({ available_balance: '0' }) },
  check(out) {
    assert.equal(out.rejection_reason, 'risk_insufficient_balance');
    assert.equal(out.entry.sizing.ok, false);
    assert.equal(out.entry.order, null);
    return {
      rejection_reason: out.rejection_reason,
      sizing_reason_code: out.entry.sizing.reason_code,
      entry_order: out.entry.order,
    };
  },
});

addReplaySample({
  id: 'S26-short-spot-not-supported',
  title: '入场 sizing：现货做空返回 short_not_supported',
  scenario: 'short_spot_not_supported',
  input_summary: SHORT_INPUT + '；但 sizing 保持 spot 产品',
  short: true,
  overrides: { sizing: buildDefaultSizing() },
  check(out) {
    assert.ok(out.signal);
    assert.equal(out.rejection_reason, 'short_not_supported');
    assert.equal(out.entry.sizing.ok, false);
    assert.equal(out.entry.order, null);
    assert.equal(dumpRowsForTable(out, 'orders').length, 0);
    return {
      rejection_reason: out.rejection_reason,
      sizing_reason_code: out.entry.sizing.reason_code,
      entry_order: out.entry.order,
    };
  },
});

addReplaySample({
  id: 'S27-gate-intent-expired',
  title: '入场门禁：提交偏移 30 秒返回 intent_expired',
  scenario: 'gate_intent_expired',
  input_summary: '基础样本；submit_offset_seconds=30（达到 30 秒过期阈值）',
  overrides: { submit_offset_seconds: 30 },
  check(out) {
    assert.equal(out.rejection_reason, 'intent_expired');
    assert.equal(out.entry.order, null);
    assert.equal(out.state, 'ended');
    assert.equal(dumpRowsForTable(out, 'orders').length, 0);
    return {
      rejection_reason: out.rejection_reason,
      entry_order: out.entry.order,
      orders_rows: 0,
    };
  },
});

addReplaySample({
  id: 'S28-gate-stale-market-data',
  title: '入场门禁：提交时点报价超过 2 秒新鲜度返回 stale_market_data',
  scenario: 'gate_stale_market_data',
  input_summary: '基础样本；首条报价 event_time 改为 2026-01-02T00:54:58Z（距提交 00:55:01 已 3 秒）',
  overrides: {
    quotes: quotesWith(quotes => {
      quotes[0].event_time = '2026-01-02T00:54:58Z';
    }),
  },
  check(out) {
    assert.equal(out.rejection_reason, 'stale_market_data');
    assert.equal(out.entry.order, null);
    assert.equal(out.exits.length, 0);
    assert.equal(dumpRowsForTable(out, 'orders').length, 0);
    return {
      rejection_reason: out.rejection_reason,
      entry_order: out.entry.order,
      orders_rows: 0,
    };
  },
});

addReplaySample({
  id: 'S29-gate-time-window-blocked',
  title: '入场门禁：时间窗口阻塞返回 time_window_blocked',
  scenario: 'gate_time_window_blocked',
  input_summary: '基础样本；blocks 在 2026-01-02T00:55:00Z 设 blocked=true（reason=news_window）',
  overrides: {
    blocks: [
      {
        event_time: '2026-01-02T00:55:00Z',
        blocked: true,
        reason: 'news_window',
        expected_unlock: '2026-01-02T01:00:00Z',
      },
    ],
  },
  check(out) {
    assert.equal(out.rejection_reason, 'time_window_blocked');
    assert.equal(out.entry.order, null);
    assert.equal(dumpRowsForTable(out, 'orders').length, 0);
    assert.ok(
      out.rule_trace.includes('entry_reject:time_window_blocked:2026-01-02T00:55:01.000Z'),
    );
    return {
      rejection_reason: out.rejection_reason,
      entry_order: out.entry.order,
      rule_trace_entry: 'entry_reject:time_window_blocked:2026-01-02T00:55:01.000Z',
    };
  },
});

addReplaySample({
  id: 'S30-gate-missing-direction-quote',
  title: '入场门禁：缺可成交方向报价时 NOT RUN，不得下单价量',
  scenario: 'gate_missing_ask_quote',
  input_summary: '基础样本；仅保留首条报价并移除 ask 字段（做多缺 ask）',
  overrides: {
    quotes: [
      {
        event_time: '2026-01-02T00:55:01Z',
        bid: '94.69',
        reference_price: '94.69',
        source: 'fixture',
      },
    ],
  },
  check(out) {
    assert.equal(out.rejection_reason, null);
    assert.equal(out.conclusion, 'NOT RUN');
    assert.equal(out.state, 'triggered');
    assert.ok(out.signal);
    assert.equal(out.entry.order, null);
    assert.equal(out.entry.quantity, null);
    assert.ok(out.not_run_reasons.some(item => item.includes('缺少入场可成交方向报价(ask)')));
    return {
      conclusion: out.conclusion,
      state: out.state,
      rejection_reason: out.rejection_reason,
      entry_order: out.entry.order,
      entry_quantity: out.entry.quantity,
      not_run_reasons: out.not_run_reasons,
    };
  },
});

addReplaySample({
  id: 'S31-gate-duplicate-intent-position',
  title: '入场门禁：既有持仓返回 duplicate_intent',
  scenario: 'gate_duplicate_existing_position',
  input_summary: BASE_INPUT + '；seed 预置同账户 sandbox 既有 strategy long 持仓 0.01',
  dbOptions: {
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
  check(out) {
    assert.equal(out.rejection_reason, 'duplicate_intent');
    assert.equal(out.entry.order, null);
    assert.equal(out.exits.length, 0);
    assert.equal(dumpRowsForTable(out, 'orders').length, 0);
    return {
      rejection_reason: out.rejection_reason,
      entry_order: out.entry.order,
      exits: out.exits.length,
      orders_rows: 0,
    };
  },
});

addReplaySample({
  id: 'S32-gate-duplicate-intent-order-intent',
  title: '入场门禁：未对清既有意图返回 duplicate_intent',
  scenario: 'gate_duplicate_existing_intent',
  input_summary: BASE_INPUT + '；seed 通过 ensureOrderIntent 预置未对清意图 seed-intent-only',
  dbOptions: {
    seed({ repository, scope }) {
      repository.ensureOrderIntent(
        scope,
        'seed-intent-only',
        JSON.stringify({ side: 'buy', instId: 'BTC-USDT', reduce_only: false }),
        '2026-01-01T00:00:00Z',
      );
    },
  },
  check(out) {
    assert.equal(out.rejection_reason, 'duplicate_intent');
    assert.equal(out.entry.order, null);
    assert.equal(out.exits.length, 0);
    assert.equal(dumpRowsForTable(out, 'orders').length, 0);
    assert.ok(out.rule_trace.includes('occupancy:occupied:BTC'));
    return {
      rejection_reason: out.rejection_reason,
      entry_order: out.entry.order,
      occupancy_trace: 'occupancy:occupied:BTC',
      orders_rows: 0,
    };
  },
});

addReplaySample({
  id: 'S33-fill-price-from-quote-slippage',
  title: '成交价来自提交时点报价与滑点模型，不等于信号 close',
  scenario: 'fill_price_quote_slippage',
  input_summary:
    '基础样本；首条报价改为 bid=94.47/ask=94.60/reference_price=94.60/slippage_rate=0.001（信号 close=94.65）',
  overrides: {
    quotes: quotesWith(quotes => {
      quotes[0] = {
        ...quotes[0],
        bid: '94.47',
        ask: '94.60',
        reference_price: '94.60',
        slippage_rate: '0.001',
      };
    }),
  },
  check(out) {
    assert.equal(out.rejection_reason, null);
    assert.equal(out.entry.order.order_state, 'filled');
    assert.equal(out.entry.average_price, '94.70000000');
    assert.equal(out.signal.close, '94.6500');
    assert.notEqual(out.entry.average_price, out.signal.close);
    assert.notEqual(out.entry.average_price, '94.60000000');
    return {
      signal_close: out.signal.close,
      quote_ask: '94.60',
      slippage_rate_used: '0.001',
      entry_average_price: out.entry.average_price,
    };
  },
});

addReplaySample({
  id: 'S34-protection-unconfirmed',
  title: '保护未确认 fail closed：NOT RUN 且拒绝继续管理/退出',
  scenario: 'protection_unconfirmed',
  input_summary: '基础样本；protection_unconfirmed=true（模拟重启后保护状态未确认）',
  overrides: { protection_unconfirmed: true },
  check(out) {
    assert.equal(out.conclusion, 'NOT RUN');
    assert.equal(out.state, 'entry_reconciled');
    assert.equal(out.rejection_reason, 'protection_unconfirmed');
    assert.equal(out.entry.order.order_state, 'filled');
    assert.equal(out.entry.protection.state, 'none');
    assert.equal(out.entry.gate.allowed, false);
    assert.equal(out.exits.length, 0);
    assert.ok(out.not_run_reasons.some(item => item.includes('保护未确认')));
    return {
      conclusion: out.conclusion,
      state: out.state,
      rejection_reason: out.rejection_reason,
      protection_state: out.entry.protection.state,
      gate_allowed: out.entry.gate.allowed,
      exits: out.exits.length,
      not_run_reasons: out.not_run_reasons,
    };
  },
});

/* ------------------------- 退出、缩量幂等与移动止盈 ------------------------- */

addReplaySample({
  id: 'S35-exit-same-bar-stop-first',
  title: '退出：同一报价事件同时触及止损与目标，same_bar_stop_first=true 止损优先',
  scenario: 'exit_same_bar_stop_first',
  input_summary:
    '基础样本；报价扩为 00:55:30 94.80、00:56:00 同事件依次 94.96/95.70/93.90（同时触及 38.2 与止损）',
  overrides: {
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
  },
  check(out) {
    assert.equal(out.same_bar_stop_first, true);
    assert.equal(out.exits.length, 1);
    assert.equal(out.exits[0].kind, 'stop_loss');
    assert.equal(out.exits[0].close_position, true);
    assert.equal(out.exits[0].confirmed_quantity, '0.15800000');
    assert.ok(out.rule_trace.includes('same_bar_stop_first:2026-01-02T00:56:00Z'));
    return {
      same_bar_stop_first: out.same_bar_stop_first,
      exits: out.exits.map(exit => ({
        kind: exit.kind,
        event_time: exit.event_time,
        confirmed_quantity: exit.confirmed_quantity,
        close_position: exit.close_position,
        reduce_only: exit.reduce_only,
      })),
    };
  },
});

addReplaySample({
  id: 'S36-exit-simultaneous-66-7-direct-full',
  title: '退出：同事件同时到 38.2 与 66.7，直接全平不重复减半',
  scenario: 'exit_simultaneous_final_target',
  input_summary:
    '基础样本；报价扩为 00:55:30 94.80、00:56:00 同事件 94.96 与 95.70（同时达到半仓与全仓目标）',
  overrides: {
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
  },
  check(out) {
    assert.equal(out.conclusion, 'PASS');
    assert.equal(out.state, 'completed');
    assert.equal(out.same_bar_stop_first, false);
    assert.equal(out.exits.length, 1);
    assert.equal(out.exits[0].kind, 'final_target_66_7');
    assert.equal(out.exits[0].confirmed_quantity, '0.15800000');
    assert.equal(out.exits[0].close_position, true);
    assert.equal(out.exits.some(exit => exit.kind === 'first_target_38_2'), false);
    return {
      same_bar_stop_first: out.same_bar_stop_first,
      exits: out.exits.map(exit => ({
        kind: exit.kind,
        confirmed_quantity: exit.confirmed_quantity,
        close_position: exit.close_position,
      })),
    };
  },
});

addReplaySample({
  id: 'S37-exit-partial-fill-replenish-idempotent',
  title: '退出：部分成交只补缺量；重复/缩量报价不重复下单',
  scenario: 'exit_partial_fill_idempotent',
  input_summary:
    '基础样本；00:55:30 半仓目标报价 fill_plan 仅成交 0.040（计划 0.079），随后同价 94.96 重复两次补 0.039，01:40 余仓全平',
  overrides: {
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
  },
  check(out) {
    assert.equal(out.conclusion, 'PASS');
    assert.equal(out.state, 'completed');
    assert.deepEqual(
      out.exits.map(exit => exit.kind),
      ['first_target_38_2', 'first_target_38_2', 'final_target_66_7'],
    );
    assert.equal(out.exits[0].planned_quantity, '0.07900000');
    assert.equal(out.exits[0].confirmed_quantity, '0.04000000');
    assert.equal(out.exits[1].planned_quantity, '0.03900000');
    assert.equal(out.exits[1].confirmed_quantity, '0.03900000');
    assert.equal(dumpRowsForTable(out, 'orders').length, 4);
    assert.equal(dumpRowsForTable(out, 'fills').length, 4);
    assert.equal(out.dust.sold_quantity, '0.15800000');
    assert.equal(out.dust.reconciled, true);
    return {
      exits: out.exits.map(exit => ({
        kind: exit.kind,
        planned_quantity: exit.planned_quantity,
        confirmed_quantity: exit.confirmed_quantity,
        order_state: exit.order.order_state,
      })),
      orders_rows: dumpRowsForTable(out, 'orders').length,
      fills_rows: dumpRowsForTable(out, 'fills').length,
      duplicate_quotes_no_extra_orders: true,
      dust_reconciled: out.dust.reconciled,
    };
  },
});

addReplaySample({
  id: 'S38-exit-partial-entry-q0-half',
  title: '入场部分成交：按实际 Q0 计算 38.2% 半仓与 66.7% 余仓',
  scenario: 'entry_partial_fill_q0_half',
  input_summary: '基础样本；入场报价 fill_plan 仅成交 0.050（计划 0.158），后续退出按实际 Q0=0.05 计算',
  overrides: {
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
  },
  check(out) {
    assert.equal(out.entry.order.order_state, 'partially_filled');
    assert.equal(out.entry.quantity, '0.05000000');
    assert.equal(out.dust.q0, '0.05000000');
    assert.deepEqual(
      out.exits.map(exit => exit.kind),
      ['first_target_38_2', 'final_target_66_7'],
    );
    assert.equal(out.exits[0].planned_quantity, '0.02500000');
    assert.equal(out.exits[1].planned_quantity, '0.02500000');
    assert.equal(out.dust.reconciled, true);
    return {
      entry_order_state: out.entry.order.order_state,
      actual_q0: out.entry.quantity,
      exits: out.exits.map(exit => ({
        kind: exit.kind,
        planned_quantity: exit.planned_quantity,
        confirmed_quantity: exit.confirmed_quantity,
      })),
      dust_reconciled: out.dust.reconciled,
    };
  },
});

addReplaySample({
  id: 'S39-exit-dust-min-whole-close',
  title: '半仓低于最小量：38.2% 按整仓全平（dust/min 处理）',
  scenario: 'exit_first_target_below_min_qty',
  input_summary: '基础样本；sizing.sub_budget_remaining=0.095 使实际 Q0=0.001，半仓 0.0005 低于最小量 0.001',
  overrides: { sizing: buildDefaultSizing({ sub_budget_remaining: '0.095' }) },
  check(out) {
    assert.equal(out.entry.quantity, '0.00100000');
    assert.equal(out.exits.length, 1);
    assert.equal(out.exits[0].kind, 'first_target_38_2');
    assert.equal(out.exits[0].planned_quantity, '0.00100000');
    assert.equal(out.exits[0].close_position, true);
    assert.equal(out.exits[0].dust_quantity, '0.00000000');
    assert.equal(out.dust.reconciled, true);
    return {
      q0: out.entry.quantity,
      exits: out.exits.map(exit => ({
        kind: exit.kind,
        planned_quantity: exit.planned_quantity,
        confirmed_quantity: exit.confirmed_quantity,
        close_position: exit.close_position,
      })),
      dust_reconciled: out.dust.reconciled,
    };
  },
});

addReplaySample({
  id: 'S40-exit-trailing-only-tighten',
  title: '退出：扣费保本、确认摆动点与 ATR 移动只收紧不放宽；无时间退出',
  scenario: 'exit_trailing_tighten_only',
  input_summary:
    '基础样本；5m index 299–306 合成 95.10–95.55 上行与 01:15 摆动低点；报价在 00:55:30/00:56:00/01:40/01:45 推进，测试保本收紧后一次更宽候选被拒绝',
  overrides: {
    candles: {
      '5m': fiveCandles(
        closes => {
          [95.2, 95.3, 95.4, 95.35, 95.23, 95.35, 95.45, 95.55].forEach((value, offset) => {
            closes[299 + offset] = value;
          });
        },
        { slice: 307 },
      ),
    },
    quotes: quotesWith(quotes => {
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
    }),
  },
  check(out) {
    assert.equal(out.state, 'managing_position');
    assert.equal(out.exits.length, 1);
    const feeTighten = out.trailing_moves.find(
      move => move.source === 'fee_breakeven' && move.applied,
    );
    assert.equal(feeTighten.candidate_price, '94.80000000');
    assert.equal(feeTighten.previous_stop, '93.92000000');
    const swingMove = out.trailing_moves.find(
      move => move.source === 'confirmed_swing' && move.applied,
    );
    assert.equal(swingMove.candidate_price, '94.95000000');
    const lateFee = out.trailing_moves.find(
      move => move.source === 'fee_breakeven' && move.event_time === '2026-01-02T01:45:00Z',
    );
    assert.equal(lateFee.applied, false);
    assert.equal(lateFee.decision, 'rejected_would_loosen');
    assert.equal(
      out.trailing_moves
        .filter(move => move.applied)
        .every(
          move =>
            Decimal.parse(move.trigger_price).compare(Decimal.parse(move.previous_stop)) > 0,
        ),
      true,
    );
    assert.equal(
      dumpRowsForTable(out, 'exit_plans').every(row => row.time_limit_at === null),
      true,
    );
    return {
      state: out.state,
      exits: out.exits.map(exit => ({ kind: exit.kind, confirmed_quantity: exit.confirmed_quantity })),
      trailing_moves: out.trailing_moves.map(move => ({
        source: move.source,
        event_time: move.event_time,
        candidate_price: move.candidate_price,
        previous_stop: move.previous_stop,
        trigger_price: move.trigger_price,
        applied: move.applied,
        decision: move.decision,
      })),
      max_holding_bars: out.params.max_holding_bars,
      time_limit_columns_null: true,
    };
  },
});

/* ------------------------- 无未来函数与确定性 ------------------------- */

{
  const full = runReplay();
  const prefix = runReplay(
    {
      candles: { '5m': fiveCandles(undefined, { slice: 299 }) },
      quotes: buildBaseQuotes().slice(0, 1),
    },
    {},
  );
  assert.ok(prefix.signal);
  assert.deepEqual(prefix.signal, full.signal);
  assert.deepEqual(prefix.entry.order, full.entry.order);
  assert.equal(prefix.entry.quantity, full.entry.quantity);
  assert.equal(prefix.entry.average_price, full.entry.average_price);
  assert.equal(prefix.state, 'entry_reconciled');

  const extendedCloses = [
    ...buildBaseFiveMinuteCloses(),
    ...Array.from({ length: 30 }, (_, index) => (index % 2 === 0 ? 75 : 125)),
  ];
  const extended = runReplay({
    candles: { '5m': buildBFiveMinuteCandles({ closes: extendedCloses }) },
  });
  assert.deepEqual(extended.signal, full.signal);
  assert.deepEqual(extended.entry.order, full.entry.order);

  const repeatFirst = runReplay();
  const repeatSecond = runReplay();
  assert.deepEqual(repeatFirst, repeatSecond);
  assert.equal(JSON.stringify(repeatFirst), JSON.stringify(repeatSecond));

  samples.push({
    sample_id: 'S41-no-future-prefix',
    title: '无未来函数：截断前缀与追加未来 K 线不改变既有信号/入场决定',
    scenario: 'no_future_prefix_append',
    input_summary:
      '对照 S01 完整 340 根；前缀截断 5m 至 299 根且仅保留首条报价；未来样本追加 30 根 75/125 大幅摆动 K 线',
    assertions: {
      prefix_signal_equals_full: true,
      prefix_entry_order_equals_full: true,
      prefix_entry_quantity: prefix.entry.quantity,
      prefix_entry_average_price: prefix.entry.average_price,
      extended_signal_equals_full: true,
      extended_entry_order_equals_full: true,
    },
    output: prefix,
  });

  samples.push({
    sample_id: 'S42-determinism-new-db',
    title: '确定性：同输入同快照、各自新 SQLite 库两次回放输出 JSON 深相等',
    scenario: 'determinism_same_input_fresh_db',
    input_summary: '与 S01 相同的基础合成输入；每次使用全新临时 SQLite 库',
    assertions: {
      deep_equal: true,
      json_string_equal: true,
      snapshot_id: repeatFirst.snapshot_id,
      output_bytes: Buffer.byteLength(JSON.stringify(repeatFirst)),
    },
    output: repeatFirst,
  });
}

/* ------------------------- 参数快照与 owner 门 ------------------------- */

const validOwner = {
  status: 'owner_confirmed',
  decision_owner: 'owner',
  decided_at: '2026-12-31T00:00:00Z',
  approved_snapshot_id: STRATEGY_B_SNAPSHOT_ID,
  approved_rule_version: STRATEGY_B_RULE_VERSION,
  approval_of_values: true,
  binding_samples: ['issue55-long-base'],
  decision_ref: 'https://example.invalid/issues/55#issuecomment-1',
};
assert.equal(STRATEGY_B_SNAPSHOT_ID, computeStrategyBSnapshotId());
{
  const pendingCases = {
    undefined_record: undefined,
    null_record: null,
    empty_record: {},
    status_pending: { ...validOwner, status: 'pending_owner_decision' },
    decision_owner_null: { ...validOwner, decision_owner: null },
    decided_at_empty: { ...validOwner, decided_at: '' },
    snapshot_mismatch: { ...validOwner, approved_snapshot_id: 'B-v0.1-research-0000000000000000' },
    rule_version_mismatch: { ...validOwner, approved_rule_version: 'B-v0.2' },
    approval_false: { ...validOwner, approval_of_values: false },
    approval_null: { ...validOwner, approval_of_values: null },
    binding_samples_empty: { ...validOwner, binding_samples: [] },
    binding_samples_blank: { ...validOwner, binding_samples: [' '] },
    decision_ref_null: { ...validOwner, decision_ref: null },
    self_declared_frozen: { ...validOwner, frozen: true },
    pending_with_self_frozen: {
      ...validOwner,
      status: 'pending_owner_decision',
      frozen: true,
    },
  };
  const evaluations = {};
  for (const [key, record] of Object.entries(pendingCases)) {
    const evaluation = evaluateOwnerDecision(record, STRATEGY_B_SNAPSHOT_ID);
    assert.equal(evaluation.state, 'pending_owner_decision', key);
    assert.equal(evaluation.frozen, false, key);
    assert.ok(evaluation.missing.length + evaluation.mismatch.length > 0, key);
    evaluations[key] = evaluation;
  }
  const wrongSnapshot = evaluateOwnerDecision(
    validOwner,
    'B-v0.1-research-ffffffffffffffff',
  );
  assert.equal(wrongSnapshot.state, 'pending_owner_decision');
  assert.ok(wrongSnapshot.mismatch.includes('approved_snapshot_id'));
  evaluations.wrong_expected_snapshot = wrongSnapshot;
  const valid = evaluateOwnerDecision(validOwner, STRATEGY_B_SNAPSHOT_ID);
  assert.equal(valid.state, 'owner_confirmed');
  assert.equal(valid.frozen, true);
  const recordedOwnerDecision = JSON.parse(
    fs.readFileSync(path.join(OUT_DIR, '..', 'OWNER-DECISION.json'), 'utf8'),
  );
  const recordedEvaluation = evaluateOwnerDecision(
    recordedOwnerDecision,
    STRATEGY_B_SNAPSHOT_ID,
  );
  assert.equal(recordedEvaluation.state, 'owner_confirmed');
  assert.equal(recordedEvaluation.frozen, true);
  assert.deepEqual(recordedEvaluation.missing, []);
  assert.deepEqual(recordedEvaluation.mismatch, []);

  fs.writeFileSync(
    path.join(OUT_DIR, 'params-and-owner-gate.json'),
    `${JSON.stringify(
      {
        rule_version: STRATEGY_B_RULE_VERSION,
        semantics_version: STRATEGY_B_SEMANTICS_VERSION,
        snapshot_id: STRATEGY_B_SNAPSHOT_ID,
        snapshot_recomputed: computeStrategyBSnapshotId(),
        parameter_status: STRATEGY_B_PARAMETER_STATUS,
        params: STRATEGY_B_RESEARCH_PARAMS_V01,
        owner_decision_file: recordedOwnerDecision,
        owner_decision_file_evaluation: recordedEvaluation,
        pending_failure_modes: evaluations,
        valid_reference_record_evaluation: valid,
      },
      null,
      2,
    )}\n`,
  );
}

/* ------------------------- 指标与 Observable-only 快照 ------------------------- */

{
  const five = buildBFiveMinuteCandles();
  const target = five[260];
  const closedOutcome = computeStrategyBIndicators({
    inst_id: 'BTC-USDT',
    bar: '5m',
    target_open_time: target.open_time,
    candles: five,
  });
  assert.equal(closedOutcome.status, 'ok');
  const provisional = five.map((candle, index) =>
    index === 260 ? { ...candle, state: 'provisional' } : candle,
  );
  const unclosedOutcome = computeStrategyBIndicators({
    inst_id: 'BTC-USDT',
    bar: '5m',
    target_open_time: target.open_time,
    candles: provisional,
  });
  assert.equal(unclosedOutcome.status, 'observable_only');
  assert.equal(unclosedOutcome.point, null);
  const gapCandles = five.filter((_, index) => index !== 150);
  const gapOutcome = computeStrategyBIndicators({
    inst_id: 'BTC-USDT',
    bar: '5m',
    target_open_time: target.open_time,
    candles: gapCandles,
  });
  assert.equal(gapOutcome.status, 'observable_only');
  const shortOutcome = computeStrategyBIndicators({
    inst_id: 'BTC-USDT',
    bar: '5m',
    target_open_time: five[100].open_time,
    candles: five,
  });
  assert.equal(shortOutcome.status, 'observable_only');
  const future = Array.from({ length: 60 }, (_, offset) =>
    buildCandleB(
      Date.parse(target.close_time) + offset * 5 * 60_000,
      5 * 60_000,
      { open: '120', high: '140', low: '80', close: '115' },
      '5000',
    ),
  );
  const withFutureOutcome = computeStrategyBIndicators({
    inst_id: 'BTC-USDT',
    bar: '5m',
    target_open_time: target.open_time,
    candles: [...five, ...future],
  });
  assert.deepEqual(withFutureOutcome.point, closedOutcome.point);
  assert.deepEqual(withFutureOutcome.series, closedOutcome.series);

  fs.writeFileSync(
    path.join(OUT_DIR, 'indicators-snapshot.json'),
    `${JSON.stringify(
      {
        description:
          '指标与 observable_only 合成快照；MACD/RSI/ATR 手工前缀对照与未来 K 线不变性见 trade-strategy-b-indicators.test.mjs',
        target_open_time: target.open_time,
        closed: closedOutcome,
        unclosed: unclosedOutcome,
        gap: gapOutcome,
        insufficient_window: shortOutcome,
        future_appended_point_equal: true,
        future_appended_series_equal: true,
      },
      null,
      2,
    )}\n`,
  );
}

for (const sample of samples) {
  fs.writeFileSync(
    path.join(OUT_DIR, `sample-${sample.sample_id}.json`),
    `${JSON.stringify(sample, null, 2)}\n`,
  );
}

cleanupReplayDatabases();
console.log(`generated ${samples.length} replay samples + 2 auxiliary snapshots in ${OUT_DIR}`);
