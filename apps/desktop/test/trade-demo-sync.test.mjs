/**
 * T6 虚拟盘只读同步与重连对账（REQ-T6-03 / #61）验收测试。
 *
 * 覆盖契约 v1 的验收矩阵：
 * 1. 虚拟盘 → 本地最终一致；
 * 2. 重连后重新取得完整快照 → 一致；
 * 3. 未知态 fail-closed（来源 / 新鲜度 / 字段 / 不可解析 / 无法识别 / 不一致 / 查询失败）；
 * 4. 超时只查单 / 查成交，零重发；
 * 5. 幂等（重复同步不新增行、不放大持仓与风险）；
 * 6. 跨作用域隔离（读写一律拒绝，账本互不污染）；
 * 7. 哨兵脱敏（注入端口抛出的原文与不可信自由文本都不进入结果）；
 * 8. 保护 / 退出计划 / 风险阈值只读不变。
 *
 * 全部为本地 fake 数据，无网络、无真实凭证、无下单 / 撤单。
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { SqliteDriver, migrateUp } from '../dist/storage/index.js';
import {
  DEMO_SYNC_MAX_DATA_AGE_MS,
  DEMO_SYNC_SNAPSHOT_SOURCE,
  FakeDemoReadOnlyQueryPort,
  TradeRepository,
  evaluateSyncRiskGate,
  makeScope,
  recoverAfterRestart,
  resolveTimedOutOrder,
  runDemoSync,
} from '../dist/trade/index.js';

const SCOPE = makeScope('demo', 'acct_demo_sync');
const OTHER_SCOPE = makeScope('demo', 'acct_demo_other');
const OBSERVED_AT = '2026-12-19T00:00:00Z';
const NOW = '2026-12-19T00:00:30Z';
// 形似凭证的哨兵：既用于「端口抛出的原文」，也用于「快照里的实体标识」。
const SENTINEL = 'sk-live-9f3a2b7c1d2e';

const tempDirs = [];

test.after(() => {
  for (const directory of tempDirs) {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

function openDatabase() {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'tk-demo-sync-'));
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

// ------------------------------------------------------------------ 合成数据

function buildDataset(scope = SCOPE, tag = '1') {
  return {
    mode: scope.mode,
    account_id: scope.account_id,
    observed_at: OBSERVED_AT,
    orders: [
      {
        entity_id: `exchange_order_000${tag}`,
        client_order_id: `ord_sync_00000${tag}`,
        instId: 'BTC-USDT',
        side: 'buy',
        order_type: 'limit',
        state: 'filled',
        price: '99.50000000',
        quantity: '0.40000000',
        filled_quantity: '0.40000000',
        average_price: '99.50000000',
        fee_total: '0.01990000',
        currency: 'USDT',
        created_at: '2026-12-18T23:59:00Z',
        updated_at: OBSERVED_AT,
        confirmation: 'confirmed',
      },
    ],
    fills: [
      {
        entity_id: `exchange_fill_000${tag}`,
        fill_id: `fill_sync_00000${tag}`,
        client_order_id: `ord_sync_00000${tag}`,
        instId: 'BTC-USDT',
        side: 'buy',
        quantity: '0.40000000',
        price: '99.50000000',
        fee_rate: '0.00050000',
        fee_amount: '0.01990000',
        fee_currency: 'USDT',
        liquidity: 'taker',
        filled_at: OBSERVED_AT,
        confirmation: 'confirmed',
      },
    ],
    positions: [
      {
        entity_id: `exchange_position_000${tag}`,
        position_id: `pos_sync_00000${tag}`,
        instId: 'BTC-USDT',
        base_ccy: 'BTC',
        quote_ccy: 'USDT',
        ownership: 'strategy',
        direction: 'long',
        state: 'open',
        quantity: '0.40000000',
        average_entry_price: '99.50000000',
        realized_pnl: '0',
        margin: '0',
        leverage: '1',
        opened_at: OBSERVED_AT,
        updated_at: OBSERVED_AT,
        confirmation: 'confirmed',
      },
    ],
    account_report: {
      entity_id: scope.account_id,
      base_currency: 'USDT',
      total_equity: '1000.00000000',
      fee_total: '0.01990000',
      observed_at: OBSERVED_AT,
      confirmation: 'confirmed',
    },
  };
}

/**
 * 可编排的只读端口：来源、观测时刻、各类实体都能单独破坏，
 * 用于把「未知」矩阵逐条打出来。
 */
function makePort(options = {}) {
  const dataset = buildDataset(options.scope ?? SCOPE, options.tag ?? '1');
  const source = options.source ?? DEMO_SYNC_SNAPSHOT_SOURCE;
  const observedAt = options.observed_at ?? dataset.observed_at;
  const orders = options.orders ?? dataset.orders;
  const fills = options.fills ?? dataset.fills;
  const positions = options.positions ?? dataset.positions;
  const account = options.account_report ?? dataset.account_report;
  const mode = options.mode ?? dataset.mode;
  const accountId = options.account_id ?? dataset.account_id;
  const snapshot = entities => ({
    mode,
    account_id: accountId,
    source,
    observed_at: observedAt,
    entities,
  });
  const fail = () => {
    throw new Error(`query failed: ${SENTINEL}`);
  };
  return {
    name: 'test-demo-readonly-port',
    writable: false,
    queryOrders() {
      if (options.throw_on_query) fail();
      return Promise.resolve(snapshot(orders));
    },
    queryFills() {
      if (options.throw_on_query) fail();
      return Promise.resolve(snapshot(fills));
    },
    queryPositions() {
      if (options.throw_on_query) fail();
      return Promise.resolve(snapshot(positions));
    },
    queryAccountReport() {
      if (options.throw_on_query) fail();
      return Promise.resolve(snapshot([account]));
    },
  };
}

