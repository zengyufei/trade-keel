/**
 * 重启恢复与对账闭环（REQ-T2-15；契约 §6、§7、§8、§9.2.2）。
 *
 * 覆盖任务给定的用例：
 * 3. 重启恢复：订单 / 成交 / 持仓 / 保护 / 预算占用与重启前已确认账本一致，
 *    不一致处逐条标 `unknown_*`；
 * 4. 幂等：同一份证据重放两次得到相同对账报告，不产生重复入场、重复减仓或过量保护；
 * 6. 重启后开仓权限仍关闭（`risk_trading_disarmed`），并单独一条用例证明
 *    未 arm 时减仓 / 撤单仍被允许。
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
  createSqlProtectionEvidence,
  makeScope,
  planEntry,
  recoverAfterRestart,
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

const tempDirs = [];

test.after(() => {
  for (const directory of tempDirs) {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

function openScope() {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'tk-t40-recovery-'));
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

/** 一笔可复算的本地模拟入场：1 张订单、1 笔成交、1 条持仓、1 条手续费账本。 */
function seedScenario(repository, clientOrderId = 'ord-recovery') {
  const executor = new SandboxExecutor(repository);
  return executor.execute({
    scope: SCOPE,
    intent_id: `intent_${clientOrderId}`,
    client_order_id: clientOrderId,
    instrument: INSTRUMENT,
    request: {
      client_order_id: clientOrderId,
      instId: INSTRUMENT.instId,
      side: 'buy',
      order_type: 'limit',
      limit_price: '100.00',
      quantity: '3',
      reference_price: '99.50',
      slippage_rate: '0.001',
      matched_at: '2026-12-07T00:00:00Z',
      fill_plan: [{ quantity: '3' }],
    },
  });
}

function positionOf(repository) {
  const position = repository.findPositionByInstrument(SCOPE, INSTRUMENT.instId, 'strategy');
  assert.ok(position, '策略持仓应当存在');
  return position;
}

/** 一次成功的尺寸结果（#37 的 `planEntry`），本票只消费、不重算。 */
function sizingPlan() {
  const outcome = planEntry({
    side: 'long',
    product: 'spot',
    plan_price: '99.60',
    stop_price: '98.80',
    tick_size: '0.01',
    lot_size: '0.001',
    min_qty: '0.001',
    taker_fee_rate: '0.0005',
    equity: '1000',
    total_risk_remaining: '15',
    sub_budget_remaining: '15',
    available_balance: '1000',
    leverage: 1,
  });
  assert.equal(outcome.ok, true, '固定样本必须能算出尺寸');
  return outcome;
}

/** 写一条风险状态（预算占用的持久化口径）。 */
function seedRiskState(repository, dayReserved) {
  repository.upsertRiskState(SCOPE, {
    mode: SCOPE.mode,
    account_id: SCOPE.account_id,
    base_equity: '1000.00000000',
    ratio: '1.00000000',
    total_equity: '1000.00000000',
    realized_pnl: '0.00000000',
    net_deposit: '1000.00000000',
    day_reserved: dayReserved,
    swing_reserved: '0.00000000',
    day_anchor: '1000.00000000',
    week_anchor: '1000.00000000',
    high_water: '1000.00000000',
    halt_flags: '[]',
    updated_at: '2026-12-07T00:00:00Z',
  });
}

/** 写一条退出计划（只读对象，本票不得改写）。 */
function seedExitPlan(repository, positionId, state = 'draft') {
  repository.upsertExitPlan(SCOPE, {
    mode: SCOPE.mode,
    account_id: SCOPE.account_id,
    exit_plan_id: 'plan-1',
    position_id: positionId,
    state,
    target_price: '110.00000000',
    planned_fraction: '0.50000000',
    time_limit_at: '2026-12-08T00:00:00Z',
    created_at: '2026-12-07T00:00:00Z',
    updated_at: '2026-12-07T00:00:00Z',
  });
}

// ------------------------------------------------------------------ 用例 3

