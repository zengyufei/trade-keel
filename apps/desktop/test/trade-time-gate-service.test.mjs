/**
 * #38 A2 / A8 / A10 / A13 门禁服务、四态映射、样本与清扫。
 *
 * 样本期望值只从 `output/issue-38/samples/*.json` 读取，不在测试里手抄第二份。
 */

import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import {
  ManualDesk,
  SandboxExecutor,
  TimeGateService,
  TimeGateSettings,
  TradeRepository,
  createSyntheticClockEvidence,
  evaluateTimeGate,
  makeScope,
} from '../dist/trade/index.js';
import { SqliteDriver, migrateUp } from '../dist/storage/index.js';
import { TradeSession, startTimeGateTicker } from '../dist/main/trade-session.js';
import { buildDeterministicTradingAccount, DEFAULT_REPLAY_INSTRUMENT, DEFAULT_REPLAY_SCOPE, withReplayDatabase } from './replay-helpers.mjs';

function loadSample(id) {
  return JSON.parse(readFileSync(new URL(`../../../output/issue-38/samples/${id}.json`, import.meta.url), 'utf8'));
}

const S38_01 = loadSample('S38-01');
const S38_02 = loadSample('S38-02');
const S38_03 = loadSample('S38-03');
const S38_05 = loadSample('S38-05');
const S38_06 = loadSample('S38-06');

function trusted(now) {
  return createSyntheticClockEvidence(now);
}

function pick(result) {
  return {
    blocked: result.blocked,
    reason: result.reason,
    domain_code: result.domain_code,
    unlock_at_beijing: result.unlock_at_beijing,
    clock_status: result.clock.status,
  };
}

function assertExpected(result, expected, label) {
  assert.deepEqual(pick(result), {
    blocked: expected.blocked,
    reason: expected.reason,
    domain_code: expected.domain_code,
    unlock_at_beijing: expected.unlock_at_beijing,
    clock_status: expected.clock_status,
  }, label);
}

const SCOPE = DEFAULT_REPLAY_SCOPE;
const BLOCKED_NOW = '2026-12-16T21:00:00.000Z';

function openManualOrder(desk) {
  const submitted = desk.submit({
    client_order_id: 'cli_manual_gate_pending',
    instId: DEFAULT_REPLAY_INSTRUMENT.instId,
    side: 'buy',
    order_type: 'limit',
    limit_price: '90.00',
    quantity: '0.010',
    reference_price: '100.00000000',
  }, { request_id: 'req_manual:gate-pending' });
  assert.equal(submitted.state, 'open');
  return submitted;
}

function seedStrategyPendingOrder({ repository, scope }) {
  const pending = new SandboxExecutor(repository).execute({
    scope,
    intent_id: 'intent-gate-strategy',
    client_order_id: 'order-gate-strategy',
    instrument: DEFAULT_REPLAY_INSTRUMENT,
    intentSource: 'strategy_a',
    request: {
      client_order_id: 'order-gate-strategy', instId: DEFAULT_REPLAY_INSTRUMENT.instId, side: 'buy',
      order_type: 'limit', limit_price: '10', quantity: '1', reference_price: '100',
      matched_at: '2026-12-16T20:00:00Z',
    },
  });
  assert.equal(pending.order.state, 'open');
}

function seedReduceOnlyPendingOrder({ repository, scope }) {
  const now = '2026-12-16T20:00:00Z';
  repository.ensureOrderIntent(scope, 'intent-gate-reduce',
    JSON.stringify({ source: 'manual_sandbox', client_order_id: 'order-gate-reduce', reduce_only: true }), now);
  repository.insertOrder(scope, {
    mode: scope.mode, account_id: scope.account_id, client_order_id: 'order-gate-reduce',
    intent_id: 'intent-gate-reduce', exchange_order_id: null, instId: DEFAULT_REPLAY_INSTRUMENT.instId,
    side: 'sell', order_type: 'limit', state: 'open', price: '110', quantity: '0.01000000',
    filled_quantity: '0.00000000', average_price: null, fee_total: '0.00000000', currency: 'USDT',
    reason_code: null, created_at: now, updated_at: now,
  });
}

