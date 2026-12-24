/**
 * #62 虚拟盘原生保护、部分成交与账簿隔离（契约 v1；REQ-T6-04、REQ-T6-06）。
 *
 * 覆盖契约 §7 列出的十条必测用例，每条都有可观察断言：
 * 1. 现货 long：止损在价下、止盈在价上、覆盖量 = 已对清成交量；
 * 2. 永续 short：止损在价上、止盈在价下；
 * 3. 部分成交：按实际成交量建保护、后续上调、减仓同步下调；
 * 4. 覆盖缺口 > 0：新增风险被拒（`protection_unconfirmed`），新增风险写入数为 0；
 * 5. 方向错误的候选：拒绝、不写库、原保护行逐字段不变；
 * 6. 幂等：同一快照重复同步不新增保护行、不重复加量；
 * 7. 命名空间隔离：同 id 并存互不影响、跨作用域读写被拒、凭证槽位不混用；
 * 8. 故障注入：查询端口抛错 → 未知态 fail-closed、零写入；
 * 9. 重启：关闭后重开、重复回报不重复写；
 * 10. 状态三态：`demo_sim` → `local_only`（虚拟盘文案）、`sandbox_sim` → `local_only`、
 *     `exchange` → `confirmed`（仅用例构造，不落库）。
 *
 * 全部为本地 fake 数据：无网络、无真实凭证、无下单 / 撤单。
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { SqliteDriver, migrateUp } from '../dist/storage/index.js';
import {
  ADMISSION_CONFIG_VERSION,
  ADMISSION_SNAPSHOT_SCHEMA_VERSION,
  ADMISSION_SNAPSHOT_SOURCE,
  CapitalBudgetBook,
  Decimal,
  DEMO_PROTECTION_CONFIRMATION_SOURCE,
  MODE_LABELS,
  PROTECTION_CONFIRMATION_SOURCE,
  ProtectionManager,
  TradeRepository,
  admitIntent,
  assessProtectionStatus,
  createSqlProtectionEvidence,
  makeScope,
  resolveProtectionDirection,
  runDemoSync,
} from '../dist/trade/index.js';

const { loadCredentialVault } = await import('../dist/config/credential-vault.js');

const SANDBOX_SCOPE = makeScope('sandbox', 'acct_issue_62_sandbox');
const DEMO_SCOPE = makeScope('demo', 'acct_issue_62_demo');
const OTHER_SCOPE = makeScope('sandbox', 'acct_issue_62_other');
const NOW = '2026-12-14T03:30:00Z';

const tempDirs = [];

test.after(() => {
  for (const directory of tempDirs) {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

function openDatabase() {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'tk-issue-62-'));
  tempDirs.push(directory);
  const filePath = path.join(directory, 'trade-keel.sqlite3');
  const driver = new SqliteDriver({ filePath });
  driver.open();
  migrateUp(driver);
  return { driver, filePath };
}

function openScope(scope) {
  const { driver, filePath } = openDatabase();
  return { driver, filePath, repository: new TradeRepository(driver, scope) };
}

/** 落一笔已对清的成交（订单 + 成交 + 持仓）。 */
function seedEntry(repository, scope, options) {
  const {
    instId = 'BTC-USDT',
    baseCcy = 'BTC',
    side = 'buy',
    quantity,
    price,
    orderId,
    fillId,
    at,
    direction,
    positionId,
    orderQuantity = quantity,
  } = options;
  repository.ensureOrderIntent(scope, `intent_${orderId}`, '{"source":"synthetic"}', at);
  repository.insertOrder(scope, {
    mode: scope.mode,
    account_id: scope.account_id,
    client_order_id: orderId,
    intent_id: `intent_${orderId}`,
    exchange_order_id: null,
    instId,
    side,
    order_type: 'limit',
    state: orderQuantity === quantity ? 'filled' : 'partially_filled',
    price,
    quantity: orderQuantity,
    filled_quantity: quantity,
    average_price: price,
    fee_total: '0.00000000',
    currency: 'USDT',
    reason_code: null,
    created_at: at,
    updated_at: at,
  });
  repository.appendFill(scope, {
    mode: scope.mode,
    account_id: scope.account_id,
    fill_id: fillId,
    client_order_id: orderId,
    instId,
    side,
    quantity,
    price,
    notional: price,
    fee_rate: '0.00000000',
    fee_amount: '0.00000000',
    fee_currency: 'USDT',
    liquidity: 'taker',
    filled_at: at,
  });
  if (positionId !== undefined) {
    repository.upsertPosition(scope, {
      mode: scope.mode,
      account_id: scope.account_id,
      position_id: positionId,
      instId,
      base_ccy: baseCcy,
      quote_ccy: 'USDT',
      ownership: 'strategy',
      direction,
      state: 'open',
      quantity,
      average_entry_price: price,
      realized_pnl: '0.00000000',
      margin: '0.00000000',
      leverage: '1.00000000',
      opened_at: at,
      updated_at: at,
    });
  }
}

function protectionRows(driver, scope) {
  return driver.all(
    `SELECT protection_id, position_id, kind, state, quantity, trigger_price, confirmation_source, exchange_order_id, reason_code, created_at, updated_at
     FROM protections WHERE mode = ? AND account_id = ? ORDER BY protection_id ASC`,
    [scope.mode, scope.account_id],
  );
}

