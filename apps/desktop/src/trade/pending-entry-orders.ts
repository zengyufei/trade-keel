/**
 * 未终结入场委托的共享查询（#38 契约 v1 G-03）。
 *
 * 策略 A / 策略 B 原先各有一份私有 SQL，手动清扫又要复用同一口径。
 * 这里把 SQL 提取成唯一实现：查询结果附带意图 payload 里的 `reduce_only` 与 `source`，
 * 调用方据此区分入场单（`reduce_only=0`、无交易所订单号）与降险单。
 *
 * 行为与既有私有查询逐字一致；本模块不改任何订单状态。
 */

import type { OrderRow, TradeSqlPort } from './repository';

/** 未终结委托 + 意图 payload 的 `reduce_only` / `source` 事实。 */
export interface PendingEntryOrderRow extends OrderRow {
  readonly reduce_only: 0 | 1 | null;
  readonly source: string | null;
}

/**
 * 列出本作用域内状态仍为 `new` / `open` / `partially_filled` 的委托。
 *
 * 意图 payload 非 JSON 或缺少字段时，`reduce_only` / `source` 为 `null`（fail closed：
 * 调用方不会把 `null` 当成入场单的 `0`）。
 */
export function listPendingEntryOrders(
  db: TradeSqlPort,
  scope: { readonly mode: string; readonly account_id: string },
): PendingEntryOrderRow[] {
  return db.all<PendingEntryOrderRow>(
    `SELECT orders.*, CASE WHEN json_valid(order_intents.payload) THEN
        CASE json_type(order_intents.payload, '$.reduce_only') WHEN 'true' THEN 1 WHEN 'false' THEN 0 END END AS reduce_only,
        CASE WHEN json_valid(order_intents.payload) THEN json_extract(order_intents.payload, '$.source') END AS source
     FROM orders LEFT JOIN order_intents ON orders.mode = order_intents.mode
       AND orders.account_id = order_intents.account_id AND orders.intent_id = order_intents.client_intent_id
     WHERE orders.mode = ? AND orders.account_id = ? AND orders.state IN ('new','open','partially_filled')`,
    [scope.mode, scope.account_id],
  );
}