test('用例 3：重启恢复 —— 订单/成交/持仓/保护/预算占用与重启前一致', () => {
  const { driver, filePath, repository } = openScope();
  seedScenario(repository);
  const position = positionOf(repository);
  const manager = new ProtectionManager(repository, createSqlProtectionEvidence(driver));
  const created = manager.ensure({
    scope: SCOPE,
    position,
    kind: 'stop_loss',
    trigger_price: '95',
    now: '2026-12-07T00:01:00Z',
    audit: { actor: 'strategy_a', request_id: 'test:trade-recovery:01' },
  });
  seedExitPlan(repository, position.position_id);
  seedRiskState(repository, '2.50000000');

  const sizing = sizingPlan();
  const options = { sizing_plans: [{ position_id: position.position_id, outcome: sizing }] };

  const before = recoverAfterRestart(driver, SCOPE, options);
  assert.equal(before.unknown_state, false);
  assert.equal(before.positions.length, 1);
  assert.equal(before.positions[0].quantity, '3.00000000');
  assert.equal(before.positions[0].net_quantity, '3.00000000');
  assert.equal(before.positions[0].covered_quantity, '3.00000000');
  assert.equal(before.positions[0].uncovered_quantity, '0.00000000');
  assert.equal(before.positions[0].q0_locked, true);
  assert.equal(before.orders.length, 1);
  assert.equal(before.orders[0].reconciled, true);
  // 账本与成交费用一致。
  assert.equal(before.ledger.fee_total, before.ledger.fill_fee_total);
  // 预算占用：直接消费 #37 的 planEntry 结果，不重算。
  assert.equal(before.budget.planned_risk_total, sizing.planned_risk);
  assert.equal(before.positions[0].planned_risk, sizing.planned_risk);
  assert.equal(before.positions[0].planned_quantity, sizing.quantity);
  assert.equal(before.positions[0].binding_constraint, sizing.budget_breakdown.binding_constraint);
  assert.equal(before.budget.day_reserved, '2.50000000');

  // 重启：关闭并重新打开同一个库文件。
  driver.close();
  const restarted = new SqliteDriver({ filePath });
  restarted.open();
  const after = recoverAfterRestart(restarted, SCOPE, options);

  assert.deepStrictEqual(after, before, '重启前后对账报告必须逐字节一致');
  assert.equal(after.positions[0].protections[0].protection_id, created.protection_id);
});

test('用例 3：恢复只读 —— 不改写订单、成交、持仓、保护、退出计划', () => {
  const { driver, filePath, repository } = openScope();
  seedScenario(repository);
  const position = positionOf(repository);
  new ProtectionManager(repository, createSqlProtectionEvidence(driver)).ensure({
    scope: SCOPE,
    position,
    kind: 'stop_loss',
    trigger_price: '95',
    now: '2026-12-07T00:01:00Z',
    audit: { actor: 'strategy_a', request_id: 'test:trade-recovery:02' },
  });
  seedExitPlan(repository, position.position_id);
  seedRiskState(repository, '2.50000000');

  const snapshot = () => ({
    orders: driver.all('SELECT * FROM orders ORDER BY client_order_id', []),
    fills: driver.all('SELECT * FROM fills ORDER BY fill_id', []),
    positions: driver.all('SELECT * FROM positions ORDER BY position_id', []),
    protections: driver.all('SELECT * FROM protections ORDER BY protection_id', []),
    exitPlans: driver.all('SELECT * FROM exit_plans ORDER BY exit_plan_id', []),
    ledger: driver.all('SELECT * FROM ledger_entries ORDER BY entry_id', []),
    riskState: driver.all('SELECT * FROM risk_state', []),
  });
  const before = snapshot();

  recoverAfterRestart(driver, SCOPE, { sizing_plans: [] });

  assert.deepStrictEqual(snapshot(), before, '对账必须是只读的');
});

// ------------------------------------------------------------------ 未知规则