// ------------------------------------------------------------------ 用例 1

test('用例 1：现货 long —— 止损在成交价下方、止盈在上方、覆盖量 = 已对清成交量', () => {
  const { driver, repository } = openScope(SANDBOX_SCOPE);
  seedEntry(repository, SANDBOX_SCOPE, {
    instId: 'BTC-USDT',
    side: 'buy',
    quantity: '2',
    price: '100',
    orderId: 'ord-spot-long',
    fillId: 'fill-spot-long',
    at: '2026-12-14T03:00:00Z',
    direction: 'long',
    positionId: 'pos-spot-long',
  });
  const position = repository.getPosition(SANDBOX_SCOPE, 'pos-spot-long');
  assert.ok(position);

  const manager = new ProtectionManager(repository, createSqlProtectionEvidence(driver));
  const stop = manager.ensure({
    scope: SANDBOX_SCOPE,
    position,
    kind: 'stop_loss',
    trigger_price: '95',
    now: '2026-12-14T03:05:00Z',
    audit: { actor: 'strategy_a', request_id: 'test:trade-issue-62:01' },
  });
  assert.equal(stop.direction_decision, 'ok');
  assert.equal(stop.direction_reason_code, null);
  assert.equal(stop.state, 'active');
  assert.equal(stop.quantity, '2.00000000');
  assert.equal(stop.coverage.filled_quantity, '2.00000000');
  assert.equal(stop.coverage.covered_quantity, '2.00000000');
  assert.equal(stop.coverage.uncovered_quantity, '0.00000000');
  assert.equal(stop.confirmation_source, PROTECTION_CONFIRMATION_SOURCE);

  const take = manager.ensure({
    scope: SANDBOX_SCOPE,
    position,
    kind: 'take_profit',
    trigger_price: '110',
    now: '2026-12-14T03:06:00Z',
    audit: { actor: 'strategy_a', request_id: 'test:trade-issue-62:02' },
  });
  assert.equal(take.direction_decision, 'ok');
  assert.equal(take.quantity, '2.00000000');
  assert.equal(take.coverage.uncovered_quantity, '0.00000000');

  const rows = protectionRows(driver, SANDBOX_SCOPE);
  assert.equal(rows.length, 2);
  const stopRow = rows.find(row => row.kind === 'stop_loss');
  const takeRow = rows.find(row => row.kind === 'take_profit');
  // 止损在成交价下方、止盈在上方。
  assert.ok(Decimal.parse(stopRow.trigger_price).compare(Decimal.parse('100')) < 0);
  assert.ok(Decimal.parse(takeRow.trigger_price).compare(Decimal.parse('100')) > 0);
  assert.equal(stopRow.confirmation_source, 'sandbox_sim');
});

// ------------------------------------------------------------------ 用例 2

test('用例 2：永续 short —— 止损在成交价上方、止盈在下方', () => {
  const { driver, repository } = openScope(SANDBOX_SCOPE);
  seedEntry(repository, SANDBOX_SCOPE, {
    instId: 'BTC-USDT-SWAP',
    side: 'sell',
    quantity: '2',
    price: '100',
    orderId: 'ord-perp-short',
    fillId: 'fill-perp-short',
    at: '2026-12-14T03:00:00Z',
    direction: 'short',
    positionId: 'pos-perp-short',
  });
  const position = repository.getPosition(SANDBOX_SCOPE, 'pos-perp-short');
  assert.ok(position);

  const manager = new ProtectionManager(repository, createSqlProtectionEvidence(driver));
  const stop = manager.ensure({
    scope: SANDBOX_SCOPE,
    position,
    kind: 'stop_loss',
    trigger_price: '105',
    now: '2026-12-14T03:05:00Z',
    audit: { actor: 'strategy_a', request_id: 'test:trade-issue-62:03' },
  });
  assert.equal(stop.direction_decision, 'ok');
  assert.equal(stop.quantity, '2.00000000');
  assert.equal(stop.coverage.uncovered_quantity, '0.00000000');

  const take = manager.ensure({
    scope: SANDBOX_SCOPE,
    position,
    kind: 'take_profit',
    trigger_price: '95',
    now: '2026-12-14T03:06:00Z',
    audit: { actor: 'strategy_a', request_id: 'test:trade-issue-62:04' },
  });
  assert.equal(take.direction_decision, 'ok');
  assert.equal(take.quantity, '2.00000000');

  const rows = protectionRows(driver, SANDBOX_SCOPE);
  const stopRow = rows.find(row => row.kind === 'stop_loss');
  const takeRow = rows.find(row => row.kind === 'take_profit');
  assert.ok(Decimal.parse(stopRow.trigger_price).compare(Decimal.parse('100')) > 0);
  assert.ok(Decimal.parse(takeRow.trigger_price).compare(Decimal.parse('100')) < 0);
});

// ------------------------------------------------------------------ 用例 3

