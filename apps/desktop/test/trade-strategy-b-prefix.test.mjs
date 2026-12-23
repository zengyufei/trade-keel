/**
 * 策略 B 无未来函数与信号时间验证（#56 / REQ-T4-02，实现契约 v1）。
 *
 * 只复用 #55 的确定性回放原语（`replayStrategyBV01`、`detectConfirmedSwings`、
 * `evaluateOwnerDecision`）与受控合成样本，独立验证：
 * - 摆动点严格 3+3 确认、右侧第 3 根收盘前不产生依赖信号；
 * - 极值/确认/触发/提交/成交时间分离，信号不回填中心 K 线；
 * - 前缀截断 vs 追加未来 K 线的历史决定逐项一致；
 * - 数据不足/未收盘只等待，不读取后续值；
 * - 成交价来自提交时点报价与滑点，不取信号收盘价；多次新库回放一致；
 * - 参数与 Q3 owner 决策门沿用 #55（`B-v0.1-research-2040ff951dbca4d8`）。
 *
 * 不访问网络、真实账户、交易所或凭证；每次回放使用全新临时 SQLite 库。
 * `decision_reasons` 与 `rule_trace` 仅为过程/决策原因（非领域码，不写 reason_code）。
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  Decimal,
  STRATEGY_B_PARAMETER_STATUS,
  STRATEGY_B_RESEARCH_PARAMS_V01,
  STRATEGY_B_RULE_VERSION,
  STRATEGY_B_SEMANTICS_VERSION,
  STRATEGY_B_SNAPSHOT_ID,
  computeStrategyBSnapshotId,
  detectConfirmedSwings,
  evaluateOwnerDecision,
  replayStrategyB,
  replayStrategyBV01,
} from '../dist/trade/index.js';
import { withReplayDatabase, cleanupReplayDatabases } from './replay-helpers.mjs';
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
} from './strategy-b-fixtures.mjs';

test.after(() => {
  cleanupReplayDatabases();
});

const SWING_OPTIONS = { left_bars: 3, right_bars: 3, strict: true };
const FIVE_MINUTES_MS = 5 * 60_000;

/* ---------------------------------------------------------------- 回放入口 -- */

/** 每次回放使用全新临时 SQLite 库；返回输出与库文件路径（用于断言互不相同）。 */
function runReplayWithDb(overrides = {}, dbOptions = {}) {
  let filePath = null;
  const output = withReplayDatabase({ scope: B_SCOPE, ...dbOptions }, ({ driver, filePath: fp }) => {
    filePath = fp;
    const fixture = buildStrategyBFixture(overrides);
    return replayStrategyBV01({ ...fixture, database: driver });
  });
  return { output, filePath };
}

function runReplay(overrides = {}, dbOptions = {}) {
  return runReplayWithDb(overrides, dbOptions).output;
}

/** 前 `upTo` 根基础 5m K 线（截断前缀）。 */
function fiveCandles(upTo) {
  return buildBFiveMinuteCandles({ closes: buildBaseFiveMinuteCloses() }).slice(0, upTo);
}

/** 提交时点附近的一条合成报价（默认做多可成交方向 `ask`）。 */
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

/* ---------------------------------------------- StrategyBPrefixVerifyOutput -- */

function buildTimeline(signal) {
  if (signal === null) {
    return Object.freeze({
      extreme_time: null,
      setup_confirm_time: null,
      trigger_close_time: null,
      submit_time: null,
      fill_time: null,
    });
  }
  // 极值发生的最早可知时点：极值中心 K 线收盘（不早于、不回填中心开盘）。
  return Object.freeze({
    extreme_time: signal.new_extreme.center_close_time,
    setup_confirm_time: signal.setup_confirm_time,
    trigger_close_time: signal.trigger_close_time,
    submit_time: signal.submit_time,
    fill_time: signal.fill_time,
  });
}

/**
 * 截断时点前的决定快照（setup/触发/失效/入场/退出），用于前缀不变性逐项深比较。
 * 只读取回放输出与 `rule_trace` 中显式带时间的决定，不做任何未来数据推断。
 */