test('用例 3：六条被破坏的不变量逐条标 unknown_state_reconcile_required', () => {
  // 规则 1：订单声称的成交量大于已记录成交量合计。
  {
    const { driver, repository } = openScope();
    seedScenario(repository);
    driver.run(
      "UPDATE orders SET filled_quantity = '4.00000000' WHERE client_order_id = 'ord-recovery'",
    );
    const report = recoverAfterRestart(driver, SCOPE);
    assert.equal(report.unknown_state, true);
    assert.equal(report.unknowns.length, 1);
    assert.equal(report.unknowns[0].rule, 1);
    assert.equal(report.unknowns[0].reason_code, 'unknown_state_reconcile_required');
  }

  // 规则 2：存在 active 保护但该持仓没有任何成交。
  {
    const { driver, repository } = openScope();
    seedScenario(repository);
    repository.upsertPosition(SCOPE, {
      mode: SCOPE.mode,
      account_id: SCOPE.account_id,
      position_id: 'pos-orphan',
      instId: 'ETH-USDT',
      base_ccy: 'ETH',
      quote_ccy: 'USDT',
      ownership: 'strategy',
      direction: 'long',
      state: 'open',
      quantity: '0.00000000',
      average_entry_price: '0.00000000',
      realized_pnl: '0.00000000',
      margin: '0.00000000',
      leverage: '1.00000000',
      opened_at: '2026-12-07T00:00:00Z',
      updated_at: '2026-12-07T00:00:00Z',
    });
    repository.upsertProtection(SCOPE, {
      mode: SCOPE.mode,
      account_id: SCOPE.account_id,
      protection_id: 'prot-orphan',
      position_id: 'pos-orphan',
      kind: 'stop_loss',
      state: 'active',
      quantity: '0.00000000',
      trigger_price: '95.00000000',
      confirmation_source: PROTECTION_CONFIRMATION_SOURCE,
      exchange_order_id: null,
      reason_code: null,
      created_at: '2026-12-07T00:00:00Z',
      updated_at: '2026-12-07T00:00:00Z',
    });
    // 契约补充说明 v1.2 ①：规则 2 的判据统一为「快照已确认成交」。
    // 没有已确认快照证据时**不得**据本地成交表为空判缺成交（只报边界 pending）。
    const withoutEvidence = recoverAfterRestart(driver, SCOPE);
    assert.equal(
      withoutEvidence.unknowns.filter(unknown => unknown.rule === 2).length,
      0,
      '没有已确认快照证据时不得判缺成交',
    );
    const orphanReport = withoutEvidence.positions.find(row => row.position_id === 'pos-orphan');
    assert.ok(orphanReport.pending.includes('rule_2_requires_confirmed_fills'));

    // 有已确认快照证据（该品种无已确认成交）→ 规则 2 必须被标记。
    const report = recoverAfterRestart(driver, SCOPE, {
      confirmed_evidence: { available: true, fills: [] },
    });
    assert.equal(report.unknown_state, true);
    const orphan = report.unknowns.find(unknown => unknown.rule === 2);
    assert.ok(orphan, '规则 2 必须被标记');
    assert.equal(orphan.entity, 'position:pos-orphan');
  }

  // 规则 3：保护数量超过持仓数量。
  {
    const { driver, repository } = openScope();
    seedScenario(repository);
    const position = positionOf(repository);
    const created = new ProtectionManager(repository, createSqlProtectionEvidence(driver)).ensure({
      scope: SCOPE,
      position,
      kind: 'stop_loss',
      trigger_price: '95',
      now: '2026-12-07T00:01:00Z',
      audit: { actor: 'strategy_a', request_id: 'test:trade-recovery:03' },
    });
    const row = repository.getProtection(SCOPE, created.protection_id);
    repository.upsertProtection(SCOPE, { ...row, quantity: '5.00000000' });
    const report = recoverAfterRestart(driver, SCOPE);
    assert.equal(report.unknown_state, true);
    const over = report.unknowns.find(unknown => unknown.rule === 3);
    assert.ok(over, '规则 3 必须被标记');
    assert.equal(over.entity, `protection:${created.protection_id}`);
  }

  // 规则 4：有成交但订单状态仍是 new。
  {
    const { driver, repository } = openScope();
    seedScenario(repository);
    driver.run("UPDATE orders SET state = 'new' WHERE client_order_id = 'ord-recovery'");
    const report = recoverAfterRestart(driver, SCOPE);
    assert.equal(report.unknown_state, true);
    const stale = report.unknowns.find(unknown => unknown.rule === 4);
    assert.ok(stale, '规则 4 必须被标记');
  }

  // 规则 5：持仓数量与「成交减平仓」的记账恒等式破裂。
  {
    const { driver, repository } = openScope();
    seedScenario(repository);
    driver.run("UPDATE positions SET quantity = '2.00000000' WHERE position_id = 'pos-ord-recovery'");
    const report = recoverAfterRestart(driver, SCOPE);
    assert.equal(report.unknown_state, true);
    const broken = report.unknowns.find(unknown => unknown.rule === 5);
    assert.ok(broken, '规则 5 必须被标记');
  }

  // 规则 6：账本与成交费用汇总不一致。
  {
    const { driver, repository } = openScope();
    seedScenario(repository);
    repository.appendLedgerEntry(SCOPE, {
      mode: SCOPE.mode,
      account_id: SCOPE.account_id,
      entry_id: 'extra-fee-1',
      entry_type: 'fee',
      amount: '-0.00100000',
      currency: 'USDT',
      instId: INSTRUMENT.instId,
      reference_id: null,
      occurred_at: '2026-12-07T00:05:00Z',
      created_at: '2026-12-07T00:05:00Z',
    });
    const report = recoverAfterRestart(driver, SCOPE);
    assert.equal(report.unknown_state, true);
    const mismatch = report.unknowns.find(unknown => unknown.rule === 6);
    assert.ok(mismatch, '规则 6 必须被标记');
  }
});

