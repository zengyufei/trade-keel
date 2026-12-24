/**
 * #58 策略 B v0.1 入场接线（REQ-T4-04 / FN-5.6）。
 *
 * 覆盖：
 * - 所有者闸门：owner 缺省 A / 显式 B；非 B 只展示且零副作用；
 * - B 全链：同币通过 → 准入 → 共用账本 swing 桶 → 意图 source/version → 沙盘成交；
 * - 五类样本 S58-02…05：同币占用、预算不足、时间禁入、未武装；
 * - 预算与 A 共用同一 `risk_state` 行；并发与授权同 A 同权；
 * - 显示态原因与 B 策略版本不落 `reason_code`。
 */

import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { migrateUp, SqliteDriver } from '../dist/storage/index.js';
import {
  AutoOpenOwnerStore,
  CapitalBudgetBook,
  Decimal,
  ManualDesk,
  OrderIntentManager,
  OrderIntentStore,
  SandboxExecutor,
  StrategyBEntry,
  STRATEGY_B_RULE_VERSION,
  TradingArmGate,
  TradeRepository,
  buildBuyLimitPrice,
  planEntry,
  makeScope,
  toRiskStateRow,
} from '../dist/trade/index.js';
import { buildDeterministicTradingAccount } from './replay-helpers.mjs';

const SCOPE = makeScope('sandbox', 'acct_issue_58_b');
const CLOSE = '2026-12-08T00:00:00.125Z';
const at = (offsetMs) => new Date(Date.parse(CLOSE) + offsetMs).toISOString();
const SUFFIX = '01HQZX9K7F3M2N8P4Q6R1S0T5W';
const OTHER_SUFFIX = '01HQZX9K7F3M2N8P4Q6R1S0T6W';

/** 样本期望码唯一来源：output/issue-58/samples/<id>.json；测试内不再手抄第二份期望值。 */
function loadSample(id) {
  return JSON.parse(readFileSync(new URL(`../../../output/issue-58/samples/${id}.json`, import.meta.url), 'utf8'));
}
function sampleCase(sample, field, value) {
  const found = sample.cases.find(item => item[field] === value);
  assert.ok(found, `样本 ${sample.sample_id} 缺少 ${field}=${value}`);
  return found.expected;
}
const SAMPLE_02 = loadSample('S58-02');
const SAMPLE_03 = loadSample('S58-03');
const SAMPLE_04 = loadSample('S58-04');
const SAMPLE_05 = loadSample('S58-05');
/** #38 样本：S38-04 的 B 侧期望值（display_only / 撤单 / 释放占用）。 */
const S38_04 = JSON.parse(readFileSync(new URL('../../../output/issue-38/samples/S38-04.json', import.meta.url), 'utf8'));

