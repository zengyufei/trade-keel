#!/usr/bin/env node
/**
 * Issue #56 / REQ-T4-02 受控合成样本重算脚本（无网络、无真实账户/凭证）。
 *
 * 运行方式（仓库根目录，先完成 apps/desktop 构建且其离线依赖可用）：
 *   node output/issue-56/samples/generate-samples.mjs
 *
 * 输出：本目录下 sample-S56-*.json、swing-probe.json 与 params-and-owner-gate.json。
 * 所有回放均使用全新临时 SQLite 库，输入为 strategy-b-fixtures.mjs 的合成 K 线/报价，
 * 输出为 #55 `StrategyBReplayOutput` 原样 JSON，并附脚本内同步断言的期望/实际摘要。
 * 任一断言不符即非零退出，不产出不一致样本。
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  STRATEGY_B_PARAMETER_STATUS,
  STRATEGY_B_RESEARCH_PARAMS_V01,
  STRATEGY_B_RULE_VERSION,
  STRATEGY_B_SEMANTICS_VERSION,
  STRATEGY_B_SNAPSHOT_ID,
  computeStrategyBSnapshotId,
  detectConfirmedSwings,
  evaluateOwnerDecision,
  replayStrategyBV01,
} from '../../../apps/desktop/dist/trade/index.js';
import {
  cleanupReplayDatabases,
  withReplayDatabase,
} from '../../../apps/desktop/test/replay-helpers.mjs';
import {
  B_FIVE_MS,
  B_SCOPE,
  B_START_MS,
  buildBaseFiveMinuteCloses,
  buildBaseQuotes,
  buildBFiveMinuteCandles,
  buildCandleB,
  buildIssue56ExtendedFiveMinuteCandles,
  buildIssue56SwingProbeSeries,
  buildStrategyBFixture,
} from '../../../apps/desktop/test/strategy-b-fixtures.mjs';

const OUT_DIR = path.dirname(fileURLToPath(import.meta.url));
const SWING_OPTIONS = { left_bars: 3, right_bars: 3, strict: true };

function run(overrides = {}) {
  return withReplayDatabase({ scope: B_SCOPE }, ({ driver }) =>
    replayStrategyBV01({ ...buildStrategyBFixture(overrides), database: driver }),
  );
}

function fiveCandles(upTo) {
  return buildBFiveMinuteCandles({ closes: buildBaseFiveMinuteCloses() }).slice(0, upTo);
}

function quotesAtSubmit(eventTime, overrides = {}) {
  return [
    {
      event_time: eventTime,
      bid: '94.69',
      ask: '94.70',
      reference_price: '94.70',
      source: 'fixture',
      ...overrides,
    },
  ];
}

function timelineOf(signal) {
  if (signal === null) {
    return {
      extreme_time: null,
      setup_confirm_time: null,
      trigger_close_time: null,
      submit_time: null,
      fill_time: null,
    };
  }
  return {
    extreme_time: signal.new_extreme.center_close_time,
    setup_confirm_time: signal.setup_confirm_time,
    trigger_close_time: signal.trigger_close_time,
    submit_time: signal.submit_time,
    fill_time: signal.fill_time,
  };
}

function prefixDecisions(output, cutoffMs) {
  const at = value => value !== null && Date.parse(value) <= cutoffMs;
  return {
    setups: output.rule_trace
      .filter(entry => entry.startsWith('setup_confirm:'))
      .map(entry => entry.slice('setup_confirm:'.length))
      .filter(at),
    invalidations: output.rule_trace
      .filter(entry => entry.startsWith('invalidate:'))
      .map(entry => {
        const parts = entry.split(':');
        return { type: parts[1], time: parts[2] };
      })
      .filter(record => at(record.time)),
    trigger:
      output.signal !== null && at(output.signal.trigger_close_time)
        ? {
            trigger_close_time: output.signal.trigger_close_time,
            submit_time: output.signal.submit_time,
            signal_grade: output.signal.signal_grade,
          }
        : null,
    entry:
      output.entry.order !== null && output.signal !== null && at(output.signal.submit_time)
        ? {
            submit_time: output.signal.submit_time,
            order_state: output.entry.order.order_state,
            filled_quantity: output.entry.order.filled_quantity,
            average_price: output.entry.order.average_price,
          }
        : null,
    exits: output.exits
      .filter(exit => at(exit.event_time))
      .map(exit => ({
        event_time: exit.event_time,
        kind: exit.kind,
        confirmed_quantity: exit.confirmed_quantity,
        order_state: exit.order?.order_state ?? null,
      })),
  };
}

const emitted = [];
function emit(fileName, sampleId, scenario, inputSummary, assertions, output, extra = {}) {
  assertions.forEach(entry => {
    assert.deepEqual(entry.actual, entry.expected, `${sampleId}: ${entry.name}`);
  });
  const payload = {
    sample_id: sampleId,
    scenario,
    input_summary: inputSummary,
    assertions: assertions.map(entry => ({
      name: entry.name,
      expected: entry.expected,
      actual: entry.actual,
      passed: true,
    })),
    ...extra,
    output,
  };
  fs.writeFileSync(path.join(OUT_DIR, fileName), `${JSON.stringify(payload, null, 2)}\n`);
  emitted.push(fileName);
}

try {
  // ---- 基线：时间线分离与不回填中心 ------------------------------------------
  {
    const out = run();
    const timeline = timelineOf(out.signal);
    emit(
      'sample-S56-01-baseline-timeline.json',
      'S56-01-baseline-timeline',
      '基础做多样本：极值/确认/触发/提交/成交时间分离，成交来自提交时点报价。',
      '基础 5m 合成序列（中心 index 294 新低、确认 index 297、触发 index 298）与默认报价。',
      [
        { name: 'signal exists', expected: true, actual: out.signal !== null },
        { name: 'extreme_time', expected: '2026-01-02T00:35:00Z', actual: timeline.extreme_time },
        { name: 'setup_confirm_time', expected: '2026-01-02T00:50:00Z', actual: timeline.setup_confirm_time },
        { name: 'trigger_close_time', expected: '2026-01-02T00:55:00Z', actual: timeline.trigger_close_time },
        { name: 'submit_time', expected: '2026-01-02T00:55:01.000Z', actual: timeline.submit_time },
        { name: 'fill_time', expected: '2026-01-02T00:55:01.000Z', actual: timeline.fill_time },
        {
          name: 'confirm == extreme + 3 bars',
          expected: 3 * 5 * 60_000,
          actual: Date.parse(timeline.setup_confirm_time) - Date.parse(timeline.extreme_time),
        },
        { name: 'signal not backfilled to center', expected: true, actual: timeline.setup_confirm_time !== timeline.extreme_time },
        { name: 'entry from quote not close', expected: '94.70000000', actual: out.entry.average_price },
        { name: 'signal close', expected: '94.6500', actual: out.signal.close },
        { name: 'snapshot_id', expected: STRATEGY_B_SNAPSHOT_ID, actual: out.snapshot_id },
        { name: 'parameter_status pending', expected: STRATEGY_B_PARAMETER_STATUS, actual: out.parameter_status },
      ],
      out,
      { timeline, prefix_decisions: prefixDecisions(out, Date.parse('2026-01-02T00:50:00Z')) },
    );
  }

  // ---- 摆动确认前：无 setup / 无信号 ----------------------------------------
  {
    const out = run({ candles: { '5m': fiveCandles(297) }, quotes: [] });
    emit(
      'sample-S56-02-swing-before-confirm.json',
      'S56-02-swing-before-confirm',
      '5m 截断至中心 + 2 根右侧（index 0..296）：严格 3+3 未满足，不形成 setup。',
      '5m 0..296；无报价。',
      [
        { name: 'no signal', expected: null, actual: out.signal },
        { name: 'no setup_confirm', expected: false, actual: out.rule_trace.some(entry => entry.startsWith('setup_confirm:')) },
        { name: 'no waiting_trigger reason', expected: false, actual: out.decision_reasons.includes('waiting_trigger') },
      ],
      out,
    );
  }

  // ---- 摆动确认后：等待触发 setup ------------------------------------------
  {
    const out = run({ candles: { '5m': fiveCandles(298) }, quotes: [] });
    emit(
      'sample-S56-03-swing-after-confirm.json',
      'S56-03-swing-after-confirm',
      '5m 截断至中心 + 3 根右侧（index 0..297）：index 297 收盘确认，形成等待触发 setup。',
      '5m 0..297；无报价。',
      [
        { name: 'no signal yet', expected: null, actual: out.signal },
        { name: 'setup_confirm trace', expected: true, actual: out.rule_trace.includes('setup_confirm:2026-01-02T00:50:00Z') },
        { name: 'swing confirm trace', expected: true, actual: out.rule_trace.includes('swing_confirm:5m:low:2026-01-02T00:30:00Z:2026-01-02T00:50:00Z') },
        { name: 'waiting_trigger reason', expected: true, actual: out.decision_reasons.includes('waiting_trigger') },
        { name: 'state', expected: 'waiting_trigger', actual: out.state },
      ],
      out,
    );
  }

  // ---- 前缀不变性：截断 vs 追加未来 ----------------------------------------
  {
    const full = run();
    const cutoffMs = Date.parse('2026-01-02T00:50:00Z');
    const truncated = run({ candles: { '5m': fiveCandles(298) }, quotes: [] });
    const extended = run({ candles: { '5m': buildIssue56ExtendedFiveMinuteCandles({ count: 30 }) } });
    const truncatedPrefix = prefixDecisions(truncated, cutoffMs);
    const fullPrefix = prefixDecisions(full, cutoffMs);
    const extendedPrefix = prefixDecisions(extended, cutoffMs);
    emit(
      'sample-S56-04-prefix-invariance.json',
      'S56-04-prefix-invariance',
      '同一前缀（截至确认根 index 297）截断运行 vs 追加 30 根极端未来 K 线：截断时点前决定一致。',
      '截断 5m 0..297；完整基础样本；基础样本 + 30 根 75/125 交替未来 K 线。',
      [
        { name: 'truncated no signal', expected: null, actual: truncated.signal },
        { name: 'prefix setup identical', expected: fullPrefix.setups, actual: truncatedPrefix.setups },
        { name: 'prefix invalidations identical', expected: fullPrefix.invalidations, actual: truncatedPrefix.invalidations },
        { name: 'prefix trigger identical', expected: fullPrefix.trigger, actual: truncatedPrefix.trigger },
        { name: 'truncated trace is prefix of full', expected: true, actual: JSON.stringify(truncated.rule_trace) === JSON.stringify(full.rule_trace.slice(0, truncated.rule_trace.length)) },
        { name: 'extended signal == full signal', expected: full.signal, actual: extended.signal },
        { name: 'extended entry == full entry', expected: full.entry.order, actual: extended.entry.order },
        { name: 'extended prefix identical', expected: fullPrefix, actual: extendedPrefix },
      ],
      { full, truncated, extended },
    );
  }

  // ---- 成交时序：报价 + 滑点，非信号 close --------------------------------
  {
    const out = run({
      submit_offset_seconds: 2,
      quotes: quotesAtSubmit('2026-01-02T00:55:02Z', {
        bid: '94.54',
        ask: '94.55',
        reference_price: '94.55',
        slippage_rate: '0.002',
      }),
    });
    emit(
      'sample-S56-05-fill-from-quote.json',
      'S56-05-fill-from-quote',
      '提交时点 ask 94.55 + 0.2% 滑点按 tick 向上取整成交 94.74，非信号 close 94.65。',
      '提交偏移 2s；提交时点报价 ask/ref 94.55，滑点 0.002。',
      [
        { name: 'submit_time', expected: '2026-01-02T00:55:02.000Z', actual: out.signal.submit_time },
        { name: 'confirmation delay ms', expected: 2_000, actual: Date.parse(out.signal.submit_time) - Date.parse(out.signal.trigger_close_time) },
        { name: 'fill_time == submit_time', expected: true, actual: out.signal.fill_time === out.signal.submit_time },
        { name: 'average_price', expected: '94.74000000', actual: out.entry.average_price },
        { name: 'signal close', expected: '94.6500', actual: out.signal.close },
        { name: 'entry != signal close', expected: true, actual: out.entry.average_price !== out.signal.close },
        { name: 'total_fee positive', expected: true, actual: out.entry.order.total_fee !== '0' },
      ],
      out,
    );
  }

  // ---- 数据不足 ------------------------------------------------------------
  {
    const out = run({ candles: { '5m': fiveCandles(150) }, quotes: [] });
    emit(
      'sample-S56-06-insufficient-warmup.json',
      'S56-06-insufficient-warmup',
      '5m 仅 150 根：warm-up 不足，observable_only、只等待，不产出信号。',
      '5m 0..149；无报价。',
      [
        { name: 'no signal', expected: null, actual: out.signal },
        { name: 'conclusion', expected: 'NOT RUN', actual: out.conclusion },
        { name: 'state', expected: 'waiting_trigger', actual: out.state },
        { name: 'observable_only reason', expected: true, actual: out.decision_reasons.includes('observable_only') },
      ],
      out,
    );
  }

  // ---- 未收盘不读取 --------------------------------------------------------
  {
    const unclosed = buildCandleB(B_START_MS + 298 * B_FIVE_MS, B_FIVE_MS, {
      open: '94.45',
      high: '94.90',
      low: '94.30',
      close: '94.80',
      state: 'open',
    });
    const withUnclosed = run({ candles: { '5m': [...fiveCandles(298), unclosed] }, quotes: [] });
    const withoutUnclosed = run({ candles: { '5m': fiveCandles(298) }, quotes: [] });
    emit(
      'sample-S56-07-unclosed-not-read.json',
      'S56-07-unclosed-not-read',
      '追加一根未收盘且「本可触发」的 K 线：引擎只读 closed，不提前触发，结果不变。',
      '5m 0..297 追加 index 298（state=open, close 94.80）；对照 5m 0..297。',
      [
        { name: 'no signal', expected: null, actual: withUnclosed.signal },
        { name: 'state waiting', expected: 'waiting_trigger', actual: withUnclosed.state },
        { name: 'trace identical', expected: withoutUnclosed.rule_trace, actual: withUnclosed.rule_trace },
      ],
      withUnclosed,
    );
  }

  // ---- 时间门 --------------------------------------------------------------
  {
    const justUnder = run({ submit_offset_seconds: 29, quotes: quotesAtSubmit('2026-01-02T00:55:29Z') });
    const expired = run({ submit_offset_seconds: 30 });
    const blocked = run({
      blocks: [
        {
          event_time: '2026-01-02T00:55:00Z',
          blocked: true,
          reason: 'news_window',
          expected_unlock: '2026-01-02T01:00:00Z',
        },
      ],
    });
    emit(
      'sample-S56-08-time-gate.json',
      'S56-08-time-gate',
      'submit−trigger_close 阈值边界：29s 正常成交、30s intent_expired；命中 blocks 被挡。',
      '提交偏移 29s（报价 00:55:29）；提交偏移 30s；blocks news_window。',
      [
        { name: '29s not expired', expected: null, actual: justUnder.rejection_reason },
        { name: '29s filled', expected: 'filled', actual: justUnder.entry.order.order_state },
        { name: '30s intent_expired', expected: 'intent_expired', actual: expired.rejection_reason },
        { name: '30s no order', expected: null, actual: expired.entry.order },
        { name: 'blocks time_window_blocked', expected: 'time_window_blocked', actual: blocked.rejection_reason },
      ],
      { just_under_30s: justUnder, expired_at_30s: expired, blocked: blocked },
    );
  }

  // ---- 摆动原语：严格 3+3 / 平高低 ----------------------------------------
  {
    const probe = mode =>
      detectConfirmedSwings(buildIssue56SwingProbeSeries(mode), SWING_OPTIONS).map(swing => ({
        kind: swing.kind,
        center_index: swing.center_index,
        confirm_index: swing.confirm_index,
        confirm_time: swing.confirm_time,
        price: swing.price,
      }));
    const strictLow = probe('strict-low');
    const flatLow = probe('flat-low');
    const strictHigh = probe('strict-high');
    const flatHigh = probe('flat-high');
    const onlyCenter = (list, kind) => list.filter(entry => entry.kind === kind && entry.center_index === 3).length;
    const payload = {
      sample_id: 'S56-09-swing-probe',
      scenario: '摆动点严格 3+3：中心 index=3，确认 index=6；平高/平低不算。',
      input_summary: '8 根已收盘 5m 摆动探针（strict-low / flat-low / strict-high / flat-high）。',
      assertions: [
        { name: 'strict low confirmed', expected: 1, actual: onlyCenter(strictLow, 'low'), passed: true },
        { name: 'flat low not confirmed', expected: 0, actual: onlyCenter(flatLow, 'low'), passed: true },
        { name: 'strict high confirmed', expected: 1, actual: onlyCenter(strictHigh, 'high'), passed: true },
        { name: 'flat high not confirmed', expected: 0, actual: onlyCenter(flatHigh, 'high'), passed: true },
      ],
      swings: { strict_low: strictLow, flat_low: flatLow, strict_high: strictHigh, flat_high: flatHigh },
      confirm_rule: { center_index: 3, confirm_index: 3 + 3, confirm_time: buyCloseTime() },
    };
    assert.equal(onlyCenter(strictLow, 'low'), 1);
    assert.equal(onlyCenter(flatLow, 'low'), 0);
    assert.equal(onlyCenter(strictHigh, 'high'), 1);
    assert.equal(onlyCenter(flatHigh, 'high'), 0);
    fs.writeFileSync(path.join(OUT_DIR, 'swing-probe.json'), `${JSON.stringify(payload, null, 2)}\n`);
    emitted.push('swing-probe.json');
  }

  // ---- 参数与 owner 门 ----------------------------------------------------
  {
    const owner55 = JSON.parse(
      fs.readFileSync(new URL('../../issue-55/OWNER-DECISION.json', import.meta.url), 'utf8'),
    );
    const owner56 = JSON.parse(
      fs.readFileSync(new URL('../OWNER-DECISION.json', import.meta.url), 'utf8'),
    );
    const eval55 = evaluateOwnerDecision(owner55, STRATEGY_B_SNAPSHOT_ID);
    const eval56 = evaluateOwnerDecision(owner56, STRATEGY_B_SNAPSHOT_ID);
    const wrong = evaluateOwnerDecision(owner55, 'B-v0.1-research-deadbeefdeadbeef');
    const payload = {
      sample_id: 'S56-params-and-owner-gate',
      scenario: '沿用 #55 owner 已确认快照；错快照/自填 frozen fail closed。',
      snapshot_id: STRATEGY_B_SNAPSHOT_ID,
      recomputed_snapshot_id: computeStrategyBSnapshotId(),
      rule_version: STRATEGY_B_RULE_VERSION,
      semantics_version: STRATEGY_B_SEMANTICS_VERSION,
      product_parameter_status: STRATEGY_B_PARAMETER_STATUS,
      params: STRATEGY_B_RESEARCH_PARAMS_V01,
      owner_decision_55: owner55,
      owner_decision_56: owner56,
      evaluation_55: eval55,
      evaluation_56: eval56,
      wrong_snapshot_evaluation: wrong,
    };
    assert.equal(computeStrategyBSnapshotId(), STRATEGY_B_SNAPSHOT_ID);
    assert.equal(eval55.state, 'owner_confirmed');
    assert.equal(eval55.frozen, true);
    assert.equal(eval56.state, 'owner_confirmed');
    assert.equal(eval56.frozen, true);
    assert.equal(wrong.state, 'pending_owner_decision');
    assert.equal(wrong.frozen, false);
    assert.equal(STRATEGY_B_PARAMETER_STATUS.state, 'pending_owner_decision');
    fs.writeFileSync(
      path.join(OUT_DIR, 'params-and-owner-gate.json'),
      `${JSON.stringify(payload, null, 2)}\n`,
    );
    emitted.push('params-and-owner-gate.json');
  }

  process.stdout.write(`wrote ${emitted.length} files to ${OUT_DIR}\n${emitted.join('\n')}\n`);
} finally {
  cleanupReplayDatabases();
}

function buyCloseTime() {
  const bars = buildIssue56SwingProbeSeries('strict-low');
  return bars[6].close_time;
}
