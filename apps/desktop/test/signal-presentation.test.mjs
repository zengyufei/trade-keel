import assert from 'node:assert/strict';
import test from 'node:test';

import {
  findSignalEvidenceSample,
  SIGNAL_EVIDENCE_SAMPLES,
} from '../dist/trade/signal-evidence-catalog.js';
import {
  DECISION_REASON_LABELS,
  GRADE_LABELS,
  INVALIDATION_LABELS,
  STATE_LABELS,
  ZONE_SOURCE_LABELS,
  REJECTION_LABELS,
  deriveFreezeState,
  deriveSignalVerdict,
  describeDecisionReason,
  describeRejection,
  formatFloat4,
  formatUtcTime,
  isMissing,
} from '../dist/trade/signal-presentation.js';

/**
 * 契约 §9 中 signal-presentation 的自动化断言：
 * verdict 六值全覆盖与优先级、冻结 4 分支、词典键集 29/12/7/4/3/4、isMissing 边界。
 */

const ALL_VERDICTS = ['rejected', 'established', 'invalidated', 'waiting', 'not_run', 'unknown'];

/** 契约附录 A 的 29 码（与 t2-execution-contract.md §9.2 的键集合一致）。 */
const REJECTION_CODES = [
  'risk_trade_limit',
  'risk_total_limit',
  'risk_daily_stop',
  'risk_weekly_stop',
  'risk_drawdown_stop',
  'risk_trading_disarmed',
  'risk_stop_too_wide',
  'risk_stop_direction_invalid',
  'risk_leverage_unsupported',
  'risk_user_limit',
  'risk_below_min_qty',
  'risk_insufficient_balance',
  'risk_budget_exhausted',
  'risk_unknown_position',
  'whitelist_denied',
  'product_unauthorized',
  'short_not_supported',
  'time_window_blocked',
  'stale_market_data',
  'data_gap',
  'instrument_incomplete',
  'duplicate_intent',
  'intent_expired',
  'setup_expired',
  'unknown_state_reconcile_required',
  'protection_unconfirmed',
  'exchange_rejected',
  'trade_state_conflict',
  'trade_position_conflict',
];

function sample(id) {
  return findSignalEvidenceSample(id);
}

function withOutput(record, outputPatch) {
  return { ...record, output: { ...record.output, ...outputPatch } };
}

test('词典键集 = 29 / 12 / 7 / 4 / 3 / 4，拒单码与 §9.2 全量一致', () => {
  assert.equal(Object.keys(REJECTION_LABELS).length, 29);
  assert.equal(Object.keys(DECISION_REASON_LABELS).length, 12);
  assert.equal(Object.keys(STATE_LABELS).length, 7);
  assert.equal(Object.keys(GRADE_LABELS).length, 4);
  assert.equal(Object.keys(INVALIDATION_LABELS).length, 3);
  assert.equal(Object.keys(ZONE_SOURCE_LABELS).length, 4);

  assert.deepEqual(
    [...Object.keys(REJECTION_LABELS)].sort(),
    [...REJECTION_CODES].sort(),
    '拒单词典键集合必须与契约附录 A 的 29 码完全一致',
  );

  for (const code of REJECTION_CODES) {
    const entry = REJECTION_LABELS[code];
    assert.ok(['风险', '权限·范围', '时间·数据', '执行'].includes(entry.group), `${code} 分组`);
    assert.ok(typeof entry.label === 'string' && entry.label.length > 0, `${code} 中文名`);
    assert.equal(typeof entry.docQuote, 'boolean', `${code} docQuote`);
  }

  // 附录 A 带 `*` 的文档原句释义共 14 个（契约 §12 写 13 与附录 A 不一致；
  // 实现以附录 A 与派单口径「docQuote 照附录 A」为准）。
  const docQuoted = REJECTION_CODES.filter(code => REJECTION_LABELS[code].docQuote);
  assert.equal(docQuoted.length, 14, '带 * 的文档原句释义应为 14 个');

  const grouped = { 风险: 0, '权限·范围': 0, '时间·数据': 0, 执行: 0 };
  for (const code of REJECTION_CODES) {
    grouped[REJECTION_LABELS[code].group] += 1;
  }
  assert.deepEqual(grouped, { 风险: 14, '权限·范围': 3, '时间·数据': 4, 执行: 8 });
});

