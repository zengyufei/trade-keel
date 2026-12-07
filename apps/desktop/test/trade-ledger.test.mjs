/**
 * 持仓与已实现账本（契约 §4 / §7）。
 *
 * 关键不变量：
 * - **未实现盈亏不写入已实现账**：开仓后账本里只有手续费，没有 realized_pnl；
 * - 账本只追加：没有 update / delete 入口，重复标识直接拒绝。
 */

import assert from 'node:assert/strict';
import test from 'node:test';

import {
  AppendOnlyLedger,
  Decimal,
  applyFillToPosition,
  buildDepositEntry,
  buildFeeEntry,
  buildFundingFeeEntry,
  buildWithdrawalEntry,
  unrealizedPnl,
} from '../dist/trade/index.js';

function fill(overrides = {}) {
  return {
    fill_id: 'fill-1',
    client_order_id: 'ord-1',
    instId: 'BTC-USDT',
    side: 'buy',
    quantity: '0.400',
    price: '99.60',
    notional: '39.84000000',
    fee_rate: '0.00050000',
    fee_amount: '0.01992000',
    fee_currency: 'USDT',
    liquidity: 'taker',
    filled_at: '2026-12-07T00:00:00Z',
    slice_index: 0,
    ...overrides,
  };
}

const OPTIONS = {
  position_id: 'pos-1',
  base_ccy: 'BTC',
  quote_ccy: 'USDT',
  updated_at: '2026-12-07T00:00:00Z',
};

test('开仓：建立多头持仓，未实现盈亏现算且不入账', () => {
  const application = applyFillToPosition(undefined, fill(), OPTIONS);
  assert.equal(application.opened, true);
  assert.equal(application.closed, false);
  assert.equal(application.position.direction, 'long');
  assert.equal(application.position.state, 'open');
  assert.equal(application.position.quantity.toString(), '0.40000000');
  assert.equal(application.position.average_entry_price.toString(), '99.60000000');
  assert.equal(application.position.realized_pnl.toString(), '0.00000000');

  // 未实现盈亏：按标记价现算，不写进已实现账。
  assert.equal(unrealizedPnl(application.position, Decimal.parse('100')).toString(), '0.16000000');

  const ledger = new AppendOnlyLedger();
  ledger.append(buildFeeEntry(fill()));
  assert.equal(ledger.entries().length, 1);
  assert.equal(ledger.entries()[0].entry_type, 'fee');
  assert.equal(ledger.entries()[0].amount, '-0.01992000');
  assert.equal(ledger.totalByType('realized_pnl').toString(), '0.00000000');
});

test('加仓：按名义额加权均价', () => {
  const first = applyFillToPosition(undefined, fill(), OPTIONS);
  const second = applyFillToPosition(
    first.position,
    fill({ fill_id: 'fill-2', quantity: '0.600', price: '99.70', notional: '59.82000000' }),
    OPTIONS,
  );
  assert.equal(second.position.quantity.toString(), '1.00000000');
  assert.equal(second.position.average_entry_price.toString(), '99.66000000');
  assert.equal(second.realized_pnl.toString(), '0.00000000');
});

test('平仓：结转已实现盈亏并把仓位置为 closed', () => {
  const first = applyFillToPosition(undefined, fill(), OPTIONS);
  const close = applyFillToPosition(
    first.position,
    fill({
      fill_id: 'fill-2',
      side: 'sell',
      quantity: '0.400',
      price: '99.70',
      notional: '39.88000000',
      fee_amount: '0.01994000',
    }),
    OPTIONS,
  );
  assert.equal(close.closed_quantity.toString(), '0.40000000');
  assert.equal(close.realized_pnl.toString(), '0.04000000');
  assert.equal(close.position.state, 'closed');
  assert.equal(close.position.quantity.toString(), '0.00000000');
  assert.equal(close.position.realized_pnl.toString(), '0.04000000');
  assert.equal(unrealizedPnl(close.position, Decimal.parse('120')).toString(), '0.00000000');
});

test('部分平仓：剩余数量保留，状态进入 closing', () => {
  const first = applyFillToPosition(undefined, fill(), OPTIONS);
  const partial = applyFillToPosition(
    first.position,
    fill({ fill_id: 'fill-2', side: 'sell', quantity: '0.100', price: '100.00' }),
    OPTIONS,
  );
  assert.equal(partial.closed_quantity.toString(), '0.10000000');
  assert.equal(partial.realized_pnl.toString(), '0.04000000');
  assert.equal(partial.position.state, 'closing');
  assert.equal(partial.position.quantity.toString(), '0.30000000');
});

test('反手：反向数量超过持仓时翻转为新方向仓位', () => {
  const first = applyFillToPosition(undefined, fill(), OPTIONS);
  const flip = applyFillToPosition(
    first.position,
    fill({ fill_id: 'fill-2', side: 'sell', quantity: '0.600', price: '99.70' }),
    OPTIONS,
  );
  assert.equal(flip.closed_quantity.toString(), '0.40000000');
  assert.equal(flip.position.direction, 'short');
  assert.equal(flip.position.quantity.toString(), '0.20000000');
  assert.equal(flip.position.average_entry_price.toString(), '99.70000000');
  assert.equal(flip.position.realized_pnl.toString(), '0.04000000');
});

test('账本：资金费、入金、出金与净额', () => {
  const ledger = new AppendOnlyLedger();
  ledger.append(buildFeeEntry(fill()));
  ledger.append(
    buildFundingFeeEntry({
      entry_id: 'led-funding-1',
      currency: 'USDT',
      amount: '0.35000000',
      occurred_at: '2026-12-07T00:00:00Z',
      instId: 'BTC-USDT',
    }),
  );
  ledger.append(
    buildDepositEntry({
      entry_id: 'led-deposit-1',
      currency: 'USDT',
      amount: '100.00000000',
      occurred_at: '2026-12-07T00:00:00Z',
    }),
  );
  ledger.append(
    buildWithdrawalEntry({
      entry_id: 'led-withdraw-1',
      currency: 'USDT',
      amount: '20.00000000',
      occurred_at: '2026-12-07T00:00:00Z',
    }),
  );

  assert.equal(ledger.totalByType('fee').toString(), '-0.01992000');
  assert.equal(ledger.totalByType('funding_fee').toString(), '-0.35000000');
  assert.equal(ledger.totalByType('deposit').toString(), '100.00000000');
  assert.equal(ledger.totalByType('withdrawal').toString(), '-20.00000000');
  assert.equal(ledger.net().toString(), '79.63008000');
});

test('账本：只追加，重复标识拒绝', () => {
  const ledger = new AppendOnlyLedger();
  ledger.append(buildFeeEntry(fill()));
  assert.throws(
    () => ledger.append(buildFeeEntry(fill())),
    (error) => error.code === 'trade_duplicate_id',
  );
  assert.equal(ledger.entries().length, 1);
});
