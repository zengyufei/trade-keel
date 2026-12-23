import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { migrateUp, SqliteDriver } from '../dist/storage/index.js';
import { AutoOpenOwnerStore, buildBuyLimitPrice, CapitalBudgetBook, Decimal, InstrumentAuthorization, makeScope, OrderIntentManager, OrderIntentStore, planEntry, replayStrategyAV01, SandboxExecutor, StrategyAEntry, toRiskStateRow, TradeRepository } from '../dist/trade/index.js';
import { buildDeterministicTradingAccount, buildFixedSmokeCandles } from './replay-helpers.mjs';

const SCOPE = makeScope('sandbox', 'acct_entry');
const OTHER = makeScope('sandbox', 'acct_other');
const CLOSE = '2026-12-08T00:00:00.125Z';
const at = (offsetMs) => new Date(Date.parse(CLOSE) + offsetMs).toISOString();
const SUFFIX = '01HQZX9K7F3M2N8P4Q6R1S0T5V';
const OTHER_SUFFIX = '01HQZX9K7F3M2N8P4Q6R1S0T6V';
const OPEN_GATE = Object.freeze({
  enabled: true, blocked: false, reason: 'open', domain_code: null, unlock_at_beijing: null,
  clock: { status: 'trusted', source: 'synthetic_fixture', observed_at: CLOSE, offset_ms: '0' },
});
const OPTIONS = {
  time_gate: () => OPEN_GATE,
  initial_risk_state: { day_anchor: '671', week_anchor: '671', high_water: '1000', halt_flags: '[]' },
  risk_evidence: {
    max_age_ms: 1000,
    lockedRisk: () => '3.355',
    boundary: (scope, at) => ({ ...scope, at, unit: 'USDT', source: 'sandbox_history', reference: 'fixture-capital',
      day_budget: '357', swing_budget: '314', equity_ex_unrealized: '1000' }),
    snapshot: ({ mode, account_id, at, instId }) => ({ mode, account_id, evaluated_at: at, stop_risk_unit: 'USDT',
      products: [{ mode, account_id, instId, observed_at: at, source: 'sandbox_book',
        mark: { price: '100', unit: 'USDT/base', reference: 'sandbox_mark' }, positions: [],
        pnl: { unit: 'USDT', reference: 'sandbox_pnl', fee_basis: 'unbooked_only', gross: '0',
          unbooked_fee: '0', unbooked_funding: '0' } }] }),
  },
};
const RESERVED_CAPITAL = '300.59940000';
const RESERVED_RISK = '2.39790000';

function fixture(context) {
  const directory = mkdtempSync(join(tmpdir(), 'trade-keel-entry-'));
  const filePath = join(directory, 'entry.sqlite3');
  const connections = [];
  context.after(() => {
    for (const db of connections) db.close();
    rmSync(directory, { recursive: true, force: true });
  });
  function open() {
    const db = new SqliteDriver({ filePath, busyTimeoutMs: 0 });
    db.open();
    connections.push(db);
    return db;
  }
  const db = open();
  migrateUp(db);
  new TradeRepository(db, SCOPE).upsertTradingAccount(SCOPE, buildDeterministicTradingAccount(SCOPE));
  return { db, open };
}

function sizingFor({ product, close, stop, subBudget = '357' }) {
  const result = planEntry({
    product, side: 'long', plan_price: buildBuyLimitPrice(Decimal.parse(close), Decimal.parse('0.01')).toString(),
    stop_price: stop, tick_size: '0.01', lot_size: '0.001', min_qty: '0.001', taker_fee_rate: '0.0005',
    equity: '671', total_risk_remaining: '10', sub_budget_remaining: subBudget, available_balance: '1000',
    user_limits: { max_quantity: '3' }, leverage: 1,
    ...(product === 'perp' ? { contract_value: '1', max_holding_hours: 24,
      funding: { rate_latest_settled: '0.0001', rate_estimated: '0.0001', interval_hours: 8 } } : {}),
  });
  assert.equal(result.ok, true);
  return result;
}

function candidate({ base = 'BTC', product = 'spot', now = at(29999) } = {}) {
  const instId = `${base}-USDT${product === 'perp' ? '-SWAP' : ''}`;
  return {
    setup: 'v0.1', state: 'triggered', setup_id: `pullback-${instId}`, base_ccy: base, product, inst_id: instId,
    direction: 'long', setup_enabled: true, product_authorized: true,
    entry: {
      instrument: {
        instId, base_ccy: base, quote_ccy: 'USDT', tick_size: '0.01', lot_size: '0.001', min_qty: '0.001',
        maker_fee_rate: '0.0002', taker_fee_rate: '0.0005',
      },
      close_price: '100', quote: { price: '100', observed_at: now },
      sizing: sizingFor({ product, close: '100', stop: '99.50' }), bucket: 'day',
    },
  };
}

function batch({ base = 'BTC', now = at(29999), close = CLOSE, candidates = [candidate({ base, now })],
  suffix = SUFFIX, request = 'req-entry' } = {}) {
  return {
    base_ccy: base, now, trigger_close_at: close, candidates, intent_suffix: suffix, request_id: request,
    snapshot: { scope: SCOPE, base_ccy: base, voided_v01_setup_id: null, voided_v01_setup_ids: [] },
    v02_had_confirmed_breakout: false,
  };
}

function counts(db, scope = SCOPE) {
  return Object.fromEntries(['order_intents', 'orders', 'fills', 'ledger_entries', 'audit_events', 'risk_state']
    .map(table => [table, db.get(`SELECT COUNT(*) AS count FROM ${table} WHERE mode = ? AND account_id = ?`,
      [scope.mode, scope.account_id]).count]));
}