/** 带写方法计数的端口：任何「重发」都会让计数非零。 */
function makeSpyPort(options = {}) {
  const calls = { submitOrder: 0, cancelOrder: 0 };
  const base = makePort(options);
  return {
    calls,
    port: {
      ...base,
      submitOrder() {
        calls.submitOrder += 1;
        throw new Error('不应发生：只读端口不得提交订单');
      },
      cancelOrder() {
        calls.cancelOrder += 1;
        throw new Error('不应发生：只读端口不得撤单');
      },
    },
  };
}

function assertUnknownState(result) {
  assert.equal(result.status, 'unknown');
  assert.equal(result.consistent, false);
  assert.equal(result.unknown_state, true);
  assert.equal(result.new_risk_allowed, false);
  assert.equal(result.new_risk_reason_code, 'unknown_state_reconcile_required');
  assert.equal(result.applied.orders, 0);
  assert.equal(result.applied.fills, 0);
  assert.equal(result.applied.positions, 0);
  assert.equal(result.applied.ledger_entries, 0);
  assert.equal(result.applied.updated, 0);
  assert.equal(result.applied.skipped_duplicates, 0);
  assert.ok(result.unknowns.length > 0);
  const gate = evaluateSyncRiskGate(result, true);
  assert.equal(gate.allowed, false);
  assert.equal(gate.reason_code, 'unknown_state_reconcile_required');
}

function assertLedgerEmpty(repository, scope) {
  assert.equal(repository.listOrders(scope).length, 0);
  assert.equal(repository.listFills(scope).length, 0);
  assert.equal(repository.listPositions(scope).length, 0);
  assert.equal(repository.listLedgerEntries(scope).length, 0);
}

function diagnostics(result) {
  return result.unknowns.map(entry => entry.diagnostic);
}

const sync = (repository, query = makePort()) =>
  runDemoSync({ scope: SCOPE, repository, query, now: NOW });

function assertDiagnostic(result, diagnostic, entity) {
  assertUnknownState(result);
  assert.ok(
    result.unknowns.some(
      row => row.diagnostic === diagnostic && (entity === undefined || row.entity === entity),
    ),
    `期望诊断 ${diagnostic}${entity === undefined ? '' : `（${entity}）`}，实际 ${result.unknowns
      .map(row => `${row.diagnostic}（${row.entity}）`)
      .join(',')}`,
  );
}

// ------------------------------------------------------------------ 用例

test('虚拟盘 → 本地最终一致：订单 / 成交 / 持仓 / 账本落库且 T2 对账无未知', async () => {
  const { driver, repository } = openScope(SCOPE);
  const dataset = buildDataset();

  const result = await runDemoSync({
    scope: SCOPE,
    repository,
    query: makePort(),
    now: NOW,
  });

  assert.equal(result.status, 'consistent');
  assert.equal(result.unknown_state, false);
  assert.deepEqual(result.unknowns, []);
  assert.equal(result.new_risk_allowed, false);
  assert.equal(result.new_risk_reason_code, 'risk_trading_disarmed');
  assert.equal(result.applied.orders, 1);
  assert.equal(result.applied.fills, 1);
  assert.equal(result.applied.positions, 1);
  assert.equal(result.applied.ledger_entries, 1);

  const orders = repository.listOrders(SCOPE);
  assert.equal(orders.length, 1);
  assert.equal(orders[0].exchange_order_id, dataset.orders[0].entity_id);
  assert.equal(orders[0].state, 'filled');
  assert.equal(orders[0].filled_quantity, '0.40000000');
  assert.equal(orders[0].price, '99.50000000');

  const fills = repository.listFills(SCOPE);
  assert.equal(fills.length, 1);
  assert.equal(fills[0].fill_id, dataset.fills[0].fill_id);
  assert.equal(fills[0].notional, '39.80000000');
  assert.equal(fills[0].fee_amount, '0.01990000');

  const positions = repository.listPositions(SCOPE);
  assert.equal(positions.length, 1);
  assert.equal(positions[0].position_id, dataset.positions[0].position_id);
  assert.equal(positions[0].quantity, '0.40000000');
  assert.equal(positions[0].ownership, 'strategy');

  const ledger = repository.listLedgerEntries(SCOPE);
  assert.equal(ledger.length, 1);
  assert.equal(ledger[0].entry_type, 'fee');
  assert.equal(ledger[0].amount, '-0.01990000');
  assert.equal(ledger[0].reference_id, dataset.fills[0].fill_id);

  // T2 对账口径：本地与虚拟盘一致 → 没有被破坏的不变量。
  const report = recoverAfterRestart(driver, SCOPE);
  assert.equal(report.unknown_state, false);
  assert.deepEqual(report.unknowns, []);
});