function projectPrefixDecisions(output, cutoffMs) {
  const atOrBefore = value => value !== null && Date.parse(value) <= cutoffMs;

  const setups = output.rule_trace
    .filter(entry => entry.startsWith('setup_confirm:'))
    .map(entry => entry.slice('setup_confirm:'.length))
    .filter(atOrBefore);

  const invalidations = output.rule_trace
    .filter(entry => entry.startsWith('invalidate:'))
    .map(entry => {
      const parts = entry.split(':');
      return { type: parts[1], time: parts[2] };
    })
    .filter(record => atOrBefore(record.time));

  const trigger =
    output.signal !== null && atOrBefore(output.signal.trigger_close_time)
      ? {
          trigger_close_time: output.signal.trigger_close_time,
          submit_time: output.signal.submit_time,
          signal_grade: output.signal.signal_grade,
        }
      : null;

  const entry =
    output.entry.order !== null && output.signal !== null && atOrBefore(output.signal.submit_time)
      ? {
          submit_time: output.signal.submit_time,
          order_state: output.entry.order.order_state,
          filled_quantity: output.entry.order.filled_quantity,
          average_price: output.entry.order.average_price,
        }
      : null;

  const exits = output.exits
    .filter(exit => atOrBefore(exit.event_time))
    .map(exit => ({
      event_time: exit.event_time,
      kind: exit.kind,
      confirmed_quantity: exit.confirmed_quantity,
      order_state: exit.order?.order_state ?? null,
    }));

  return Object.freeze({
    setups: Object.freeze(setups),
    invalidations: Object.freeze(invalidations),
    trigger: trigger === null ? null : Object.freeze(trigger),
    entry: entry === null ? null : Object.freeze(entry),
    exits: Object.freeze(exits),
  });
}

/** 契约 §4 定义的 `StrategyBPrefixVerifyOutput`：不可变、可 JSON 序列化、确定性。 */
function buildVerifyOutput(output, cutoffMs) {
  const result = {
    sample_id: output.sample_id,
    rule_version: output.rule_version,
    semantics_version: output.semantics_version,
    snapshot_id: output.snapshot_id,
    parameter_status: output.parameter_status,
    params: output.params,
    conclusion: output.conclusion,
    state: output.state,
    prefix_decisions: projectPrefixDecisions(output, cutoffMs),
    timeline: buildTimeline(output.signal),
    signal: output.signal,
    invalidation: output.invalidation,
    decision_reasons: output.decision_reasons,
    rejection_reason: output.rejection_reason,
    entry: output.entry,
    exits: output.exits,
    same_bar_stop_first: output.same_bar_stop_first,
    rule_trace: output.rule_trace,
    database_dump: output.database_dump,
  };
  return Object.freeze(result);
}

/* ------------------------------------------------------------ #1 摆动确认 -- */

test('摆动点确认：严格 3+3，确认时刻 = center_index+3 收盘，平高/平低不算', () => {
  const confirmedLowAt = (series, kind) =>
    detectConfirmedSwings(series, SWING_OPTIONS).filter(
      swing => swing.kind === kind && swing.center_index === 3,
    );

  const strictLow = buildIssue56SwingProbeSeries('strict-low');
  const lowSwings = confirmedLowAt(strictLow, 'low');
  assert.equal(lowSwings.length, 1, '严格低点必须形成唯一确认摆动低点');
  assert.equal(lowSwings[0].confirm_index, 3 + 3);
  assert.equal(lowSwings[0].confirm_time, strictLow[6].close_time);
  assert.ok(
    Date.parse(lowSwings[0].confirm_time) > Date.parse(lowSwings[0].center_close_time),
    '确认时间必须晚于中心 K 线收盘，不得回填中心',
  );
  // 非严格比较（平低）不确认：右侧第 1 根低点等于中心低点。
  const flatLow = buildIssue56SwingProbeSeries('flat-low');
  assert.equal(confirmedLowAt(flatLow, 'low').length, 0, '平低不算摆动点');

  // 高点镜像：严格高点确认，平高不确认。
  const strictHigh = buildIssue56SwingProbeSeries('strict-high');
  const highSwings = confirmedLowAt(strictHigh, 'high');
  assert.equal(highSwings.length, 1);
  assert.equal(highSwings[0].confirm_index, 6);
  const flatHigh = buildIssue56SwingProbeSeries('flat-high');
  assert.equal(confirmedLowAt(flatHigh, 'high').length, 0, '平高不算摆动点');

  // 右侧不足 3 根已收盘 K 线时，中心点不确认（右侧第 3 根收盘才确认）。
  assert.equal(confirmedLowAt(strictLow.slice(0, 6), 'low').length, 0);
  assert.equal(confirmedLowAt(strictLow.slice(0, 7), 'low').length, 1);
});

