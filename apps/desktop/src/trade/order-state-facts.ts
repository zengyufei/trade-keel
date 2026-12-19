/**
 * 订单状态事实来源（R1 / #197）。
 *
 * **订单的成交事实以「已确认快照」为唯一来源**：demo-sync 把虚拟盘已确认快照写进
 * `orders` / `fills` 行，这些行就是订单状态的落点；`order_intents` 里的意图行只是
 * 满足 `orders.intent_id` 外键的**最小关联行**，**不作为订单状态来源**。
 *
 * 本模块是那条事实来源的**读取路径**：
 * - 只读 `orders` / `fills`，**从不读 `order_intents`**（结构性保证：这里没有它的引用）；
 * - 不写库、不发订单、不读环境变量、不联网（与 `src/trade` 其余模块同口径）。
 *
 * 事实来源的判别：`exchange_order_id` 非空 = 该订单由已确认快照写入
 * （demo-sync 写入时填虚拟盘订单号）；为空 = 本机执行路径（沙盘撮合）写入。
 */

import { Decimal } from './decimal';
import type { FillRow, OrderRow, TradeRepository } from './repository';
import type { TradeScope } from './modes';

/** 订单状态事实的来源。 */
export type OrderStateFactSource = 'exchange_confirmed_snapshot' | 'local_execution';

export interface OrderStateFact {
  readonly client_order_id: string;
  /** 订单状态（来自订单行，不是意图行）。 */
  readonly state: string;
  /** 订单行声称的已成交数量。 */
  readonly filled_quantity: string;
  /** 成交表里已记录的成交量合计。 */
  readonly recorded_quantity: string;
  /** 虚拟盘订单号；为空表示本机执行路径写入。 */
  readonly exchange_order_id: string | null;
  readonly source: OrderStateFactSource;
  /** 订单声称的成交量与成交记录是否自洽。 */
  readonly recorded_matches_reported: boolean;
}

/**
 * 读出当前命名空间的订单状态事实。
 *
 * 只读 `orders` 与 `fills`：意图行（`order_intents`）**不在读取范围内**，
 * 因此意图状态机（#60）无论停在哪个状态，都不会改变这里给出的订单状态结论。
 */
export function readOrderStateFacts(
  repository: TradeRepository,
  scope: TradeScope,
): readonly OrderStateFact[] {
  const orders = repository.listAllOrders(scope);
  const fills = repository.listAllFills(scope);
  const recordedByOrder = new Map<string, Decimal>();
  for (const fill of fills) {
    const current = recordedByOrder.get(fill.client_order_id) ?? Decimal.ZERO;
    recordedByOrder.set(fill.client_order_id, current.add(Decimal.parse(fill.quantity)));
  }
  return orders.map(order => toFact(order, recordedByOrder.get(order.client_order_id) ?? Decimal.ZERO));
}

function toFact(order: OrderRow, recorded: Decimal): OrderStateFact {
  return {
    client_order_id: order.client_order_id,
    state: order.state,
    filled_quantity: order.filled_quantity,
    recorded_quantity: recorded.toString(),
    exchange_order_id: order.exchange_order_id,
    source: order.exchange_order_id === null ? 'local_execution' : 'exchange_confirmed_snapshot',
    recorded_matches_reported: recorded.equals(Decimal.parse(order.filled_quantity)),
  };
}

/** 成交事实（按订单汇总），同样只读 `fills`。 */
export function readRecordedFillQuantities(
  repository: TradeRepository,
  scope: TradeScope,
): ReadonlyMap<string, string> {
  const fills: readonly FillRow[] = repository.listAllFills(scope);
  const totals = new Map<string, Decimal>();
  for (const fill of fills) {
    const current = totals.get(fill.client_order_id) ?? Decimal.ZERO;
    totals.set(fill.client_order_id, current.add(Decimal.parse(fill.quantity)));
  }
  return new Map(Array.from(totals, ([key, value]) => [key, value.toString()]));
}