test('重连一致：重新取得完整快照后重复同步不新增行、不放大持仓与风险', async () => {
  const { repository } = openScope(SCOPE);

  const first = await runDemoSync({ scope: SCOPE, repository, query: makePort(), now: NOW });
  assert.equal(first.status, 'consistent');

  // 重连：换一个端口实例（重新取得完整快照），同一份证据。
  const second = await runDemoSync({ scope: SCOPE, repository, query: makePort(), now: NOW });
  assert.equal(second.status, 'consistent');
  assert.equal(second.unknown_state, false);
  assert.equal(second.applied.orders, 0);
  assert.equal(second.applied.fills, 0);
  assert.equal(second.applied.positions, 0);
  assert.equal(second.applied.ledger_entries, 0);
  assert.equal(second.applied.skipped_duplicates, 3);
  assert.equal(second.applied.updated, 0);

  assert.equal(repository.listOrders(SCOPE).length, 1);
  assert.equal(repository.listFills(SCOPE).length, 1);
  assert.equal(repository.listPositions(SCOPE).length, 1);
  assert.equal(repository.listLedgerEntries(SCOPE).length, 1);
  // 持仓数量没有被放大。
  assert.equal(repository.listPositions(SCOPE)[0].quantity, '0.40000000');
  assert.equal(repository.listFills(SCOPE)[0].quantity, '0.40000000');
});

test('未知态 fail-closed：来源 / 新鲜度 / 字段 / 不可解析 / 无法识别 / 不一致 / 查询失败', async () => {
  const cases = [
    {
      name: '来源不是已验证的虚拟盘只读来源',
      options: { source: 'demo_unverified' },
      diagnostic: 'source_not_verified',
    },
    {
      name: '快照超龄',
      options: { observed_at: '2026-12-18T23:50:00Z' },
      diagnostic: 'snapshot_stale',
    },
    {
      name: '快照观测时刻不可解析',
      options: { observed_at: 'not-a-time' },
      diagnostic: 'snapshot_time_invalid',
    },
    {
      name: '查询失败',
      options: { throw_on_query: true },
      diagnostic: 'query_failed',
    },
    {
      name: '实体未标记为已确认',
      options: {
        orders: [{ ...buildDataset().orders[0], confirmation: 'unconfirmed' }],
      },
      diagnostic: 'entity_not_confirmed',
    },
    {
      name: '实体缺少必填字段',
      options: {
        orders: [{ ...buildDataset().orders[0], quantity: undefined }],
      },
      diagnostic: 'entity_field_missing',
    },
    {
      name: '实体字段取值不可解析',
      options: {
        orders: [{ ...buildDataset().orders[0], quantity: 'abc' }],
      },
      diagnostic: 'entity_value_unparseable',
    },
    {
      name: '实体无法识别',
      options: {
        orders: [{ ...buildDataset().orders[0], instId: 'NOT-AN-INSTRUMENT' }],
      },
      diagnostic: 'entity_not_recognized',
    },
    {
      name: '订单已成交数量与成交明细不一致',
      options: {
        orders: [{ ...buildDataset().orders[0], filled_quantity: '0.50000000' }],
      },
      diagnostic: 'order_fill_quantity_mismatch',
    },
    {
      name: '持仓数量无法由已确认成交复算',
      options: {
        positions: [{ ...buildDataset().positions[0], quantity: '0.50000000' }],
      },
      diagnostic: 'position_quantity_mismatch',
    },
    {
      name: '虚拟盘回报与已确认成交明细不一致',
      options: {
        account_report: { ...buildDataset().account_report, fee_total: '0.02000000' },
      },
      diagnostic: 'account_report_mismatch',
    },
    {
      name: '成交无法归属到已知订单',
      options: {
        orders: [],
        positions: [],
      },
      diagnostic: 'fill_without_order',
    },
  ];

  for (const testCase of cases) {
    const { repository } = openScope(SCOPE);
    const result = await runDemoSync({
      scope: SCOPE,
      repository,
      query: makePort(testCase.options),
      now: NOW,
    });
    assertUnknownState(result);
    assert.ok(
      diagnostics(result).includes(testCase.diagnostic),
      `${testCase.name}：期望诊断 ${testCase.diagnostic}，实际 ${diagnostics(result).join(',')}`,
    );
    // fail-closed：一行都不能写。
    assertLedgerEmpty(repository, SCOPE);
  }
});

test('本地与虚拟盘不一致：本地已终结订单未被完整快照确认 → 未知', async () => {
  const { repository } = openScope(SCOPE);
  repository.ensureOrderIntent(SCOPE, 'intent_demo_acct_demo_sync_abcdef01', '{"source":"test"}', '2026-12-18T00:00:00Z');
  repository.insertOrder(SCOPE, {
    mode: SCOPE.mode,
    account_id: SCOPE.account_id,
    client_order_id: 'ord_local_only',
    intent_id: 'intent_demo_acct_demo_sync_abcdef01',
    exchange_order_id: 'exchange_local_only',
    instId: 'BTC-USDT',
    side: 'buy',
    order_type: 'limit',
    state: 'filled',
    price: '99.50000000',
    quantity: '0.40000000',
    filled_quantity: '0.40000000',
    average_price: '99.50000000',
    fee_total: '0.01990000',
    currency: 'USDT',
    reason_code: null,
    created_at: '2026-12-18T00:00:00Z',
    updated_at: '2026-12-18T00:00:00Z',
  });

  const result = await runDemoSync({ scope: SCOPE, repository, query: makePort(), now: NOW });
  assertUnknownState(result);
  assert.ok(diagnostics(result).includes('local_order_not_confirmed'));
});