test('未知拒单码走固定 fallback（不隐藏、不臆造）', () => {
  const descriptor = describeRejection('custom_unknown_code');
  assert.equal(descriptor.unknown, true);
  assert.equal(descriptor.group, '未收录');
  assert.ok(descriptor.label.includes('未知领域码 `custom_unknown_code`（未收录 · 仍为拒单）'));
  assert.equal(describeRejection('risk_stop_too_wide').note, null);
  assert.equal(describeRejection('protection_unconfirmed').note, '保护覆盖未确认（uncovered_quantity > 0）');
  assert.equal(describeDecisionReason('some_new_reason'), 'some_new_reason');
});

test('isMissing 边界：0 与 false 不是缺项，null/空串/非有限数才是', () => {
  for (const value of [null, undefined, '', '   ', NaN, Infinity, -Infinity]) {
    assert.equal(isMissing(value), true, `${String(value)} 应判缺项`);
  }
  for (const value of [0, -0, 0.0, false, '0', 3, -1]) {
    assert.equal(isMissing(value), false, `${String(value)} 不应判缺项`);
  }
});

test('时间与浮点展示：UTC 格式、秒非零补秒、4 位小数', () => {
  assert.equal(formatUtcTime('2026-01-02T01:45:00Z'), '2026-01-02 01:45 UTC');
  assert.equal(formatUtcTime('2026-01-02T01:50:01.000Z'), '2026-01-02 01:50:01 UTC');
  assert.equal(formatUtcTime(null), null);
  assert.equal(formatUtcTime('not-a-time'), null);
  assert.equal(formatFloat4(-0.8968766387278322), '-0.8969');
  assert.equal(formatFloat4(14.64801904845882), '14.6480');
  assert.equal(formatFloat4(null), null);
});

test('verdict 六值全覆盖：11 条固定样本的期望结论', () => {
  const expected = {
    'S57-S16': 'established',
    'S57-S11': 'waiting',
    'S57-S17': 'invalidated',
    'S57-S21': 'rejected',
    'S57-S20': 'established',
    'S57-OBS': 'waiting',
    'S57-NOT-RUN': 'not_run',
    'S57-MISSING': 'established',
    'S57-CONFLICT': 'unknown',
    'S57-FROZEN-OWNER': 'established',
    'S57-FREEZE-UNKNOWN': 'established',
  };

  const seen = new Set();
  for (const record of SIGNAL_EVIDENCE_SAMPLES) {
    const result = deriveSignalVerdict(record);
    seen.add(result.verdict);
    assert.equal(result.verdict, expected[record.record_id], `${record.record_id} verdict`);
    assert.ok(result.headline.length > 0);
    assert.ok(result.subline.length > 0);
    assert.ok(['ok', 'bad', 'warn', 'idle'].includes(result.tone));
  }
  assert.deepEqual([...seen].sort(), [...ALL_VERDICTS].sort(), '六种 verdict 全部出现');
});

test('S20：signal 非空压过历史失效，副行保留回放未运行原文', () => {
  const result = deriveSignalVerdict(sample('S57-S20'));
  assert.equal(result.verdict, 'established');
  assert.ok(!result.inconsistency);
  assert.ok(result.subline.includes('回放未运行：'));
  assert.ok(result.subline.includes('缺少提交时点报价:2026-01-02T02:25:01.000Z'));
  // 历史失效仍然存在，但不得覆盖当前信号。
  assert.equal(sample('S57-S20').output.invalidation.type, 'invalidated_wait_timeout');
});

test('S34 场景：拒单码优先于已触发信号（protection_unconfirmed）', () => {
  const s34 = withOutput(sample('S57-S16'), {
    state: 'entry_reconciled',
    rejection_reason: 'protection_unconfirmed',
  });
  const result = deriveSignalVerdict(s34);
  assert.equal(result.verdict, 'rejected');
  assert.equal(result.tone, 'bad');
  assert.ok(result.headline.includes('已拒绝：保护单未确认'));
  assert.ok(result.subline.includes('protection_unconfirmed'));
  assert.ok(result.subline.includes('§9.2 执行'));
});

test('失效判定：state=invalidated 或 signal=null 且 invalidation 非空', () => {
  const invalidatedByState = withOutput(sample('S57-S17'), { invalidation: null });
  assert.equal(deriveSignalVerdict(invalidatedByState).verdict, 'invalidated');
  assert.ok(deriveSignalVerdict(invalidatedByState).headline.includes('失效类型未记录'));

  const invalidatedByRecord = withOutput(sample('S57-S17'), { state: 'ended' });
  const result = deriveSignalVerdict(invalidatedByRecord);
  assert.equal(result.verdict, 'invalidated');
  assert.ok(result.headline.includes('等待超时（12 根 5m 内未触发）'));
  assert.ok(result.subline.includes('2026-01-02 01:50 UTC'));
  assert.ok(result.subline.includes('根序号 309'));
});

