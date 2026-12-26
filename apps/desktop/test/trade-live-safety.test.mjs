/**
 * #67 领域层验收：人工急停 / 解除与保护只读呈现。
 *
 * 覆盖契约 §8 的 A-05、A-06（状态幂等）、A-07、A-08、A-09、A-10，以及 §9 的 N-01/N-02/N-03
 * 所依赖的断言面。全部为本地合成数据：无网络、无真实凭证、无任何写接口。
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { makeScope } from '../dist/trade/index.js';
import {
  createStaticProtectionPort,
  LIVE_PROTECTION_PORT_IS_WRITE_FREE,
  LiveHaltControl,
} from '../dist/trade/live-safety.js';
import { evaluateRiskGate } from '../dist/trade/recovery.js';
import { buildDrillRecoveryReport } from '../dist/main/live-safety-service.js';

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SCOPE = makeScope('live', 'acct_live_safety');
const NOW = '2026-12-26T00:00:00Z';

function protectionOrders() {
  return JSON.parse(fs.readFileSync(path.join(projectRoot, 'test', 'fixtures', 'live-protection-orders.json'), 'utf8'));
}

function cleanReport() {
  return buildDrillRecoveryReport(SCOPE, {
    unknown_state: false,
    uncovered_quantity: '0.00000000',
    halt_flags: 'none',
  });
}

test('A-07 保护端口类型级无写方法，静态端口只有只读成员', () => {
  assert.equal(LIVE_PROTECTION_PORT_IS_WRITE_FREE, true);
  const port = createStaticProtectionPort(SCOPE, protectionOrders(), NOW);
  const allowed = ['name', 'writable', 'stats', 'queryProtectionOrders'];
  assert.deepEqual([...Object.keys(port)].sort(), [...allowed].sort());
  for (const key of Object.keys(port)) {
    assert.equal(/place|cancel|modify|amend|submit|create|write/i.test(key), false, `端口不得出现写方法成员 ${key}`);
  }
  assert.equal(port.writable, false);
  let counted = 0;
  assert.throws(
    () => {
      counted = port.anyWriteCall;
    },
    error => error?.code === 'trade_invalid_argument',
  );
  assert.equal(counted, 0, '未知成员访问必须抛错且不返回值');
  assert.equal(port.stats.write_calls, 1, '未知成员访问必须计为一次写调用');
  assert.throws(
    () => {
      port.writable = true;
    },
    error => error?.code === 'trade_invalid_argument',
  );
  assert.equal(port.stats.write_calls, 2);
  assert.equal(port.writable, false);
});

test('A-07 保护只读快照含 fixture 的在挂 stop_loss 字段', async () => {
  const orders = protectionOrders();
  const liveStopLoss = orders.filter(order => order.kind === 'stop_loss' && order.state === 'live');
  assert.ok(liveStopLoss.length >= 1);
  const port = createStaticProtectionPort(SCOPE, orders, NOW);
  const snapshot = await port.queryProtectionOrders(SCOPE);
  assert.equal(snapshot.mode, SCOPE.mode);
  assert.equal(snapshot.account_id, SCOPE.account_id);
  assert.equal(snapshot.entities.length, orders.length);
  for (const order of snapshot.entities) {
    for (const field of ['protection_id', 'trigger_price', 'quantity', 'state']) {
      assert.equal(typeof order[field], 'string', `保护单缺少字段 ${field}`);
    }
  }
  assert.equal(snapshot.entities.filter(order => order.kind === 'stop_loss' && order.state === 'live').length >= 1, true);
});

test('保护端口跨命名空间查询按 trade_scope_violation 拒绝', async () => {
  const port = createStaticProtectionPort(SCOPE, protectionOrders(), NOW);
  await assert.rejects(
    () => port.queryProtectionOrders(makeScope('live', 'acct_live_other')),
    error => error?.code === 'trade_scope_violation',
  );
  assert.equal(port.stats.write_calls, 0);
});

test('snapshot 只读：不改变闸门状态', () => {
  const halt = new LiveHaltControl(SCOPE);
  const report = cleanReport();
  const orders = protectionOrders();
  const before = halt.armed;
  const snapshot = halt.snapshot(report, orders);
  assert.equal(snapshot.armed, before);
  assert.equal(snapshot.halted, !before);
  assert.equal(halt.armed, before);
  assert.equal(snapshot.new_risk_allowed, false);
  assert.equal(snapshot.new_risk_reason_code, 'risk_trading_disarmed');
  assert.equal(snapshot.protection_confirmed, true);
});

test('A-05/A-08 急停后停止新增风险，只减风险放行，保护快照不变', async () => {
  const halt = new LiveHaltControl(SCOPE);
  const report = cleanReport();
  const orders = protectionOrders();
  const port = createStaticProtectionPort(SCOPE, orders, NOW);
  const s0 = await port.queryProtectionOrders(SCOPE);
  // 演练前置：系统处于 armed（急停演练要证明“从 armed 切到 disarmed”）。
  assert.equal(halt.reengage(report, orders).ok, true);
  assert.equal(halt.armed, true);
  const result = halt.disengage(report, orders);
  assert.equal(result.ok, true);
  assert.equal(result.changed, true);
  assert.equal(result.snapshot.armed, false);
  assert.equal(result.snapshot.halted, true);
  assert.equal(result.snapshot.new_risk_allowed, false);
  assert.equal(result.snapshot.new_risk_reason_code, 'risk_trading_disarmed');
  const increase = evaluateRiskGate(report, 'increase_risk', halt.armed);
  assert.equal(increase.allowed, false);
  assert.equal(increase.reason_code, 'risk_trading_disarmed');
  for (const action of ['reduce_risk', 'cancel', 'protection_maintenance', 'reconcile']) {
    assert.equal(evaluateRiskGate(report, action, halt.armed).allowed, true, `${action} 必须放行`);
  }
  const s1 = await port.queryProtectionOrders(SCOPE);
  assert.deepEqual(s1, s0);
  assert.deepEqual(result.snapshot.protection_orders, orders);
  assert.equal(port.stats.write_calls, 0, '保护端口写调用必须为 0');
  assert.equal(port.stats.query_calls, 2);
});

test('A-06 disengage 状态幂等：已 disarmed 时 changed:false 且保持 disarmed', () => {
  const halt = new LiveHaltControl(SCOPE);
  const report = cleanReport();
  const orders = protectionOrders();
  assert.equal(halt.reengage(report, orders).ok, true);
  assert.equal(halt.disengage(report, orders).changed, true);
  const again = halt.disengage(report, orders);
  assert.equal(again.ok, true);
  assert.equal(again.changed, false);
  assert.equal(again.snapshot.armed, false);
  assert.equal(halt.armed, false);
});

test('A-09 状态未知时解除被拒且保持 disarmed', () => {
  const halt = new LiveHaltControl(SCOPE);
  const report = buildDrillRecoveryReport(SCOPE, { unknown_state: true, halt_flags: 'none' });
  const orders = protectionOrders();
  halt.disengage(cleanReport(), orders);
  const result = halt.reengage(report, orders);
  assert.equal(result.ok, false);
  assert.equal(result.reason_code, 'unknown_state_reconcile_required');
  assert.equal(result.snapshot.armed, false);
  assert.equal(halt.armed, false);
});

test('A-09 保护缺口时解除被拒且保持 disarmed', () => {
  const halt = new LiveHaltControl(SCOPE);
  const report = buildDrillRecoveryReport(SCOPE, {
    unknown_state: false,
    uncovered_quantity: '0.00000001',
    halt_flags: 'none',
  });
  halt.disengage(cleanReport(), protectionOrders());
  const result = halt.reengage(report, protectionOrders());
  assert.equal(result.ok, false);
  assert.equal(result.reason_code, 'protection_unconfirmed');
  assert.equal(result.snapshot.armed, false);
  assert.equal(halt.armed, false);
});

test('A-10 干净报告可显式解除；新进程默认 disarmed', () => {
  const halt = new LiveHaltControl(SCOPE);
  const orders = protectionOrders();
  halt.disengage(cleanReport(), orders);
  const result = halt.reengage(cleanReport(), orders);
  assert.equal(result.ok, true);
  assert.equal(result.changed, true);
  assert.equal(result.snapshot.armed, true);
  assert.equal(result.snapshot.halted, false);
  assert.equal(result.snapshot.new_risk_allowed, true);
  assert.equal(result.snapshot.new_risk_reason_code, null);
  // 闸门结论必须来自 evaluateRiskGate，而不是恒为 false 的 report.new_risk_allowed。
  assert.equal(cleanReport().new_risk_allowed, false);
  assert.equal(new LiveHaltControl(SCOPE).armed, false, '新进程必须默认 disarmed');
});

test('报告命名空间不一致时闸门拒绝出结论（fail-closed）', () => {
  const halt = new LiveHaltControl(SCOPE);
  const foreign = buildDrillRecoveryReport(makeScope('live', 'acct_live_foreign'));
  assert.throws(
    () => halt.snapshot(foreign, protectionOrders()),
    error => error?.code === 'trade_scope_violation',
  );
  assert.throws(
    () => halt.disengage(foreign, protectionOrders()),
    error => error?.code === 'trade_scope_violation',
  );
  assert.throws(
    () => halt.reengage(foreign, protectionOrders()),
    error => error?.code === 'trade_scope_violation',
  );
});

test('保护未确认或快照为空时 protection_confirmed 为 false', () => {
  const halt = new LiveHaltControl(SCOPE);
  const report = cleanReport();
  const unconfirmed = protectionOrders().map((order, index) =>
    index === 0 ? { ...order, confirmation: 'unconfirmed' } : order,
  );
  assert.equal(halt.snapshot(report, unconfirmed).protection_confirmed, false);
  assert.equal(halt.snapshot(report, []).protection_confirmed, false);
});