test('用例 3：部分成交 —— 按实际成交量建保护、后续部分成交上调、减仓同步下调', () => {
  const { driver, repository } = openScope(SANDBOX_SCOPE);
  const manager = new ProtectionManager(repository, createSqlProtectionEvidence(driver));

  seedEntry(repository, SANDBOX_SCOPE, {
    side: 'buy',
    quantity: '1',
    price: '100',
    orderQuantity: '2',
    orderId: 'ord-partial-1',
    fillId: 'fill-partial-1',
    at: '2026-12-14T03:00:00Z',
    direction: 'long',
    positionId: 'pos-partial',
  });
  let position = repository.getPosition(SANDBOX_SCOPE, 'pos-partial');
  const first = manager.ensure({
    scope: SANDBOX_SCOPE,
    position,
    kind: 'stop_loss',
    trigger_price: '95',
    now: '2026-12-14T03:01:00Z',
    audit: { actor: 'strategy_a', request_id: 'test:trade-issue-62:05' },
  });
  // 只按第一笔实际成交量建保护。
  assert.equal(first.quantity, '1.00000000');
  assert.equal(first.coverage.filled_quantity, '1.00000000');

  // 同一订单的第二笔回报到达 → 数量上调到最新已对清成交量。
  const at = '2026-12-14T03:02:00Z';
  repository.updateOrder(SANDBOX_SCOPE, {
    ...repository.getOrder(SANDBOX_SCOPE, 'ord-partial-1'),
    state: 'filled',
    filled_quantity: '2',
    average_price: '100.5',
    updated_at: at,
  });
  repository.appendFill(SANDBOX_SCOPE, {
    ...repository.getFill(SANDBOX_SCOPE, 'fill-partial-1'),
    fill_id: 'fill-partial-2',
    price: '101',
    notional: '101',
    filled_at: at,
  });
  position = repository.getPosition(SANDBOX_SCOPE, 'pos-partial');
  repository.upsertPosition(SANDBOX_SCOPE, { ...position, quantity: '2.00000000' });
  position = repository.getPosition(SANDBOX_SCOPE, 'pos-partial');
  const second = manager.ensure({
    scope: SANDBOX_SCOPE,
    position,
    kind: 'stop_loss',
    trigger_price: '95',
    now: '2026-12-14T03:03:00Z',
    audit: { actor: 'strategy_a', request_id: 'test:trade-issue-62:06' },
  });
  assert.equal(second.quantity, '2.00000000');
  assert.equal(second.protection_id, first.protection_id);
  assert.equal(protectionRows(driver, SANDBOX_SCOPE).length, 1);

  // 减仓 1.5 → 保护数量同步下调，且永不超过已对清成交量。
  seedEntry(repository, SANDBOX_SCOPE, {
    side: 'sell',
    quantity: '1.5',
    price: '102',
    orderId: 'ord-partial-reduce',
    fillId: 'fill-partial-reduce',
    at: '2026-12-14T03:04:00Z',
  });
  position = repository.getPosition(SANDBOX_SCOPE, 'pos-partial');
  repository.upsertPosition(SANDBOX_SCOPE, { ...position, quantity: '0.50000000' });
  position = repository.getPosition(SANDBOX_SCOPE, 'pos-partial');
  const reduced = manager.ensure({
    scope: SANDBOX_SCOPE,
    position,
    kind: 'stop_loss',
    trigger_price: '95',
    now: '2026-12-14T03:05:00Z',
    audit: { actor: 'strategy_a', request_id: 'test:trade-issue-62:07' },
  });
  assert.equal(reduced.quantity, '0.50000000');
  assert.ok(
    Decimal.parse(reduced.quantity).compare(Decimal.parse(reduced.coverage.filled_quantity)) <= 0,
  );
  assert.equal(reduced.coverage.uncovered_quantity, '0.00000000');
  assert.equal(protectionRows(driver, SANDBOX_SCOPE).length, 1);
});

// ------------------------------------------------------------------ 用例 4

function buildAdmission(overrides = {}) {
  const book = new CapitalBudgetBook(SANDBOX_SCOPE, { initial_capital: '1000', reserve_ratio: '0.1' });
  const events = [];
  const context = {
    scope: SANDBOX_SCOPE,
    now: NOW,
    actor: 'user',
    budget: book.snapshot(SANDBOX_SCOPE),
    allowlist: { checkRiskIncrease: () => null },
    sink: { record: event => events.push(event) },
  };
  const snapshot = {
    source: ADMISSION_SNAPSHOT_SOURCE,
    schema_version: ADMISSION_SNAPSHOT_SCHEMA_VERSION,
    as_of: NOW,
    account: { state: 'known', value: { halt_flags: 'none' } },
    positions: {
      state: 'known',
      value: [{ instId: 'BTC-USDT', side: 'long', quantity: '2', stop_risk: '1' }],
    },
    pending_entries: { state: 'known', value: [] },
    config: { state: 'known', value: { version: ADMISSION_CONFIG_VERSION, armed: true } },
    protection_coverage: {
      state: 'known',
      value: [{ instId: 'BTC-USDT', filled_quantity: '2', covered_quantity: '2' }],
    },
    ...overrides,
  };
  const intent = {
    intent_id: 'intent_issue_62_open',
    source: 'manual',
    kind: 'place',
    instId: 'BTC-USDT',
    side: 'buy',
    order_type: 'market',
    quantity: '0.1',
    reduce_only: false,
    reserved_risk: '1',
    budget: { bucket: 'day', amount: '1' },
    correlation_id: 'req-issue-62',
  };
  return { decision: admitIntent(intent, snapshot, context), events, context };
}

