/**
 * 实盘只读同步的**本地合成**账户数据（#65 接线用）。
 *
 * fake-only 口径：数据全部在本文件内合成，**不连网、不读环境变量、不读任何凭证文件**；
 * 端口上**没有**任何写方法（类型层面就不存在写入口）。
 *
 * 数值口径刻意保持自洽，以便同步走**一致**路径：
 * - 委托已成交数量 = 其关联成交数量之和；
 * - 策略持仓数量 = 该标的净买入数量；
 * - 账户权益 ≥ 持仓保证金合计 + 委托集合未成交占用。
 *
 * 委托集合覆盖两种情形（契约 v1.1 §3.9）：一笔**活动**委托（`partially_filled`）
 * 与其成交，以及一笔**已终结**委托（`filled`）与其成交 —— 使一致路径真实覆盖
 * 「已终结委托的成交」不再被误判为 `fill_without_order`。
 *
 * 与 #61 的虚拟盘合成数据**完全独立**：不共享类型、不共享常量、不互相引用。
 */

import { TradeError } from '../trade/errors';
import {
  LIVE_SYNC_SNAPSHOT_SOURCE,
  type LiveAccountReport,
  type LiveFill,
  type LiveOrder,
  type LivePosition,
  type LiveReadOnlyQueryPort,
  type LiveSnapshot,
} from '../trade/live-sync';
import { makeScope, scopeEquals, type TradeScope } from '../trade/modes';

const INSTRUMENT = 'BTC-USDT';
const PRICE = '99.50000000';
const QUANTITY = '1.00000000';
const FILLED_QUANTITY = '0.40000000';
const TERMINATED_QUANTITY = '0.20000000';
const POSITION_QUANTITY = '0.60000000';
const FEE_AMOUNT = '0.01990000';
const TERMINATED_FEE_AMOUNT = '0.00995000';
const TOTAL_FEE_AMOUNT = '0.02985000';
const MARGIN = '59.70000000';
const EQUITY = '1000.00000000';

const FROZEN_LIVE_FACT_TIME = '2026-01-01T00:00:00Z';

export const LOCAL_LIVE_ORDER_ID = 'ord_live_local_0001';
export const LOCAL_LIVE_FILL_ID = 'fill_live_local_0001';
export const LOCAL_LIVE_TERMINATED_ORDER_ID = 'ord_live_local_0002';
export const LOCAL_LIVE_TERMINATED_FILL_ID = 'fill_live_local_0002';
export const LOCAL_LIVE_POSITION_ID = 'pos_live_local_0001';

/** 一份合成的实盘只读账户快照。 */
export interface LiveDataset {
  readonly mode: string;
  readonly account_id: string;
  readonly observed_at: string;
  readonly orders: readonly LiveOrder[];
  readonly fills: readonly LiveFill[];
  readonly positions: readonly LivePosition[];
  readonly account_report: LiveAccountReport;
}

/**
 * 合成一个命名空间的实盘只读账户快照（观测时刻与实体事实时间分离）。
 *
 * 观测时刻由调用方给出（默认路径取当前判定时刻），实体事实时间固定，
 * 以便同一份合成数据在多次同步中保持可复核。
 *
 * 委托集合含两笔：一笔活动委托（`partially_filled`）与一笔已终结委托（`filled`），
 * 各自配一笔同数量的成交。
 */
