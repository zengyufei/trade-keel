/**
 * T7 实盘账户只读同步（REQ-T7-02 / #65）领域层验收测试。
 *
 * 覆盖契约 v1 §5 的领域层断言：
 * - A-01 只读端口零写能力；
 * - A-02 四类只读同步（结论一致、不落库）；
 * - A-07 模式 / 账户隔离（跨命名空间拒绝，不降级为查询失败）；
 * - A-08 新鲜度与来源（fail closed）；
 * - A-09 无法识别的仓位（结论未知 + 进入未知清单，不静默丢弃）；
 * - A-10 交叉对账（五条规则各自诊断标签正确）；
 * - A-11 新增风险保持关闭；
 * - A-13 表述边界（运行时文案不含禁用词）。
 *
 * 全部为本地合成数据：无网络、无真实凭证、无任何写入口。
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  LIVE_READ_ONLY_PORT_IS_WRITE_FREE,
  LIVE_SYNC_MAX_DATA_AGE_MS,
  LIVE_SYNC_SNAPSHOT_SOURCE,
  TradeError,
  makeScope,
  runLiveSync,
} from '../dist/trade/index.js';
import {
  FakeLiveReadOnlyQueryPort,
  buildLocalLiveDataset,
} from '../dist/main/live-sync-fixture.js';
import { stripComments } from '../scripts/scan-trade-boundary.mjs';

const SCOPE = makeScope('live', 'acct_live_sync');
const OTHER_SCOPE = makeScope('live', 'acct_live_other');
const OBSERVED_AT = '2026-12-19T00:00:00Z';
const NOW = '2026-12-19T00:00:30Z';

const ACCOUNT_REPORT = {
  entity_id: 'acct_live_sync',
  base_currency: 'USDT',
  total_equity: '1000.00000000',
  fee_total: '0.02985000',
  observed_at: OBSERVED_AT,
  confirmation: 'confirmed',
};

const ACTIVE_ORDER = {
  entity_id: 'live_order_0001',
  client_order_id: 'ord_live_0001',
  instId: 'BTC-USDT',
  side: 'buy',
  order_type: 'limit',
  state: 'partially_filled',
  price: '99.50000000',
  quantity: '1.00000000',
  filled_quantity: '0.40000000',
  average_price: '99.50000000',
  fee_total: '0.01990000',
  currency: 'USDT',
  created_at: '2026-12-18T00:00:00Z',
  updated_at: OBSERVED_AT,
  confirmation: 'confirmed',
};

/** 已终结（`filled`）委托：委托集合必须允许其出现（契约 v1.1 §3.9）。 */
const FILLED_ORDER = {
  entity_id: 'live_order_0002',
  client_order_id: 'ord_live_0002',
  instId: 'BTC-USDT',
  side: 'buy',
  order_type: 'limit',
  state: 'filled',
  price: '99.50000000',
  quantity: '0.20000000',
  filled_quantity: '0.20000000',
  average_price: '99.50000000',
  fee_total: '0.00995000',
  currency: 'USDT',
  created_at: '2026-12-18T00:00:00Z',
  updated_at: OBSERVED_AT,
  confirmation: 'confirmed',
};

const FILL = {
  entity_id: 'live_fill_0001',
  fill_id: 'fill_live_0001',
  client_order_id: 'ord_live_0001',
  instId: 'BTC-USDT',
  side: 'buy',
  quantity: '0.40000000',
  price: '99.50000000',
  fee_rate: '0.00050000',
  fee_amount: '0.01990000',
  fee_currency: 'USDT',
  liquidity: 'taker',
  filled_at: '2026-12-18T00:00:00Z',
  confirmation: 'confirmed',
};

const FILLED_FILL = {
  entity_id: 'live_fill_0002',
  fill_id: 'fill_live_0002',
  client_order_id: 'ord_live_0002',
  instId: 'BTC-USDT',
  side: 'buy',
  quantity: '0.20000000',
  price: '99.50000000',
  fee_rate: '0.00050000',
  fee_amount: '0.00995000',
  fee_currency: 'USDT',
  liquidity: 'maker',
  filled_at: '2026-12-18T00:00:00Z',
  confirmation: 'confirmed',
};