test('正常中间态只报告不标未知：本地推进中的订单未出现在完整快照里', async () => {
  const { repository } = openScope(SCOPE);
  repository.ensureOrderIntent(SCOPE, 'intent_demo_acct_demo_sync_abcdef02', '{"source":"test"}', '2026-12-18T00:00:00Z');
  repository.insertOrder(SCOPE, {
    mode: SCOPE.mode,
    account_id: SCOPE.account_id,
    client_order_id: 'ord_local_pending',
    intent_id: 'intent_demo_acct_demo_sync_abcdef02',
    exchange_order_id: null,
    instId: 'BTC-USDT',
    side: 'buy',
    order_type: 'limit',
    state: 'open',
    price: '99.50000000',
    quantity: '0.40000000',
    filled_quantity: '0',
    average_price: null,
    fee_total: '0',
    currency: 'USDT',
    reason_code: null,
    created_at: '2026-12-18T00:00:00Z',
    updated_at: '2026-12-18T00:00:00Z',
  });

  const result = await runDemoSync({ scope: SCOPE, repository, query: makePort(), now: NOW });
  assert.equal(result.status, 'consistent');
  assert.equal(result.unknown_state, false);
  assert.ok(result.pending.includes('local_active_order_not_confirmed'));
});

test('超时只查单 / 查成交，零重发', async () => {
  const { repository } = openScope(SCOPE);
  const spy = makeSpyPort();

  const resolved = await resolveTimedOutOrder(SCOPE, 'ord_sync_000001', spy.port, NOW);
  assert.equal(resolved.resolution, 'confirmed');
  assert.equal(resolved.filled_quantity, '0.40000000');
  assert.equal(resolved.order_state, 'filled');
  assert.equal(resolved.unknown, null);

  const result = await runDemoSync({ scope: SCOPE, repository, query: spy.port, now: NOW });
  assert.equal(result.status, 'consistent');

  // 端口上不存在写入口；即便存在也一次都没被调用。
  assert.equal(spy.calls.submitOrder, 0);
  assert.equal(spy.calls.cancelOrder, 0);
  // 出货的 fake 只读端口本身就没有下单 / 撤单方法（重发在类型层面不存在）。
  const shipped = new FakeDemoReadOnlyQueryPort(buildDataset());
  assert.equal(shipped.submitOrder, undefined);
  assert.equal(shipped.cancelOrder, undefined);
  assert.equal(shipped.writable, false);
});

test('跨作用域隔离：读写一律拒绝，两个命名空间的账本互不污染', async () => {
  const { driver, repository } = openScope(SCOPE);
  const otherRepository = new TradeRepository(driver, OTHER_SCOPE);

  // 1) 仓储绑定的是另一个命名空间 → 拒绝。
  await assert.rejects(
    () => runDemoSync({ scope: SCOPE, repository: otherRepository, query: makePort(), now: NOW }),
    error => error.code === 'trade_scope_violation',
  );

  // 2) 端口返回的是另一个命名空间的快照 → 拒绝。
  await assert.rejects(
    () =>
      runDemoSync({
        scope: SCOPE,
        repository,
        query: makePort({ account_id: OTHER_SCOPE.account_id }),
        now: NOW,
      }),
    error => error.code === 'trade_scope_violation',
  );

  // 3) 两个命名空间各写各的，互不可见。
  await runDemoSync({ scope: SCOPE, repository, query: makePort(), now: NOW });
  await runDemoSync({
    scope: OTHER_SCOPE,
    repository: otherRepository,
    query: makePort({ scope: OTHER_SCOPE, tag: '2' }),
    now: NOW,
  });

  assert.equal(repository.listOrders(SCOPE).length, 1);
  assert.equal(repository.listFills(SCOPE).length, 1);
  assert.equal(repository.listPositions(SCOPE).length, 1);
  assert.equal(otherRepository.listOrders(OTHER_SCOPE).length, 1);
  assert.equal(otherRepository.listFills(OTHER_SCOPE).length, 1);
  assert.equal(otherRepository.listPositions(OTHER_SCOPE).length, 1);

  assert.equal(repository.listOrders(SCOPE)[0].client_order_id, 'ord_sync_000001');
  assert.equal(otherRepository.listOrders(OTHER_SCOPE)[0].client_order_id, 'ord_sync_000002');
  assert.equal(repository.listPositions(SCOPE)[0].position_id, 'pos_sync_000001');
  assert.equal(otherRepository.listPositions(OTHER_SCOPE)[0].position_id, 'pos_sync_000002');
});