function createEntry(db, calls, onSubmit = (_input, execute) => execute()) {
  return new StrategyAEntry(db, SCOPE, {
    ...OPTIONS,
    submit_local(input, execute) {
      calls.push(input);
      return onSubmit(input, execute);
    },
  });
}

test('#35 候选授权提示不能替代同一账户的持久化产品授权', context => {
  const { db } = fixture(context);
  const otherMode = makeScope('demo', SCOPE.account_id);
  for (const scope of [OTHER, otherMode, SCOPE]) {
    const repository = new TradeRepository(db, scope);
    repository.upsertTradingAccount(scope, buildDeterministicTradingAccount(scope));
    new InstrumentAuthorization(repository, scope).change({ base_ccy: 'SOL', product: scope === SCOPE ? 'spot' : 'perp' },
      true, 'user', 'req-grant', at(0));
  }
  const calls = [];
  const service = createEntry(db, calls);
  const input = batch({ base: 'SOL', candidates: [candidate({ base: 'SOL', product: 'perp' })] });
  const result = service.enter(input);
  assert.equal(result.intent.state, 'risk_rejected');
  assert.equal(result.intent.reason_code, 'product_unauthorized');
  assert.equal(result.intent.occupied_risk, '0.00000000');
  assert.equal(result.order, null);
  assert.equal(calls.length, 0);
  assert.equal(counts(db).risk_state, 0);
  assert.deepEqual(service.enter(input), result);
  const repository = new TradeRepository(db, SCOPE);
  const events = repository.listAuditEvents(SCOPE, { request_id: input.request_id, intent_id: result.intent.client_intent_id });
  assert.deepEqual(events.map(event => event.action), ['risk.reject', 'risk.reject']);
  const [authorization, receipt] = events;
  assert.equal(authorization.actor, 'strategy_a');
  assert.equal(authorization.mode, SCOPE.mode);
  assert.equal(authorization.account_id, SCOPE.account_id);
  assert.equal(authorization.occurred_at, input.now);
  assert.equal(authorization.request_id, input.request_id);
  assert.equal(authorization.entity_id, result.intent.client_intent_id);
  assert.equal(authorization.reason_code, 'product_unauthorized');
  assert.equal(authorization.before_state, null);
  assert.equal(authorization.after_state, null);
  assert.equal(JSON.parse(authorization.payload).base_ccy, 'SOL');
  assert.equal(JSON.parse(authorization.payload).product, 'perp');
  assert.equal(JSON.parse(receipt.after_state).client_intent_id, result.intent.client_intent_id);
});

test('AC1/AC4 29.999 秒提交一次，保留实际确认及同作用域全成证据', context => {
  const { db } = fixture(context);
  const calls = [];
  const result = createEntry(db, calls).enter(batch());
  assert.equal(result.kind, 'intent');
  assert.equal(result.intent.state, 'filled');
  assert.deepEqual(result.intent.history.map(entry => entry.state), ['awaiting_submit', 'submitted', 'filled']);
  assert.deepEqual(result.intent.submit_ack, { order_state: 'filled', filled_quantity: '3.00000000', exchange_order_id: null });
  assert.equal(result.confirmed, true);
  assert.equal(result.needs_reconcile, false);
  assert.equal(result.recorded_quantity, '3.00000000');
  assert.equal(calls.length, 1);
  assert.equal(result.order.intent_id, result.intent.client_intent_id);
  assert.equal(result.order.state, 'filled');
  assert.equal(result.order.quantity, result.order.filled_quantity);
  assert.equal(result.order.filled_quantity, result.recorded_quantity);
  assert.equal(result.order.price, '100.10000000');
  assert.equal(result.fills.length, 1);
  assert.equal(result.fills[0].client_order_id, result.order.client_order_id);
  assert.equal(result.fills[0].quantity, result.order.quantity);
  for (const row of [result.intent, result.order, ...result.fills]) {
    assert.equal(row.mode, SCOPE.mode);
    assert.equal(row.account_id, SCOPE.account_id);
  }
  assert.deepEqual(counts(db), { order_intents: 1, orders: 1, fills: 1, ledger_entries: 1, audit_events: 3, risk_state: 1 });
  assert.ok(Object.values(counts(db, OTHER)).every(count => count === 0));
});

for (const offset of [30000, 30001]) {
  test(`AC1 ${(offset / 1000).toFixed(3)} 秒落 intent_expired，撮合及三类业务新增为零`, context => {
    const { db } = fixture(context);
    const calls = [];
    const result = createEntry(db, calls).enter(batch({ now: at(offset) }));
    assert.equal(result.kind, 'intent');
    assert.equal(result.intent.state, 'expired');
    assert.equal(result.intent.reason_code, 'intent_expired');
    assert.equal(result.intent.deadline_at, at(30000));
    assert.equal(result.intent.occupied_risk, '0.00000000');
    assert.equal(result.order, null);
    assert.deepEqual(result.fills, []);
    assert.equal(calls.length, 0);
    assert.deepEqual(counts(db), { order_intents: 1, orders: 0, fills: 0, ledger_entries: 0, audit_events: 1, risk_state: 0 });
  });
}