test('正常中间态不是未知：部分成交待继续 / 保护 pending / 退出计划未完成', () => {
  const { driver, repository } = openScope();
  // 一笔部分成交的入场订单（余量不补）。
  new SandboxExecutor(repository).execute({
    scope: SCOPE,
    intent_id: 'intent_partial',
    client_order_id: 'ord-partial',
    instrument: INSTRUMENT,
    request: {
      client_order_id: 'ord-partial',
      instId: INSTRUMENT.instId,
      side: 'buy',
      order_type: 'limit',
      limit_price: '100.00',
      quantity: '5',
      reference_price: '99.50',
      slippage_rate: '0.001',
      matched_at: '2026-12-07T00:00:00Z',
      fill_plan: [{ quantity: '2' }],
    },
  });
  const position = positionOf(repository);
  // 保护建了但还没确认（pending）。
  const created = new ProtectionManager(repository, createSqlProtectionEvidence(driver)).ensure({
    scope: SCOPE,
    position,
    kind: 'stop_loss',
    trigger_price: '95',
    now: '2026-12-07T00:01:00Z',
    audit: { actor: 'strategy_a', request_id: 'test:trade-recovery:04' },
  });
  repository.upsertProtection(SCOPE, {
    ...repository.getProtection(SCOPE, created.protection_id),
    state: 'pending',
  });
  seedExitPlan(repository, position.position_id, 'draft');

  const report = recoverAfterRestart(driver, SCOPE);
  assert.equal(report.unknown_state, false, '正常中间态不得标未知');
  assert.equal(report.unknowns.length, 0);
  const reportForPosition = report.positions[0];
  assert.equal(reportForPosition.uncovered_quantity, '2.00000000');
  assert.ok(reportForPosition.pending.includes('partial_fill_remaining'));
  assert.ok(reportForPosition.pending.includes('protection_not_confirmed_yet'));
  assert.ok(reportForPosition.pending.includes('exit_plan_incomplete'));
  // 退出计划只报告，不改写。
  assert.equal(reportForPosition.exit_plan.present, true);
  assert.equal(reportForPosition.exit_plan.state, 'draft');
  assert.equal(repository.getExitPlan(SCOPE, 'plan-1').state, 'draft');
});

