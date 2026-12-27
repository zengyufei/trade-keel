/**
 * 恢复编排服务测试（#68 / REQ-T7-05，契约 v1.2 §4 / §6 / §7 / §8）。
 *
 * 覆盖 A-01…A-16 的服务侧可观察点：安全优先次序、审计字段与幂等、审计抛错不反弹、
 * 健康失效、脱敏、无会话降级、dispose 幂等。全部离线：无网络、无真实凭证、无交易写接口。
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { SYNTHETIC_SECRET_CANARY } from '../dist/host/redact.js';
import { createLiveRecoveryService } from '../dist/main/live-recovery-service.js';
import { LiveHealthService } from '../dist/main/live-health-service.js';
import { FakeLiveHealthSnapshotProvider } from '../dist/main/live-health-fixture.js';
import { LiveHealthTracker, makeScope } from '../dist/trade/index.js';
import { stripComments } from '../scripts/scan-trade-boundary.mjs';
import { POWER_LIFECYCLE_PORT_IS_READ_ONLY } from '../dist/main/power-lifecycle-bridge.js';

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const LIVE_SCOPE = makeScope('live', 'acct_live_recovery_service');
const T1 = '2026-12-27T03:00:00Z';
const T2 = '2026-12-27T03:00:10Z';
const T3 = '2026-12-27T03:00:20Z';

const PRODUCTION_FILES = [
  'src/trade/live-recovery.ts',
  'src/main/power-lifecycle-bridge.ts',
  'src/main/live-recovery-service.ts',
  'src/main/live-recovery-wiring.ts',
];

function createGate() {
  let armed = false;
  return {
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

/** 假仓储：只实现服务用到的四个入口。 */
function createRepository({ onAppend } = {}) {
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
      if (onAppend) onAppend(input);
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

function createHarness(overrides = {}) {
  const gate = createGate();
  const rows = [];
  const repository = createRepository({
    onAppend: input => {
      rows.push(input);
    },
  });
  const logs = [];
  const calls = { invalidate: 0 };
  const service = createLiveRecoveryService({
    currentScope: () => LIVE_SCOPE,
    gateFor: () => gate,
    repositoryFor: () => repository,
    invalidateHealth: () => {
      calls.invalidate += 1;
    },
    log: message => logs.push(message),
    now: () => T2,
    ...overrides,
  });
    return { service, gate, repository, rows, logs, calls };
}

function assertAuditFreeOfSecrets(row) {
  for (const surface of [row.payload, row.before_state, row.after_state]) {
    if (surface === null) continue;
    assert.equal(surface.includes(LIVE_SCOPE.account_id), false, '不得含账户号明文（A-14）');
    assert.equal(surface.includes(SYNTHETIC_SECRET_CANARY), false, '不得含凭证 canary（A-14）');
  }
}

/* -------------------------------------------------------------------------- */

test('A-03 启动即关闭：未收到事件不写审计、闸门 false', () => {
  const { service, gate, rows } = createHarness();
  assert.equal(gate.isArmed, false);
  assert.equal(rows.length, 0, '启动不写审计');
  service.dispose();
});

test('A-01 / A-05 suspend：先 disarm，再写恰一条 host.toggle（before armed=true → after armed=false）', () => {
  const gate = createGate();
  gate.arm();
  const observedArmedAtWrite = [];
  const rows = [];
  const repository = createRepository({
    onAppend: input => {
      observedArmedAtWrite.push(gate.isArmed);
      rows.push(input);
    },
  });
  const service = createLiveRecoveryService({
    currentScope: () => LIVE_SCOPE,
    gateFor: () => gate,
    repositoryFor: () => repository,
    invalidateHealth: () => undefined,
    log: () => undefined,
    now: () => T2,
  });

  service.handle({ kind: 'suspend', occurred_at: T1 });

  assert.equal(gate.isArmed, false, 'suspend 后 armed=false');
  assert.deepEqual(observedArmedAtWrite, [false], 'disarm 必须先于任何审计写库');
  assert.equal(rows.length, 1, '有状态变化 ⇒ 恰一条审计');
  const row = rows[0];
  assert.equal(row.action, 'host.toggle');
  assert.equal(row.entity_type, 'trading_arm_gate');
  assert.equal(row.entity_id, `live:${LIVE_SCOPE.account_id}`);
  assert.equal(row.actor, 'lifecycle:power');
  assert.equal(row.reason_code, null);
  assert.equal(row.request_id, `lifecycle:suspend:${T1}`);
  assert.equal(row.event_id, `host.toggle:lifecycle:suspend:${T1}`);
  assert.equal(row.before_state, JSON.stringify({ armed: true }));
  assert.equal(row.after_state, JSON.stringify({ armed: false }));
  assert.equal(row.payload, JSON.stringify({ kind: 'lifecycle', event: 'suspend' }));
});

test('A-02 / A-06 resume：已关闭则 armed 幂等，且每次 resume 只写一条 config.change/live_reconcile', () => {
  const { service, gate, rows } = createHarness();
  service.handle({ kind: 'resume', occurred_at: T1 });
  assert.equal(gate.isArmed, false);
  assert.equal(rows.length, 1, 'resume 只写 config.change，不写 host.toggle');
  assert.equal(rows[0].action, 'config.change');
  assert.equal(rows[0].entity_type, 'live_reconcile');
  assert.equal(rows[0].after_state, JSON.stringify({ status: 'unknown' }));
  assert.deepEqual(JSON.parse(rows[0].payload), {
    status: 'unknown',
    reference: `lifecycle:resume:${T1}`,
  });

  service.handle({ kind: 'resume', occurred_at: T2 });
  assert.equal(rows.length, 2, '每次 resume 恰一条 config.change');
  assert.equal(rows.filter(row => row.action === 'host.toggle').length, 0, '状态未变不写 host.toggle');

  service.handle({ kind: 'suspend', occurred_at: T3 });
  assert.equal(rows.length, 2, '已关闭时 suspend 不写 host.toggle（A-06）');
});

test('A-01 写库回调内观察到闸门已关闭：disarm 先于审计写库', () => {
  const gate = createGate();
  gate.arm();
  const order = [];
  const repository = createRepository({
    onAppend: () => {
      order.push(gate.isArmed ? 'armed_at_write' : 'disarmed_at_write');
    },
  });
  const service = createLiveRecoveryService({
    currentScope: () => LIVE_SCOPE,
    gateFor: () => gate,
    repositoryFor: () => repository,
    invalidateHealth: () => undefined,
    log: () => undefined,
    now: () => T2,
  });
  service.handle({ kind: 'suspend', occurred_at: T1 });
  assert.deepEqual(order, ['disarmed_at_write']);
  assert.equal(gate.isArmed, false);
});

test('A-07 审计抛错：仍 disarm、handle 不抛、日志不含异常原文敏感串', () => {
  const gate = createGate();
  gate.arm();
  const logs = [];
  const repository = createRepository({
    onAppend: () => {
      throw new Error(`审计写入失败 ${SYNTHETIC_SECRET_CANARY}`);
    },
  });
  const service = createLiveRecoveryService({
    currentScope: () => LIVE_SCOPE,
    gateFor: () => gate,
    repositoryFor: () => repository,
    invalidateHealth: () => undefined,
    log: message => logs.push(message),
    now: () => T2,
  });

  assert.doesNotThrow(() => service.handle({ kind: 'suspend', occurred_at: T1 }));
  assert.equal(gate.isArmed, false, '审计失败不回滚 disarm');

  assert.doesNotThrow(() => service.handle({ kind: 'resume', occurred_at: T2 }));
  assert.equal(gate.isArmed, false);
  assert.equal(logs.join('\n').includes(SYNTHETIC_SECRET_CANARY), false, '日志不得含异常原文敏感串');
  assert.equal(logs.join('\n').includes('审计写入失败 '), false, '日志不得回显异常原文');
  assert.equal(logs.some(line => line.includes('闸门审计写入失败')), true, '只记固定脱敏文案');
});

test('A-08 / A-09 / A-10 / A-11 唤醒：健康失效 ⇒ 失败 unknown；成功 healthy 但闸门仍 false', async () => {
  const tracker = new LiveHealthTracker(LIVE_SCOPE);
  const healthyAtStart = new LiveHealthService({
    scope: LIVE_SCOPE,
    tracker,
    provider: new FakeLiveHealthSnapshotProvider({ now: () => T1 }),
    now: () => T1,
  });
  const before = await healthyAtStart.view('recovery-health-before');
  assert.equal(before.has_reconcile_result, true, '前置成功对账必须建立结果');

  const gate = createGate();
  const calls = { invalidate: 0 };
  const service = createLiveRecoveryService({
    currentScope: () => LIVE_SCOPE,
    gateFor: () => gate,
    repositoryFor: () => createRepository(),
    invalidateHealth: () => {
      calls.invalidate += 1;
      healthyAtStart.invalidate();
    },
    log: () => undefined,
    now: () => T2,
  });

  service.handle({ kind: 'resume', occurred_at: T2 });
  assert.equal(calls.invalidate, 1, 'resume 必须使健康持有者失效（A-08）');
  assert.equal(tracker.has_reconcile_result, false, '失效后无对账结果（A-08）');

  const failing = new LiveHealthService({
    scope: LIVE_SCOPE,
    tracker,
    provider: new FakeLiveHealthSnapshotProvider({ now: () => T2, fail: true }),
    now: () => T2,
  });
  const unknownView = await failing.view('recovery-health-fail');
  assert.equal(unknownView.level, 'unknown', '唤醒后 evaluate 失败 ⇒ unknown（A-09）');
  assert.equal(unknownView.green_safety_allowed, false);
  assert.equal(unknownView.has_reconcile_result, false, '失败不得伪造对账成功（A-09）');
  assert.equal(unknownView.last_successful_reconcile_at, null, '失效后不残留旧成功时间');
  assert.equal(gate.isArmed, false);

  const recovered = new LiveHealthService({
    scope: LIVE_SCOPE,
    tracker,
    provider: new FakeLiveHealthSnapshotProvider({ now: () => T3 }),
    now: () => T3,
  });
  const healthyView = await recovered.view('recovery-health-ok');
  assert.equal(healthyView.level, 'healthy', '唤醒后成功 evaluate ⇒ healthy（A-10）');
  assert.equal(healthyView.has_reconcile_result, true);
  assert.equal(healthyView.last_successful_reconcile_at, T3, '成功时刻取本次评估时刻（A-10）');
  assert.equal(gate.isArmed, false, '对账成功不自动 arm（A-11）');
});

test('A-12 同一 request_id 重放：审计不增长', () => {
  const { service, gate, rows } = createHarness();
  gate.arm();
  service.handle({ kind: 'suspend', occurred_at: T1 });
  const afterFirst = rows.length;
  service.handle({ kind: 'suspend', occurred_at: T1 });
  service.handle({ kind: 'resume', occurred_at: T2 });
  const afterSecond = rows.length;
  service.handle({ kind: 'resume', occurred_at: T2 });
  assert.equal(afterFirst, 1);
  assert.equal(afterSecond, 2);
  assert.equal(rows.length, 2, '同 request_id 重放不重复落库');
});

test('A-13 恢复中途再 suspend：保持 disarm，已完成的 evaluate 不改变 armed', async () => {
  const tracker = new LiveHealthTracker(LIVE_SCOPE);
  const gate = createGate();
  const rows = [];
  const repository = createRepository({ onAppend: input => rows.push(input) });
  const service = createLiveRecoveryService({
    currentScope: () => LIVE_SCOPE,
    gateFor: () => gate,
    repositoryFor: () => repository,
    invalidateHealth: () => tracker.reset(),
    log: () => undefined,
    now: () => T3,
  });

  gate.arm();
  service.handle({ kind: 'resume', occurred_at: T1 });
  assert.equal(gate.isArmed, false);
  assert.equal(rows.filter(row => row.action === 'host.toggle').length, 1, 'resume 时由 armed 变关闭写一条');

  const pending = new LiveHealthService({
    scope: LIVE_SCOPE,
    tracker,
    provider: new FakeLiveHealthSnapshotProvider({ now: () => T2 }),
    now: () => T2,
  }).view('recovery-midway');
  service.handle({ kind: 'suspend', occurred_at: T3 });
  const view = await pending;
  assert.equal(view.level, 'healthy');
  assert.equal(view.has_reconcile_result, true);
  assert.equal(gate.isArmed, false, '恢复中途再 suspend + evaluate 成功都不改变 armed（A-13）');
  assert.equal(rows.filter(row => row.action === 'host.toggle').length, 1, '再次 suspend 已关闭 ⇒ 不写 host.toggle');
});

test('A-14 脱敏：审计 payload/before/after 与日志均无账户号明文、凭证值、价格数量', () => {
  const { service, gate, rows, logs } = createHarness();
  gate.arm();
  service.handle({ kind: 'suspend', occurred_at: T1 });
  service.handle({ kind: 'resume', occurred_at: T2 });
  assert.equal(rows.length, 2);
  for (const row of rows) assertAuditFreeOfSecrets(row);
  const logText = logs.join('\n');
  assert.equal(logText.includes(LIVE_SCOPE.account_id), false, '日志不得含账户号明文');
  assert.equal(logText.includes(SYNTHETIC_SECRET_CANARY), false, '日志不得含凭证 canary');
  assert.equal(/[0-9]+\.[0-9]{4,}/.test(logText), false, '日志不得含价格 / 数量形态');
});

test('无 live 会话：只记日志，不伪造 scope、不写审计、不建闸门', () => {
  let gateCalls = 0;
  const rows = [];
  const repository = createRepository({ onAppend: input => rows.push(input) });
  const logs = [];
  const service = createLiveRecoveryService({
    currentScope: () => null,
    gateFor: () => {
      gateCalls += 1;
      return createGate();
    },
    repositoryFor: () => repository,
    invalidateHealth: () => undefined,
    log: message => logs.push(message),
    now: () => T2,
  });
  service.handle({ kind: 'suspend', occurred_at: T1 });
  assert.equal(gateCalls, 0, '无会话不得建闸门');
  assert.equal(rows.length, 0, '无会话不写审计');
  assert.equal(logs.some(line => line.includes('无实盘会话')), true, '只记脱敏日志');

  const sandboxService = createLiveRecoveryService({
    currentScope: () => makeScope('sandbox', 'acct_sandbox_local'),
    gateFor: () => {
      gateCalls += 1;
      return createGate();
    },
    repositoryFor: () => repository,
    invalidateHealth: () => undefined,
    log: message => logs.push(message),
    now: () => T2,
  });
  sandboxService.handle({ kind: 'suspend', occurred_at: T1 });
  assert.equal(gateCalls, 0, '非 live 会话不得建闸门');
  assert.equal(rows.length, 0, '非 live 会话不写审计');
});

test('无可用仓储：仍 disarm、只记日志、不写审计', () => {
  const gate = createGate();
  gate.arm();
  const logs = [];
  const service = createLiveRecoveryService({
    currentScope: () => LIVE_SCOPE,
    gateFor: () => gate,
    repositoryFor: () => null,
    invalidateHealth: () => undefined,
    log: message => logs.push(message),
    now: () => T2,
  });
  service.handle({ kind: 'suspend', occurred_at: T1 });
  assert.equal(gate.isArmed, false, '无仓储也必须先 disarm');
  assert.equal(logs.some(line => line.includes('无可用仓储')), true);
});

test('A-15 dispose 幂等；事件处理不抛错', () => {
  const { service, rows } = createHarness();
  assert.doesNotThrow(() => service.dispose());
  assert.doesNotThrow(() => service.dispose());
  assert.equal(rows.length, 0);
  assert.doesNotThrow(() => service.handle({ kind: 'resume', occurred_at: T1 }));
});

test('A-16 类型级只读与静态扫描：端口只读断言 true、生产文件 arm() 调用 0、零写接口', () => {
  assert.equal(POWER_LIFECYCLE_PORT_IS_READ_ONLY, true);
  const writeIdentifier =
    /\b(?:placeOrder|createOrder|cancelOrder|modifyOrder|amendOrder|ensureProtection|submitIntent|setLeverage|withdraw|transfer)\b|api\/v\d+\/(?:trade|account|asset)\b/gi;
  for (const file of PRODUCTION_FILES) {
    const source = stripComments(fs.readFileSync(path.join(projectRoot, file), 'utf8'));
    assert.equal((source.match(/\barm\s*\(\s*\)/g) ?? []).length, 0, `${file}: 不得调用 arm()`);
    writeIdentifier.lastIndex = 0;
    assert.equal(writeIdentifier.test(source), false, `${file}: 不得出现交易写接口标识`);
  }
});