const POSITION = {
  entity_id: 'live_pos_0001',
  position_id: 'pos_live_0001',
  instId: 'BTC-USDT',
  base_ccy: 'BTC',
  quote_ccy: 'USDT',
  ownership: 'strategy',
  direction: 'long',
  state: 'open',
  quantity: '0.60000000',
  average_entry_price: '99.50000000',
  realized_pnl: '0.00000000',
  margin: '59.70000000',
  leverage: '1.00000000',
  opened_at: '2026-12-18T00:00:00Z',
  updated_at: OBSERVED_AT,
  confirmation: 'confirmed',
};

/** 构造一个只读端口：默认给出自洽的四类快照（含一笔已终结委托及其成交），可逐项覆盖。 */
function makePort(overrides = {}) {
  const account = overrides.account ?? ACCOUNT_REPORT;
  const orders = overrides.orders ?? [ACTIVE_ORDER, FILLED_ORDER];
  const fills = overrides.fills ?? [FILL, FILLED_FILL];
  const positions = overrides.positions ?? [POSITION];
  const envelope = {
    mode: overrides.mode ?? SCOPE.mode,
    account_id: overrides.accountId ?? SCOPE.account_id,
    source: overrides.source ?? LIVE_SYNC_SNAPSHOT_SOURCE,
    observed_at: overrides.observedAt ?? OBSERVED_AT,
  };
  return {
    name: 'test-live-readonly-port',
    writable: false,
    queryAccountReport: async () => ({ ...envelope, entities: [account] }),
    queryPositions: async () => ({ ...envelope, entities: positions }),
    queryOrders: async () => ({ ...envelope, entities: orders }),
    queryFills: async () => ({ ...envelope, entities: fills }),
  };
}

function diagnosticsOf(result) {
  return result.unknowns.map(entry => entry.diagnostic);
}

test('A-01 只读端口在类型与运行期都没有写能力', async () => {
  assert.equal(LIVE_READ_ONLY_PORT_IS_WRITE_FREE, true);

  const dataset = buildLocalLiveDataset(SCOPE, OBSERVED_AT);
  const port = new FakeLiveReadOnlyQueryPort(dataset);
  assert.equal(port.writable, false);

  const writeMethodNames = [
    'placeOrder',
    'submitOrder',
    'createOrder',
    'cancelOrder',
    'modifyOrder',
    'ensureProtection',
    'submitIntent',
    'admitIntent',
  ];
  const accesses = [];
  const proxied = new Proxy(port, {
    get(target, property, receiver) {
      if (
        typeof property === 'string' &&
        writeMethodNames.some(name => property.toLowerCase().includes(name.toLowerCase()))
      ) {
        accesses.push(property);
      }
      return Reflect.get(target, property, receiver);
    },
  });

  const result = await runLiveSync({ scope: SCOPE, query: proxied, now: NOW });
  assert.equal(result.status, 'consistent');
  assert.deepEqual(accesses, []);
  for (const name of writeMethodNames) {
    assert.equal(typeof port[name], 'undefined');
  }
});

test('A-02 四类只读同步结论一致且不落库', async () => {
  const port = makePort();
  // v1.1：一致路径必须覆盖一笔已终结（filled）委托及其成交。
  const ordersSnapshot = await port.queryOrders(SCOPE);
  assert.ok(ordersSnapshot.entities.some(order => order.state === 'filled'));
  const result = await runLiveSync({ scope: SCOPE, query: port, now: NOW });
  assert.equal(result.status, 'consistent');
  assert.equal(result.consistent, true);
  assert.equal(result.unknown_state, false);
  assert.equal(result.persisted, false);
  assert.equal(result.rule_checks_evaluated, true);
  assert.deepEqual(result.unknowns, []);
  assert.equal(result.account_report?.total_equity, '1000.00000000');
  assert.equal(result.account_report?.base_currency, 'USDT');
  assert.equal(result.mode, 'live');
  assert.equal(result.account_id, SCOPE.account_id);
});