test('AC2 现货优先，重放及换请求标识提交永续败选均返回持久化结果', context => {
  const { db, open } = fixture(context);
  const calls = [];
  const service = createEntry(db, calls);
  const input = batch({ candidates: [candidate({ product: 'perp' }), candidate()] });
  const first = service.enter(input);
  assert.equal(first.order.instId, 'BTC-USDT');
  const audit = JSON.parse(db.get('SELECT payload FROM audit_events WHERE entity_id = ?', [first.intent.client_intent_id]).payload);
  const perp = audit.outcomes.find(outcome => outcome.product === 'perp');
  assert.equal(perp.may_open_entry, false);
  assert.equal(perp.reason, 'spot_preferred_same_tier');
  assert.equal(perp.retry_other_product_allowed, false);
  assert.deepEqual(service.enter(input), first);
  db.close();
  const reopened = open();
  const afterRestart = createEntry(reopened, calls);
  assert.deepEqual(afterRestart.enter(batch({
    candidates: [candidate({ product: 'perp' })], request: 'req-switch', suffix: OTHER_SUFFIX, now: at(30001),
  })), first);
  assert.equal(calls.length, 1);
  assert.deepEqual(counts(reopened), { order_intents: 1, orders: 1, fills: 1, ledger_entries: 1, audit_events: 3, risk_state: 1 });
});

test('AC2 胜出产品被拒且已释放额度，败选仍不能换请求标识补单', context => {
  const { db, open } = fixture(context);
  const calls = [];
  const service = createEntry(db, calls, () => ({ status: 'rejected', reason_code: 'exchange_rejected' }));
  const rejected = service.enter(batch({ candidates: [candidate(), candidate({ product: 'perp' })] }));
  assert.equal(rejected.intent.state, 'canceled');
  assert.equal(rejected.intent.reason_code, 'exchange_rejected');
  assert.equal(new TradeRepository(db, SCOPE).getRiskState(SCOPE).day_reserved, '0.00000000');
  assert.equal(counts(db).orders, 0);
  db.close();
  const restored = createEntry(open(), calls);
  assert.deepEqual(restored.enter(batch({
    candidates: [candidate({ product: 'perp' })], request: 'req-retry-with-perp', suffix: OTHER_SUFFIX,
  })), rejected);
  assert.equal(calls.length, 1);
});

for (const { base, expected } of [{ base: 'BTC', expected: 'display_only' }, { base: 'ETH', expected: 'intent' }]) {
  test(`AC3 两连接竞争 ${base === 'BTC' ? '同币不同收盘' : '不同币共用账户额度'}`, context => {
    const { db, open } = fixture(context);
    const contender = open();
    const calls = [];
    const competingCalls = [];
    const competingService = createEntry(contender, competingCalls);
    const secondInput = batch({ base, close: at(1000), now: at(30000), suffix: OTHER_SUFFIX, request: 'req-contender' });
    const contenders = [];
    let lockChecked = false;
    const port = {
      all: db.all.bind(db),
      get: db.get.bind(db),
      assertSafeAuditIdentifier: db.assertSafeAuditIdentifier.bind(db),
      sanitizeAuditJson: db.sanitizeAuditJson.bind(db),
      run(sql, params) {
        const result = db.run(sql, params);
        if (!lockChecked && sql.includes('INSERT INTO risk_state')) {
          lockChecked = true;
          assert.equal(counts(contender).risk_state, 0);
          assert.equal(counts(contender).order_intents, 0);
          assert.throws(() => competingService.enter(secondInput), error =>
            ['storage_busy', 'storage_sql_error'].includes(error.code) && /locked|busy/i.test(error.detail.reason));
        }
        return result;
      },
      writeTransaction: db.writeTransaction.bind(db),
    };
    const first = createEntry(port, calls, (input, execute) => {
      assert.equal(db.inTransaction, false);
      const observed = contender.get('SELECT state, payload FROM order_intents WHERE client_intent_id = ?', [input.intent_id]);
      assert.equal(observed.state, 'submitted');
      assert.equal(JSON.parse(observed.payload).reserved_risk, RESERVED_RISK);
      assert.equal(new TradeRepository(contender, SCOPE).getRiskState(SCOPE).day_reserved, RESERVED_CAPITAL);
      assert.equal(counts(contender).orders, 0);
      contenders.push(competingService.enter(secondInput));
      return execute();
    }).enter(batch());
    assert.equal(lockChecked, true);
    assert.equal(first.intent.state, 'filled');
    assert.equal(contenders.length, 1);
    const [loss] = contenders;
    assert.equal(loss.kind, expected);
    if (expected === 'intent') {
      assert.equal(loss.intent.state, 'risk_rejected');
      assert.equal(loss.intent.reason_code, 'risk_budget_exhausted');
      assert.equal(loss.intent.occupied_risk, '0.00000000');
    } else {
      assert.equal(loss.reason, 'occupied_by_intent');
    }
    assert.equal(calls.length, 1);
    assert.equal(competingCalls.length, 0);
    assert.equal(counts(db).orders, 1);
    assert.equal(counts(db).fills, 1);
    assert.equal(counts(db).ledger_entries, 1);
  });
}

test('AC3 在提交写事务末尾注入 SQL 失败，从另一连接读回占用、额度及决策全部回滚', context => {
  const { db, open } = fixture(context);
  const observer = open();
  const calls = [];
  const service = createEntry(db, calls);
  db.exec(`CREATE TEMP TRIGGER reject_entry_receipt BEFORE INSERT ON audit_events
    WHEN EXISTS (SELECT 1 FROM order_intents WHERE state = 'submitted')
      AND EXISTS (SELECT 1 FROM risk_state WHERE day_reserved = '${RESERVED_CAPITAL}')
    BEGIN SELECT RAISE(ABORT, 'entry rollback fixture'); END`);
  assert.throws(() => service.enter(batch()), { code: 'storage_sql_error' });
  assert.equal(calls.length, 0);
  assert.ok(Object.values(counts(observer)).every(count => count === 0));
  db.exec('DROP TRIGGER reject_entry_receipt');
  assert.equal(service.enter(batch()).intent.state, 'filled');
  assert.equal(calls.length, 1);
});