test('逐根回放：摆动确认根收盘前不产生依赖该摆动点的 setup/信号', () => {
  const base = buildBFiveMinuteCandles();
  const center = base[294];
  assert.equal(center.open_time, '2026-01-02T00:30:00Z');

  // 原语级：截断到中心 + 2 根右侧（0..296）不确认；中心 + 3 根右侧（0..297）确认。
  const twoRight = detectConfirmedSwings(base.slice(0, 297), SWING_OPTIONS).filter(
    swing => swing.kind === 'low' && swing.center_index === 294,
  );
  assert.equal(twoRight.length, 0, '右侧仅 2 根已收盘 K 线不得确认');
  const threeRight = detectConfirmedSwings(base.slice(0, 298), SWING_OPTIONS).filter(
    swing => swing.kind === 'low' && swing.center_index === 294,
  );
  assert.equal(threeRight.length, 1);
  assert.equal(threeRight[0].confirm_index, 294 + 3);
  assert.equal(threeRight[0].confirm_time, base[297].close_time);
  assert.equal(threeRight[0].confirm_time, '2026-01-02T00:50:00Z');

  // 逐根回放：确认根收盘（index 297）之前不出现 setup，也不出现依赖该摆动点的信号。
  for (let upTo = 240; upTo <= 297; upTo += 1) {
    const out = runReplay({ candles: { '5m': fiveCandles(upTo) }, quotes: [] });
    assert.equal(out.signal, null, `upTo=${upTo} 不得提前触发`);
    assert.equal(
      out.rule_trace.some(entry => entry.startsWith('setup_confirm:')),
      false,
      `upTo=${upTo} 确认前不得形成 setup`,
    );
    assert.equal(
      out.rule_trace.some(entry => entry.includes(`swing_confirm:5m:low:${center.open_time}`)),
      false,
      `upTo=${upTo} 不得提前记录该摆动点`,
    );
  }

  // 确认根收盘后才形成等待触发的 setup（仍未触发）。
  const confirmed = runReplay({ candles: { '5m': fiveCandles(298) }, quotes: [] });
  assert.equal(confirmed.signal, null);
  assert.ok(confirmed.rule_trace.includes('setup_confirm:2026-01-02T00:50:00Z'));
  assert.ok(
    confirmed.rule_trace.includes(
      'swing_confirm:5m:low:2026-01-02T00:30:00Z:2026-01-02T00:50:00Z',
    ),
  );
  assert.equal(confirmed.decision_reasons.includes('waiting_trigger'), true);
});

/* -------------------------------------------------------------- #2 时间线 -- */

test('时间线：极值/确认/触发/提交/成交分开，信号不回填中心 K 线', () => {
  const out = runReplay();
  assert.ok(out.signal);
  const timeline = buildTimeline(out.signal);
  assert.equal(timeline.extreme_time, '2026-01-02T00:35:00Z');
  assert.equal(timeline.setup_confirm_time, '2026-01-02T00:50:00Z');
  assert.equal(timeline.trigger_close_time, '2026-01-02T00:55:00Z');
  assert.equal(timeline.submit_time, '2026-01-02T00:55:01.000Z');
  assert.equal(timeline.fill_time, '2026-01-02T00:55:01.000Z');

  const at = value => Date.parse(value);
  assert.ok(at(timeline.extreme_time) < at(timeline.setup_confirm_time));
  assert.ok(at(timeline.setup_confirm_time) < at(timeline.trigger_close_time));
  assert.ok(at(timeline.trigger_close_time) < at(timeline.submit_time));
  assert.ok(at(timeline.submit_time) <= at(timeline.fill_time));

  // 极值中心与确认分离：确认 = 中心收盘 + 右侧 3 根（3 × 5m）。
  assert.equal(out.signal.new_extreme.center_close_time, timeline.extreme_time);
  assert.equal(
    at(timeline.setup_confirm_time) - at(timeline.extreme_time),
    3 * FIVE_MINUTES_MS,
  );
  assert.notEqual(timeline.setup_confirm_time, timeline.extreme_time);
  assert.equal(out.signal.trigger_index, 298);
  assert.equal(out.signal.wait_bar_index, 1);

  // 时间线可核对且可 JSON 序列化。
  assert.deepEqual(JSON.parse(JSON.stringify(timeline)), timeline);
});