const OPEN_GATE = Object.freeze({
  enabled: true, blocked: false, reason: 'open', domain_code: null, unlock_at_beijing: null,
  clock: { status: 'trusted', source: 'synthetic_fixture', observed_at: CLOSE, offset_ms: '0' },
});
const RISK_OPTIONS = {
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

function fixture(context) {
  const directory = mkdtempSync(join(tmpdir(), 'trade-keel-b-entry-'));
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

function sizingFor({ product = 'spot', close = '100', stop = '99.50', subBudget = '314' } = {}) {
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

function instrumentFor({ base = 'BTC', product = 'spot' } = {}) {
  const instId = `${base}-USDT${product === 'perp' ? '-SWAP' : ''}`;
  return {
    instId, base_ccy: base, quote_ccy: 'USDT', tick_size: '0.01', lot_size: '0.001', min_qty: '0.001',
    maker_fee_rate: '0.0002', taker_fee_rate: '0.0005',
  };
}

function input(overrides = {}) {
  const product = overrides.product ?? 'spot';
  const base = overrides.base ?? 'BTC';
  const now = overrides.now ?? at(29999);
  const close = overrides.close ?? CLOSE;
  const instrument = overrides.instrument ?? instrumentFor({ base, product });
  return {
    instrument,
    product,
    direction: 'long',
    close_price: overrides.close_price ?? '100',
    quote: overrides.quote ?? { price: '100', observed_at: now },
    sizing: overrides.sizing ?? sizingFor({ product }),
    trigger_close_at: close,
    now,
    request_id: overrides.request ?? 'req-b-entry',
    intent_suffix: overrides.suffix ?? SUFFIX,
  };
}

function setOwner(db, owner, request = `req-owner-${owner}`) {
  return new AutoOpenOwnerStore(db, SCOPE).set(owner, { actor: 'user', request_id: request, occurred_at: at(0) });
}

function armedGate() {
  const gate = new TradingArmGate(SCOPE);
  gate.arm();
  return gate;
}

function createEntry(db, calls, { armGate = armedGate(), onSubmit } = {}) {
  return new StrategyBEntry(db, SCOPE, {
    ...RISK_OPTIONS,
    arm_gate: armGate,
    ...(onSubmit ? { submit_local: (execution, execute) => { calls.push(execution); return onSubmit(execution, execute); } }
      : { submit_local: (execution, execute) => { calls.push(execution); return execute(); } }),
  });
}

function counts(db, scope = SCOPE) {
  return Object.fromEntries(['order_intents', 'orders', 'fills', 'ledger_entries', 'audit_events', 'risk_state']
    .map(table => [table, db.get(`SELECT COUNT(*) AS count FROM ${table} WHERE mode = ? AND account_id = ?`,
      [scope.mode, scope.account_id]).count]));
}

function seedPosition(repository, overrides = {}) {
  repository.upsertPosition(SCOPE, {
    mode: SCOPE.mode, account_id: SCOPE.account_id, position_id: 'pos-58b-1', instId: 'BTC-USDT',
    base_ccy: 'BTC', quote_ccy: 'USDT', ownership: 'strategy', direction: 'long', state: 'open',
    quantity: '0.10000000', average_entry_price: '100.00000000', realized_pnl: '0.00000000',
    margin: '10.00000000', leverage: '1.00000000', opened_at: '2026-12-08T00:00:00Z',
    updated_at: '2026-12-08T00:00:00Z', ...overrides,
  });
}

function seedIntent(repository, clientIntentId, payload) {
  repository.ensureOrderIntent(SCOPE, clientIntentId, JSON.stringify(payload), CLOSE);
}

/** 用沙盘执行器落一条真实持仓（fills 用于反推归属）。 */
function executeManual(repository, base = 'BTC', source = 'manual_sandbox', strategyVersion = null) {
  const instrument = instrumentFor({ base });
  const clientOrderId = `58b-order-${source}-${base}`;
  const intentId = `58b-intent-${source}-${base}`;
  seedIntent(repository, intentId, {
    source, instId: instrument.instId, side: 'buy', ...(strategyVersion === null ? {} : { strategy_version: strategyVersion }),
  });
  new SandboxExecutor(repository).execute({
    scope: SCOPE, intent_id: intentId, client_order_id: clientOrderId, instrument,
    request: { client_order_id: clientOrderId, instId: instrument.instId, side: 'buy', order_type: 'limit',
      limit_price: '101', quantity: '0.010', reference_price: '100', matched_at: CLOSE },
  });
}

/** 用共享 CapitalBudgetBook 落一笔 swing 占用到唯一 `risk_state` 行（模拟另一策略的既有占用）。 */
function seedSharedSwingOccupancy(db, { commitment_id, amount, actor }) {
  const book = new CapitalBudgetBook(SCOPE, { initial_capital: '1000', reserve_ratio: '0.329' });
  const snapshot = book.commitOccupancy(SCOPE, {
    bucket: 'swing', amount, commitment_id, source: 'order', reference_id: commitment_id,
    actor, request_id: `req-${commitment_id}`, occurred_at: at(0),
  });
  new TradeRepository(db, SCOPE).upsertRiskState(SCOPE, toRiskStateRow(SCOPE, snapshot, {
    day_anchor: '671', week_anchor: '671', high_water: '1000', halt_flags: 'none', updated_at: at(0),
  }));
  return snapshot;
}

/** 种一条真实策略 B 未成交入场单（含 swing 占用与入场回执），用于验证门禁撤单释放占用。 */
function seedPendingStrategyBEntry(db, repository, intentId) {
  const manager = new OrderIntentManager(new OrderIntentStore(db, SCOPE), {
    submit: { submit: request => {
      const executed = new SandboxExecutor(repository).execute({
        scope: SCOPE, intent_id: request.client_intent_id, client_order_id: request.client_order_id,
        instrument: instrumentFor({ base: 'BTC' }), intentSource: 'strategy_b',
        request: { client_order_id: request.client_order_id, instId: 'BTC-USDT', side: 'buy',
          order_type: 'limit', limit_price: '10', quantity: '1', reference_price: '100', matched_at: request.now },
      });
      return { status: 'accepted', order_state: executed.order.state,
        filled_quantity: executed.order.filled_quantity, exchange_order_id: executed.order.exchange_order_id };
    } },
  });
  const reservation = { bucket: 'swing', amount: '10' };
  const prepared = manager.prepareSubmission({
    scope: SCOPE, client_intent_id: intentId, request_id: 'req-b-gate-pending',
    source: 'strategy_b', strategy_version: STRATEGY_B_RULE_VERSION,
    plan: { instId: 'BTC-USDT', side: 'buy', order_type: 'limit', limit_price: '10', quantity: '1',
      reduce_only: false, reserved_risk: '1', trigger_close_at: CLOSE },
    now: at(0),
  }, () => {
    const book = new CapitalBudgetBook(SCOPE, { initial_capital: '1000', reserve_ratio: '0.3' });
    const snapshot = book.commitOccupancy(SCOPE, { bucket: 'swing', amount: '10',
      commitment_id: intentId, source: 'order', reference_id: intentId,
      actor: 'strategy_b', request_id: 'req-b-gate-pending', occurred_at: at(0) });
    repository.upsertRiskState(SCOPE, toRiskStateRow(SCOPE, snapshot, {
      day_anchor: '671', week_anchor: '671', high_water: '1000', halt_flags: 'none', updated_at: at(0) }));
    return null;
  });
  assert.equal(prepared.kind, 'prepared');
  prepared.dispatch();
  repository.appendAuditEvent(SCOPE, {
    event_id: `evt_b_entry:BTC:${Date.parse(CLOSE)}`, occurred_at: at(0), actor: 'strategy_b',
    action: 'order_intent.submit', entity_type: 'order_intent', entity_id: intentId,
    request_id: 'req-b-gate-pending', before_state: null,
    after_state: JSON.stringify({ kind: 'intent', client_intent_id: intentId, reservation }),
    reason_code: null, payload: null,
  });
  assert.equal(db.get(`SELECT COUNT(*) AS count FROM orders WHERE intent_id = ? AND state = 'open'`, [intentId]).count, 1);
  assert.equal(new TradeRepository(db, SCOPE).getRiskState(SCOPE).swing_reserved, '10.00000000');
}

/** 种一条手动 reduce-only 单与一条 reduce_only 未知的手动 pending 单（两者都不是入场单）。 */
function seedNonEntryOrders(repository) {
  repository.ensureOrderIntent(SCOPE, 'manual-gate-reduce-b',
    JSON.stringify({ source: 'manual_sandbox', reduce_only: true }), at(0));
  repository.insertOrder(SCOPE, { mode: SCOPE.mode, account_id: SCOPE.account_id,
    client_order_id: 'manual-gate-reduce-b-order', intent_id: 'manual-gate-reduce-b', exchange_order_id: null,
    instId: 'BTC-USDT', side: 'sell', order_type: 'limit', state: 'open', price: '110',
    quantity: '1.00000000', filled_quantity: '0.00000000', average_price: null, fee_total: '0.00000000',
    currency: 'USDT', reason_code: null, created_at: at(0), updated_at: at(0) });
  repository.ensureOrderIntent(SCOPE, 'manual-gate-unknown-b',
    JSON.stringify({ source: 'manual_sandbox' }), at(0));
  repository.insertOrder(SCOPE, { mode: SCOPE.mode, account_id: SCOPE.account_id,
    client_order_id: 'manual-gate-unknown-b-order', intent_id: 'manual-gate-unknown-b', exchange_order_id: null,
    instId: 'BTC-USDT', side: 'buy', order_type: 'limit', state: 'open', price: '10',
    quantity: '1.00000000', filled_quantity: '0.00000000', average_price: null, fee_total: '0.00000000',
    currency: 'USDT', reason_code: null, created_at: at(0), updated_at: at(0) });
}

function assertSingleRiskLedger(db) {
  assert.equal(db.get(`SELECT COUNT(*) AS count FROM risk_state WHERE mode = ? AND account_id = ?`,
    [SCOPE.mode, SCOPE.account_id]).count, 1);
  assert.equal(db.get(`SELECT COUNT(*) AS count FROM sqlite_master WHERE type = 'table' AND name LIKE '%budget%'`).count, 0);
}

test('#58 A6/S58-05a owner 缺省为 A，B 触发只展示：零意图零订单零账本', context => {
  const { db } = fixture(context);
  const calls = [];
  const result = createEntry(db, calls).enter(input({ request: 'req-b-display-a' }));
  assert.deepEqual(result, sampleCase(SAMPLE_05, 'owner', 'strategy_a'));
  assert.equal(calls.length, 0);
  assert.deepEqual(counts(db), { order_intents: 0, orders: 0, fills: 0, ledger_entries: 0, audit_events: 1, risk_state: 0 });
});

test('#58 A7 owner=B 且无占用：走完整链，swing 桶占用、意图归属与沙盘成交', context => {
  const { db } = fixture(context);
  setOwner(db, 'strategy_b', 'req-owner-full');
  const calls = [];
  const result = createEntry(db, calls).enter(input());
  assert.equal(result.kind, 'intent');
  assert.equal(result.intent.state, 'filled');
  assert.equal(result.intent.source, 'strategy_b');
  assert.equal(result.intent.strategy_version, STRATEGY_B_RULE_VERSION);
  assert.equal(result.order.instId, 'BTC-USDT');
  assert.equal(result.fills.length, 1);
  assert.equal(calls.length, 1);

  const riskState = new TradeRepository(db, SCOPE).getRiskState(SCOPE);
  assert.equal(riskState.day_reserved, '0.00000000');
  assert.equal(Decimal.parse(riskState.swing_reserved).isPositive(), true);
  // 只有一条 risk_state 行（唯一账本）。
  assert.equal(db.get(`SELECT COUNT(*) AS count FROM risk_state WHERE mode = ? AND account_id = ?`,
    [SCOPE.mode, SCOPE.account_id]).count, 1);
  // 意图 payload 的来源与策略版本固定。
  const payload = JSON.parse(db.get(`SELECT payload FROM order_intents WHERE client_intent_id = ?`,
    [result.intent.client_intent_id]).payload);
  assert.equal(payload.source, 'strategy_b');
  assert.equal(payload.strategy_version, 'B-v0.1');
  assert.equal(payload.reduce_only, false);
});

test('#58 A11 显示态原因与策略版本不落 reason_code / 审计 reason_code', context => {
  const { db } = fixture(context);
  setOwner(db, 'strategy_b', 'req-owner-audit-clean');
  const result = createEntry(db, []).enter(input({ request: 'req-b-audit-clean' }));
  assert.equal(result.intent.reason_code, null);
  const rows = db.all(`SELECT reason_code, payload FROM audit_events WHERE mode = ? AND account_id = ?`,
    [SCOPE.mode, SCOPE.account_id]);
  for (const row of rows) {
    if (row.reason_code !== null) {
      assert.equal(row.reason_code.includes('auto_open_owner_not'), false);
      assert.equal(row.reason_code.includes('owner_switch_blocked'), false);
      assert.equal(row.reason_code, 'B-v0.1', false);
    }
  }
});

test('#58 S58-03 预算不足：owner=B 时仍用同一账本，拒绝 risk_budget_exhausted 且不提交', context => {
  const { db } = fixture(context);
  setOwner(db, 'strategy_b', 'req-owner-budget');
  const repository = new TradeRepository(db, SCOPE);
  repository.upsertRiskState(SCOPE, { ...SCOPE, base_equity: '1000', ratio: '0.329', total_equity: '1000',
    realized_pnl: '0', net_deposit: '0', day_reserved: '0', swing_reserved: '314', day_anchor: '671',
    week_anchor: '671', high_water: '1000', halt_flags: 'none', updated_at: at(0) });
  const calls = [];
  const result = createEntry(db, calls).enter(input({ request: 'req-b-budget' }));
  assert.equal(result.intent.state, 'risk_rejected');
  assert.equal(result.intent.reason_code, SAMPLE_03.expected.reason_code);
  assert.equal(result.order, null);
  assert.equal(calls.length, 0);
  assert.equal(db.get(`SELECT COUNT(*) AS count FROM risk_state WHERE mode = ? AND account_id = ?`,
    [SCOPE.mode, SCOPE.account_id]).count, 1);
});

test('#58 A8 共用预算：A 侧 swing 占用后 B 看到同一减少余量，只有一条 risk_state', context => {
  const { db } = fixture(context);
  setOwner(db, 'strategy_b', 'req-owner-shared-a-first');
  // 用与 A 相同的 CapitalBudgetBook → toRiskStateRow 路径落一笔 A 侧 swing 占用。
  const bookSnapshot = seedSharedSwingOccupancy(db, {
    commitment_id: 'a-swing-commitment', amount: '313.9', actor: 'strategy_a',
  });
  assert.equal(bookSnapshot.occupancy.swing_remaining.toString(), '0.10000000');
  const calls = [];
  const result = createEntry(db, calls).enter(input({ request: 'req-b-after-a-swing' }));
  assert.equal(result.intent.state, 'risk_rejected');
  assert.equal(result.intent.reason_code, 'risk_budget_exhausted');
  assert.equal(result.order, null);
  assert.equal(calls.length, 0);
  // 唯一账本行：A 的占用仍在，B 未新建第二账本。
  assertSingleRiskLedger(db);
  const riskState = new TradeRepository(db, SCOPE).getRiskState(SCOPE);
  assert.equal(riskState.day_reserved, '0.00000000');
  assert.equal(riskState.swing_reserved, '313.90000000');
});

test('#38/S58-04 时间禁入：owner=B 时统一门禁返回 display_only，撤策略 B 未成交入场单并释放 swing 占用', context => {
  const { db } = fixture(context);
  setOwner(db, 'strategy_b', 'req-owner-time');
  const repository = new TradeRepository(db, SCOPE);
  const seededIntent = 'intent_sandbox_acct_issue_58_b_01HQZX9K7F3M2N8P4Q6R1S0T5X';
  seedPendingStrategyBEntry(db, repository, seededIntent);
  seedNonEntryOrders(repository);
  const before = counts(db);
  const calls = [];
  const blockedGate = () => ({
    enabled: true, blocked: true, reason: S38_04.expected.reason, domain_code: S38_04.expected.domain_code,
    unlock_at_beijing: S38_04.expected.unlock_at_beijing,
    clock: { status: S38_04.expected.clock_status, source: 'synthetic_fixture',
      observed_at: SAMPLE_04.action.now, offset_ms: '0' },
  });
  const entry = new StrategyBEntry(db, SCOPE, {
    ...RISK_OPTIONS, arm_gate: armedGate(), time_gate: blockedGate,
    submit_local: (execution, execute) => { calls.push(execution); return execute(); },
  });
  const result = entry.enter(input({
    now: SAMPLE_04.action.now, close: SAMPLE_04.action.trigger_close_at,
    quote: { price: '100', observed_at: SAMPLE_04.action.now }, request: 'req-b-time',
  }));
  assert.equal(result.kind, 'display_only');
  assert.equal(result.reason, S38_04.expected.reason);
  assert.equal(calls.length, 0, '门禁阻断不得调用撮合');
  // 真实策略 B 未成交入场单被撤，swing 占用 10 → 0。
  assert.equal(db.get(`SELECT state FROM orders WHERE intent_id = ?`, [seededIntent]).state, 'canceled');
  const riskState = repository.getRiskState(SCOPE);
  assert.equal(riskState.swing_reserved, '0.00000000');
  assert.equal(riskState.day_reserved, '0.00000000');
  // 降险单与 reduce_only 未知的手动 pending 单不被清扫触碰（内容也不变）。
  const reduceOrder = db.get(`SELECT state, price, quantity FROM orders WHERE intent_id = 'manual-gate-reduce-b'`);
  assert.equal(reduceOrder.state, 'open');
  assert.equal(reduceOrder.price, '110');
  assert.equal(reduceOrder.quantity, '1.00000000');
  assert.equal(db.get(`SELECT state FROM orders WHERE intent_id = 'manual-gate-unknown-b'`).state, 'open');
  // 零新意图 / 零新订单 / 零成交 / 零账本；审计只增阻断回执与释放回执。
  const after = counts(db);
  assert.equal(after.order_intents, before.order_intents);
  assert.equal(after.orders, before.orders);
  assert.equal(after.fills, 0);
  assert.equal(after.ledger_entries, 0);
  assert.equal(after.risk_state, before.risk_state);
  assert.ok(after.audit_events > before.audit_events, '阻断与释放回执是审计，不是新业务行');
  const receipt = db.get(`SELECT reason_code, after_state FROM audit_events
    WHERE mode = ? AND account_id = ? AND reason_code = ?`,
    [SCOPE.mode, SCOPE.account_id, S38_04.expected.domain_code]);
  assert.ok(receipt);
  assert.equal(JSON.parse(receipt.after_state).reason, S38_04.expected.reason);
});

test('#58 S58-05b 未武装：owner=B 但未 arm 时拒绝 risk_trading_disarmed，零提交', context => {
  const { db } = fixture(context);
  setOwner(db, 'strategy_b', 'req-owner-disarm');
  const calls = [];
  const result = createEntry(db, calls, { armGate: new TradingArmGate(SCOPE) }).enter(input({ request: 'req-b-disarmed' }));
  assert.equal(result.intent.state, 'risk_rejected');
  assert.equal(result.intent.reason_code, sampleCase(SAMPLE_05, 'owner', 'strategy_b').reason_code);
  assert.equal(calls.length, 0);
  assert.equal(result.order, null);
});

test('#58 A13 策略 B 与 A 同权授权：未授权产品拒绝 product_unauthorized，不提交', context => {
  const { db } = fixture(context);
  setOwner(db, 'strategy_b', 'req-owner-auth');
  const calls = [];
  const result = createEntry(db, calls).enter(input({
    base: 'SOL', product: 'perp', instrument: instrumentFor({ base: 'SOL', product: 'perp' }),
    sizing: sizingFor({ product: 'perp' }), request: 'req-b-auth',
  }));
  assert.equal(result.intent.state, 'risk_rejected');
  assert.equal(result.intent.reason_code, 'product_unauthorized');
  assert.equal(calls.length, 0);
});

test('#58 A9 owner=B 不影响既有减仓/平仓：ManualDesk 全平与比例减仓均成功', context => {
  const { db } = fixture(context);
  setOwner(db, 'strategy_b', 'req-owner-manual-close');
  const repository = new TradeRepository(db, SCOPE);
  const desk = new ManualDesk({
    repository, executor: new SandboxExecutor(repository), scope: SCOPE,
    instruments: [instrumentFor()], now: () => at(0), time_gate: () => OPEN_GATE,
  });
  const opened = desk.submit({
    client_order_id: '58b-manual-open', instId: 'BTC-USDT', side: 'buy', order_type: 'market',
    quantity: '0.010', reference_price: '100',
  }, { request_id: 'req_manual:58b-open' });
  assert.equal(opened.state, 'filled');
  assert.ok(opened.position);

  // 比例减仓（0.010 × 0.5 → 0.005）不受 owner 影响。
  const reduced = desk.closePosition({ position_id: opened.position.position_id, fraction: '0.5' },
    { request_id: 'req_manual:58b-reduce' });
  assert.equal(reduced.state, 'filled');
  assert.equal(reduced.fills[0].quantity, '0.00500000');
  assert.equal(repository.getPosition(SCOPE, opened.position.position_id).state, 'closing');

  // 全平不受 owner 影响。
  const closed = desk.closePosition({ position_id: opened.position.position_id },
    { request_id: 'req_manual:58b-close' });
  assert.equal(closed.state, 'filled');
  assert.equal(repository.getPosition(SCOPE, opened.position.position_id).state, 'closed');
  assert.equal(desk.verifyConsistency().ok, true);
  assert.equal(new AutoOpenOwnerStore(db, SCOPE).resolve(), 'strategy_b');
});

test('#58 A14 owner=A 时连续两笔 B 信号均零意图零订单零账本', context => {
  const { db } = fixture(context);
  const calls = [];
  const first = createEntry(db, calls).enter(input({ request: 'req-b-owner-a-1' }));
  assert.deepEqual(first, { kind: 'display_only', reason: 'auto_open_owner_not_strategy_b' });
  const second = createEntry(db, calls).enter(input({
    close: at(1000), now: at(30000), suffix: OTHER_SUFFIX, request: 'req-b-owner-a-2',
  }));
  assert.deepEqual(second, { kind: 'display_only', reason: 'auto_open_owner_not_strategy_b' });
  assert.equal(calls.length, 0);
  const after = counts(db);
  assert.equal(after.order_intents, 0);
  assert.equal(after.orders, 0);
  assert.equal(after.fills, 0);
  assert.equal(after.ledger_entries, 0);
  assert.equal(after.risk_state, 0);
});

const OCCUPANCY_CASES = [
  {
    name: 'A 持仓',
    key: 'a_position',
    seed(db, repository) { executeManual(repository, 'BTC', 'strategy_a', 'A-v0.1'); },
  },
  {
    name: 'A 未对清意图',
    key: 'a_unsettled_intent',
    seed(db, repository) { seedIntent(repository, '58b-a-intent', { source: 'strategy_a', strategy_version: 'A-v0.1', instId: 'BTC-USDT', side: 'buy' }); },
  },
  {
    name: '手动仓',
    key: 'manual_position',
    seed(db, repository) { executeManual(repository, 'BTC', 'manual_sandbox'); },
  },
  {
    name: '手动未决单',
    key: 'manual_unsettled_order',
    seed(db, repository) { seedIntent(repository, '58b-manual-order', { source: 'manual_sandbox', instId: 'BTC-USDT', side: 'buy' }); },
  },
  {
    name: '外部仓',
    key: 'external_position',
    seed(db, repository) { seedPosition(repository, { ownership: 'external', state: 'external' }); },
  },
  {
    name: '归属未知',
    key: 'unknown_attribution',
    seed(db, repository) { seedPosition(repository, { position_id: 'pos-58b-unknown' }); },
  },
];

for (const sample of OCCUPANCY_CASES) {
  const expected = sampleCase(SAMPLE_02, 'occupancy', sample.key);
  test(`#58 A9/S58-02 同币已有${sample.name}：B 只展示 ${expected.reason}，不产生意图`, context => {
    const { db } = fixture(context);
    setOwner(db, 'strategy_b', `req-owner-${sample.key}`);
    const repository = new TradeRepository(db, SCOPE);
    sample.seed(db, repository);
    const before = counts(db);
    const calls = [];
    const result = createEntry(db, calls).enter(input({ request: `req-b-${sample.key}` }));
    assert.deepEqual(result, expected);
    assert.equal(calls.length, 0);
    // 不新增意图 / 订单 / 成交 / 账本；既有仓位数量不变。
    assert.equal(counts(db).order_intents, before.order_intents);
    assert.equal(counts(db).orders, before.orders);
    assert.equal(counts(db).fills, before.fills);
    assert.equal(counts(db).ledger_entries, before.ledger_entries);
  });
}

test('#58 A14 并发：同币两笔 B 信号串行，第二笔 occupied_by_intent', context => {
  const { db } = fixture(context);
  setOwner(db, 'strategy_b', 'req-owner-concurrent');
  // 第一笔只留下未对清意图（不落订单 / 持仓），制造同币占用。
  const calls = [];
  const first = createEntry(db, calls, { onSubmit: () => ({ status: 'timeout', detail: 'synthetic no submit' }) })
    .enter(input({ request: 'req-b-first' }));
  assert.equal(first.kind, 'intent');
  assert.equal(first.intent.state, 'unknown');
  assert.equal(first.order, null);
  assert.equal(calls.length, 1);

  const second = createEntry(db, []).enter(input({
    close: at(1000), now: at(30000), suffix: OTHER_SUFFIX, request: 'req-b-second',
  }));
  assert.equal(second.kind, 'display_only');
  assert.equal(second.reason, 'occupied_by_intent');
});

test('#38 A14 StrategyBEntry 构造传非函数 time_gate 抛 trade_invalid_argument', context => {
  const { db } = fixture(context);
  assert.throws(() => new StrategyBEntry(db, SCOPE, { ...RISK_OPTIONS, arm_gate: armedGate(), time_gate: undefined }),
    { code: 'trade_invalid_argument' });
  assert.throws(() => new StrategyBEntry(db, SCOPE, { ...RISK_OPTIONS, arm_gate: armedGate(), time_gate: 'open' }),
    { code: 'trade_invalid_argument' });
});