test('演示 复用合成 K 线回放的已触发信号，由接线完成本地成交', context => {
  const { db } = fixture(context);
  const sample = candidate();
  const replay = replayStrategyAV01({
    sample_id: 'issue-165-trigger', scope: SCOPE, instrument: sample.entry.instrument,
    candles: buildFixedSmokeCandles(), quotes: [], direction: 'long', database: db,
    sizing: { product: 'spot', taker_fee_rate: '0.0005', equity: '1000', total_risk_remaining: '15',
      sub_budget_remaining: '15', available_balance: '1000', leverage: 1 },
  });
  assert.ok(replay.signal);
  assert.equal(replay.signal.trigger_close_time, '2026-01-10T08:35:00Z');
  assert.ok(Object.values(counts(db)).every(count => count === 0));
  const { trigger_close_time: close, close: price, stop_price: stop, t0 } = replay.signal;
  const now = new Date(Date.parse(close) + 29999).toISOString();
  const result = new StrategyAEntry(db, SCOPE, OPTIONS).enter(batch({ close, now, candidates: [{
    ...sample, setup_id: t0, entry: {
      ...sample.entry, close_price: price, quote: { price: '100.05', observed_at: now },
      sizing: sizingFor({ product: 'spot', close: price, stop }),
    },
  }] }));
  assert.equal(result.intent.trigger_close_at, '2026-01-10T08:35:00.000Z');
  assert.equal(result.intent.state, 'filled');
  assert.equal(result.confirmed, true);
  assert.equal(result.fills[0].price, '100.05000000');
  assert.equal(counts(db).orders, 1);
});

test('AC4 撮合落库后丢失确认，重启查单查成交，重复回报不增加业务行', context => {
  const { db, open } = fixture(context);
  const calls = [];
  const service = createEntry(db, calls, (_input, execute) => {
    assert.equal(execute().order_state, 'filled');
    return { status: 'timeout', detail: 'synthetic lost acknowledgement' };
  });
  const before = service.enter(batch());
  assert.equal(before.intent.state, 'unknown');
  assert.equal(before.intent.occupancy_retained, true);
  assert.equal(before.intent.occupied_risk, RESERVED_RISK);
  assert.equal(before.intent.submit_ack, undefined);
  assert.equal(before.needs_reconcile, true);
  assert.equal(before.confirmed, false);
  const beforeCounts = counts(db);
  db.close();
  const reopened = open();
  const restored = createEntry(reopened, calls);
  assert.deepEqual(restored.enter(batch()), before);
  const id = before.intent.client_intent_id;
  const reconciled = restored.reconcile(id, at(30001));
  assert.equal(reconciled.kind, 'reconciled');
  assert.equal(reconciled.resubmitted, false);
  assert.equal(reconciled.intent.state, 'reconciled_filled');
  assert.equal(reconciled.intent.occupied_risk, '0.00000000');
  assert.equal(reconciled.intent.exposure_handover, true);
  const confirmed = restored.resume(id);
  assert.equal(confirmed.confirmed, true);
  assert.equal(confirmed.needs_reconcile, false);
  assert.equal(confirmed.order.filled_quantity, confirmed.recorded_quantity);
  assert.equal(confirmed.fills[0].quantity, confirmed.recorded_quantity);
  const report = {
    client_intent_id: id, report_id: 'report-late', request_id: 'req-late',
    order_state: 'filled', filled_quantity: '3.00000000', occurred_at: at(30002),
  };
  assert.equal(restored.applyReport(report).kind, 'applied');
  assert.equal(restored.applyReport(report).kind, 'duplicate_report');
  assert.equal(restored.resume(id).intent.applied_report_count, 1);
  assert.deepEqual(counts(reopened), beforeCounts);
  assert.equal(calls.length, 1);
  assert.equal(new TradeRepository(reopened, SCOPE).getRiskState(SCOPE).day_reserved, RESERVED_CAPITAL);
});

test('风险输入缺失或过期时拒单，不调用撮合；同周期锚点可经重启复用', context => {
  const { db, open } = fixture(context);
  let submits = 0;
  const first = new StrategyAEntry(db, SCOPE, { ...OPTIONS,
    risk_evidence: { ...OPTIONS.risk_evidence, snapshot: () => null },
    submit_local: () => { submits++; },
  }).enter(batch());
  assert.equal(first.intent.reason_code, 'risk_unknown_position');
  const saved = new TradeRepository(db, SCOPE).getRiskState(SCOPE);
  assert.equal(JSON.parse(saved.day_anchor).e, '671.00000000');
  db.close();
  const reopened = open();
  const after = new StrategyAEntry(reopened, SCOPE, { ...OPTIONS,
    risk_evidence: { ...OPTIONS.risk_evidence, boundary: () => assert.fail('重启不得改写同周期锚点'),
      snapshot(input) {
        const snapshot = OPTIONS.risk_evidence.snapshot(input);
        return { ...snapshot, products: snapshot.products.map(product => ({ ...product, observed_at: at(0) })) };
      },
    },
    submit_local: () => { submits++; },
  }).enter(batch({ close: at(1000), now: at(30000), suffix: OTHER_SUFFIX, request: 'stale-observation' }));
  assert.equal(after.intent.reason_code, 'risk_unknown_position');
  assert.equal(submits, 0);
  assert.equal(counts(reopened).orders, 0);
  assert.deepEqual(new TradeRepository(reopened, SCOPE).getRiskState(SCOPE), saved);
});