test('用例 4：覆盖缺口 > 0 → 新增风险被拒（protection_unconfirmed），新增风险写入数为 0', () => {
  const { driver } = openScope(SANDBOX_SCOPE);

  // 满覆盖时准入通过（证明闸门只拦缺口）。
  const covered = buildAdmission();
  assert.equal(covered.decision.result, 'allowed');

  // 缺口 1（已对清 2，止损只覆盖 1）。
  const gapped = buildAdmission({
    protection_coverage: {
      state: 'known',
      value: [{ instId: 'BTC-USDT', filled_quantity: '2', covered_quantity: '1' }],
    },
  });
  assert.equal(gapped.decision.result, 'rejected');
  assert.equal(gapped.decision.reason_code, 'protection_unconfirmed');
  assert.equal(gapped.decision.safe_reason, '存在未受止损保护的仓位，禁止新增风险');

  // 缺字段 / 不可核实 → 按未知拒绝（fail closed），不与 protection_unconfirmed 顶替。
  const missing = buildAdmission({ protection_coverage: undefined });
  assert.equal(missing.decision.result, 'rejected');
  assert.equal(missing.decision.reason_code, 'unknown_state_reconcile_required');
  const unknown = buildAdmission({ protection_coverage: { state: 'unknown', value: null } });
  assert.equal(unknown.decision.reason_code, 'unknown_state_reconcile_required');
  const overCovered = buildAdmission({
    protection_coverage: {
      state: 'known',
      value: [{ instId: 'BTC-USDT', filled_quantity: '1', covered_quantity: '2' }],
    },
  });
  assert.equal(overCovered.decision.reason_code, 'unknown_state_reconcile_required');
  const inconsistent = buildAdmission({
    protection_coverage: {
      state: 'known',
      value: [{ instId: 'BTC-USDT', filled_quantity: '0', covered_quantity: '0' }],
    },
  });
  assert.equal(inconsistent.decision.reason_code, 'unknown_state_reconcile_required');

  // 新增风险写入数为 0：没有订单、没有意图行，只有拒绝事件。
  assert.equal(driver.get('SELECT COUNT(*) AS n FROM orders').n, 0);
  assert.equal(driver.get('SELECT COUNT(*) AS n FROM order_intents').n, 0);
  assert.equal(gapped.events.length, 1);
  assert.equal(gapped.events[0].result, 'rejected');
  assert.equal(gapped.events[0].reason_code, 'protection_unconfirmed');
});

// ------------------------------------------------------------------ 用例 5

test('用例 5：方向错误的候选 —— 拒绝、不写库、原保护行逐字段不变', () => {
  const { driver, repository } = openScope(SANDBOX_SCOPE);
  seedEntry(repository, SANDBOX_SCOPE, {
    side: 'buy',
    quantity: '2',
    price: '100',
    orderId: 'ord-wrong-side',
    fillId: 'fill-wrong-side',
    at: '2026-12-14T03:00:00Z',
    direction: 'long',
    positionId: 'pos-wrong-side',
  });
  const position = repository.getPosition(SANDBOX_SCOPE, 'pos-wrong-side');
  const manager = new ProtectionManager(repository, createSqlProtectionEvidence(driver));
  const created = manager.ensure({
    scope: SANDBOX_SCOPE,
    position,
    kind: 'stop_loss',
    trigger_price: '95',
    now: '2026-12-14T03:01:00Z',
    audit: { actor: 'strategy_a', request_id: 'test:trade-issue-62:08' },
  });
  assert.equal(created.direction_decision, 'ok');
  const before = protectionRows(driver, SANDBOX_SCOPE);
  assert.equal(before.length, 1);

  // 现货 long 的止损必须低于成交价：105 落在错误一侧。
  const rejected = manager.ensure({
    scope: SANDBOX_SCOPE,
    position,
    kind: 'stop_loss',
    trigger_price: '105',
    now: '2026-12-14T03:02:00Z',
    audit: { actor: 'strategy_a', request_id: 'test:trade-issue-62:09' },
  });
  assert.equal(rejected.direction_decision, 'wrong_side');
  assert.equal(rejected.created, false);
  assert.equal(rejected.trigger_price, '95.00000000');

  const after = protectionRows(driver, SANDBOX_SCOPE);
  assert.equal(after.length, 1, '不得产生第二行');
  assert.deepEqual(after, before, '原保护行必须逐字段不变');

  // 方向矩阵本身：现货 long 止损在下、止盈在上；现货 short 不支持。
  const below = resolveProtectionDirection({
    instId: 'BTC-USDT',
    direction: 'long',
    kind: 'stop_loss',
    reference_price: '100',
    candidate_trigger_price: '95',
  });
  assert.equal(below.decision, 'ok');
  assert.equal(below.product, 'spot');
  const above = resolveProtectionDirection({
    instId: 'BTC-USDT',
    direction: 'long',
    kind: 'stop_loss',
    reference_price: '100',
    candidate_trigger_price: '105',
  });
  assert.equal(above.decision, 'wrong_side');
  const spotShort = resolveProtectionDirection({
    instId: 'BTC-USDT',
    direction: 'short',
    kind: 'stop_loss',
    reference_price: '100',
    candidate_trigger_price: '105',
  });
  assert.equal(spotShort.decision, 'short_not_supported');
  assert.equal(spotShort.reason_code, 'short_not_supported');
  const unknownInstrument = resolveProtectionDirection({
    instId: 'BTC-???',
    direction: 'long',
    kind: 'stop_loss',
    reference_price: '100',
    candidate_trigger_price: '95',
  });
  assert.equal(unknownInstrument.decision, 'instrument_incomplete');
  assert.equal(unknownInstrument.reason_code, 'instrument_incomplete');
});