/* ----------------------------------------------------------- #2b 时间门 -- */

test('时间门：submit−trigger_close ≥30s 才 intent_expired；<30s 正常；命中 blocks 被挡', () => {
  const justUnder = runReplay({
    submit_offset_seconds: 29,
    quotes: quotesAtSubmit('2026-01-02T00:55:29Z'),
  });
  assert.equal(justUnder.rejection_reason, null);
  assert.equal(justUnder.entry.order.order_state, 'filled');
  assert.equal(
    Date.parse(justUnder.signal.submit_time) - Date.parse(justUnder.signal.trigger_close_time),
    29_000,
  );

  const expired = runReplay({ submit_offset_seconds: 30 });
  assert.equal(expired.rejection_reason, 'intent_expired');
  assert.equal(expired.entry.order, null);
  assert.equal(expired.state, 'ended');
  assert.ok(
    expired.rule_trace.includes('entry_reject:intent_expired:2026-01-02T00:55:30.000Z'),
  );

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
  assert.ok(
    blocked.rule_trace.includes('entry_reject:time_window_blocked:2026-01-02T00:55:01.000Z'),
  );
});

/* ----------------------------------------------------- #3 前缀追加不变性 -- */

test('前缀不变性：截断运行与追加未来 K 线在截断时点前逐项一致', () => {
  const full = runReplay();
  const cutoffMs = Date.parse('2026-01-02T00:50:00Z'); // 确认根收盘、触发之前

  // 截断到确认根（含）为止：尚无触发，但截断时点前的决定与完整回放一致。
  const truncated = runReplay({ candles: { '5m': fiveCandles(298) }, quotes: [] });
  assert.equal(truncated.signal, null);
  assert.deepEqual(
    buildVerifyOutput(truncated, cutoffMs).prefix_decisions,
    buildVerifyOutput(full, cutoffMs).prefix_decisions,
    '截断时点前的 setup/触发/失效/入场/退出必须逐项深相等',
  );
  // 更强的证明：截断回放的规则流水必须是完整回放流水的前缀（历史值不变）。
  assert.deepEqual(truncated.rule_trace, full.rule_trace.slice(0, truncated.rule_trace.length));
  assert.ok(full.rule_trace.length > truncated.rule_trace.length);

  // 追加 30 根极端未来 K 线（75/125 交替）：不改既有信号、入场、退出与历史前缀。
  const extended = runReplay({ candles: { '5m': buildIssue56ExtendedFiveMinuteCandles({ count: 30 }) } });
  assert.deepEqual(extended.signal, full.signal);
  assert.deepEqual(extended.entry.order, full.entry.order);
  assert.deepEqual(extended.exits, full.exits);
  assert.equal(extended.entry.average_price, full.entry.average_price);
  assert.deepEqual(
    buildVerifyOutput(extended, cutoffMs).prefix_decisions,
    buildVerifyOutput(full, cutoffMs).prefix_decisions,
  );

  // 截断到含触发根（index 298）：信号与入场与完整回放一致。
  const atTrigger = runReplay({
    candles: { '5m': fiveCandles(299) },
    quotes: buildBaseQuotes().slice(0, 1),
  });
  assert.deepEqual(atTrigger.signal, full.signal);
  assert.deepEqual(atTrigger.entry.order, full.entry.order);
  assert.equal(atTrigger.entry.average_price, full.entry.average_price);
});