test('账户外部持仓进入真实策略风险快照；止损未知时拒单且不减仓', context => {
  const { db } = fixture(context);
  const repository = new TradeRepository(db, SCOPE);
  repository.upsertPosition(SCOPE, { ...SCOPE, position_id: 'external-risk-position', instId: 'ETH-USDT',
    base_ccy: 'ETH', quote_ccy: 'USDT', ownership: 'external', direction: 'long', state: 'external',
    quantity: '2.00000000', average_entry_price: '100.00000000', realized_pnl: '0.00000000',
    margin: '20.00000000', leverage: '10.00000000', opened_at: at(0), updated_at: at(0) });
  let observed;
  let submits = 0;
  const result = new StrategyAEntry(db, SCOPE, { ...OPTIONS,
    risk_evidence: { ...OPTIONS.risk_evidence, snapshot(input) {
      observed = input.positions;
      return null;
    } },
    submit_local: () => { submits += 1; },
  }).enter(batch());
  assert.equal(result.intent.reason_code, 'risk_unknown_position');
  assert.deepEqual(observed.map(position => ({ position_id: position.position_id, ownership: position.ownership })),
    [{ position_id: 'external-risk-position', ownership: 'external' }]);
  assert.equal(submits, 0);
  assert.equal(repository.getPosition(SCOPE, 'external-risk-position').quantity, '2.00000000');
  assert.equal(db.get('SELECT COUNT(*) AS count FROM orders WHERE mode = ? AND account_id = ?',
    [SCOPE.mode, SCOPE.account_id]).count, 0);
});

test('错过边界后从同账户账本重建：不把盘中入金算进日周初 E', context => {
  const { db } = fixture(context);
  const repository = new TradeRepository(db, SCOPE);
  const checkpoint = '2026-12-06T10:00:00Z';
  repository.upsertRiskState(SCOPE, { ...SCOPE, base_equity: '1000', ratio: '0.329', total_equity: '1000',
    realized_pnl: '0', net_deposit: '0', day_reserved: '0', swing_reserved: '0', day_anchor: '2026-12-06:671',
    week_anchor: '', high_water: '1000', halt_flags: 'weekly_stop', updated_at: checkpoint });
  for (const [entry_id, amount, occurred_at] of [
    ['before-monday', '100', '2026-12-06T15:00:00Z'],
    ['after-monday', '200', '2026-12-06T16:30:00Z'],
    ['after-tuesday', '100', '2026-12-07T16:30:00Z'],
  ]) repository.appendLedgerEntry(SCOPE, { ...SCOPE, entry_id, amount, occurred_at, entry_type: 'deposit',
    currency: 'USDT', instId: null, reference_id: null, created_at: occurred_at });
  const result = new StrategyAEntry(db, SCOPE, { ...OPTIONS,
    risk_evidence: { ...OPTIONS.risk_evidence, boundary: () => assert.fail('已有可核对的本地账本') },
  }).enter(batch());
  assert.equal(result.intent.reason_code, 'risk_weekly_stop');
  const saved = repository.getRiskState(SCOPE);
  assert.deepEqual(JSON.parse(saved.day_anchor), { period_start: '2026-12-08T00:00:00+08:00', e: '872.30000000' });
  assert.deepEqual(JSON.parse(saved.week_anchor), { period_start: '2026-12-07T00:00:00+08:00', e: '738.10000000' });
  assert.equal(saved.halt_flags, 'weekly_stop');
  assert.equal(saved.total_equity, '1400.00000000');
});

function lossEntry(db, gross = '-9') {
  return new StrategyAEntry(db, SCOPE, { ...OPTIONS,
    risk_evidence: { ...OPTIONS.risk_evidence, snapshot(input) {
      const snapshot = OPTIONS.risk_evidence.snapshot(input);
      return { ...snapshot, products: snapshot.products.map(product => ({ ...product,
        pnl: { ...product.pnl, gross, unbooked_fee: '1', unbooked_funding: '-1' },
      })) };
    } },
    submit_local: () => assert.fail('停机不得调用撮合'),
  });
}

function riskAudits(db, request) {
  return db.all(`SELECT reason_code, payload FROM audit_events
    WHERE mode = ? AND account_id = ? AND request_id = ? AND action = 'config.change' AND entity_type = 'risk_state'`,
  [SCOPE.mode, SCOPE.account_id, request]);
}

test('AC3 未实现净亏损停机：open 入场单撤销与 config.change 一起提交或回滚', context => {
  const { db, open } = fixture(context);
  const observer = open();
  const repository = new TradeRepository(db, SCOPE);
  const pending = new SandboxExecutor(repository).execute({ scope: SCOPE, intent_id: 'existing-entry',
    client_order_id: 'pending-entry', instrument: candidate({ base: 'ETH' }).entry.instrument,
    request: { client_order_id: 'pending-entry', instId: 'ETH-USDT', side: 'buy', order_type: 'limit',
      limit_price: '10', quantity: '1', reference_price: '100', matched_at: at(0) },
  });
  assert.equal(pending.order.state, 'open');
  const input = batch();
  const service = lossEntry(db);
  const observedRepository = new TradeRepository(observer, SCOPE);
  const observe = () => observer.readTransaction(() => ({
    order: observedRepository.getOrder(SCOPE, 'pending-entry').state,
    flags: observedRepository.getRiskState(SCOPE)?.halt_flags,
    stopAudit: riskAudits(observer, input.request_id).find(row => row.reason_code === 'risk_daily_stop'),
  }));
  const before = observe();
  assert.deepEqual(before, { order: 'open', flags: undefined, stopAudit: undefined });
  db.exec(`CREATE TEMP TRIGGER reject_halt_after_cancel BEFORE INSERT ON audit_events
    WHEN NEW.action = 'risk.reject' AND NEW.entity_type = 'risk_state' AND NEW.reason_code = 'risk_daily_stop'
    BEGIN
      SELECT CASE WHEN NOT EXISTS (
        SELECT 1 FROM orders WHERE mode = NEW.mode AND account_id = NEW.account_id
          AND client_order_id = 'pending-entry' AND state = 'canceled'
      ) THEN RAISE(ABORT, 'halt did not cancel open entry') END;
      SELECT CASE WHEN NOT EXISTS (
        SELECT 1 FROM audit_events WHERE mode = NEW.mode AND account_id = NEW.account_id
          AND request_id = NEW.request_id AND action = 'config.change' AND entity_type = 'risk_state'
          AND reason_code = 'risk_daily_stop'
      ) THEN RAISE(ABORT, 'halt config.change missing') END;
      SELECT RAISE(ABORT, 'halt rollback fixture');
    END`);
  assert.throws(() => service.enter(input), error => {
    assert.equal(error.code, 'storage_sql_error');
    assert.match(error.detail.reason, /halt rollback fixture/);
    return true;
  });
  assert.deepEqual(observe(), before);
  assert.deepEqual(riskAudits(observer, input.request_id), []);

  db.exec('DROP TRIGGER reject_halt_after_cancel');
  const result = service.enter(input);
  assert.equal(result.intent.reason_code, 'risk_daily_stop');
  const committed = observe();
  assert.equal(committed.order, 'canceled');
  assert.equal(committed.flags, 'daily_stop');
  assert.equal(JSON.parse(committed.stopAudit.payload).threshold, '10.065');
  assert.equal(JSON.parse(committed.stopAudit.payload).observed, '11');
});