test('new / open 订单尚无成交是正常态，不算未知', () => {
  const { driver, repository } = openScope();
  repository.ensureOrderIntent(SCOPE, 'intent_open', '{"source":"sandbox_sim"}', '2026-12-07T00:00:00Z');
  repository.insertOrder(SCOPE, {
    mode: SCOPE.mode,
    account_id: SCOPE.account_id,
    client_order_id: 'ord-working',
    intent_id: 'intent_open',
    exchange_order_id: null,
    instId: INSTRUMENT.instId,
    side: 'buy',
    order_type: 'limit',
    state: 'open',
    price: '99.60000000',
    quantity: '1.00000000',
    filled_quantity: '0.00000000',
    average_price: null,
    fee_total: '0.00000000',
    currency: 'USDT',
    reason_code: null,
    created_at: '2026-12-07T00:00:00Z',
    updated_at: '2026-12-07T00:00:00Z',
  });
  const report = recoverAfterRestart(driver, SCOPE);
  assert.equal(report.unknown_state, false);
  assert.equal(report.unknowns.length, 0);
  assert.equal(report.orders[0].reconciled, false);
});

// ------------------------------------------------------------------ 用例 4

test('用例 4：幂等 —— 同一份证据重放两次得到相同报告，不产生重复保护', () => {
  const { driver, repository } = openScope();
  seedScenario(repository);
  const position = positionOf(repository);
  const manager = new ProtectionManager(repository, createSqlProtectionEvidence(driver));
  manager.ensure({
    scope: SCOPE,
    position,
    kind: 'stop_loss',
    trigger_price: '95',
    now: '2026-12-07T00:01:00Z',
    audit: { actor: 'strategy_a', request_id: 'test:trade-recovery:05' },
  });
  seedExitPlan(repository, position.position_id);
  seedRiskState(repository, '2.50000000');

  const first = recoverAfterRestart(driver, SCOPE);
  const second = recoverAfterRestart(driver, SCOPE);
  assert.deepStrictEqual(second, first);

  // 不产生重复入场、重复减仓或过量保护。
  assert.equal(driver.all('SELECT COUNT(*) AS c FROM orders', [])[0].c, 1);
  assert.equal(driver.all('SELECT COUNT(*) AS c FROM fills', [])[0].c, 1);
  assert.equal(driver.all('SELECT COUNT(*) AS c FROM positions', [])[0].c, 1);
  assert.equal(driver.all('SELECT COUNT(*) AS c FROM protections', [])[0].c, 1);
  assert.equal(driver.all('SELECT COUNT(*) AS c FROM exit_plans', [])[0].c, 1);
});

// ------------------------------------------------------------------ 用例 6

test('用例 6：重启后开仓权限仍关闭 —— 新增风险被拒，原因码 risk_trading_disarmed', () => {
  const { driver, filePath, repository } = openScope();
  seedScenario(repository);
  const position = positionOf(repository);
  new ProtectionManager(repository, createSqlProtectionEvidence(driver)).ensure({
    scope: SCOPE,
    position,
    kind: 'stop_loss',
    trigger_price: '95',
    now: '2026-12-07T00:01:00Z',
    audit: { actor: 'strategy_a', request_id: 'test:trade-recovery:06' },
  });
  seedRiskState(repository, '2.50000000');

  // 重启后重新对账：状态清楚、覆盖完整、无未知。
  driver.close();
  const restarted = new SqliteDriver({ filePath });
  restarted.open();
  const report = recoverAfterRestart(restarted, SCOPE);
  assert.equal(report.unknown_state, false);
  assert.equal(report.unknowns.length, 0);
  assert.equal(report.max_uncovered_quantity, '0.00000000');
  assert.equal(report.new_risk_allowed, false);
  assert.equal(report.new_risk_reason_code, 'risk_trading_disarmed');

  const gate = new TradingArmGate(SCOPE);
  assert.equal(gate.isArmed, false);
  const decision = gate.evaluate(report, 'increase_risk');
  assert.equal(decision.allowed, false);
  assert.equal(decision.reason_code, 'risk_trading_disarmed');

  // 显式 arm 之后才放行。
  gate.arm();
  assert.equal(gate.isArmed, true);
  const afterArm = gate.evaluate(report, 'increase_risk');
  assert.equal(afterArm.allowed, true);
  assert.equal(afterArm.reason_code, null);

  // 再次重启：arm 不会自动恢复。
  const restartedAgain = new TradingArmGate(SCOPE);
  assert.equal(restartedAgain.isArmed, false);
  const afterRestart = restartedAgain.evaluate(report, 'increase_risk');
  assert.equal(afterRestart.allowed, false);
  assert.equal(afterRestart.reason_code, 'risk_trading_disarmed');
});

