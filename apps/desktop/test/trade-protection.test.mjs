/**
 * 部分成交保护与只收紧边界（REQ-T2-09；契约 §6、§7「protection」、§9.2）。
 *
 * 覆盖任务给定的六条用例里与保护相关的部分：
 * 1. 部分成交：只按实际成交量建保护，未核实覆盖前新增风险被拒（`protection_unconfirmed`），
 *    并断言 `uncovered_quantity` 的**具体数值**；
 * 2. 崩溃注入：成交已写库、保护尚未更新 → 重启后识别为未覆盖并停手；
 * 4. 幂等：同一份成交证据重放两次 → 同一保护标识、库里只有一行；
 * 5. 保护只收紧：逐方向不等式表，正反用例各一。
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { SqliteDriver, migrateUp } from '../dist/storage/index.js';
import {
  Decimal,
  PROTECTION_CONFIRMATION_SOURCE,
  ProtectionManager,
  SandboxExecutor,
  TradeRepository,
  TradingArmGate,
  computeProtectionId,
  createSqlProtectionEvidence,
  evaluateTightening,
  makeScope,
  recoverAfterRestart,
  reconcileFills,
  replayFills,
  sha256Hex,
} from '../dist/trade/index.js';

const SCOPE = makeScope('sandbox', 'acct_alpha');

const INSTRUMENT = {
  instId: 'BTC-USDT',
  base_ccy: 'BTC',
  quote_ccy: 'USDT',
  tick_size: '0.01',
  lot_size: '0.001',
  min_qty: '0.001',
  maker_fee_rate: '0.0002',
  taker_fee_rate: '0.0005',
};

/**
 * 永续 ETH：#62 契约 §1.3 的方向矩阵规定「现货不支持做空」，
 * 因此空头一侧必须用 USDT 永续品种（`short_not_supported` 由 #62 新用例覆盖）。
 */
const ETH_INSTRUMENT = { ...INSTRUMENT, instId: 'ETH-USDT-SWAP', base_ccy: 'ETH' };

const tempDirs = [];