test('同一 request_id 首次建锚并触发日锁，跨批次重试只保留一次 config.change', context => {
  const { db, open } = fixture(context);
  const input = batch();
  const service = lossEntry(db);
  const first = service.enter(input);
  assert.equal(first.intent.reason_code, 'risk_daily_stop');
  const observer = open();
  const repository = new TradeRepository(observer, SCOPE);
  const saved = repository.getRiskState(SCOPE);
  const retry = batch({ close: at(1000), now: at(30000), suffix: OTHER_SUFFIX, request: input.request_id });
  const repeated = lossEntry(observer, '-20').enter(retry);
  const audits = riskAudits(observer, input.request_id);
  assert.deepEqual(audits.map(row => row.reason_code), ['risk_daily_stop']);
  assert.equal(repeated.intent.reason_code, 'risk_daily_stop');
  assert.deepEqual(repository.getRiskState(SCOPE), saved);
  assert.deepEqual(JSON.parse(audits[0].payload).anchors.map(anchor => anchor.period), ['day', 'week']);
  const persisted = counts(observer);
  assert.deepEqual(service.enter(input), first);
  assert.deepEqual(counts(observer), persisted);
});

test('只有 risk.reject 的请求重试仍可触发停机', context => {
  const { db } = fixture(context);
  const missing = new StrategyAEntry(db, SCOPE, { ...OPTIONS,
    risk_evidence: { ...OPTIONS.risk_evidence, snapshot: () => null },
    submit_local: () => assert.fail('缺少快照不得调用撮合'),
  });
  assert.equal(missing.enter(batch()).intent.reason_code, 'risk_unknown_position');
  const request = 'req-rejected-then-halted';
  const rejected = missing.enter(batch({ close: at(1000), now: at(30000), suffix: OTHER_SUFFIX, request }));
  assert.equal(rejected.intent.reason_code, 'risk_unknown_position');
  assert.deepEqual(riskAudits(db, request), []);
  assert.ok(db.get("SELECT 1 FROM audit_events WHERE action = 'risk.reject' AND entity_type = 'risk_state' AND request_id = ?", [request]));
  const retried = lossEntry(db).enter(batch({ close: at(2000), now: at(30001), suffix: '01HQZX9K7F3M2N8P4Q6R1S0T7V', request }));
  assert.equal(retried.intent.reason_code, 'risk_daily_stop');
  assert.deepEqual(riskAudits(db, request).map(row => row.reason_code), ['risk_daily_stop']);
});

// ================================================== #58 唯一自动开仓所有者闸门

test('#58 缺省 owner 解析为 strategy_a，A 入场行为不变', context => {
  const { db } = fixture(context);
  assert.equal(new AutoOpenOwnerStore(db, SCOPE).resolve(), 'strategy_a');
  const calls = [];
  const result = createEntry(db, calls).enter(batch());
  assert.equal(result.kind, 'intent');
  assert.equal(result.intent.state, 'filled');
  assert.equal(calls.length, 1);
});

function swingCandidate({ base = 'BTC', product = 'spot', now = at(29999) } = {}) {
  const baseCandidate = candidate({ base, product, now });
  return {
    ...baseCandidate, setup: 'v0.2', setup_id: `anchor-${baseCandidate.entry.instrument.instId}`,
    entry: {
      ...baseCandidate.entry, bucket: 'swing',
      sizing: sizingFor({ product, close: '100', stop: '99.50', subBudget: '314' }),
    },
  };
}