test('A2 四态映射：open / daily_window / weekend_lock / clock_unavailable / disabled', () => {
  const open = evaluateTimeGate({ enabled: true, now: '2026-12-08T00:00:00.000Z', evidence: trusted('2026-12-08T00:00:00.000Z') });
  assert.deepEqual(open, {
    enabled: true, blocked: false, reason: 'open', domain_code: null, unlock_at_beijing: null,
    clock: { status: 'trusted', source: 'synthetic_fixture', observed_at: '2026-12-08T00:00:00.000Z', offset_ms: '0' },
  });

  const disabled = evaluateTimeGate({ enabled: false, now: BLOCKED_NOW, evidence: trusted(BLOCKED_NOW) });
  assert.equal(disabled.blocked, false);
  assert.equal(disabled.reason, 'disabled');
  assert.equal(disabled.domain_code, null);
  assert.equal(disabled.unlock_at_beijing, null);
  assert.equal(disabled.clock.status, 'trusted', '关闭时仍回报时钟状态供展示');

  const noClock = evaluateTimeGate({ enabled: true, now: BLOCKED_NOW, evidence: null });
  assert.equal(noClock.blocked, true);
  assert.equal(noClock.reason, 'clock_unavailable');
  assert.equal(noClock.domain_code, 'unknown_state_reconcile_required');
  assert.equal(noClock.unlock_at_beijing, null);
  assert.deepEqual(noClock.clock, { status: 'unavailable', source: null, observed_at: null, offset_ms: null });

  const window = evaluateTimeGate({ enabled: true, now: BLOCKED_NOW, evidence: trusted(BLOCKED_NOW) });
  assert.equal(window.reason, 'daily_window');
  assert.equal(window.domain_code, 'time_window_blocked');
  assert.equal(window.unlock_at_beijing, '2026-12-17 05:15 +08:00');
});

test('A2/S38-01 冬令时每日窗口样本（直读 JSON）', () => {
  const now = S38_01.action.now;
  assertExpected(evaluateTimeGate({ enabled: true, now, evidence: trusted(now) }), S38_01.expected, 'S38-01');
});

test('A2/A3/S38-02 夏令时窗口样本（直读 JSON）', () => {
  const now = S38_02.action.now;
  assertExpected(evaluateTimeGate({ enabled: true, now, evidence: trusted(now) }), S38_02.expected, 'S38-02');
});

test('A2/S38-03 周末锁定样本（直读 JSON）', () => {
  const now = S38_03.action.now;
  assertExpected(evaluateTimeGate({ enabled: true, now, evidence: trusted(now) }), S38_03.expected, 'S38-03');
});

test('A8/S38-05 时钟不可信与日程异常一律 fail closed（直读 JSON 用例）', () => {
  for (const item of S38_05.cases) {
    const now = item.now ?? S38_05.action.now;
    const result = evaluateTimeGate({ enabled: true, now, evidence: item.evidence });
    const expected = item.name === 'schedule_invalid'
      ? { ...S38_05.expected, clock_status: 'unavailable' }
      : S38_05.expected;
    assertExpected(result, expected, `S38-05/${item.name}`);
    assert.equal(result.unlock_at_beijing, null, `${item.name} 不得推算解锁时间`);
  }
});

test('A10/S38-06 显式关闭后窗口内允许新增风险，恢复后重新拒绝（直读 JSON）', () => {
  const now = S38_06.action.now;
  for (const item of S38_06.cases) {
    assertExpected(evaluateTimeGate({ enabled: item.enabled, now, evidence: trusted(now) }), item.expected, item.name);
  }
  assert.equal(S38_06.cases.length, 2);
});

test('A8 清扫：时钟不可信仍执行；只撤手动入场单，不碰策略来源与 reduce-only', () => {
  withReplayDatabase({}, ({ driver, repository }) => {
    const openDesk = new ManualDesk({
      repository, executor: new SandboxExecutor(repository), scope: SCOPE,
      instruments: [DEFAULT_REPLAY_INSTRUMENT], now: () => '2026-12-16T20:00:00Z',
      time_gate: () => ({
        enabled: true, blocked: false, reason: 'open', domain_code: null, unlock_at_beijing: null,
        clock: { status: 'trusted', source: 'synthetic_fixture', observed_at: '2026-12-16T20:00:00Z', offset_ms: '0' },
      }),
    });
    const manual = openManualOrder(openDesk);
    seedStrategyPendingOrder({ repository, scope: SCOPE });
    seedReduceOnlyPendingOrder({ repository, scope: SCOPE });

    const service = new TimeGateService({ database: driver, scope: SCOPE, clock: () => null });
    const first = service.refresh(BLOCKED_NOW);
    assert.equal(first.result.reason, 'clock_unavailable');
    assert.deepEqual(first.canceled, [manual.client_order_id]);

    const repo = new TradeRepository(driver, SCOPE);
    assert.equal(repo.getOrder(SCOPE, manual.client_order_id).state, 'canceled');
    assert.equal(repo.getOrder(SCOPE, 'order-gate-strategy').state, 'open', '策略来源不在此处清扫');
    assert.equal(repo.getOrder(SCOPE, 'order-gate-reduce').state, 'open', 'reduce-only 不撤');
    // 清扫只改订单状态：持仓 / 账本不变。
    assert.equal(repo.listAllPositions(SCOPE).length, 0);
    assert.equal(repo.listAllFills(SCOPE).length, 0);

    const again = service.refresh(BLOCKED_NOW);
    assert.deepEqual(again.canceled, [], 'deny 不重复清扫');
  });
});