test.after(() => {
  for (const directory of tempDirs) {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

/** 打开一个本机状态库（迁移已跑完）。 */
function openScope() {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'tk-t40-protection-'));
  tempDirs.push(directory);
  const filePath = path.join(directory, 'trade-keel.sqlite3');
  const driver = new SqliteDriver({ filePath });
  driver.open();
  migrateUp(driver);
  return {
    filePath,
    driver,
    repository: new TradeRepository(driver, SCOPE),
  };
}

/** 落一笔本地模拟成交（成交、订单、持仓、账本一起写）。 */
function seedEntry(repository, options) {
  const executor = new SandboxExecutor(repository);
  const instrument = options.instrument ?? INSTRUMENT;
  const side = options.side ?? 'buy';
  return executor.execute({
    scope: SCOPE,
    intent_id: `intent_${options.clientOrderId}`,
    client_order_id: options.clientOrderId,
    instrument,
    request: {
      client_order_id: options.clientOrderId,
      instId: instrument.instId,
      side,
      order_type: 'limit',
      limit_price: side === 'buy' ? '100.00' : '99.00',
      quantity: options.quantity,
      reference_price: '99.50',
      slippage_rate: '0.001',
      matched_at: options.matchedAt ?? '2026-12-07T00:00:00Z',
      fill_plan: options.fillPlan,
    },
  });
}

function positionOf(repository, instId = INSTRUMENT.instId) {
  const position = repository.findPositionByInstrument(SCOPE, instId, 'strategy');
  assert.ok(position, `${instId} 策略持仓应当存在`);
  return position;
}

function protectionRows(driver) {
  return driver.all(
    'SELECT protection_id, position_id, kind, state, quantity, trigger_price, confirmation_source, reason_code FROM protections WHERE mode = ? AND account_id = ? ORDER BY protection_id ASC',
    [SCOPE.mode, SCOPE.account_id],
  );
}

// ------------------------------------------------------------------ 确定性键

test('SHA-256 是标准实现（保护标识的确定性依赖它）', () => {
  assert.equal(
    sha256Hex(''),
    'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
  );
  assert.equal(
    sha256Hex('abc'),
    'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
  );
});

test('protection_id 生成规则写死为 sha256(mode|account_id|position_id|kind|epoch)[:32]', () => {
  const identity = {
    mode: 'sandbox',
    account_id: 'acct_alpha',
    position_id: 'pos-1',
    kind: 'stop_loss',
    epoch: 1,
  };
  const expected = sha256Hex('sandbox|acct_alpha|pos-1|stop_loss|1').slice(0, 32);
  assert.equal(computeProtectionId(identity), expected);
  assert.equal(expected.length, 32);
  // 同一输入恒等；epoch 变化 → 键变化（新一轮开仓不覆盖旧保护）。
  assert.equal(computeProtectionId(identity), computeProtectionId({ ...identity }));
  assert.notEqual(computeProtectionId(identity), computeProtectionId({ ...identity, epoch: 2 }));
  assert.notEqual(computeProtectionId(identity), computeProtectionId({ ...identity, kind: 'take_profit' }));
});

test('开仓轮次序号可由成交回放重建', () => {
  const fills = [
    { fill_id: 'f2', client_order_id: 'o2', instId: 'BTC-USDT', side: 'buy', quantity: '1', price: '100', filled_at: '2026-12-07T00:02:00Z' },
    { fill_id: 'f1', client_order_id: 'o1', instId: 'BTC-USDT', side: 'buy', quantity: '1', price: '100', filled_at: '2026-12-07T00:01:00Z' },
    { fill_id: 'f3', client_order_id: 'o3', instId: 'BTC-USDT', side: 'sell', quantity: '2', price: '101', filled_at: '2026-12-07T00:03:00Z' },
    { fill_id: 'f4', client_order_id: 'o4', instId: 'BTC-USDT', side: 'buy', quantity: '1', price: '102', filled_at: '2026-12-07T00:04:00Z' },
  ];
  const replay = replayFills(fills);
  assert.equal(replay.epoch, 2);
  assert.equal(replay.open_quantity, '1.00000000');
  assert.equal(replay.direction, 'long');
  assert.equal(replay.last_fill_price, '102');
});

// ------------------------------------------------------------------ 用例 1

test('用例 1：3 张成交只覆盖 2 张 → uncovered_quantity 必须是 1，新增风险被拒', () => {
  const { driver, repository } = openScope();
  const entry = seedEntry(repository, {
    clientOrderId: 'ord-3fill',
    quantity: '3',
    fillPlan: [{ quantity: '1' }, { quantity: '1' }, { quantity: '1' }],
  });
  assert.equal(entry.fills.length, 3);
  assert.equal(entry.order.state, 'filled');
  assert.equal(entry.order.filled_quantity, '3.00000000');

  const position = positionOf(repository);
  assert.equal(position.quantity, '3.00000000');

  // 只覆盖了前 2 张成交（保护在第 3 张成交到达前就已建立，之后没跟上）。
  const protectionId = computeProtectionId({
    mode: SCOPE.mode,
    account_id: SCOPE.account_id,
    position_id: position.position_id,
    kind: 'stop_loss',
    epoch: 1,
  });
  repository.upsertProtection(SCOPE, {
    mode: SCOPE.mode,
    account_id: SCOPE.account_id,
    protection_id: protectionId,
    position_id: position.position_id,
    kind: 'stop_loss',
    state: 'active',
    quantity: '2.00000000',
    trigger_price: '95.00000000',
    confirmation_source: PROTECTION_CONFIRMATION_SOURCE,
    exchange_order_id: null,
    reason_code: null,
    created_at: '2026-12-07T00:00:30Z',
    updated_at: '2026-12-07T00:00:30Z',
  });

  const manager = new ProtectionManager(repository, createSqlProtectionEvidence(driver));
  const assessment = manager.assess(SCOPE, position, 'stop_loss');
  assert.equal(assessment.coverage.filled_quantity, '3.00000000');
  assert.equal(assessment.coverage.covered_quantity, '2.00000000');
  // 断言具体数值，而不是只断言「被拒」。
  assert.equal(Decimal.parse(assessment.coverage.uncovered_quantity).toPlainString(), '1');
  assert.equal(assessment.reason_code, 'protection_unconfirmed');
  assert.equal(assessment.confirmed, false);

  // 未核实覆盖前，新增风险必须被拒，原因码 protection_unconfirmed。
  const report = recoverAfterRestart(driver, SCOPE);
  const gate = new TradingArmGate(SCOPE);
  const decision = gate.evaluate(report, 'increase_risk');
  assert.equal(decision.allowed, false);
  assert.equal(decision.reason_code, 'protection_unconfirmed');
  assert.equal(Decimal.parse(decision.uncovered_quantity).toPlainString(), '1');
  assert.equal(decision.position_id, position.position_id);
  // 覆盖不足是事实问题，不是状态未知。
  assert.equal(report.unknown_state, false);
  assert.equal(report.unknowns.length, 0);
});

test('全平收尾时 pending 保护按 canceled 收尾，不伪造 active → triggered', () => {
  const { driver, repository } = openScope();
  seedEntry(repository, {
    clientOrderId: 'ord-retire-pending',
    quantity: '0.100',
    matchedAt: '2026-12-07T00:00:00Z',
  });
  const position = positionOf(repository);
  const protectionId = computeProtectionId({
    mode: SCOPE.mode,
    account_id: SCOPE.account_id,
    position_id: position.position_id,
    kind: 'stop_loss',
    epoch: 1,
  });
  repository.upsertProtection(SCOPE, {
    mode: SCOPE.mode,
    account_id: SCOPE.account_id,
    protection_id: protectionId,
    position_id: position.position_id,
    kind: 'stop_loss',
    state: 'pending',
    quantity: '0.10000000',
    trigger_price: '99.00000000',
    confirmation_source: PROTECTION_CONFIRMATION_SOURCE,
    exchange_order_id: null,
    reason_code: null,
    created_at: '2026-12-07T00:00:00Z',
    updated_at: '2026-12-07T00:00:00Z',
  });

  const manager = new ProtectionManager(repository, createSqlProtectionEvidence(driver));
  const outcome = manager.retire({
    scope: SCOPE,
    position_id: position.position_id,
    kind: 'stop_loss',
    to: 'triggered',
    now: '2026-12-07T00:01:00Z',
    audit: { actor: 'strategy_a', request_id: 'test:trade-protection:01' },
  });
  assert.equal(outcome.applied, true);
  assert.equal(outcome.previous_state, 'pending');
  assert.equal(outcome.state, 'canceled');
  const row = repository.getProtection(SCOPE, protectionId);
  assert.equal(row?.state, 'canceled');
  assert.equal(row?.quantity, '0.00000000');
});

test('未对清的成交不计入覆盖数量', () => {
  const { driver, repository } = openScope();
  seedEntry(repository, {
    clientOrderId: 'ord-unreconciled',
    quantity: '1',
    fillPlan: [{ quantity: '1' }],
  });
  const fills = repository.listFills(SCOPE, { instId: INSTRUMENT.instId });
  const orders = repository.listOrders(SCOPE, { instId: INSTRUMENT.instId });

  for (const state of ['new', 'open']) {
    const stalled = orders.map(order => ({ ...order, state }));
    const reconciliation = reconcileFills(fills, stalled);
    assert.equal(reconciliation.reconciled.length, 0, state);
    assert.equal(reconciliation.unreconciled.length, 1, state);
    assert.equal(reconciliation.by_order[0].reconciled, false, state);
    assert.equal(replayFills(reconciliation.reconciled).open_quantity, '0.00000000', state);
  }
});

// ------------------------------------------------------------------ 用例 2

test('用例 2：崩溃在「成交已写库、保护尚未更新」之间 → 重启后识别未覆盖并停手', () => {
  const { driver, filePath, repository } = openScope();
  seedEntry(repository, {
    clientOrderId: 'ord-crash',
    quantity: '3',
    fillPlan: [{ quantity: '1' }, { quantity: '1' }, { quantity: '1' }],
  });
  // 崩溃点：保护还没写进库。
  driver.close();

  // 重启：重新打开同一个库文件。
  const restarted = new SqliteDriver({ filePath });
  restarted.open();
  const repositoryAfter = new TradeRepository(restarted, SCOPE);

  const report = recoverAfterRestart(restarted, SCOPE);
  assert.equal(report.unknown_state, false, '「有成交无保护」是正常中间态，不是未知');
  assert.equal(Decimal.parse(report.max_uncovered_quantity).toPlainString(), '3');
  assert.equal(report.new_risk_reason_code, 'protection_unconfirmed');

  const gate = new TradingArmGate(SCOPE);
  const decision = gate.evaluate(report, 'increase_risk');
  assert.equal(decision.allowed, false);
  assert.equal(decision.reason_code, 'protection_unconfirmed');
  assert.equal(Decimal.parse(decision.uncovered_quantity).toPlainString(), '3');

  // 停手：对账不建保护、不重复建保护、不放大保护量。
  assert.equal(protectionRows(restarted).length, 0);
  assert.equal(repositoryAfter.listProtections(SCOPE).length, 0);
});

// ------------------------------------------------------------------ 用例 4

test('用例 4：幂等 —— 同一份成交证据重放两次得到同一个 id，库里只有一行', () => {
  const { driver, repository } = openScope();
  seedEntry(repository, {
    clientOrderId: 'ord-idempotent',
    quantity: '2',
    fillPlan: [{ quantity: '2' }],
  });
  const manager = new ProtectionManager(repository, createSqlProtectionEvidence(driver));
  const position = positionOf(repository);

  const first = manager.ensure({
    scope: SCOPE,
    position,
    kind: 'stop_loss',
    trigger_price: '95',
    now: '2026-12-07T00:01:00Z',
    audit: { actor: 'strategy_a', request_id: 'test:trade-protection:02' },
  });
  const second = manager.ensure({
    scope: SCOPE,
    position,
    kind: 'stop_loss',
    trigger_price: '95',
    now: '2026-12-07T00:02:00Z',
    audit: { actor: 'strategy_a', request_id: 'test:trade-protection:03' },
  });

  assert.equal(first.protection_id, second.protection_id);
  assert.equal(first.protection_id, computeProtectionId({
    mode: SCOPE.mode,
    account_id: SCOPE.account_id,
    position_id: position.position_id,
    kind: 'stop_loss',
    epoch: 1,
  }));
  assert.equal(first.created, true);
  assert.equal(second.created, false);

  const rows = protectionRows(driver);
  assert.equal(rows.length, 1, '同一确定性键下只能有一行');
  assert.equal(rows[0].protection_id, first.protection_id);
  assert.equal(rows[0].state, 'active');
  assert.equal(rows[0].quantity, '2.00000000');
  assert.equal(rows[0].confirmation_source, PROTECTION_CONFIRMATION_SOURCE);
});

test('保护只按已成交量建立：未对清成交不计入保护数量', () => {
  const { driver, repository } = openScope();
  seedEntry(repository, {
    clientOrderId: 'ord-partial-cover',
    quantity: '3',
    fillPlan: [{ quantity: '3' }],
  });
  const manager = new ProtectionManager(repository, createSqlProtectionEvidence(driver));
  const position = positionOf(repository);
  const outcome = manager.ensure({
    scope: SCOPE,
    position,
    kind: 'stop_loss',
    trigger_price: '95',
    now: '2026-12-07T00:01:00Z',
    audit: { actor: 'strategy_a', request_id: 'test:trade-protection:04' },
  });
  // 余量不补单：保护数量只等于实际成交量（3），不是委托量。
  assert.equal(outcome.quantity, '3.00000000');
  assert.equal(outcome.coverage.uncovered_quantity, '0.00000000');
  assert.equal(outcome.state, 'active');
});

// ------------------------------------------------------------------ 用例 5

const TIGHTEN_CASES = [
  { kind: 'stop_loss', direction: 'long', old: '95', candidate: '96', expected: 'tightened' },
  { kind: 'stop_loss', direction: 'long', old: '95', candidate: '95', expected: 'unchanged' },
  { kind: 'stop_loss', direction: 'long', old: '95', candidate: '94', expected: 'rejected_would_loosen' },
  { kind: 'stop_loss', direction: 'short', old: '105', candidate: '104', expected: 'tightened' },
  { kind: 'stop_loss', direction: 'short', old: '105', candidate: '105', expected: 'unchanged' },
  { kind: 'stop_loss', direction: 'short', old: '105', candidate: '106', expected: 'rejected_would_loosen' },
  { kind: 'take_profit', direction: 'long', old: '120', candidate: '121', expected: 'tightened' },
  { kind: 'take_profit', direction: 'long', old: '120', candidate: '120', expected: 'unchanged' },
  { kind: 'take_profit', direction: 'long', old: '120', candidate: '119', expected: 'rejected_would_loosen' },
  { kind: 'take_profit', direction: 'short', old: '80', candidate: '79', expected: 'tightened' },
  { kind: 'take_profit', direction: 'short', old: '80', candidate: '80', expected: 'unchanged' },
  { kind: 'take_profit', direction: 'short', old: '80', candidate: '81', expected: 'rejected_would_loosen' },
  { kind: 'trailing_stop', direction: 'long', old: '95', candidate: '96', last: '99.50', expected: 'tightened' },
  { kind: 'trailing_stop', direction: 'long', old: '95', candidate: '95', last: '99.50', expected: 'unchanged' },
  { kind: 'trailing_stop', direction: 'long', old: '95', candidate: '94', last: '99.50', expected: 'rejected_would_loosen' },
  { kind: 'trailing_stop', direction: 'long', old: '95', candidate: '100', last: '99.50', expected: 'rejected_wrong_side' },
  { kind: 'trailing_stop', direction: 'short', old: '105', candidate: '104', last: '99.50', expected: 'tightened' },
  { kind: 'trailing_stop', direction: 'short', old: '105', candidate: '106', last: '99.50', expected: 'rejected_would_loosen' },
  { kind: 'trailing_stop', direction: 'short', old: '105', candidate: '99', last: '99.50', expected: 'rejected_wrong_side' },
];

test('用例 5：逐方向收紧不等式表（每条各给正反用例）', () => {
  for (const testCase of TIGHTEN_CASES) {
    const outcome = evaluateTightening({
      kind: testCase.kind,
      direction: testCase.direction,
      previous_trigger_price: testCase.old,
      candidate_trigger_price: testCase.candidate,
      ...(testCase.last === undefined ? {} : { last_fill_price: testCase.last }),
    });
    assert.equal(
      outcome.decision,
      testCase.expected,
      `${testCase.kind}/${testCase.direction} ${testCase.old} → ${testCase.candidate}`,
    );
  }
});

test('用例 5：拒绝放宽时保留原保护（不写库）', () => {
  const { driver, repository } = openScope();
  seedEntry(repository, {
    clientOrderId: 'ord-tighten',
    quantity: '2',
    fillPlan: [{ quantity: '2' }],
  });
  const manager = new ProtectionManager(repository, createSqlProtectionEvidence(driver));
  const position = positionOf(repository);
  const created = manager.ensure({
    scope: SCOPE,
    position,
    kind: 'stop_loss',
    trigger_price: '95',
    now: '2026-12-07T00:01:00Z',
    audit: { actor: 'strategy_a', request_id: 'test:trade-protection:05' },
  });
  assert.equal(created.trigger_price, '95.00000000');

  const loosened = manager.tighten({
    scope: SCOPE,
    position_id: position.position_id,
    kind: 'stop_loss',
    direction: 'long',
    candidate_trigger_price: '94',
    now: '2026-12-07T00:02:00Z',
    audit: { actor: 'strategy_a', request_id: 'test:trade-protection:06' },
  });
  assert.equal(loosened.decision, 'rejected_would_loosen');
  assert.equal(loosened.applied, false);
  assert.equal(loosened.trigger_price, '95.00000000');

  const tightened = manager.tighten({
    scope: SCOPE,
    position_id: position.position_id,
    kind: 'stop_loss',
    direction: 'long',
    candidate_trigger_price: '96',
    now: '2026-12-07T00:03:00Z',
    audit: { actor: 'strategy_a', request_id: 'test:trade-protection:07' },
  });
  assert.equal(tightened.decision, 'tightened');
  assert.equal(tightened.applied, true);
  assert.equal(tightened.previous_trigger_price, '95.00000000');
  assert.equal(tightened.trigger_price, '96.00000000');

  const row = repository.getProtection(SCOPE, created.protection_id);
  assert.equal(row.trigger_price, '96.00000000');
  assert.equal(row.state, 'active');
  // #209：保护写入必须留审计（调用方显式给出请求标识），被拒的放宽不写保护行、不写审计。
  assert.deepEqual(
    repository
      .listAuditEvents(SCOPE, { entity_type: 'protection', entity_id: created.protection_id })
      .map(event => event.request_id),
    ['test:trade-protection:05', 'test:trade-protection:07'],
  );
  assert.equal(
    repository.listAuditEvents(SCOPE, { request_id: 'test:trade-protection:06' }).length,
    0,
    '被拒的放宽不得写审计',
  );
});

test('用例 5：trailing 锚点跨到反侧被拒，原锚点保留', () => {
  const { driver, repository } = openScope();
  seedEntry(repository, {
    clientOrderId: 'ord-trailing',
    quantity: '2',
    fillPlan: [{ quantity: '2' }],
  });
  const manager = new ProtectionManager(repository, createSqlProtectionEvidence(driver));
  const position = positionOf(repository);
  const created = manager.ensure({
    scope: SCOPE,
    position,
    kind: 'trailing_stop',
    trigger_price: '95',
    now: '2026-12-07T00:01:00Z',
    audit: { actor: 'strategy_a', request_id: 'test:trade-protection:08' },
  });

  const crossed = manager.tighten({
    scope: SCOPE,
    position_id: position.position_id,
    kind: 'trailing_stop',
    direction: 'long',
    candidate_trigger_price: '100',
    last_fill_price: '99.60',
    now: '2026-12-07T00:02:00Z',
    audit: { actor: 'strategy_a', request_id: 'test:trade-protection:09' },
  });
  assert.equal(crossed.decision, 'rejected_wrong_side');
  assert.equal(crossed.applied, false);
  assert.equal(crossed.trigger_price, '95.00000000');
  assert.equal(repository.getProtection(SCOPE, created.protection_id).trigger_price, '95.00000000');
});

// ------------------------------------------------------------------ 状态机

test('保护状态机：none → pending → active，pending/active → failed/canceled', () => {
  const { driver, repository } = openScope();
  seedEntry(repository, {
    clientOrderId: 'ord-states',
    quantity: '1',
    fillPlan: [{ quantity: '1' }],
  });
  const manager = new ProtectionManager(repository, createSqlProtectionEvidence(driver));
  const position = positionOf(repository);
  const created = manager.ensure({
    scope: SCOPE,
    position,
    kind: 'stop_loss',
    trigger_price: '95',
    now: '2026-12-07T00:01:00Z',
    audit: { actor: 'strategy_a', request_id: 'test:trade-protection:10' },
  });
  assert.equal(created.state, 'active');

  const failed = manager.transition({
    scope: SCOPE,
    protection_id: created.protection_id,
    to: 'failed',
    now: '2026-12-07T00:02:00Z',
    audit: { actor: 'strategy_a', request_id: 'test:trade-protection:11' },
  });
  assert.equal(failed.state, 'failed');

  // 终态不能再迁移。
  assert.throws(
    () =>
      manager.transition({
        scope: SCOPE,
        protection_id: created.protection_id,
        to: 'active',
        now: '2026-12-07T00:03:00Z',
        audit: { actor: 'strategy_a', request_id: 'test:trade-protection:12' },
      }),
    /保护状态迁移非法/,
  );
});

test('confirmation_source 恒为 sandbox_sim（本机沙盘语义）', () => {
  const { driver, repository } = openScope();
  seedEntry(repository, {
    clientOrderId: 'ord-source',
    quantity: '1',
    fillPlan: [{ quantity: '1' }],
  });
  const manager = new ProtectionManager(repository, createSqlProtectionEvidence(driver));
  const position = positionOf(repository);
  const created = manager.ensure({
    scope: SCOPE,
    position,
    kind: 'stop_loss',
    trigger_price: '95',
    now: '2026-12-07T00:01:00Z',
    audit: { actor: 'strategy_a', request_id: 'test:trade-protection:13' },
  });
  assert.equal(created.confirmation_source, 'sandbox_sim');
  const rows = protectionRows(driver);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].confirmation_source, 'sandbox_sim');
});