/* -------------------------------------------------------------- #4 不足数据 -- */

test('数据不足与未收盘：只等待/observable_only，不读取后续值、不提前触发', () => {
  // warm-up 不足 200 根：observable_only、只等待，不产出信号。
  const insufficient = runReplay({ candles: { '5m': fiveCandles(150) }, quotes: [] });
  assert.equal(insufficient.signal, null);
  assert.equal(insufficient.conclusion, 'NOT RUN');
  assert.equal(insufficient.state, 'waiting_trigger');
  assert.equal(insufficient.decision_reasons.includes('observable_only'), true);
  assert.ok(insufficient.not_run_reasons.some(reason => reason.includes('指标窗口不足或不可观察')));

  // 追加一根未收盘且「本可触发」的未来 K 线：引擎只取 closed，不读取它、不提前触发。
  const unclosedTrigger = buildCandleB(
    B_START_MS + 298 * B_FIVE_MS,
    B_FIVE_MS,
    { open: '94.45', high: '94.90', low: '94.30', close: '94.80', state: 'open' },
  );
  assert.equal(unclosedTrigger.close_time, '2026-01-02T00:55:00Z');
  const withUnclosed = runReplay({
    candles: { '5m': [...fiveCandles(298), unclosedTrigger] },
    quotes: [],
  });
  const withoutUnclosed = runReplay({ candles: { '5m': fiveCandles(298) }, quotes: [] });
  assert.equal(withUnclosed.signal, null);
  assert.equal(withUnclosed.state, 'waiting_trigger');
  assert.equal(withUnclosed.rule_trace.some(entry => entry.startsWith('signal:')), false);
  assert.equal(withUnclosed.decision_reasons.includes('waiting_trigger'), true);
  // 未收盘值未被读取：追加与否，前缀决定完全一致。
  assert.deepEqual(withUnclosed.signal, withoutUnclosed.signal);
  assert.deepEqual(withUnclosed.decision_reasons, withoutUnclosed.decision_reasons);
  assert.deepEqual(withUnclosed.rule_trace, withoutUnclosed.rule_trace);
});

/* -------------------------------------------------------------- #5 成交时序 -- */

test('成交时序：成交价来自提交时点报价与滑点，不取信号收盘价；计入费用；多次新库一致', () => {
  const overrides = {
    submit_offset_seconds: 2,
    quotes: quotesAtSubmit('2026-01-02T00:55:02Z', {
      bid: '94.54',
      ask: '94.55',
      reference_price: '94.55',
      slippage_rate: '0.002',
    }),
  };

  const first = runReplayWithDb(overrides);
  const out = first.output;
  assert.equal(out.rejection_reason, null);
  assert.equal(out.entry.order.order_state, 'filled');

  // 确认延迟：提交 = 触发收盘 + 2s；成交发生在提交时点。
  assert.equal(out.signal.submit_time, '2026-01-02T00:55:02.000Z');
  assert.equal(
    Date.parse(out.signal.submit_time) - Date.parse(out.signal.trigger_close_time),
    2_000,
  );
  assert.equal(out.signal.fill_time, out.signal.submit_time);
  assert.equal(out.entry.order.matched_at, out.signal.submit_time);

  // 成交价来自提交时点 ask 94.55 + 滑点 0.2% 后按 tick 向上取整 = 94.74（不高于限价）。
  assert.equal(out.signal.close, '94.6500');
  const rawWithSlippage = Decimal.parse('94.55').multiply(Decimal.parse('1.002'));
  assert.ok(rawWithSlippage.compare(Decimal.parse('94.74')) <= 0);
  assert.equal(out.entry.average_price, '94.74000000');
  assert.notEqual(out.entry.average_price, out.signal.close);
  assert.equal(out.signal.limit_price, '94.74000000');
  assert.ok(
    Decimal.parse(out.entry.average_price).compare(Decimal.parse(out.signal.limit_price)) <= 0,
    '成交价不得超过限价',
  );
  assert.ok(
    Decimal.parse(out.entry.average_price).compare(Decimal.parse('94.55')) > 0,
    '买入滑点必须对成交方不利',
  );

  // 费用按既有 taker 费率计入，且等于名义额 × 费率。
  assert.ok(Decimal.parse(out.entry.order.total_fee).isPositive());
  const fillNotional = Decimal.parse(out.entry.order.fills[0].notional);
  const expectedFee = fillNotional
    .multiply(Decimal.parse('0.0005'))
    .roundToScale(8, 'half_up');
  assert.equal(out.entry.order.total_fee, expectedFee.toString());

  // 固定样本多次回放：每次全新临时库，输出 JSON 深相等。
  const second = runReplayWithDb(overrides);
  const third = runReplayWithDb(overrides);
  assert.deepEqual(first.output, second.output);
  assert.equal(JSON.stringify(first.output), JSON.stringify(third.output));
  assert.notEqual(first.filePath, second.filePath);
  assert.notEqual(second.filePath, third.filePath);

  // 可成交方向缺失不猜价：缺 ask 时 NOT RUN、不下单、不假设成交价。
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
  assert.equal(missingAsk.conclusion, 'NOT RUN');
  assert.equal(missingAsk.state, 'triggered');
  assert.equal(missingAsk.entry.order, null);
  assert.equal(missingAsk.entry.average_price, null);
  assert.ok(missingAsk.not_run_reasons.some(reason => reason.includes('缺少入场可成交方向报价(ask)')));
});