test('A10 开关：幂等、不同结果拒绝、失败注入原子回滚', () => {
  withReplayDatabase({}, ({ driver, repository }) => {
    const settings = new TimeGateSettings(driver, SCOPE);
    const first = settings.setEnabled(SCOPE, false,
      { actor: 'user', request_id: 'req-gate-off', occurred_at: BLOCKED_NOW, evidence: trusted(BLOCKED_NOW) });
    assert.equal(first, false);
    assert.equal(settings.readEnabled(), false);
    // 同请求同结果幂等：不再写第二条审计。
    settings.setEnabled(SCOPE, false,
      { actor: 'user', request_id: 'req-gate-off', occurred_at: BLOCKED_NOW, evidence: trusted(BLOCKED_NOW) });
    let audits = repository.listAuditEvents(SCOPE, { request_id: 'req-gate-off', entity_type: 'time_gate' });
    assert.equal(audits.length, 1);
    assert.equal(audits[0].action, 'config.change');
    assert.deepEqual(JSON.parse(audits[0].after_state), { enabled: false });
    assert.deepEqual(JSON.parse(audits[0].payload).source, 'synthetic_fixture');
    assert.throws(() => settings.setEnabled(SCOPE, true,
      { actor: 'user', request_id: 'req-gate-off', occurred_at: BLOCKED_NOW }), { code: 'trade_duplicate_id' });

    // 恢复启用 → 审计第二条。
    settings.setEnabled(SCOPE, true, { actor: 'user', request_id: 'req-gate-on', occurred_at: BLOCKED_NOW });
    audits = repository.listAuditEvents(SCOPE, { entity_type: 'time_gate' });
    assert.equal(audits.length, 2);

    // 失败注入：审计插入失败 → 表状态与审计都不变。
    driver.exec(`CREATE TEMP TRIGGER reject_time_gate_audit BEFORE INSERT ON audit_events
      WHEN NEW.entity_type = 'time_gate' BEGIN SELECT RAISE(ABORT, 'gate audit rollback'); END`);
    assert.throws(() => settings.setEnabled(SCOPE, false,
      { actor: 'user', request_id: 'req-gate-fail', occurred_at: BLOCKED_NOW }), error => {
      assert.equal(error.code, 'storage_sql_error');
      return true;
    });
    driver.exec('DROP TRIGGER reject_time_gate_audit');
    assert.equal(settings.isEnabled(), true);
    assert.equal(repository.listAuditEvents(SCOPE, { request_id: 'req-gate-fail' }).length, 0);
  });
});

test('A10 关闭后手动新增风险放行，恢复后窗内重新拒绝', () => {
  withReplayDatabase({}, ({ driver, repository }) => {
    const settings = new TimeGateSettings(driver, SCOPE);
    settings.setEnabled(SCOPE, false, { actor: 'user', request_id: 'req-gate-off-manual', occurred_at: BLOCKED_NOW });
    const service = new TimeGateService({ database: driver, scope: SCOPE, clock: () => trusted(BLOCKED_NOW) });
    const desk = new ManualDesk({
      repository, executor: new SandboxExecutor(repository), scope: SCOPE,
      instruments: [DEFAULT_REPLAY_INSTRUMENT], now: () => BLOCKED_NOW,
      time_gate: now => service.evaluate(now),
    });
    const filled = desk.submit({
      client_order_id: 'cli_manual_gate_off', instId: DEFAULT_REPLAY_INSTRUMENT.instId, side: 'buy',
      order_type: 'market', quantity: '0.010', reference_price: '100',
    }, { request_id: 'req_manual:gate-off' });
    assert.equal(filled.state, 'filled');

    settings.setEnabled(SCOPE, true, { actor: 'user', request_id: 'req-gate-on-manual', occurred_at: BLOCKED_NOW });
    assert.throws(() => desk.submit({
      client_order_id: 'cli_manual_gate_on', instId: DEFAULT_REPLAY_INSTRUMENT.instId, side: 'buy',
      order_type: 'market', quantity: '0.010', reference_price: '100',
    }, { request_id: 'req_manual:gate-on' }), error => {
      assert.equal(error.code, 'trade_state_conflict');
      assert.equal(error.detail.reason_code, 'time_window_blocked');
      return true;
    });
  });
});