test('哨兵脱敏：注入端口抛出的原文与不可信自由文本都不进入结果', async () => {
  const { repository } = openScope(SCOPE);

  const failed = await runDemoSync({
    scope: SCOPE,
    repository,
    query: makePort({ throw_on_query: true }),
    now: NOW,
  });
  assertUnknownState(failed);
  const failedText = JSON.stringify(failed);
  assert.ok(!failedText.includes(SENTINEL));
  assert.ok(!failedText.includes('sk-live'));

  const poisoned = await runDemoSync({
    scope: SCOPE,
    repository,
    query: makePort({
      orders: [
        {
          ...buildDataset().orders[0],
          entity_id: SENTINEL,
          client_order_id: SENTINEL,
          note: SENTINEL,
        },
      ],
    }),
    now: NOW,
  });
  assertUnknownState(poisoned);
  const poisonedText = JSON.stringify(poisoned);
  assert.ok(!poisonedText.includes(SENTINEL));
  assert.ok(!poisonedText.includes('sk-live'));
  assert.equal(poisoned.unknowns[0].entity, 'invalid');
  assertLedgerEmpty(repository, SCOPE);
});

test('保护 / 退出计划 / 风险阈值只读：同步不写也不改', async () => {
  const { repository } = openScope(SCOPE);

  // 先同步一次，让持仓行存在（保护 / 退出计划都外键指向持仓）。
  const first = await runDemoSync({ scope: SCOPE, repository, query: makePort(), now: NOW });
  assert.equal(first.status, 'consistent');

  repository.upsertProtection(SCOPE, {
    mode: SCOPE.mode,
    account_id: SCOPE.account_id,
    protection_id: 'prot_sync_000001',
    position_id: 'pos_sync_000001',
    kind: 'stop_loss',
    state: 'active',
    quantity: '0.40000000',
    trigger_price: '95.00000000',
    confirmation_source: 'sandbox_sim',
    exchange_order_id: null,
    reason_code: null,
    created_at: '2026-12-18T00:00:00Z',
    updated_at: '2026-12-18T00:00:00Z',
  });
  repository.upsertExitPlan(SCOPE, {
    mode: SCOPE.mode,
    account_id: SCOPE.account_id,
    exit_plan_id: 'exit_sync_000001',
    position_id: 'pos_sync_000001',
    state: 'draft',
    target_price: '110.00000000',
    planned_fraction: '1.00000000',
    time_limit_at: null,
    created_at: '2026-12-18T00:00:00Z',
    updated_at: '2026-12-18T00:00:00Z',
  });
  repository.upsertRiskState(SCOPE, {
    mode: SCOPE.mode,
    account_id: SCOPE.account_id,
    base_equity: '1000.00000000',
    ratio: '0.02000000',
    total_equity: '1000.00000000',
    realized_pnl: '0',
    net_deposit: '1000.00000000',
    day_reserved: '0',
    swing_reserved: '0',
    day_anchor: '2026-12-19',
    week_anchor: '2026-12-14',
    high_water: '1000.00000000',
    halt_flags: 'risk_daily_stop',
    updated_at: '2026-12-18T00:00:00Z',
  });

  const protectionsBefore = repository.listProtections(SCOPE);
  const plansBefore = repository.listExitPlans(SCOPE);
  const riskBefore = repository.getRiskState(SCOPE);

  const result = await runDemoSync({ scope: SCOPE, repository, query: makePort(), now: NOW });
  assert.equal(result.status, 'consistent');

  assert.deepEqual(repository.listProtections(SCOPE), protectionsBefore);
  assert.deepEqual(repository.listExitPlans(SCOPE), plansBefore);
  assert.deepEqual(repository.getRiskState(SCOPE), riskBefore);
  assert.equal(repository.getRiskState(SCOPE).halt_flags, 'risk_daily_stop');
});

// ------------------------------------------------------------------ 返工回归用例

function seedOrder(repository, dataset, overrides = {}) {
  const order = dataset.orders[0];
  const intentId = overrides.intent_id ?? 'intent_seed_demo_sync';
  repository.ensureOrderIntent(SCOPE, intentId, '{"source":"seed"}', order.created_at);
  repository.insertOrder(SCOPE, {
    mode: SCOPE.mode,
    account_id: SCOPE.account_id,
    client_order_id: order.client_order_id,
    intent_id: intentId,
    exchange_order_id: order.entity_id,
    instId: order.instId,
    side: order.side,
    order_type: order.order_type,
    state: order.state,
    price: order.price,
    quantity: order.quantity,
    filled_quantity: order.filled_quantity,
    average_price: order.average_price,
    fee_total: order.fee_total,
    currency: order.currency,
    reason_code: null,
    created_at: order.created_at,
    updated_at: order.updated_at,
    ...overrides,
  });
}

function seedFill(repository, dataset, overrides = {}) {
  const fill = dataset.fills[0];
  repository.appendFill(SCOPE, {
    mode: SCOPE.mode,
    account_id: SCOPE.account_id,
    fill_id: fill.fill_id,
    client_order_id: fill.client_order_id,
    instId: fill.instId,
    side: fill.side,
    quantity: fill.quantity,
    price: fill.price,
    notional: '39.80000000',
    fee_rate: fill.fee_rate,
    fee_amount: fill.fee_amount,
    fee_currency: fill.fee_currency,
    liquidity: fill.liquidity,
    filled_at: fill.filled_at,
    ...overrides,
  });
}