export function buildLocalLiveDataset(
  scope: TradeScope,
  observedAt: string,
  factAt = FROZEN_LIVE_FACT_TIME,
): LiveDataset {
  const activeOrder: LiveOrder = {
    entity_id: 'live_order_local_0001',
    client_order_id: LOCAL_LIVE_ORDER_ID,
    instId: INSTRUMENT,
    side: 'buy',
    order_type: 'limit',
    state: 'partially_filled',
    price: PRICE,
    quantity: QUANTITY,
    filled_quantity: FILLED_QUANTITY,
    average_price: PRICE,
    fee_total: FEE_AMOUNT,
    currency: 'USDT',
    created_at: factAt,
    updated_at: observedAt,
    confirmation: 'confirmed',
  };
  const terminatedOrder: LiveOrder = {
    entity_id: 'live_order_local_0002',
    client_order_id: LOCAL_LIVE_TERMINATED_ORDER_ID,
    instId: INSTRUMENT,
    side: 'buy',
    order_type: 'limit',
    state: 'filled',
    price: PRICE,
    quantity: TERMINATED_QUANTITY,
    filled_quantity: TERMINATED_QUANTITY,
    average_price: PRICE,
    fee_total: TERMINATED_FEE_AMOUNT,
    currency: 'USDT',
    created_at: factAt,
    updated_at: observedAt,
    confirmation: 'confirmed',
  };
  const activeFill: LiveFill = {
    entity_id: 'live_fill_local_0001',
    fill_id: LOCAL_LIVE_FILL_ID,
    client_order_id: activeOrder.client_order_id,
    instId: INSTRUMENT,
    side: 'buy',
    quantity: FILLED_QUANTITY,
    price: PRICE,
    fee_rate: '0.00050000',
    fee_amount: FEE_AMOUNT,
    fee_currency: 'USDT',
    liquidity: 'taker',
    filled_at: factAt,
    confirmation: 'confirmed',
  };
  const terminatedFill: LiveFill = {
    entity_id: 'live_fill_local_0002',
    fill_id: LOCAL_LIVE_TERMINATED_FILL_ID,
    client_order_id: terminatedOrder.client_order_id,
    instId: INSTRUMENT,
    side: 'buy',
    quantity: TERMINATED_QUANTITY,
    price: PRICE,
    fee_rate: '0.00050000',
    fee_amount: TERMINATED_FEE_AMOUNT,
    fee_currency: 'USDT',
    liquidity: 'maker',
    filled_at: factAt,
    confirmation: 'confirmed',
  };
  const position: LivePosition = {
    entity_id: 'live_position_local_0001',
    position_id: LOCAL_LIVE_POSITION_ID,
    instId: INSTRUMENT,
    base_ccy: 'BTC',
    quote_ccy: 'USDT',
    ownership: 'strategy',
    direction: 'long',
    state: 'open',
    quantity: POSITION_QUANTITY,
    average_entry_price: PRICE,
    realized_pnl: '0.00000000',
    margin: MARGIN,
    leverage: '1.00000000',
    opened_at: factAt,
    updated_at: observedAt,
    confirmation: 'confirmed',
  };
  const accountReport: LiveAccountReport = {
    entity_id: scope.account_id,
    base_currency: 'USDT',
    total_equity: EQUITY,
    fee_total: TOTAL_FEE_AMOUNT,
    observed_at: observedAt,
    confirmation: 'confirmed',
  };
  return {
    mode: scope.mode,
    account_id: scope.account_id,
    observed_at: observedAt,
    orders: [activeOrder, terminatedOrder],
    fills: [activeFill, terminatedFill],
    positions: [position],
    account_report: accountReport,
  };
}

/**
 * 本地 fake-only 只读端口：只回放**本地合成**数据，没有网络、没有真实账户。
 *
 * 端口与合成数据一样绑定单一命名空间：跨作用域查询按 `trade_scope_violation` 拒绝。
 */
export class FakeLiveReadOnlyQueryPort implements LiveReadOnlyQueryPort {
  readonly name = 'okx-live-fake-readonly';
  readonly writable = false as const;
  private readonly boundScope: TradeScope;
  private readonly dataset: LiveDataset;

  constructor(dataset: LiveDataset) {
    this.boundScope = makeScope(dataset.mode, dataset.account_id);
    this.dataset = dataset;
  }

  private assertScope(scope: TradeScope): void {
    if (!scopeEquals(scope, this.boundScope)) {
      throw new TradeError('trade_scope_violation', '跨交易模式的读写一律拒绝', {
        expected_mode: this.boundScope.mode,
        actual_mode: scope.mode,
      });
    }
  }

  queryAccountReport(scope: TradeScope): Promise<LiveSnapshot<LiveAccountReport>> {
    this.assertScope(scope);
    return Promise.resolve({
      mode: this.dataset.mode,
      account_id: this.dataset.account_id,
      source: LIVE_SYNC_SNAPSHOT_SOURCE,
      observed_at: this.dataset.observed_at,
      entities: [this.dataset.account_report],
    });
  }

  queryPositions(scope: TradeScope): Promise<LiveSnapshot<LivePosition>> {
    this.assertScope(scope);
    return Promise.resolve({
      mode: this.dataset.mode,
      account_id: this.dataset.account_id,
      source: LIVE_SYNC_SNAPSHOT_SOURCE,
      observed_at: this.dataset.observed_at,
      entities: this.dataset.positions,
    });
  }

  queryOrders(scope: TradeScope): Promise<LiveSnapshot<LiveOrder>> {
    this.assertScope(scope);
    return Promise.resolve({
      mode: this.dataset.mode,
      account_id: this.dataset.account_id,
      source: LIVE_SYNC_SNAPSHOT_SOURCE,
      observed_at: this.dataset.observed_at,
      entities: this.dataset.orders,
    });
  }

  queryFills(scope: TradeScope): Promise<LiveSnapshot<LiveFill>> {
    this.assertScope(scope);
    return Promise.resolve({
      mode: this.dataset.mode,
      account_id: this.dataset.account_id,
      source: LIVE_SYNC_SNAPSHOT_SOURCE,
      observed_at: this.dataset.observed_at,
      entities: this.dataset.fills,
    });
  }
}