test('A2 作用域隔离：服务读取自己的开关行，跨作用域访问拒绝', () => {
  withReplayDatabase({}, ({ driver }) => {
    const alpha = makeScope('sandbox', 'acct_gate_service_alpha');
    const beta = makeScope('sandbox', 'acct_gate_service_beta');
    assert.throws(() => new TimeGateService({ database: driver, scope: alpha, clock: () => null }).readEnabled(beta),
      { code: 'trade_scope_violation' });
  });
});

test('A14 接线强制：time_gate 缺失或非函数抛 trade_invalid_argument', () => {
  withReplayDatabase({}, ({ repository }) => {
    assert.throws(() => new ManualDesk({
      repository, executor: new SandboxExecutor(repository), scope: SCOPE,
      instruments: [DEFAULT_REPLAY_INSTRUMENT], time_gate: undefined,
    }), { code: 'trade_invalid_argument' });
    assert.throws(() => new ManualDesk({
      repository, executor: new SandboxExecutor(repository), scope: SCOPE,
      instruments: [DEFAULT_REPLAY_INSTRUMENT], time_gate: 'open',
    }), { code: 'trade_invalid_argument' });
  });
});

test('A13 宿主节拍：假时间推进触发清扫，stop 后不再触发；tick=0 不启动', t => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const refreshes = [];
  const ticker = startTimeGateTicker({
    tick_ms: 30_000,
    refresh: () => {
      refreshes.push('tick');
      return { result: { enabled: true, blocked: true, reason: 'daily_window',
        domain_code: 'time_window_blocked', unlock_at_beijing: null,
        clock: { status: 'trusted', source: 'synthetic_fixture', observed_at: BLOCKED_NOW, offset_ms: '0' } },
      canceled: [] };
    },
    log: () => undefined,
  });
  assert.equal(ticker.interval_ms, 30_000);
  t.mock.timers.tick(30_000);
  assert.equal(refreshes.length, 1);
  t.mock.timers.tick(30_000);
  assert.equal(refreshes.length, 2);
  ticker.stop();
  t.mock.timers.tick(120_000);
  assert.equal(refreshes.length, 2, '退出后定时器必须清理');

  const off = startTimeGateTicker({ tick_ms: 0, refresh: () => ({ result: null, canceled: [] }), log: () => undefined });
  assert.equal(off.interval_ms, 0);
  off.stop();
});