test('用例 6：未 arm 时减仓 / 撤单 / 保护维护 / 对账复核仍被允许', () => {
  const { driver, repository } = openScope();
  seedScenario(repository);
  const position = positionOf(repository);
  new ProtectionManager(repository, createSqlProtectionEvidence(driver)).ensure({
    scope: SCOPE,
    position,
    kind: 'stop_loss',
    trigger_price: '95',
    now: '2026-12-07T00:01:00Z',
    audit: { actor: 'strategy_a', request_id: 'test:trade-recovery:07' },
  });
  const report = recoverAfterRestart(driver, SCOPE);
  const gate = new TradingArmGate(SCOPE);
  assert.equal(gate.isArmed, false);

  for (const action of ['reduce_risk', 'cancel', 'protection_maintenance', 'reconcile']) {
    const decision = gate.evaluate(report, action);
    assert.equal(decision.allowed, true, `${action} 不得被 arm 闸门拦住`);
    assert.equal(decision.reason_code, null);
  }
});

test('三个原因码不得互相顶替', () => {
  // 1) 状态清楚但未 arm → risk_trading_disarmed。
  {
    const { driver, repository } = openScope();
    seedScenario(repository);
    const position = positionOf(repository);
    new ProtectionManager(repository, createSqlProtectionEvidence(driver)).ensure({
      scope: SCOPE,
      position,
      kind: 'stop_loss',
      trigger_price: '95',
      now: '2026-12-07T00:01:00Z',
      audit: { actor: 'strategy_a', request_id: 'test:trade-recovery:08' },
    });
    const report = recoverAfterRestart(driver, SCOPE);
    const decision = new TradingArmGate(SCOPE).evaluate(report, 'increase_risk');
    assert.equal(decision.reason_code, 'risk_trading_disarmed');
  }

  // 2) 覆盖不足 → protection_unconfirmed（即使已经 arm）。
  {
    const { driver, repository } = openScope();
    seedScenario(repository);
    const report = recoverAfterRestart(driver, SCOPE);
    assert.equal(report.new_risk_reason_code, 'protection_unconfirmed');
    const gate = new TradingArmGate(SCOPE);
    gate.arm();
    const decision = gate.evaluate(report, 'increase_risk');
    assert.equal(decision.allowed, false);
    assert.equal(decision.reason_code, 'protection_unconfirmed');
    assert.equal(Decimal.parse(decision.uncovered_quantity).toPlainString(), '3');
  }

  // 3) 不变量被破坏 → unknown_state_reconcile_required（即使已经 arm）。
  {
    const { driver, repository } = openScope();
    seedScenario(repository);
    driver.run("UPDATE positions SET quantity = '1.00000000' WHERE position_id = 'pos-ord-recovery'");
    const report = recoverAfterRestart(driver, SCOPE);
    const gate = new TradingArmGate(SCOPE);
    gate.arm();
    const decision = gate.evaluate(report, 'increase_risk');
    assert.equal(decision.allowed, false);
    assert.equal(decision.reason_code, 'unknown_state_reconcile_required');
    assert.equal(decision.manual_review_required, true);
  }
});

test('命名空间隔离：别的账户的库对账结果互不可见', () => {
  const { driver, repository } = openScope();
  seedScenario(repository);
  const other = makeScope('sandbox', 'acct_beta');
  const report = recoverAfterRestart(driver, other);
  assert.equal(report.positions.length, 0);
  assert.equal(report.orders.length, 0);
  assert.equal(report.ledger.fee_total, '0.00000000');
});