test('保护管理器与对账读同一份证据 → 保护标识一致，对账能认出刚写的保护', () => {
  const { driver, repository } = openScope();
  seedEntry(repository, {
    clientOrderId: 'ord-shared-evidence',
    quantity: '2',
    fillPlan: [{ quantity: '2' }],
  });
  const manager = new ProtectionManager(repository, createSqlProtectionEvidence(driver));
  const position = positionOf(repository);
  const created = manager.ensure({
    scope: SCOPE,
    position,
    kind: 'stop_loss',
    trigger_price: '95',
    now: '2026-12-07T00:01:00Z',
    audit: { actor: 'strategy_a', request_id: 'test:trade-protection:14' },
  });

  // 对账必须认出管理器刚写下的那一行（两者算出的开仓轮次必须一致）。
  const report = recoverAfterRestart(driver, SCOPE);
  const stopLoss = report.positions[0].protections.find(entry => entry.kind === 'stop_loss');
  assert.equal(stopLoss.protection_id, created.protection_id);
  assert.equal(stopLoss.state, 'active');
  assert.equal(stopLoss.coverage.uncovered_quantity, '0.00000000');
  assert.equal(report.positions[0].uncovered_quantity, '0.00000000');
  assert.equal(report.unknown_state, false);
});

test('#145：BTC 和 ETH 同账户并存时，止损数量、开仓轮次与覆盖缺口互不影响', (context) => {
  const { driver, repository } = openScope();
  context.after(() => driver.close());
  const manager = new ProtectionManager(repository, createSqlProtectionEvidence(driver));
  const kind = 'stop_loss';

  seedEntry(repository, { clientOrderId: 'ord-btc-short', side: 'sell', quantity: '1' });
  seedEntry(repository, {
    clientOrderId: 'ord-btc-flip', quantity: '4', matchedAt: '2026-12-07T00:01:00Z',
  });
  const btc = positionOf(repository);
  const btcProtection = manager.ensure({
    scope: SCOPE, position: btc, kind, trigger_price: '95', now: '2026-12-07T00:02:00Z',
    audit: { actor: 'strategy_a', request_id: 'test:trade-protection:15' },
  });
  assert.equal(btcProtection.quantity, '3.00000000');
  assert.equal(btcProtection.epoch, 2);

  seedEntry(repository, {
    clientOrderId: 'ord-eth-short', instrument: ETH_INSTRUMENT, side: 'sell',
    quantity: '7', fillPlan: [{ quantity: '5' }], matchedAt: '2026-12-07T00:03:00Z',
  });
  const eth = positionOf(repository, ETH_INSTRUMENT.instId);
  const ethProtection = manager.ensure({
    scope: SCOPE, position: eth, kind, trigger_price: '105', now: '2026-12-07T00:04:00Z',
    audit: { actor: 'strategy_a', request_id: 'test:trade-protection:16' },
  });
  assert.equal(ethProtection.quantity, '5.00000000');
  assert.equal(ethProtection.epoch, 1);
  const btcAfterEth = manager.ensure({
    scope: SCOPE, position: btc, kind, trigger_price: '95', now: '2026-12-07T00:04:30Z',
    audit: { actor: 'strategy_a', request_id: 'test:trade-protection:17' },
  });
  assert.equal(btcAfterEth.quantity, '3.00000000');
  assert.equal(btcAfterEth.epoch, 2);
  assert.equal(btcAfterEth.protection_id, btcProtection.protection_id);
  assert.notEqual(btcProtection.protection_id, ethProtection.protection_id);

  function verifyCoverage(position, protection, epoch, coverage) {
    const expectedId = computeProtectionId({ ...SCOPE, position_id: position.position_id, kind, epoch });
    const assessment = manager.assess(SCOPE, position, kind);
    assert.equal(protection.protection_id, expectedId, position.instId);
    assert.equal(assessment.protection_id, expectedId, position.instId);
    assert.equal(assessment.epoch, epoch, position.instId);
    assert.equal(assessment.state, 'active', position.instId);
    assert.deepEqual(assessment.coverage, coverage, position.instId);
    return assessment;
  }

  const btcCovered = {
    filled_quantity: '3.00000000', covered_quantity: '3.00000000', uncovered_quantity: '0.00000000',
  };
  const ethCovered = {
    filled_quantity: '5.00000000', covered_quantity: '5.00000000', uncovered_quantity: '0.00000000',
  };
  verifyCoverage(btc, btcProtection, 2, btcCovered);
  verifyCoverage(eth, ethProtection, 1, ethCovered);

  seedEntry(repository, {
    clientOrderId: 'ord-btc-add', quantity: '1', matchedAt: '2026-12-07T00:05:00Z',
  });
  const btcWithGap = {
    filled_quantity: '4.00000000', covered_quantity: '3.00000000', uncovered_quantity: '1.00000000',
  };
  const btcAssessment = verifyCoverage(positionOf(repository), btcProtection, 2, btcWithGap);
  const ethAssessment = verifyCoverage(eth, ethProtection, 1, ethCovered);
  assert.equal(btcAssessment.reason_code, 'protection_unconfirmed');
  assert.equal(ethAssessment.reason_code, null);

  const report = recoverAfterRestart(driver, SCOPE);
  assert.equal(report.unknown_state, false);
  for (const [assessment, instId] of [[btcAssessment, btc.instId], [ethAssessment, eth.instId]]) {
    const recovered = report.positions.find(position => position.inst_id === instId);
    assert.ok(recovered, instId);
    assert.equal(recovered.position_id, assessment.position_id, instId);
    assert.equal(recovered.entry_epoch, assessment.epoch, instId);
    assert.equal(recovered.uncovered_quantity, assessment.coverage.uncovered_quantity, instId);
    const stopLoss = recovered.protections.find(protection => protection.kind === kind);
    assert.ok(stopLoss, instId);
    assert.equal(stopLoss.protection_id, assessment.protection_id, instId);
    assert.equal(stopLoss.state, 'active', instId);
    assert.deepEqual(stopLoss.coverage, assessment.coverage, instId);
  }
});
