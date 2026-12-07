/**
 * 本地模拟撮合的固定样本逐项复算（#27 验收条件第 1 条）。
 *
 * 固定样本的每一项（数量 / 价格 / 费用 / 滑点 / 部分成交）都在下面写死期望值，
 * 可以手工复算；同一输入重复运行必须**逐字节一致**。
 */

import assert from 'node:assert/strict';
import test from 'node:test';

import { matchSandboxOrder } from '../dist/trade/index.js';

const INSTRUMENT = {
  instId: 'BTC-USDT',
  base_ccy: 'BTC',
  quote_ccy: 'USDT',
  tick_size: '0.01',
  lot_size: '0.001',
  min_qty: '0.001',
  maker_fee_rate: '0.0002',
  taker_fee_rate: '0.0005',
};

const BASE_REQUEST = {
  client_order_id: 'ord-fixed-0001',
  instId: 'BTC-USDT',
  side: 'buy',
  order_type: 'limit',
  limit_price: '100.00',
  quantity: '1.0005',
  reference_price: '99.50',
  slippage_rate: '0.001',
  matched_at: '2026-12-07T00:00:00Z',
};

test('固定样本 A：限价买入 + 两片部分成交，逐项复算', () => {
  const result = matchSandboxOrder(
    {
      ...BASE_REQUEST,
      fill_plan: [
        { quantity: '0.400', price_offset_rate: '0' },
        { quantity: '0.600', price_offset_rate: '0.001' },
      ],
    },
    INSTRUMENT,
  );

  // 委托数量向下取交易单位：1.0005 → 1.000
  assert.equal(result.requested_quantity, '1.00000000');
  assert.equal(result.limit_price, '100.00000000');
  assert.equal(result.order_state, 'filled');
  assert.equal(result.filled_quantity, '1.00000000');
  assert.equal(result.remaining_quantity, '0.00000000');
  assert.equal(result.total_fee, '0.04983000');
  assert.equal(result.average_price, '99.66000000');

  assert.equal(result.fills.length, 2);

  // 第一片：99.50 × 1 × 1.001 = 99.5995 → 向上取 tick = 99.60
  const first = result.fills[0];
  assert.equal(first.fill_id, 'ord-fixed-0001-f001');
  assert.equal(first.quantity, '0.40000000');
  assert.equal(first.price, '99.60000000');
  assert.equal(first.notional, '39.84000000');
  assert.equal(first.fee_rate, '0.00050000');
  assert.equal(first.fee_amount, '0.01992000');
  assert.equal(first.fee_currency, 'USDT');
  assert.equal(first.liquidity, 'taker');

  // 第二片：99.50 × 1.001 × 1.001 = 99.6990995 → 向上取 tick = 99.70
  const second = result.fills[1];
  assert.equal(second.fill_id, 'ord-fixed-0001-f002');
  assert.equal(second.quantity, '0.60000000');
  assert.equal(second.price, '99.70000000');
  assert.equal(second.notional, '59.82000000');
  assert.equal(second.fee_amount, '0.02991000');

  // 费用合计：0.019920 + 0.029910 = 0.049830
  assert.equal(result.total_fee, '0.04983000');
});

test('固定样本 B：市价卖出 + 滑点向下，逐项复算', () => {
  const result = matchSandboxOrder(
    {
      client_order_id: 'ord-fixed-0002',
      instId: 'BTC-USDT',
      side: 'sell',
      order_type: 'market',
      quantity: '0.500',
      reference_price: '99.50',
      slippage_rate: '0.001',
      matched_at: '2026-12-07T00:01:00Z',
    },
    INSTRUMENT,
  );
  // 99.50 × (1 - 0.001) = 99.4005 → 向下取 tick = 99.40
  assert.equal(result.fills.length, 1);
  assert.equal(result.fills[0].price, '99.40000000');
  assert.equal(result.fills[0].notional, '49.70000000');
  assert.equal(result.fills[0].fee_amount, '0.02485000');
  assert.equal(result.average_price, '99.40000000');
  assert.equal(result.order_state, 'filled');
});

test('固定样本 C：成交计划只覆盖一部分 → partially_filled，余量不补', () => {
  const result = matchSandboxOrder(
    {
      ...BASE_REQUEST,
      client_order_id: 'ord-fixed-0003',
      fill_plan: [{ quantity: '0.250' }],
    },
    INSTRUMENT,
  );
  assert.equal(result.order_state, 'partially_filled');
  assert.equal(result.filled_quantity, '0.25000000');
  assert.equal(result.remaining_quantity, '0.75000000');
  assert.equal(result.fills.length, 1);
  assert.equal(result.fills[0].notional, '24.90000000');
  assert.equal(result.fills[0].fee_amount, '0.01245000');
});

test('固定样本 D：限价不足以覆盖含滑点市价 → 不成交，保持 open', () => {
  const result = matchSandboxOrder(
    {
      ...BASE_REQUEST,
      client_order_id: 'ord-fixed-0004',
      limit_price: '99.00',
    },
    INSTRUMENT,
  );
  assert.equal(result.order_state, 'open');
  assert.equal(result.fills.length, 0);
  assert.equal(result.filled_quantity, '0.00000000');
  assert.equal(result.remaining_quantity, '1.00000000');
  assert.equal(result.average_price, null);
});