test('A-11 新增风险保持关闭（一致与未知两种结论）', async () => {
  const consistent = await runLiveSync({ scope: SCOPE, query: makePort(), now: NOW });
  assert.equal(consistent.new_risk_allowed, false);
  assert.equal(consistent.new_risk_reason_code, 'risk_trading_disarmed');

  const unknown = await runLiveSync({
    scope: SCOPE,
    query: makePort({ source: 'demo_fake_confirmed' }),
    now: NOW,
  });
  assert.equal(unknown.status, 'unknown');
  assert.equal(unknown.new_risk_allowed, false);
  assert.equal(unknown.new_risk_reason_code, 'unknown_state_reconcile_required');
  assert.ok(
    ['unknown_state_reconcile_required', 'risk_trading_disarmed'].includes(
      unknown.new_risk_reason_code,
    ),
  );
});

test('A-07 快照命名空间与请求不符时拒绝（不降级为查询失败）', async () => {
  await assert.rejects(
    () => runLiveSync({ scope: SCOPE, query: makePort({ accountId: OTHER_SCOPE.account_id }), now: NOW }),
    error => error instanceof TradeError && error.code === 'trade_scope_violation',
  );
  await assert.rejects(
    () => runLiveSync({ scope: SCOPE, query: makePort({ mode: 'demo' }), now: NOW }),
    error => error instanceof TradeError && error.code === 'trade_scope_violation',
  );
});

test('A-07 端口抛出的命名空间越界原样重抛', async () => {
  const port = {
    name: 'test-live-readonly-port',
    writable: false,
    queryAccountReport: async () => {
      throw new TradeError('trade_scope_violation', '跨账户的读写一律拒绝', {});
    },
    queryPositions: async () => ({ mode: 'live', account_id: SCOPE.account_id, source: LIVE_SYNC_SNAPSHOT_SOURCE, observed_at: OBSERVED_AT, entities: [] }),
    queryOrders: async () => ({ mode: 'live', account_id: SCOPE.account_id, source: LIVE_SYNC_SNAPSHOT_SOURCE, observed_at: OBSERVED_AT, entities: [] }),
    queryFills: async () => ({ mode: 'live', account_id: SCOPE.account_id, source: LIVE_SYNC_SNAPSHOT_SOURCE, observed_at: OBSERVED_AT, entities: [] }),
  };
  await assert.rejects(
    () => runLiveSync({ scope: SCOPE, query: port, now: NOW }),
    error => error instanceof TradeError && error.code === 'trade_scope_violation',
  );
});

test('A-07 非实盘命名空间的读取被拒绝', async () => {
  const demoScope = makeScope('demo', 'acct_live_sync');
  await assert.rejects(
    () => runLiveSync({ scope: demoScope, query: makePort(), now: NOW }),
    error => error instanceof TradeError && error.code === 'trade_invalid_argument',
  );
});

test('A-08 快照超龄、观测时刻在未来、来源不符一律 fail closed', async () => {
  const stale = await runLiveSync({
    scope: SCOPE,
    query: makePort({ observedAt: '2026-12-19T00:00:00Z' }),
    now: '2026-12-19T00:10:00Z',
  });
  assert.equal(stale.status, 'unknown');
  assert.ok(diagnosticsOf(stale).includes('snapshot_stale'));
  assert.equal(stale.persisted, false);

  const future = await runLiveSync({
    scope: SCOPE,
    query: makePort({ observedAt: '2026-12-19T01:00:00Z' }),
    now: NOW,
  });
  assert.equal(future.status, 'unknown');
  assert.ok(diagnosticsOf(future).includes('snapshot_time_invalid'));

  const wrongSource = await runLiveSync({
    scope: SCOPE,
    query: makePort({ source: 'demo_fake_confirmed' }),
    now: NOW,
  });
  assert.equal(wrongSource.status, 'unknown');
  assert.ok(diagnosticsOf(wrongSource).includes('source_not_verified'));
  assert.equal(wrongSource.rule_checks_evaluated, false);
});

