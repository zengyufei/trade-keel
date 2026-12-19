/**
 * 虚拟盘只读同步的**本地合成**快照（#197 接线用）。
 *
 * fake-only 口径：数据全部在本文件内合成，**不连 API/外网、不读环境变量或真实凭证**；
 * 形状与 #61 `FakeDemoDataset` 一致（只放本地合成数据）。
 *
 * 数值口径刻意保持自洽（订单已成交数量 = 成交数量、订单手续费 = 成交手续费合计、
 * 账户手续费 = 成交手续费合计、持仓数量 = 成交回放数量），以便同步走**一致**路径。
 */

import type {
  FakeDemoDataset,
  ExchangeConfirmedAccountReport,
  ExchangeConfirmedFill,
  ExchangeConfirmedOrder,
  ExchangeConfirmedPosition,
} from '../trade/demo-sync';
import type { TradeScope } from '../trade/modes';

const INSTRUMENT = 'BTC-USDT';
const PRICE = '99.50000000';
const QUANTITY = '0.40000000';
const FEE_AMOUNT = '0.01990000';

/** 合成一个命名空间的虚拟盘已确认快照（观测时刻由调用方给出，保证新鲜度可判）。 */
export function buildLocalDemoDataset(scope: TradeScope, observedAt: string): FakeDemoDataset {
  const order: ExchangeConfirmedOrder = {
    entity_id: 'demo_order_local_0001',
    client_order_id: 'ord_demo_local_0001',
    instId: INSTRUMENT,
    side: 'buy',
    order_type: 'limit',
    state: 'filled',
    price: PRICE,
    quantity: QUANTITY,
    filled_quantity: QUANTITY,
    average_price: PRICE,
    fee_total: FEE_AMOUNT,
    currency: 'USDT',
    created_at: observedAt,
    updated_at: observedAt,
    confirmation: 'confirmed',
  };
  const fill: ExchangeConfirmedFill = {
    entity_id: 'demo_fill_local_0001',
    fill_id: 'fill_demo_local_0001',
    client_order_id: order.client_order_id,
    instId: INSTRUMENT,
    side: 'buy',
    quantity: QUANTITY,
    price: PRICE,
    fee_rate: '0.00050000',
    fee_amount: FEE_AMOUNT,
    fee_currency: 'USDT',
    liquidity: 'taker',
    filled_at: observedAt,
    confirmation: 'confirmed',
  };
  const position: ExchangeConfirmedPosition = {
    entity_id: 'demo_position_local_0001',
    position_id: 'pos_demo_local_0001',
    instId: INSTRUMENT,
    base_ccy: 'BTC',
    quote_ccy: 'USDT',
    ownership: 'strategy',
    direction: 'long',
    state: 'open',
    quantity: QUANTITY,
    average_entry_price: PRICE,
    realized_pnl: '0',
    margin: '0',
    leverage: '1',
    opened_at: observedAt,
    updated_at: observedAt,
    confirmation: 'confirmed',
  };
  const accountReport: ExchangeConfirmedAccountReport = {
    entity_id: scope.account_id,
    base_currency: 'USDT',
    total_equity: '1000.00000000',
    fee_total: FEE_AMOUNT,
    observed_at: observedAt,
    confirmation: 'confirmed',
  };
  return {
    mode: scope.mode,
    account_id: scope.account_id,
    observed_at: observedAt,
    orders: [order],
    fills: [fill],
    positions: [position],
    account_report: accountReport,
  };
}
