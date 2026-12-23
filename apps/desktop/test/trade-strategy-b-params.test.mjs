import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';

import {
  STRATEGY_B_PARAMETER_STATUS,
  STRATEGY_B_RESEARCH_PARAMS_V01,
  STRATEGY_B_RULE_VERSION,
  STRATEGY_B_SEMANTICS_VERSION,
  STRATEGY_B_SNAPSHOT_ID,
  canonicalJson,
  computeStrategyBSnapshotId,
  evaluateOwnerDecision,
  sha256Hex,
} from '../dist/trade/index.js';

const REPO_ROOT = new URL('../../../', import.meta.url);

test('策略 B 参数快照：键顺序、冻结与固定值', () => {
  assert.equal(STRATEGY_B_RULE_VERSION, 'B-v0.1');
  assert.equal(STRATEGY_B_SEMANTICS_VERSION, 'B-v0.1-contract-v1');
  assert.equal(Object.isFrozen(STRATEGY_B_RESEARCH_PARAMS_V01), true);
  assert.equal(Object.isFrozen(STRATEGY_B_RESEARCH_PARAMS_V01.key_zone_timeframes), true);
  assert.equal(Object.isFrozen(STRATEGY_B_RESEARCH_PARAMS_V01.key_zone_sources), true);
  assert.deepEqual(STRATEGY_B_RESEARCH_PARAMS_V01.key_zone_timeframes, ['1h', '1d']);
  assert.deepEqual(STRATEGY_B_RESEARCH_PARAMS_V01.key_zone_sources, [
    'confirmed_swing_high',
    'confirmed_swing_low',
    'previous_utc_day_high',
    'previous_utc_day_low',
  ]);
  assert.equal(STRATEGY_B_RESEARCH_PARAMS_V01.swing_left_bars, 3);
  assert.equal(STRATEGY_B_RESEARCH_PARAMS_V01.swing_right_bars, 3);
  assert.equal(STRATEGY_B_RESEARCH_PARAMS_V01.swing_strict, true);
  assert.equal(STRATEGY_B_RESEARCH_PARAMS_V01.key_zone_width_atr_multiple, '0.25');
  assert.equal(STRATEGY_B_RESEARCH_PARAMS_V01.macd_fast, 12);
  assert.equal(STRATEGY_B_RESEARCH_PARAMS_V01.macd_slow, 26);
  assert.equal(STRATEGY_B_RESEARCH_PARAMS_V01.macd_signal, 9);
  assert.equal(STRATEGY_B_RESEARCH_PARAMS_V01.fib_trigger_ratio, '0.236');
  assert.equal(STRATEGY_B_RESEARCH_PARAMS_V01.fib_first_target_ratio, '0.382');
  assert.equal(STRATEGY_B_RESEARCH_PARAMS_V01.fib_final_target_ratio, '0.667');
  assert.equal(STRATEGY_B_RESEARCH_PARAMS_V01.wait_max_5m_bars, 12);
  assert.equal(STRATEGY_B_RESEARCH_PARAMS_V01.stop_atr_multiple, '0.2');
  assert.equal(STRATEGY_B_RESEARCH_PARAMS_V01.max_stop_distance_ratio, '0.01');
  assert.equal(STRATEGY_B_RESEARCH_PARAMS_V01.default_risk_per_trade_rate, '0.005');
  assert.equal(STRATEGY_B_RESEARCH_PARAMS_V01.first_target_reduce_fraction, '0.5');
  assert.equal(STRATEGY_B_RESEARCH_PARAMS_V01.trailing_atr_multiple, '0.2');
  assert.equal(STRATEGY_B_RESEARCH_PARAMS_V01.breakeven_after_first_target, true);
  assert.equal(STRATEGY_B_RESEARCH_PARAMS_V01.max_holding_bars, null);
  assert.deepEqual(Object.keys(STRATEGY_B_RESEARCH_PARAMS_V01), [
    'key_zone_timeframes',
    'key_zone_sources',
    'swing_left_bars',
    'swing_right_bars',
    'swing_strict',
    'key_zone_atr_bar',
    'key_zone_atr_period',
    'key_zone_width_atr_multiple',
    'entry_bar',
    'macd_fast',
    'macd_slow',
    'macd_signal',
    'rsi_period',
    'volume_lookback_bars',
    'volume_median_ratio',
    'fib_trigger_ratio',
    'fib_first_target_ratio',
    'fib_final_target_ratio',
    'invalidation_new_extreme',
    'invalidation_zone_leave_atr_multiple',
    'wait_max_5m_bars',
    'stop_atr_bar',
    'stop_atr_period',
    'stop_atr_multiple',
    'max_stop_distance_ratio',
    'default_risk_per_trade_rate',
    'first_target_reduce_fraction',
    'trailing_swing_bars_left',
    'trailing_swing_bars_right',
    'trailing_atr_multiple',
    'breakeven_after_first_target',
    'max_holding_bars',
  ]);
  assert.throws(() => {
    STRATEGY_B_RESEARCH_PARAMS_V01.wait_max_5m_bars = 99;
  }, TypeError);
});