// ------------------------------------------------------------------ 用例 6

test('用例 6：幂等 —— 同一快照重复同步不新增保护行、不重复加量', () => {
  const { driver, repository } = openScope(SANDBOX_SCOPE);
  seedEntry(repository, SANDBOX_SCOPE, {
    side: 'buy',
    quantity: '2',
    price: '100',
    orderId: 'ord-idempotent-62',
    fillId: 'fill-idempotent-62',
    at: '2026-12-14T03:00:00Z',
    direction: 'long',
    positionId: 'pos-idempotent-62',
  });
  const position = repository.getPosition(SANDBOX_SCOPE, 'pos-idempotent-62');
  const manager = new ProtectionManager(repository, createSqlProtectionEvidence(driver));

  const first = manager.ensure({
    scope: SANDBOX_SCOPE,
    position,
    kind: 'stop_loss',
    trigger_price: '95',
    now: '2026-12-14T03:01:00Z',
    audit: { actor: 'strategy_a', request_id: 'test:trade-issue-62:10' },
  });
  const second = manager.ensure({
    scope: SANDBOX_SCOPE,
    position,
    kind: 'stop_loss',
    trigger_price: '95',
    now: '2026-12-14T03:02:00Z',
    audit: { actor: 'strategy_a', request_id: 'test:trade-issue-62:11' },
  });
  const third = manager.ensure({
    scope: SANDBOX_SCOPE,
    position,
    kind: 'stop_loss',
    trigger_price: '95',
    now: '2026-12-14T03:03:00Z',
    audit: { actor: 'strategy_a', request_id: 'test:trade-issue-62:12' },
  });

  assert.equal(first.protection_id, second.protection_id);
  assert.equal(second.protection_id, third.protection_id);
  assert.equal(first.quantity, '2.00000000');
  assert.equal(second.quantity, '2.00000000');
  assert.equal(third.quantity, '2.00000000');
  assert.equal(first.created, true);
  assert.equal(second.created, false);
  assert.equal(third.created, false);
  const rows = protectionRows(driver, SANDBOX_SCOPE);
  assert.equal(rows.length, 1, '重复同步不得产生第二行');
  assert.equal(rows[0].quantity, '2.00000000', '重复同步不得重复加量');
});

// ------------------------------------------------------------------ 用例 7

test('用例 7：命名空间隔离 —— 同 id 并存互不影响、跨作用域读写被拒、凭证槽位不混用', () => {
  const { driver } = openDatabase();
  const sandboxRepository = new TradeRepository(driver, SANDBOX_SCOPE);
  const demoRepository = new TradeRepository(driver, DEMO_SCOPE);

  // 同一 client_order_id / fill_id 在两个作用域各有一份。
  seedEntry(sandboxRepository, SANDBOX_SCOPE, {
    side: 'buy',
    quantity: '2',
    price: '100',
    orderId: 'ord-shared-62',
    fillId: 'fill-shared-62',
    at: '2026-12-14T03:00:00Z',
    direction: 'long',
    positionId: 'pos-shared-62',
  });
  seedEntry(demoRepository, DEMO_SCOPE, {
    side: 'buy',
    quantity: '3',
    price: '200',
    orderId: 'ord-shared-62',
    fillId: 'fill-shared-62',
    at: '2026-12-14T03:00:00Z',
    direction: 'long',
    positionId: 'pos-shared-62',
  });

  const sandboxOrders = sandboxRepository.listAllOrders(SANDBOX_SCOPE);
  const demoOrders = demoRepository.listAllOrders(DEMO_SCOPE);
  assert.equal(sandboxOrders.length, 1);
  assert.equal(demoOrders.length, 1);
  assert.equal(sandboxOrders[0].quantity, '2');
  assert.equal(demoOrders[0].quantity, '3');
  assert.equal(sandboxOrders[0].mode, 'sandbox');
  assert.equal(demoOrders[0].mode, 'demo');

  // 保护 id 含 mode|account_id → 天然不跨作用域碰撞。
  const sandboxManager = new ProtectionManager(sandboxRepository, createSqlProtectionEvidence(driver));
  const demoManager = new ProtectionManager(demoRepository, createSqlProtectionEvidence(driver));
  const sandboxPosition = sandboxRepository.getPosition(SANDBOX_SCOPE, 'pos-shared-62');
  const demoPosition = demoRepository.getPosition(DEMO_SCOPE, 'pos-shared-62');
  const sandboxProtection = sandboxManager.ensure({
    scope: SANDBOX_SCOPE,
    position: sandboxPosition,
    kind: 'stop_loss',
    trigger_price: '95',
    now: '2026-12-14T03:01:00Z',
    audit: { actor: 'strategy_a', request_id: 'test:trade-issue-62:13' },
  });
  const demoProtection = demoManager.ensure({
    scope: DEMO_SCOPE,
    position: demoPosition,
    kind: 'stop_loss',
    trigger_price: '195',
    now: '2026-12-14T03:01:00Z',
    audit: { actor: 'strategy_a', request_id: 'test:trade-issue-62:14' },
  });
  assert.notEqual(sandboxProtection.protection_id, demoProtection.protection_id);
  assert.equal(sandboxProtection.confirmation_source, 'sandbox_sim');
  assert.equal(demoProtection.confirmation_source, 'demo_sim');

  // 跨作用域读写一律拒绝。
  assert.throws(
    () => sandboxRepository.getOrder(DEMO_SCOPE, 'ord-shared-62'),
    error => error.code === 'trade_scope_violation',
  );
  assert.throws(
    () => demoRepository.listFills(SANDBOX_SCOPE),
    error => error.code === 'trade_scope_violation',
  );
  assert.throws(
    () => sandboxManager.assess(DEMO_SCOPE, demoPosition, 'stop_loss'),
    error => error.code === 'trade_scope_violation',
  );
  assert.throws(
    () => sandboxManager.ensure({
      scope: SANDBOX_SCOPE, position: demoPosition, kind: 'stop_loss', trigger_price: '95', now: NOW,
      audit: { actor: 'strategy_a', request_id: 'test:trade-issue-62:15' },
    }),
    error => error.code === 'trade_scope_violation',
  );
  const demoRow = demoRepository.getProtection(DEMO_SCOPE, demoProtection.protection_id);
  assert.equal(demoRow.confirmation_source, 'demo_sim');
  // 跨作用域复制保护行被拒。
  assert.throws(
    () =>
      sandboxRepository.upsertProtection(SANDBOX_SCOPE, {
        ...sandboxRepository.getProtection(SANDBOX_SCOPE, sandboxProtection.protection_id),
        mode: 'demo',
        account_id: DEMO_SCOPE.account_id,
      }),
    error => error.code === 'trade_scope_violation',
  );

  // 凭证槽位不混用：demo 槽与 live 槽的值不同；沙盘不引用任何凭证。
  const fixture = path.resolve('test/fixtures/credential-profile-valid.json');
  const demoCredential = loadCredentialVault(fixture, 'demo').forConnector('okx');
  const liveCredential = loadCredentialVault(fixture, 'live').forConnector('okx');
  assert.notEqual(demoCredential.read('apiKey'), liveCredential.read('apiKey'));
  assert.throws(
    () => loadCredentialVault(fixture, 'sandbox'),
    error => error.code === 'credential_connector_unknown',
  );
});