test('A1 信封缺 entities：四类快照一律 unknown，不得降级为空快照', async () => {
  const { repository } = openScope(SCOPE);
  const base = makePort();
  const strip = async call => {
    const { entities, ...rest } = await call();
    return rest;
  };
  const port = {
    ...base,
    queryOrders: () => strip(base.queryOrders),
    queryFills: () => strip(base.queryFills),
    queryPositions: () => strip(base.queryPositions),
    queryAccountReport: () => strip(base.queryAccountReport),
  };

  const result = await sync(repository, port);
  assertUnknownState(result);
  assert.deepEqual(
    result.unknowns.map(row => [row.diagnostic, row.entity]).sort(),
    [
      ['entity_field_missing', 'account'],
      ['entity_field_missing', 'fills'],
      ['entity_field_missing', 'orders'],
      ['entity_field_missing', 'positions'],
    ],
  );
  assertLedgerEmpty(repository, SCOPE);
});

test('A2 账户回报缺 entities / 非数组：unknown 且不进入写入闸门，applied 全 0', async () => {
  const base = makePort();
  for (const entities of [undefined, 'not-an-array', { 0: buildDataset().account_report }]) {
    const { repository } = openScope(SCOPE);
    const port = {
      ...base,
      queryAccountReport: async () => {
        const envelope = await base.queryAccountReport();
        if (entities === undefined) {
          const { entities: _drop, ...rest } = envelope;
          return rest;
        }
        return { ...envelope, entities };
      },
    };
    const result = await sync(repository, port);
    assertDiagnostic(result, 'entity_field_missing', 'account');
    assertLedgerEmpty(repository, SCOPE);
  }
});

test('C1 成交同号内容变化：幂等分支比对比对不可变字段 → fill_content_conflict，不报一致', async () => {
  const { repository } = openScope(SCOPE);
  const first = await sync(repository);
  assert.equal(first.status, 'consistent');

  const changed = buildDataset();
  changed.fills[0].fee_amount = '0.05000000';
  changed.account_report.fee_total = '0.05000000';
  const result = await sync(
    repository,
    makePort({
      fills: changed.fills,
      account_report: changed.account_report,
    }),
  );
  assertDiagnostic(result, 'fill_content_conflict', changed.fills[0].fill_id);
  // 本地已有成交与账本保持原值（append-only，不被静默改写）。
  assert.equal(repository.listFills(SCOPE)[0].fee_amount, '0.01990000');
  assert.equal(repository.listLedgerEntries(SCOPE)[0].amount, '-0.01990000');
  assert.equal(repository.listOrders(SCOPE)[0].fee_total, '0.01990000');
});

test('C2 订单手续费变化与成交不符：order_fee_mismatch，不得就地更新成自相矛盾', async () => {
  const { repository } = openScope(SCOPE);
  const first = await sync(repository);
  assert.equal(first.status, 'consistent');

  const changed = buildDataset();
  changed.orders[0].fee_total = '0.05000000';
  const result = await sync(repository, makePort({ orders: changed.orders }));
  assertDiagnostic(result, 'order_fee_mismatch', changed.orders[0].client_order_id);
  assert.equal(
    repository.listOrders(SCOPE)[0].fee_total,
    '0.01990000',
    '未知态下订单不得被就地更新',
  );
  assert.equal(repository.listFills(SCOPE)[0].fee_amount, '0.01990000');
  assert.equal(repository.listLedgerEntries(SCOPE)[0].amount, '-0.01990000');
});

test('D2 本地 1001 条成交：最旧 1000 条之外的未确认成交必须被读到 → local_fill_not_confirmed', async () => {
  const { driver, repository } = openScope(SCOPE);
  const bulkOrderId = 'ord_bulk_0001';
  const baseMs = Date.parse('2026-12-18T23:00:00Z');
  const stamp = index => new Date(baseMs + index * 1000).toISOString().replace('.000Z', 'Z');
  const total = 1001;

  repository.ensureOrderIntent(SCOPE, 'intent_bulk_demo_sync', '{"source":"seed"}', stamp(0));
  repository.insertOrder(SCOPE, {
    mode: SCOPE.mode,
    account_id: SCOPE.account_id,
    client_order_id: bulkOrderId,
    intent_id: 'intent_bulk_demo_sync',
    exchange_order_id: 'exchange_bulk_0001',
    instId: 'BTC-USDT',
    side: 'buy',
    order_type: 'limit',
    state: 'partially_filled',
    price: '100.00000000',
    quantity: '0.00002000',
    filled_quantity: '0.00001000',
    average_price: '100.00000000',
    fee_total: '0.00000000',
    currency: 'USDT',
    reason_code: null,
    created_at: '2026-12-18T22:00:00Z',
    updated_at: OBSERVED_AT,
  });
  const localFill = index => ({
    mode: SCOPE.mode,
    account_id: SCOPE.account_id,
    fill_id: `fill_bulk_${String(index).padStart(4, '0')}`,
    client_order_id: bulkOrderId,
    instId: 'BTC-USDT',
    side: 'buy',
    quantity: '0.00000001',
    price: '100.00000000',
    notional: '0.00000100',
    fee_rate: '0.00000000',
    fee_amount: '0.00000000',
    fee_currency: 'USDT',
    liquidity: 'taker',
    filled_at: stamp(index),
  });
  repository.writeTransaction(() => {
    for (let index = 0; index < total; index += 1) {
      repository.appendFill(SCOPE, localFill(index));
    }
  });
  assert.equal(repository.listFills(SCOPE, { limit: 1000 }).length, 1000, '分页入口仍按上限截断（未放宽）');
  assert.equal(repository.listAllFills(SCOPE).length, 1001);

  // 虚拟盘确认了最旧的 1000 条；最新一条（第 1001 行）不在完整快照内。
  const snapshotFills = [];
  for (let index = 0; index < 1000; index += 1) {
    const row = localFill(index);
    snapshotFills.push({
      entity_id: `exf_bulk_${String(index).padStart(4, '0')}`,
      fill_id: row.fill_id,
      client_order_id: bulkOrderId,
      instId: 'BTC-USDT',
      side: 'buy',
      quantity: row.quantity,
      price: row.price,
      fee_rate: row.fee_rate,
      fee_amount: row.fee_amount,
      fee_currency: 'USDT',
      liquidity: 'taker',
      filled_at: row.filled_at,
      confirmation: 'confirmed',
    });
  }
  const snapshotOrder = {
    entity_id: 'exchange_bulk_0001',
    client_order_id: bulkOrderId,
    instId: 'BTC-USDT',
    side: 'buy',
    order_type: 'limit',
    state: 'partially_filled',
    price: '100.00000000',
    quantity: '0.00002000',
    filled_quantity: '0.00001000',
    average_price: '100.00000000',
    fee_total: '0.00000000',
    currency: 'USDT',
    created_at: '2026-12-18T22:00:00Z',
    updated_at: OBSERVED_AT,
    confirmation: 'confirmed',
  };
  const port = makePort({
    orders: [snapshotOrder],
    fills: snapshotFills,
    positions: [],
    account_report: {
      entity_id: SCOPE.account_id,
      base_currency: 'USDT',
      total_equity: '1000.00000000',
      fee_total: '0.00000000',
      observed_at: OBSERVED_AT,
      confirmation: 'confirmed',
    },
  });

  const result = await sync(repository, port);
  assertDiagnostic(result, 'local_fill_not_confirmed', 'fill_bulk_1000');
  assert.equal(repository.listAllFills(SCOPE).length, 1001);
  assert.equal(repository.listPositions(SCOPE).length, 0);
  // 触达分页上限的输入不得被当作一致；本地补读全量后仓库仍保留全量证据。
  assert.equal(repository.listLedgerEntries(SCOPE).length, 0);
  assert.equal(recoverAfterRestart(driver, SCOPE).unknown_state, true);
});