/* -------------------------------------------------------- #6 参数与 Q3 门 -- */

function readJson(relativePath) {
  const url = new URL(relativePath, import.meta.url);
  return JSON.parse(fs.readFileSync(fileURLToPath(url), 'utf8'));
}

test('参数门：沿用 #55 快照与 rule，OWNER-DECISION owner_confirmed；错快照/缺字段/自填 frozen fail closed', () => {
  const owner55 = readJson('../../../output/issue-55/OWNER-DECISION.json');
  const owner56 = readJson('../../../output/issue-56/OWNER-DECISION.json');

  // 快照 id 由语义版本与参数对象复算一致。
  assert.equal(computeStrategyBSnapshotId(), STRATEGY_B_SNAPSHOT_ID);
  assert.equal(STRATEGY_B_SNAPSHOT_ID, 'B-v0.1-research-2040ff951dbca4d8');
  assert.equal(STRATEGY_B_RULE_VERSION, 'B-v0.1');
  assert.equal(STRATEGY_B_SEMANTICS_VERSION, 'B-v0.1-contract-v1');

  // #55 owner 记录：owner_confirmed / frozen=true。
  const eval55 = evaluateOwnerDecision(owner55, STRATEGY_B_SNAPSHOT_ID);
  assert.equal(eval55.state, 'owner_confirmed');
  assert.equal(eval55.frozen, true);
  assert.deepEqual(eval55.missing, []);
  assert.deepEqual(eval55.mismatch, []);

  // #56 证据包记录：沿用 #55 批准值，六项决策字段齐全，无自填 frozen，且同样 owner_confirmed。
  assert.equal(owner56.status, 'owner_confirmed');
  assert.equal(owner56.decision_owner, owner55.decision_owner);
  assert.equal(owner56.decided_at, owner55.decided_at);
  assert.equal(owner56.approved_snapshot_id, owner55.approved_snapshot_id);
  assert.equal(owner56.approved_rule_version, owner55.approved_rule_version);
  assert.equal(owner56.approval_of_values, owner55.approval_of_values);
  assert.deepEqual(owner56.binding_samples, owner55.binding_samples);
  assert.equal(Object.prototype.hasOwnProperty.call(owner56, 'frozen'), false);
  assert.ok(owner56.decision_ref.includes('issuecomment-7978631345'), '#56 准入评论');
  assert.ok(owner56.decision_ref.includes('issuecomment-7976687311'), '#55 owner 评论');
  const eval56 = evaluateOwnerDecision(owner56, STRATEGY_B_SNAPSHOT_ID);
  assert.equal(eval56.state, 'owner_confirmed');
  assert.equal(eval56.frozen, true);

  // 回放输出沿用 #55：产品默认参数状态恒为 pending_owner_decision（不自动冻结）。
  const out = runReplay();
  assert.equal(out.rule_version, STRATEGY_B_RULE_VERSION);
  assert.equal(out.semantics_version, STRATEGY_B_SEMANTICS_VERSION);
  assert.equal(out.snapshot_id, STRATEGY_B_SNAPSHOT_ID);
  assert.deepEqual(out.parameter_status, STRATEGY_B_PARAMETER_STATUS);
  assert.deepEqual(out.parameter_status, {
    state: 'pending_owner_decision',
    frozen: false,
    owner_decision_ref: null,
  });
  assert.deepEqual(out.params, STRATEGY_B_RESEARCH_PARAMS_V01);

  // fail closed：错快照、缺字段、自填 frozen、拒绝批准值。
  const wrongSnapshot = evaluateOwnerDecision(
    owner55,
    'B-v0.1-research-deadbeefdeadbeef',
  );
  assert.equal(wrongSnapshot.state, 'pending_owner_decision');
  assert.equal(wrongSnapshot.frozen, false);
  assert.ok(wrongSnapshot.mismatch.includes('approved_snapshot_id'));

  const missingField = evaluateOwnerDecision(
    { ...owner55, decision_owner: undefined },
    STRATEGY_B_SNAPSHOT_ID,
  );
  assert.equal(missingField.state, 'pending_owner_decision');
  assert.equal(missingField.frozen, false);
  assert.ok(missingField.missing.includes('decision_owner'));

  const selfFilledFrozen = evaluateOwnerDecision(
    { ...owner55, frozen: true },
    STRATEGY_B_SNAPSHOT_ID,
  );
  assert.equal(selfFilledFrozen.state, 'pending_owner_decision');
  assert.equal(selfFilledFrozen.frozen, false);
  assert.ok(selfFilledFrozen.mismatch.includes('frozen'));

  const notApproved = evaluateOwnerDecision(
    { ...owner55, approval_of_values: false },
    STRATEGY_B_SNAPSHOT_ID,
  );
  assert.equal(notApproved.state, 'pending_owner_decision');
  assert.equal(notApproved.frozen, false);
  assert.ok(notApproved.mismatch.includes('approval_of_values'));

  // 别名一致：`replayStrategyB` 就是 v0.1 确定性回放。
  assert.equal(replayStrategyB, replayStrategyBV01);
});

