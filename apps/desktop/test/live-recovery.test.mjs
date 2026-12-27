/**
 * 恢复生命周期领域测试（#68 / REQ-T7-05，契约 v1.2 §5 / §8 A-03、A-04）。
 *
 * 覆盖：纯状态机初始态与事件迁移、「对账成功」判据真值表、
 * `TradingArmGate` 默认关闭与 `evaluateRiskGate` 的拒绝口径。
 * 不联网、不读凭证、不落库。
 */

import assert from 'node:assert/strict';
import test from 'node:test';

import { isReconcileSuccess, RecoveryLifecycle } from '../dist/trade/live-recovery.js';
import { makeScope } from '../dist/trade/index.js';
import { TradingArmGate, evaluateRiskGate } from '../dist/trade/recovery.js';
import { buildDrillRecoveryReport } from '../dist/main/live-safety-service.js';

const SCOPE = makeScope('live', 'acct_live_recovery_domain');
const T1 = '2026-12-27T02:00:00Z';
const T2 = '2026-12-27T02:00:10Z';

test('A-03 启动即 armed=false：状态机初始快照关闭、无事件计数', () => {
  const lifecycle = new RecoveryLifecycle();
  assert.deepEqual(lifecycle.snapshot(), {
    armed: false,
    phase: 'running',
    last_event_kind: null,
    last_event_at: null,
    suspend_count: 0,
    resume_count: 0,
  });
  assert.equal(new TradingArmGate(SCOPE).isArmed, false, '闸门默认关闭');
});

test('suspend：armed=false、phase=suspended、changed 反映原启用态', () => {
  const lifecycle = new RecoveryLifecycle();
  const first = lifecycle.onSuspend({ kind: 'suspend', occurred_at: T1 });
  assert.equal(first.changed, false, '初始已关闭 ⇒ 无状态变化');
  assert.equal(first.kind, 'suspend');
  assert.equal(first.snapshot.armed, false);
  assert.equal(first.snapshot.phase, 'suspended');
  assert.equal(first.snapshot.last_event_kind, 'suspend');
  assert.equal(first.snapshot.last_event_at, T1);
  assert.equal(first.snapshot.suspend_count, 1);

  const armed = new RecoveryLifecycle();
  armed.onResume({ kind: 'resume', occurred_at: T1 });
  const transition = armed.onSuspend({ kind: 'suspend', occurred_at: T2 });
  assert.equal(transition.changed, false, '状态机自身从不启用 ⇒ changed 恒 false');
});

test('resume：armed=false、phase=running、事件计数递增', () => {
  const lifecycle = new RecoveryLifecycle();
  lifecycle.onSuspend({ kind: 'suspend', occurred_at: T1 });
  const resume = lifecycle.onResume({ kind: 'resume', occurred_at: T2 });
  assert.equal(resume.snapshot.armed, false);
  assert.equal(resume.snapshot.phase, 'running');
  assert.equal(resume.snapshot.last_event_kind, 'resume');
  assert.equal(resume.snapshot.last_event_at, T2);
  assert.equal(resume.snapshot.suspend_count, 1);
  assert.equal(resume.snapshot.resume_count, 1);
});

test('snapshot 返回新对象：外部改动不影响内部状态', () => {
  const lifecycle = new RecoveryLifecycle();
  const snapshot = lifecycle.snapshot();
  assert.notEqual(snapshot, lifecycle.snapshot(), '每次返回新对象');
  lifecycle.onSuspend({ kind: 'suspend', occurred_at: T1 });
  assert.equal(lifecycle.snapshot().suspend_count, 1);
});

test('isReconcileSuccess 真值表：仅 healthy + has_reconcile_result 才为真', () => {
  const cases = [
    [{ level: 'healthy', has_reconcile_result: true }, true],
    [{ level: 'healthy', has_reconcile_result: false }, false],
    [{ level: 'unknown', has_reconcile_result: true }, false],
    [{ level: 'unknown', has_reconcile_result: false }, false],
    [{ level: 'degraded', has_reconcile_result: true }, false],
    [{ level: '', has_reconcile_result: true }, false],
  ];
  for (const [input, expected] of cases) {
    assert.equal(isReconcileSuccess(input), expected, `input=${JSON.stringify(input)}`);
  }
});

test('A-04 armed=false：increase_risk 被 risk_trading_disarmed 拒；降风险 / 撤单 / 保护维护 / 对账放行', () => {
  const cleanReport = buildDrillRecoveryReport(SCOPE, {
    unknown_state: false,
    uncovered_quantity: '0.00000000',
    halt_flags: 'none',
  });
  const gate = new TradingArmGate(SCOPE);
  assert.equal(gate.isArmed, false);

  const increase = gate.evaluate(cleanReport, 'increase_risk');
  assert.equal(increase.allowed, false);
  assert.equal(increase.reason_code, 'risk_trading_disarmed');

  for (const action of ['reduce_risk', 'cancel', 'protection_maintenance', 'reconcile']) {
    const decision = gate.evaluate(cleanReport, action);
    assert.equal(decision.allowed, true, `${action} 必须放行`);
    assert.equal(decision.reason_code, null);
  }
});

test('A-04 前提口径：unknown_state / 未覆盖持仓先于 disarmed 命中（不互相顶替）', () => {
  const unknownReport = buildDrillRecoveryReport(SCOPE, { unknown_state: true });
  assert.equal(
    evaluateRiskGate(unknownReport, 'increase_risk', false).reason_code,
    'unknown_state_reconcile_required',
  );
  const uncoveredReport = buildDrillRecoveryReport(SCOPE, {
    unknown_state: false,
    uncovered_quantity: '0.10000000',
  });
  assert.equal(
    evaluateRiskGate(uncoveredReport, 'increase_risk', false).reason_code,
    'protection_unconfirmed',
  );
});

test('A-11 前置：对账成功判据不给闸门任何启用能力（arm() 只在显式动作）', () => {
  const gate = new TradingArmGate(SCOPE);
  assert.equal(isReconcileSuccess({ level: 'healthy', has_reconcile_result: true }), true);
  assert.equal(gate.isArmed, false, '判据成立也不改变闸门');
});
