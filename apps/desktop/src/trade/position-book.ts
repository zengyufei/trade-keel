/**
 * 持仓账本（契约 §7「position」）。
 *
 * 持仓状态机：`opening → open → closing → closed`，外部仓位单独标记 `external`。
 * 本模块只处理**已确认的成交**（本地模拟撮合的成交即确认），
 * 因此新建仓位直接进入 `open`；`opening` 留给交易所确认路径（#30）。
 *
 * 未实现盈亏**永远不落已实现账**：它由 `unrealizedPnl()` 按标记价现算，
 * 不进入 `ledger_entries`（契约 §4「未实现盈亏不改变 T」）。
 */

import { Decimal } from './decimal';
import { TradeError } from './errors';
import type { SandboxFill } from './sandbox-match';

export type PositionOwnership = 'strategy' | 'external';
export type PositionDirection = 'long' | 'short';
export type PositionState = 'opening' | 'open' | 'closing' | 'closed' | 'external';

export interface PositionSnapshot {
  readonly position_id: string;
  readonly instId: string;
  readonly base_ccy: string;
  readonly quote_ccy: string;
  readonly ownership: PositionOwnership;
  readonly direction: PositionDirection;
  readonly state: PositionState;
  /** 持仓数量（恒为非负；方向由 `direction` 表达）。 */
  readonly quantity: Decimal;
  readonly average_entry_price: Decimal;
  /** 已实现盈亏（累计）。 */
  readonly realized_pnl: Decimal;
  readonly margin: Decimal;
  readonly leverage: Decimal;
  readonly opened_at: string;
  readonly updated_at: string;
}

export interface ApplyFillOptions {
  readonly position_id: string;
  readonly base_ccy: string;
  readonly quote_ccy: string;
  readonly updated_at: string;
  readonly leverage?: string;
}

export interface FillApplication {
  readonly position: PositionSnapshot;
  /** 本次成交平掉的旧仓数量。 */
  readonly closed_quantity: Decimal;
  /** 本次成交产生的已实现盈亏。 */
  readonly realized_pnl: Decimal;
  /** 是否新开仓位。 */
  readonly opened: boolean;
  /** 是否把仓位平到 0。 */
  readonly closed: boolean;
}

function directionOf(side: 'buy' | 'sell'): PositionDirection {
  return side === 'buy' ? 'long' : 'short';
}

function marginOf(quantity: Decimal, price: Decimal, leverage: Decimal): Decimal {
  if (!leverage.isPositive()) {
    throw new TradeError('trade_invalid_argument', '杠杆必须为正数', { field: 'leverage' });
  }
  return quantity.multiply(price).divide(leverage, 'half_up');
}

/**
 * 把一笔成交作用到仓位上。
 *
 * - 无仓 / 已平仓：按成交方向新开仓。
 * - 同向成交：加仓，均价按名义额加权。
 * - 反向成交：平仓并结转已实现盈亏；反向数量超过持仓时，翻转方向重开仓。
 */
export function applyFillToPosition(
  previous: PositionSnapshot | undefined,
  fill: SandboxFill,
  options: ApplyFillOptions,
): FillApplication {
  const quantity = Decimal.parse(fill.quantity);
  const price = Decimal.parse(fill.price);
  if (!quantity.isPositive()) {
    throw new TradeError('trade_invalid_argument', '成交数量必须为正数', { field: 'quantity' });
  }
  const leverage = Decimal.parse(options.leverage ?? '1');
  const fillDirection = directionOf(fill.side);

  if (!previous || previous.state === 'closed' || previous.quantity.isZero()) {
    const position: PositionSnapshot = {
      position_id: options.position_id,
      instId: fill.instId,
      base_ccy: options.base_ccy,
      quote_ccy: options.quote_ccy,
      ownership: 'strategy',
      direction: fillDirection,
      state: 'open',
      quantity,
      average_entry_price: price,
      realized_pnl: Decimal.ZERO,
      margin: marginOf(quantity, price, leverage),
      leverage,
      opened_at: fill.filled_at,
      updated_at: options.updated_at,
    };
    return {
      position,
      closed_quantity: Decimal.ZERO,
      realized_pnl: Decimal.ZERO,
      opened: true,
      closed: false,
    };
  }

  if (previous.direction === fillDirection) {
    const newQuantity = previous.quantity.add(quantity);
    const averageEntry = previous.average_entry_price
      .multiply(previous.quantity)
      .add(price.multiply(quantity))
      .divide(newQuantity, 'half_up');
    const position: PositionSnapshot = {
      ...previous,
      state: 'open',
      quantity: newQuantity,
      average_entry_price: averageEntry,
      margin: marginOf(newQuantity, averageEntry, previous.leverage),
      updated_at: options.updated_at,
    };
    return {
      position,
      closed_quantity: Decimal.ZERO,
      realized_pnl: Decimal.ZERO,
      opened: false,
      closed: false,
    };
  }

  const closedQuantity = Decimal.min(previous.quantity, quantity);
  const realized =
    previous.direction === 'long'
      ? price.subtract(previous.average_entry_price).multiply(closedQuantity).roundToScale(8, 'half_up')
      : previous.average_entry_price.subtract(price).multiply(closedQuantity).roundToScale(8, 'half_up');
  const excess = quantity.subtract(closedQuantity);
  const realizedTotal = previous.realized_pnl.add(realized);

  if (excess.isPositive()) {
    // 反向数量超过持仓：旧仓平完，剩余部分反手开新仓。
    const position: PositionSnapshot = {
      ...previous,
      direction: fillDirection,
      state: 'open',
      quantity: excess,
      average_entry_price: price,
      realized_pnl: realizedTotal,
      margin: marginOf(excess, price, previous.leverage),
      updated_at: options.updated_at,
    };
    return {
      position,
      closed_quantity: closedQuantity,
      realized_pnl: realized,
      opened: true,
      closed: true,
    };
  }

  const remaining = previous.quantity.subtract(closedQuantity);
  if (remaining.isZero()) {
    const position: PositionSnapshot = {
      ...previous,
      state: 'closed',
      quantity: Decimal.ZERO,
      realized_pnl: realizedTotal,
      margin: Decimal.ZERO,
      updated_at: options.updated_at,
    };
    return {
      position,
      closed_quantity: closedQuantity,
      realized_pnl: realized,
      opened: false,
      closed: true,
    };
  }

  const position: PositionSnapshot = {
    ...previous,
    state: 'closing',
    quantity: remaining,
    realized_pnl: realizedTotal,
    margin: marginOf(remaining, previous.average_entry_price, previous.leverage),
    updated_at: options.updated_at,
  };
  return {
    position,
    closed_quantity: closedQuantity,
    realized_pnl: realized,
    opened: false,
    closed: false,
  };
}

/**
 * 未实现盈亏：按标记价现算，**不写进已实现账**。
 */
export function unrealizedPnl(position: PositionSnapshot, markPrice: Decimal): Decimal {
  if (position.quantity.isZero() || position.state === 'closed') {
    return Decimal.ZERO;
  }
  const difference =
    position.direction === 'long'
      ? markPrice.subtract(position.average_entry_price)
      : position.average_entry_price.subtract(markPrice);
  return difference.multiply(position.quantity).roundToScale(8, 'half_up');
}