test('A-08 最大数据年龄是固定常量，调用方不能放大', () => {
  assert.equal(typeof LIVE_SYNC_MAX_DATA_AGE_MS, 'number');
  assert.ok(LIVE_SYNC_MAX_DATA_AGE_MS > 0);
  assert.notEqual(LIVE_SYNC_MAX_DATA_AGE_MS, 60_000);
});

test('A-09 无法识别的仓位进入未知清单且不被丢弃', async () => {
  const noOwnership = await runLiveSync({
    scope: SCOPE,
    query: makePort({ positions: [{ ...POSITION, ownership: undefined }] }),
    now: NOW,
  });
  assert.equal(noOwnership.status, 'unknown');
  assert.equal(noOwnership.new_risk_reason_code, 'unknown_state_reconcile_required');
  assert.ok(diagnosticsOf(noOwnership).includes('position_ownership_unknown'));
  assert.ok(noOwnership.unknowns.some(entry => entry.entity === 'pos_live_0001'));

  const unparseable = await runLiveSync({
    scope: SCOPE,
    query: makePort({ positions: [{ ...POSITION, quantity: 'not-a-number' }] }),
    now: NOW,
  });
  assert.equal(unparseable.status, 'unknown');
  assert.ok(diagnosticsOf(unparseable).includes('entity_value_unparseable'));
  assert.ok(unparseable.unknowns.some(entry => entry.entity === 'pos_live_0001'));

  const inconsistent = await runLiveSync({
    scope: SCOPE,
    query: makePort({ positions: [{ ...POSITION, quantity: '0.90000000' }] }),
    now: NOW,
  });
  assert.equal(inconsistent.status, 'unknown');
  assert.ok(diagnosticsOf(inconsistent).includes('position_quantity_mismatch'));
  assert.ok(inconsistent.unknowns.some(entry => entry.entity === 'pos_live_0001'));
  assert.equal(inconsistent.rule_checks_evaluated, true);
});

test('A-10 交叉对账五条规则各自给出正确诊断标签', async () => {
  const fillWithoutOrder = await runLiveSync({
    scope: SCOPE,
    query: makePort({ fills: [{ ...FILL, client_order_id: 'ord_live_unknown' }] }),
    now: NOW,
  });
  assert.equal(fillWithoutOrder.status, 'unknown');
  assert.ok(diagnosticsOf(fillWithoutOrder).includes('fill_without_order'));

  const orderQuantity = await runLiveSync({
    scope: SCOPE,
    query: makePort({ orders: [{ ...ACTIVE_ORDER, filled_quantity: '0.50000000' }] }),
    now: NOW,
  });
  assert.equal(orderQuantity.status, 'unknown');
  assert.ok(diagnosticsOf(orderQuantity).includes('order_fill_quantity_mismatch'));

  const positionQuantity = await runLiveSync({
    scope: SCOPE,
    query: makePort({ positions: [{ ...POSITION, quantity: '0.90000000' }] }),
    now: NOW,
  });
  assert.equal(positionQuantity.status, 'unknown');
  assert.ok(diagnosticsOf(positionQuantity).includes('position_quantity_mismatch'));

  const equityConflict = await runLiveSync({
    scope: SCOPE,
    query: makePort({ account: { ...ACCOUNT_REPORT, total_equity: '0.00000000' } }),
    now: NOW,
  });
  assert.equal(equityConflict.status, 'unknown');
  assert.ok(diagnosticsOf(equityConflict).includes('account_report_mismatch'));

  const negativeEquity = await runLiveSync({
    scope: SCOPE,
    query: makePort({ account: { ...ACCOUNT_REPORT, total_equity: '-1.00000000' } }),
    now: NOW,
  });
  assert.equal(negativeEquity.status, 'unknown');
  assert.ok(diagnosticsOf(negativeEquity).includes('account_report_mismatch'));

  const missingReport = await runLiveSync({
    scope: SCOPE,
    query: makePort({ account: { ...ACCOUNT_REPORT, base_currency: undefined } }),
    now: NOW,
  });
  assert.equal(missingReport.status, 'unknown');
  assert.ok(diagnosticsOf(missingReport).includes('account_report_mismatch'));
});