test('用例 7 补充：L4 账本 —— 手续费条目 id 绑定作用域内 fill_id，跨作用域互不引用', () => {
  const { driver } = openDatabase();
  const sandboxRepository = new TradeRepository(driver, SANDBOX_SCOPE);
  const demoRepository = new TradeRepository(driver, DEMO_SCOPE);

  // 同一 fill_id 在两个作用域各有一笔成交与手续费条目：条目 id 相同、作用域不同、互不可见。
  for (const [repository, scope] of [
    [sandboxRepository, SANDBOX_SCOPE],
    [demoRepository, DEMO_SCOPE],
  ]) {
    seedEntry(repository, scope, {
      side: 'buy',
      quantity: '2',
      price: '100',
      orderId: 'ord-shared-62',
      fillId: 'fill-shared-62',
      at: '2026-12-14T03:00:00Z',
      direction: 'long',
      positionId: 'pos-shared-62',
    });
    repository.appendLedgerEntry(scope, {
      mode: scope.mode,
      account_id: scope.account_id,
      entry_id: 'fill-shared-62-fee',
      entry_type: 'fee',
      amount: '-0.02000000',
      currency: 'USDT',
      instId: 'BTC-USDT',
      reference_id: 'fill-shared-62',
      occurred_at: '2026-12-14T03:00:00Z',
      created_at: '2026-12-14T03:00:00Z',
    });
  }

  const sandboxEntries = sandboxRepository.listAllLedgerEntries(SANDBOX_SCOPE);
  const demoEntries = demoRepository.listAllLedgerEntries(DEMO_SCOPE);
  assert.equal(sandboxEntries.length, 1);
  assert.equal(demoEntries.length, 1);
  assert.equal(sandboxEntries[0].entry_id, demoEntries[0].entry_id);
  assert.equal(sandboxEntries[0].mode, 'sandbox');
  assert.equal(demoEntries[0].mode, 'demo');
  // 条目引用的成交号落在本作用域内。
  assert.equal(sandboxEntries[0].reference_id, 'fill-shared-62');
  assert.equal(sandboxRepository.getFill(SANDBOX_SCOPE, 'fill-shared-62')?.fill_id, 'fill-shared-62');
  assert.equal(demoRepository.getFill(DEMO_SCOPE, 'fill-shared-62')?.fill_id, 'fill-shared-62');
  // 跨作用域读写一律拒绝。
  assert.throws(
    () => sandboxRepository.getLedgerEntry(DEMO_SCOPE, 'fill-shared-62-fee'),
    error => error.code === 'trade_scope_violation',
  );
});

// ------------------------------------------------------------------ 用例 8