test('A13 会话 refreshTimeGate：窗口推进后清扫手动入场单；snapshot 只读不清扫', () => {
  const directory = mkdtempSync(join(tmpdir(), 'tk-gate-session-'));
  const filePath = join(directory, 'trade-keel.sqlite3');
  const driver = new SqliteDriver({ filePath });
  driver.open();
  migrateUp(driver);
  driver.close();
  let now = '2026-12-16T20:00:00Z';
  const session = new TradeSession({
    mode: 'sandbox', accountId: 'acct_gate_session', databaseFilePath: filePath,
    now: () => now, timeGateTickMs: 0,
  });
  try {
    const submitted = session.submitIntent({
      mode: 'sandbox', account_id: 'acct_gate_session', inst_id: 'BTC-USDT', side: 'buy',
      order_type: 'limit', limit_price: '90000.00', quantity: '0.001',
    });
    assert.equal(submitted.state, 'open');
    const before = session.snapshot();
    assert.equal(before.time_gate.reason, 'open');
    const findOrder = snapshot => snapshot.orders.find(order => order.client_intent_id === submitted.client_intent_id);
    assert.equal(findOrder(before).state, 'open', 'snapshot 只读：不得因调用快照而清扫');

    now = '2026-12-16T21:00:00Z';
    const refreshed = session.refreshTimeGate();
    assert.equal(refreshed.result.reason, 'daily_window');
    assert.equal(refreshed.result.domain_code, 'time_window_blocked');
    assert.deepEqual(refreshed.canceled, [findOrder(before).client_order_id]);

    const after = session.snapshot();
    assert.equal(after.time_gate.blocked, true);
    assert.equal(after.time_gate.reason, 'daily_window');
    assert.equal(after.time_gate.unlock_at_beijing, '2026-12-17 05:15 +08:00');
    assert.equal(findOrder(after).state, 'canceled');
    assert.equal(session.refreshTimeGate().canceled.length, 0, 'deny 不重复清扫');
  } finally {
    session.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test('#38 S38-04 保护保留：refreshTimeGate 只撤目标手动入场单，保护行与降险单不变', () => {
  const directory = mkdtempSync(join(tmpdir(), 'tk-gate-protection-'));
  const filePath = join(directory, 'trade-keel.sqlite3');
  const scope = makeScope('sandbox', 'acct_gate_protection');
  const stamp = '2026-12-16T20:00:00Z';
  const driver = new SqliteDriver({ filePath });
  driver.open();
  migrateUp(driver);
  const repository = new TradeRepository(driver, scope);
  repository.upsertTradingAccount(scope, buildDeterministicTradingAccount(scope));
  repository.upsertPosition(scope, { mode: scope.mode, account_id: scope.account_id,
    position_id: 'pos-gate-protection', instId: 'ETH-USDT', base_ccy: 'ETH', quote_ccy: 'USDT',
    ownership: 'strategy', direction: 'long', state: 'open', quantity: '0.01000000',
    average_entry_price: '3000.00000000', realized_pnl: '0.00000000', margin: '10.00000000',
    leverage: '1.00000000', opened_at: stamp, updated_at: stamp });
  repository.upsertProtection(scope, { mode: scope.mode, account_id: scope.account_id,
    protection_id: 'prot-gate-protection', position_id: 'pos-gate-protection', kind: 'stop_loss',
    state: 'active', quantity: '0.01000000', trigger_price: '2800.00',
    confirmation_source: 'sandbox_sim', exchange_order_id: null, reason_code: null,
    created_at: stamp, updated_at: stamp });
  repository.ensureOrderIntent(scope, 'manual-gate-reduce-protection',
    JSON.stringify({ source: 'manual_sandbox', reduce_only: true }), stamp);
  repository.insertOrder(scope, { mode: scope.mode, account_id: scope.account_id,
    client_order_id: 'manual-gate-reduce-protection-order', intent_id: 'manual-gate-reduce-protection',
    exchange_order_id: null, instId: 'BTC-USDT', side: 'sell', order_type: 'limit', state: 'open',
    price: '110000.00', quantity: '0.00100000', filled_quantity: '0.00000000', average_price: null,
    fee_total: '0.00000000', currency: 'USDT', reason_code: null, created_at: stamp, updated_at: stamp });
  driver.close();

  let now = '2026-12-16T20:00:00Z';
  const session = new TradeSession({
    mode: 'sandbox', accountId: scope.account_id, databaseFilePath: filePath,
    now: () => now, timeGateTickMs: 0,
  });
  const read = (sql, params) => {
    const connection = new SqliteDriver({ filePath });
    connection.open();
    try { return connection.get(sql, params); } finally { connection.close(); }
  };
  const PROTECTION_SQL = `SELECT * FROM protections WHERE mode = ? AND account_id = ? AND protection_id = 'prot-gate-protection'`;
  const REDUCE_SQL = `SELECT * FROM orders WHERE mode = ? AND account_id = ? AND intent_id = 'manual-gate-reduce-protection'`;
  const protectionBefore = read(PROTECTION_SQL, [scope.mode, scope.account_id]);
  const reduceBefore = read(REDUCE_SQL, [scope.mode, scope.account_id]);
  try {
    assert.ok(protectionBefore, '保护行必须存在');
    assert.equal(protectionBefore.state, 'active');
    assert.equal(reduceBefore.state, 'open');
    const submitted = session.submitIntent({
      mode: 'sandbox', account_id: scope.account_id, inst_id: 'BTC-USDT', side: 'buy',
      order_type: 'limit', limit_price: '90000.00', quantity: '0.001',
    });
    assert.equal(submitted.state, 'open');
    const before = session.snapshot();
    const targetOrder = before.orders.find(order => order.client_intent_id === submitted.client_intent_id);
    assert.equal(targetOrder.state, 'open');

    now = '2026-12-16T21:00:00Z';
    const refreshed = session.refreshTimeGate();
    assert.equal(refreshed.result.reason, 'daily_window');
    assert.deepEqual(refreshed.canceled, [targetOrder.client_order_id], '只撤目标手动入场单');

    assert.deepEqual(read(PROTECTION_SQL, [scope.mode, scope.account_id]), protectionBefore,
      '清扫不得改保护行');
    assert.deepEqual(read(REDUCE_SQL, [scope.mode, scope.account_id]), reduceBefore,
      '清扫不得撤或改降险单');
  } finally {
    session.close();
    rmSync(directory, { recursive: true, force: true });
  }
});