test('O1 幂等跳过分支校验并补齐成对手续费账本条目；金额不一致判 unknown', async () => {
  // 1) 本地已有成交但缺成对账本条目 → 修复补齐，账本与成交费用重新对上。
  {
    const { driver, repository } = openScope(SCOPE);
    const dataset = buildDataset();
    seedOrder(repository, dataset);
    seedFill(repository, dataset);
    assert.equal(recoverAfterRestart(driver, SCOPE).unknown_state, true, '修复前违反 T2 不变量 6');

    const result = await sync(repository);
    assert.equal(result.status, 'consistent');
    assert.equal(result.applied.fills, 0);
    assert.equal(result.applied.ledger_entries, 1);
    assert.equal(result.applied.positions, 1);
    assert.equal(result.applied.skipped_duplicates, 2);
    assert.equal(repository.listLedgerEntries(SCOPE).length, 1);
    assert.equal(repository.listLedgerEntries(SCOPE)[0].entry_id, `${dataset.fills[0].fill_id}-fee`);
    assert.equal(repository.listLedgerEntries(SCOPE)[0].amount, '-0.01990000');
    const report = recoverAfterRestart(driver, SCOPE);
    assert.equal(report.unknown_state, false);
    assert.deepEqual(report.unknowns, []);
  }

  // 2) 成对账本条目存在但金额不一致 → ledger_fee_mismatch，applied 全 0。
  {
    const { repository } = openScope(SCOPE);
    const dataset = buildDataset();
    seedOrder(repository, dataset);
    seedFill(repository, dataset);
    repository.appendLedgerEntry(SCOPE, {
      mode: SCOPE.mode,
      account_id: SCOPE.account_id,
      entry_id: `${dataset.fills[0].fill_id}-fee`,
      entry_type: 'fee',
      amount: '-0.05000000',
      currency: 'USDT',
      instId: 'BTC-USDT',
      reference_id: dataset.fills[0].fill_id,
      occurred_at: dataset.fills[0].filled_at,
      created_at: dataset.fills[0].filled_at,
    });

    const result = await sync(repository);
    assertDiagnostic(result, 'ledger_fee_mismatch', `${dataset.fills[0].fill_id}-fee`);
    assert.equal(repository.listPositions(SCOPE).length, 0, '未知态不得写入持仓');
    assert.equal(repository.listLedgerEntries(SCOPE)[0].amount, '-0.05000000');
  }

  // 3) 账本里有孤立的额外手续费条目 → T2 不变量 6 总量不一致 → ledger_fee_mismatch。
  {
    const { repository } = openScope(SCOPE);
    assert.equal((await sync(repository)).status, 'consistent');
    repository.appendLedgerEntry(SCOPE, {
      mode: SCOPE.mode,
      account_id: SCOPE.account_id,
      entry_id: 'ledger_orphan_fee',
      entry_type: 'fee',
      amount: '-0.01000000',
      currency: 'USDT',
      instId: 'BTC-USDT',
      reference_id: null,
      occurred_at: OBSERVED_AT,
      created_at: OBSERVED_AT,
    });

    const result = await sync(repository);
    assertDiagnostic(result, 'ledger_fee_mismatch', 'ledger');
    assert.equal(repository.listLedgerEntries(SCOPE).length, 2);
  }
});