test('#58 A8 反向：B 侧 swing 占用后 A 看到同一减少余量并拒绝，只有一条 risk_state', context => {
  const { db } = fixture(context);
  // B 侧占用走同一 CapitalBudgetBook → toRiskStateRow 路径，落到唯一 risk_state 行。
  const book = new CapitalBudgetBook(SCOPE, { initial_capital: '1000', reserve_ratio: '0.329' });
  const snapshot = book.commitOccupancy(SCOPE, {
    bucket: 'swing', amount: '313.9', commitment_id: 'b-swing-commitment', source: 'order',
    reference_id: 'b-swing-commitment', actor: 'strategy_b', request_id: 'req-b-swing', occurred_at: at(0),
  });
  assert.equal(snapshot.occupancy.swing_remaining.toString(), '0.10000000');
  new TradeRepository(db, SCOPE).upsertRiskState(SCOPE, toRiskStateRow(SCOPE, snapshot, {
    day_anchor: '671', week_anchor: '671', high_water: '1000', halt_flags: 'none', updated_at: at(0),
  }));
  assert.equal(new AutoOpenOwnerStore(db, SCOPE).resolve(), 'strategy_a');
  const calls = [];
  const result = createEntry(db, calls).enter(batch({ candidates: [swingCandidate()] }));
  assert.equal(result.kind, 'intent');
  assert.equal(result.intent.state, 'risk_rejected');
  assert.equal(result.intent.reason_code, 'risk_budget_exhausted');
  assert.equal(result.order, null);
  assert.equal(calls.length, 0);
  // 唯一账本行，无第二账本表；B 的占用未被 A 清除或重写。
  assert.equal(db.get(`SELECT COUNT(*) AS count FROM risk_state WHERE mode = ? AND account_id = ?`,
    [SCOPE.mode, SCOPE.account_id]).count, 1);
  assert.equal(db.get(`SELECT COUNT(*) AS count FROM sqlite_master WHERE type = 'table' AND name LIKE '%budget%'`).count, 0);
  const riskState = new TradeRepository(db, SCOPE).getRiskState(SCOPE);
  assert.equal(riskState.day_reserved, '0.00000000');
  assert.equal(riskState.swing_reserved, '313.90000000');
});

test('#58 owner 非 A 时 A 入场只展示：零意图、零订单、零账本变更、回执 reason_code 为 null', context => {
  const { db } = fixture(context);
  new AutoOpenOwnerStore(db, SCOPE).set('strategy_b', {
    actor: 'user', request_id: 'req-owner-b', occurred_at: at(0),
  });
  const calls = [];
  const result = createEntry(db, calls).enter(batch({ request: 'req-a-display-only' }));
  assert.deepEqual(result, { kind: 'display_only', reason: 'auto_open_owner_not_strategy_a' });
  assert.equal(calls.length, 0);
  // 2 条审计 = owner 切换 config.change + 本次展示回执；意图/订单/成交/账本/风控状态均为 0
  assert.deepEqual(counts(db), { order_intents: 0, orders: 0, fills: 0, ledger_entries: 0, audit_events: 2, risk_state: 0 });
  assert.deepEqual(new TradeRepository(db, SCOPE).listAuditEvents(SCOPE, { request_id: 'req-owner-b' }).map(row => row.action), ['config.change']);
  const receipt = new TradeRepository(db, SCOPE).listAuditEvents(SCOPE, { request_id: 'req-a-display-only' })[0];
  assert.equal(receipt.action, 'risk.reject');
  assert.equal(receipt.reason_code, null);
  assert.equal(receipt.after_state, JSON.stringify({ kind: 'display_only', reason: 'auto_open_owner_not_strategy_a' }));
});

// ================================================== #38 时间禁入

const S38_04 = JSON.parse(readFileSync(new URL('../../../output/issue-38/samples/S38-04.json', import.meta.url), 'utf8'));
const WINDOW_NOW = S38_04.action.now;
const BLOCKED_GATE = Object.freeze({
  enabled: true, blocked: true, reason: S38_04.expected.reason, domain_code: S38_04.expected.domain_code,
  unlock_at_beijing: S38_04.expected.unlock_at_beijing,
  clock: { status: S38_04.expected.clock_status, source: 'synthetic_fixture', observed_at: WINDOW_NOW, offset_ms: '0' },
});

/** 种一条真实策略 A 未成交入场单（含占用与回执），用于验证门禁撤单释放占用。 */
function seedPendingStrategyEntry(db) {
  const repository = new TradeRepository(db, SCOPE);
  const manager = new OrderIntentManager(new OrderIntentStore(db, SCOPE), {
    submit: { submit: request => {
      const executed = new SandboxExecutor(repository).execute({
        scope: SCOPE, intent_id: request.client_intent_id, client_order_id: request.client_order_id,
        instrument: candidate({ base: 'BTC' }).entry.instrument, intentSource: 'strategy_a',
        request: { client_order_id: request.client_order_id, instId: 'BTC-USDT', side: 'buy',
          order_type: 'limit', limit_price: '10', quantity: '1', reference_price: '100', matched_at: request.now },
      });
      return { status: 'accepted', order_state: executed.order.state,
        filled_quantity: executed.order.filled_quantity, exchange_order_id: executed.order.exchange_order_id };
    } },
  });
  const reservation = { bucket: 'day', amount: '10' };
  const prepared = manager.prepareSubmission({
    scope: SCOPE, client_intent_id: 'intent_sandbox_acct_entry_01HQZX9K7F3M2N8P4Q6R1S0T5W', request_id: 'req-gate-pending',
    source: 'strategy_a', strategy_version: 'A-v0.1',
    plan: { instId: 'BTC-USDT', side: 'buy', order_type: 'limit', limit_price: '10', quantity: '1',
      reduce_only: false, reserved_risk: '1', trigger_close_at: CLOSE },
    now: at(0),
  }, () => {
    const book = new CapitalBudgetBook(SCOPE, { initial_capital: '1000', reserve_ratio: '0.3' });
    const snapshot = book.commitOccupancy(SCOPE, { bucket: 'day', amount: '10',
      commitment_id: 'intent_sandbox_acct_entry_01HQZX9K7F3M2N8P4Q6R1S0T5W', source: 'order', reference_id: 'intent_sandbox_acct_entry_01HQZX9K7F3M2N8P4Q6R1S0T5W',
      actor: 'strategy_a', request_id: 'req-gate-pending', occurred_at: at(0) });
    repository.upsertRiskState(SCOPE, toRiskStateRow(SCOPE, snapshot, {
      day_anchor: '671', week_anchor: '671', high_water: '1000', halt_flags: 'none', updated_at: at(0) }));
    return null;
  });
  assert.equal(prepared.kind, 'prepared');
  prepared.dispatch();
  repository.appendAuditEvent(SCOPE, {
    event_id: `evt_a_entry:BTC:${Date.parse(CLOSE)}`, occurred_at: at(0), actor: 'strategy_a',
    action: 'order_intent.submit', entity_type: 'order_intent', entity_id: 'intent_sandbox_acct_entry_01HQZX9K7F3M2N8P4Q6R1S0T5W',
    request_id: 'req-gate-pending', before_state: null,
    after_state: JSON.stringify({ kind: 'intent', client_intent_id: 'intent_sandbox_acct_entry_01HQZX9K7F3M2N8P4Q6R1S0T5W', reservation }),
    reason_code: null, payload: null,
  });
  assert.equal(db.get(`SELECT COUNT(*) AS count FROM orders WHERE intent_id = 'intent_sandbox_acct_entry_01HQZX9K7F3M2N8P4Q6R1S0T5W' AND state = 'open'`).count, 1);
  assert.equal(new TradeRepository(db, SCOPE).getRiskState(SCOPE).day_reserved, '10.00000000');
}