test('用例 8：故障注入 —— 查询端口抛错 → 未知态 fail-closed、零写入', () => {
  // 保护证据读取端口抛错：ensure 不得写库。
  const { driver, repository } = openScope(SANDBOX_SCOPE);
  seedEntry(repository, SANDBOX_SCOPE, {
    side: 'buy',
    quantity: '2',
    price: '100',
    orderId: 'ord-fault-62',
    fillId: 'fill-fault-62',
    at: '2026-12-14T03:00:00Z',
    direction: 'long',
    positionId: 'pos-fault-62',
  });
  const position = repository.getPosition(SANDBOX_SCOPE, 'pos-fault-62');
  const throwingEvidence = {
    listOrders() {
      throw new Error('injected evidence failure');
    },
    listFills() {
      throw new Error('injected evidence failure');
    },
    listProtections() {
      throw new Error('injected evidence failure');
    },
  };
  const manager = new ProtectionManager(repository, throwingEvidence);
  assert.throws(
    () =>
      manager.ensure({
        scope: SANDBOX_SCOPE,
        position,
        kind: 'stop_loss',
        trigger_price: '95',
        now: '2026-12-14T03:01:00Z',
        audit: { actor: 'strategy_a', request_id: 'test:trade-issue-62:16' },
      }),
    /injected evidence failure/,
  );
  assert.equal(protectionRows(driver, SANDBOX_SCOPE).length, 0, '故障注入下零写入');

  // 虚拟盘只读查询端口抛错：同步结果为未知态，且一行都不写。
  const { driver: demoDriver, repository: demoRepository } = openScope(DEMO_SCOPE);
  const failingPort = {
    name: 'injected-failing-port',
    writable: false,
    queryOrders() {
      return Promise.reject(new Error('injected query failure'));
    },
    queryFills() {
      return Promise.reject(new Error('injected query failure'));
    },
    queryPositions() {
      return Promise.reject(new Error('injected query failure'));
    },
    queryAccountReport() {
      return Promise.reject(new Error('injected query failure'));
    },
  };
  return runDemoSync({
    scope: DEMO_SCOPE,
    repository: demoRepository,
    query: failingPort,
    now: '2026-12-14T03:30:00Z',
  }).then((result) => {
    assert.equal(result.status, 'unknown');
    assert.equal(result.unknown_state, true);
    assert.equal(result.new_risk_allowed, false);
    assert.equal(result.new_risk_reason_code, 'unknown_state_reconcile_required');
    assert.equal(result.applied.orders, 0);
    assert.equal(result.applied.fills, 0);
    assert.equal(result.applied.positions, 0);
    assert.equal(result.applied.ledger_entries, 0);
    for (const table of ['orders', 'fills', 'positions', 'ledger_entries']) {
      assert.equal(demoDriver.get(`SELECT COUNT(*) AS n FROM ${table}`).n, 0, `${table} 零写入`);
    }
  });
});

// ------------------------------------------------------------------ 用例 9

test('用例 9：重启 —— 关闭后重开、重复回报不重复写', () => {
  const { driver, filePath, repository } = openScope(DEMO_SCOPE);
  seedEntry(repository, DEMO_SCOPE, {
    side: 'buy',
    quantity: '2',
    price: '100',
    orderId: 'ord-restart-62',
    fillId: 'fill-restart-62',
    at: '2026-12-14T03:00:00Z',
    direction: 'long',
    positionId: 'pos-restart-62',
  });
  const position = repository.getPosition(DEMO_SCOPE, 'pos-restart-62');
  const manager = new ProtectionManager(repository, createSqlProtectionEvidence(driver));
  const before = manager.ensure({
    scope: DEMO_SCOPE,
    position,
    kind: 'stop_loss',
    trigger_price: '95',
    now: '2026-12-14T03:01:00Z',
    audit: { actor: 'strategy_a', request_id: 'test:trade-issue-62:17' },
  });
  assert.equal(before.confirmation_source, 'demo_sim');
  driver.close();

  // 重启：重新打开同一个库文件，重复回报不产生第二行、不重复加量。
  const restarted = new SqliteDriver({ filePath });
  restarted.open();
  const repositoryAfter = new TradeRepository(restarted, DEMO_SCOPE);
  const positionAfter = repositoryAfter.getPosition(DEMO_SCOPE, 'pos-restart-62');
  const managerAfter = new ProtectionManager(repositoryAfter, createSqlProtectionEvidence(restarted));
  const after = managerAfter.ensure({
    scope: DEMO_SCOPE,
    position: positionAfter,
    kind: 'stop_loss',
    trigger_price: '95',
    now: '2026-12-14T03:02:00Z',
    audit: { actor: 'strategy_a', request_id: 'test:trade-issue-62:18' },
  });
  assert.equal(after.protection_id, before.protection_id);
  assert.equal(after.quantity, '2.00000000');
  assert.equal(after.created, false);
  const rows = protectionRows(restarted, DEMO_SCOPE);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].quantity, '2.00000000');
  restarted.close();
});

// ------------------------------------------------------------------ 用例 10