test('A-10 (a) 委托集合含已终结（filled）委托及其成交 → 结论一致，不判 fill_without_order', async () => {
  const result = await runLiveSync({
    scope: SCOPE,
    query: makePort({
      orders: [FILLED_ORDER],
      fills: [FILLED_FILL],
      positions: [{ ...POSITION, quantity: '0.20000000', margin: '19.90000000' }],
      account: { ...ACCOUNT_REPORT, fee_total: '0.00995000' },
    }),
    now: NOW,
  });
  assert.equal(result.status, 'consistent');
  assert.equal(result.consistent, true);
  assert.equal(result.unknown_state, false);
  assert.equal(result.rule_checks_evaluated, true);
  assert.deepEqual(result.unknowns, []);
  assert.equal(diagnosticsOf(result).includes('fill_without_order'), false);
  assert.equal(result.new_risk_allowed, false);
});

test('A-10 (b) 委托集合缺失该已终结委托 → fill_without_order → 结论未知', async () => {
  const result = await runLiveSync({
    scope: SCOPE,
    query: makePort({
      orders: [],
      fills: [FILLED_FILL],
      positions: [{ ...POSITION, quantity: '0.20000000', margin: '19.90000000' }],
      account: { ...ACCOUNT_REPORT, fee_total: '0.00995000' },
    }),
    now: NOW,
  });
  assert.equal(result.status, 'unknown');
  assert.equal(result.unknown_state, true);
  assert.equal(result.rule_checks_evaluated, true);
  assert.ok(diagnosticsOf(result).includes('fill_without_order'));
  assert.equal(result.new_risk_reason_code, 'unknown_state_reconcile_required');
  assert.equal(result.new_risk_allowed, false);
});

test('端口异常按状态未知处理且不记录原始异常文本', async () => {
  const sentinel = 'SENTINEL_CREDENTIAL_LIKE_TEXT_do_not_leak';
  const port = {
    name: 'test-live-readonly-port',
    writable: false,
    queryAccountReport: async () => {
      throw new Error(`boom ${sentinel}`);
    },
    queryPositions: async () => ({ mode: 'live', account_id: SCOPE.account_id, source: LIVE_SYNC_SNAPSHOT_SOURCE, observed_at: OBSERVED_AT, entities: [] }),
    queryOrders: async () => ({ mode: 'live', account_id: SCOPE.account_id, source: LIVE_SYNC_SNAPSHOT_SOURCE, observed_at: OBSERVED_AT, entities: [] }),
    queryFills: async () => ({ mode: 'live', account_id: SCOPE.account_id, source: LIVE_SYNC_SNAPSHOT_SOURCE, observed_at: OBSERVED_AT, entities: [] }),
  };
  const result = await runLiveSync({ scope: SCOPE, query: port, now: NOW });
  assert.equal(result.status, 'unknown');
  assert.deepEqual(diagnosticsOf(result), ['query_failed']);
  assert.equal(JSON.stringify(result).includes(sentinel), false);
  assert.equal(result.new_risk_allowed, false);
});

test('A-13 实盘相关运行时文案不含禁用词', () => {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const files = [
    'src/trade/live-sync.ts',
    'src/main/live-sync-service.ts',
    'src/main/live-sync-fixture.ts',
  ];
  const forbidden = ['托管', '自动下单', '实盘执行', '自动交易'];
  for (const file of files) {
    const runtime = stripComments(fs.readFileSync(path.join(root, file), 'utf8'));
    for (const word of forbidden) {
      assert.equal(
        runtime.includes(word),
        false,
        `${file} 的运行时文案出现禁用词 ${word}`,
      );
    }
  }
});
