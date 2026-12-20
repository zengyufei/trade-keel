/**
 * 模式与账户标识（REQ-T2-19 / REQ-G-04）。
 *
 * 两条硬口径：
 * 1. 三种模式的展示互不相同，且只有 sandbox 有本地模拟执行入口；
 * 2. 切换模式后按新命名空间重新读取，不残留上一模式的订单 / 持仓。
 */

import assert from 'node:assert/strict';
import test from 'node:test';

import {
  TRADING_MODES,
  TradeRepository,
  describeModeAccount,
  makeScope,
  readModeSnapshot,
} from '../dist/trade/index.js';
import { withReplayDatabase } from './replay-helpers.mjs';

const MODES = [...TRADING_MODES];

function seedNamespace(driver, mode) {
  const scope = makeScope(mode, `acct_${mode}_view`);
  const repository = new TradeRepository(driver, scope);
  repository.upsertTradingAccount(scope, {
    mode,
    account_id: scope.account_id,
    display_name: `${mode} 展示账户`,
    venue: mode === 'sandbox' ? 'sandbox_sim' : 'okx',
    connection_state: mode === 'sandbox' ? 'connected' : 'disabled',
    base_currency: 'USDT',
    created_at: '2026-12-08T00:00:00Z',
    updated_at: '2026-12-08T00:00:00Z',
  });
  const clientOrderId = 'cli_shared_order_0001';
  repository.ensureOrderIntent(scope, `intent_${mode}_order_0001`, '{"source":"sandbox_sim"}', '2026-12-08T00:00:00Z');
  repository.insertOrder(scope, {
    mode,
    account_id: scope.account_id,
    client_order_id: clientOrderId,
    intent_id: `intent_${mode}_order_0001`,
    exchange_order_id: null,
    instId: 'BTC-USDT',
    side: 'buy',
    order_type: 'market',
    state: 'filled',
    price: '100000.00',
    quantity: '0.00100000',
    filled_quantity: '0.00100000',
    average_price: '100000.00',
    fee_total: '0.05000000',
    currency: 'USDT',
    reason_code: null,
    created_at: '2026-12-08T00:00:00Z',
    updated_at: '2026-12-08T00:00:00Z',
  });
  repository.upsertPosition(scope, {
    mode,
    account_id: scope.account_id,
    position_id: `pos-${clientOrderId}`,
    instId: 'BTC-USDT',
    base_ccy: 'BTC',
    quote_ccy: 'USDT',
    ownership: 'strategy',
    direction: 'long',
    state: 'open',
    quantity: '0.00100000',
    average_entry_price: '100000.00000000',
    realized_pnl: '0.00000000',
    margin: '100.00000000',
    leverage: '1.00000000',
    opened_at: '2026-12-08T00:00:00Z',
    updated_at: '2026-12-08T00:00:00Z',
  });
  return scope;
}

test('三模式标识互不相同，且只有沙盘有本地模拟执行入口', () => {
  const identities = MODES.map(mode =>
    describeModeAccount({ scope: makeScope(mode, `acct_${mode}_local`) }),
  );
  const labels = identities.map(identity => identity.mode_label);
  assert.equal(new Set(labels).size, 3, `三模式中文名必须互不相同：${labels.join('/')}`);

  const executable = identities.filter(identity => identity.executable).map(identity => identity.mode);
  assert.deepEqual(executable, ['sandbox'], '只有沙盘有本地模拟执行入口');
  for (const identity of identities) {
    assert.ok(identity.badge_text.includes(identity.mode_label));
    // 命名空间标签：模式中文名 + 账户号长度，不含账户号内容（契约 §2 L6）。
    assert.ok(identity.namespace.includes(identity.mode_label));
    assert.ok(identity.namespace.includes('acct#'));
    assert.equal(identity.namespace.includes(identity.account_id), false);
    if (identity.mode !== 'sandbox') {
      assert.equal(identity.connection_state, 'disabled', `${identity.mode} 本阶段不可交易`);
      assert.ok(identity.execution_label.includes('仅展示'));
    }
  }
});

test('切换模式后按新命名空间重新读取，不残留上一模式的订单 / 持仓', () => {
  withReplayDatabase(({ driver }) => {
    const scopes = MODES.map(mode => seedNamespace(driver, mode));

    for (const scope of scopes) {
      const repository = new TradeRepository(driver, scope);
      const snapshot = readModeSnapshot(repository, scope);
      assert.equal(snapshot.orders.length, 1, `${scope.mode} 应读到自己的订单`);
      assert.equal(snapshot.positions.length, 1, `${scope.mode} 应读到自己的持仓`);
      for (const order of snapshot.orders) {
        assert.equal(order.mode, scope.mode);
        assert.equal(order.account_id, scope.account_id);
      }
      for (const position of snapshot.positions) {
        assert.equal(position.mode, scope.mode);
        assert.equal(position.account_id, scope.account_id);
      }
    }

    // 同一 client_order_id 在三个命名空间各存一份，互不可见、互不覆盖。
    const counts = scopes.map(scope =>
      new TradeRepository(driver, scope).listOrders(scope).length,
    );
    assert.deepEqual(counts, [1, 1, 1]);

    // 反复切换：每次重新读取都只看到本命名空间的数据。
    for (let round = 0; round < 3; round += 1) {
      for (const scope of scopes) {
        const repository = new TradeRepository(driver, scope);
        const snapshot = readModeSnapshot(repository, scope);
        assert.equal(snapshot.orders.length, 1);
        assert.equal(snapshot.scope.mode, scope.mode);
      }
    }
  });
});

test('跨命名空间读取被仓储拒绝（不能借切换读到别的模式）', () => {
  withReplayDatabase(({ driver }) => {
    const sandbox = makeScope('sandbox', 'acct_cross_a');
    const demo = makeScope('demo', 'acct_cross_a');
    const repository = new TradeRepository(driver, sandbox);
    assert.throws(
      () => readModeSnapshot(repository, demo),
      error => error.code === 'trade_scope_violation',
    );
  });
});