test('用例 10：状态三态 —— demo_sim → local_only（虚拟盘文案）、sandbox_sim → local_only、exchange → confirmed', () => {
  const protection = (overrides = {}) => ({
    mode: 'demo',
    account_id: 'acct_issue_62_demo',
    protection_id: 'p-1',
    position_id: 'pos-1',
    kind: 'stop_loss',
    state: 'active',
    quantity: '1',
    trigger_price: '95',
    confirmation_source: 'demo_sim',
    exchange_order_id: null,
    reason_code: null,
    created_at: '2026-12-14T03:00:00Z',
    updated_at: '2026-12-14T03:00:00Z',
    ...overrides,
  });

  const demo = assessProtectionStatus([protection()]);
  assert.equal(demo.status, 'local_only');
  assert.match(demo.detail, /虚拟盘/);
  assert.match(demo.detail, /demo_sim/);
  // 虚拟盘文案不得出现「已由交易所确认」「已确认」。
  assert.doesNotMatch(demo.detail, /已由交易所确认|已确认/);

  const sandbox = assessProtectionStatus([protection({ confirmation_source: 'sandbox_sim' })]);
  assert.equal(sandbox.status, 'local_only');
  assert.match(sandbox.detail, /沙盘本地模拟确认（sandbox_sim）/);

  // `exchange` 只作为用例构造，不落库。
  const exchange = assessProtectionStatus([protection({ confirmation_source: 'exchange' })]);
  assert.equal(exchange.status, 'confirmed');
  assert.match(exchange.detail, /已由交易所确认/);

  // 白名单映射：未知来源不得默认成 local_only。
  const unknownSource = assessProtectionStatus([protection({ confirmation_source: 'mystery' })]);
  assert.equal(unknownSource.status, 'unknown');
  // 其余状态一律 unknown。
  for (const state of ['pending', 'failed', 'canceled', 'triggered']) {
    const assessment = assessProtectionStatus([protection({ state, confirmation_source: 'demo_sim' })]);
    assert.equal(assessment.status, 'unknown', state);
  }
  assert.equal(assessProtectionStatus([]).status, 'unknown');
});

// ------------------------------------------------------------------ 附加

test('附加：虚拟盘路径产出的确认来源只能是 demo_sim，产不出 exchange', () => {
  const { driver, repository } = openScope(DEMO_SCOPE);
  seedEntry(repository, DEMO_SCOPE, {
    side: 'buy',
    quantity: '2',
    price: '100',
    orderId: 'ord-demo-source',
    fillId: 'fill-demo-source',
    at: '2026-12-14T03:00:00Z',
    direction: 'long',
    positionId: 'pos-demo-source',
  });
  const position = repository.getPosition(DEMO_SCOPE, 'pos-demo-source');
  const manager = new ProtectionManager(repository, createSqlProtectionEvidence(driver));
  const outcome = manager.ensure({
    scope: DEMO_SCOPE,
    position,
    kind: 'stop_loss',
    trigger_price: '95',
    now: '2026-12-14T03:01:00Z',
    audit: { actor: 'strategy_a', request_id: 'test:trade-issue-62:19' },
  });
  assert.equal(outcome.confirmation_source, DEMO_PROTECTION_CONFIRMATION_SOURCE);
  assert.equal(outcome.confirmation_source, 'demo_sim');
  const rows = protectionRows(driver, DEMO_SCOPE);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].confirmation_source, 'demo_sim');
  assert.notEqual(rows[0].confirmation_source, 'exchange');
  // 模式中文名：沙盘 / 虚拟盘 / 实盘互不相同。
  assert.equal(MODE_LABELS.sandbox, '沙盘');
  assert.equal(MODE_LABELS.demo, '虚拟盘');
  assert.equal(MODE_LABELS.live, '实盘');
});

test('附加：现货做空与品种不可核实都不建保护（不发单、不写库）', () => {
  const { driver, repository } = openScope(SANDBOX_SCOPE);
  seedEntry(repository, SANDBOX_SCOPE, {
    side: 'sell',
    quantity: '1',
    price: '100',
    orderId: 'ord-spot-short',
    fillId: 'fill-spot-short',
    at: '2026-12-14T03:00:00Z',
    direction: 'short',
    positionId: 'pos-spot-short',
  });
  const position = repository.getPosition(SANDBOX_SCOPE, 'pos-spot-short');
  const manager = new ProtectionManager(repository, createSqlProtectionEvidence(driver));
  const spotShort = manager.ensure({
    scope: SANDBOX_SCOPE,
    position,
    kind: 'stop_loss',
    trigger_price: '105',
    now: '2026-12-14T03:01:00Z',
    audit: { actor: 'strategy_a', request_id: 'test:trade-issue-62:20' },
  });
  assert.equal(spotShort.direction_decision, 'short_not_supported');
  assert.equal(spotShort.direction_reason_code, 'short_not_supported');
  assert.equal(spotShort.created, false);
  assert.equal(protectionRows(driver, SANDBOX_SCOPE).length, 0);
});

test('附加：跨账户作用域同样隔离（同名订单互不可见）', () => {
  const { driver } = openDatabase();
  const repository = new TradeRepository(driver, SANDBOX_SCOPE);
  const other = new TradeRepository(driver, OTHER_SCOPE);
  seedEntry(repository, SANDBOX_SCOPE, {
    side: 'buy',
    quantity: '1',
    price: '100',
    orderId: 'ord-across-accounts',
    fillId: 'fill-across-accounts',
    at: '2026-12-14T03:00:00Z',
    direction: 'long',
    positionId: 'pos-across-accounts',
  });
  assert.equal(repository.listAllOrders(SANDBOX_SCOPE).length, 1);
  assert.equal(other.listAllOrders(OTHER_SCOPE).length, 0);
  assert.equal(other.getOrder(OTHER_SCOPE, 'ord-across-accounts'), undefined);
  assert.throws(
    () => other.getOrder(SANDBOX_SCOPE, 'ord-across-accounts'),
    error => error.code === 'trade_scope_violation',
  );
});