test('观察误用 → unknown + 结构冲突文案（防御）', () => {
  const misuse = withOutput(sample('S57-OBS'), { state: 'triggered' });
  const result = deriveSignalVerdict(misuse);
  assert.equal(result.verdict, 'unknown');
  assert.equal(result.inconsistency, '数据不一致：等待观测与回放状态冲突，按未成立展示');

  const bothPresent = { ...sample('S57-OBS'), output: { ...sample('S57-S16').output } };
  assert.equal(deriveSignalVerdict(bothPresent).verdict, 'unknown');
});

test('硬条件冲突 → unknown + 信号冲突文案；不出现「满足入场条件」', () => {
  const conflict = deriveSignalVerdict(sample('S57-CONFLICT'));
  assert.equal(conflict.verdict, 'unknown');
  assert.equal(conflict.inconsistency, '数据不一致：信号记录与硬条件结论冲突，按未成立展示');
  assert.ok(!conflict.headline.includes('满足入场条件'));
});

test('等待态三主句：无 MACD 背离 / 证据齐备 / 其他', () => {
  const noMacd = deriveSignalVerdict(sample('S57-S11'));
  assert.equal(noMacd.verdict, 'waiting');
  assert.equal(noMacd.headline, '未成立 · 无 MACD 背离（硬条件未满足）→ 不可入场');
  assert.equal(noMacd.subline, '暂无其他原因');

  const ready = deriveSignalVerdict(sample('S57-OBS'));
  assert.equal(ready.headline, '等待触发：证据齐备，待收盘穿越 23.6% 阈值（不可提前入场）');
  assert.ok(ready.subline.includes('确认后第 1–12 根 5m 内仅收盘穿越有效；未触发前不可入场。'));

  const other = withOutput(sample('S57-S11'), { decision_reasons: ['waiting_trigger'] });
  assert.equal(deriveSignalVerdict(other).headline, '尚未成立：等待中');
});

test('NOT RUN：无 signal 时结论为 not_run，副行保留原因原文', () => {
  const result = deriveSignalVerdict(sample('S57-NOT-RUN'));
  assert.equal(result.verdict, 'not_run');
  assert.equal(result.headline, '未运行：无信号结论');
  assert.ok(result.subline.includes('缺少入场可成交方向报价(ask):2026-01-02T00:55:01Z'));
});

test('冻结映射 4 分支 + 引用三态；状态矛盾/缺失 fail closed', () => {
  const frozen = deriveFreezeState({
    state: 'owner_confirmed',
    frozen: true,
    owner_decision_ref: 'zengyufei/trade-keel#55#issuecomment-7976687311',
  });
  assert.equal(frozen.dataState, 'owner_confirmed');
  assert.equal(frozen.variant, 'frozen');
  assert.equal(frozen.badge, 'owner 已确认 · 已冻结');
  assert.ok(frozen.banner.includes('owner 已确认 · 已冻结'));
  assert.equal(frozen.refKind, 'text', '非 http(s) 引用必须按纯文本');
  assert.equal(frozen.refText, 'zengyufei/trade-keel#55#issuecomment-7976687311');

  const pending = deriveFreezeState({ state: 'pending_owner_decision', frozen: false, owner_decision_ref: null });
  assert.equal(pending.dataState, 'research_baseline_not_frozen');
  assert.equal(pending.variant, 'pending');
  assert.equal(pending.badge, '研究快照 · 未冻结');
  assert.equal(pending.refText, '未提供决定引用');
  assert.equal(pending.refKind, 'none');

  const missing = deriveFreezeState(null);
  assert.equal(missing.variant, 'unknown');
  assert.equal(missing.dataState, 'research_baseline_not_frozen');
  assert.equal(missing.badge, '冻结状态未知 · 按未冻结');
  assert.equal(missing.banner, '冻结状态未知 — 按未冻结展示，不构成入场依据。');

  const unknownState = deriveFreezeState({ state: 'approved', frozen: true, owner_decision_ref: null });
  assert.equal(unknownState.variant, 'unknown');

  const ownerButUnfrozen = deriveFreezeState({ state: 'owner_confirmed', frozen: false, owner_decision_ref: null });
  assert.equal(ownerButUnfrozen.variant, 'unknown');

  const pendingButFrozen = deriveFreezeState({ state: 'pending_owner_decision', frozen: true, owner_decision_ref: null });
  assert.equal(pendingButFrozen.variant, 'unknown');

  const urlRef = deriveFreezeState({
    state: 'owner_confirmed',
    frozen: true,
    owner_decision_ref: ['https', ':', '//example.com/decision'].join(''),
  });
  assert.equal(urlRef.refKind, 'url');
});
