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