test('策略 B 参数快照：snapshot_id 可复算且 canonicalJson 按键升序', () => {
  assert.deepEqual(JSON.parse(canonicalJson({ b: 1, a: { d: 2, c: [3, 4] } })), {
    a: { c: [3, 4], d: 2 },
    b: 1,
  });
  assert.equal(
    canonicalJson({ b: 1, a: 2 }),
    canonicalJson({ a: 2, b: 1 }),
  );
  const digest = sha256Hex(
    canonicalJson({
      semantics: STRATEGY_B_SEMANTICS_VERSION,
      params: STRATEGY_B_RESEARCH_PARAMS_V01,
    }),
  );
  const expected = `B-v0.1-research-${digest.slice(0, 16)}`;
  assert.equal(STRATEGY_B_SNAPSHOT_ID, expected);
  assert.match(STRATEGY_B_SNAPSHOT_ID, /^B-v0\.1-research-[0-9a-f]{16}$/);
  assert.equal(computeStrategyBSnapshotId(), expected);
  // 任一参数改动都会产生不同快照 id。
  const changed = {
    ...STRATEGY_B_RESEARCH_PARAMS_V01,
    wait_max_5m_bars: 13,
  };
  assert.notEqual(computeStrategyBSnapshotId(changed), expected);
});

test('策略 B 参数门：默认状态恒为待 owner 决策', () => {
  assert.deepEqual(STRATEGY_B_PARAMETER_STATUS, {
    state: 'pending_owner_decision',
    frozen: false,
    owner_decision_ref: null,
  });
  assert.equal(Object.isFrozen(STRATEGY_B_PARAMETER_STATUS), true);
});

test('策略 B 参数门：evaluateOwnerDecision fail closed 与完整 owner 记录', () => {
  const valid = {
    status: 'owner_confirmed',
    decision_owner: 'owner',
    decided_at: '2026-12-31T00:00:00Z',
    approved_snapshot_id: STRATEGY_B_SNAPSHOT_ID,
    approved_rule_version: STRATEGY_B_RULE_VERSION,
    approval_of_values: true,
    binding_samples: ['issue55-long-base'],
    decision_ref: 'https://example.invalid/issues/55#issuecomment-1',
  };
  const ok = evaluateOwnerDecision(valid, STRATEGY_B_SNAPSHOT_ID);
  assert.equal(ok.state, 'owner_confirmed');
  assert.equal(ok.frozen, true);
  assert.deepEqual(ok.missing, []);
  assert.deepEqual(ok.mismatch, []);

  const pendingCases = [
    undefined,
    null,
    {},
    { ...valid, status: 'pending_owner_decision' },
    { ...valid, decision_owner: null },
    { ...valid, decided_at: '' },
    { ...valid, approved_snapshot_id: 'B-v0.1-research-0000000000000000' },
    { ...valid, approved_rule_version: 'B-v0.2' },
    { ...valid, approval_of_values: false },
    { ...valid, approval_of_values: null },
    { ...valid, binding_samples: [] },
    { ...valid, binding_samples: [' '] },
    { ...valid, decision_ref: null },
    { ...valid, frozen: true },
    { ...valid, status: 'pending_owner_decision', frozen: true },
  ];
  for (const record of pendingCases) {
    const evaluation = evaluateOwnerDecision(record, STRATEGY_B_SNAPSHOT_ID);
    assert.equal(
      evaluation.state,
      'pending_owner_decision',
      `必须 fail closed: ${JSON.stringify(record)}`,
    );
    assert.equal(evaluation.frozen, false);
    assert.ok(evaluation.missing.length + evaluation.mismatch.length > 0);
  }
  const wrongSnapshot = evaluateOwnerDecision(valid, 'B-v0.1-research-ffffffffffffffff');
  assert.equal(wrongSnapshot.state, 'pending_owner_decision');
  assert.ok(wrongSnapshot.mismatch.includes('approved_snapshot_id'));
});

test('验收包 OWNER-DECISION 为 owner 确认记录且 README 顶部标注 owner_confirmed', () => {
  const ownerDecisionPath = new URL('output/issue-55/OWNER-DECISION.json', REPO_ROOT);
  const readmePath = new URL('output/issue-55/README.md', REPO_ROOT);
  if (!fs.existsSync(ownerDecisionPath)) {
    assert.fail('缺少 output/issue-55/OWNER-DECISION.json');
  }
  const record = JSON.parse(fs.readFileSync(ownerDecisionPath, 'utf8'));
  assert.deepEqual(record, {
    status: 'owner_confirmed',
    decision_owner: '曾玉飞',
    decided_at: '2026-12-22',
    approved_snapshot_id: 'B-v0.1-research-2040ff951dbca4d8',
    approved_rule_version: 'B-v0.1',
    approval_of_values: true,
    binding_samples: [
      'https://github.com/zengyufei/trade-keel/issues/55#issuecomment-7930101120',
    ],
    decision_ref:
      'https://github.com/zengyufei/trade-keel/issues/55#issuecomment-7976687311',
  });
  // frozen 只能由 evaluateOwnerDecision 推导，记录内不得自带该键。
  assert.equal(Object.hasOwn(record, 'frozen'), false);
  const evaluation = evaluateOwnerDecision(record, STRATEGY_B_SNAPSHOT_ID);
  assert.deepEqual(evaluation, {
    state: 'owner_confirmed',
    frozen: true,
    missing: [],
    mismatch: [],
  });

  const readme = fs.readFileSync(readmePath, 'utf8');
  const head = readme.split('\n').slice(0, 12).join('\n');
  assert.match(head, /owner_confirmed/);
  assert.match(head, /frozen.*true/);
  assert.match(head, /曾玉飞/);
  assert.match(head, /2026-12-22/);
  assert.match(head, /B-v0\.1-research-2040ff951dbca4d8/);
  assert.match(
    head,
    /https:\/\/github\.com\/zengyufei\/trade-keel\/issues\/55#issuecomment-7976687311/,
  );
  assert.doesNotMatch(
    readme,
    /待 owner 决策：参数未冻结，本票不得宣称参数已批准或验收通过/,
  );
  assert.doesNotMatch(readme, /参数已冻结|验收通过|已批准默认|已验证最优/);
});