test('O2 T2 不变量 2 / 3：生效保护无成交、保护数量超过持仓 → unknown 且只读不改', async () => {
  // 不变量 3：保护数量 0.6 > 持仓数量 0.4。
  {
    const { repository } = openScope(SCOPE);
    assert.equal((await sync(repository)).status, 'consistent');
    repository.upsertProtection(SCOPE, {
      mode: SCOPE.mode,
      account_id: SCOPE.account_id,
      protection_id: 'prot_sync_exceeds',
      position_id: 'pos_sync_000001',
      kind: 'stop_loss',
      state: 'active',
      quantity: '0.60000000',
      trigger_price: '95.00000000',
      confirmation_source: 'sandbox_sim',
      exchange_order_id: null,
      reason_code: null,
      created_at: '2026-12-18T00:00:00Z',
      updated_at: '2026-12-18T00:00:00Z',
    });
    const before = repository.listProtections(SCOPE);

    const result = await sync(repository);
    assertDiagnostic(result, 'protection_exceeds_position', 'prot_sync_exceeds');
    assert.deepEqual(repository.listProtections(SCOPE), before);
  }

  // 不变量 2：ETH 策略持仓有生效保护但没有任何成交。
  {
    const { repository } = openScope(SCOPE);
    repository.upsertPosition(SCOPE, {
      mode: SCOPE.mode,
      account_id: SCOPE.account_id,
      position_id: 'pos_eth_no_fills',
      instId: 'ETH-USDT',
      base_ccy: 'ETH',
      quote_ccy: 'USDT',
      ownership: 'strategy',
      direction: 'long',
      state: 'open',
      quantity: '0.10000000',
      average_entry_price: '2000.00000000',
      realized_pnl: '0',
      margin: '0',
      leverage: '1',
      opened_at: OBSERVED_AT,
      updated_at: OBSERVED_AT,
    });
    repository.upsertProtection(SCOPE, {
      mode: SCOPE.mode,
      account_id: SCOPE.account_id,
      protection_id: 'prot_eth_no_fills',
      position_id: 'pos_eth_no_fills',
      kind: 'stop_loss',
      state: 'active',
      quantity: '0.10000000',
      trigger_price: '1900.00000000',
      confirmation_source: 'sandbox_sim',
      exchange_order_id: null,
      reason_code: null,
      created_at: '2026-12-18T00:00:00Z',
      updated_at: '2026-12-18T00:00:00Z',
    });
    const ethPosition = {
      entity_id: 'exchange_position_eth',
      position_id: 'pos_eth_no_fills',
      instId: 'ETH-USDT',
      base_ccy: 'ETH',
      quote_ccy: 'USDT',
      ownership: 'strategy',
      direction: 'long',
      state: 'open',
      quantity: '0.10000000',
      average_entry_price: '2000.00000000',
      realized_pnl: '0',
      margin: '0',
      leverage: '1',
      opened_at: OBSERVED_AT,
      updated_at: OBSERVED_AT,
      confirmation: 'confirmed',
    };
    const dataset = buildDataset();
    const port = makePort({ positions: [dataset.positions[0], ethPosition] });
    const beforeProtections = repository.listProtections(SCOPE);
    const beforePositions = repository.listPositions(SCOPE);

    const result = await sync(repository, port);
    assertDiagnostic(result, 'protection_without_fills', 'pos_eth_no_fills');
    assert.deepEqual(repository.listProtections(SCOPE), beforeProtections);
    assert.deepEqual(repository.listPositions(SCOPE), beforePositions);
  }
});

test('O3 新鲜度上限固定为 60s 常量：调用方传入放大参数无效，超龄仍 unknown', async () => {
  assert.equal(DEMO_SYNC_MAX_DATA_AGE_MS, 60_000);
  const { repository } = openScope(SCOPE);
  const staleAt = '2026-12-18T23:58:00Z';
  const result = await runDemoSync({
    scope: SCOPE,
    repository,
    query: makePort({ observed_at: staleAt }),
    now: NOW,
    max_data_age_ms: 86_400_000,
  });
  assertDiagnostic(result, 'snapshot_stale');
  assertLedgerEmpty(repository, SCOPE);

  const resolved = await resolveTimedOutOrder(
    SCOPE,
    'ord_sync_000001',
    makePort({ observed_at: staleAt }),
    NOW,
  );
  assert.equal(resolved.resolution, 'unknown');
  assert.equal(resolved.unknown.diagnostic, 'snapshot_stale');
  assert.equal(resolveTimedOutOrder.length, 4, '不得再暴露最大数据年龄入参');
});

test('O4 端口作用域拒绝统一为 trade_scope_violation，不得降级为 query_failed', async () => {
  const { repository } = openScope(SCOPE);
  const otherPort = new FakeDemoReadOnlyQueryPort(buildDataset(OTHER_SCOPE, '2'));
  await assert.rejects(
    () => sync(repository, otherPort),
    error => error.code === 'trade_scope_violation',
  );
  assertLedgerEmpty(repository, SCOPE);

  await assert.rejects(
    () => resolveTimedOutOrder(SCOPE, 'ord_sync_000001', otherPort, NOW),
    error => error.code === 'trade_scope_violation',
  );
});