test('#38 A5/S38-04 时间禁入：A 只展示 daily_window，零意图，未成交策略入场单撤销并释放占用', context => {
  const { db } = fixture(context);
  seedPendingStrategyEntry(db);
  const calls = [];
  const service = new StrategyAEntry(db, SCOPE, {
    ...OPTIONS, time_gate: () => BLOCKED_GATE,
    submit_local: (input, execute) => { calls.push(input); return execute(); },
  });
  const result = service.enter(batch({ now: WINDOW_NOW, close: S38_04.action.trigger_close_at, request: 'req-a-window' }));
  assert.equal(result.kind, 'display_only');
  assert.equal(result.reason, S38_04.expected.reason);
  assert.equal(calls.length, 0, '门禁阻断不得调用撮合');
  // 未成交策略入场单被撤、占用释放；没有新建意图。
  assert.equal(db.get(`SELECT state FROM orders WHERE intent_id = 'intent_sandbox_acct_entry_01HQZX9K7F3M2N8P4Q6R1S0T5W'`).state, 'canceled');
  assert.equal(new TradeRepository(db, SCOPE).getRiskState(SCOPE).day_reserved, '0.00000000');
  assert.equal(db.get(`SELECT COUNT(*) AS count FROM order_intents WHERE mode = ? AND account_id = ?`,
    [SCOPE.mode, SCOPE.account_id]).count, 1);
  const receipt = db.get(`SELECT reason_code, after_state FROM audit_events
    WHERE mode = ? AND account_id = ? AND reason_code = 'time_window_blocked'`,
    [SCOPE.mode, SCOPE.account_id]);
  assert.ok(receipt);
  assert.equal(receipt.reason_code, S38_04.expected.domain_code);
  assert.equal(JSON.parse(receipt.after_state).reason, S38_04.expected.reason);
});

test('#38 A7 手动未成交入场单在 A 门禁阻断时被撤销；降险订单不碰', context => {
  const { db } = fixture(context);
  const repository = new TradeRepository(db, SCOPE);
  const executor = new SandboxExecutor(repository);
  const instrument = candidate({ base: 'BTC' }).entry.instrument;
  const pending = executor.execute({ scope: SCOPE, intent_id: 'manual-gate-entry',
    client_order_id: 'manual-gate-order', instrument, intentSource: 'manual_sandbox',
    request: { client_order_id: 'manual-gate-order', instId: 'BTC-USDT', side: 'buy',
      order_type: 'limit', limit_price: '10', quantity: '1', reference_price: '100', matched_at: at(0) } });
  assert.equal(pending.order.state, 'open');
  repository.ensureOrderIntent(SCOPE, 'manual-gate-reduce',
    JSON.stringify({ source: 'manual_sandbox', client_order_id: 'manual-gate-reduce', reduce_only: true }), at(0));
  repository.insertOrder(SCOPE, { mode: SCOPE.mode, account_id: SCOPE.account_id,
    client_order_id: 'manual-gate-reduce', intent_id: 'manual-gate-reduce', exchange_order_id: null,
    instId: 'BTC-USDT', side: 'sell', order_type: 'limit', state: 'open', price: '110',
    quantity: '1.00000000', filled_quantity: '0.00000000', average_price: null, fee_total: '0.00000000',
    currency: 'USDT', reason_code: null, created_at: at(0), updated_at: at(0) });

  const service = new StrategyAEntry(db, SCOPE, { ...OPTIONS, time_gate: () => BLOCKED_GATE });
  const result = service.enter(batch({ now: WINDOW_NOW, close: '2026-12-16T20:44:50.000Z', request: 'req-a-clean' }));
  assert.equal(result.kind, 'display_only');
  assert.equal(repository.getOrder(SCOPE, 'manual-gate-order').state, 'canceled');
  assert.equal(repository.getOrder(SCOPE, 'manual-gate-reduce').state, 'open', 'reduce-only 不撤');
});

test('#38 A14 StrategyAEntry 构造传非函数 time_gate 抛 trade_invalid_argument', context => {
  const { db } = fixture(context);
  assert.throws(() => new StrategyAEntry(db, SCOPE, { ...OPTIONS, time_gate: undefined }),
    { code: 'trade_invalid_argument' });
  assert.throws(() => new StrategyAEntry(db, SCOPE, { ...OPTIONS, time_gate: 'open' }),
    { code: 'trade_invalid_argument' });
});
