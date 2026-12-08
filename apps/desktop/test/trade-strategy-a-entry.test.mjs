import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { migrateUp, SqliteDriver } from '../dist/storage/index.js';
import { buildBuyLimitPrice, Decimal, makeScope, planEntry, replayStrategyAV01, StrategyAEntry, TradeRepository } from '../dist/trade/index.js';
import { buildFixedSmokeCandles } from './replay-helpers.mjs';

const SCOPE = makeScope('sandbox', 'acct_entry');
const OTHER = makeScope('sandbox', 'acct_other');
const CLOSE = '2026-12-08T00:00:00.125Z';
const at = (offsetMs) => new Date(Date.parse(CLOSE) + offsetMs).toISOString();
const SUFFIX = '01HQZX9K7F3M2N8P4Q6R1S0T5V';
const OTHER_SUFFIX = '01HQZX9K7F3M2N8P4Q6R1S0T6V';
const OPTIONS = { initial_risk_state: { day_anchor: '671', week_anchor: '671', high_water: '671', halt_flags: '[]' } };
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
  return { db, open };
}

function sizingFor({ product, close, stop }) {
  const result = planEntry({
    product, side: 'long', plan_price: buildBuyLimitPrice(Decimal.parse(close), Decimal.parse('0.01')).toString(),
    stop_price: stop, tick_size: '0.01', lot_size: '0.001', min_qty: '0.001', taker_fee_rate: '0.0005',
    equity: '671', total_risk_remaining: '10', sub_budget_remaining: '357', available_balance: '1000',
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
  assert.deepEqual(counts(db), { order_intents: 1, orders: 1, fills: 1, ledger_entries: 1, audit_events: 1, risk_state: 1 });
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
  assert.deepEqual(counts(reopened), { order_intents: 1, orders: 1, fills: 1, ledger_entries: 1, audit_events: 1, risk_state: 1 });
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
    const secondInput = batch({ base, close: at(1000), suffix: OTHER_SUFFIX, request: 'req-contender' });
    const contenders = [];
    let lockChecked = false;
    const port = {
      all: db.all.bind(db),
      get: db.get.bind(db),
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
