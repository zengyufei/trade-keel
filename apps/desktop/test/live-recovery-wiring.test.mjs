/**
 * 恢复装配层测试（#68 / REQ-T7-05，契约 v1.2 §5）。
 *
 * 覆盖：无会话 / 非 live 降级、闸门按 scope 建缓存与丢弃、仓储透传、健康失效入口、
 * dispose 幂等。全部使用假闸门 / 假仓储 / 合成健康端口：不联网、不读凭证、不落库。
 */

import assert from 'node:assert/strict';
import test from 'node:test';

import { createLiveRecoveryWiring } from '../dist/main/live-recovery-wiring.js';
import { createLiveHealthPort } from '../dist/main/live-health-wiring.js';
import { FakeLiveHealthSnapshotProvider } from '../dist/main/live-health-fixture.js';
import { makeScope } from '../dist/trade/index.js';

const LIVE_SCOPE = makeScope('live', 'acct_live_recovery_wiring');
const OTHER_LIVE_SCOPE = makeScope('live', 'acct_live_recovery_other');
const SANDBOX_SCOPE = makeScope('sandbox', 'acct_sandbox_local');
const T1 = '2026-12-27T04:00:00Z';
const T2 = '2026-12-27T04:00:10Z';

function createGate(scope) {
  let armed = false;
  return {
    scope,
    arm() {
      armed = true;
    },
    disarm() {
      armed = false;
    },
    get isArmed() {
      return armed;
    },
  };
}

function createRepository() {
  const rows = [];
  return {
    rows,
    findAuditEventByRequest(scope, requestId, action, entityType) {
      return rows.find(
        row =>
          row.request_id === requestId && row.action === action && row.entity_type === entityType,
      );
    },
    appendAuditEvent(scope, input) {
      rows.push({ ...scope, ...input });
    },
    inTransaction() {
      return false;
    },
    writeTransaction(body) {
      return body();
    },
  };
}

function setup(options = {}) {
  let currentScope = options.currentScope === undefined ? LIVE_SCOPE : options.currentScope;
  const gates = [];
  const repository = options.repository ?? createRepository();
  const logs = [];
  const calls = { invalidate: 0 };
  const wiring = createLiveRecoveryWiring({
    currentScope: () => currentScope,
    repositoryFor: options.repositoryFor ?? (() => repository),
    invalidateHealth: () => {
      calls.invalidate += 1;
    },
    log: message => logs.push(message),
    now: () => T2,
    gateFactory: scope => {
      const gate = createGate(scope);
      gates.push(gate);
      return gate;
    },
  });
  return {
    wiring,
    gates,
    repository,
    rows: repository.rows,
    logs,
    calls,
    setScope: scope => {
      currentScope = scope;
    },
  };
}

test('无会话：handle 只记日志，不建闸门、不写审计', () => {
  const { wiring, gates, rows, logs } = setup({ currentScope: null });
  wiring.handle({ kind: 'suspend', occurred_at: T1 });
  wiring.handle({ kind: 'resume', occurred_at: T2 });
  assert.equal(gates.length, 0);
  assert.equal(rows.length, 0);
  assert.equal(logs.filter(line => line.includes('无实盘会话')).length >= 1, true);
});

test('非 live（sandbox）：handle 只记日志，不建闸门、不写审计', () => {
  const { wiring, gates, rows } = setup({ currentScope: SANDBOX_SCOPE });
  wiring.handle({ kind: 'suspend', occurred_at: T1 });
  assert.equal(gates.length, 0);
  assert.equal(rows.length, 0);
});

test('live 会话：resume 建闸门并写 config.change；显式启用后 suspend 写 host.toggle', () => {
  const { wiring, gates, rows, calls } = setup();

  wiring.handle({ kind: 'resume', occurred_at: T1 });
  assert.equal(gates.length, 1, '首次事件按 scope 创建闸门');
  assert.equal(calls.invalidate, 1, '健康失效被调用');
  assert.equal(rows.length, 1);
  assert.equal(rows[0].action, 'config.change');

  gates[0].arm(); // 夹具：模拟显式启用后的状态
  wiring.handle({ kind: 'suspend', occurred_at: T2 });
  assert.equal(gates[0].isArmed, false, 'suspend 后闸门关闭');
  assert.equal(rows.length, 2);
  assert.equal(rows[1].action, 'host.toggle');
});

test('同一 scope 复用闸门实例；scope 变化丢弃旧实例', () => {
  const { wiring, gates, setScope } = setup();
  wiring.handle({ kind: 'suspend', occurred_at: T1 });
  wiring.handle({ kind: 'resume', occurred_at: T2 });
  assert.equal(gates.length, 1, '同 scope 两次事件复用同一闸门');

  setScope(OTHER_LIVE_SCOPE);
  wiring.handle({ kind: 'suspend', occurred_at: T1 });
  assert.equal(gates.length, 2, 'scope 变化 ⇒ 新实例');
  assert.equal(gates[1].scope.account_id, OTHER_LIVE_SCOPE.account_id);

  setScope(LIVE_SCOPE);
  wiring.handle({ kind: 'suspend', occurred_at: T2 });
  assert.equal(gates.length, 3, '旧实例已丢弃 ⇒ 回到原 scope 也新建实例');
});

test('仓储为 null：仍 disarm，只记日志、不写审计', () => {
  const { wiring, gates, logs, calls } = setup({ repositoryFor: () => null });
  wiring.handle({ kind: 'suspend', occurred_at: T1 });
  assert.equal(gates.length, 1);
  assert.equal(gates[0].isArmed, false);
  assert.equal(calls.invalidate, 1);
  assert.equal(logs.some(line => line.includes('无可用仓储')), true);
});

test('dispose 幂等', () => {
  const { wiring, logs } = setup();
  assert.doesNotThrow(() => wiring.dispose());
  assert.doesNotThrow(() => wiring.dispose());
  assert.equal(logs.filter(line => line.includes('已释放')).length, 1);
});

test('健康装配 invalidate：丢弃缓存实例，下一次读取新建（has_reconcile_result 重新建立）', async () => {
  const NOW = '2026-12-27T04:10:00Z';
  let factoryCalls = 0;
  const port = createLiveHealthPort({
    currentScope: () => LIVE_SCOPE,
    providerFactory: () => {
      factoryCalls += 1;
      // 第一次成功；失效后重建的实例读取失败（模拟唤醒后对账失败）。
      return factoryCalls === 1
        ? new FakeLiveHealthSnapshotProvider({ now: () => NOW })
        : new FakeLiveHealthSnapshotProvider({ now: () => NOW, fail: true });
    },
    now: () => NOW,
  });

  const first = await port.view('wiring-health-1');
  assert.equal(factoryCalls, 1);
  assert.equal(first.level, 'healthy');
  assert.equal(first.has_reconcile_result, true);

  port.invalidate();
  const second = await port.view('wiring-health-2');
  assert.equal(factoryCalls, 2, 'invalidate 后下一次读取新建实例');
  assert.equal(second.level, 'unknown', '失效后失败即 unknown，不沿用旧值');
  assert.equal(second.has_reconcile_result, false);
});