test('固定样本 E：卖单限价优于市价 → 按市价成交（价格改善）', () => {
  const result = matchSandboxOrder(
    {
      client_order_id: 'ord-fixed-0005',
      instId: 'BTC-USDT',
      side: 'sell',
      order_type: 'limit',
      limit_price: '99.00',
      quantity: '0.500',
      reference_price: '99.50',
      slippage_rate: '0',
      matched_at: '2026-12-07T00:02:00Z',
    },
    INSTRUMENT,
  );
  assert.equal(result.order_state, 'filled');
  assert.equal(result.fills[0].price, '99.50000000');
  assert.equal(result.limit_price, '99.00000000');
});

test('跳过不可成交片后，成交 ID 仍对应原计划片', () => {
  const result = matchSandboxOrder(
    {
      ...BASE_REQUEST,
      client_order_id: 'ord-fixed-0006',
      limit_price: '100.15',
      quantity: '0.012',
      reference_price: '100',
      fill_plan: [
        { quantity: '0.004' },
        { quantity: '0.004', price_offset_rate: '0.002' },
        { quantity: '0.004' },
      ],
    },
    INSTRUMENT,
  );
  assert.equal(result.order_state, 'partially_filled');
  assert.equal(result.remaining_quantity, '0.00400000');
  assert.deepEqual(
    result.fills.map(({ fill_id, slice_index, price }) => ({ fill_id, slice_index, price })),
    [
      { fill_id: 'ord-fixed-0006-f001', slice_index: 0, price: '100.10000000' },
      { fill_id: 'ord-fixed-0006-f003', slice_index: 2, price: '100.10000000' },
    ],
  );
});

test('均价可从各片舍入后的名义额复算', () => {
  const result = matchSandboxOrder(
    {
      ...BASE_REQUEST,
      quantity: '1',
      reference_price: '1.00000001',
      slippage_rate: '0',
      fill_plan: [{ quantity: '0.5' }, { quantity: '0.5' }],
    },
    { ...INSTRUMENT, tick_size: '0.00000001' },
  );
  assert.deepEqual(result.fills.map((fill) => fill.notional), ['0.50000001', '0.50000001']);
  assert.equal(result.average_price, '1.00000002');
});

test('拒绝非 UTC 或日历时间无效的 matched_at', () => {
  for (const matched_at of [
    '2026-12-07',
    '2026-12-07T00:00:00',
    '2026-12-07T08:00:00+08:00',
    '2026-02-29T00:00:00Z',
    '2026-12-07T24:00:00Z',
    '2026-12-07T00:00:00Z\n',
  ]) {
    assert.throws(
      () => matchSandboxOrder({ ...BASE_REQUEST, matched_at }, INSTRUMENT),
      (error) => error.code === 'trade_invalid_argument' && error.detail.field === 'matched_at',
      JSON.stringify(matched_at),
    );
  }
});

test('有效的 UTC 小数秒时间原样进入撮合结果和成交', () => {
  const matched_at = '2028-02-29T23:59:59.123456Z';
  const result = matchSandboxOrder({ ...BASE_REQUEST, matched_at }, INSTRUMENT);
  assert.equal(result.matched_at, matched_at);
  assert.equal(result.fills[0].filled_at, matched_at);
});

test('缺省成交计划允许全额撮合，显式空计划拒绝撮合', () => {
  const defaultResult = matchSandboxOrder(BASE_REQUEST, INSTRUMENT);
  assert.equal(defaultResult.order_state, 'filled');
  assert.equal(defaultResult.fills.length, 1);
  assert.throws(
    () => matchSandboxOrder({ ...BASE_REQUEST, fill_plan: [] }, INSTRUMENT),
    (error) => error.code === 'trade_invalid_argument' && error.detail.field === 'fill_plan',
  );
});

test('撮合是纯函数：同一输入重复运行逐字节一致', () => {
  const request = {
    ...BASE_REQUEST,
    fill_plan: [
      { quantity: '0.400', price_offset_rate: '0' },
      { quantity: '0.600', price_offset_rate: '0.001' },
    ],
  };
  const first = JSON.stringify(matchSandboxOrder(request, INSTRUMENT));
  for (let index = 0; index < 50; index += 1) {
    assert.equal(JSON.stringify(matchSandboxOrder(request, INSTRUMENT)), first);
  }
});

test('撮合拒绝非法输入：数量低于最小量 / 计划超出 / 参数不完整', () => {
  assert.throws(
    () =>
      matchSandboxOrder(
        { ...BASE_REQUEST, quantity: '0.0005' },
        INSTRUMENT,
      ),
    (error) => error.code === 'trade_below_min_qty',
  );
  assert.throws(
    () =>
      matchSandboxOrder(
        { ...BASE_REQUEST, fill_plan: [{ quantity: '2.000' }] },
        INSTRUMENT,
      ),
    (error) => error.code === 'trade_fill_plan_mismatch',
  );
  assert.throws(
    () =>
      matchSandboxOrder(
        { ...BASE_REQUEST },
        { ...INSTRUMENT, lot_size: '' },
      ),
    (error) => error.code === 'trade_instrument_incomplete',
  );
});