/* ---------------------------------------------------- #6b 前缀验证输出基线 -- */

test('StrategyBPrefixVerifyOutput：结构完整、不可变、可 JSON 序列化、确定性', () => {
  const overrides = { submit_offset_seconds: 2, quotes: quotesAtSubmit('2026-01-02T00:55:02Z') };
  const first = runReplayWithDb(overrides);
  const cutoffMs = Date.parse('2026-01-02T00:55:02.000Z');
  const verify = buildVerifyOutput(first.output, cutoffMs);
  assert.equal(Object.isFrozen(verify), true);
  assert.deepEqual(Object.keys(verify).sort(), [
    'conclusion',
    'database_dump',
    'decision_reasons',
    'entry',
    'exits',
    'invalidation',
    'parameter_status',
    'params',
    'prefix_decisions',
    'rejection_reason',
    'rule_trace',
    'rule_version',
    'same_bar_stop_first',
    'sample_id',
    'semantics_version',
    'signal',
    'snapshot_id',
    'state',
    'timeline',
  ]);
  assert.deepEqual(verify.prefix_decisions.trigger, {
    trigger_close_time: '2026-01-02T00:55:00Z',
    submit_time: '2026-01-02T00:55:02.000Z',
    signal_grade: 'macd_plus_rsi_volume',
  });
  assert.equal(verify.prefix_decisions.entry.order_state, 'filled');
  assert.equal(verify.timeline.fill_time, '2026-01-02T00:55:02.000Z');
  assert.deepEqual(JSON.parse(JSON.stringify(verify)), verify);

  const second = buildVerifyOutput(runReplay(overrides), cutoffMs);
  assert.deepEqual(second, verify);
  assert.equal(JSON.stringify(second), JSON.stringify(verify));
});
