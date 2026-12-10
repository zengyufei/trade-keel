import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { SqliteDriver, migrateUp } from '../dist/storage/index.js';
import { TradeSession } from '../dist/main/trade-session.js';
import { parseRiskAnchor } from '../dist/trade/account-risk.js';
import { resolveRiskAnchors, verifyAccountRiskObservation } from '../dist/trade/account-risk-input.js';
import { releaseAccountHalt } from '../dist/trade/account-risk-state.js';

test('快照规范化历史锁值、多锁与损坏值，且不回显损坏内容', () => {
  const directory = mkdtempSync(join(tmpdir(), 'tk-risk-'));
  const databaseFilePath = join(directory, 'test.sqlite3');
  const db = new SqliteDriver({ filePath: databaseFilePath });
  db.open();
  let session;
  try {
    migrateUp(db);
    db.run(`INSERT INTO risk_state (mode, account_id, base_equity, ratio, total_equity, realized_pnl,
      net_deposit, day_reserved, swing_reserved, day_anchor, week_anchor, high_water, halt_flags, updated_at)
      VALUES ('sandbox', 'acct_risk', '1000', '0.8', '1000', '0', '0', '0', '0', '1000', '1000', '1000', '', '2026-12-06T15:00:00Z')`);
    session = new TradeSession({ mode: 'sandbox', accountId: 'acct_risk', databaseFilePath });
    for (const raw of ['', '0', '[]']) {
      db.run('UPDATE risk_state SET halt_flags = ?', [raw]);
      const result = session.snapshot();
      assert.equal(result.halted, false);
      assert.equal(result.halt_flags, 'none');
    }
    db.run('UPDATE risk_state SET halt_flags = ?', ['weekly_stop,daily_stop']);
    assert.equal(session.snapshot().halt_flags, 'daily_stop,weekly_stop');
    db.run('UPDATE risk_state SET halt_flags = ?', ['bad_fixture']);
    const invalid = session.snapshot();
    assert.equal(invalid.halted, true);
    assert.equal(invalid.consistency_ok, false);
    assert.match(invalid.consistency_issues.join(' '), /halt_flags/);
    assert.doesNotMatch(JSON.stringify(invalid), /bad_fixture/);
  } finally {
    session?.close();
    db.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test('E 与 T 区分；单笔默认、硬上限与账户总限额均精确比较', async () => {
  const { calculateAccountRiskBase, evaluateAccountRisk } = await import('../dist/trade/account-risk.js');
  const equity = { day_budget: '600', swing_budget: '400', equity_ex_unrealized: '1200' };
  assert.equal(calculateAccountRiskBase(equity), '1000.00000000');
  assert.equal(calculateAccountRiskBase({ ...equity, equity_ex_unrealized: '800' }), '800.00000000');
  assert.equal(calculateAccountRiskBase({ ...equity, equity_ex_unrealized: '-100' }), '0.00000000');
  const request = { action: 'increase_risk', halt_flags: 'none', risk_base: '1000',
    position_risk: ['3'], pending_entry_risk: ['7'], planned_risk: '5' };
  assert.equal(evaluateAccountRisk(request).allowed, true);
  assert.equal(evaluateAccountRisk({ ...request, planned_risk: '5.00000001' }).reason_code, 'risk_trade_limit');
  assert.equal(evaluateAccountRisk({ ...request, pending_entry_risk: ['7.00000001'] }).reason_code, 'risk_total_limit');
  const hard = { ...request, pending_entry_risk: ['2'], single_trade_risk_rate: '0.01', planned_risk: '10' };
  assert.equal(evaluateAccountRisk(hard).allowed, true);
  assert.equal(evaluateAccountRisk({ ...hard, planned_risk: '10.00000001' }).reason_code, 'risk_trade_limit');
  assert.equal(evaluateAccountRisk({ ...request, position_risk: [null] }).reason_code, 'risk_unknown_position');
  assert.equal(evaluateAccountRisk({ ...request, halt_flags: 'junk' }).reason_code, 'unknown_state_reconcile_required');
  assert.equal(evaluateAccountRisk({ ...request, halt_flags: 'daily_stop' }).reason_code, 'risk_daily_stop');
  for (const action of ['reduce_risk', 'close', 'cancel', 'protection_maintenance', 'reconcile']) {
    assert.equal(evaluateAccountRisk({ action, halt_flags: 'daily_stop' }).allowed, true);
  }
});

test('上海日周边界与百分比/R 先到先锁；跨日不解锁且逐锁复核', async () => {
  const { shanghaiRiskPeriods, assessAccountHalt, normalizeHaltFlags } =
    await import('../dist/trade/account-risk.js');
  const sunday = '2026-12-06T15:59:59.999Z';
  const monday = '2026-12-06T16:00:00.000Z';
  assert.deepEqual(shanghaiRiskPeriods(sunday), { day: '2026-12-06', week: '2026-11-30' });
  assert.deepEqual(shanghaiRiskPeriods(monday), { day: '2026-12-07', week: '2026-12-07' });
  const input = { at: sunday, halt_flags: null, locked_r: '5', high_water: '1000', adjusted_equity: '951',
    day: { period: '2026-12-06', opening_e: '1000', net_pnl: '-14.99999999' },
    week: { period: '2026-11-30', opening_e: '1000', net_pnl: '-29.99999999' } };
  assert.equal(assessAccountHalt(input).halt_flags, 'none');
  const daily = assessAccountHalt({ ...input, day: { ...input.day, net_pnl: '-15' } });
  assert.equal(daily.halt_flags, 'daily_stop');
  assert.equal(assessAccountHalt({ ...input, locked_r: '2',
    day: { ...input.day, net_pnl: '-6' }, week: { ...input.week, net_pnl: '-6' } }).halt_flags, 'daily_stop');
  const weekly = assessAccountHalt({ ...input, week: { ...input.week, net_pnl: '-30' } });
  assert.equal(weekly.halt_flags, 'weekly_stop');
  const all = assessAccountHalt({ ...input, locked_r: '2', adjusted_equity: '950',
    day: { ...input.day, net_pnl: '-15' }, week: { ...input.week, net_pnl: '-30' } });
  assert.equal(all.halt_flags, 'daily_stop,weekly_stop,drawdown_stop');
  assert.deepEqual(all.changes.map(change => change.reason_code), ['risk_daily_stop', 'risk_weekly_stop', 'risk_drawdown_stop']);
  const next = assessAccountHalt({ ...input, at: monday, halt_flags: all.halt_flags, adjusted_equity: '1000',
    day: { period: '2026-12-07', opening_e: '990', net_pnl: '0' },
    week: { period: '2026-12-07', opening_e: '990', net_pnl: '0' } });
  assert.equal(next.halt_flags, all.halt_flags);
  assert.deepEqual(next.changes, []);
  for (const legacy of [null, '', '0', '[]']) assert.equal(normalizeHaltFlags(legacy).halt_flags, 'none');
  for (const invalid of ['daily_stop,daily_stop', ' daily_stop', '["daily_stop"]', 'daily_stop,bad']) {
    assert.equal(normalizeHaltFlags(invalid).kind, 'invalid');
  }
});

const scope = { mode: 'sandbox', account_id: 'acct_risk' };
const monday = '2026-12-07T00:00:00+08:00';
const tuesday = '2026-12-08T00:00:00+08:00';
const anchor = (period_start, e = '671.00000000') => JSON.stringify({ period_start, e });

test('锚点按证据重建旧值；上海日界仅刷新日，周一刷新两项', () => {
  const observed = [];
  const boundary = (scope, at) => {
    observed.push(at);
    return { ...scope, at, unit: 'USDT', source: 'sandbox_history', reference: 'book-20261207',
      day_budget: '357', swing_budget: '314', equity_ex_unrealized: '1000' };
  };
  for (const legacy of [null, '', '671', '2026-12-07:671', anchor(monday, '0671.00000000')]) {
    assert.equal(parseRiskAnchor(legacy), null);
    const resolved = resolveRiskAnchors({ scope, at: monday, day_anchor: legacy, week_anchor: legacy, boundary });
    assert.equal(JSON.stringify(resolved.day.anchor), anchor(monday));
    assert.deepEqual(resolved.day, resolved.week);
  }
  observed.length = 0;
  const saved = anchor(monday);
  const next = resolveRiskAnchors({ scope, at: tuesday, day_anchor: saved, week_anchor: saved, boundary });
  assert.deepEqual(observed, [tuesday]);
  assert.equal(next.day.anchor.period_start, tuesday);
  assert.equal(next.week.changed, false);
  assert.equal(JSON.stringify(next.week.anchor), saved);
  const restarted = resolveRiskAnchors({ scope, at: tuesday, day_anchor: anchor(tuesday), week_anchor: saved,
    boundary: () => assert.fail('有效锚点不查询历史') });
  assert.equal(restarted.day.changed, false);
  const crossed = resolveRiskAnchors({ scope, at: '2026-12-14T00:00:00+08:00',
    day_anchor: anchor(tuesday), week_anchor: saved, boundary });
  assert.equal(crossed.day.changed, true);
  assert.equal(crossed.week.changed, true);
  assert.equal(resolveRiskAnchors({ scope, at: tuesday, day_anchor: saved, week_anchor: saved,
    boundary: (owner, at) => ({ ...boundary(owner, at), account_id: 'acct_other' }) }).day, null);
});

test('风险快照对齐账户、产品、持仓和时点；只扣未入账费用与资金费', () => {
  const at = '2026-12-07T00:00:01+08:00';
  const instId = 'BTC-USDT';
  const position = { instId, position_id: 'pos1', quantity: '1', ownership: 'strategy' };
  const product = { ...scope, instId, observed_at: monday, source: 'sandbox_book',
    mark: { price: '99', unit: 'USDT/base', reference: 'mark-1' },
    positions: [{ ...position, stop_price: '95', stop_reference: 'stop-1', calculation_reference: 'calc-1', stop_risk: '4' }],
    pnl: { unit: 'USDT', reference: 'pnl-1', fee_basis: 'unbooked_only', gross: '-2', unbooked_fee: '0.25', unbooked_funding: '-0.75' } };
  const read = (...products) => verifyAccountRiskObservation({ scope, at, instId, positions: [position], max_age_ms: 1000,
    snapshot: { ...scope, evaluated_at: at, products, stop_risk_unit: 'USDT' } });
  assert.deepEqual(read(product).position_risk, ['4.00000000']);
  assert.equal(read(product).net_pnl.toString(), '-3.00000000');
  for (const invalid of [
    { ...product, account_id: 'acct_other' }, { ...product, instId: 'ETH-USDT' },
    { ...product, observed_at: '2026-12-06T23:59:59.999+08:00' },
    { ...product, source: '' }, { ...product, mark: undefined }, { ...product, positions: [] },
    { ...product, pnl: { ...product.pnl, fee_basis: 'includes_posted' } },
  ]) assert.equal(read(invalid), null);
  assert.equal(read(), null);
  assert.equal(read(product, product), null);
});

test('混合策略/手动/外部持仓全部计入风险，归属冲突或止损未知时不可核对', () => {
  const at = '2026-12-07T00:00:01+08:00';
  const instId = 'BTC-USDT';
  const positions = [
    { instId, position_id: 'strategy-1', quantity: '1', ownership: 'strategy' },
    { instId, position_id: 'manual-1', quantity: '2', ownership: 'strategy' },
    { instId, position_id: 'external-1', quantity: '3', ownership: 'external' },
  ];
  const product = { ...scope, instId, observed_at: monday, source: 'account_snapshot',
    mark: { price: '100', unit: 'USDT/base', reference: 'mark-ref' },
    positions: positions.map((position, index) => ({ ...position, stop_price: '95',
      stop_reference: `stop-${index}`, calculation_reference: `calc-${index}`, stop_risk: String(index + 1) })),
    pnl: { unit: 'USDT', reference: 'pnl-ref', fee_basis: 'unbooked_only', gross: '0',
      unbooked_fee: '0', unbooked_funding: '0' } };
  const verify = observed => verifyAccountRiskObservation({ scope, at, instId, positions, max_age_ms: 1000,
    snapshot: { ...scope, evaluated_at: at, products: [observed], stop_risk_unit: 'USDT' } });
  const accepted = verify(product);
  assert.deepEqual(accepted.position_risk, ['1.00000000', '2.00000000', '3.00000000']);
  assert.equal(accepted.position_risk.reduce((total, value) => total + Number(value), 0), 6);
  assert.equal(verify({ ...product, positions: product.positions.filter(row => row.position_id !== 'external-1') }), null);
  assert.equal(verify({ ...product, positions: product.positions.map(row => row.position_id === 'external-1'
    ? { ...row, ownership: 'strategy' } : row) }), null);
  assert.equal(verify({ ...product, positions: product.positions.map(row => row.position_id === 'external-1'
    ? { ...row, stop_price: '', stop_risk: '' } : row) }), null);
});

test('逐锁解除核实证据与主体；审计失败回滚，旧请求不能再次解除', () => {
  const directory = mkdtempSync(join(tmpdir(), 'tk-release-'));
  const db = new SqliteDriver({ filePath: join(directory, 'release.sqlite3') });
  db.open();
  try {
    migrateUp(db);
    db.run(`INSERT INTO risk_state VALUES (?, ?, '1000','0.329','1000','0','0','0','0',?,?,'1000',?,?)`,
      [scope.mode, scope.account_id, anchor(monday), anchor(monday), 'daily_stop,weekly_stop,drawdown_stop', monday]);
    const occurred_at = '2026-12-07T00:00:02+08:00';
    const request = { ...scope, occurred_at, request_id: 'release-1', actor: 'operator', flag: 'daily_stop', evidence_id: 'ref-1' };
    const evidence = { max_age_ms: 2000, verify: asked => ({
      flag: asked.flag,
      sync: { ...scope, status: 'healthy', observed_at: occurred_at, reference: 'sim-sync' },
      approval: { ...scope, kind: asked.flag === 'daily_stop' ? 'user_rearm' : 'manual_approval',
        actor: asked.actor, request_id: asked.request_id, occurred_at, reference: 'operator-confirmed' },
    }) };
    const flags = () => db.get('SELECT halt_flags FROM risk_state').halt_flags;
    const audits = () => db.all("SELECT * FROM audit_events WHERE action = 'config.change'");
    db.run("UPDATE risk_state SET day_anchor = '671'");
    assert.equal(releaseAccountHalt(db, request, evidence), false);
    db.run('UPDATE risk_state SET day_anchor = ?', [anchor(monday)]);
    assert.equal(releaseAccountHalt(db, request, { ...evidence, verify: () => null }), false);
    assert.equal(releaseAccountHalt(db, request, { ...evidence, verify: asked => ({
      ...evidence.verify(asked), approval: { ...evidence.verify(asked).approval, actor: 'other' },
    }) }), false);
    db.exec("CREATE TRIGGER reject_config BEFORE INSERT ON audit_events BEGIN SELECT RAISE(ABORT, 'test rollback'); END");
    assert.throws(() => releaseAccountHalt(db, request, evidence));
    assert.equal(flags(), 'daily_stop,weekly_stop,drawdown_stop');
    assert.equal(audits().length, 0);
    db.exec('DROP TRIGGER reject_config');
    assert.equal(releaseAccountHalt(db, request, evidence), true);
    assert.equal(flags(), 'weekly_stop,drawdown_stop');
    assert.equal(releaseAccountHalt(db, request, evidence), false);
    assert.equal(audits().length, 1);
    assert.equal(JSON.parse(audits()[0].payload).approval.actor, 'operator');
    assert.equal(releaseAccountHalt(db, { ...request, flag: 'weekly_stop', request_id: 'release-2' }, evidence), true);
    assert.equal(flags(), 'drawdown_stop');
    assert.equal(releaseAccountHalt(db, { ...request, flag: 'drawdown_stop', request_id: 'release-3' }, evidence), true);
    assert.equal(flags(), 'none');
    db.run("UPDATE risk_state SET halt_flags = 'daily_stop'");
    assert.equal(releaseAccountHalt(db, request, evidence), false);
    assert.equal(flags(), 'daily_stop');
    assert.equal(audits().length, 3);
  } finally {
    db.close();
    rmSync(directory, { recursive: true, force: true });
  }
});
